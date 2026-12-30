/**
 * 回合时间线：把一拍里「思考 / 工具 / 正文」按**发生顺序**串成一条段落序列。
 *
 * 旧结构是三条并行累加通道（streamText / streamThinking / activities），各占一个
 * 固定分区，屏上顺序由 JSX 写死 —— 时间关系在拼接时就丢了，所以永远是
 * 「思考一坨在上、正文一坨在下」。本模块改为单条有序序列：delta 追加到末段，
 * kind 变化或工具事件到达时开新段。
 *
 * D10 纪律：本模块只做分段与计数，绝不改写正文字符。
 */

import { t } from "./i18n/index.ts";
import type { PlanStepItem, WireActivity, WireChoice } from "./wire.ts";

/**
 * 时间线段：思考 / 工具步骤 / 正文，三选一，按发生顺序排列。
 *
 * text 段的 draft 标记（8/09 输出形式定案）：true = 稿段（稿纸工具产出的正文，
 * 一段 = 一次 draft_append / resync 重切的一段）；缺省 = 尾巴文本（状态栏等
 * text 通道直出）。稿段与尾巴段**永不互相并入**——修复重同步、旁白丢弃、
 * 定稿合并都靠这个标记区分「作品」与「过程文本」。
 */
export type TurnSegment =
	| { kind: "thinking"; text: string; startedAt?: number; endedAt?: number }
	| { kind: "text"; text: string; draft?: boolean }
	| { kind: "tool"; activities: WireActivity[]; startedAt?: number; endedAt?: number };

export type TimelineToolCategory =
	| "read"
	| "search"
	| "write"
	| "edit"
	| "commands"
	| "control"
	| "media"
	| "questions"
	| "tools";

export type TimelineGroup =
	| { kind: "text"; seg: Extract<TurnSegment, { kind: "text" }> }
	| { kind: "choice"; choice: WireChoice }
	| { kind: "process"; segs: TurnSegment[] };

export interface ProcessGroupSummary {
	title: string;
	detail: string;
	thinks: number;
	calls: number;
	notes: number;
	hasError: boolean;
	startedAt: number | null;
	endedAt: number | null;
	durationSec: number | null;
}

/** 单行合并后的工具步骤（一次调用 = 一行：进行中 / ✓ 完成 / ✗ 报错，不再裸吐原始返回体） */
export type PairedToolEntry =
	| { kind: "note"; detail: string; name?: string }
	| {
			kind: "call";
			name: string;
			detail: string;
			status: "running" | "done" | "error";
			errorDetail?: string;
			change?: WireActivity["change"];
	  };

/** 扮演时间线双轨切分结果：演前筹备轨（幕后备忘/思考/工具/清单） vs 正式正文轨（draft=true） */
export interface SplitRoleplayTimeline {
	prepSegs: TurnSegment[];
	proseSegs: Array<Extract<TurnSegment, { kind: "text" }>>;
	hasProse: boolean;
}

/** 段是不是稿段（draft_write/append/resync 产出的正文） */
const isDraftSeg = (s: TurnSegment | undefined): boolean => !!s && s.kind === "text" && s.draft === true;

/**
 * 思考量的粗略 token 估算（折叠态摘要用）。
 *
 * 思维链多为中英混排：CJK 约 1 token/字，ASCII 约 1 token/4 字符。
 * 这是展示用的量级指示，不是计费口径——不追求精确，但要在中文长思考上
 * 不至于低报 4 倍（按纯 /4 估会）。
 */
export function estimateTokens(text: string): number {
	let cjk = 0;
	let other = 0;
	for (const ch of text) {
		const c = ch.codePointAt(0) ?? 0;
		// CJK 统一表意文字 + 扩展A + 兼容表意 + 日文假名 + 中文标点
		if (
			(c >= 0x3040 && c <= 0x30ff) ||
			(c >= 0x3400 && c <= 0x4dbf) ||
			(c >= 0x4e00 && c <= 0x9fff) ||
			(c >= 0xf900 && c <= 0xfaff) ||
			(c >= 0x3000 && c <= 0x303f) ||
			(c >= 0xff00 && c <= 0xffef)
		) {
			cjk++;
		} else {
			other++;
		}
	}
	return Math.max(1, Math.round(cjk + other / 4));
}

/** 折叠摘要用的紧凑计数：≥1000 显示 1.2K */
export function formatTokenCount(n: number): string {
	if (n >= 1000) {
		const k = n / 1000;
		return `${k >= 10 ? Math.round(k) : k.toFixed(1)}K`;
	}
	return String(n);
}

/**
 * 追加流式增量：与末段同类则并入，否则开新段。
 * 返回新数组（React 状态不可变更新）。
 *
 * draft=true 表示稿件流（draft_write / draft_append 参数转发）：
 * - reset=true（draft_write 重交的首个分片）——旧稿**所有稿段**清掉，从新段重新开始
 *   （与服务端 replaceDraftSegment 同语义；只清稿段，尾巴/思考/工具照留）。
 * - reset=false——并入末尾**稿段**；末段不是稿段（思考/工具/尾巴刚插过）则开新稿段，
 *   屏上的故事就是一段段长出来的（M-E 分段续写形态）。
 * 非 draft 的 text（状态栏等尾巴）只并入非稿 text 段——稿段永不吃尾巴增量，
 * 尾巴也永不黏进稿段。
 */
function sealSegmentEnd(seg: TurnSegment, now: number): TurnSegment {
	if ((seg.kind === "thinking" || seg.kind === "tool") && seg.endedAt === undefined) {
		return { ...seg, endedAt: now };
	}
	return seg;
}

export function appendDelta(
	segs: TurnSegment[],
	kind: "text" | "thinking",
	delta: string,
	draft = false,
	reset = false,
	now = Date.now(),
): TurnSegment[] {
	if (!delta) return segs;
	if (draft && kind === "text") {
		if (reset) {
			// 新一稿：清掉所有稿段，新稿从末尾开新段（思考/工具/尾巴保留原位）
			const kept = segs.filter((s) => !isDraftSeg(s));
			return [...kept, { kind: "text", text: delta, draft: true }];
		}
		const last = segs[segs.length - 1];
		if (last && last.kind === "text" && last.draft === true) {
			// 同段分片并入正在写的稿段
			return [...segs.slice(0, -1), { kind: "text", text: last.text + delta, draft: true }];
		}
		// 新段落（上一事件是思考/工具/尾巴）：开新稿段
		const prefix = last ? [...segs.slice(0, -1), sealSegmentEnd(last, now)] : segs;
		return [...prefix, { kind: "text", text: delta, draft: true }];
	}
	const last = segs[segs.length - 1];
	if (last && last.kind === kind && !isDraftSeg(last)) {
		if (kind === "thinking" && last.kind === "thinking") {
			const merged: TurnSegment = {
				kind: "thinking",
				text: last.text + delta,
				startedAt: last.startedAt ?? now,
				endedAt: now,
			};
			return [...segs.slice(0, -1), merged];
		}
		const merged: TurnSegment = { kind: "text", text: last.text + delta };
		return [...segs.slice(0, -1), merged];
	}
	const prefix = last ? [...segs.slice(0, -1), sealSegmentEnd(last, now)] : segs;
	if (kind === "thinking") {
		return [...prefix, { kind: "thinking", text: delta, startedAt: now, endedAt: now }];
	}
	return [...prefix, { kind: "text", text: delta }];
}

/**
 * 稿件分段重同步（draft_resync 帧）：修复 / 重交后，屏上**全部稿段**原位替换成
 * 服务端按空行重切的新分段——该段原地变新，无重复、不塌段、位置不动。
 * 与服务端 workspace.resyncDraftSegments 同源语义。
 * 插入位置 = 原第一个稿段的位置（前面的思考/工具/尾巴不动）；无稿段则接在末尾。
 */
export function resyncDraftSegs(segs: TurnSegment[], parts: string[]): TurnSegment[] {
	const firstIdx = segs.findIndex((s) => isDraftSeg(s));
	const kept = segs.filter((s) => !isDraftSeg(s));
	const drafts: TurnSegment[] = parts
		.filter((p) => p.trim().length > 0)
		.map((p) => ({ kind: "text", text: p, draft: true }));
	if (firstIdx < 0) return [...kept, ...drafts];
	// 第一个稿段之前全是非稿段，故 kept 的前 firstIdx 个元素即原稿段前的所有段
	return [...kept.slice(0, firstIdx), ...drafts, ...kept.slice(firstIdx)];
}

/**
 * 追加工具步骤：与末段同为工具则并入同一段（连续调用聚成一组，不逐条占行），
 * 否则开新段。
 */
export function appendActivity(segs: TurnSegment[], activity: WireActivity, now = Date.now()): TurnSegment[] {
	const last = segs[segs.length - 1];
	if (last && last.kind === "tool") {
		const merged: TurnSegment = {
			kind: "tool",
			activities: [...last.activities, activity],
			startedAt: last.startedAt ?? now,
			endedAt: now,
		};
		return [...segs.slice(0, -1), merged];
	}
	const prefix = last ? [...segs.slice(0, -1), sealSegmentEnd(last, now)] : segs;
	return [...prefix, { kind: "tool", activities: [activity], startedAt: now, endedAt: now }];
}

/**
 * 丢弃末尾的中间态正文段（server 发 stream:clear —— 该轮正文是调工具前的
 * 计划旁白，不算成品）。思考段与工具段保留：它们本就是过程记录。
 *
 * 只删末尾连续的**非稿** text 段——稿段是作品不是旁白，任何清场都不碰；
 * 前面轮次已定稿的正文也不动。
 */
export function dropTrailingText(segs: TurnSegment[]): TurnSegment[] {
	let end = segs.length;
	while (end > 0) {
		const s = segs[end - 1];
		if (s.kind !== "text" || s.draft === true) break;
		end--;
	}
	return end === segs.length ? segs : segs.slice(0, end);
}

/** 末尾中间态正文（stream:clear 前留档成 note 用）；稿段不算旁白，无则空串 */
export function trailingText(segs: TurnSegment[]): string {
	let out = "";
	for (let i = segs.length - 1; i >= 0; i--) {
		const s = segs[i];
		if (s.kind !== "text" || s.draft === true) break;
		out = s.text + out;
	}
	return out;
}

/** 时间线里的正文合流（定稿正文 = 所有 text 段顺序拼接） */
export function textOf(segs: TurnSegment[]): string {
	return segs
		.filter((s): s is Extract<TurnSegment, { kind: "text" }> => s.kind === "text")
		.map((s) => s.text)
		.join("");
}

/** 时间线里的思考合流（兼容旧 thinking 字段与「复制思维链」） */
export function thinkingOf(segs: TurnSegment[]): string {
	return segs
		.filter((s): s is Extract<TurnSegment, { kind: "thinking" }> => s.kind === "thinking")
		.map((s) => s.text.trim())
		.filter(Boolean)
		.join("\n\n");
}

/** 时间线里的工具步骤合流（兼容旧 activities 字段） */
export function activitiesOf(segs: TurnSegment[]): WireActivity[] {
	return segs.flatMap((s) => (s.kind === "tool" ? s.activities : []));
}

/** 段是否为空（纯空白的文本段不值得占位） */
function isEmptySeg(s: TurnSegment): boolean {
	return s.kind === "tool" ? s.activities.length === 0 : !s.text.trim();
}

/** 去掉空段（流式过程中会产生空壳段，定稿前清一遍） */
export function pruneEmpty(segs: TurnSegment[]): TurnSegment[] {
	return segs.filter((s) => !isEmptySeg(s));
}

/**
 * 由旧字段合成时间线（历史消息 / 重放没有分段信息时的兼容路径）。
 * 顺序取旧渲染的既有约定：思考 → 过程 → 正文。
 */
export function segmentsFromLegacy(o: {
	thinking?: string;
	activities?: WireActivity[];
	text?: string;
}): TurnSegment[] {
	const segs: TurnSegment[] = [];
	if (o.thinking?.trim()) segs.push({ kind: "thinking", text: o.thinking });
	if (o.activities?.length) segs.push({ kind: "tool", activities: o.activities });
	if (o.text?.trim()) segs.push({ kind: "text", text: o.text });
	return segs;
}

/**
 * 合并两条时间线（同一拍里多次定稿——中断续写 / 多轮 upsert）。
 * 直接首尾相接后归并相邻同类段，保持整体时序。
 * text 段只在 draft 标记一致时归并——稿段与尾巴段相邻也保持独立。
 */
export function concatSegments(a: TurnSegment[], b: TurnSegment[]): TurnSegment[] {
	const out: TurnSegment[] = [];
	for (const seg of [...a, ...b]) {
		const last = out[out.length - 1];
		if (!last) {
			out.push(seg);
			continue;
		}
		if (last.kind === "tool" && seg.kind === "tool") {
			out[out.length - 1] = {
				kind: "tool",
				activities: [...last.activities, ...seg.activities],
				...(last.startedAt ?? seg.startedAt ? { startedAt: last.startedAt ?? seg.startedAt } : {}),
				...(seg.endedAt ?? last.endedAt ? { endedAt: seg.endedAt ?? last.endedAt } : {}),
			};
		} else if (last.kind === "thinking" && seg.kind === "thinking") {
			out[out.length - 1] = {
				kind: "thinking",
				text: `${last.text.trimEnd()}\n\n${seg.text.trimStart()}`,
				...(last.startedAt ?? seg.startedAt ? { startedAt: last.startedAt ?? seg.startedAt } : {}),
				...(seg.endedAt ?? last.endedAt ? { endedAt: seg.endedAt ?? last.endedAt } : {}),
			};
		} else if (last.kind === "text" && seg.kind === "text" && last.draft !== true && seg.draft !== true) {
			// 两段尾巴文本相接：中间补空行，避免上一段末句与下一段首句黏连。
			// 稿段永不归并——段边界即 append/resync 的分段结构，塌了就回到一整块。
			out[out.length - 1] = {
				kind: "text",
				text: `${last.text.trimEnd()}\n\n${seg.text.trimStart()}`,
			};
		} else {
			out.push(seg);
		}
	}
	return out;
}

/** 纯前端工具分类器（与 src/activity-format.ts 同构，避免把后端 i18n 打包进前端 bundle） */
export function classifyToolCategory(toolName: string): TimelineToolCategory {
	const name = (toolName ?? "").trim().toLowerCase();
	if (!name) return "tools";
	if (
		name === "read" ||
		name === "ls" ||
		name === "find" ||
		name === "skill_read" ||
		name === "lorebook_read" ||
		name === "lorebook_list" ||
		name === "memory_read" ||
		name === "world_state_get" ||
		name === "panel_read" ||
		name === "previous_draft_read" ||
		name === "json_query" ||
		name === "story_read" ||
		name === "worldline_list" ||
		name === "card_overview" ||
		name === "card_check" ||
		name === "card_list"
	) {
		return "read";
	}
	if (
		name === "grep" ||
		name === "glob" ||
		name === "lorebook_search" ||
		name === "memory_search" ||
		name === "draft_search" ||
		name.includes("search")
	) {
		return "search";
	}
	if (
		name === "write" ||
		name === "story_compose" ||
		name === "stage_perform" ||
		name === "draft_write" ||
		name === "draft_append" ||
		name === "draft_seal" ||
		name === "lorebook_write" ||
		name === "memory_write" ||
		name === "panel_write" ||
		name === "skill_save" ||
		name === "worldline_store" ||
		name === "card_create"
	) {
		return "write";
	}
	if (
		name === "edit" ||
		name === "draft_edit" ||
		name === "previous_draft_edit" ||
		name === "memory_update" ||
		name === "memory_delete" ||
		name === "world_state_update" ||
		name === "panel_close"
	) {
		return "edit";
	}
	if (name === "bash" || name === "pwsh" || name === "exec_command") return "commands";
	if (name === "project_control") return "control";
	if (
		name === "show_image" ||
		name === "show_audio" ||
		name === "show_video" ||
		name === "show_html" ||
		name === "tts" ||
		name === "screenshot" ||
		name === "card_preview"
	) {
		return "media";
	}
	if (name === "ask" || name === "ask_director") return "questions";
	return "tools";
}

function cleanPreviewLine(raw: string, maxChars: number): string {
	const cleaned = raw
		.replace(/^[\s#>*\-•]+/, "")
		.replace(/^\d+[.)、]\s*/, "")
		.replace(/\*\*|__|`/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return "";
	return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

/**
 * 抽取思考摘要单行预览（参考 DeepSeek harness：流式时优先取最新已落行段落，避免逐字抖动）。
 */
export function extractThinkingPreview(text: string, maxChars = 64, live = false): string {
	if (!text) return "";
	const lines = text.split(/\r?\n/);
	if (live && lines.length > 1) {
		for (let i = lines.length - 2; i >= 0; i--) {
			const c = cleanPreviewLine(lines[i] ?? "", maxChars);
			if (c) return c;
		}
	}
	for (let i = lines.length - 1; i >= 0; i--) {
		const c = cleanPreviewLine(lines[i] ?? "", maxChars);
		if (c) return c;
	}
	return "";
}

/** 从时间线中提取本轮最新一份任务进度勾选卡（取末次 update_plan 快照；清空则返回 null） */
export function extractLatestPlan(segments: TurnSegment[]): PlanStepItem[] | null {
	let latest: PlanStepItem[] | null = null;
	for (const seg of segments) {
		if (seg.kind !== "tool") continue;
		for (const act of seg.activities) {
			if (act.kind === "tool_end" && Array.isArray(act.plan)) {
				latest = act.plan.length > 0 ? act.plan : null;
			}
		}
	}
	return latest;
}

/**
 * 将平铺的时间线段聚为交替的「过程组」、「选择卡留痕」与「正文块」。
 * 纯空白 text 段不会打断相邻过程组，防止模型工具间输出换行把过程切碎。
 * 当 `extractChoices` 为 true（写作模式交错时间线）时：
 * - 将已决 `ask` 活动提取为独立原地留痕卡片；
 * - 将纯 UI 透传的 `update_plan` 活动从过程折叠条里剥离（改由独立进度勾选卡统一展示，避免刷屏）。
 */
export function groupTimelineSegments(
	segments: TurnSegment[],
	opts?: { extractChoices?: boolean },
): TimelineGroup[] {
	const extractChoices = opts?.extractChoices === true;
	const groups: TimelineGroup[] = [];
	const pushProcess = (seg: TurnSegment) => {
		const last = groups[groups.length - 1];
		if (last && last.kind === "process") {
			last.segs.push(seg);
		} else {
			groups.push({ kind: "process", segs: [seg] });
		}
	};
	for (const seg of segments) {
		if (seg.kind === "text") {
			if (!seg.text.trim()) continue;
			groups.push({ kind: "text", seg });
			continue;
		}
		if (seg.kind === "thinking") {
			if (!seg.text.trim()) continue;
			pushProcess(seg);
			continue;
		}
		if (seg.activities.length === 0) continue;
		const hasSpecial =
			extractChoices &&
			seg.activities.some((a) => (a.kind === "tool_end" && a.choice) || a.name === "update_plan");
		if (!hasSpecial) {
			pushProcess(seg);
			continue;
		}
		// 拆分含 ask 留痕或 update_plan 透传的工具段：保留前后其他工具
		let buf: WireActivity[] = [];
		const flushBuf = () => {
			if (buf.length > 0) {
				pushProcess({
					kind: "tool",
					activities: buf,
					...(seg.startedAt !== undefined ? { startedAt: seg.startedAt } : {}),
					...(seg.endedAt !== undefined ? { endedAt: seg.endedAt } : {}),
				});
				buf = [];
			}
		};
		for (let i = 0; i < seg.activities.length; i++) {
			const act = seg.activities[i]!;
			if (act.name === "update_plan") {
				continue;
			}
			if (act.kind === "tool_end" && act.choice) {
				// 顺手剥掉紧挨在前面对应的 ask tool_start，避免空挂一个只起头不收尾的折叠项
				if (buf.length > 0 && buf[buf.length - 1]!.kind === "tool_start" && buf[buf.length - 1]!.name === act.name) {
					buf.pop();
				}
				flushBuf();
				groups.push({ kind: "choice", choice: act.choice });
				continue;
			}
			buf.push(act);
		}
		flushBuf();
	}
	return groups;
}

function liveCategoryTitle(cat: TimelineToolCategory, roleplay: boolean): string {
	switch (cat) {
		case "read":
			return t("查阅资料中");
		case "search":
			return t("检索设定中");
		case "write":
			return t("撰写落盘中");
		case "edit":
			return t("修订文件中");
		case "commands":
			return t("执行命令中");
		case "control":
			return t("调用项目中");
		case "media":
			return t("生成媒体中");
		case "questions":
			return t("等待定夺");
		default:
			return roleplay ? t("扮演中") : t("处理中");
	}
}

function doneCategoryNoun(cat: TimelineToolCategory): string {
	switch (cat) {
		case "read":
			return t("查阅资料");
		case "search":
			return t("检索设定");
		case "write":
			return t("写入文件");
		case "edit":
			return t("修订内容");
		case "commands":
			return t("执行命令");
		case "control":
			return t("项目控制");
		case "media":
			return t("媒体处理");
		case "questions":
			return t("询问定夺");
		default:
			return t("调用工具");
	}
}

function isHumanDetail(detail: string | undefined): detail is string {
	const trimmed = (detail ?? "").trim();
	if (!trimmed) return false;
	return !((trimmed.startsWith("{") || trimmed.startsWith("[")) && /"\w+"\s*:/.test(trimmed));
}

/** 计算过程组的语义标题、实时子摘要、步数与起止时间 */
export function summarizeProcessGroup(
	segs: TurnSegment[],
	active: boolean,
	roleplay = false,
): ProcessGroupSummary {
	let thinks = 0;
	let calls = 0;
	let notes = 0;
	let hasError = false;
	let startedAt: number | null = null;
	let endedAt: number | null = null;
	const categories: TimelineToolCategory[] = [];
	let lastToolStart: WireActivity | null = null;
	let lastNoteDetail = "";
	let lastThinkingText = "";

	for (const seg of segs) {
		if (seg.kind === "thinking") {
			if (seg.text.trim()) {
				thinks++;
				lastThinkingText = seg.text;
			}
			if (typeof seg.startedAt === "number") {
				startedAt = startedAt === null ? seg.startedAt : Math.min(startedAt, seg.startedAt);
			}
			if (typeof seg.endedAt === "number") {
				endedAt = endedAt === null ? seg.endedAt : Math.max(endedAt, seg.endedAt);
			}
		} else if (seg.kind === "tool") {
			if (typeof seg.startedAt === "number") {
				startedAt = startedAt === null ? seg.startedAt : Math.min(startedAt, seg.startedAt);
			}
			if (typeof seg.endedAt === "number") {
				endedAt = endedAt === null ? seg.endedAt : Math.max(endedAt, seg.endedAt);
			}
			for (const act of seg.activities) {
				if (act.kind === "tool_start") {
					calls++;
					lastToolStart = act;
					const cat = classifyToolCategory(act.name);
					if (!categories.includes(cat)) categories.push(cat);
				} else if (act.kind === "tool_end") {
					if (act.isError) hasError = true;
				} else if (act.kind === "note") {
					notes++;
					if (act.detail?.trim()) lastNoteDetail = act.detail.trim();
				}
			}
		}
	}

	const lastSeg = segs[segs.length - 1];
	let title: string;
	let detail = "";

	if (active) {
		if (lastSeg?.kind === "thinking") {
			title = roleplay ? t("构思中") : t("思考中");
			detail = extractThinkingPreview(lastSeg.text, 56, true);
		} else if (lastToolStart) {
			title = liveCategoryTitle(classifyToolCategory(lastToolStart.name), roleplay);
			detail = isHumanDetail(lastToolStart.detail) ? lastToolStart.detail : "";
		} else if (lastNoteDetail) {
			title = roleplay ? t("扮演中") : t("处理中");
			detail = lastNoteDetail;
		} else {
			title = roleplay ? t("扮演中") : t("工作中");
		}
	} else {
		if (categories.length === 0) {
			title = thinks > 0 ? t("深度思考") : roleplay ? t("本轮历程") : t("过程记录");
			detail = thinks > 0 ? extractThinkingPreview(lastThinkingText, 56, false) : lastNoteDetail;
		} else if (categories.length === 1) {
			title = doneCategoryNoun(categories[0]!);
			detail = lastToolStart && isHumanDetail(lastToolStart.detail) ? lastToolStart.detail : "";
		} else if (categories.length === 2) {
			title = t("{a}与{b}", { a: doneCategoryNoun(categories[0]!), b: doneCategoryNoun(categories[1]!) });
		} else {
			title = t("{a}、{b}等", { a: doneCategoryNoun(categories[0]!), b: doneCategoryNoun(categories[1]!) });
		}
	}

	const durationSec =
		startedAt !== null && endedAt !== null && endedAt >= startedAt
			? Math.round((endedAt - startedAt) / 1000)
			: null;

	return { title, detail, thinks, calls, notes, hasError, startedAt, endedAt, durationSec };
}

/** 清理工具报错摘要：仅保留人可读的一行错误提示，剔除大段 JSON/Frontmatter 噪音 */
export function cleanToolErrorSummary(raw: string | undefined, maxChars = 140): string {
	const text = (raw ?? "").replace(/\s+/g, " ").trim();
	if (!text) return "";
	if ((text.startsWith("{") || text.startsWith("[")) && /"\w+"\s*:/.test(text)) {
		try {
			const parsed = JSON.parse(text) as { error?: unknown; message?: unknown; reason?: unknown };
			const msg =
				typeof parsed?.error === "string"
					? parsed.error
					: typeof parsed?.message === "string"
						? parsed.message
						: typeof parsed?.reason === "string"
							? parsed.reason
							: "";
			if (msg.trim()) return msg.trim().length > maxChars ? `${msg.trim().slice(0, maxChars)}…` : msg.trim();
		} catch {
			/* fall through */
		}
	}
	return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/**
 * 将一段活动流中的 tool_start / tool_end 配对合并为清爽的单行步骤：
 * - 正常成功时仅标记 status="done"，绝不将原始文件内容、skill JSON 或 YAML frontmatter 裸吐到界面；
 * - 仅在出错时附带精简 errorDetail，以及保留 write/edit 的 diff change。
 */
export function pairToolActivities(activities: WireActivity[]): PairedToolEntry[] {
	const entries: PairedToolEntry[] = [];
	const pendingByName = new Map<string, number[]>();
	const pendingAll: number[] = [];

	const takePending = (name: string): number | undefined => {
		const bucket = pendingByName.get(name);
		if (bucket && bucket.length > 0) {
			const idx = bucket.shift()!;
			const allPos = pendingAll.indexOf(idx);
			if (allPos >= 0) pendingAll.splice(allPos, 1);
			return idx;
		}
		if (pendingAll.length > 0) {
			const idx = pendingAll.shift()!;
			const item = entries[idx];
			if (item && item.kind === "call") {
				const b = pendingByName.get(item.name);
				if (b) {
					const pos = b.indexOf(idx);
					if (pos >= 0) b.splice(pos, 1);
				}
			}
			return idx;
		}
		return undefined;
	};

	for (const a of activities) {
		if (a.kind === "note") {
			const detail = (a.detail ?? "").trim();
			if (detail) entries.push({ kind: "note", detail, ...(a.name ? { name: a.name } : {}) });
			continue;
		}
		if (a.kind === "tool_start") {
			const idx = entries.length;
			entries.push({
				kind: "call",
				name: a.name,
				detail: (a.detail ?? "").trim(),
				status: "running",
				...(a.change ? { change: a.change } : {}),
			});
			const bucket = pendingByName.get(a.name) ?? [];
			bucket.push(idx);
			pendingByName.set(a.name, bucket);
			pendingAll.push(idx);
			continue;
		}
		if (a.kind === "tool_end") {
			const matchIdx = takePending(a.name);
			const isErr = a.isError === true;
			const errTxt = isErr ? cleanToolErrorSummary(a.detail) : "";
			if (matchIdx !== undefined) {
				const target = entries[matchIdx];
				if (target && target.kind === "call") {
					target.status = isErr ? "error" : "done";
					if (errTxt) target.errorDetail = errTxt;
				}
			} else if (isErr) {
				entries.push({
					kind: "call",
					name: a.name,
					detail: "",
					status: "error",
					...(errTxt ? { errorDetail: errTxt } : {}),
				});
			}
		}
	}
	return entries;
}

/**
 * 切分扮演模式时间线为「演前筹备轨（幕后备忘 / 思考 / 工具 / 任务清单）」与「正式正文轨（draft=true）」：
 * - 新链路：stage_perform 正式正文统一带 draft=true，幕后步骤一/二/三备忘不带 draft，天然严格分轨；
 * - 流式筹备期（live=true 且尚未出现 draft=true）：全部属于筹备轨，交错平铺展示；
 * - 旧历史兼容（live=false 且无 draft=true）：若非 prepOnly，则 text 段归正式正文、其余归筹备轨。
 */
export function splitRoleplayTimeline(
	segments: TurnSegment[],
	opts?: { live?: boolean; prepOnly?: boolean },
): SplitRoleplayTimeline {
	if (opts?.prepOnly) {
		const prepSegs = segments.filter((s) => !(s.kind === "text" && s.draft === true));
		return { prepSegs, proseSegs: [], hasProse: false };
	}
	let lastDraftIdx = -1;
	for (let i = segments.length - 1; i >= 0; i--) {
		const s = segments[i]!;
		if (s.kind === "text" && s.draft === true) {
			lastDraftIdx = i;
			break;
		}
	}
	if (lastDraftIdx >= 0) {
		const prepSegs: TurnSegment[] = [];
		const proseSegs: Array<Extract<TurnSegment, { kind: "text" }>> = [];
		for (let i = 0; i < segments.length; i++) {
			const s = segments[i]!;
			// 新链路 stage_perform 正文（draft=true）以及旧 v1.7.2 跟在 draft_write 后的尾部状态栏文本（i > lastDraftIdx）归正文轨
			if (s.kind === "text" && (s.draft === true || i > lastDraftIdx)) {
				if (s.text.trim()) proseSegs.push(s);
			} else {
				prepSegs.push(s);
			}
		}
		return { prepSegs, proseSegs, hasProse: proseSegs.length > 0 };
	}
	if (opts?.live) {
		return { prepSegs: segments, proseSegs: [], hasProse: false };
	}
	// 定稿兜底兼容：旧扮演消息没有 draft=true 标记，按 text=正文、非 text=过程拆开
	const prepSegs: TurnSegment[] = [];
	const proseSegs: Array<Extract<TurnSegment, { kind: "text" }>> = [];
	for (const s of segments) {
		if (s.kind === "text") {
			if (s.text.trim()) proseSegs.push(s);
		} else {
			prepSegs.push(s);
		}
	}
	return { prepSegs, proseSegs, hasProse: proseSegs.length > 0 };
}
