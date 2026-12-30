/**
 * 提示词条目（2026-09-08 用户定形）：文件是真源，条目是投影——补回酒馆
 * 「开关条目」的易用性，而不放弃 agent 的文件形态。
 *
 * 约定（零新语法，全部是 markdown 通用概念）：
 * - `## 小节` ＝ 一个条目（名字＝小节标题，内容＝节正文；`#` 大标题同法）
 * - **整段包在 HTML 注释里 ＝ 关闭**：`<!--` 独占一行开始、`-->` 独占一行结束，
 *   内部首行是标题。GitHub 渲染时隐藏，源码里一眼可见——注释掉＝关闭
 * - 其余注释块 ＝ 给人看的备注：引擎送模时剥掉，条目视图不管它
 *
 * 两半：
 * - **引擎** `renderForModel`：解析后丢掉关闭条目与全部注释，产出送模文本
 *   （materials 对两级 APPEND 与卡 AGENTS.md 都走它）
 * - **手术** toggle/rename/setContent/append/delete：条目视图对**原文**的定点修改，
 *   不重排不丢备注（往返无损——文件永远是从源码视图看到的那份）
 *
 * 纯函数 + 零模块级可变状态（jiti 二相性红线），可单测；web 直接 import。
 */

export interface PromptEntry {
	/** 小节标题（不含 # 号）——开关/改写/删除的键，含来源后缀 */
	name: string;
	/** 显示名：剥掉来源后缀的标题 */
	title: string;
	/** 来源标注（标题尾部后缀解析而得；没有后缀＝用户自己的条目） */
	source?: EntrySource;
	/** 节正文（不含标题行），原样保留 */
	content: string;
	/** false ＝ 整段被注释包裹（关闭） */
	enabled: boolean;
	/** 标题层级（1~6）——渲染时原样还原，### 子节不压平 */
	level: number;
}

/**
 * 来源标注（2026-09-12）：条目从别处复制/转译而来时，标题尾部带一个梨园自己发行的后缀——
 * `（预设）` 或 `（世界书·书名）`。它是数据不是措辞：带后缀的条目由 harness 全权持有——
 * 装载/挂载时写入、卸载时剥掉、来源变了重写（server/rest.ts 的同步）；界面挂徽标。
 * 没有后缀的条目是用户自己的，一概不动。
 */
export type EntrySource = { kind: "preset" } | { kind: "lorebook"; book: string };

export const PRESET_SOURCE_SUFFIX = "（预设）";
export const lorebookSourceSuffix = (book: string): string => `（世界书·${book}）`;
const SOURCE_SUFFIX_RE = /（(?:预设|世界书·([^（）]+))）$/;

/** 拆标题：显示名 + 来源（无后缀 ⇒ source 缺省） */
export function parseEntrySource(name: string): { title: string; source?: EntrySource } {
	const m = SOURCE_SUFFIX_RE.exec(name);
	if (!m) return { title: name };
	const title = name.slice(0, m.index).trim();
	return { title, source: m[1] ? { kind: "lorebook", book: m[1] } : { kind: "preset" } };
}

/** 条目解析与定点手术选项：默认 maxLevel=6 兼容旧文档；传 maxLevel=2 时仅以 `#`/`##` 分条，保留 `###` 子节在条目正文内 */
export interface PromptEntryOptions {
	maxLevel?: number;
}

const COMMENT_OPEN = "<!--";
const COMMENT_CLOSE = "-->";
/** 历史旧盘可能遗留的 `<!-- mode: roleplay|agent -->` 单行注释（送模只读静默剥除，不再按模式过滤或写入） */
const LEGACY_MODE_COMMENT_RE = /^<!--\s*mode:\s*(roleplay|agent)\s*-->$/i;
/** 标题行：容忍 CRLF 行尾（. 不吃 \r，裸 $ 会把整行判死——Windows 换行的文件曾整份解析不成条目） */
const HEADING_RE = /^(#{1,6})[ \t]+(.*)\r?$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;

function matchHeading(line: string, maxLevel = 6): RegExpExecArray | null {
	const m = HEADING_RE.exec(line);
	if (!m || m[1].length > maxLevel) return null;
	return m;
}

function stripLegacyModeComments(rawContent: string): string {
	return rawContent
		.split("\n")
		.filter((line) => !LEGACY_MODE_COMMENT_RE.test(line.trim()))
		.join("\n")
		.trim();
}

/** 行是否是独占一行的注释定界 */
const isCommentLine = (line: string, token: string): boolean => line.trim() === token;

/**
 * 解析成条目列表。文件里第一个标题之前的正文（若有）作为一个无标题条目
 * （name=""）置顶；备注注释不进条目（它们活在原文里，由源码视图照看）。
 */
export function parsePromptEntries(md: string, opts?: PromptEntryOptions): PromptEntry[] {
	const maxLevel = opts?.maxLevel ?? 6;
	const lines = md.split("\n");
	const entries: PromptEntry[] = [];
	let current: PromptEntry | null = null;
	let activeFence: { ch: string; len: number } | null = null;
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		const fenceMatch = FENCE_RE.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			const ch = marker[0]!;
			const len = marker.length;
			if (!activeFence) activeFence = { ch, len };
			else if (ch === activeFence.ch && len >= activeFence.len && line.trim().slice(len).trim() === "") {
				activeFence = null;
			}
			if (current) current.content = current.content ? `${current.content}\n${line}` : line;
			else current = mkEntry("", line, true, 0);
			i++;
			continue;
		}
		if (activeFence) {
			if (current) current.content = current.content ? `${current.content}\n${line}` : line;
			else current = mkEntry("", line, true, 0);
			i++;
			continue;
		}
		if (isCommentLine(line, COMMENT_OPEN)) {
			// 收整段注释
			const close = (() => {
				for (let j = i + 1; j < lines.length; j++) if (isCommentLine(lines[j], COMMENT_CLOSE)) return j;
				return -1;
			})();
			const end = close >= 0 ? close : lines.length - 1;
			const inner = lines.slice(i + 1, close >= 0 ? close : lines.length);
			const first = inner.find((l) => l.trim() !== "");
			const m = first ? matchHeading(first.trim(), maxLevel) : null;
			if (m) {
				// 注释掉的标题节 ＝ 关闭的条目（正文取标题后的所有行）
				const body = inner.slice(inner.indexOf(first!) + 1);
				flush(entries, current);
				current = mkEntry(m[2].trim(), body.join("\n").trim(), false, m[1].length);
			}
			// 非标题注释 ＝ 备注：跳过（留在原文，不进条目）
			i = end + 1;
			continue;
		}
		const m = matchHeading(line, maxLevel);
		if (m) {
			flush(entries, current);
			current = mkEntry(m[2].trim(), "", true, m[1].length);
		} else if (current) {
			current.content = current.content ? `${current.content}\n${line}` : line;
		} else {
			// 标题前的正文：无标题条目（一次性吸收，之后有标题就正常分段）
			current = mkEntry("", line, true, 0);
		}
		i++;
	}
	flush(entries, current);
	return entries.map((e) => ({
		...e,
		content: stripLegacyModeComments(e.content),
	}));
}

const mkEntry = (name: string, content: string, enabled: boolean, level: number): PromptEntry => {
	const { title, source } = parseEntrySource(name);
	return source ? { name, title, source, content, enabled, level } : { name, title, content, enabled, level };
};

const flush = (entries: PromptEntry[], current: PromptEntry | null): void => {
	if (current && (current.name || current.content.trim())) {
		// 同名去重：解析层面以首次出现为准（编辑器层面禁止重名）
		if (!entries.some((e) => e.name === current.name)) entries.push(current);
	}
};

/**
 * 引擎：解析 → 丢关闭条目、丢全部注释块 → 送模文本。
 * 空文件/全关 ⇒ 空串（用户的选择，装配层照实呈现）。
 */
export function renderForModel(md: string, opts?: PromptEntryOptions): string {
	const entries = parsePromptEntries(md, opts);
	const out: string[] = [];
	for (const e of entries) {
		if (!e.enabled) continue;
		if (!e.content.trim()) continue;
		const heading = e.name ? `${"#".repeat(e.level)} ${e.name}` : "";
		out.push([heading, e.content].filter((s) => s.trim()).join("\n"));
	}
	return out.join("\n\n").trim();
}

/**
 * 节点 2 推演技能送模正文裁剪（按 `#`/`##` 分条，保留 `###` 子标题）：
 * - 全开无注释条目时原字节返回（零格式扰动，100% 兼容任意 SKILL.md）；
 * - 存在关闭条目时自动剔除关闭段，仅拼接开启条目送给模型。
 */
export function renderSkillBodyForModel(body: string): string {
	const entries = parsePromptEntries(body, { maxLevel: 2 });
	if (entries.every((e) => e.enabled)) return body;
	return renderForModel(body, { maxLevel: 2 });
}

// ---------------- harness 生成条目的形态（预设/世界书镜像共用） ----------------

/** 条目正文里的 markdown 标题行转全角＃：视觉不变，但不再被条目解析器当成新条目割裂 */
export const escapeEntryText = (text: string, opts?: PromptEntryOptions): string => {
	const maxLevel = opts?.maxLevel ?? 6;
	const re = new RegExp(`^(#{1,${maxLevel}})(\\s)`, "gm");
	return text.replace(re, "＃$2");
};

/** 一条 `## 名字` 条目的原文；enabled=false ⇒ HTML 注释包裹的关闭条目 */
export function formatEntry(name: string, content: string, enabled = true): string {
	const inner = escapeEntryText(content.trim());
	const body = `## ${name}\n\n${inner}\n`;
	return enabled ? body : `<!--\n${body}-->`;
}

/** 名字加来源后缀；同名追加序号（条目名是开关的键，必须唯一） */
export function uniqueEntryName(base: string, suffix: string, used: Set<string>): string {
	const clean = (base || "未命名").replace(/\s+$/, "");
	let name = `${clean}${suffix}`;
	let i = 2;
	while (used.has(name)) name = `${clean}·${i++}${suffix}`;
	used.add(name);
	return name;
}

/** 剥掉满足条件的条目（含关闭态），保留其余；没有可剥的原样返回 */
export function stripEntriesWhere(md: string, pred: (entry: PromptEntry) => boolean): string {
	const names = parsePromptEntries(md)
		.filter(pred)
		.map((e) => e.name);
	if (names.length === 0) return md;
	let text = md;
	for (const name of names) {
		const next = deleteEntry(text, name);
		if (next !== null) text = next;
	}
	return text.replace(/\n{3,}/g, "\n\n").trim();
}

// ---------------- 条目视图的定点手术（对原文，不重排） ----------------

/** 找条目的原文行区间 [start, end)（含注释包裹行）；找不到返回 null */
function entrySpan(lines: string[], name: string, maxLevel = 6): [number, number] | null {
	let activeFence: { ch: string; len: number } | null = null;
	const stepFence = (line: string): boolean => {
		const fm = FENCE_RE.exec(line);
		if (fm) {
			const marker = fm[1];
			const ch = marker[0]!;
			const len = marker.length;
			if (!activeFence) activeFence = { ch, len };
			else if (ch === activeFence.ch && len >= activeFence.len && line.trim().slice(len).trim() === "") {
				activeFence = null;
			}
			return true;
		}
		return activeFence !== null;
	};
	let i = 0;
	while (i < lines.length) {
		if (stepFence(lines[i])) {
			i++;
			continue;
		}
		if (isCommentLine(lines[i], COMMENT_OPEN)) {
			const close = findClose(lines, i);
			const first = lines.slice(i + 1, close).find((l) => l.trim() !== "");
			const m = first ? matchHeading(first.trim(), maxLevel) : null;
			if (m && m[2].trim() === name) return [i, close + 1];
			i = close + 1;
			continue;
		}
		const m = matchHeading(lines[i], maxLevel);
		if (m && m[2].trim() === name) {
			// 到下一个条目边界（下一个符合 maxLevel 的标题或注释标题）为止
			let innerFence: string | null = null;
			let j = i + 1;
			while (j < lines.length) {
				const fm = FENCE_RE.exec(lines[j]);
				if (fm) {
					const marker = fm[1];
					if (!innerFence) innerFence = marker[0];
					else if (marker[0] === innerFence && lines[j].trim().startsWith(marker) && lines[j].trim().replace(new RegExp(`^${innerFence}+`), "").trim() === "") {
						innerFence = null;
					}
					j++;
					continue;
				}
				if (innerFence) {
					j++;
					continue;
				}
				if (isCommentLine(lines[j], COMMENT_OPEN)) {
					const c = findClose(lines, j);
					const f = lines.slice(j + 1, c).find((l) => l.trim() !== "");
					if (f && matchHeading(f.trim(), maxLevel)) break;
					j = c + 1;
					continue;
				}
				if (matchHeading(lines[j], maxLevel)) break;
				j++;
			}
			// 吃掉节尾空行（留给段间分隔）
			while (j - 1 > i && lines[j - 1].trim() === "") j--;
			return [i, j];
		}
		i++;
	}
	return null;
}

const findClose = (lines: string[], open: number): number => {
	for (let j = open + 1; j < lines.length; j++) if (isCommentLine(lines[j], COMMENT_CLOSE)) return j;
	return lines.length; // 未闭合：按到文件尾处理
};

const withSpan = (
	md: string,
	name: string,
	fn: (lines: string[], start: number, end: number) => string[],
	opts?: PromptEntryOptions,
): string | null => {
	const lines = md.split("\n");
	const span = entrySpan(lines, name, opts?.maxLevel ?? 6);
	if (!span) return null;
	return fn(lines, span[0], span[1]).join("\n");
};

/** 开关条目：关＝包注释，开＝去注释 */
export function toggleEntry(md: string, name: string, enabled: boolean, opts?: PromptEntryOptions): string | null {
	return withSpan(
		md,
		name,
		(lines, start, end) => {
			const section = lines.slice(start, end);
			if (enabled) {
				// 去掉包裹（首行 <!-- 尾行 -->）
				if (isCommentLine(section[0], COMMENT_OPEN) && isCommentLine(section[section.length - 1], COMMENT_CLOSE)) {
					return [...lines.slice(0, start), ...section.slice(1, -1), ...lines.slice(end)];
				}
				return lines;
			}
			// 包上
			if (isCommentLine(section[0], COMMENT_OPEN)) return lines;
			return [...lines.slice(0, start), COMMENT_OPEN, ...section, COMMENT_CLOSE, ...lines.slice(end)];
		},
		opts,
	);
}

/** 改条目正文（保留标题行/注释包裹） */
export function setEntryContent(md: string, name: string, content: string, opts?: PromptEntryOptions): string | null {
	const maxLevel = opts?.maxLevel ?? 6;
	return withSpan(
		md,
		name,
		(lines, start, end) => {
			const section = lines.slice(start, end);
			const wrapped = isCommentLine(section[0], COMMENT_OPEN);
			const hasClose = wrapped && section.length > 1 && isCommentLine(section[section.length - 1], COMMENT_CLOSE);
			let headingOffset = wrapped ? 1 : 0;
			if (wrapped) {
				const found = section.findIndex((l, idx) => idx > 0 && l.trim() !== "" && matchHeading(l.trim(), maxLevel) !== null);
				if (found > 0) headingOffset = found;
			}
			const bodyStart = start + headingOffset + 1;
			const bodyEnd = end - (hasClose ? 1 : 0);
			const body = stripLegacyModeComments(content).split("\n");
			return [...lines.slice(0, bodyStart), ...body, ...lines.slice(bodyEnd)];
		},
		opts,
	);
}

/** 添加条目（追加到文件尾；重名返回 null） */
export function appendEntry(md: string, name: string, content: string, opts?: PromptEntryOptions): string | null {
	if (parsePromptEntries(md, opts).some((e) => e.name === name)) return null;
	const base = md.replace(/\s+$/, "");
	const body = stripLegacyModeComments(content);
	const section = `## ${name}\n${body}`;
	return base ? `${base}\n\n${section}\n` : `${section}\n`;
}

/** 删除条目（连同注释包裹） */
export function deleteEntry(md: string, name: string, opts?: PromptEntryOptions): string | null {
	return withSpan(
		md,
		name,
		(lines, start, end) => {
			const out = [...lines.slice(0, start), ...lines.slice(end)];
			// 段间双空行收一
			return out.join("\n").replace(/\n{3,}/g, "\n\n").split("\n");
		},
		opts,
	);
}
