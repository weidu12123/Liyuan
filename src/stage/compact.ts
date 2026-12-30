/**
 * 长局压缩（PLAN-RP-HARNESS M4，R3 上下文 = f(分支)）。
 *
 * 台上引擎自管压缩：攒够 N 拍就把早期剧情交给旁路模型写一份接力摘要，
 * 落 rp-summary 快照（CustomEntry）；装配时 rebuildHistory 读回为【前情提要】，
 * 被覆盖的条目整段不进上下文——裁剪不是「减法」，而是装配时就不存在。
 *
 * 为什么不再用 session.compact()：旧路径压的是 pi 的 AgentSession 消息副本，
 * 看不全引擎写进树的东西（rp-draft-op 补丁、rp-state 快照、引擎直落的 assistant），
 * 于是长局压不动。压缩权跟着上下文权走——谁装配，谁压缩。
 *
 * 三条纪律：
 * - **保留最近 K 拍原文**：摘要只接早期剧情，续演点仍是逐字的近拍（防剧情倒退，契约 §5）；
 * - **合并旧摘要**：每次把上一份摘要并进新摘要，故分支上永远只有「最后一条摘要」生效；
 * - **叶守卫（R9）**：旁路调用期间 swipe/rewind 则整体丢弃——摘要绝不能落到导航后的分支上。
 *
 * 被裁正文在落摘要前**完整归档进剧情库**（memory_search 可召回细节）：
 * 摘要管连续性，归档管细节，两者互补。
 */

import {
	rebuildHistory,
	activeSummary,
	SUMMARY_ENTRY_TYPE,
	type BranchEntryLike,
	type RpSummaryData,
} from "./assemble.ts";
import { buildRpSummaryPrompt } from "../scribe.ts";
import { formatState } from "../state.ts";
import { applyDraftRevisions } from "./draft-projection.ts";
import { listStoryFiles } from "./story-history.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { storyBranch } from "../conversation-mode.ts";
import { t } from "../i18n/index.ts";
import type { WorldState } from "../types.ts";

export { SUMMARY_ENTRY_TYPE };
export type { RpSummaryData };

/** 压缩后原样保留的最近拍数（续演点必须逐字，摘要只接更早的剧情） */
export const KEEP_RECENT_BEATS = 6;

/** 可裁正文的字数地板：低于此值不值得烧一次旁路调用（自动压缩用） */
export const MIN_COMPACT_CHARS = 2000;

/**
 * 手动压缩（/compact）的字数地板。用户明确点了压缩，就不该拿「攒得还不够多」
 * 把人挡回去——只要真有可裁的早期剧情就压。仍留一个下限：几百字的开局压了等于没压。
 */
export const MANUAL_MIN_COMPACT_CHARS = 500;

export interface CompactPlan {
	/** 覆盖到此条目为止（含）——装配时该条及之前不进历史 */
	coversThroughId: string;
	/** 待摘要的条目（已按分支顺序；agent 模式为空——正文在文件里） */
	covered: BranchEntryLike[];
	/** agent 模式：摘要落地后覆盖的全部文件名（含更早摘要已覆盖的） */
	coveredFiles?: string[];
	/** 覆盖的叙事拍数（用户消息条数） */
	turns: number;
	/** 序列化后的待摘要正文 */
	conversationText: string;
	/** 更早剧情的既有摘要（合并进本次摘要） */
	previousSummary?: string;
}

export interface ContextPressure {
	/** 本拍最近一次真实 prompt 侧 token 占用 */
	usedTokens: number;
	/** 当前模型上下文窗口上限 */
	contextWindow: number;
	/** 预留输出/安全空间（缺省取 min(16384, floor(contextWindow * 0.25))） */
	reserveTokens?: number;
}

interface PlanCompactionOptions {
	/** 每 N 个叙事拍压缩一次；<=0 表示关闭固定拍数触发（仍允许 contextPressure 被动触发） */
	everyNTurns: number;
	userName: string;
	charName: string;
	/** 保留最近拍数（缺省 KEEP_RECENT_BEATS） */
	keepRecentBeats?: number;
	/** 可裁正文字数地板（缺省 MIN_COMPACT_CHARS） */
	minChars?: number;
	/** 稿子目录（V3 双模式或 agent 模式，docs/PLAN-AGENT-CODING.md §七）：单位从「拍」换成「文件」，正文从文件读 */
	storyDir?: string;
	/** 已验证内容指纹一致的覆盖文件名集合（由 WorkspaceRecap 提供，优先于会话树上的 coveredFiles） */
	alreadyCoveredFiles?: ReadonlySet<string>;
	/** 文件模式下是否要求达到 everyNTurns 篇未覆盖章才按周期触发（扮演自动压缩传 true，agent 检查点/手动传 false） */
	requireCadence?: boolean;
	/** 项目级跨会话前情兜底（当前会话尚无 rp-summary 时合并 `<子项目>/前情提要.md`） */
	previousSummaryFallback?: string;
	/** 上下文吃紧被动触发信息（usedTokens > contextWindow - reserveTokens 时不受 everyNTurns 限制） */
	contextPressure?: ContextPressure;
}

/**
 * 序列化待摘要区间为对话文本。走 rebuildHistory 同一条路：
 * 补丁已套、过程条目不存在——摘要读到的与模型当时读到的是同一份正文。
 *
 * 先剔掉区间内的摘要条目：二次压缩时，上一份 rp-summary 会落在待摘要区间内，
 * 而它的 coversThroughId 指向的条目早已被裁走——rebuildHistory 找不到锚点便退守到
 * 「摘要条目之前全裁」，反而把本次要摘的正文全丢了。旧摘要的内容不靠这条路带回，
 * 由 previousSummary 单独入提示词。
 */
export function serializeForSummary(entries: BranchEntryLike[], userName: string, charName: string): string {
	const bodyOnly = entries.filter(
		(e) => e.type !== "compaction" && !(e.type === "custom" && e.customType === SUMMARY_ENTRY_TYPE),
	);
	const { history } = rebuildHistory(bodyOnly);
	return history.map((m) => `${m.role === "user" ? userName : charName}：${m.text}`).join("\n\n");
}

/**
 * 装配后送模历史的估算占用（字符/4，与讨论侧 discussionTokens 同一把尺）。
 * 扮演拍压缩后折算指示器用：压缩前/后各取一次，比值 × 最近一次真实占用 = 压缩后的上下文占用
 * （压的是装配，不改 pi 的消息列表，不算这一笔右下角会一直停在压缩前）。
 * 不传 promptRules——比值只要前后同尺，作者正则对比值无影响。
 */
export function historyTokens(branch: BranchEntryLike[]): number {
	const { history, summary } = rebuildHistory(branch);
	let n = 0;
	for (const m of history) n += Math.ceil(m.text.length / 4);
	if (summary) n += Math.ceil(summary.length / 4);
	return n;
}

/**
 * 压缩判定 + 切点计算（纯函数）。
 * 触发条件满足其一即可：
 * 1) 固定拍数：everyNTurns > 0 且分支上「活着的」叙事拍数 ≥ 保留拍数 + 周期；
 * 2) 被动吃紧：contextPressure 超过 contextWindow − reserveTokens（即使 everyNTurns = 0 也生效）。
 * 返回 null = 本拍不压缩。
 */
export function planCompaction(branch: BranchEntryLike[], opts: PlanCompactionOptions): CompactPlan | null {
	if (opts.storyDir !== undefined) return planFileCompaction(branch, opts, opts.storyDir);
	branch = applyDraftRevisions(storyBranch(branch), { omitEditRequests: true });
	const keep = opts.keepRecentBeats ?? KEEP_RECENT_BEATS;
	const minChars = opts.minChars ?? MIN_COMPACT_CHARS;

	// 已被上一份摘要覆盖的前缀不再参与
	const active = activeSummary(branch);
	const live = active ? branch.slice(active.cut) : branch;

	// 拍的边界 = 用户消息（含导入会话的 rp-import）；最近 keep 拍原样保留
	const beatStarts: number[] = [];
	for (let i = 0; i < live.length; i++) {
		const e = live[i];
		if (
			(e.type === "message" && e.message?.role === "user") ||
			(e.type === "custom_message" && e.customType === "rp-import")
		) {
			beatStarts.push(i);
		}
	}

	const turnDue = Number.isFinite(opts.everyNTurns) && opts.everyNTurns > 0 && beatStarts.length >= keep + opts.everyNTurns;
	let pressureDue = false;
	if (opts.contextPressure && opts.contextPressure.usedTokens > 0 && opts.contextPressure.contextWindow > 0) {
		const cw = opts.contextPressure.contextWindow;
		const reserve = opts.contextPressure.reserveTokens ?? Math.min(16384, Math.floor(cw * 0.25));
		pressureDue = opts.contextPressure.usedTokens > cw - reserve;
	}
	if (!turnDue && !pressureDue) return null;

	// 常规固定周期守住 keep 拍；仅因上下文吃紧被动触发且活拍不足 keep+1 时，退让保留拍数（至少留 1 拍、裁 1 拍），防死锁
	const effectiveKeep =
		turnDue || beatStarts.length > keep ? keep : Math.max(1, Math.min(keep, beatStarts.length - 1));
	if (beatStarts.length <= effectiveKeep) return null;

	const cutAt = beatStarts[beatStarts.length - effectiveKeep];
	if (cutAt <= 0) return null;
	const covered = live.slice(0, cutAt);
	const coversThroughId = covered[covered.length - 1]?.id;
	if (!coversThroughId) return null; // 无 id 的条目（异常树）不敢下刀

	const conversationText = serializeForSummary(covered, opts.userName, opts.charName);
	const effectiveMinChars = pressureDue ? Math.min(minChars, MANUAL_MIN_COMPACT_CHARS) : minChars;
	if (conversationText.length < effectiveMinChars) return null;

	const prev = active?.summary || opts.previousSummaryFallback?.trim() || undefined;
	const coveredFileSet = new Set<string>(active?.coveredFiles ?? []);
	for (const e of covered) {
		if (e.type === "custom_message" && e.customType === "rp-greeting") {
			coveredFileSet.add("000-开场.md");
		} else if (e.type === "message" && e.message?.role === "assistant") {
			const sf = (e.message.details as { storyFile?: unknown } | undefined)?.storyFile;
			if (typeof sf === "string" && sf.trim()) coveredFileSet.add(sf.trim());
		}
	}
	return {
		coversThroughId,
		covered,
		...(coveredFileSet.size > 0 ? { coveredFiles: [...coveredFileSet] } : {}),
		turns: beatStarts.length - effectiveKeep,
		conversationText,
		...(prev ? { previousSummary: prev } : {}),
	};
}

/**
 * 文件模式压缩（V3 双模式共用 & agent 子项目）：单位是 `story/*.md` 文件不是拍。
 * 触发满足其一即可：
 * 1) 固定节奏：`everyNTurns > 0` 且位于保留窗口 `keep` 之前的未覆盖文件达到阈值；
 * 2) 上下文吃紧：`contextPressure` 超过 `contextWindow - reserveTokens`（即使 `everyNTurns <= 0` 也生效）。
 */
function planFileCompaction(branch: BranchEntryLike[], opts: PlanCompactionOptions, storyDir: string): CompactPlan | null {
	const keep = opts.keepRecentBeats ?? KEEP_RECENT_BEATS;
	const minChars = opts.minChars ?? MIN_COMPACT_CHARS;

	const active = activeSummary(branch);
	const coveredNames = opts.alreadyCoveredFiles
		? new Set(opts.alreadyCoveredFiles)
		: new Set(latestCoveredFiles(branch));
	const files = listStoryFiles(storyDir);
	const uncoveredBeforeKeep = files.slice(0, Math.max(0, files.length - keep)).filter((f) => !coveredNames.has(f.name));

	const turnDue =
		Number.isFinite(opts.everyNTurns) &&
		opts.everyNTurns > 0 &&
		(opts.requireCadence ? uncoveredBeforeKeep.length >= opts.everyNTurns : uncoveredBeforeKeep.length > 0);

	let pressureDue = false;
	if (opts.contextPressure && opts.contextPressure.usedTokens > 0 && opts.contextPressure.contextWindow > 0) {
		const cw = opts.contextPressure.contextWindow;
		const reserve = opts.contextPressure.reserveTokens ?? Math.min(16384, Math.floor(cw * 0.25));
		pressureDue = opts.contextPressure.usedTokens > cw - reserve;
	}
	if (!turnDue && !pressureDue) return null;

	const effectiveKeep =
		turnDue || uncoveredBeforeKeep.length > 0
			? keep
			: Math.max(1, Math.min(keep, files.length - 1));
	const candidates = files.slice(0, Math.max(0, files.length - effectiveKeep)).filter((f) => !coveredNames.has(f.name));
	if (!candidates.length) return null;

	const parts: string[] = [];
	for (const f of candidates) {
		try { parts.push(`${f.name}\n\n${readFileSync(join(storyDir, f.name), "utf8")}`); } catch { continue; }
	}
	const conversationText = parts.join("\n\n");
	const effectiveMinChars = pressureDue ? Math.min(minChars, MANUAL_MIN_COMPACT_CHARS) : minChars;
	if (conversationText.length < effectiveMinChars) return null;

	const last = branch[branch.length - 1];
	const coversThroughId = last?.id ?? `story:${candidates[candidates.length - 1]!.name}`;
	const prev = opts.previousSummaryFallback?.trim() || active?.summary || undefined;
	return {
		coversThroughId,
		covered: [],
		coveredFiles: [...new Set([...coveredNames, ...candidates.map((f) => f.name)])],
		turns: candidates.length,
		conversationText,
		...(prev ? { previousSummary: prev } : {}),
	};
}

function latestCoveredFiles(branch: BranchEntryLike[]): string[] {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i]!;
		if (e.type !== "custom" || e.customType !== SUMMARY_ENTRY_TYPE) continue;
		const d = e.data as Partial<RpSummaryData> | undefined;
		return Array.isArray(d?.coveredFiles) ? d.coveredFiles.filter((x): x is string => typeof x === "string") : [];
	}
	return [];
}

export interface CompactRunDeps {
	/** 旁路文本调用：返回文本，或 {error} */
	sideText: (systemPrompt: string, userText: string) => Promise<string | { error: string }>;
	/** 摘要落树（CustomEntry：不进 pi 上下文，装配由引擎自管） */
	appendSummaryEntry: (data: RpSummaryData) => void;
	/** 叶守卫读数：调用前后各取一次，不等则丢弃 */
	getLeafId: () => string | null;
	/** 被裁正文归档进剧情库（供 memory_search 召回细节）；失败只丢召回能力 */
	archive?: (text: string) => Promise<void>;
	onActivity?: (detail: string) => void;
	/** 结构化的压缩起止（宿主转 compaction 帧；文案由这里给，不靠前端解析字符串） */
	onCompaction?: (e: { state: "start" | "end"; ok?: boolean; detail: string }) => void;
}

interface CompactRunInput {
	branch: BranchEntryLike[];
	state: WorldState;
	language: string;
	userName: string;
	charName: string;
	everyNTurns: number;
	keepRecentBeats?: number;
	minChars?: number;
	/** 稿子目录（V3 双模式或 agent 模式；给了就按文件计划） */
	storyDir?: string;
	/** 已验证内容指纹一致的覆盖文件名集合 */
	alreadyCoveredFiles?: ReadonlySet<string>;
	/** 文件模式下是否要求达到 everyNTurns 篇未覆盖章才触发 */
	requireCadence?: boolean;
	/** 项目级跨会话前情兜底（当前会话尚无 rp-summary 时合并 `<子项目>/前情提要.md`） */
	previousSummaryFallback?: string;
	/** 上下文吃紧被动触发信息 */
	contextPressure?: ContextPressure;
}

export type CompactOutcome =
	| { kind: "skipped"; reason: string }
	| { kind: "stale" }
	| { kind: "failed"; error: string }
	| { kind: "compacted"; summary: string; turns: number; chars: number; coveredFiles?: string[] };

/**
 * 一次压缩。任何失败都只跳过本次压缩，不影响正文——下一拍会再判一次。
 * 调用方保证：只对干净收笔的台上拍调用（中断半拍/戏外轮不压缩）。
 */
export async function runCompaction(deps: CompactRunDeps, input: CompactRunInput): Promise<CompactOutcome> {
	const plan = planCompaction(input.branch, {
		everyNTurns: input.everyNTurns,
		userName: input.userName,
		charName: input.charName,
		keepRecentBeats: input.keepRecentBeats,
		minChars: input.minChars,
		...(input.storyDir !== undefined ? { storyDir: input.storyDir } : {}),
		...(input.alreadyCoveredFiles !== undefined ? { alreadyCoveredFiles: input.alreadyCoveredFiles } : {}),
		...(input.requireCadence !== undefined ? { requireCadence: input.requireCadence } : {}),
		...(input.previousSummaryFallback ? { previousSummaryFallback: input.previousSummaryFallback } : {}),
		...(input.contextPressure ? { contextPressure: input.contextPressure } : {}),
	});
	if (!plan) return { kind: "skipped", reason: "not-due" };

	const leafBefore = deps.getLeafId();
	// 两种压缩的语义不同，文案必须分开：扮演压的是「拍」（真上下文，压完历史变短）；
	// agent 压的是「章」（正文文件，本就不在上下文里，产物只是【前情提要】的刷新）。
	const fileMode = plan.coveredFiles !== undefined;
	const startDetail = fileMode
		? t("正在刷新前情提要（{turns} 章 · {chars} 字）…", { turns: plan.turns, chars: plan.conversationText.length })
		: t("正在压缩前情（{turns} 拍 · {chars} 字）…", { turns: plan.turns, chars: plan.conversationText.length });
	deps.onActivity?.(startDetail);
	deps.onCompaction?.({ state: "start", detail: startDetail });

	const prompt = buildRpSummaryPrompt({
		conversationText: plan.conversationText,
		stateSnapshot: formatState(input.state),
		previousSummary: plan.previousSummary,
		language: input.language,
		userName: input.userName,
	});
	const resp = await deps.sideText(prompt.systemPrompt, prompt.userText);
	if (typeof resp !== "string") {
		const failDetail = fileMode
			? t("前情提要刷新失败：{error}", { error: resp.error })
			: t("压缩失败：{error}", { error: resp.error });
		deps.onCompaction?.({ state: "end", ok: false, detail: failDetail });
		return { kind: "failed", error: resp.error };
	}
	const summary = resp.trim();
	if (!summary) {
		const emptyErr = t("摘要为空");
		const failDetail = fileMode
			? t("前情提要刷新失败：{error}", { error: emptyErr })
			: t("压缩失败：{error}", { error: emptyErr });
		deps.onCompaction?.({ state: "end", ok: false, detail: failDetail });
		return { kind: "failed", error: emptyErr };
	}

	// R9 叶守卫：调用期间树动过（swipe/rewind/切线）→ 整体丢弃
	if (deps.getLeafId() !== leafBefore) {
		const staleMsg = t("压缩已丢弃（本拍期间切换了分支）");
		deps.onActivity?.(staleMsg);
		deps.onCompaction?.({ state: "end", ok: false, detail: staleMsg });
		return { kind: "stale" };
	}

	// 归档先于落摘要：正文一旦被摘要覆盖就不再进上下文，细节只能靠剧情库召回
	if (deps.archive) {
		try {
			await deps.archive(plan.conversationText);
		} catch {
			// 归档失败不挡压缩（只丢细节召回能力，连续性仍由摘要保底）
		}
	}

	deps.appendSummaryEntry({
		summary,
		coversThroughId: plan.coversThroughId,
		turns: plan.turns,
		chars: plan.conversationText.length,
		...(plan.coveredFiles ? { coveredFiles: plan.coveredFiles } : {}),
	});
	const doneDetail = fileMode
		? t("前情提要已刷新：{turns} 章 {chars} 字 → 摘要 {summaryChars} 字", { turns: plan.turns, chars: plan.conversationText.length, summaryChars: summary.length })
		: t("前情已压缩：{turns} 拍 {chars} 字 → 摘要 {summaryChars} 字", { turns: plan.turns, chars: plan.conversationText.length, summaryChars: summary.length });
	deps.onActivity?.(doneDetail);
	deps.onCompaction?.({ state: "end", ok: true, detail: doneDetail });
	return {
		kind: "compacted",
		summary,
		turns: plan.turns,
		chars: plan.conversationText.length,
		...(plan.coveredFiles ? { coveredFiles: plan.coveredFiles } : {}),
	};
}
