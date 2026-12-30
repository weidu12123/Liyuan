/**
 * 稿纸（draft）——RP agent 化的正文修订层（与 coding agent 的 Edit-on-workspace 同构）。
 *
 * 动机（2026-08-02 实测）：模型输出流不可逆，"打磨"只能发生在 thinking 里——改一处
 * 就得把全稿在脑内重誊一遍（25k 字 thinking 里正文出现 2 遍）。本模块把稿子交给
 * harness 持有：
 * - 草稿即正文本身：模型照常流式输出，不经工具参数，不牺牲流式体验；
 * - draft_edit 以「精确替换」补丁修订已写文字——补丁存为 rp-draft-op 隐藏消息，
 *   会话树只追加不改写，可回放、随变体分支走；
 * - 显示层（server/wire toWireHistory）与送模层（roleplay context 钩子）各自套用
 *   同一份补丁函数——两侧看到同一份定稿，原始草稿仅存于会话文件。
 *
 * 本文件零 pi 依赖，纯函数可单测。
 */

import { getUiLocale } from "./i18n/index.ts";

/** 补丁隐藏消息的 customType（sendMessage display:false；wire 跳过、送模前移除） */
export const DRAFT_OP_TYPE = "rp-draft-op";

/**
 * 稿纸工件消息的 customType（v2 工件化，2026-08-02）：draft_write 把整份正文写进
 * 该消息——正文从此不再是"模型的回复"，而是后端工件；wire 把它渲染为叙事气泡，
 * 送模前转成 assistant 文本（模型在历史里看到的仍是自己的话）。
 */
export const DRAFT_DOC_TYPE = "rp-draft";

export interface DraftOp {
	old: string;
	new: string;
}

/** 追加式补丁（M2）：把缺失的整块模块（如状态栏）补到稿末 */
interface DraftAppendOp {
	append: string;
}

type AnyDraftOp = DraftOp | DraftAppendOp;

/** 补丁消息 content（JSON 字符串）→ 补丁；不合法返回 null */
export function parseDraftOp(content: unknown): AnyDraftOp | null {
	if (typeof content !== "string") return null;
	try {
		const o = JSON.parse(content) as { old?: unknown; new?: unknown; append?: unknown };
		if (typeof o.old === "string" && o.old.length > 0 && typeof o.new === "string") {
			return { old: o.old, new: o.new };
		}
		if (typeof o.append === "string" && o.append.trim().length > 0) {
			return { append: o.append };
		}
	} catch {
		// 非补丁 JSON：忽略
	}
	return null;
}

/** wire MsgLike 与 context message 的公共子集（够用即可，不引它们的类型） */
export interface DraftMsgLike {
	role?: string;
	customType?: string;
	content?: unknown;
}

/** 在消息 content 里替换第一处 old（string 与 parts 两种形态）；未命中返回 null */
function replaceInContent(content: unknown, op: DraftOp): unknown | null {
	// 新文本按字面代入：走替换**函数**而非替换串，否则 op.new 里的 `$&`/`$'`/`` $` ``/`$$`
	// 会被 String.replace 当替换模式解释（正文含代码片段时真会踩到）。语义不变：仍只替第一处。
	const literal = () => op.new;
	if (typeof content === "string") {
		if (!content.includes(op.old)) return null;
		return content.replace(op.old, literal);
	}
	if (!Array.isArray(content)) return null;
	for (let i = 0; i < content.length; i++) {
		const p = content[i] as { type?: unknown; text?: unknown };
		if (p && typeof p === "object" && p.type === "text" && typeof p.text === "string" && p.text.includes(op.old)) {
			const parts = content.slice();
			parts[i] = { ...(p as object), text: (p.text as string).replace(op.old, literal) };
			return parts;
		}
	}
	return null;
}

/** 追加到消息文本末尾（string 或最后一个 text part）；无处可追返回 null */
function appendToContent(content: unknown, text: string): unknown | null {
	if (typeof content === "string") {
		return `${content}\n\n${text}`;
	}
	if (!Array.isArray(content)) return null;
	for (let i = content.length - 1; i >= 0; i--) {
		const p = content[i] as { type?: unknown; text?: unknown };
		if (p && typeof p === "object" && p.type === "text" && typeof p.text === "string") {
			const parts = content.slice();
			parts[i] = { ...(p as object), text: `${p.text}\n\n${text}` };
			return parts;
		}
	}
	return null;
}

/** 补丁可作用的目标：assistant 文本消息，或稿纸工件消息 */
function isDraftOpTarget(m: DraftMsgLike): boolean {
	if (m?.role === "assistant") return true;
	return m?.role === "custom" && m.customType === DRAFT_DOC_TYPE;
}

/**
 * 顺序应用补丁流：遇到 rp-draft-op 时，向前找最近一条含 old 的目标消息
 * （assistant 文本或 rp-draft 稿纸），替换第一处；补丁消息本身从结果中移除。
 * 非破坏（浅克隆被改的消息）。
 */
export function applyDraftOps<T extends DraftMsgLike>(messages: T[]): { messages: T[]; applied: number } {
	const out: T[] = [];
	let applied = 0;
	for (const m of messages) {
		if (m?.role === "custom" && m.customType === DRAFT_OP_TYPE) {
			const op = parseDraftOp(m.content);
			if (op) {
				for (let i = out.length - 1; i >= 0; i--) {
					const prev = out[i];
					if (!isDraftOpTarget(prev)) continue;
					if ("append" in op) {
						// 追加式：补到最近一条目标消息末尾
						const next = appendToContent(prev.content, op.append);
						if (next !== null) {
							out[i] = { ...prev, content: next };
							applied++;
						}
						break;
					}
					const next = replaceInContent(prev.content, op);
					if (next !== null) {
						out[i] = { ...prev, content: next };
						applied++;
						break;
					}
				}
			}
			continue; // 补丁条目不进入结果流
		}
		out.push(m);
	}
	return { messages: out, applied };
}

// ---------------- draft_edit 定位阶梯与批量套用（M-B） ----------------

/**
 * 中文标点归一：直角/弯引号、破折号、省略号、全半角空格统一。
 * 中文正文里模型引用原文时最常见的失配就是引号变体——放宽格式噪声，绝不放宽内容差异
 * （对标 Codex seek_sequence.rs 的模糊阶梯，但我们把命中级别回报给模型，它不报）。
 *
 * ⚠ 每条规则必须**逐字符一对一**（不合并、不增删）——归一后的下标要直接用回原文取子串，
 * 长度一变下标就会错位。故省略号只做 ⋯→… 的等长替换，不做 `+` 合并。
 */
function normalizePunct(s: string): string {
	return s
		.replace(/[“”„‟]/g, '"')
		.replace(/[‘’‚‛]/g, "'")
		.replace(/[「」『』]/g, '"')
		.replace(/[—－–―]/g, "—")
		.replace(/[⋯]/g, "…")
		.replace(/[ 　  ]/g, " ");
}

/** 定位命中级别——非精确命中要在 toolResult 里说明，模型才知道自己引得不准 */
type EditMatchLevel = "exact" | "trimmed" | "punct";

interface EditLocation {
	start: number;
	end: number;
	level: EditMatchLevel;
}

/** 在 text 中按阶梯定位 old 的唯一出现：精确 → 首尾 trim → 标点归一 */
export function locateEdit(text: string, old: string): { ok: true; at: EditLocation } | { ok: false; error: string } {
	const en = getUiLocale() === "en";
	if (!old || !old.trim()) return { ok: false, error: en ? "old cannot be empty." : "old 不能为空。" };
	if (!text.trim()) return { ok: false, error: en ? "No draft in workspace yet — call draft_write first." : "工作区还没有稿件——先用 draft_write 提交初稿。" };

	const findAll = (hay: string, needle: string): number[] => {
		const hits: number[] = [];
		if (!needle) return hits;
		let i = hay.indexOf(needle);
		while (i !== -1 && hits.length <= 8) {
			hits.push(i);
			i = hay.indexOf(needle, i + 1);
		}
		return hits;
	};

	// 一级：精确
	let hits = findAll(text, old);
	if (hits.length === 1) return { ok: true, at: { start: hits[0]!, end: hits[0]! + old.length, level: "exact" } };
	if (hits.length > 1) {
		return {
			ok: false,
			error: en
				? `old appears ${hits.length} times in the current draft — include more surrounding context to make it unique.`
				: `old 在现稿中出现 ${hits.length} 处——请扩大引用范围（前后多带一句）使其唯一。`,
		};
	}

	// 二级：首尾 trim（模型常多带或少带首尾空白）
	const trimmed = old.trim();
	if (trimmed !== old) {
		hits = findAll(text, trimmed);
		if (hits.length === 1) {
			return { ok: true, at: { start: hits[0]!, end: hits[0]! + trimmed.length, level: "trimmed" } };
		}
		if (hits.length > 1) {
			return {
				ok: false,
				error: en
					? `old (after trimming whitespace) appears ${hits.length} times in the draft — expand the quote to make it unique.`
					: `old（忽略首尾空白后）在现稿中出现 ${hits.length} 处——请扩大引用范围使其唯一。`,
			};
		}
	}

	// 三级：标点归一（引号/破折号/省略号变体）
	const normText = normalizePunct(text);
	const normOld = normalizePunct(trimmed);
	hits = findAll(normText, normOld);
	if (hits.length === 1) {
		// 归一不改变长度（全部一对一替换），下标可直接用回原文
		return { ok: true, at: { start: hits[0]!, end: hits[0]! + normOld.length, level: "punct" } };
	}
	if (hits.length > 1) {
		return {
			ok: false,
			error: en
				? `old (after normalizing punctuation) appears ${hits.length} times in the draft — expand the quote to make it unique.`
				: `old（标点归一后）在现稿中出现 ${hits.length} 处——请扩大引用范围使其唯一。`,
		};
	}

	return {
		ok: false,
		// 回显模型自己声称的 old（对标 Codex lib.rs:790）——让它自己看出幻觉
		error: en
			? `old was not found in the current draft. You quoted:\n"${trimmed.slice(0, 80)}${trimmed.length > 80 ? "…" : ""}"\nIt must match the draft verbatim. Use draft_search for exact quotes or draft_read to inspect the draft, then retry.`
			: `old 在现稿中找不到。你引用的是：\n「${trimmed.slice(0, 80)}${trimmed.length > 80 ? "…" : ""}」\n` +
				`须与现稿逐字一致。用 draft_search 取回精确原文，或 draft_read 通读现稿后重试。`,
	};
}

export interface DraftEditItem {
	old: string;
	new: string;
}

interface DraftEditResult {
	ok: boolean;
	/** 成功时的新全文（失败时不产出——批量原子性） */
	text?: string;
	/** 每处的结果说明（成功含命中级别，失败含原因） */
	details: string[];
}

/**
 * 批量定点替换：**先全部定位、全绿才落笔**（对标 Codex 的 verify-then-apply，
 * 任一处失败则整批不改，避免半套用的稿子）。区间重叠也判失败。
 */
export function applyDraftEdits(text: string, edits: DraftEditItem[]): DraftEditResult {
	const en = getUiLocale() === "en";
	if (edits.length === 0) return { ok: false, details: [en ? "edits is empty — provide at least one edit." : "edits 为空——至少给一处修改。"] };

	const located: Array<{ at: EditLocation; item: DraftEditItem; idx: number }> = [];
	const details: string[] = [];
	let failed = false;

	for (let i = 0; i < edits.length; i++) {
		const it = edits[i]!;
		if (typeof it?.old !== "string" || typeof it?.new !== "string") {
			details.push(en ? `Edit #${i + 1}: both old and new must be strings.` : `第 ${i + 1} 处：old/new 都必须是字符串。`);
			failed = true;
			continue;
		}
		const r = locateEdit(text, it.old);
		if (!r.ok) {
			details.push(en ? `Edit #${i + 1}: ${r.error}` : `第 ${i + 1} 处：${r.error}`);
			failed = true;
			continue;
		}
		located.push({ at: r.at, item: it, idx: i });
	}

	if (!failed) {
		// 重叠检测：按起点排序后相邻区间不得交叉
		const sorted = [...located].sort((a, b) => a.at.start - b.at.start);
		for (let i = 1; i < sorted.length; i++) {
			if (sorted[i]!.at.start < sorted[i - 1]!.at.end) {
				details.push(
					en
						? `Edit #${sorted[i - 1]!.idx + 1} and edit #${sorted[i]!.idx + 1} overlap — merge them into one edit or narrow the quotes.`
						: `第 ${sorted[i - 1]!.idx + 1} 处与第 ${sorted[i]!.idx + 1} 处的引用区间重叠——` +
							`请合并成一处，或缩小引用范围。`,
				);
				failed = true;
				break;
			}
		}
	}

	if (failed) {
		details.push(
			en
				? "**Batch not applied** (if any edit fails to match, none are applied) — fix the errors and resubmit the batch."
				: "**整批未套用**（任一处定位失败则全部不改）——修正后重新提交整批。",
		);
		return { ok: false, details };
	}

	// 从后往前替换，前面的下标不受影响
	const sorted = [...located].sort((a, b) => b.at.start - a.at.start);
	let out = text;
	for (const { at, item } of sorted) {
		out = out.slice(0, at.start) + item.new + out.slice(at.end);
	}

	for (const { at, item, idx } of located) {
		const lvl = en
			? at.level === "exact"
				? ""
				: at.level === "trimmed"
					? " (matched ignoring edge whitespace)"
					: " (matched with normalized punctuation)"
			: at.level === "exact"
				? ""
				: at.level === "trimmed"
					? "（按忽略首尾空白匹配）"
					: "（按标点归一匹配）";
		const from = item.old.trim();
		details.push(
			en
				? `Edit #${idx + 1}${lvl}: ${from.slice(0, 24)}${from.length > 24 ? "…" : ""} → ${item.new.slice(0, 24)}${item.new.length > 24 ? "…" : ""}`
				: `第 ${idx + 1} 处${lvl}：${from.slice(0, 24)}${from.length > 24 ? "…" : ""} → ` +
					`${item.new.slice(0, 24)}${item.new.length > 24 ? "…" : ""}`,
		);
	}
	return { ok: true, text: out, details };
}

/** Exact source substring; no ellipses or whitespace normalization inside an editable quote. */
const ctxQuote = (text: string, idx: number, len: number, pad = 8): string => {
	const from = Math.max(0, idx - pad);
	const to = Math.min(text.length, idx + len + pad);
	return text.slice(from, to);
};

/** draft_search：在现稿中定位文字，返回 ±24 字上下文引用（供 draft_edit 取精确原文） */
export function searchDraft(text: string, query: string, limit = 8): { hits: string[]; total: number } {
	if (!query.trim() || !text) return { hits: [], total: 0 };
	const hits: string[] = [];
	let total = 0;
	let i = text.indexOf(query);
	while (i !== -1) {
		total++;
		if (hits.length < limit) hits.push(ctxQuote(text, i, query.length, 24));
		i = text.indexOf(query, i + query.length);
	}
	return { hits, total };
}

// ---------------- 字数目标提取（数据投影，非检测） ----------------

export interface DraftRules {
	/** 正文字数区间（不含标签模块）——目标数据，模型经预设原文持有；harness 不回传测量 */
	wordRange?: { min: number; max: number };
}

