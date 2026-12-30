/**
 * 台上装配器（PLAN-RP-HARNESS M1）——旧 director.ts 的转世。
 *
 * 职责：把「当前分支 + 素材」装配成一次 LLM 调用的完整上下文。
 * - system prompt 会话内字节稳定（R3，利于前缀缓存）；动态内容全走末端注入
 * - 历史 = f(分支)：往拍只留定稿正文（补丁已套、工具痕迹不存在），过程不进历史
 * - 世界状态 = f(分支)：从 rp-state 快照重建（R4）
 *
 * M3 起台上有三件只读检索工具（lorebook_search / memory_search / world_state_get），
 * 提示词在此声明用法纪律；写入类工具仍然没有（记账归场记独占，R8）。
 * 本模块纯函数、零 pi 依赖、可单测。
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { applyMacros } from "../card.ts";
import { applyCardSkin } from "../cardSkin.ts";
import { applyDraftOps, type DraftMsgLike } from "../draft.ts";
import { getUiLocale } from "../i18n/index.ts";
import { cleanAssistantText } from "../postprocess.ts";
import { formatState, defaultState } from "../state.ts";
import { isBackstageText } from "../stance.ts";
import { storyBranch } from "../conversation-mode.ts";
import type { DisplayRule } from "../cardfront.ts";
import { hasDepthLimits, rulesAtDepth } from "../cardfront.ts";
import type { CharacterCard, LorebookEntry, MacroContext, RpConfig, WorldState } from "../types.ts";
import type { UserRules } from "../user-rules.ts";
import { listWorkspaceLoreBooks } from "../workspace-lore.ts";

// ---------------- 分支 → 历史 ----------------

/** 会话树条目的结构子集（不引 @liyuan/agent-runtime 类型，保持 src/ 独立） */
export interface BranchEntryLike {
	/** 树上条目 id（前情摘要用它锚定「覆盖到哪」） */
	id?: string;
	/** 父节点 id（用于变体/分支溯源） */
	parentId?: string | null;
	type?: string;
	customType?: string;
	content?: unknown;
	data?: unknown;
	display?: boolean;
	message?: { role?: string; content?: unknown; stopReason?: string; details?: Record<string, unknown> };
}

/** 装配产物里的一条历史消息（引擎再转 @liyuan/ai Message） */
export interface BeatMsg {
	role: "user" | "assistant";
	text: string;
}

const textOf = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((p) =>
			p && typeof p === "object" && (p as { type?: unknown }).type === "text"
				? String((p as { text?: unknown }).text ?? "")
				: "",
		)
		.join("");
};

/** 叙事向 custom 消息 → 历史角色映射；不在表内的 custom 不进送模流 */
const CUSTOM_AS_ASSISTANT = new Set(["rp-greeting", "rp-edited-reply"]);
const CUSTOM_AS_USER = new Set(["rp-import"]);

interface RebuiltHistory {
	history: BeatMsg[];
	/** 最后一条用户消息原文（postHistory 宏 / 求方向判定用） */
	lastUserText: string;
	/** 最后一条台上叙事文本（开场白计入，幕后轮的回复不计） */
	lastNarrativeText: string;
	/** 前情提要：被摘要覆盖的早期剧情（rp-summary / 旧 compaction 条目）；无则 undefined */
	summary?: string;
}

/** 前情摘要的会话树条目类型（CustomEntry：不进 pi 上下文，装配由台上引擎自管） */
export const SUMMARY_ENTRY_TYPE = "rp-summary";

/** rp-summary 条目的 data 形状 */
export interface RpSummaryData {
	/** 接力摘要正文（已合并更早的摘要） */
	summary: string;
	/** 覆盖到哪条为止（含）——该条及其之前的条目不再进历史 */
	coversThroughId: string;
	/** 本次摘要覆盖的叙事拍数（过程条用） */
	turns?: number;
	/** 被摘要替换的原文字数（过程条用） */
	chars?: number;
	/** agent 模式：本摘要覆盖的稿子文件名（docs/PLAN-AGENT-CODING.md §七） */
	coveredFiles?: string[];
}

const summaryDataOf = (e: BranchEntryLike): RpSummaryData | null => {
	if (e.type !== "custom" || e.customType !== SUMMARY_ENTRY_TYPE) return null;
	const d = e.data as Partial<RpSummaryData> | undefined;
	if (!d || typeof d !== "object") return null;
	if (typeof d.summary !== "string" || !d.summary.trim()) return null;
	if (typeof d.coversThroughId !== "string" || !d.coversThroughId) return null;
	return d as RpSummaryData;
};

/**
 * 分支上生效的前情摘要 = **最后一条**摘要条目（每次压缩都把上一份合并进来，故后者全覆盖前者）。
 * 兼容旧会话里 pi 写的 `compaction` 条目：覆盖边界取 firstKeptEntryId 的前一条。
 * 返回 cut = 需要从历史里去掉的条目数（分支前缀长度）。
 */
export function activeSummary(branch: BranchEntryLike[]): { summary: string; cut: number; coveredFiles?: string[] } | null {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		const data = summaryDataOf(e);
		if (data) {
			const at = branch.findIndex((x) => x.id === data.coversThroughId);
			// 覆盖锚点找不到（异常树）时退守到摘要条目自身之前
			return {
				summary: data.summary,
				cut: at >= 0 ? at + 1 : i,
				...(Array.isArray(data.coveredFiles) && data.coveredFiles.length > 0 ? { coveredFiles: data.coveredFiles } : {}),
			};
		}
		// 旧会话：pi 的 compaction 条目（summary + firstKeptEntryId）
		if (e.type === "compaction") {
			const legacy = e as unknown as { summary?: unknown; firstKeptEntryId?: unknown };
			if (typeof legacy.summary !== "string" || !legacy.summary.trim()) continue;
			const keptAt =
				typeof legacy.firstKeptEntryId === "string"
					? branch.findIndex((x) => x.id === legacy.firstKeptEntryId)
					: -1;
			return { summary: legacy.summary, cut: keptAt >= 0 ? keptAt : i };
		}
	}
	return null;
}

/**
 * 分支条目 → 往拍历史。
 * 补丁（rp-draft-op）先套用；assistant 文本过 cleanAssistantText；
 * 工具调用/思考块/账本快照等过程条目一律不进历史（R3：装配时就不存在）。
 * 相邻同角色文本合并（API 安全）。
 *
 * promptRules：作者正则里 promptOnly / 破坏性那批（对齐酒馆送模侧，engine.js:352）。
 * 挂在**策略引擎之前**跑——cleanAssistantText 的 unwrap 会先拆掉 <w2g> 等标签，
 * 正则必须先于它应用（与显示层「禁止 unwrap 先于作者正则」同一条纪律）。
 *
 * 规则带 minDepth/maxDepth 时按深度筛（酒馆 depth：从最新往回数，0＝最新）。
 * **计数单位是合并后的历史条目**，不是分支上的原始 message：一拍在梨园是十几条
 * message（多轮工具＋多段正文），在酒馆眼里是一条消息；按原始条目数就会让一拍吃掉
 * 十几个 depth，作者写的 maxDepth:2 会连最新那条都落空。深度取自**正则之前**的
 * 分组（同酒馆按 coreChat 下标算），否则「规则清空了某条 → 条目数变了 → 深度变了」自我循环。
 *
 * M4：有 rp-summary 时，被覆盖的早期条目整段不进历史，改由 summary 字段回读为【前情提要】。
 */
export function rebuildHistory(
	branch: BranchEntryLike[],
	promptRules: DisplayRule[] = [],
	macros: { charName: string; userName: string } = { charName: "", userName: "" },
): RebuiltHistory {
	branch = applyDraftRevisions(storyBranch(branch), { omitEditRequests: true });
	const active = activeSummary(branch);
	const live = active ? branch.slice(active.cut) : branch;

	// 1) 取叙事相关条目为 MsgLike 流（保留 rp-draft-op 供补丁函数消费）
	const stream: Array<DraftMsgLike & { _role: "user" | "assistant" }> = [];
	for (const e of live) {
		if (e.type === "message" && e.message) {
			const r = e.message.role;
			if (r === "user" || r === "assistant") {
				// 扮演模式下的戏外 OOC 答复（liyuanOocReply）不进戏内剧情历史，仅由 shared-view 抽为 OOC 共识
				if (r === "assistant" && e.message.details?.liyuanOocReply === true) {
					if (stream.length > 0 && stream[stream.length - 1]?._role === "user") stream.pop();
					continue;
				}
				// A choice answered during the beat belongs to that beat's user input. Dropping
				// it makes the resulting continuation look like an unrequested model decision.
				const choices = e.message.details?.rpChoices;
				if (r === "assistant" && Array.isArray(choices)) {
					const answers = choices.filter((c) => typeof c?.answer === "string").map((c) => c.answer);
					for (let i = stream.length - 1; answers.length && i >= 0; i--) {
						if (stream[i]._role !== "user") continue;
						stream[i].content = [textOf(stream[i].content), ...answers].join("\n\n");
						break;
					}
				}
				stream.push({ role: r, content: e.message.content, _role: r });
			}
			continue;
		}
		if (e.type === "custom_message" && typeof e.customType === "string") {
			if (e.customType === "rp-draft-op") {
				stream.push({ role: "custom", customType: e.customType, content: e.content, _role: "assistant" });
			} else if (CUSTOM_AS_ASSISTANT.has(e.customType)) {
				stream.push({ role: "custom", customType: e.customType, content: e.content, _role: "assistant" });
			} else if (CUSTOM_AS_USER.has(e.customType)) {
				stream.push({ role: "custom", customType: e.customType, content: e.content, _role: "user" });
			}
			// 其余 custom（rp-audio 等展示件）不进送模流
		}
	}

	// 2) 套补丁（rp-draft-op 出流；assistant 文本被定点替换）
	const { messages: patched } = applyDraftOps(stream);

	// 2.5) 深度归属：按角色游程分组（＝第 3 步的相邻合并），组数即酒馆眼里的消息数
	const roleOf = (m: DraftMsgLike): "user" | "assistant" =>
		(m as { _role?: "user" | "assistant" })._role ?? (m.role === "user" ? "user" : "assistant");
	const needDepth = hasDepthLimits(promptRules);
	const groupOf: number[] = [];
	let groups = 0;
	if (needDepth) {
		let prevRole: "user" | "assistant" | null = null;
		for (const m of patched) {
			const role = roleOf(m);
			if (role !== prevRole) groups++;
			prevRole = role;
			groupOf.push(groups - 1);
		}
	}

	// 3) 转历史：清洗 + 空文过滤 + 相邻同角色合并
	const history: BeatMsg[] = [];
	for (let i = 0; i < patched.length; i++) {
		const m = patched[i];
		const role = roleOf(m);
		let text = textOf(m.content);
		// 送模侧作者正则（promptOnly/破坏性）剥「作者不想让模型看」的块——必须在策略引擎
		// **之前**跑：cleanAssistantText 的 unwrap 会先拆掉 <w2g> 等标签，晚了正则打空
		// （与显示层「禁止 unwrap 先于作者正则」同一条纪律）。
		const rules = needDepth ? rulesAtDepth(promptRules, groups - 1 - groupOf[i]) : promptRules;
		if (rules.length > 0) text = applyCardSkin(text, rules, macros);
		if (role === "assistant") text = cleanAssistantText(text);
		text = text.trim();
		if (!text) continue;
		const prev = history[history.length - 1];
		if (prev && prev.role === role) {
			prev.text = `${prev.text}\n\n${text}`;
		} else {
			history.push({ role, text });
		}
	}

	// 4) 最后用户原文 + 最后台上叙事（幕后轮的回复不计）
	let lastUserText = "";
	for (let i = history.length - 1; i >= 0; i--) {
		if (history[i].role === "user") {
			lastUserText = history[i].text;
			break;
		}
	}
	let lastNarrativeText = "";
	{
		let inBackstageTurn = false;
		for (const m of history) {
			if (m.role === "user") {
				inBackstageTurn = isBackstageText(m.text);
			} else if (!inBackstageTurn) {
				lastNarrativeText = m.text;
			}
		}
	}
	return { history, lastUserText, lastNarrativeText, ...(active ? { summary: active.summary } : {}) };
}

/** 世界状态 = f(分支)：最近一条 rp-state 快照；无快照 = 初始状态（R4 读侧） */
export function stateFromBranch(branch: BranchEntryLike[]): WorldState {
	branch = storyBranch(branch);
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e.type === "custom" && e.customType === "rp-state" && e.data && typeof e.data === "object") {
			return { ...defaultState(), ...(e.data as Partial<WorldState>) };
		}
	}
	return defaultState();
}

// ---------------- system prompt（字节稳定） ----------------

interface StageSystemOptions {
	card: CharacterCard;
	config: RpConfig;
	constantLore: LorebookEntry[];
	/**
	 * 用户规矩三级文件（src/user-rules.ts）：全局 → 卡级 → 项目级，原文直通
	 * （这是用户自己的话，不包装、不加引导语——铁律一）。
	 */
	userRules?: UserRules;
	/**
	 * 项目级记忆总索引（`cards/<卡>/对话/<chatId>/记忆/MEMORY.md`）：
	 * 非空时原样拼在项目规矩之后；空或不存在时零开销。
	 */
	chatMemoryIndex?: string;
	/**
	 * 卡档案（刀3，src/card-agents.ts）：`cards/<卡>/AGENTS.md` 全文。
	 * 旧单文件卡非空 ⇒ 文件为准，下方卡 sections（兜底段/蓝灯/卡作者附加指令）整组让位；
	 * V3 工作区 `additiveCardAgents: true` ⇒ 与 `profile/`、蓝灯 `lore/`、`card.systemPrompt` 并列叠加。
	 */
	cardAgents?: string;
	/** V3 工作区模式：AGENTS.md 与角色卡主体、蓝灯世界书、卡作者附加指令并列叠加而不顶替 */
	additiveCardAgents?: boolean;
	/** V3 纯 Agentic RP 模式：瘦身消息流约定（移除酒馆式【相关设定】/【设定集索引】/【登场名录】/【剧情记忆】说明） */
	v3AgenticRp?: boolean;
	/** 字节稳定的工作区资料目录导览（列 lore/ 子书与目录位置，供模型用原生只读工具翻阅） */
	workspaceGuide?: string;
	/** 可选附加系统片段（如运行时动态兜底或扩展注入的前置片段） */
	extraSystemFragments?: string[];
	/** false = 不声明工具协议（M1 前过渡形态；M3 起默认开） */
	tools?: boolean;
	/**
	 * MCP 外设工具（8/06 重接）：本会话已连接的 mcp__ 工具，空/省略＝只字不提。
	 * 进 system 而非每拍注入——会话内字节稳定，不破前缀缓存（与旧 director.ts 同位置）。
	 */
	mcpTools?: Array<{ name: string; description: string }>;
}

export function buildWorkspaceGuide(
	wsDir: string,
	opts?: {
		includeJsonQuery?: boolean;
		constantLoreMode?: "auto" | "inline" | "index";
		constantInlineCount?: number;
		constantIndexedCount?: number;
	},
): string {
	const en = getUiLocale() === "en";
	const lines: string[] = [];
	const loreMode = opts?.constantLoreMode ?? "auto";
	const hasIndexedConstant = (opts?.constantIndexedCount ?? 0) > 0 || loreMode === "index";
	try {
		const books = listWorkspaceLoreBooks(wsDir).sort((a, b) => a.folder.localeCompare(b.folder));
		if (books.length > 0) {
			for (const b of books) {
				const enabledDocs = b.docs.filter((d) => d.enabled !== false);
				const onDemandCount = enabledDocs.filter((d) => !d.constant).length;
				const constCount = enabledDocs.length - onDemandCount;
				const constNoteZh =
					loreMode === "index"
						? `${constCount} 条蓝灯为按需索引`
						: hasIndexedConstant
							? `${constCount} 条蓝灯（按预算直注/超限进上方索引）`
							: `${constCount} 条蓝灯已在上方`;
				const constNoteEn =
					loreMode === "index"
						? `${constCount} constant indexed on-demand`
						: hasIndexedConstant
							? `${constCount} constant (budgeted inline / overflow indexed above)`
							: `${constCount} constant already in prompt`;
				const folderPath = b.folder === "." ? "lore/" : `lore/${b.folder}/`;
				lines.push(
					en
						? `- \`${folderPath}\` — ${b.meta.name} (${enabledDocs.length} active entries: ${constNoteEn}, ${onDemandCount} on-demand)`
						: `- \`${folderPath}\` — ${b.meta.name}（共 ${enabledDocs.length} 条启用：${constNoteZh}，${onDemandCount} 条按需查阅）`,
				);
			}
		} else {
			lines.push(en ? "- `lore/` — Worldbook entries (currently empty)" : "- `lore/` — 世界书设定集目录（当前为空）");
		}
	} catch {
		lines.push(en ? "- `lore/` — Worldbook entries" : "- `lore/` — 世界书设定集目录");
	}
	const stChatLogs: string[] = [];
	try {
		const memDir = join(wsDir, "memory");
		if (existsSync(memDir)) {
			const entries = readdirSync(memDir, { withFileTypes: true, encoding: "utf8" }) as Array<{
				name: string;
				isFile: () => boolean;
			}>;
			for (const entry of entries) {
				if (entry.isFile() && !entry.name.startsWith(".") && /\.jsonl$/i.test(entry.name)) {
					stChatLogs.push(entry.name);
				}
			}
			stChatLogs.sort((a, b) => a.localeCompare(b));
		}
	} catch {
		/* 目录不可读时退回默认提示 */
	}
	if (stChatLogs.length > 0) {
		const formatted = stChatLogs.map((n) => `\`${n}\``);
		lines.push(
			en
				? `- \`memory/\` — Workspace docs & artifacts (\`MEMORY.md\` index, ${formatted.join(", ")} ${stChatLogs.length === 1 ? "SillyTavern chat log" : "SillyTavern chat logs"})`
				: `- \`memory/\` — 工作区文档与产物（\`MEMORY.md\` 索引、${formatted.join("、")}酒馆聊天记录）`,
		);
	} else {
		lines.push(
			en
				? "- `memory/` — Workspace docs & artifacts (organize outlines/notes/analysis into separate files or folders; keep `MEMORY.md` as a lightweight index)"
				: "- `memory/` — 工作区文档与产物（大纲、笔记、分析等按主题自由分文件/子目录存放，`MEMORY.md` 仅作轻量常驻索引）",
		);
	}
	lines.push(en ? "- `profile/` & `greetings/` — Character card profile and openings" : "- `profile/` 与 `greetings/` — 角色卡资料与开场白");
	// 若工作区根目录存在用户或 Agent 自建的其它产物目录/文件，仅在存在时单行列出（无则 0 字节）
	const KNOWN_WS_ROOTS = new Set([
		"card.json",
		"cover.png",
		"profile",
		"greetings",
		"lore",
		"story",
		"memory",
		"preset",
		"panels",
		"ui",
		"scripts",
		"skills",
		"agents.md",
		"append_system.md",
	]);
	const customRootArtifacts: string[] = [];
	try {
		const rootEntries = readdirSync(wsDir, { withFileTypes: true, encoding: "utf8" }) as Array<{
			name: string;
			isDirectory: () => boolean;
		}>;
		for (const entry of rootEntries) {
			if (entry.name.startsWith(".") || /\.bak(?:\.|$)/i.test(entry.name)) continue;
			if (KNOWN_WS_ROOTS.has(entry.name.toLowerCase())) continue;
			customRootArtifacts.push(entry.isDirectory() ? `\`${entry.name}/\`` : `\`${entry.name}\``);
		}
		customRootArtifacts.sort((a, b) => a.localeCompare(b));
	} catch {
		/* 忽略目录不可读 */
	}
	if (customRootArtifacts.length > 0) {
		const shown = customRootArtifacts.slice(0, 8);
		const suffix =
			customRootArtifacts.length > shown.length
				? en
					? ` (+${customRootArtifacts.length - shown.length} more)`
					: ` 等共 ${customRootArtifacts.length} 项`
				: "";
		lines.push(
			en
				? `- Custom workspace artifacts — ${shown.join(", ")}${suffix}`
				: `- 工作区自建产物 — ${shown.join("、")}${suffix}`,
		);
	}
	lines.push(en ? "- `panels/` — Custom UI panel templates (if created)" : "- `panels/` — 自定义面板模板源码（如有）");
	const includeJsonQuery = opts?.includeJsonQuery !== false;
	const readToolsListEn = includeJsonQuery
		? "`ls`, `find`, `grep`, `read`, `json_query`"
		: "`ls`, `find`, `grep`, `read`";
	const readToolsListZh = includeJsonQuery
		? "`ls` / `find` / `grep` / `read` / `json_query`"
		: "`ls` / `find` / `grep` / `read`";
	return en
		? `# Workspace Reference Directory\nYou may use read-only file tools (${readToolsListEn}) to inspect these workspace files whenever concrete lore or past notes are needed:\n${lines.join("\n")}`
		: `# 工作区资料目录\n涉及具体世界设定、人物背景或过往笔记时，可用只读文件工具（${readToolsListZh}）查阅以下工作区资料：\n${lines.join("\n")}`;
}

export function buildStageSystemPrompt({
	card,
	config,
	constantLore,
	userRules,
	chatMemoryIndex,
	cardAgents,
	additiveCardAgents,
	v3AgenticRp,
	workspaceGuide,
	extraSystemFragments,
	tools,
	mcpTools,
}: StageSystemOptions): string {
	const en = getUiLocale() === "en";
	const macro: MacroContext = { charName: card.name, userName: config.userName };
	const m = (s: string) => applyMacros(s, macro);
	const sections: string[] = [];
	const agentsText = cardAgents && cardAgents.trim() ? cardAgents.trim() : "";
	const replaceCardWithAgents = Boolean(agentsText) && !additiveCardAgents;

	if (extraSystemFragments && extraSystemFragments.length > 0) {
		for (const frag of extraSystemFragments) {
			if (frag && frag.trim()) sections.push(frag.trim());
		}
	}

	// 用户规矩（全局 → 工作区手写强约束）与项目记忆总索引（MEMORY.md）
	for (const text of [userRules?.global, userRules?.card]) {
		if (text && text.trim()) sections.push(m(text.trim()));
	}
	if (chatMemoryIndex && chatMemoryIndex.trim()) {
		sections.push(m(chatMemoryIndex.trim()));
	}

	if (replaceCardWithAgents) {
		sections.push(m(agentsText));
	} else {
		const charParts: string[] = [];
		if (card.description) charParts.push(m(card.description));
		if (card.personality) charParts.push(`${en ? "## Personality" : "## 性格"}\n${m(card.personality)}`);
		if (card.scenario) charParts.push(`${en ? "## Current Scenario" : "## 当前场景"}\n${m(card.scenario)}`);
		if (card.mesExample) {
			charParts.push(
				`${en ? "## Dialogue Examples (for style and tone reference only, not prior story events)" : "## 对白示例（仅供文风与语气参考，不是已发生的剧情）"}\n${m(card.mesExample)}`,
			);
		}
		if (charParts.length > 0) {
			sections.push([en ? `# Character You Play: ${card.name}` : `# 你扮演的角色：${card.name}`, ...charParts].join("\n\n"));
		}
	}

	const personaLines = [en ? `# User Plays: ${config.userName}` : `# 用户扮演：${config.userName}`];
	personaLines.push(
		config.userPersona
			? m(config.userPersona)
			: en
				? `(${config.userName}'s appearance and details are presented by the user in play.)`
				: `（${config.userName} 的具体形象由用户在剧情中自行呈现）`,
	);
	sections.push(personaLines.join("\n"));

	if (!replaceCardWithAgents && constantLore.length > 0) {
		const loreText = constantLore
			.map((e) => `- ${e.comment ? (en ? `[${e.comment}] ` : `【${e.comment}】`) : ""}${m(e.content)}`)
			.join("\n");
		sections.push(`${en ? "# World Lore (Constant Facts)" : "# 世界设定（常驻事实）"}\n${loreText}`);
	}

	// V3 并列叠加：工作区手写守则（AGENTS.md）独立落在蓝灯之后
	if (additiveCardAgents && agentsText) {
		sections.push(m(agentsText));
	}

	if (workspaceGuide && workspaceGuide.trim()) {
		sections.push(workspaceGuide.trim());
	}

	// skill 全部走标准按需档（8/23）：名字+描述在 skill_read 的工具描述里，正文调了才加载。
	// 此处零常驻——resident 档退役，system 不再无差别塞 skill 正文。

	// MCP 外设（8/06 重接）：用户在「扩展能力 → MCP」接入的外部服务器。
	// 工具已在清单里，这里只说明它们是什么、以及 RP 语境下的三条纪律。
	// 措辞承自旧 director.ts（009e22e 换引擎时随 director 一起失联）。
	if (mcpTools && mcpTools.length > 0) {
		const index = mcpTools.map((t) => `- \`${t.name}\`${en ? ": " : "："}${t.description}`).join("\n");
		sections.push(
			en
				? `# MCP External Tools (User-Connected)
Tools prefixed with \`mcp__\` come from external servers connected by the user (vision, search, browser, etc.) — call them directly.
- **Use only when the story genuinely needs them** — they are external services, not part of roleplay; do not call them for things you can write from lore and imagination.
- Tool results are **not visible to the user**: anything the user should know must be written into your response.
- Report tool errors honestly instead of pretending they succeeded; ask the user before irreversible or high-risk actions (deleting files, payments, posting).
Currently available:
${index}`
				: `# MCP 外设（用户接入的外部工具）
以 \`mcp__\` 开头的工具来自用户接入的外部服务器（识图、搜索、浏览器等），**直接调用**即可。
- **只在剧情真需要时用**——它们是外部服务，不是演出的一部分；能靠设定和想象写出来的，就不要调。
- 调用结果**用户看不见**：要让用户知道的内容，必须由你写进正文。
- 工具报错就如实说，不要假装成功；不可逆或高风险操作（删文件、付款、发帖）先问用户。
当前可用：
${index}`,
		);
	}

	if (v3AgenticRp) {
		sections.push(
			en
				? `# Message Stream Conventions
- Messages labeled [Opening] are ${card.name}'s established opening; continue the story from that moment.
- Messages labeled [World State] are the live factual baseline (time, location, present/absent characters, inventory, and active threads).
- Messages labeled [Active Panels] carry the live data of active panels (if any).
- Use \`memory_search\` only when you need fuzzy semantic recall of distant past prose.`
				: `# 消息流约定
- 标注【开场】的消息是 ${card.name} 的既定开场白，剧情从那一刻继续。
- 标注【世界状态】的消息是当前时间、地点、在场与离场角色状态、物品与未结剧情线的实时事实基准。
- 标注【活跃面板】的消息是当前各活跃面板的实时数据（如有）。
- 需要跨多轮模糊回忆历史正文时，可调用 \`memory_search\`。`,
		);
	} else {
		sections.push(
			en
				? `# Message Stream Conventions
- Messages labeled [Opening] are ${card.name}'s established opening; continue the story from that moment.
- Messages labeled [Recap] are continuity summaries of earlier beats and established fact.
- Messages labeled [World State] are the current factual baseline: if story memory conflicts with it, follow [World State] and reconcile smoothly in-narrative without breaking character to explain.
- Messages labeled [Roster] list all characters, places, items, and plot threads introduced in this run along with when they first appeared${tools !== false ? "; look up details with `memory_search`" : ""}; only names outside the roster are newly introduced.
- Messages labeled [Active Panels] hold the current content of each panel (which the user may have edited); treat those facts as authoritative.
- Messages labeled [Relevant Lore] and [Lorebook Index] list lore entry titles matched or indexed for this run.
- Messages labeled [Story Memory] are retrieved excerpts of past prose; draw on them as needed without copying verbatim.`
				: `# 消息流约定
- 标注【开场】的消息是 ${card.name} 的既定开场白，剧情从那一刻继续。
- 标注【前情提要】的消息是更早剧情的接力摘要，是既定事实。
- 标注【世界状态】的消息是当前事实基准：剧情记忆与它冲突时，以状态为准并在叙事内自然圆回，绝不跳出剧情解释。
- 标注【登场名录】的消息是本局登场过的人物/地点/物品/剧情线全量名字与首次登场时间${tools !== false ? "，细节可用 `memory_search` 查" : ""}；名录之外的名字才是新登场。
- 标注【活跃面板】的消息是各面板的当前内容（用户可能手改过），其中事实为准。
- 标注【相关设定】【设定集索引】的消息列出本局匹配或索引到的设定条目标题。
- 标注【剧情记忆】的消息是历史正文检索片段，按需取用，勿整段照抄。`,
		);
	}

	if (!replaceCardWithAgents && card.systemPrompt) {
		sections.push(`${en ? "# Card Author Instructions (Highest Priority)" : "# 卡作者附加指令（优先级最高）"}\n${m(card.systemPrompt)}`);
	}

	return sections.join("\n\n");
}

// ---------------- 末端注入（每拍动态） ----------------

/**
 * 设定集索引单行渲染的字符预算（超出按条目边界截断，补「等 N 条」）。
 *
 * 2000 ≈ 160 条标题（实测均长 12.5 字/条）。截断的代价是**永久性**的——名字没列出来，
 * 那条设定对模型就等于不存在，也就永远不会被 `lorebook_search` 取到；而多送的字相对
 * 蓝灯常驻每拍无条件的 25632 字只是零头。真超了还有 `lorebook_list` 兜底（台上可调）。
 */
const LORE_INDEX_MAX_CHARS = 2000;

/**
 * 设定集条目索引行：`共 N 条：标题A、标题B、……`；只出名字，无可列返回 undefined。
 *
 * **蓝灯（constant）不进索引**：它们的全文每拍常驻 system（# 世界设定），在索引里再报一遍
 * 名字是纯冗余，还挤占预算把绿灯挤出去——实测某本 53 启用条目的书里蓝灯标题占 140 字，
 * 正好顶掉 11 条绿灯。索引的用处是让模型知道**有什么是要检索才拿得到的**，蓝灯不属于那一类。
 */
export function formatLoreIndex(
	entries: Array<Pick<LorebookEntry, "comment" | "keys" | "enabled" | "constant">>,
): string | undefined {
	const titles: string[] = [];
	for (const e of entries) {
		if (e.enabled === false || e.constant) continue;
		const title = (e.comment || e.keys?.[0] || "").trim();
		if (title) titles.push(title);
	}
	if (titles.length === 0) return undefined;

	const shown: string[] = [];
	let used = 0;
	for (const t of titles) {
		if (used + t.length + 1 > LORE_INDEX_MAX_CHARS) break;
		shown.push(t);
		used += t.length + 1;
	}
	const rest = titles.length - shown.length;
	if (getUiLocale() === "en") {
		return `${titles.length} entries: ${shown.join(", ")}${rest > 0 ? `… (${rest} more not listed)` : ""}`;
	}
	return `共 ${titles.length} 条：${shown.join("、")}${rest > 0 ? `……等（另 ${rest} 条未列出）` : ""}`;
}

interface StageInjectionOptions {
	state: WorldState;
	activatedLore: LorebookEntry[];
	card: CharacterCard;
	config: RpConfig;
	/**
	 * off 挡：绿灯命中给**正文**而非标题。off 下模型没有原生思考通道、不会主动调
	 * lorebook_search，「给标题让它自己取」这条对 off 走不通（实测：off 拍思考里说了要检索
	 * 却零工具调用），只能用被动供料兜底——这正是酒馆原生的做法。thinking 挡不受影响。
	 */
	passiveLore?: boolean;
	/** 卡档案在场（刀3）：postHistoryInstructions 已在卡 AGENTS.md 里，注入块让位（B8） */
	cardAgentsActive?: boolean;
	/** 活跃面板全文快照（formatPanelSnapshot 产出）或一行速览 */
	panelIndex?: string;
	/** 预设字数规则（extractDraftRules 提取）——纯事实一行，无落笔指令（P2） */
	wordRange?: { min: number; max: number };
	/** 设定集索引行（formatLoreIndex 产出） */
	loreIndex?: string;
	/** 登场名录索引行（formatRosterIndex 产出） */
	rosterIndex?: string;
	/** 剧情记忆召回块（向量库被动召回，受设置「每轮自动检索并注入模型」管辖；关或无命中则不出块） */
	memoryRecall?: string;
	/**
	 * 导演备注（PLAN-DIRECTOR-NOTE）：用户当拍的戏外指示。瞬时变量——宿主暂存、随调用传入、
	 * 用完即焚；不落树、不进历史/场记/记忆/压缩。无值时不发射，输出与既有逐字相同。
	 */
	directorNote?: string;
}

/**
 * 每拍注入消息流末端的动态内容（以 user 角色送达）。
 *
 * M-R1（PLAN-RECTIFY §2.2）：全部是事实块——数据带【标注】送达，语义在 system
 * 「消息流约定」里一次说清，不逐拍复述。【导演备注】容器解散：卡末端指令独立成块，
 * 主权兜底迁默认预设，「演完即停」由判定/谢幕的日程表达；【状态栏】【思考的用法】退场。
 */
export function buildStageInjection({
	state,
	activatedLore,
	card,
	config,
	cardAgentsActive,
	panelIndex,
	wordRange,
	loreIndex,
	rosterIndex,
	memoryRecall,
	passiveLore,
	directorNote,
}: StageInjectionOptions): string {
	const en = getUiLocale() === "en";
	const macro: MacroContext = { charName: card.name, userName: config.userName };
	const blocks: string[] = [];

	blocks.push(`${en ? "[World State]" : "【世界状态】"}\n${formatState(state)}`);

	if (rosterIndex) {
		blocks.push(en ? `[Roster] ${rosterIndex}` : `【登场名录】${rosterIndex}`);
	}

	if (panelIndex) {
		blocks.push(`${en ? "[Active Panels]" : "【活跃面板】"}\n${panelIndex}`);
	}

	// 绿灯命中：**按档位分策略**（8/23 用户定案）。世界书这套是照抄酒馆的，而酒馆没有
	// 模型主动检索这回事——关键词命中就把正文塞进上下文是那个前提下的正解。
	// - thinking 挡：梨园有 lorebook_search，给正文＝替模型把检索做完了（实测模型读到就直接
	//   下结论「查了也没有」不再调工具），故只给标题＝给线索，正文由模型自己取。
	// - off 挡：模型没有原生思考通道、不会主动调工具（passiveLore），退回酒馆原生的被动供料，
	//   直接给命中条目的正文。
	if (activatedLore.length > 0) {
		if (passiveLore) {
			// off 挡：给命中条目的正文（酒馆原生被动供料）——模型不主动检索时的兜底
			const lore = activatedLore
				.map((e) => `- ${e.comment ? (en ? `[${e.comment}] ` : `【${e.comment}】`) : ""}${applyMacros(e.content, macro)}`)
				.join("\n");
			blocks.push(`${en ? "[Relevant Lore]" : "【相关设定】"}\n${lore}`);
		} else {
			// thinking 挡：给标题＝给线索，正文由模型自己 lorebook_search 取，检索这一环才闭得上
			const titles = activatedLore.map((e) => (e.comment || e.keys?.[0] || "").trim()).filter(Boolean);
			if (titles.length > 0) {
				blocks.push(
					en
						? `[Relevant Lore] ${titles.length} matched this beat: ${titles.join(", ")}`
						: `【相关设定】本拍命中 ${titles.length} 条：${titles.join("、")}`,
				);
			}
		}
	}

	if (loreIndex) {
		blocks.push(en ? `[Lorebook Index] ${loreIndex}` : `【设定集索引】${loreIndex}`);
	}

	// 【剧情记忆】：向量库被动召回。块的语义早已写在 system「消息流约定」里，
	// 此处只是把宣称过的通道接上——不加一句新话（铁律一）。
	if (memoryRecall) {
		blocks.push(`${en ? "[Story Memory]" : "【剧情记忆】"}\n${memoryRecall}`);
	}

	// 卡末端指令：独立块（旧【导演备注】容器解散后的存留者——卡数据，原文直通）。
	// 卡档案在场 ⇒ 它已在 AGENTS.md 里（B8），这里不双份。
	if (card.postHistoryInstructions && !cardAgentsActive) {
		blocks.push(`${en ? "[Card Author Post-History Instructions]" : "【卡作者末端指令】"}\n${applyMacros(card.postHistoryInstructions, macro)}`);
	}

	// 字数一行：纯事实（无「朝这个量落笔」类指令）；无目标不出行
	if (wordRange) {
		blocks.push(en ? `Target length for this beat: ~${wordRange.min}–${wordRange.max} chars` : `本拍约 ${wordRange.min}–${wordRange.max} 字`);
	}

	// 导演备注（PLAN-DIRECTOR-NOTE）：末块——紧贴用户原话之前，对当拍演出的指示权重最大。
	// 用户自己的话，原文直通；无值不出块（有备注才存在，不是 harness 新增的句子——铁律一）。
	if (directorNote?.trim()) {
		blocks.push(`${en ? "[Director's Note]" : "【导演备注】"}\n${directorNote.trim()}`);
	}

	return blocks.join("\n\n");
}

export type PromptFragmentPlacement = "system" | "preHistory" | "after" | "depth";

export interface PromptFragment {
	id: string;
	placement: PromptFragmentPlacement;
	role: "system" | "user" | "assistant";
	text: string;
	depth?: number;
	order?: number;
}

export interface HistoryInjectionMessage {
	role: "user" | "assistant";
	text: string;
	isTail?: boolean;
}

/**
 * 将 `preHistory`、`depth` 与 `after` 通用片段注入正序对话序列：
 * - `preHistory` 置於对话流最前方（`summaryText` 摘要块之前），`system` 降级为 `user`；
 * - `depth = 0` 落在当拍末尾消息 `tailText` 之后、`after` 片段之前；
 * - `depth >= 1` 按倒数偏移插入历史流（当 `tailText` 承载当拍用户消息时，depth=1 插在它正前方）；
 * - 同深度组按 `order` 升序，同 `(depth, order)` 内按 `assistant → user → system` 排列（同角色 `\n` 合并）；
 * - `after` 片段按 `order` 升序排列；非开头 `system` 降级映射为 `user`；末尾连续 `assistant` 预填丢弃；相邻同角色以 `\n\n` 合并。
 */
export function applyHistoryInjections(
	past: Array<{ role: "user" | "assistant"; text: string }>,
	tailText: string,
	fragments: PromptFragment[] = [],
	opts: { tailHasUserMessage?: boolean; summaryText?: string } = {},
): HistoryInjectionMessage[] {
	const preHistoryFrags = fragments.filter((f) => f.placement === "preHistory" && f.text.trim().length > 0);
	const depthFrags = fragments.filter((f) => f.placement === "depth" && f.text.trim().length > 0);
	const afterFrags = fragments.filter((f) => f.placement === "after" && f.text.trim().length > 0);
	const hasTailText = tailText.trim().length > 0;
	const summaryText = opts.summaryText?.trim() ?? "";

	if (preHistoryFrags.length === 0 && depthFrags.length === 0 && afterFrags.length === 0 && !summaryText) {
		return [
			...past.map((m) => ({ role: m.role, text: m.text })),
			...(hasTailText ? [{ role: "user" as const, text: tailText, isTail: true }] : []),
		];
	}

	const tailCountsAsDepthSlot = opts.tailHasUserMessage !== false;

	const renderDepthGroup = (items: PromptFragment[]): Array<{ role: "user" | "assistant"; text: string }> => {
		const orderMap = new Map<number, PromptFragment[]>();
		for (const item of items) {
			const ord = typeof item.order === "number" && Number.isFinite(item.order) ? item.order : 100;
			const bucket = orderMap.get(ord) ?? [];
			bucket.push(item);
			orderMap.set(ord, bucket);
		}
		const sortedOrders = [...orderMap.keys()].sort((a, b) => a - b);
		const out: Array<{ role: "user" | "assistant"; text: string }> = [];
		// 净翻转 1 次后的同 (depth, order) 角色次序
		const roleSequence: Array<"assistant" | "user" | "system"> = ["assistant", "user", "system"];
		for (const ord of sortedOrders) {
			const group = orderMap.get(ord)!;
			for (const rawRole of roleSequence) {
				const joined = group
					.filter((x) => x.role === rawRole)
					.map((x) => x.text.trim())
					.filter(Boolean)
					.join("\n");
				if (!joined) continue;
				const mappedRole: "user" | "assistant" = rawRole === "assistant" ? "assistant" : "user";
				const prev = out[out.length - 1];
				if (prev && prev.role === mappedRole) prev.text = `${prev.text}\n\n${joined}`;
				else out.push({ role: mappedRole, text: joined });
			}
		}
		return out;
	};

	// 按 depth 聚合：depth=0 放至尾部组，depth>=1 插入 past 对应槽位（同一槽位内 depth 大者在更前方）
	const depthZero: PromptFragment[] = [];
	const pastBuckets = new Map<number, Map<number, PromptFragment[]>>();
	for (const f of depthFrags) {
		const d = Math.max(0, Math.trunc(f.depth ?? 0));
		if (d === 0) {
			depthZero.push(f);
			continue;
		}
		const offsetFromPastEnd = tailCountsAsDepthSlot ? d - 1 : d;
		const slot = Math.max(0, past.length - offsetFromPastEnd);
		const byDepth = pastBuckets.get(slot) ?? new Map<number, PromptFragment[]>();
		const list = byDepth.get(d) ?? [];
		list.push(f);
		byDepth.set(d, list);
		pastBuckets.set(slot, byDepth);
	}

	const result: HistoryInjectionMessage[] = [];
	const pushPreMerged = (msg: HistoryInjectionMessage) => {
		const prev = result[result.length - 1];
		if (prev && prev.role === msg.role) prev.text = `${prev.text}\n\n${msg.text}`;
		else result.push({ ...msg });
	};

	for (const f of preHistoryFrags) {
		pushPreMerged({ role: f.role === "assistant" ? "assistant" : "user", text: f.text.trim() });
	}
	if (summaryText) {
		result.push({ role: "user", text: summaryText });
	}

	const pushSlot = (slot: number) => {
		const byDepth = pastBuckets.get(slot);
		if (!byDepth) return;
		// 同一钳位槽位内，depth 越大离生成点越远（排在更前）
		const depths = [...byDepth.keys()].sort((a, b) => b - a);
		for (const d of depths) {
			for (const msg of renderDepthGroup(byDepth.get(d)!)) {
				result.push(msg);
			}
		}
	};

	for (let i = 0; i < past.length; i++) {
		pushSlot(i);
		result.push({ role: past[i]!.role, text: past[i]!.text });
	}
	pushSlot(past.length);

	const sortAfter = (list: PromptFragment[]) =>
		list
			.map((f, idx) => ({ f, idx, ord: typeof f.order === "number" && Number.isFinite(f.order) ? f.order : 100 }))
			.sort((a, b) => a.ord - b.ord || a.idx - b.idx)
			.map((x) => x.f);

	const orderedAfter = sortAfter(afterFrags);

	// 末端序列：tailText -> depth=0 注入 -> after 片段 -> 剥除末尾 assistant 预填
	const tailRuns: Array<HistoryInjectionMessage> = [
		...(hasTailText ? [{ role: "user" as const, text: tailText, isTail: true }] : []),
		...renderDepthGroup(depthZero),
		...orderedAfter.map((f) => ({
			role: f.role === "assistant" ? ("assistant" as const) : ("user" as const),
			text: f.text.trim(),
		})),
	];
	// 末尾连续 assistant 预填整块丢弃
	while (tailRuns.length > 0 && tailRuns[tailRuns.length - 1]!.role === "assistant") {
		tailRuns.pop();
	}

	const tailMerged: HistoryInjectionMessage[] = [];
	for (const run of tailRuns) {
		const prev = tailMerged[tailMerged.length - 1];
		if (prev && prev.role === run.role) {
			prev.text = `${prev.text}\n\n${run.text}`;
			if (run.isTail) prev.isTail = true;
		} else {
			tailMerged.push({ ...run });
		}
	}
	result.push(...tailMerged);
	return result;
}
import { applyDraftRevisions } from "./draft-projection.ts";
