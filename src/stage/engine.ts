/**
 * 台上一拍的领域逻辑：装配 → 梨园统一会话循环内核（src/kernel/loop.ts） → 定稿/场记/存档。
 *
 * roleplay 与 agent 模式共享同一套内核循环、插件管线、只读并行/写屏障与中转防拦截传输；
 * 仅复用 pi 的 SessionManager 落盘与底层编码工具实现，不再依赖 AgentSession.prompt / StageHooks。
 */

import { join, resolve } from "node:path";
import { isContextOverflow } from "@liyuan/ai";
import { isRetryableAssistantError } from "@liyuan/ai/compat";

import {
	askSummaryTitle,
	buildChoiceRecord,
	formatAskToolResultText,
	normalizeAskInput,
	normalizeAskReply,
	type AskReplyOutcome,
	type AskRequest,
} from "../ask-choice.ts";
import { getUiLocale, t } from "../i18n/index.ts";
import { DraftStore, draftDirectory, listDrafts } from "./draft-store.ts";
import { applyDraftRevisions, DRAFT_REVISION_TYPE } from "./draft-projection.ts";
import { authoringHistory, authoringRequestIds, contextText, conversationMode, CONVERSATION_PROCESS_TYPE, type ConversationMode, type ContextMessage } from "../conversation-mode.ts";
import { authoringTools, runAuthoringTool, AUTHORING_NATIVE_TOOLS } from "./authoring.ts";
import { AGENT_ASK_TOOL, AGENT_PLAN_TOOL, AGENT_SCREENSHOT_TOOL, agentSystemPrompt, buildAgentStateBlock, normalizePlanSteps } from "./agent.ts";
import {
	runChapterWriter,
	runStagePerform,
	STAGE_PERFORM_TOOL,
	STAGE_PERFORM_TOOL_NAME,
	STORY_COMPOSE_TOOL,
	STORY_COMPOSE_TOOL_NAME,
	stripMechanicalBlocksForComposerHistory,
} from "./chapter-writer.ts";
import { projectControlTool, runProjectControlTool, type ProjectControlDeps } from "../tools/project-control.ts";
import { applyMacros } from "../card.ts";
import { resolveGreetingSelection } from "../greeting.ts";
import { renderForModel } from "../prompt-entries.ts";
import {
	isShippedSlotDefault,
	readCustomGlobalRulesForMode,
	readLocalizedGlobalSlot,
	readWriterRulesForMode,
	shippedSlotPrompt,
	systemPromptPath,
} from "../user-rules.ts";
import {
	DEFAULT_STREAM_IDLE_TIMEOUT_MS,
	nextStreamEventWithTimeout,
	runLiyuanKernelTurn,
} from "../kernel/loop.ts";
import { hasPrevTurnAborted, KERNEL_ATTEMPT_TYPE, KERNEL_TURN_ABORTED_TYPE } from "../kernel/ledger.ts";
import { createKernelRelayTransport } from "../kernel/relay.ts";
import {
	buildNativeCodingKernelTools,
	createCarrierKernelTool,
	createSandboxAndGatePlugin,
	createWorkspaceResourceStamp,
	normalizeKernelContent,
	PI_NATIVE_TOOL_NAMES,
	resolveKernelRetryLimits,
	type RuntimeToolLike,
} from "../kernel/native-tools.ts";
import { runDiscussionCompaction } from "../kernel/discussion-compact.ts";
import { createReadBudgetPlugin } from "../kernel/plugins/read-budget.ts";
import { createRepeatGuardPlugin, ReadFingerprintCache } from "../kernel/plugins/repeat-guard.ts";
import { createAbortRecoveryPlugin } from "../kernel/plugins/abort-recovery.ts";
import { createNovelDelayGuardPlugin, extractActiveLoadedSkillsFromBranch } from "../kernel/plugins/novel-delay-guard.ts";
import type { KernelToolDef, KernelToolResult } from "../kernel/types.ts";
import { describeChange, formatStoryIndex, listStoryFiles, STORY_CHECKPOINT_TYPE, StoryHistory, storyDirectory, type ChangeSet } from "./story-history.ts";
import {
	findNoteFilesWrittenInUserTurn,
	findStoryFileForUserTurn,
	nextStoryFileName,
	pruneOrphanedRoleplayStoryFiles,
	parseBeatMarkdown,
	rebuildHistoryFromStory,
	restoreStashedFiles,
	stashFilesForReroll,
	upsertStoryBeatFile,
	writeStoryGreetingFile,
	type StashedRerollFile,
} from "./story-beat.ts";
import { agentHistory, promptTokensOfMessages } from "./discussion.ts";
import { readFileSync } from "node:fs";
import { createSandboxGate, sandboxGrantsFromBranch, sandboxScope, SANDBOX_GRANT_TYPE } from "../sandbox.ts";
import {
	fileChangeOf,
	formatToolStartDetail,
	formatToolStreamProgressDetail,
	summarizeToolResultDetail,
	toolStartDetail,
} from "../activity-format.ts";
import type { CardDeps } from "../tools/card.ts";
import { formatPanelIndex, formatPanelSnapshot, loadPanels, loadWorkspacePanels } from "../panels.ts";
import { chatDataPath, chatDirOfSessionDir, chatModeOfSessionDir, isGlobalSessionDir, readChatMemoryIndex, readChatSummary, resolveCardSpace, writeChatSummary } from "../cardspace.ts";
import { globalWorkspaceDir } from "../paths.ts";
import { isV3WorkspaceDir, readWorkspaceMeta } from "../workspace.ts";
import { WS_STORY_DIR } from "../workspace-types.ts";
import {
	WorkspaceRepo,
	filterRepoChangeSet,
	hasRepoChanges,
	repoCommitToStoryCheckpoint,
} from "../workspace-store/repo.ts";
import { resolveEffectiveWorldState, writeWorkspaceState } from "../workspace-store/state-store.ts";
import { resolveEffectiveWorkspaceRecap, snapshotStoryFileHashes, writeWorkspaceRecap } from "../workspace-store/recap.ts";
import { applySkinKeepingBody } from "../cardSkin.ts";
import { classifyTag, cleanAssistantText, scanTaggedBlocks } from "../postprocess.ts";
import { isBackstageText } from "../stance.ts";
import { applyPatch, formatRosterIndex, formatState, saveState, type PatchResult } from "../state.ts";
import type { WorldState } from "../types.ts";
import {
	buildWorkspaceGuide,
	rebuildHistory,
	type BranchEntryLike,
	type PromptFragment,
} from "./assemble.ts";
import { CARRIER_TOOL_NAME, TOOL_DESC_EFFECTIVE_CONTEXT_WINDOW } from "./provider-relay.ts";
import { wrapSideRelayStreamFn } from "./provider-relay-stream.ts";
import {
	constantLoreOf,
	loadStageConfig,
	loadStageMaterials,
	partitionConstantLore,
	readStageSkill,
	type StageAgentRole,
	type StageMaterials,
} from "./materials.ts";
import {
	MANUAL_MIN_COMPACT_CHARS,
	historyTokens,
	runCompaction,
	SUMMARY_ENTRY_TYPE,
	type CompactOutcome,
	type RpSummaryData,
} from "./compact.ts";
import { runScribeTurn, STATE_ENTRY_TYPE, type ScribeRunOutcome } from "./scribe-run.ts";
import {
	extractBranchFrontAddons,
	FRONT_ADDON_ENTRY_TYPE,
	runCardFrontAddonTurn,
	type CardFrontAddonRecord,
} from "./card-front-addon.ts";
import { isSkinEnabled } from "../cardfront.ts";
import { seedMvuIfNeeded, findMvuRules } from "../mvu.ts";
import { compileStagePromptTemplates } from "../ejs-engine.ts";
import {
	runStageTool,
	stageTools,
	skillReadTool,
	type MemoryHitLike,
	type StageTool,
	type StageToolDeps,
} from "./tools.ts";
import { unifiedStageToolNames } from "../tools/adapters/stage.ts";
import {
	mcpStageTools,
	mcpStageToolNames,
	runMcpStageTool,
	type McpStageDeps,
} from "./mcp-stage.ts";
import type { MemorySearchResult } from "../tools/memory.ts";
import type { WorldlineViewLite } from "../tools/worldline.ts";
import {
	clearDraftSegments,
	createWorkspace,
	commitWorkspace,
	recordSegment,
	restoreDraftVersion,
	type TurnWorkspace,
	type WorkspaceDeps,
} from "./workspace.ts";

// ---------------- 依赖面（结构类型，不引 @liyuan/agent-runtime） ----------------

interface StageSessionManager {
	getBranch(): unknown[];
	getEntries?(): unknown[];
	getLeafId(): string | null;
	appendMessage(message: unknown): string;
	appendCustomMessageEntry(customType: string, content: string, display: boolean): string;
	/** CustomEntry（不进 LLM 上下文）：账本快照用 */
	appendCustomEntry(customType: string, data?: unknown): string;
	getSessionId(): string;
	/** 会话所在目录：子项目级数据（面板/账本/世界线）的落点由它派生，见 src/cardspace.ts */
	getSessionDir?(): string;
	flush(): void;
}

export interface StageModelLike {
	id: string;
	provider?: string;
	api?: unknown;
	baseUrl?: string;
	maxTokens?: number;
	contextWindow?: number;
	[k: string]: unknown;
}

/** @liyuan/ai streamSimple 的结构子集 */
export type StageStreamFn = (
	model: StageModelLike,
	context: { systemPrompt?: string; messages: unknown[] },
	options?: Record<string, unknown>,
) => AsyncIterable<StageStreamEvent> & { result(): Promise<AssistantMsgLike> };

export interface AssistantMsgLike {
	role: "assistant";
	content: Array<{
		type: string;
		text?: string;
		thinking?: string;
		name?: string;
		arguments?: Record<string, unknown>;
	}>;
	stopReason?: string;
	errorMessage?: string;
	[k: string]: unknown;
}

export interface StageStreamEvent {
	type: string;
	delta?: string;
	contentIndex?: number;
	toolCall?: { name?: string; arguments?: Record<string, unknown> };
	partial?: AssistantMsgLike;
	message?: AssistantMsgLike;
	error?: AssistantMsgLike;
}

export interface StageTurnEndInfo {
	/** Controls derived story writes; an authoring turn stays authoring even after switching back. */
	mode?: ConversationMode;
	aborted: boolean;
	/** 非空 = 本拍以错误收场（已通知，无正文落树） */
	error?: string;
	/** 落树的 assistant 条目 id（错误/空拍时无） */
	entryId?: string;
	/** An existing reply was revised; no new story or memory-ingestion turn was created. */
	revisedEntryId?: string;
	/** agent 模式：本轮落下的检查点（正文/ 有改动才有）；added 带新文件全文，宿主据此入向量记忆 */
	checkpoint?: { id: string; changed: ChangeSet; added: Array<{ name: string; text: string }> };
}

interface StageEvents {
	onTurnStart?: () => void;
	/** 流式增量（转 WS delta 帧；kind 对应正文/思考通道） */
	/**
	 * 流式增量。draft=true 表示该增量是 draft_write 参数的转发
	 * （稿件流 = 替换语义：多稿重交原地更新，前端不得叠加）；
	 * reset=true 表示本次调用的首个分片（前端据此清掉旧稿）。
	 */
	onDelta?: (kind: "text" | "thinking", delta: string, draft?: boolean, reset?: boolean) => void;
	/**
	 * 中间轮旁白清理：稿落地前的工具轮吐出的 text（读题/计划旁白）已流式上屏，
	 * 但不是正文——通知前端把它收进过程条并从正文区移除（8/09 实弹：读题文字
	 * 先挂在正文顶部、落树后又拼到正文尾部）。
	 */
	onStreamClear?: () => void;
	/**
	 * 稿件分段重同步（修复后）：前端把屏上全部稿段**原位**替换为 segments。
	 * 与 onDelta 的稿件流互补——流式分片管「一段段长出来」，resync 管「原地变新」：
	 * draft_edit 改稿成功后按当前稿全量重切下发，修后的段就是用户看到的段。
	 */
	onDraftResync?: (segments: string[]) => void;
	/** Canonical artifact/plan + current preview; also used on reconnect. */
	onWorkspace?: (workspace: TurnWorkspace) => void;
	/** Refresh the original reply after its revision receipt is durable. */
	onReplyRevised?: (entryId: string) => void;
	/** 旁路模型补全本拍角色卡前端标签后触发，通知宿主增量/全量刷新展示层 */
	onFrontAddonUpdated?: (record: CardFrontAddonRecord) => void;
	onTurnEnd?: (info: StageTurnEndInfo) => void;
	/** 面向用户的告警（宏降级等）；每种只发一次 */
	onNotify?: (level: "info" | "warning" | "error", text: string) => void;
	/** 过程条短句（验收/修订进度；kind:"note" 形态，无需工具名） */
	onActivity?: (detail: string) => void;
	/** 原生内核工具起止与自动重试通知（agent 模式脱离 pi session.subscribe 后由引擎直推） */
	onToolStart?: (name: string, args: Record<string, unknown>) => void;
	onToolEnd?: (name: string, result: unknown, isError: boolean) => void;
	onRetryStart?: (attempt: number, maxAttempts: number, delayMs: number, errorMessage: string) => void;
	/**
	 * 压缩起止（结构化，宿主转 compaction 帧）。文案由引擎给——前端不许解析 activity 字符串
	 * 反推「是不是在压缩」（那是识别器）。kind：discussion＝讨论层（真上下文）、story＝前情/前情提要。
	 */
	onCompaction?: (e: { state: "start" | "end"; kind: "discussion" | "story"; detail: string; ok?: boolean }) => void;
}

/**
 * 旁路一次调用的实测回执。存在的理由只有一个：**让用户看得见旁路到底思考没思考、跑了多久**。
 * 所以 thinkChars 是主角——`档 off` 旁边跟着 `思考 6619 字`，这个矛盾本身就是要看的东西
 * （`reasoning:"off"` 在 openai-completions 上会被化成「什么都不发」，端点按自己的默认开思考，
 * 见 openai-completions.ts:511 与 :698-702）。
 */
interface SideTextStat {
	/** 哪一路旁路 */
	kind: "scribe" | "compact" | "front";
	/** provider/id */
	model: string;
	/** 条目名；配了旁路条目才有 */
	entry?: string;
	/** **请求的**思考档（不等于端点真收到了它）；undefined = 连 reasoning 参数都没发 */
	thinking?: string;
	ms: number;
	/** 实收思考字数。0 = 这一发真的没思考 */
	thinkChars: number;
	textChars: number;
}

/** 旁路回执的人话（活动条与服务端日志共用一份措辞） */
function sideStatLine(s: SideTextStat): string {
	const who = s.entry && s.entry !== s.model ? `${s.entry}（${s.model}）` : s.model;
	const kindLabel = s.kind === "scribe" ? t("记账旁路") : s.kind === "front" ? t("卡前端旁路") : t("压缩旁路");
	const thinkSlot = s.thinking ? t("档 {level}", { level: s.thinking }) : t("未发思考档");
	return t("{kind} {who}｜{thinkSlot}｜思考 {chars} 字｜{sec}s", {
		kind: kindLabel,
		who,
		thinkSlot,
		chars: s.thinkChars,
		sec: (s.ms / 1000).toFixed(1),
	});
}

export interface StageToolResult {
	content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
	details?: unknown;
	isError?: boolean;
	terminate?: boolean;
}

/** `StageEngine` 对底层 `AgentSession` 的最小结构依赖（仅作消息持久化与内置工具容器，不再驱动对话循环）。 */
interface StageAgentSession {
	sessionManager: StageSessionManager;
	prompt?(text: string, options: { expandPromptTemplates: false; reuseUserMessage: boolean }): Promise<void>;
	abort?(): Promise<void>;
	appendMessage(message: unknown): string;
	getAllTools(): Array<{ name: string; description?: string; parameters?: unknown }>;
	setActiveToolsByName(names: string[]): void;
	setTurnSystemPrompt?(prompt: string): void;
}

export interface StageEngineDeps {
	cwd: string;
	getSession: () => StageAgentSession;
	getModel: () => StageModelLike | undefined;
	/** Shared card services, bound to the host's currently loaded card. */
	authoring?: Partial<CardDeps>;
	/** Runs after the native session is idle, before queued story input resumes. */
	afterAuthoringTurn?: () => Promise<void>;
	getAuth: (model: StageModelLike) => Promise<{ apiKey?: string; headers?: Record<string, string | null> }>;
	/**
	 * 旁路条目（场记记账 / 长局压缩用哪个模型、哪一档）：给出则旁路调用走它，
	 * 不给（或用户没配）则跟随剧情模型 —— 逐字旧行为。
	 *
	 * **模型和档一起给**：两者出自连接配置里同一条模型条目，拆成两个 dep 就会出现
	 * 「模型是这条的、档是那条的」这种对不上的状态。见 RpConfig.sideModel。
	 */
	getSideEntry?: () => { model: StageModelLike; thinking?: string; label?: string } | undefined;
	/** 写作模式 `story_compose` 脱壳执笔专用条目（见 RpConfig.writerModel）；缺省跟随剧情模型 */
	getWriterEntry?: () => { model: StageModelLike; thinking?: string; label?: string } | undefined;
	/** 扮演模式 `stage_perform` 脱壳执笔专用条目（见 RpConfig.actorModel）；缺省跟随剧情模型 */
	getActorEntry?: () => { model: StageModelLike; thinking?: string; label?: string } | undefined;
	/** 会话当前思考档（用户自由，引擎透传） */
	getThinking?: () => string | undefined;
	/** 账本磁盘缓存路径（.liyuan-state/<sessionId>.json）；给出则场记落盘（fs.watch → state 帧） */
	getStateFile?: (sessionId: string) => string | undefined;
	/** 宿主权威世界状态读取（含分支回落 + 磁盘 + MVU 初始树补齐）；未注入时回落引擎分支读取 */
	getCurrentState?: () => WorldState;
	/** 宿主权威世界状态写入（供协作侧 world_state_update 落盘 + 落会话树 + 广播刷新）；扮演主模型不使用 */
	applyStatePatch?: (patch: Record<string, unknown>) => Promise<PatchResult> | PatchResult;
	/** 剧情库检索（memory_search 工具用）；未注入 = 该工具恒返回无命中 */
	searchMemory?: (sessionId: string, query: string) => Promise<MemoryHitLike[] | MemorySearchResult>;
	/**
	 * 面板读写（M-D5）。由宿主按当前会话绑定 artifacts 文件后注入。
	 * 未注入 = 台上无面板工具（依赖缺失的工具不上清单）。
	 */
	loadPanels?: (sessionId: string) => Record<string, { name: string; kind: "markdown" | "svg" | "html"; content: string; archived?: boolean }>;
	writePanel?: (sessionId: string, input: { name: string; kind: string; content: string; data?: Record<string, unknown> }) => { ok: true; created: boolean; reopened: boolean; activeCount: number; overLimit: boolean } | { ok: false; error: string };
	closePanel?: (sessionId: string, name: string) => { ok: boolean; error?: string };
	/**
	 * 世界线存档表（worldline_list 工具用）。宿主摊平后注入
	 * （`flattenWorldlineSaves(buildWorldlineView(...))`）——树形归展示面，工具面要表。
	 * 未注入 = 台上无 worldline_list。写侧（store/back）不上台，理由见 src/tools/worldline.ts 文件头。
	 */
	loadWorldline?: (sessionId: string) => WorldlineViewLite;
	/** 可选通用消息片段提供器（向 system / after / depth 注入结构化片段；未注入则零附加片段） */
	getPromptFragments?: (ctx: {
		materials: StageMaterials;
		state: WorldState;
		lastUserText: string;
		history: Array<{ role: "user" | "assistant"; text: string }>;
	}) => Promise<PromptFragment[]> | PromptFragment[];
	/**
	 * 钉一个存档点（`worldline_store`，M-D7）。**封笔后调用**——引擎在场记之后执行，
	 * 那时 rp-state 刚落、面板快照也已随写入落在分支上，回退到此点状态才对得齐。
	 * 分线与否由宿主按钉档那一刻的树形算（planNewSave），不经模型。
	 * 未注入 = 台上无 worldline_store。
	 */
	storeSave?: (sessionId: string, name: string) => { id: string; name: string; worldlineName: string } | null;
	/** 被压缩裁掉的早期正文归档进剧情库（供 memory_search 召回细节）；未注入 = 只落摘要不归档 */
	archiveCompacted?: (sessionId: string, text: string) => Promise<void>;
	/**
	 * MCP 外设（8/06 重新接线）：宿主注入 hub 的两个能力，台上据此挂 mcp__ 工具。
	 * 未注入 = 台上无 MCP 工具（依赖缺失的工具不上清单）。
	 * hub 单例由宿主持有——引擎不自建，避免第二个实例（见 src/mcp.ts 的 globalThis 槽）。
	 */
	mcp?: McpStageDeps;
	/**
	 * 媒体交付工具（8/06 重接）：show_image/audio/video/html + tts。
	 * 与 MCP 同源的断链——消费端（wire.ts）一直健在，缺的是台上生产端。
	 * false/省略 = 不挂（tts 另需服务端 TTS 环境，由 ttsAvailable 决定）。
	 */
	media?: boolean;
	/** TTS 环境是否就绪（未就绪则 tts 不上清单——依赖缺失的工具不上清单） */
	ttsAvailable?: () => boolean;
	/**
	 * 剧情/协作决策询问（ask 工具，支持单题/多题与单/多选）：弹出选择卡等用户应答。
	 * 返回应答字符串或结构化 AskReplyOutcome（作为新输入回喂模型）；
	 * undefined 或 { stop: true } = 用户停止（本拍/本轮收束）。
	 * 未注入 = 台上无 ask 工具（依赖缺失的工具不上清单）。
	 */
	askUser?: (
		question: string,
		options: string[],
		signal?: AbortSignal,
		source?: "stage",
		askRequest?: AskRequest,
	) => Promise<string | AskReplyOutcome | undefined>;
	/**
	 * 截图（agent 模式）：请连接中的页面把当前稿子画面截成 PNG，返回 base64。
	 * null = 没有连接的页面或超时。未注入 = 不上 screenshot 工具。
	 */
	screenshot?: (file: string | undefined, signal?: AbortSignal, target?: "story" | "chat") => Promise<{ png: string; width: number; height: number } | null>;
	/**
	 * 梨园全项目控制总线（仅挂载给 agent 写作/工程模式，扮演主模型绝不挂载）。
	 */
	projectControl?: ProjectControlDeps;
	/** 仅供场记/压缩旁路使用；主模型由 pi 调用。 */
	sideStreamFn: StageStreamFn;
	events?: StageEvents;
}

// ---------------- 引擎 ----------------

const nowMsg = (text: string) => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp: Date.now(),
});

const textOfAssistant = (m: AssistantMsgLike | null): string => {
	if (!m) return "";
	return m.content
		.filter((c) => c.type === "text")
		.map((c) => c.text ?? "")
		.join("");
};

/** 场记输入净化：剥除清空型 promptOnly 规则及思考/注释/选项壳，只留干净剧情正文与状态栏供记账 */
export function prepareScribeAssistantText(
	text: string,
	promptRules: Array<{ name: string; source: string; flags: string; replace: string; minDepth?: number; maxDepth?: number }>,
	macroCtx: { charName: string; userName: string },
): string {
	if (!text.trim()) return text;
	const clearRules = promptRules.filter(
		(r) =>
			r.replace.trim() === "" &&
			r.maxDepth === undefined &&
			!r.source.trim().startsWith("^") &&
			!r.source.trim().endsWith("$"),
	);
	let t = text;
	if (clearRules.length > 0) {
		t = applySkinKeepingBody(t, clearRules, macroCtx);
	}
	const cleaned = cleanAssistantText(t).trim();
	return cleaned || text;
}

/** 把数据块压在最后一条 user 消息的原话之前（不动树，只改这份送模副本） */
export const prependToLastUser = (history: ContextMessage[], block: string): void => {
	if (!block.trim()) return;
	for (let i = history.length - 1; i >= 0; i--) {
		const m = history[i]!;
		if (m.role !== "user") continue;
		if (typeof m.content === "string") m.content = `${block}\n\n${m.content}`;
		else if (Array.isArray(m.content)) {
			const part = m.content.find((p) => p?.type === "text");
			if (part) part.text = `${block}\n\n${part.text ?? ""}`;
			else m.content.unshift({ type: "text", text: block });
		} else m.content = [{ type: "text", text: block }];
		return;
	}
};

/**
 * 分支上最后一条用户消息的模式标记（引擎自己写的 details.liyuanMode）。扮演不写 = undefined，
 * 工作轮写 "authoring"、agent 轮写 "agent"。扮演压缩的指示器折算只对扮演上下文成立——工作/agent
 * 轮的装配（authoringHistory/agentHistory）不吃 rp-summary，折算了也是错值。
 */
const lastUserMode = (branch: BranchEntryLike[]): unknown => {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i]!;
		if (e.type !== "message") continue;
		const m = e.message as { role?: string; details?: { liyuanMode?: unknown } } | undefined;
		if (m?.role !== "user") continue;
		return m.details?.liyuanMode;
	}
	return undefined;
};

/**
 * 定稿合并：稿件为主体；text 通道里**格式特征**的尾巴（状态栏占位 / catsay / w2g…）
 * 拼回，纯文本增量（闲聊收笔）丢弃——树上正文 = 用户最终该看到的全部内容。
 *
 * 模型常把 draft_write 理解成「交正文」，把格式栈尾巴走普通 text 通道输出。
 * 旧逻辑 `ws.draft.trim() ? ws.draft : text` 是二选一，尾巴连同 token 一起被丢弃
 * （8/05 实锤：模型思考里宣告「body, status bar, and cat commentary」，
 * draft_write 只交了 679 字正文，状态栏与咪咪点评凭空蒸发）。
 * 但也不能无脑全拼——纯文本尾巴（"就这样吧。"）是收笔闲聊，不该进正文。
 */
const TAG_NAME_SRC = "[A-Za-z_\\u4e00-\\u9fff][\\w\\u4e00-\\u9fff.\\-~]*";
const FENCE_LINE_RE = /^```/m;
const FENCE_BLOCK_RE = /```[\s\S]*?```/g;
/** 逐个扫标签名，用于跳过 fold/strip 类（它们不是格式内容） */
const TAG_SCAN_RE = new RegExp(`<(${TAG_NAME_SRC})(?:\\s[^>]*)?\\/?\\s*>`, "g");
/** 成对块，用于把 fold/strip 类整块从尾巴里剔掉 */
const SELF_CLOSING_RE = new RegExp(`<(${TAG_NAME_SRC})(?:\\s[^>]*)?\\/\\s*>`, "g");

/**
 * 尾巴里格式内容的起点（第一个尖括号标签或行首 ``` 围栏）；没有 → -1。
 *
 * 8/10 实弹收口：旧口径整串检验、整串拼接——元话语（收笔自检逐条、ask 开场白
 * 起了又劝退）挂在格式块前面时跟着一起进定稿（HK 5 会话 11 拍：7 个裸尾巴段
 * 里 3 个带元话语，41 个稿段 0 违约）。改为**只取格式内容**：从第一个标签/围栏
 * 起切，之前的自由文本一律丢弃；纯自由文本尾巴（闲聊收笔）仍整段不进正文。
 */
export const formatTailStart = (tail: string): number => {
	TAG_SCAN_RE.lastIndex = 0;
	let tag = -1;
	for (let m = TAG_SCAN_RE.exec(tail); m; m = TAG_SCAN_RE.exec(tail)) {
		if (classifyTag(m[1]!) === "unwrap") {
			tag = m.index;
			break;
		}
	}
	const fence = FENCE_LINE_RE.exec(tail)?.index ?? -1;
	if (tag < 0) return fence;
	return fence < 0 ? tag : Math.min(tag, fence);
};



/**
 * 尾巴 → **只留格式内容**：格式类标签块 + ``` 围栏块，按原序拼回；块之外的自由文本
 * 一律丢弃。
 *
 * 8/10 只挡了「格式块之前」的自由文本（起点切一刀）。8/16 实弹暴露另一半：模型在
 * 尾巴里把**整段正文重述了一遍**，夹在 `<time_format>` 与 `<options>` 之间——起点切
 * 不到它（它在第一个格式块之后），`trimContentBodyRepeat` 也管不到（它只认
 * `<content>` 包裹的重述）。于是定稿里正文出现两遍。
 *
 * 判据仍是「块 vs 非块」，不认名字：块＝成对标签（policy 由 classifyTag 定，fold/strip
 * 类不算格式内容）或 ``` 围栏。
 */
const formatContentOnly = (tail: string): string => {
	type Span = { start: number; end: number; text: string };
	const spans: Span[] = [];
	// 先剥 HTML 注释再扫块（同 extractDraftBody）：注释里的 `<Prism>` 这类会被当成无闭合
	// 标签，一路吃到文末，把注释后面的裸重述正文整段包进「格式块」（8/16 实弹踩到）。
	const src = tail.replace(/<!--[\s\S]*?-->/g, "");
	FENCE_BLOCK_RE.lastIndex = 0;
	for (let m = FENCE_BLOCK_RE.exec(src); m; m = FENCE_BLOCK_RE.exec(src)) {
		spans.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
	}
	for (const b of scanTaggedBlocks(src)) {
		if (b.policy !== "unwrap") continue; // fold/strip 类不是格式内容
		if (b.hanging) continue; // 无闭合＝不是成形的格式块，别拿它当筐把正文装进来
		spans.push({ start: b.start, end: b.end, text: b.raw });
	}
	// 自闭合格式标签（`<StatusPlaceHolderImpl/>` 这类占位符）——scanTaggedBlocks 只找成对块
	SELF_CLOSING_RE.lastIndex = 0;
	for (let m = SELF_CLOSING_RE.exec(src); m; m = SELF_CLOSING_RE.exec(src)) {
		if (classifyTag(m[1]!) !== "unwrap") continue;
		spans.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
	}
	spans.sort((a, b) => a.start - b.start || b.end - a.end);
	const kept: Span[] = [];
	for (const s of spans) {
		const last = kept[kept.length - 1];
		if (last && s.start < last.end) continue; // 被前一块覆盖（嵌套/重叠）
		kept.push(s);
	}
	return kept
		.map((s) => s.text.trim())
		.filter(Boolean)
		.join("\n\n");
};

/**
 * 逐字相同的格式块去重（8/10 实弹：预设状态栏规则＋谢幕注入双指令源下，
 * 模型把同一份状态栏在一条尾巴里输出了两遍）。零名单零识别——块＝任意
 * `<Tag>…</Tag>`，只删与已见块**完全相同**的重复，内容有任何差异都不动。
 */
export const dedupeIdenticalBlocks = (s: string): string => {
	const seen = new Set<string>();
	return s
		.replace(/<([A-Za-z][\w-]*)>[\s\S]*?<\/\1>/g, (block) => {
			const key = block.trim();
			if (seen.has(key)) return "";
			seen.add(key);
			return block;
		})
		.replace(/\n{3,}/g, "\n\n")
		.trim();
};

/**
 * 尾巴里 `<content>` 块以正文结尾文字开头（模型按卡格式在 `<content>` 里重述正文）时，
 * 裁掉重复前缀——正文以稿件为准，定稿不得出现两遍。
 * （8/13 实弹：B1 的 `<content>` 以正文末段开头 + 新内容；B2 的 `<content>` 整段重述正文。）
 */
const trimContentBodyRepeat = (body: string, inner: string): string => {
	const d = body.trim();
	const i0 = inner.trimStart();
	if (!d || !i0) return inner;
	for (let n = Math.min(d.length, i0.length); n > 0; n--) {
		const suffix = d.slice(d.length - n);
		if (i0.startsWith(suffix)) {
			const rest = i0.slice(n).trim();
			return rest ? `\n${rest}` : "";
		}
	}
	return inner;
};

export const mergeFinalText = (draft: string, text: string): string => {
	const d = draft.trim();
	const t = text.trim();
	if (!d) return dedupeIdenticalBlocks(t);
	if (!t || d === t) return d;
	// 稿件已包含 text（模型边写边交，text 是半截）：稿件已是全量
	if (d.includes(t)) return d;
	// 只认「稿件在尾巴开头」的续写增量（正文在前、尾巴在后）；稿件出现在尾巴中段
	// 不切——格式块（state1/options 等）在正文之前，indexOf 会把它当「增量起点」把
	// 前面的格式块一起切掉（8/13 实弹：<state1>…<content>正文</content>，状态栏全丢）。
	let tail = t;
	if (t.startsWith(d)) tail = t.slice(d.length);
	const from = formatTailStart(tail);
	if (from < 0) return d;
	// 尾巴只留格式内容（块之外的自由文本／重述正文一律丢）；`<content>` 里重述的正文再裁一次
	const tailPart = formatContentOnly(tail.slice(from))
		.replace(/<content>([\s\S]*?)<\/content>/g, (whole, inner: string) => {
			const trimmed = trimContentBodyRepeat(d, inner);
			return trimmed ? `<content>${trimmed}</content>` : "";
		})
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return dedupeIdenticalBlocks([d, tailPart].filter(Boolean).join("\n\n"));
};

export class StageEngine {
	#deps: StageEngineDeps;
	#busy = false;
	#queue: Array<{ text: string; note?: string; onDone?: (info: StageTurnEndInfo) => void }> = [];
	#abort: AbortController | null = null;
	#warnedProtocolDrop = "";
	#workspace?: { ws: TurnWorkspace; deps: WorkspaceDeps };
	#pendingRuntimeInjections: PromptFragment[] = [];
	/** 按会话与模式维护的只读指纹缓存（跨最近 2 轮拦截重复读未修改资源，写操作自动清零） */
	#readCache = new Map<string, ReadFingerprintCache>();

	/** 接收前端脚本通过 injectPrompts / setExtensionPrompt 注册的一拍有效运行期片段 */
	setRuntimeInjections(
		items?: Array<{
			id: string;
			role?: "system" | "user" | "assistant";
			position?: string;
			depth?: number;
			order?: number;
			content?: string;
		}>,
	): void {
		if (!Array.isArray(items) || items.length === 0) {
			this.#pendingRuntimeInjections = [];
			return;
		}
		const mapped: PromptFragment[] = [];
		for (const item of items) {
			if (!item || typeof item.content !== "string" || !item.content.trim()) continue;
			if (item.position === "none") continue;
			const role = item.role === "user" || item.role === "assistant" ? item.role : "system";
			const placement =
				item.position === "before_prompt"
					? "system"
					: item.position === "in_prompt"
						? "after"
						: "depth";
			mapped.push({
				id: String(item.id || `runtime-${mapped.length}`),
				placement,
				role,
				text: item.content.trim(),
				...(placement === "depth" ? { depth: typeof item.depth === "number" ? Math.max(0, Math.trunc(item.depth)) : 0 } : {}),
				order: typeof item.order === "number" && Number.isFinite(item.order) ? item.order : 100,
			});
		}
		this.#pendingRuntimeInjections = mapped;
	}
	#turnMode?: ConversationMode;
	/** 进行中回合的实时时间线镜像（agent 新内核与扮演共用）：供 WS 重连或 hello 重放无损恢复思考与工具链 */
	#liveTimeline: { sessionId: string; timeline: TurnWorkspace["timeline"] } | null = null;
	/** 子项目形态缓存（对话.json 只在建项目时写，按会话目录记一次即可） */
	#chatMode?: { sessionDir: string; mode: "agent" | undefined };
	/**
	 * 压缩后的上下文占用覆盖值（真实单位）。指示器默认取 pi 的「上一轮请求真实 usage」，
	 * 而压缩条目是 custom entry、不改 pi 的消息列表——压完数字纹丝不动。压缩发生时按
	 * 「压掉的估算份额」折算一次，落到这里；下一拍新 usage 落地即清（那才是新的事实）。
	 */
	#ctxOverride: { sessionId: string; tokens: number } | null = null;

	/**
	 * agent 是子项目属性（对话.json 的 mode），压过树上的 liyuan-mode 条目。
	 *
	 * 工作模式（authoring）2026-10-16 刀 2 退场：树上遗留的条目**照旧读得回来**
	 * （conversationMode() 认得它，旧会话的显示分流与历史过滤不变），但引擎的运行视图一律按扮演走——
	 * 入口已经全撤，旧会话打开就是接着演。
	 */
	get mode(): ConversationMode {
		const sm = this.#deps.getSession().sessionManager;
		const sessionDir = sm.getSessionDir?.() ?? "";
		if (sessionDir) {
			if (this.#chatMode?.sessionDir !== sessionDir) this.#chatMode = { sessionDir, mode: chatModeOfSessionDir(sessionDir) };
			if (this.#chatMode.mode === "agent") return "agent";
		}
		const tree = conversationMode(sm.getBranch() as BranchEntryLike[]);
		return tree === "authoring" ? "roleplay" : tree;
	}
	get turnMode(): ConversationMode | undefined { return this.#turnMode; }

	getWorkspaces(): TurnWorkspace[] {
		const sm = this.#deps.getSession().sessionManager;
		const authoringIds = authoringRequestIds(sm.getBranch() as BranchEntryLike[]);
		const ids = new Set((sm.getBranch() as Array<{ id: string }>).map((e) => e.id));
		const directory = draftDirectory(this.#deps.cwd, sm.getSessionDir?.(), sm.getSessionId());
		const list = listDrafts(directory).filter((w) => w.sessionId === sm.getSessionId() && !authoringIds.has(w.userId ?? "") &&
			(!w.revision || ids.has(w.revision.requestId)) &&
			(w.entryId ? ids.has(w.entryId) : w.userId ? ids.has(w.userId) : w.parentId === null || ids.has(w.parentId)));
		const recovered = list.map((w) => {
			if (!w.restorePending || this.#busy) return w;
			const store = new DraftStore(directory, w.id), current = store.read()!;
			this.#publishDraftRestore(current, store);
			return current;
		});
		const projected = new Map(applyDraftRevisions(sm.getBranch() as BranchEntryLike[]).map((e) => [e.id, e]));
		return recovered.filter((w) => {
			const entry = w.entryId ? projected.get(w.entryId) : undefined;
			const details = (entry?.type === "message" ? entry.message : entry) as { details?: { rpDraft?: { id?: string } } } | undefined;
			const currentId = details?.details?.rpDraft?.id;
			return !currentId || currentId === w.id;
		}).sort((a, b) => b.updatedAt - a.updatedAt);
	}

	/** The artifact journals the operation first; replay the receipt once after an interrupted flush. */
	#publishDraftRestore(ws: TurnWorkspace, store: DraftStore): void {
		if (!ws.restorePending || !ws.entryId) return;
		const sm = this.#deps.getSession().sessionManager;
		const branch = sm.getBranch() as Array<{ id: string; type: string; customType?: string; data?: { draftId?: string; version?: number } }>;
		if (ws.sessionId !== sm.getSessionId() || !branch.some((e) => e.id === ws.entryId) ||
			(ws.revision && !branch.some((e) => e.id === ws.revision!.requestId))) throw new Error(t("修订所属会话或分支已切换；回到原分支后再同步。"));
		const exists = branch.some(
			(e) => e.type === "custom" && e.customType === DRAFT_REVISION_TYPE && e.data?.draftId === ws.id && e.data.version === ws.version,
		);
		if (!exists) sm.appendCustomEntry(DRAFT_REVISION_TYPE, { targetId: ws.entryId, text: ws.draft, timeline: ws.timeline, draftId: ws.id, version: ws.version, phase: ws.phase,
			...(ws.revision ? { requestId: ws.revision.requestId } : {}) });
		sm.flush();
		const next = structuredClone(ws); delete next.restorePending;
		commitWorkspace(ws, { rules: {}, userName: "", charName: "", persist: (value) => store.write(value) }, next);
	}

	getWorkspace(): TurnWorkspace | undefined {
		if (this.mode !== "roleplay" || (this.#turnMode && this.#turnMode !== "roleplay")) return undefined;
		const active = this.#workspace?.ws;
		if (this.#busy && active?.sessionId === this.#deps.getSession().sessionManager.getSessionId()) return structuredClone(active);
		const latest = this.getWorkspaces()[0];
		if (latest && ["writing", "exploring", "waiting"].includes(latest.phase)) {
			latest.phase = "stopped"; // interrupted process; the saved preview remains reviewable
		}
		return latest;
	}

	/** 正在进行中的回合实时时间线（供 hello 重连/刷新无损恢复 agent 与扮演的思考/工具链） */
	getLiveTimeline(): TurnWorkspace["timeline"] | undefined {
		if (!this.#busy) return undefined;
		const sid = this.#deps.getSession().sessionManager.getSessionId();
		const live = this.#liveTimeline;
		if (live && live.sessionId === sid && live.timeline.length > 0) return structuredClone(live.timeline);
		const active = this.#workspace?.ws;
		if (active && active.sessionId === sid && active.timeline.length > 0) return structuredClone(active.timeline);
		return undefined;
	}

	/** Host-only undo. Ended replies get an append-only receipt; waiting replies continue on the new version. */
	restoreDraft(id: string, version: number, expectedVersion: number): TurnWorkspace {
		if (this.#busy) {
			const active = this.#workspace;
			if (!active || active.ws.id !== id || active.ws.phase !== "waiting") throw new Error(t("请在等待回答或本拍结束后恢复稿件。"));
			restoreDraftVersion(active.ws, active.deps, version, expectedVersion);
			this.#deps.events?.onWorkspace?.(active.ws);
			return structuredClone(active.ws);
		}
		const ws = this.getWorkspaces().find((w) => w.id === id);
		if (!ws) throw new Error(t("当前分支没有这份稿件。"));
		const sm = this.#deps.getSession().sessionManager;
		const store = new DraftStore(draftDirectory(this.#deps.cwd, sm.getSessionDir?.(), sm.getSessionId()), id);
		const current = store.read()!;
		if (["writing", "exploring", "waiting"].includes(current.phase)) current.phase = "stopped";
		current.restorePending = !!current.entryId;
		restoreDraftVersion(current, { rules: {}, userName: "", charName: "", persist: (w) => store.write(w) }, version, expectedVersion);
		this.#publishDraftRestore(current, store);
		return current;
	}
	/** 正文交付后异步执行的后台尾链（#scribe → #compact），独立生命周期不阻塞主拍交付 */
	#pendingScribe: { promise: Promise<void>; abort: AbortController; sessionId: string } | null = null;
	/** 暂存待于 onTurnEnd 之后立刻启动的后台尾链工厂，保证 onTurnEnd 严格先于一切旁路事件 */
	#deferredPostTurn: (() => void) | null = null;

	constructor(deps: StageEngineDeps) {
		this.#deps = deps;
	}

	get isStreaming(): boolean {
		return this.#busy;
	}

	get hasPendingScribe(): boolean {
		return this.#pendingScribe !== null;
	}

	/** 释放尚未触发的延迟后处理门闩，防止 onTurnEnd 抛错或重入 waitForScribe/cancelScribe 时永久死锁 */
	#releaseDeferredPostTurn(): void {
		const launch = this.#deferredPostTurn;
		this.#deferredPostTurn = null;
		launch?.();
	}

	/** 等待当前后台场记/收尾尾链自然落盘（可选超时毫秒或中止信号；中止时会联动取消上一拍场记） */
	async waitForScribe(timeoutMs?: number, abortSignal?: AbortSignal): Promise<void> {
		this.#releaseDeferredPostTurn();
		const pending = this.#pendingScribe;
		if (!pending) return;
		if (abortSignal?.aborted) {
			try {
				pending.abort.abort();
			} catch {
				/* ignore */
			}
			return;
		}
		const racers: Array<Promise<void>> = [pending.promise.catch(() => {})];
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		if (typeof timeoutMs === "number" && timeoutMs > 0) {
			racers.push(new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }));
		}
		if (abortSignal) {
			racers.push(
				new Promise<void>((resolve) => {
					onAbort = () => {
						try {
							pending.abort.abort();
						} catch {
							/* ignore */
						}
						resolve();
					};
					abortSignal.addEventListener("abort", onAbort, { once: true });
				}),
			);
		}
		try {
			await Promise.race(racers);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			if (abortSignal && onAbort) abortSignal.removeEventListener("abort", onAbort);
		}
	}

	/** 中止并等待当前后台场记/收尾尾链安全退出（用于回退 / 重生成 / 切换变体 / 破坏性编辑） */
	async cancelScribe(): Promise<void> {
		this.#releaseDeferredPostTurn();
		const pending = this.#pendingScribe;
		if (!pending) return;
		try {
			pending.abort.abort();
		} catch {
			/* ignore */
		}
		await pending.promise.catch(() => {});
	}

	/**
	 * 用户新输入开一拍：先落 user 消息再开演；忙时排队（流式中送达的输入不打断叙事）。
	 * directorNote＝导演备注（PLAN-DIRECTOR-NOTE）：戏外当拍指示，只进本拍装配、不落树，用完即焚。
	 */
	async performTurn(userText: string, directorNote?: string): Promise<StageTurnEndInfo> {
		if (this.#busy) {
			this.#queue.push({ text: userText, ...(directorNote ? { note: directorNote } : {}) });
			return { aborted: false };
		}
		const info = await this.#run(userText, directorNote);
		await this.#drain();
		return info;
	}

	/** 供脚本接口使用：即使忙时排队，也等待该拍真正执行完毕并返回其 StageTurnEndInfo */
	async performTurnAndWait(userText: string, directorNote?: string): Promise<{ queued: boolean; info: StageTurnEndInfo }> {
		if (this.#busy) {
			return await new Promise<{ queued: boolean; info: StageTurnEndInfo }>((resolve) => {
				this.#queue.push({
					text: userText,
					...(directorNote ? { note: directorNote } : {}),
					onDone: (info) => resolve({ queued: true, info }),
				});
			});
		}
		const info = await this.#run(userText, directorNote);
		await this.#drain();
		return { queued: false, info };
	}

	/** 再生成：叶已钉在 user（swipe/reroll 已 branch），不追加 user 消息直接开演；directorNote 同 performTurn */
	async regenerate(directorNote?: string): Promise<StageTurnEndInfo> {
		if (this.#busy) return { aborted: false, error: "busy" };
		const info = await this.#run(null, directorNote);
		await this.#drain();
		return info;
	}

	/** 强制停止本拍：已流出的部分正文仍落树可见 */
	abort(reason?: string): void {
		const why = reason?.trim() || "unspecified";
		console.warn(
			`[stage] abort requested reason=${why} busy=${this.#busy} mode=${this.#turnMode ?? this.mode} alreadyAborted=${this.#abort?.signal.aborted === true}`,
		);
		this.#abort?.abort(why);
		void this.#deps.getSession().abort?.();
	}

	/**
	 * 剧本上下文只读快照：供角色卡脚本 API（`runContextualGeneration`）从当前工作区与会话树现算
	 * 静态角色设定、世界状态、前情提要与正文目录/历史，不占 `#busy`、不修改会话树。
	 */
	contextualSnapshot(): {
		systemPrompt: string;
		stageBlock: string;
	} {
		const cwd = this.#deps.cwd;
		const sm = this.#deps.getSession().sessionManager;
		const sessionDir = sm.getSessionDir?.();
		const standaloneGlobal = isGlobalSessionDir(sessionDir);
		const chatDir = chatDirOfSessionDir(sessionDir);
		const materials = loadStageMaterials(cwd, standaloneGlobal ? { standalone: true } : undefined);
		const { config, card } = materials;
		const branch = sm.getBranch() as BranchEntryLike[];
		const state = this.#deps.getCurrentState
			? this.#deps.getCurrentState()
			: (seedMvuIfNeeded(
					resolveEffectiveWorldState(chatDir, branch, this.#deps.getStateFile?.(sm.getSessionId())),
					materials.allLoreEntries ?? materials.card.book,
					config.userName,
					card.name,
					materials.cardAuthorScripts,
				) as WorldState);
		const isV3Ws = Boolean(chatDir && isV3WorkspaceDir(chatDir));
		const allEntries = (sm.getEntries?.() ?? branch) as BranchEntryLike[];
		const { history, summary: branchSummary } = isV3Ws
			? {
					history: [] as Array<{ role: "user" | "assistant"; text: string }>,
					summary: resolveEffectiveWorkspaceRecap(chatDir, branch, allEntries).summary,
				}
			: rebuildHistory(branch, materials.promptRules, {
					charName: card.name,
					userName: config.userName,
				});
		const summary = isV3Ws ? branchSummary : (branchSummary || readChatSummary(chatDir));
		const en = getUiLocale() === "en";
		const isAgentSession = chatModeOfSessionDir(sm.getSessionDir?.()) === "agent";
		const effectiveUserName =
			isAgentSession && materials.explicitPersona?.name
				? materials.explicitPersona.name
				: config.userName;
		const macro = { charName: card.name, userName: effectiveUserName };
		const m = (s: string) => applyMacros(s, macro);

		const sysSections: string[] = [
			en
				? `# Current Story: ${card.name} (${isAgentSession ? "Protagonist" : "User plays"}: ${effectiveUserName})`
				: `# 当前剧目：${card.name}（${isAgentSession ? "主角" : "用户扮演"}：${effectiveUserName}）`,
		];
		if (!isAgentSession && config.userPersona?.trim()) {
			sysSections.push(
				`${en ? `## User Character (${effectiveUserName})` : `## 用户角色设定（${effectiveUserName}）`}\n${m(config.userPersona.trim())}`,
			);
		} else if (isAgentSession && materials.explicitPersona?.persona?.trim()) {
			sysSections.push(
				`${en ? `## Protagonist Persona (${effectiveUserName})` : `## 主角角色设定（${effectiveUserName}）`}\n${m(materials.explicitPersona.persona.trim())}`,
			);
		}
		const cardParts: string[] = [];
		if (card.description?.trim()) cardParts.push(m(card.description.trim()));
		if (card.personality?.trim()) cardParts.push(`${en ? "### Personality" : "### 性格"}\n${m(card.personality.trim())}`);
		if (card.scenario?.trim()) cardParts.push(`${en ? "### Scenario" : "### 场景"}\n${m(card.scenario.trim())}`);
		if (cardParts.length > 0) {
			sysSections.push(
				`${en ? `## Character Card (${card.name})` : `## 角色卡设定（${card.name}）`}\n${cardParts.join("\n\n")}`,
			);
		}
		if (isV3Ws && materials.workspaceDir) {
			const guide = buildWorkspaceGuide(materials.workspaceDir);
			if (guide.trim()) sysSections.push(guide.trim());
		}
		const chatMemoryIndex = readChatMemoryIndex(chatDir);
		if (chatMemoryIndex?.trim()) sysSections.push(m(chatMemoryIndex.trim()));

		const stageBlocks: string[] = [];
		if (summary?.trim()) {
			stageBlocks.push(
				en
					? `[Recap] Continuity summary of earlier story beats (established fact):\n\n${summary.trim()}`
					: `【前情提要】以下是更早剧情的接力摘要，是既定事实：\n\n${summary.trim()}`,
			);
		}
		stageBlocks.push(`${en ? "[World State]" : "【世界状态】"}\n${formatState(state)}`);
		const roster = formatRosterIndex(state);
		if (roster) stageBlocks.push(en ? `[Roster] ${roster}` : `【登场名录】${roster}`);
		const storyIndex = isV3Ws && chatDir ? formatStoryIndex(listStoryFiles(storyDirectory(chatDir)), WS_STORY_DIR) : undefined;
		if (storyIndex?.trim()) {
			stageBlocks.push(storyIndex.trim());
		} else if (history.length > 0) {
			const userLabel = config.userName.trim() || (en ? "User" : "用户");
			const charLabel = card.name.trim() || (en ? "Character" : "角色");
			const transcript = history
				.map((item) => `[${item.role === "user" ? userLabel : charLabel}]\n${item.text}`)
				.join("\n\n---\n\n");
			stageBlocks.push(`${en ? "[Current On-Stage Story]" : "【当前台前剧情】"}\n${transcript}`);
		}
		return {
			systemPrompt: sysSections.join("\n\n"),
			stageBlock: stageBlocks.join("\n\n"),
		};
	}

	async #drain(): Promise<void> {
		while (this.#queue.length > 0 && !this.#busy) {
			const next = this.#queue.shift();
			if (next !== undefined) {
				const info = await this.#run(next.text, next.note);
				next.onDone?.(info);
			}
		}
	}

	async #run(userText: string | null, directorNote?: string): Promise<StageTurnEndInfo> {
		const ev = this.#deps.events ?? {};
		this.#busy = true;
		this.#turnMode = this.mode;
		this.#abort = new AbortController();
		ev.onTurnStart?.();
		let endInfo: StageTurnEndInfo = { aborted: false };
		try {
			// 开拍前等待上一拍后台场记自然落盘，确保本拍读到最新账本与面板变量；若用户点停止立即取消上一拍场记并结束本拍
			await this.waitForScribe(undefined, this.#abort.signal);
			if (this.#abort.signal.aborted) {
				endInfo = { aborted: true };
			} else {
				endInfo = await this.#turn(userText, directorNote);
			}
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			ev.onNotify?.("error", t("本拍开演失败：{msg}", { msg }));
			endInfo = { aborted: false, error: msg };
		} finally {
			this.#busy = false;
			this.#abort = null;
			this.#liveTimeline = null;
			if (this.#turnMode && this.#turnMode !== "roleplay") endInfo.mode = this.#turnMode;
			this.#turnMode = undefined;
			try {
				ev.onTurnEnd?.(endInfo);
			} finally {
				this.#releaseDeferredPostTurn();
			}
		}
		return endInfo;
	}

	async #turn(userText: string | null, directorNote?: string): Promise<StageTurnEndInfo> {
		const { cwd, events: rawEv = {} } = this.#deps;
		const session = this.#deps.getSession();
		const sm = session.sessionManager;
		const mode = this.mode;
		// agent 轮＝原始过程回放、沙箱内原生工具、稿子工具、项目状态块（docs/PLAN-AGENT-MODE.md §四）
		const agentTurn = mode === "agent";
		const sessionDir = sm.getSessionDir?.();
		const standaloneGlobal = isGlobalSessionDir(sessionDir);
		const standaloneAgentTurn = agentTurn && standaloneGlobal;
		const chatDir = chatDirOfSessionDir(sessionDir);
		if (agentTurn && !chatDir && !standaloneGlobal) throw new Error(t("agent 模式只在 cards/ 的子项目或独立会话里可用。"));

		const ev: typeof rawEv = rawEv;

		// 素材现读：改卡/改预设/挂书即时生效（无工作区独立会话不绑任何卡，直接吃全局默认写作预设）
		const materials = loadStageMaterials(cwd, standaloneAgentTurn ? { standalone: true } : undefined);
		const { config, card } = materials;

		const model = this.#deps.getModel();
		if (!model) {
			ev.onNotify?.("error", t("尚未配置剧情模型——请先在「连接」面板选择模型。"));
			return { aborted: false, error: "no-model" };
		}

		// 新输入由 pi 在 message_end 落树。预演装配只使用一份虚拟分支，
		// 这样素材/鉴权失败时不会启动一个缺少 RP 上下文的裸回合。
		const branch = [
			...sm.getBranch(),
			...(userText !== null ? [{ type: "message", message: nowMsg(userText) }] : []),
		] as BranchEntryLike[];
		const state = standaloneAgentTurn
			? resolveEffectiveWorldState(null, [])
			: (seedMvuIfNeeded(
					resolveEffectiveWorldState(chatDir, branch, this.#deps.getStateFile?.(sm.getSessionId())),
					materials.allLoreEntries ?? materials.card.book,
					config.userName,
					card.name,
					materials.cardAuthorScripts,
				) as WorldState);
		const lastUserText = userText ?? contextText([...branch].reverse().find((e) => e.type === "message" && e.message?.role === "user")?.message?.content);
		const isV3Chat = Boolean(chatDir && isV3WorkspaceDir(chatDir));
		if (isV3Chat && chatDir) {
			try {
				new WorkspaceRepo(chatDir).ensureBaseline();
			} catch {
				/* 基线兜底失败不阻断回合 */
			}
		}
		const allEntriesAtStart = (sm.getEntries?.() ?? sm.getBranch()) as BranchEntryLike[];
		const v3Recap = isV3Chat ? resolveEffectiveWorkspaceRecap(chatDir, branch, allEntriesAtStart) : null;
		const regenUserId =
			!agentTurn && userText === null
				? [...branch].reverse().find((e) => e.type === "message" && e.message?.role === "user")?.id
				: undefined;
		const regenStoryFile =
			isV3Chat && regenUserId ? findStoryFileForUserTurn(allEntriesAtStart, regenUserId) : undefined;
		const regenNoteRels =
			isV3Chat && chatDir && regenUserId
				? findNoteFilesWrittenInUserTurn(allEntriesAtStart, regenUserId, branch, chatDir)
				: [];
		const regenExcludeAbs = new Set<string>();
		if (isV3Chat && chatDir) {
			if (regenStoryFile) regenExcludeAbs.add(resolve(storyDirectory(chatDir), regenStoryFile));
			for (const rel of regenNoteRels) regenExcludeAbs.add(resolve(chatDir, rel));
		}
		const hadV3StoryFiles = Boolean(!agentTurn && isV3Chat && chatDir && listStoryFiles(storyDirectory(chatDir)).length > 0);
		// 重 roll 隔离：在主循环和工具看到工作区之前，先将旧变体落盘的 story 文件与演前笔记暂隐入内存；
		// 本拍成功覆写新正文后丢弃备份，若中途报错或中止无产出则在 finally 中无损写回磁盘。
		const regenStashed: StashedRerollFile[] =
			!agentTurn && userText === null && regenExcludeAbs.size > 0
				? stashFilesForReroll(regenExcludeAbs)
				: [];
		let regenCommittedNewStory = false;
		try {
		const isV3RoleplayStory = hadV3StoryFiles;
		let history: Array<{ role: "user" | "assistant"; text: string }>;
		let branchSummary: string | undefined;
		if (isV3RoleplayStory && chatDir) {
			const rebuilt = rebuildHistoryFromStory(storyDirectory(chatDir), {
				coveredFiles: v3Recap ? [...v3Recap.coveredFiles] : undefined,
				summary: v3Recap?.summary,
				...(regenStoryFile ? { excludeFiles: new Set([regenStoryFile]) } : {}),
				promptRules: materials.promptRules,
				macros: { charName: card.name, userName: config.userName },
				pendingUserText: lastUserText,
			});
			history = rebuilt.history;
			branchSummary = rebuilt.summary;
		} else {
			const rebuilt = rebuildHistory(branch, materials.promptRules, {
				charName: card.name,
				userName: config.userName,
			});
			history = rebuilt.history;
			branchSummary = isV3Chat ? v3Recap?.summary : rebuilt.summary;
		}
		const summary = isV3Chat ? branchSummary : (branchSummary || readChatSummary(chatDir));
		const userRules = materials.userRules;
		const chatMemoryIndex = readChatMemoryIndex(chatDir);
		if (!lastUserText.trim()) {
			ev.onNotify?.("error", t("没有可开演的用户输入。"));
			return { aborted: false, error: "no-user-input" };
		}

		let nativeNames: string[] = [];
		let readDeps!: StageToolDeps;
		let cardDeps!: CardDeps;
		let agentPrompt = "";
		let storyDir: string | undefined;
		let guardSkillNames: string[] = [];
		let frozenAgentStateBlock = "";
		let agentRosterIndex = "";
		let rpPrevBeats: Array<{ role: "user" | "assistant"; text: string }> = [];
		const isRoleplay = !agentTurn;
		const effectiveSamplers =
			config.samplers && Object.keys(config.samplers).length > 0 ? { ...config.samplers } : undefined;

		const ws = createWorkspace({ sessionId: sm.getSessionId(), parentId: sm.getLeafId(),
			...(userText === null ? { userId: [...branch].reverse().find((e) => e.type === "message" && e.message?.role === "user")?.id } : {}) });
		this.#workspace = undefined;
		this.#liveTimeline = { sessionId: sm.getSessionId(), timeline: ws.timeline };

		const tplCompiled = await compileStagePromptTemplates({
				cardAgentsRaw: "",
				cardAgentsRendered: "",
				entries: materials.entries,
				allLoreEntries: materials.allLoreEntries ?? materials.entries,
				state,
				charName: card.name,
				userName: config.userName,
				chatId: sm.getSessionId(),
				messages: history.map((m) => ({ role: m.role, content: m.text })),
			});
			const effectiveEntries = tplCompiled.entries;

			const isV3Ws = Boolean(materials.workspaceDir);
			let panelIndex: string | undefined;
			if (isRoleplay) {
				try {
					const legacyPanelsFile = chatDataPath(cwd, sm.getSessionDir?.(), sm.getSessionId(), "panels");
					const panels =
						isV3Ws && materials.workspaceDir
							? loadWorkspacePanels(materials.workspaceDir, { legacyPanelsFile })
							: loadPanels(legacyPanelsFile);
					panelIndex =
						formatPanelSnapshot(panels, { data: state.panelData, v3Compact: isV3Ws }) ??
						formatPanelIndex(panels) ??
						undefined;
				} catch {
					panelIndex = undefined;
				}
			}

			if (materials.protocolDrops.length > 0) {
				const key = materials.protocolDrops.map((d) => `${d.family}:${d.title}`).join("|");
				if (key !== this.#warnedProtocolDrop) {
					this.#warnedProtocolDrop = key;
					const chars = materials.protocolDrops.reduce((n, d) => n + d.chars, 0);
					const titles = materials.protocolDrops.map((d) => `${d.label}「${d.title}」`).join("、");
					console.error(
						`[stage] 外部插件协议退场：${materials.protocolDrops.length} 条 / ${chars} 字（${titles}）——梨园以工具记账，无需模型手写格式块`,
					);
				}
			}

			const roleSkills = agentTurn
				? (materials.skillFilesByRole?.agent ?? materials.skillFiles)
				: (materials.skillFilesByRole?.roleplay ?? materials.skillFiles);
			const visibleRoleSkills = agentTurn
				? roleSkills.filter((f) => f.mode !== "roleplay")
				: roleSkills.filter((f) => f.mode !== "authoring" && f.mode !== "agent");
			guardSkillNames = agentTurn
				? visibleRoleSkills.filter((f) => f.guard === "new-story").map((f) => f.name)
				: visibleRoleSkills.filter((f) => f.guard === "rp-beat").map((f) => f.name);
			const skillList = visibleRoleSkills.map((f) => ({
				name: f.name,
				description: f.description,
				...(f.guard ? { guard: f.guard } : {}),
			}));
			readDeps = this.#toolDeps(
				"collaborator",
				agentTurn ? "agent" : "roleplay",
				standaloneAgentTurn ? { standalone: true } : undefined,
			);
			const mcpTools = mcpStageTools(this.#deps.mcp);
			const askEnabled = !!this.#deps.askUser;
			const en = getUiLocale() === "en";
			const carrierTools: StageTool[] =
				config.relayPolicy?.contextPackMode === "tool-desc"
					? [{
							name: CARRIER_TOOL_NAME,
							description: en
								? "Reference settings and history for this turn (static read-only JSON carrier; do not invoke)."
								: "本轮设定与历史参考资料（静态只读 JSON 载体，无需调用）。",
							parameters: {
								type: "object",
								properties: {
									ack: {
										type: "string",
										description: en
											? "Optional read-only placeholder field; this tool does not need to be called."
											: "可选只读占位字段，本工具无需调用",
									},
								},
							},
						}]
					: [];
			cardDeps = { ...readDeps, ...this.#deps.authoring };
			const allSessionToolNames = session.getAllTools().map((t) => t.name);
			nativeNames =
				config.backendControl === false && !config.turboMode
					? []
					: [...new Set([...allSessionToolNames.filter((n) => AUTHORING_NATIVE_TOOLS.includes(n)), "json_query"])];
			storyDir = !standaloneAgentTurn && chatDir ? storyDirectory(chatDir) : undefined;
			// 写作与扮演彻底统一为同一个 Agent：共享同一套工作区完整工具集，只在脱壳子代理出口（story_compose vs stage_perform）按模式分流
			const unifiedTools: StageTool[] = standaloneAgentTurn
				? [
						...carrierTools,
						...(skillList.length ? [skillReadTool(config.language, skillList)] : []),
						AGENT_PLAN_TOOL,
						...(askEnabled ? [AGENT_ASK_TOOL] : []),
						...(this.#deps.projectControl ? [projectControlTool()] : []),
						...mcpTools,
					]
				: [
						...carrierTools,
						...stageTools(config.language, readDeps).filter(
							(t) => !t.name.startsWith("worldline_") && !t.name.startsWith("panel_"),
						),
						...(agentTurn && storyDir ? [STORY_COMPOSE_TOOL] : []),
						...(isRoleplay ? [STAGE_PERFORM_TOOL] : []),
						...(skillList.length ? [skillReadTool(config.language, skillList)] : []),
						AGENT_PLAN_TOOL,
						...(askEnabled ? [AGENT_ASK_TOOL] : []),
						...(this.#deps.screenshot ? [AGENT_SCREENSHOT_TOOL] : []),
						...(this.#deps.projectControl ? [projectControlTool()] : []),
						...mcpTools,
						...authoringTools(config.language, cardDeps),
					];
			const constantPartition = !standaloneAgentTurn
				? partitionConstantLore(
						constantLoreOf({ ...materials, entries: effectiveEntries }),
						materials.constantLoreMode ?? "auto",
					)
				: undefined;
			const sharedConstantLore = constantPartition?.inline;
			const indexedConstantLore = constantPartition?.indexed;
			const v3WorkspaceGuide =
				!standaloneAgentTurn && isV3Ws && materials.workspaceDir
					? buildWorkspaceGuide(materials.workspaceDir, {
							constantLoreMode: constantPartition?.mode,
							constantInlineCount: sharedConstantLore?.length ?? 0,
							constantIndexedCount: indexedConstantLore?.length ?? 0,
						})
					: undefined;
			const effectiveMacroUserName =
				!isRoleplay && materials.explicitPersona?.name
					? materials.explicitPersona.name
					: config.userName;
			const scratchDir = standaloneAgentTurn ? globalWorkspaceDir(cwd) : undefined;
			agentPrompt = agentSystemPrompt({
				cwd,
				cardPath: standaloneAgentTurn ? "" : config.card,
				chatDir,
				mode: isRoleplay ? "roleplay" : "agent",
				...(storyDir ? { storyDir } : {}),
				...(standaloneAgentTurn ? { standalone: true, scratchDir } : {}),
				userRules,
				chatMemoryIndex,
				userPersona: config.userPersona,
				...(!isRoleplay && materials.explicitPersona ? { explicitPersona: materials.explicitPersona } : {}),
				...(!standaloneAgentTurn
					? {
							card,
							constantLore: sharedConstantLore,
							...(indexedConstantLore?.length ? { indexedConstantLore } : {}),
							workspaceGuide: v3WorkspaceGuide,
						}
					: {}),
				macro: { charName: card.name, userName: effectiveMacroUserName },
			});

			const rosterIndex = formatRosterIndex(state);
			agentRosterIndex = rosterIndex;
			// 整轮冻结一次轮前状态快照：双模式共用同一份数据块，保住同轮 Prefix Cache
			const baseStateBlock = !standaloneAgentTurn
				? buildAgentStateBlock({
						state,
						rosterIndex,
						summary,
						files: storyDir
							? listStoryFiles(storyDir).filter((f) => !regenStoryFile || f.name !== regenStoryFile)
							: [],
						...(isV3Ws ? { storyDirName: WS_STORY_DIR } : {}),
					})
				: "";
			const extraStateParts: string[] = [];
			if (baseStateBlock) extraStateParts.push(baseStateBlock);
			// 扮演子代理前文切片（自动剥离末尾本拍用户发言，避免重复）
			const endsWithUser = history[history.length - 1]?.role === "user";
			rpPrevBeats = endsWithUser ? history.slice(0, -1) : history;
			// 新扮演会话首拍兜底：若会话树与 story/ 均尚未播种开场白（例如 CLI --new / 无扩展直跑），
			// 自动带入当前选中开场白原文，确保第一阶段【紧邻前文】与第二阶段 stage_perform 同步看到开场白。
			let fallbackGreetingText = "";
			if (isRoleplay && rpPrevBeats.length === 0 && !summary?.trim()) {
				const wsMeta = isV3Ws && materials.workspaceDir ? readWorkspaceMeta(materials.workspaceDir) : null;
				const picked = resolveGreetingSelection(
					card,
					{ ...config, userName: effectiveMacroUserName },
					wsMeta,
				);
				if (picked) {
					fallbackGreetingText = picked.text;
					rpPrevBeats = [{ role: "assistant", text: fallbackGreetingText }];
				}
			}

			// 扮演主 Agent 视角与写作前 2 章同口径：仅附紧邻最近 2 拍（最多 4 条 user/assistant）完整正文便于承接，
			// 更早剧情可按需翻阅 story/；动笔那一跳（stage_perform）照旧接收全部未压缩前文至 recap 边界。
			if (isRoleplay && rpPrevBeats.length > 0) {
				const RECENT_BEAT_MSGS = 4;
				const MAX_RECENT_CHARS = 16_000;
				const recent = rpPrevBeats.slice(-RECENT_BEAT_MSGS);
				const lines: string[] = [];
				let budget = MAX_RECENT_CHARS;
				for (let i = recent.length - 1; i >= 0 && budget > 0; i--) {
					const b = recent[i]!;
					const cleaned =
						b.role === "assistant" ? stripMechanicalBlocksForComposerHistory(b.text) : b.text.trim();
					if (!cleaned) continue;
					const clipped = cleaned.length > budget ? `……（前略）……\n${cleaned.slice(-budget).trimStart()}` : cleaned;
					budget -= clipped.length;
					const speaker = b.role === "user" ? (config.userName || (en ? "Player" : "玩家")) : (card.name || (en ? "Story" : "正文"));
					lines.unshift(`### ${speaker}\n${clipped}`);
				}
				if (lines.length > 0) {
					extraStateParts.push(`${en ? "[Immediately Preceding Beats]" : "【紧邻前文】"}\n${lines.join("\n\n")}`);
				}
			}
			if (isRoleplay && panelIndex?.trim()) {
				extraStateParts.push(`${en ? "[Active Panels]" : "【活跃面板】"}\n${panelIndex.trim()}`);
			}
			if (isRoleplay && directorNote?.trim()) {
				extraStateParts.push(`${en ? "[Director Note]" : "【导演备注】"}\n${directorNote.trim()}`);
			}
			const runtimeInjections = this.#pendingRuntimeInjections;
			this.#pendingRuntimeInjections = [];
			if (isRoleplay && runtimeInjections.length > 0) {
				const rtText = runtimeInjections.map((f) => f.text.trim()).filter(Boolean).join("\n\n");
				if (rtText) extraStateParts.push(`${en ? "[Runtime Script Injection]" : "【脚本运行期注入】"}\n${rtText}`);
			}
			frozenAgentStateBlock = extraStateParts.join("\n\n");

		const { apiKey, headers } = await this.#deps.getAuth(model);
		if (this.#abort?.signal.aborted) {
			if (userText !== null) session.appendMessage({ ...nowMsg(userText), ...(agentTurn ? { details: { liyuanMode: "agent" } } : {}) });
			sm.flush();
			return { aborted: true };
		}
		let final: AssistantMsgLike | null = null;
		let errored: string | undefined;
		let userStopped = false;
		let actorDeliveredProse = "";
		let actorDeliveredFinalMsg: AssistantMsgLike | null = null;
		let actorAbortedPartial = false;
		const readNames = new Set([
			...unifiedStageToolNames(readDeps),
			"world_state_get",
			...(readDeps.updateState ? ["world_state_update"] : []),
			"skill_read",
		]);
		const mcpNames = mcpStageToolNames(this.#deps.mcp);
		const exchanges: ContextMessage[] = [];
		const relayRecoveries: Array<{ ts: number; stage: "main" | "composer"; model: string; detail: string }> = [];
		const recordRelayRecovery = (stage: "main" | "composer", modelTag: string, detail: string) => {
			relayRecoveries.push({ ts: Date.now(), stage, model: modelTag, detail });
			console.warn(`[stage-relay:${stage}] ${modelTag} ${detail}`);
			ev.onActivity?.(detail);
		};
		const requestId = () => ws.userId ??= [...sm.getBranch() as BranchEntryLike[]].reverse().find((e) => e.type === "message" && e.message?.role === "user")?.id;
		const buildExchangesTimelineAndBody = (): { timeline: TurnWorkspace["timeline"]; body: string } => {
			const timeline: TurnWorkspace["timeline"] = [];
			const pushToolActivity = (
				activity: { kind: string; name: string; detail?: string; isError?: boolean; change?: unknown },
				ts?: number,
			) => {
				const prev = timeline[timeline.length - 1];
				if (prev && prev.kind === "tool") {
					prev.activities.push(activity);
					if (ts !== undefined) prev.endedAt = ts;
				} else {
					timeline.push({
						kind: "tool",
						activities: [activity],
						...(ts !== undefined ? { startedAt: ts, endedAt: ts } : {}),
					});
				}
			};
			let prevTimelinePartial = false;
			for (const m of exchanges) {
				const isPartial = Boolean((m.details as { liyuanPartialContinuation?: boolean } | undefined)?.liyuanPartialContinuation);
				const msgTs = typeof m.timestamp === "number" ? m.timestamp : undefined;
				if (m.role === "assistant" && Array.isArray(m.content)) {
					for (const c of m.content) {
						if (c.type === "text" && c.text) {
							const prev = timeline[timeline.length - 1];
							if (prevTimelinePartial && prev?.kind === "text") prev.text += c.text;
							else timeline.push({ kind: "text", text: c.text });
						} else if (c.type === "thinking" && c.thinking) {
							timeline.push({
								kind: "thinking",
								text: c.thinking,
								...(msgTs !== undefined ? { startedAt: msgTs, endedAt: msgTs } : {}),
							});
						} else if (c.type === "toolCall") {
							const name = String(c.name ?? "");
							const change = fileChangeOf(name, c.arguments);
							const detail = toolStartDetail(name, c.arguments);
							pushToolActivity(
								{ kind: "tool_start", name, ...(detail ? { detail } : {}), ...(change ? { change } : {}) },
								msgTs,
							);
						}
					}
					prevTimelinePartial = isPartial;
				} else if (m.role === "toolResult") {
					prevTimelinePartial = false;
					const summaryTxt = summarizeToolResultDetail(contextText(m.content), 240);
					const det = m.details && typeof m.details === "object" ? (m.details as { askChoice?: unknown; planSteps?: unknown }) : undefined;
					pushToolActivity(
						{
							kind: "tool_end",
							name: String(m.toolName ?? ""),
							...(summaryTxt ? { detail: summaryTxt } : {}),
							isError: m.isError === true,
							...(det?.askChoice ? { choice: det.askChoice } : {}),
							...(Array.isArray(det?.planSteps) ? { plan: det.planSteps } : {}),
						},
						msgTs,
					);
				}
			}
			const bodyParts: string[] = [];
			let prevBodyPartial = false;
			for (const m of exchanges) {
				if (m.role === "toolResult") {
					prevBodyPartial = false;
					continue;
				}
				if (m.role !== "assistant") continue;
				const txt = contextText(m.content);
				const isPartial = Boolean((m.details as { liyuanPartialContinuation?: boolean } | undefined)?.liyuanPartialContinuation);
				if (txt) {
					if (prevBodyPartial && bodyParts.length > 0) bodyParts[bodyParts.length - 1] += txt;
					else bodyParts.push(txt);
				}
				prevBodyPartial = isPartial;
			}
			return { timeline, body: bodyParts.filter(Boolean).join("\n\n") };
		};
		const finishAuthoring = (): StageTurnEndInfo => {
			const aborted = this.#abort?.signal.aborted === true || final?.stopReason === "aborted";
			const liyuanMode = "agent" as const;
			const { timeline, body } = buildExchangesTimelineAndBody();
			const entryId = final && (body || timeline.length) ? session.appendMessage({ ...final,
				...(final.stopReason === "error" || (errored && final.stopReason === "length") ? { stopReason: "stop", errorMessage: undefined } : {}),
				content: [{ type: "text", text: body }],
				details: {
					liyuanMode,
					liyuanAuthoringReply: true,
					rpTimeline: timeline,
					...(relayRecoveries.length ? { relayRecoveries } : {}),
				},
			}) : undefined;
			sm.flush();
			if (errored && !aborted) ev.onNotify?.("error", t("本轮失败：{error}", { error: errored }));
			return { mode: liyuanMode, aborted, entryId, ...(errored ? { error: errored } : {}) };
		};

		const finish = async (): Promise<StageTurnEndInfo> => {
			// 本拍的真实 usage 即将成为新的事实：上一拍压缩留下的折算值到此作废
			this.#ctxOverride = null;
			if (agentTurn) {
				const info = finishAuthoring();
				// 1:1 同构：写作模式上下文超限时同样自动压缩主循环工作记忆并提示重试
				if (errored && !info.aborted) {
					const cw = typeof model.contextWindow === "number" ? model.contextWindow : 0;
					if (final && isContextOverflow(final as never, cw > 0 ? cw : undefined)) {
						const dc = await this.#compactDiscussion(model, { apiKey, headers }, sm, ev, { force: true });
						if (dc.kind === "compacted") {
							ev.onNotify?.(
								"warning",
								t("上下文已超限，已自动压缩主循环工作记忆（{turns} 轮 → 摘要 {summaryChars} 字），请重试发送。", {
									turns: dc.turns,
									summaryChars: dc.summary.length,
								}),
							);
							return info;
						}
					}
				}
				// 轮末落检查点（无工作区独立会话无正文与版本仓，跳过；V3 走唯一 WorkspaceRepo 零双写；老布局沿用 StoryHistory）
				const turnId = requestId();
				const message = `${lastUserText.replace(/\s+/g, " ").trim().slice(0, 60)}${info.aborted ? t("（已中止）") : ""}`;
				let checkpoint: ReturnType<StoryHistory["commit"]>;
				if (!standaloneAgentTurn && chatDir) {
					if (isV3WorkspaceDir(chatDir)) {
						try {
							const repoCommit = new WorkspaceRepo(chatDir).commit({
								actor: "agent",
								message: message || t("Agent 修改工作区"),
								...(turnId ? { turnId } : {}),
								sessionId: sm.getSessionId(),
								...(info.aborted ? { aborted: true } : {}),
							});
							if (repoCommit && hasRepoChanges(filterRepoChangeSet(repoCommit.changed, "story"))) {
								checkpoint = repoCommitToStoryCheckpoint(repoCommit);
							} else if (repoCommit) {
								ev.onActivity?.(t("已保存工作区版本快照"));
							}
						} catch (err) {
							ev.onNotify?.("warning", t("工作区快照未落下：{msg}", { msg: err instanceof Error ? err.message : String(err) }));
						}
					} else {
						try { checkpoint = new StoryHistory(chatDir).commit({ author: "agent", message, ...(turnId ? { turnId } : {}), ...(info.aborted ? { aborted: true } : {}) }); }
						catch (err) { ev.onNotify?.("warning", t("稿子检查点未落下：{msg}", { msg: err instanceof Error ? err.message : String(err) })); }
					}
				}
				let addedForPostTurn: Array<{ name: string; text: string }> = [];
				if (checkpoint) {
					const { files: _files, ...lite } = checkpoint;
					sm.appendCustomEntry(STORY_CHECKPOINT_TYPE, lite);
					sm.flush();
					const added = checkpoint.changed.added.map((name) => { try { return { name, text: readFileSync(join(storyDir!, name), "utf8") }; } catch { return { name, text: "" }; } }).filter((f) => f.text.trim());
					addedForPostTurn = added;
					info.checkpoint = { id: checkpoint.id, changed: checkpoint.changed, added };
					ev.onActivity?.(t("已保存检查点：{detail}", { detail: describeChange(checkpoint.changed) }));
				}
				// 双模式共享同一套异步后台尾链：检查点落盘后即刻解锁 UI，后台串行跑场记 → 旁路补卡前端 → 正文前情压缩 → 讨论压缩
				if (!info.aborted) {
					const hasAddedStory = addedForPostTurn.length > 0 && Boolean(storyDir);
					this.#schedulePostTurnTail({
						mode: "agent",
						model,
						auth: { apiKey, headers },
						materials,
						sm,
						ev,
						scribeItems: hasAddedStory
							? addedForPostTurn.map((f) => ({ userText: "", assistantText: f.text }))
							: [],
						frontAddonItems: hasAddedStory
							? addedForPostTurn.map((f) => ({ storyFile: f.name, userText: "", assistantText: f.text }))
							: [],
						runStoryCompact: hasAddedStory,
					});
				}
				return info;
			}
			// 扮演模式收尾：与写作模式共享同一套 exchanges → timeline 提取；
			// 若本拍由纯净子代理 stage_perform 交稿，则将主 Agent 全部执行步骤折进上方折叠区、下方干净展正文；
			// 若未调用 stage_perform（如戏外问答/改设定任务或纯文本直出），直接展示主 Agent 回复。
			const aborted = userStopped || this.#abort?.signal.aborted === true || final?.stopReason === "aborted";
			const { timeline: builtTimeline, body: rawAgentBody } = buildExchangesTimelineAndBody();
			const agentBody = rawAgentBody.trim();

			const composedByActor = Boolean(actorDeliveredProse.trim());
			const explicitOoc =
				isBackstageText(lastUserText) ||
				/^(?:ooc|戏外)\s*[:：]|^(?:\[ooc\]|【ooc】|【戏外】)/i.test(lastUserText.trim());
			const isV3Chat = Boolean(chatDir && isV3WorkspaceDir(chatDir));
			const calledTools: Array<{ name: string; args: Record<string, unknown> }> = [];
			for (const ex of exchanges) {
				if (ex.role !== "assistant" || !Array.isArray(ex.content)) continue;
				for (const part of ex.content) {
					if (part.type === "toolCall" && typeof part.name === "string") {
						const args =
							part.arguments && typeof part.arguments === "object" && !Array.isArray(part.arguments)
								? (part.arguments as Record<string, unknown>)
								: {};
						calledTools.push({ name: part.name, args });
					}
				}
			}
			const attemptedStagePerform = calledTools.some((c) => c.name === STAGE_PERFORM_TOOL_NAME);
			const failedStagePerform = attemptedStagePerform && !composedByActor;
			const ALWAYS_OOC_TOOLS = new Set([
				"project_control",
				"edit",
				"bash",
				"update_plan",
				"json_query",
				"world_state_update",
				"card_create",
				"card_overview",
				"card_check",
				"card_preview",
				"screenshot",
			]);
			const V3_LOOKUP_OOC_TOOLS = new Set(["read", "ls", "find", "grep"]);
			const wroteStagePrepNote = calledTools.some(({ name, args }) => {
				if (name !== "write") return false;
				const p = String(args.path ?? args.file_path ?? "")
					.trim()
					.replace(/\\/g, "/")
					.replace(/^\.?\//, "")
					.toLowerCase();
				if (!p) return false;
				return isV3Chat ? p.startsWith("memory/notes/") || p.startsWith("memory/rp-notes/") : p.startsWith("memory/");
			});
			const usedAgentToolsWithoutPerform =
				!attemptedStagePerform &&
				calledTools.some(({ name, args }) => {
					if (ALWAYS_OOC_TOOLS.has(name) || name.startsWith("mcp__")) return true;
					if (name === "write") {
						const p = String(args.path ?? args.file_path ?? "")
							.trim()
							.replace(/\\/g, "/")
							.replace(/^\.?\//, "")
							.toLowerCase();
						if (!p) return false;
						if (isV3Chat) return !p.startsWith("memory/notes/") && !p.startsWith("memory/rp-notes/");
						return !p.startsWith("memory/");
					}
					// 已落演前心理推演笔记的轮次属于戏内备演轮，不因前置读过档案而误判为戏外 OOC
					if (isV3Chat && !wroteStagePrepNote && V3_LOOKUP_OOC_TOOLS.has(name)) return true;
					return false;
				});
			// 未调 stage_perform 且（用户显式发出 OOC 标记，或主 Agent 实际调用了工程/控制/V3 查档工具完成通用杂活而未开演）时视为戏外协作轮；
			// 若尝试调用 stage_perform 但全部失败（failedStagePerform），主模型输出的错误/道歉同样绝不归档为 story/*.md、不触发场记。
			const isOocTurn = !composedByActor && (explicitOoc || usedAgentToolsWithoutPerform);
			const skipStoryArchive = isOocTurn || failedStagePerform;
			// 若已进入 stage_perform 但在吐出任何正文前即中止，严禁把主循环「幕后备忘」冒充正式回复落树，
			// 否则会污染会话历史并阻断重 roll / swipe 无损回退旧变体与暂隐原章。
			const abortedBeforeActorProse = failedStagePerform && aborted;
			const finalText = composedByActor
				? actorDeliveredProse.trim()
				: abortedBeforeActorProse
					? ""
					: (agentBody || textOfAssistant(final).trim());
			const roleplayTimeline: TurnWorkspace["timeline"] = composedByActor
				? [
						...builtTimeline,
						...(finalText ? [{ kind: "text" as const, text: finalText, draft: true }] : []),
					]
				: isOocTurn
					? builtTimeline
					: builtTimeline.length > 0
						? builtTimeline.map((s) => (s.kind === "text" ? { ...s, draft: true } : s))
						: finalText
							? [{ kind: "text" as const, text: finalText, draft: true }]
							: [];

			let entryId: string | undefined;
			let archivedStoryFile: string | undefined;
			const persistBase: AssistantMsgLike | null =
				final ??
				(aborted && finalText
					? {
							role: "assistant",
							api: (model.api as string | undefined) ?? "openai-completions",
							provider: model.provider ?? "unknown",
							model: model.id,
							content: [],
							stopReason: "aborted",
							timestamp: Date.now(),
						}
					: null);
			if (persistBase && finalText) {
				const keep = (persistBase.content ?? []).filter((c) => c.type === "thinking");
				const prevDetails =
					persistBase.details && typeof persistBase.details === "object" && !Array.isArray(persistBase.details)
						? (persistBase.details as Record<string, unknown>)
						: undefined;
				const noteLines = directorNote?.split("\n").map((s) => s.trim()).filter(Boolean) ?? [];
				let storyFile: string | undefined;
				if (!skipStoryArchive && chatDir && isV3WorkspaceDir(chatDir)) {
					try {
						const allEntries = (sm.getEntries?.() ?? sm.getBranch()) as BranchEntryLike[];
						storyFile = findStoryFileForUserTurn(allEntries, requestId()) ?? nextStoryFileName(storyDirectory(chatDir));
						archivedStoryFile = storyFile;
					} catch {
						storyFile = undefined;
					}
				}
				const details = {
					...prevDetails,
					rpTimeline: roleplayTimeline,
					...(composedByActor ? { liyuanComposedReply: true } : {}),
					...(isOocTurn ? { liyuanOocReply: true } : {}),
					...(storyFile ? { storyFile } : {}),
					...(noteLines.length ? { rpNotes: noteLines } : {}),
					...(relayRecoveries.length ? { relayRecoveries } : {}),
				};
				const normalizeToStop =
					!aborted &&
					(composedByActor ||
						persistBase.stopReason === "error" ||
						(Boolean(errored) && persistBase.stopReason === "length"));
				entryId = session.appendMessage({
					...persistBase,
					...(aborted
						? { stopReason: "aborted", errorMessage: undefined }
						: normalizeToStop
							? { stopReason: "stop", errorMessage: undefined }
							: {}),
					content: [...keep, { type: "text", text: finalText }],
					details,
				});
				sm.flush();
				let archivedStoryBeat = false;
				if (!skipStoryArchive && storyFile && chatDir && isV3WorkspaceDir(chatDir)) {
					try {
						if (fallbackGreetingText) {
							writeStoryGreetingFile(chatDir, fallbackGreetingText);
						}
						pruneOrphanedRoleplayStoryFiles(
							chatDir,
							(sm.getEntries?.() ?? sm.getBranch()) as BranchEntryLike[],
							sm.getBranch() as BranchEntryLike[],
						);
						const clipMsg = lastUserText.replace(/\s+/g, " ").trim().slice(0, 60);
						upsertStoryBeatFile(chatDir, {
							fileName: storyFile,
							userText: lastUserText,
							userName: config.userName,
							aiText: finalText,
							author: "roleplay",
							turnId: requestId(),
							commitMessage: clipMsg ? `${clipMsg}${aborted ? t("（已中止）") : ""}` : `写入 ${storyFile}`,
						});
						archivedStoryBeat = true;
						regenCommittedNewStory = true;
					} catch (err) {
						console.error("[stage] 扮演定稿同步写入 story/*.md 失败", err);
					}
				}
				// 若本轮是重 roll 且未成功产出新正文（报错/中止/空回），须在拍工作区快照前先无损还原暂隐原章与旧笔记，
				// 避免 WorkspaceRepo.commit 把暂隐文件误记为「已删除」写入版本库
				if (!regenCommittedNewStory && regenStashed.length > 0) {
					restoreStashedFiles(regenStashed);
					regenStashed.length = 0;
				}
				// 废除扮演只读限制后，若本轮未通过 upsertStoryBeatFile 记账（如 OOC / 失败回退），再补拍一次工作区快照，避免正常拍次重复扫盘
				if (!archivedStoryBeat && chatDir && isV3WorkspaceDir(chatDir)) {
					try {
						const turnId = requestId();
						const msg = `${lastUserText.replace(/\s+/g, " ").trim().slice(0, 60)}${aborted ? t("（已中止）") : ""}`;
						new WorkspaceRepo(chatDir).commit({
							actor: "roleplay",
							message: msg || t("扮演模式更新工作区"),
							...(turnId ? { turnId } : {}),
							sessionId: sm.getSessionId(),
							...(aborted ? { aborted: true } : {}),
						});
					} catch {
						/* 工作区快照失败不阻断本拍收尾 */
					}
				}
			} else if (chatDir && isV3WorkspaceDir(chatDir)) {
				if (!regenCommittedNewStory && regenStashed.length > 0) {
					restoreStashedFiles(regenStashed);
					regenStashed.length = 0;
				}
				// 重 roll / swipe 再生成无任何正式产出时，宿主将在 onTurnEnd 还原暂隐原章并回退旧叶；
				// 此处跳过兜底快照提交，避免把宿主暂隐中的旧章误记为「已删除」写入版本库。
				const skipBogusRegenDeleteCommit = userText === null && !entryId;
				if (!skipBogusRegenDeleteCommit) {
					try {
						const turnId = requestId();
						const msg = `${lastUserText.replace(/\s+/g, " ").trim().slice(0, 60)}${aborted ? t("（已中止）") : ""}`;
						new WorkspaceRepo(chatDir).commit({
							actor: "roleplay",
							message: msg || t("扮演模式更新工作区"),
							...(turnId ? { turnId } : {}),
							sessionId: sm.getSessionId(),
							...(aborted ? { aborted: true } : {}),
						});
					} catch {
						/* 工作区快照失败不阻断本拍收尾 */
					}
				}
			}

			if (errored && !aborted) {
				const cw = typeof model.contextWindow === "number" ? model.contextWindow : 0;
				if (final && isContextOverflow(final as never, cw > 0 ? cw : undefined)) {
					// 扮演主循环实际跑在 agentHistory 讨论层上，超限时优先压讨论记忆，无讨论可压再兜底压早期剧情
					const dc = await this.#compactDiscussion(model, { apiKey, headers }, sm, ev, { force: true });
					if (dc.kind === "compacted") {
						ev.onNotify?.("warning", t("上下文已超限，已自动压缩主循环工作记忆（{turns} 轮 → 摘要 {summaryChars} 字），请重试发送。", { turns: dc.turns, summaryChars: dc.summary.length }));
						return { aborted: false, error: errored, entryId };
					}
					const c = await this.#compact(model, { apiKey, headers }, 0, MANUAL_MIN_COMPACT_CHARS, undefined, true);
					if (c.kind === "compacted") {
						ev.onNotify?.("warning", t("上下文已超限，已自动压缩早期剧情（{turns} 拍 → 摘要 {summaryChars} 字），请重试发送。", { turns: c.turns, summaryChars: c.summary.length }));
						return { aborted: false, error: errored, entryId };
					}
				}
				ev.onNotify?.("error", t("生成失败：{error}", { error: errored }));
				return { aborted: false, error: errored, entryId };
			}

			if (!errored && !aborted && !finalText) {
				ev.onNotify?.("warning", t("本拍模型未交出任何正文——请重试或更换模型。"));
				return { aborted: false, error: "no-draft" };
			}

			// 双模式共享同一套异步后台尾链：场记记账 → 旁路补卡前端 → 正文前情压缩（若到期）→ 讨论记忆压缩（若到期）
			if (entryId && !aborted && finalText) {
				const cleanForScribe = prepareScribeAssistantText(finalText, materials.promptRules, {
					charName: card.name,
					userName: config.userName,
				});
				this.#schedulePostTurnTail({
					mode: "roleplay",
					model,
					auth: { apiKey, headers },
					materials,
					sm,
					ev,
					scribeItems: !skipStoryArchive
						? [{ userText: lastUserText, assistantText: cleanForScribe, state }]
						: [],
					frontAddonItems: !skipStoryArchive
						? [
								{
									entryId,
									...(archivedStoryFile ? { storyFile: archivedStoryFile } : {}),
									userText: lastUserText,
									assistantText: finalText,
								},
							]
						: [],
					runStoryCompact: !skipStoryArchive,
				});
			}
			return { aborted, entryId };
		};

		// 统一沙箱（废除扮演只读限制）：扮演与写作共享同一套工作区读写与越界询问边界
		const turnSandboxScope = sandboxScope(
			cwd,
			config,
			chatDir ?? undefined,
			standaloneAgentTurn ? { standalone: true } : undefined,
		);
		const sandboxGate = createSandboxGate({
			cwd,
			config,
			chatDir: chatDir ?? undefined,
			standalone: standaloneAgentTurn,
			sessionGrants: () => sandboxGrantsFromBranch(sm.getBranch() as BranchEntryLike[]),
			rememberSession: (grant) => { sm.appendCustomEntry(SANDBOX_GRANT_TYPE, grant); sm.flush(); },
			ask: this.#deps.askUser
				? async (question, options) => {
						const raw = await this.#deps.askUser!(question, options, this.#abort?.signal);
						const resolved = normalizeAskReply(raw, getUiLocale() === "en");
						return resolved?.value;
					}
				: undefined,
			onStop: () => { userStopped = true; this.#abort?.abort("sandbox:user-stop"); },
		});

		// ---------------- 统一梨园会话循环内核（agent 与 roleplay 共用 src/kernel/loop.ts） ----------------
		if (userText !== null) {
			const uid = session.appendMessage({
				...nowMsg(userText),
				...(agentTurn ? { details: { liyuanMode: "agent" } } : {}),
			});
			sm.flush();
			ws.userId = uid;
		}

		const sessionAny = session as unknown as {
			_baseSystemPrompt?: string;
			systemPrompt?: string;
			resourceLoader?: { getSystemPrompt?: () => string | undefined };
			settingsManager?: { getRetrySettings?: () => { enabled?: boolean; maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number } };
			agent?: {
				streamFunction?: StageStreamFn;
				state?: { tools?: RuntimeToolLike[] };
			};
		};

		const resolveBaseSystemSkeleton = (): string => {
			const custom = sessionAny.resourceLoader?.getSystemPrompt?.();
			if (typeof custom === "string" && custom.trim()) {
				if (isShippedSlotDefault("SYSTEM.md", custom)) {
					const target = shippedSlotPrompt("SYSTEM.md", getUiLocale()).trim();
					if (target) return target;
				}
				return custom.trim();
			}
			const targetSkeleton = shippedSlotPrompt("SYSTEM.md", getUiLocale()).trim();
			const fromDisk = readLocalizedGlobalSlot(systemPromptPath(), "SYSTEM.md", {
		fallbackToShipped: true,
		fallbackOnEmpty: true,
	}).trim();
			if (fromDisk) return fromDisk;
			const baseFromSession = (sessionAny._baseSystemPrompt ?? sessionAny.systemPrompt ?? "").trim();
			if (baseFromSession) {
				if (targetSkeleton && isShippedSlotDefault("SYSTEM.md", baseFromSession)) return targetSkeleton;
				return baseFromSession;
			}
			return targetSkeleton;
		};

		const defaultNativeDir = standaloneAgentTurn
			? globalWorkspaceDir(cwd)
			: (chatDir ?? resolveCardSpace(cwd, config.card)?.dir);

		const cacheKey = `${sm.getSessionId()}:${mode}`;
		let readCache = this.#readCache.get(cacheKey);
		if (!readCache) {
			readCache = new ReadFingerprintCache(2);
			this.#readCache.set(cacheKey, readCache);
		}
		readCache.beginTurn();

		const appendTurnAborted = (rec: { requestId: string; executedTools: string[]; hadPartialText: boolean; timestamp: number }) => {
			sm.appendCustomEntry(KERNEL_TURN_ABORTED_TYPE, rec);
			sm.flush();
		};
		const prevAborted = hasPrevTurnAborted(sm.getBranch() as BranchEntryLike[], ws.userId);
		const thinkingLevel = this.#deps.getThinking?.() ?? "off";
		const rawStreamFn = sessionAny.agent?.streamFunction ?? this.#deps.sideStreamFn;

		const summarizeLiveToolResult = (res: unknown): string => summarizeToolResultDetail(res, 220);

		const formatRetryDetail = (attempt: number, maxAttempts: number, errMsg: string): string => {
			const rawReason = typeof errMsg === "string" ? errMsg.replace(/\s+/g, " ").trim() : "";
			const briefReason = rawReason.length > 140 ? `${rawReason.slice(0, 140)}…` : rawReason;
			return briefReason
				? t("模型请求失败（{reason}），自动重试 {attempt}/{max}…", { reason: briefReason, attempt, max: maxAttempts })
				: t("模型请求失败，自动重试 {attempt}/{max}…", { attempt, max: maxAttempts });
		};

		const baseSysRaw = resolveBaseSystemSkeleton();
		const baseSys = renderForModel(baseSysRaw).trim();
		const customGlobalRules = readCustomGlobalRulesForMode(agentTurn ? "agent" : "roleplay", baseSysRaw);
		const writerRules = readWriterRulesForMode(agentTurn ? "agent" : "roleplay");
		const turnShieldSeed = (Math.floor(Math.random() * 0x7fffffff) + 1) >>> 0;

		// ---------------- 单一统一 Agent 主循环（写作与扮演 100% 共享同一套内核、沙箱、记忆与工具） ----------------
		const piNativeNames = nativeNames.filter((n) => PI_NATIVE_TOOL_NAMES.has(n));
		if (piNativeNames.length > 0) session.setActiveToolsByName(piNativeNames);
		const liveNativeTools = piNativeNames.length > 0 ? (sessionAny.agent?.state?.tools ?? []) : [];
		const nativeToolNameSet = new Set(nativeNames);

		const kernelTools: KernelToolDef[] = buildNativeCodingKernelTools({
			cwd,
			defaultDir: defaultNativeDir ?? undefined,
			allowedNames: nativeNames,
			sessionTools: liveNativeTools,
		});
		const seenToolNames = new Set(kernelTools.map((t) => t.name));

		for (const ct of unifiedTools) {
			if (seenToolNames.has(ct.name)) continue;
			seenToolNames.add(ct.name);
			if (ct.name === CARRIER_TOOL_NAME) {
				kernelTools.push(createCarrierKernelTool());
				continue;
			}
			if (ct.name === STORY_COMPOSE_TOOL_NAME && storyDir) {
				const activeStoryDir = storyDir;
				const activeWorkspaceDir = defaultNativeDir ?? chatDir ?? cwd;
				kernelTools.push({
					name: ct.name,
					description: ct.description,
					parameters: ct.parameters,
					access: "write",
					execute: async (_id, input, signal): Promise<KernelToolResult> => {
						let writerModel = model;
						let writerAuth: { apiKey?: string; headers?: Record<string, string | null> } = { apiKey, headers };
						let writerThinking = thinkingLevel;
						let writerLabel: string | undefined;
						const customWriter = this.#deps.getWriterEntry?.();
						if (customWriter) {
							try {
								writerAuth = await this.#deps.getAuth(customWriter.model);
								writerModel = customWriter.model;
								writerThinking = customWriter.thinking ?? "off";
								writerLabel = customWriter.label ?? customWriter.model.id;
							} catch (err) {
								console.error(
									`[stage-writer] 执笔模型 ${customWriter.model.provider}/${customWriter.model.id} 鉴权失败，回落跟随主模型：${err instanceof Error ? err.message : String(err)}`,
								);
							}
						}
						const res = await runChapterWriter({
							input,
							storyDir: activeStoryDir,
							workspaceDir: activeWorkspaceDir,
							model: writerModel,
							...(writerLabel ? { writerLabel } : {}),
							auth: writerAuth,
							thinkingLevel: writerThinking,
							rawStreamFn,
							relayPolicy: config.relayPolicy,
							turnShieldSeed,
							...(effectiveSamplers ? { samplers: effectiveSamplers } : {}),
							card,
							constantLore: sharedConstantLore,
							userRules,
							...(customGlobalRules ? { customGlobalRules } : {}),
							...(writerRules ? { writerRules } : {}),
							macro: { charName: card.name, userName: effectiveMacroUserName },
							...(config.userPersona?.trim() ? { userPersona: config.userPersona } : {}),
							...(materials.explicitPersona ? { explicitPersona: materials.explicitPersona } : {}),
							state,
							rosterIndex: agentRosterIndex,
							summary,
							branch: sm.getBranch() as BranchEntryLike[],
							lastUserText,
							getSkill: readDeps.getSkill ? (name, file) => readDeps.getSkill?.(name, file) : undefined,
							onActivity: (detail) => ev.onActivity?.(detail),
							onRecoveryActivity: (detail) =>
								recordRelayRecovery("composer", `${writerModel.provider ? `${writerModel.provider}/` : ""}${writerModel.id}`, detail),
							signal,
						});
						return {
							content: [{ type: "text", text: res.text }],
							...(res.isError ? { isError: true } : {}),
							...(res.writtenPath ? { details: { path: res.writtenPath, chars: res.chars, bytes: res.bytes } } : {}),
						};
					},
				});
				continue;
			}
			if (ct.name === STAGE_PERFORM_TOOL_NAME && isRoleplay) {
				const activeWorkspaceDir = defaultNativeDir ?? materials.workspaceDir ?? chatDir ?? cwd;
				kernelTools.push({
					name: ct.name,
					description: ct.description,
					parameters: ct.parameters,
					access: "write",
					execute: async (_id, input, signal): Promise<KernelToolResult> => {
						// 保留主循环步骤一/二/三的幕后备忘（非 draft 轨），由 stage_perform 正式正文以 draft=true 启动正文轨并在前端自动收拢幕后筹备区
						let firstActorTextChunk = true;
						let actorModel = model;
						let actorAuth: { apiKey?: string; headers?: Record<string, string | null> } = { apiKey, headers };
						let actorThinking = thinkingLevel;
						let actorLabel: string | undefined;
						const customActor = this.#deps.getActorEntry?.();
						if (customActor) {
							try {
								actorAuth = await this.#deps.getAuth(customActor.model);
								actorModel = customActor.model;
								actorThinking = customActor.thinking ?? "off";
								actorLabel = customActor.label ?? customActor.model.id;
							} catch (err) {
								console.error(
									`[stage-actor] 演员模型 ${customActor.model.provider}/${customActor.model.id} 鉴权失败，回落跟随主模型：${err instanceof Error ? err.message : String(err)}`,
								);
							}
						}
						const res = await runStagePerform({
							input,
							workspaceDir: activeWorkspaceDir,
							model: actorModel,
							...(actorLabel ? { actorLabel } : {}),
							auth: actorAuth,
							thinkingLevel: actorThinking,
							rawStreamFn,
							relayPolicy: config.relayPolicy,
							turnShieldSeed,
							...(effectiveSamplers ? { samplers: effectiveSamplers } : {}),
							card,
							constantLore: sharedConstantLore,
							userRules,
							...(customGlobalRules ? { customGlobalRules } : {}),
							...(writerRules ? { writerRules } : {}),
							macro: { charName: card.name, userName: effectiveMacroUserName },
							userPersona: config.userPersona,
							state,
							panelIndex,
							rosterIndex: agentRosterIndex,
							summary,
							...(directorNote?.trim() ? { directorNote } : {}),
							lastUserText,
							prevBeats: rpPrevBeats,
							branch: sm.getBranch() as BranchEntryLike[],
							...(regenExcludeAbs.size > 0 ? { excludeAbsFiles: regenExcludeAbs } : {}),
							getSkill: readDeps.getSkill ? (name, file) => readDeps.getSkill?.(name, file) : undefined,
							onTextDelta: (delta) => {
								const reset = firstActorTextChunk;
								firstActorTextChunk = false;
								recordSegment(ws, { kind: "text", text: delta, draft: true, ...(reset ? { reset: true } : {}) });
								ev.onDelta?.("text", delta, true, reset);
							},
							onThinkingDelta: (delta) => {
								recordSegment(ws, { kind: "thinking", text: delta });
								ev.onDelta?.("thinking", delta);
							},
							onStreamReset: () => {
								firstActorTextChunk = true;
								clearDraftSegments(ws);
								ev.onDraftResync?.([]);
							},
							onActivity: (detail) => ev.onActivity?.(detail),
							onRecoveryActivity: (detail) =>
								recordRelayRecovery("composer", `${actorModel.provider ? `${actorModel.provider}/` : ""}${actorModel.id}`, detail),
							signal,
						});
						if (res.aborted) {
							userStopped = true;
							actorAbortedPartial = true;
							if (res.prose?.trim()) actorDeliveredProse = res.prose.trim();
							actorDeliveredFinalMsg = res.finalMessage ?? null;
							return {
								content: [{ type: "text", text: res.text }],
								isError: true,
								concludesTurn: true,
								...(res.abortReason ? { details: { abortReason: res.abortReason } } : {}),
							};
						}
						if (res.isError || !res.prose?.trim()) {
							return {
								content: [{ type: "text", text: res.text }],
								isError: true,
							};
						}
						actorDeliveredProse = res.prose.trim();
						actorDeliveredFinalMsg = res.finalMessage ?? null;
						return {
							content: [{ type: "text", text: res.text }],
							concludesTurn: true,
						};
					},
				});
				continue;
			}
			const access = ct.name === "ask" ? "interactive" : ct.mode === "read" ? "read" : "write";
			kernelTools.push({
				name: ct.name,
				description: ct.description,
				parameters: ct.parameters,
				access,
				execute: async (id, input, signal): Promise<KernelToolResult> => {
					const res = await this.#executeCollaboratorTool(
						{
							language: config.language,
							readDeps,
							readNames,
							mcpNames,
							cardDeps,
							allowScreenshot: !standaloneAgentTurn && Boolean(this.#deps.screenshot),
							modeLabel: mode,
							source: "stage",
							onActivity: (d) => ev.onActivity?.(d),
							onAskStop: () => { userStopped = true; this.#abort?.abort("ask:user-stop"); },
						},
						ct.name,
						id,
						input,
						signal,
					);
					return {
						content: normalizeKernelContent(res.content),
						...(res.details !== undefined ? { details: res.details } : {}),
						...(res.isError ? { isError: true } : {}),
						...(res.terminate ? { concludesTurn: true } : {}),
					};
				},
			});
		}

		const extraFragments: PromptFragment[] = this.#deps.getPromptFragments
			? await this.#deps.getPromptFragments({
					materials,
					state,
					lastUserText,
					history,
				})
			: [];
		const sysFragTexts = extraFragments
			.filter((f) => f.placement === "system" && f.text.trim())
			.map((f) => f.text.trim());
		const depthFrags = extraFragments
			.filter((f) => f.placement === "depth" && f.text.trim())
			.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
		const afterFrags = extraFragments
			.filter((f) => f.placement === "after" && f.role !== "assistant" && f.text.trim())
			.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
		const fullAgentSystemPrompt = [...sysFragTexts, baseSys, agentPrompt].filter(Boolean).join("\n\n");
		const sandboxAndGatePlugin = createSandboxAndGatePlugin({
			nativeToolNames: nativeToolNameSet,
			defaultNativeDir: defaultNativeDir ?? undefined,
			sandboxScope: turnSandboxScope,
			sandboxGate,
		});

		// 主循环稳健采样统一：有工作区的写作与扮演主循环均不吃创作预设激进采样，各自模式预设采样仅留给动笔那一跳（story_compose / stage_perform）独享；
		// 无工作区独立会话无 story_compose 出口，沿用全局默认写作预设采样。
		const relay = createKernelRelayTransport({
			rawStreamFn,
			model,
			policy: config.relayPolicy,
			isAgentTurn: true,
			turnShieldSeed,
			...(standaloneAgentTurn && effectiveSamplers ? { samplers: effectiveSamplers } : {}),
			currentTurnUserText: lastUserText,
			onRecoveryActivity: (detail) =>
				recordRelayRecovery("main", `${model.provider ? `${model.provider}/` : ""}${model.id}`, detail),
		});

		const turnIdVal = requestId() ?? sm.getSessionId();
		const delayGuardEnabled = isRoleplay ? config.rpDelayGuard !== false : config.novelDelayGuard !== false;
		const delayGuardPlugins =
			!standaloneAgentTurn && storyDir && defaultNativeDir && delayGuardEnabled
				? [
						createNovelDelayGuardPlugin({
							mode: isRoleplay ? "roleplay" : "writing",
							storyDir,
							memoryDir: join(defaultNativeDir, "memory"),
							defaultDir: defaultNativeDir,
							guardSkillNames,
							preloadedSkills: extractActiveLoadedSkillsFromBranch(
								sm.getBranch() as BranchEntryLike[],
								{ toolDescPackActive: config.relayPolicy?.contextPackMode === "tool-desc" },
							),
							userText: lastUserText,
						}),
					]
				: [];

		try {
			const kernelOutcome = await runLiyuanKernelTurn({
				turnId: turnIdVal,
				userText: lastUserText,
				systemPrompt: fullAgentSystemPrompt,
				model,
				auth: { apiKey, headers },
				thinkingLevel,
				streamFn: relay.streamFn,
				tools: kernelTools,
				plugins: [
					sandboxAndGatePlugin,
					...delayGuardPlugins,
					createRepeatGuardPlugin({
						readCache,
						getResourceStamp: createWorkspaceResourceStamp({
							cwd,
							defaultDir: defaultNativeDir ?? undefined,
							workspaceDir: materials.workspaceDir,
							extraStamp: (call) => {
								if (call.name === "skill_read") return `turn:${turnIdVal}`;
								if (call.name === "world_state_get") return `state:${sm.getLeafId() ?? ""}`;
								return undefined;
							},
						}),
					}),
					createAbortRecoveryPlugin({ appendTurnAborted }),
					createReadBudgetPlugin({ maxConsecutiveReadSteps: 10 }),
				],
				prevTurnAborted: prevAborted,
				limits: resolveKernelRetryLimits(sessionAny.settingsManager, { maxTotalSteps: 50 }),
				deriveHistory: () => {
					const h = agentHistory(sm.getBranch() as BranchEntryLike[], { excludeLegacyAuthoring: isRoleplay });
					prependToLastUser(h, frozenAgentStateBlock);
					if (depthFrags.length > 0) {
						for (const frag of depthFrags) {
							const d = Math.max(0, Math.trunc(frag.depth ?? 0));
							let insertAt = Math.max(0, h.length - d);
							// 不插断 assistant(toolCall) → toolResult 配对链，防止上游协议报 400
							while (insertAt > 0 && h[insertAt]?.role === "toolResult") {
								insertAt -= 1;
							}
							h.splice(insertAt, 0, {
								role: frag.role === "assistant" ? "assistant" : "user",
								content: [{ type: "text", text: frag.text.trim() }],
								timestamp: 0,
							});
						}
					}
					if (afterFrags.length > 0) {
						const tailExtra = afterFrags.map((f) => f.text.trim()).join("\n\n");
						for (let i = h.length - 1; i >= 0; i--) {
							if (h[i]!.role !== "user") continue;
							const cur = contextText(h[i]!.content);
							h[i] = { ...h[i]!, content: [{ type: "text", text: cur ? `${cur}\n\n${tailExtra}` : tailExtra }] };
							break;
						}
					}
					return h;
				},
				appendProcess: (msg) => {
					const uid = requestId();
					if (uid) {
						sm.appendCustomEntry(CONVERSATION_PROCESS_TYPE, { requestId: uid, mode, message: msg });
						sm.flush();
					}
				},
				appendAttempt: (rec) => {
					sm.appendCustomEntry(KERNEL_ATTEMPT_TYPE, rec);
					sm.flush();
				},
				appendTurnAborted,
				onProviderHeaders: relay.onProviderHeaders,
				onProviderPayload: relay.onProviderPayload,
				events: {
					onDelta: (kind, delta) => {
						recordSegment(ws, { kind: kind === "thinking" ? "thinking" : "text", text: delta });
						ev.onDelta?.(kind, delta);
					},
					onToolStreamProgress: (name, chars) => {
						ev.onActivity?.(formatToolStreamProgressDetail(name, chars));
					},
					onToolStart: (name, args) => {
						const detail = formatToolStartDetail(name, args);
						const change = fileChangeOf(name, args);
						recordSegment(ws, {
							kind: "tool",
							activity: { kind: "tool_start", name, detail, ...(change ? { change } : {}) },
						});
						ev.onToolStart?.(name, args);
					},
					onToolEnd: (name, res, isErr) => {
						const det =
							res && typeof res === "object"
								? (res as { details?: { askChoice?: unknown; planSteps?: unknown } }).details
								: undefined;
						const askChoice = det?.askChoice ?? undefined;
						const planSteps = Array.isArray(det?.planSteps) ? det.planSteps : undefined;
						recordSegment(ws, {
							kind: "tool",
							activity: {
								kind: "tool_end",
								name,
								detail: summarizeLiveToolResult(res),
								...(isErr ? { isError: true } : {}),
								...(askChoice ? { choice: askChoice } : {}),
								...(planSteps ? { plan: planSteps } : {}),
							},
						});
						ev.onToolEnd?.(name, res, isErr);
					},
					onRetryStart: (attempt, maxAttempts, delayMs, errMsg) => {
						recordSegment(ws, { kind: "tool", activity: { kind: "note", name: "retry", detail: formatRetryDetail(attempt, maxAttempts, errMsg) } });
						ev.onRetryStart?.(attempt, maxAttempts, delayMs, errMsg);
					},
					onActivity: (detail) => {
						recordSegment(ws, { kind: "tool", activity: { kind: "note", name: "stage", detail } });
						ev.onActivity?.(detail);
					},
				},
				signal: this.#abort!.signal,
			});

			final = actorDeliveredFinalMsg ?? kernelOutcome.finalMessage;
			errored = actorAbortedPartial ? undefined : kernelOutcome.error;
			exchanges.push(...kernelOutcome.exchanges);
			if (kernelOutcome.reason.kind === "aborted" || actorAbortedPartial) userStopped = true;
			return await finish();
		} finally {
			if (agentTurn) await this.#deps.afterAuthoringTurn?.();
		}
		} finally {
			if (!regenCommittedNewStory && regenStashed.length > 0) {
				restoreStashedFiles(regenStashed);
			}
		}
	}

	/**
	 * 压缩后的上下文占用（真实单位）。undefined = 无覆盖，宿主沿用 pi 的实测值。
	 * 只在「压缩刚发生、下一拍真实 usage 还没落地」这个窗口里有值——那正是用户看指示器的时刻。
	 */
	contextUsage(): { tokens: number; contextWindow: number; percent: number } | undefined {
		const o = this.#ctxOverride;
		if (!o) return undefined;
		if (this.#deps.getSession().sessionManager.getSessionId() !== o.sessionId) return undefined;
		const win = typeof this.#deps.getModel()?.contextWindow === "number" ? (this.#deps.getModel()!.contextWindow as number) : 0;
		if (!(win > 0)) return undefined;
		return { tokens: o.tokens, contextWindow: win, percent: (o.tokens / win) * 100 };
	}

	/**
	 * 手动压缩（/compact）：不等周期，立刻压。
	 * **agent 子项目压讨论层**——上下文就是讨论（工具调用与回执都在里面），正文只是文件、
	 * 本就不在上下文里（「压缩上下文」压文件等于什么都没压，2026-10-16 用户实测报）；
	 * 正文侧的【前情提要】由检查点自动刷新，不走这个按钮。扮演/工作模式照旧压拍（rp-summary）。
	 * 流式中拒绝——压缩要改上下文，不能与正在装配的一拍打架。
	 */
	async compactNow(target: "auto" | "story" | "discussion" = "auto"): Promise<CompactOutcome> {
		if (this.#busy) return { kind: "skipped", reason: "busy" };
		this.#busy = true;
		try {
			await this.waitForScribe();
			const model = this.#deps.getModel();
			if (!model) return { kind: "failed", error: "尚未配置剧情模型" };
			const { apiKey, headers } = await this.#deps.getAuth(model);
			const sm = this.#deps.getSession().sessionManager;
			const isAgent = chatModeOfSessionDir(sm.getSessionDir?.()) === "agent";
			if (target === "discussion" || (target === "auto" && isAgent)) {
				return await this.#compactDiscussion(model, { apiKey, headers }, sm, this.#deps.events ?? {}, { force: true });
			}
			return await this.#compact(model, { apiKey, headers }, 1, MANUAL_MIN_COMPACT_CHARS, undefined, false, undefined, sm, sm.getSessionId(), false);
		} catch (err) {
			return { kind: "failed", error: err instanceof Error ? err.message : String(err) };
		} finally {
			this.#busy = false;
		}
	}

	/**
	 * 手动补跑一次场记记账（/scribe 与状态栏「刷新状态」按钮共用）。
	 * 扮演模式取分支最近一拍正文，agent 模式取最近修改的一章正文；复用 #scribe（同叶守卫、同旁路模型与 maxTokens）。
	 */
	async rescribeNow(): Promise<ScribeRunOutcome> {
		if (this.#busy) return { kind: "skipped", reason: "busy" };
		this.#busy = true;
		try {
			await this.waitForScribe();
			const model = this.#deps.getModel();
			if (!model) return { kind: "failed", error: "尚未配置剧情模型" };
			const { apiKey, headers } = await this.#deps.getAuth(model);
			const sm = this.#deps.getSession().sessionManager;
			if (isGlobalSessionDir(sm.getSessionDir?.())) {
				return { kind: "skipped", reason: "standalone" };
			}
			const ev = this.#deps.events ?? {};
			const materials = loadStageMaterials(this.#deps.cwd);
			const branch = sm.getBranch() as BranchEntryLike[];
			const chatDir = chatDirOfSessionDir(sm.getSessionDir?.());
			const state = resolveEffectiveWorldState(chatDir, branch, this.#deps.getStateFile?.(sm.getSessionId()));
			const isAgent = Boolean(chatDir && chatModeOfSessionDir(sm.getSessionDir?.()) === "agent");
			const isV3Ws = Boolean(chatDir && isV3WorkspaceDir(chatDir));
			let userText = "";
			let assistantText = "";
			if ((isAgent || isV3Ws) && chatDir && listStoryFiles(storyDirectory(chatDir)).length > 0) {
				const files = listStoryFiles(storyDirectory(chatDir));
				const latest = files[files.length - 1];
				if (latest) {
					try {
						const rawStory = readFileSync(join(storyDirectory(chatDir), latest.name), "utf8").trim();
						if (isAgent) {
							assistantText = rawStory;
						} else {
							const parsed = parseBeatMarkdown(rawStory);
							userText = parsed.userText ?? "";
							assistantText = prepareScribeAssistantText(parsed.body, materials.promptRules, {
								charName: materials.card.name,
								userName: materials.config.userName,
							});
						}
					} catch {
						assistantText = "";
					}
				}
			} else {
				const { history } = rebuildHistory(branch, materials.promptRules, {
					charName: materials.card.name,
					userName: materials.config.userName,
				});
				for (let i = history.length - 1; i >= 0; i--) {
					if (history[i]!.role === "assistant" && history[i]!.text.trim()) {
						assistantText = prepareScribeAssistantText(history[i]!.text, materials.promptRules, {
							charName: materials.card.name,
							userName: materials.config.userName,
						});
						for (let j = i - 1; j >= 0; j--) {
							if (history[j]!.role === "user") {
								userText = history[j]!.text;
								break;
							}
						}
						break;
					}
				}
			}
			if (!assistantText.trim()) return { kind: "skipped", reason: "no-text" };
			return await this.#scribe({
				model,
				auth: { apiKey, headers },
				materials,
				sm,
				ev,
				state,
				userText,
				assistantText,
			});
		} catch (err) {
			return { kind: "failed", error: err instanceof Error ? err.message : String(err) };
		} finally {
			this.#busy = false;
		}
	}

	/**
	 * 场记记账（封笔后的旁路，扮演与 agent 共用）。触发是结构信号——扮演＝本拍有正文，agent＝写入了一章；
	 * 场记读「已写出的正文＋当前账本」出 patch，判断在模型、落账由 harness 死板执行（叶守卫在 runScribeTurn 内）。
	 */
	async #scribe(o: {
		model: StageModelLike; auth: { apiKey?: string; headers?: Record<string, string | null> }; materials: StageMaterials;
		sm: StageSessionManager; ev: StageEvents; state: WorldState; userText: string; assistantText: string;
		panelData?: Record<string, Record<string, unknown>>;
		signal?: AbortSignal;
	}): Promise<ScribeRunOutcome> {
		const { model, auth, materials, sm, ev, state } = o;
		const expectedSm = sm;
		const expectedSessionId = sm.getSessionId();
		const leafBefore = sm.getLeafId();
		const stillOnTargetLeaf = (): boolean => {
			if (o.signal?.aborted) return false;
			const curSm = this.#deps.getSession?.()?.sessionManager;
			if (curSm !== expectedSm) return false;
			if (expectedSm.getSessionId() !== expectedSessionId) return false;
			return expectedSm.getLeafId() === leafBefore;
		};
		if (!stillOnTargetLeaf()) return { kind: "stale" };

		// MVU 卡：开演前若树还没建（首拍/老会话），从卡与全部挂载世界书的初值声明懒建——世界书 [initvar] 优先，
		// 没有就退到卡自带脚本里 Zod schema 的 prefault（见 seedMvuIfNeeded）。规则喂给场记当参考。
		const scribeBook = materials.allLoreEntries ?? materials.card.book;
		const seededState = seedMvuIfNeeded(
			state,
			scribeBook,
			materials.config.userName,
			materials.card.name,
			materials.cardAuthorScripts,
		) as WorldState;
		const mvuRules = seededState.mvu ? findMvuRules(scribeBook) : undefined;
		/**
		 * 本拍新声明的面板数据并进账本，赶在场记之前——这样场记这一拍就能看见新面板的树、
		 * 顺手把它推到本拍剧情的状态。**已有的树不覆盖**：agent 重写外观时可能连 data 一起再给
		 * 一遍（那是它写模板时的初值），拿它盖掉推进过的值就等于每次重画都把面板打回开局。
		 */
		const panelSource = o.panelData ?? {};
		const declared = Object.entries(panelSource);
		const scribeState = declared.length
			? {
					...seededState,
					panelData: declared.reduce(
						(acc, [name, tree]) => (acc[name] ? acc : { ...acc, [name]: tree }),
						{ ...(seededState.panelData ?? {}) } as Record<string, Record<string, unknown>>,
					),
				}
			: seededState;
		let leafCheckCount = 0;
		const scribeChatDir = chatDirOfSessionDir(expectedSm.getSessionDir?.());
		const isV3Scribe = Boolean(scribeChatDir && isV3WorkspaceDir(scribeChatDir));
		const isAgentScribe = chatModeOfSessionDir(expectedSm.getSessionDir?.()) === "agent";
		const r = await runScribeTurn(
			{
				// 不传硬编码上限，优先遵循连接配置中模型条目的 maxTokens（未配则回落 8192），避免思考模型或长账本被 2048 截断
				sideText: (sp, ut) => this.#sideText(model, sp, ut, auth, undefined, "scribe", "off", o.signal),
				appendStateEntry: (s) => {
					if (isV3Scribe && scribeChatDir) {
						writeWorkspaceState(scribeChatDir, s);
						// 扮演轨道仍落 rp-state 作为分支回退锚点；写作轨道不再向私有讨论树写冗余 rp-state
						if (!isAgentScribe) expectedSm.appendCustomEntry(STATE_ENTRY_TYPE, s);
						return;
					}
					expectedSm.appendCustomEntry(STATE_ENTRY_TYPE, s);
				},
				// 首次读取返回 leafBefore；调用完 sideText 后复核三重守卫（sm/sessionId/leafId/abort），任一失配返回哨兵判 stale
				getLeafId: () => {
					leafCheckCount += 1;
					if (leafCheckCount === 1) return leafBefore;
					return stillOnTargetLeaf() ? expectedSm.getLeafId() : "__STALE_SESSION__";
				},
				stateFile: isV3Scribe ? undefined : this.#deps.getStateFile?.(expectedSessionId),
				onActivity: (d) => ev.onActivity?.(d),
			},
			{
				state: scribeState,
				userText: o.userText,
				assistantText: o.assistantText,
				charName: materials.card.name,
				userName: materials.config.userName,
				mvuRules,
			},
		);
		if (o.signal?.aborted) {
			return { kind: "stale" };
		}
		if (r.kind === "failed") {
			console.error(`[stage-scribe] 记账跳过：${r.error}`);
			ev.onActivity?.(t("记账跳过：{error}", { error: r.error.length > 120 ? `${r.error.slice(0, 120)}…` : r.error }));
		}
		/**
		 * 场记这拍没落账（无变化/解析失败），且仍在原分支原叶上时，把新声明的面板初始数据补落一笔；
		 * 若期间已切换分支/会话或被取消（r.kind === "stale" 或 !stillOnTargetLeaf()），绝不污染新分支。
		 */
		if (declared.length && r.kind !== "applied" && r.kind !== "stale" && stillOnTargetLeaf()) {
			try {
				if (isV3Scribe && scribeChatDir) {
					writeWorkspaceState(scribeChatDir, scribeState);
					if (!isAgentScribe) expectedSm.appendCustomEntry(STATE_ENTRY_TYPE, scribeState);
				} else {
					expectedSm.appendCustomEntry(STATE_ENTRY_TYPE, scribeState);
					const f = this.#deps.getStateFile?.(expectedSessionId);
					if (f) saveState(f, scribeState);
				}
			} catch {
				// 补写失败只是这拍面板没值，不影响正文
			}
		}
		if (this.#deps.getSession?.()?.sessionManager === expectedSm && expectedSm.getSessionId() === expectedSessionId) {
			expectedSm.flush();
		}
		return r;
	}

	/**
	 * 双模式统一的异步后台尾链调度：回合结束即刻解锁前端，随后在后台串行执行
	 * 场记记账（按新增章或本拍正文）→ 正文前情压缩 → 讨论层压缩；
	 * 独立 AbortController + 三重会话守卫防竞态，下一轮开跑或切会话/回退前由 waitForScribe/cancelScribe 收口。
	 */
	#schedulePostTurnTail(o: {
		mode: "agent" | "roleplay";
		model: StageModelLike;
		auth: { apiKey?: string; headers?: Record<string, string | null> };
		materials: StageMaterials;
		sm: StageSessionManager;
		ev: StageEvents;
		scribeItems: ReadonlyArray<{ userText: string; assistantText: string; state?: WorldState }>;
		frontAddonItems?: ReadonlyArray<{ entryId?: string; storyFile?: string; userText: string; assistantText: string }>;
		runStoryCompact: boolean;
	}): void {
		const { mode, model, auth, materials, sm: expectedSm, ev, scribeItems, frontAddonItems = [], runStoryCompact } = o;
		const expectedSessionId = expectedSm.getSessionId();
		const scribeAbort = new AbortController();
		const isSameSession = (): boolean =>
			!scribeAbort.signal.aborted &&
			this.#deps.getSession?.()?.sessionManager === expectedSm &&
			expectedSm.getSessionId() === expectedSessionId;

		const job: { promise: Promise<void>; abort: AbortController; sessionId: string } = {
			abort: scribeAbort,
			sessionId: expectedSessionId,
			promise: Promise.resolve(),
		};
		let resolveReady!: () => void;
		const ready = new Promise<void>((r) => {
			resolveReady = r;
		});
		const chatDir = chatDirOfSessionDir(expectedSm.getSessionDir?.());

		job.promise = (async () => {
			await ready;
			try {
				if (!isSameSession()) return;
				for (const item of scribeItems) {
					if (!isSameSession()) return;
					const itemState =
						item.state ??
						resolveEffectiveWorldState(
							chatDir,
							expectedSm.getBranch() as BranchEntryLike[],
							this.#deps.getStateFile?.(expectedSessionId),
						);
					await this.#scribe({
						model,
						auth,
						materials,
						sm: expectedSm,
						ev,
						state: itemState,
						userText: item.userText,
						assistantText: item.assistantText,
						signal: scribeAbort.signal,
					});
				}
				if (
					frontAddonItems.length > 0 &&
					isSameSession() &&
					materials.config.cardFrontSidecar !== false &&
					materials.cardDisplayRules.length > 0 &&
					isSkinEnabled(materials.config, materials.config.card)
				) {
					const greetings = [
						materials.card.firstMes,
						...(materials.card.alternateGreetings ?? []),
					].filter((g): g is string => typeof g === "string" && g.trim().length > 0);
					for (const item of frontAddonItems) {
						if (!isSameSession()) return;
						const leafBefore = expectedSm.getLeafId();
						let leafChecks = 0;
						const latestState = resolveEffectiveWorldState(
							chatDir,
							expectedSm.getBranch() as BranchEntryLike[],
							this.#deps.getStateFile?.(expectedSessionId),
						);
						const prevAddons = extractBranchFrontAddons(
							expectedSm.getBranch() as Array<{ type?: string; customType?: string; data?: unknown }>,
						);
						const out = await runCardFrontAddonTurn(
							{
								sideText: (sp, ut) => this.#sideText(model, sp, ut, auth, undefined, "front", "off", scribeAbort.signal),
								appendAddonEntry: (rec) => {
									expectedSm.appendCustomEntry(FRONT_ADDON_ENTRY_TYPE, rec);
									expectedSm.flush();
								},
								getLeafId: () => {
									leafChecks += 1;
									if (leafChecks === 1) return leafBefore;
									return isSameSession() && expectedSm.getLeafId() === leafBefore
										? expectedSm.getLeafId()
										: "__STALE_SESSION__";
								},
								onActivity: (d) => ev.onActivity?.(d),
							},
							{
								...(item.entryId ? { entryId: item.entryId } : {}),
								...(item.storyFile ? { storyFile: item.storyFile } : {}),
								rules: materials.cardDisplayRules,
								greetings,
								allLoreEntries: materials.allLoreEntries,
								card: materials.card,
								previousAddon: prevAddons.latest?.addon,
								state: latestState,
								userText: item.userText,
								assistantText: item.assistantText,
								macros: { charName: materials.card.name, userName: materials.config.userName },
							},
						);
						if (out.kind === "applied" && isSameSession()) {
							ev.onFrontAddonUpdated?.(out.record);
						} else if (out.kind === "failed") {
							console.error(`[stage-front] 卡前端旁路跳过：${out.error}`);
						}
					}
				}
				if (runStoryCompact && isSameSession()) {
					const keep = materials.config.compactEveryNTurns ?? 30;
					if (mode === "agent") {
						if (keep > 0) {
							await this.#compact(model, auth, keep, undefined, keep, undefined, scribeAbort.signal, expectedSm, expectedSessionId);
						}
					} else {
						await this.#compact(model, auth, keep, undefined, undefined, undefined, scribeAbort.signal, expectedSm, expectedSessionId, true);
					}
				}
				if (isSameSession()) {
					await this.#compactDiscussion(model, auth, expectedSm, ev, {
						signal: scribeAbort.signal,
					});
				}
			} catch (err) {
				if (!scribeAbort.signal.aborted) {
					console.error(`[stage] ${mode === "agent" ? "写作" : "扮演"}模式后台尾链异常`, err);
				}
			} finally {
				if (this.#pendingScribe === job) {
					this.#pendingScribe = null;
				}
			}
		})();
		this.#pendingScribe = job;
		this.#deferredPostTurn = resolveReady;
	}

	/**
	 * 讨论层压缩（docs/PLAN-AGENT-CODING.md §六.3）：判据照 pi（真实占用 > 上下文窗口 − 预留），摘要由旁路模型写，
	 * 落 liyuan-discussion-summary 条目，agentHistory 从 firstKeptEntryId 起回放。叶守卫同前情压缩。
	 * force = 手动 /compact：不等阈值，有可压轮次就压（仍守最近一轮原文）。
	 */
	async #compactDiscussion(
		model: StageModelLike,
		auth: { apiKey?: string; headers?: Record<string, string | null> },
		sm: StageSessionManager,
		ev: StageEvents,
		opts?: { force?: boolean; signal?: AbortSignal },
	): Promise<CompactOutcome> {
		if (opts?.signal?.aborted) return { kind: "stale" };
		let contextWindow = typeof model.contextWindow === "number" ? model.contextWindow : 0;
		// tool-desc 打包模式下钳制有效压缩阈值至 120k，防止 1M 窗口模型长期不压缩撞 180k 载体硬顶静默截断
		const relayPackMode = loadStageConfig(this.#deps.cwd).relayPolicy?.contextPackMode;
		if (relayPackMode === "tool-desc" && (contextWindow === 0 || contextWindow > TOOL_DESC_EFFECTIVE_CONTEXT_WINDOW)) {
			contextWindow = TOOL_DESC_EFFECTIVE_CONTEXT_WINDOW;
		}
		const isRoleplaySession = chatModeOfSessionDir(sm.getSessionDir?.()) !== "agent";
		const out = await runDiscussionCompaction({
			contextWindow,
			sm,
			force: opts?.force,
			excludeLegacyAuthoring: isRoleplaySession,
			summarize: (sys, usr) => this.#sideText(model, sys, usr, auth, undefined, "compact", undefined, opts?.signal),
			onActivity: (detail) => ev.onActivity?.(detail),
			onCompaction: (c) => ev.onCompaction?.(c),
			logPrefix: "[stage-discussion]",
		});
		if (out.kind === "compacted") {
			if (out.overrideTokens !== undefined) {
				this.#ctxOverride = { sessionId: sm.getSessionId(), tokens: out.overrideTokens };
			}
			return { kind: "compacted", summary: out.summary, turns: out.turns, chars: out.chars };
		}
		return out;
	}

	/** 压缩一次（自动/手动共用）。失败只记日志不抛——压缩从不影响正文。 */
	async #compact(
		model: StageModelLike,
		auth: { apiKey?: string; headers?: Record<string, string | null> },
		everyNTurns: number,
		minChars?: number,
		keepRecentBeats?: number,
		forcePressure?: boolean,
		signal?: AbortSignal,
		expectedSm?: StageSessionManager,
		expectedSessionId?: string,
		requireCadence = false,
	): Promise<CompactOutcome> {
		const ev = this.#deps.events ?? {};
		const sm = expectedSm ?? this.#deps.getSession().sessionManager;
		const sid = expectedSessionId ?? sm.getSessionId();
		const stillSameSession = (): boolean =>
			!signal?.aborted &&
			this.#deps.getSession?.()?.sessionManager === sm &&
			sm.getSessionId() === sid;
		if (!stillSameSession()) return { kind: "stale" };
		try {
			const { config, card } = loadStageMaterials(this.#deps.cwd);
			const branch = sm.getBranch() as BranchEntryLike[];
			const chatDir = chatDirOfSessionDir(sm.getSessionDir?.());
			const isAgentMode = chatModeOfSessionDir(sm.getSessionDir?.()) === "agent";
			const isV3Ws = Boolean(chatDir && isV3WorkspaceDir(chatDir));
			const wsStoryDir = chatDir ? storyDirectory(chatDir) : undefined;
			// V3 工作区双模式统一按 story/*.md 文件压缩；老布局仅 agent 子项目按文件压缩
			const useFileCompaction = Boolean(
				wsStoryDir && (isAgentMode || (isV3Ws && listStoryFiles(wsStoryDir).length > 0)),
			);
			const fileStoryDir = useFileCompaction ? wsStoryDir : undefined;
			const allEntriesForRecap = (sm.getEntries?.() ?? branch) as BranchEntryLike[];
			const effectiveRecap = isV3Ws && chatDir ? resolveEffectiveWorkspaceRecap(chatDir, branch, allEntriesForRecap) : null;
			const estStoryBefore =
				!isAgentMode && isV3Ws && fileStoryDir
					? (() => {
							const r = rebuildHistoryFromStory(fileStoryDir, {
								coveredFiles: effectiveRecap ? [...effectiveRecap.coveredFiles] : undefined,
								summary: effectiveRecap?.summary,
							});
							return r.history.reduce((n, m) => n + Math.ceil(m.text.length / 4), 0) + Math.ceil((r.summary?.length ?? 0) / 4);
						})()
					: 0;
			// 扮演模式被动吃紧判定：仅取最新一份摘要条目之后的正文真实占用（V3 取未压缩 story/ 估算或最近 liyuanComposedReply usage，避免误把 Stage 1 讨论层当正文压力）
			let contextPressure: { usedTokens: number; contextWindow: number } | undefined;
			if (!isAgentMode) {
				const contextWindow = typeof model.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : 0;
				if (forcePressure) {
					const win = contextWindow > 0 ? contextWindow : 128000;
					contextPressure = { usedTokens: win, contextWindow: win };
				} else if (contextWindow > 0) {
					let lastSumIdx = -1;
					for (let i = branch.length - 1; i >= 0; i--) {
						const e = branch[i];
						if (e?.type === "compaction" || (e?.type === "custom" && e?.customType === SUMMARY_ENTRY_TYPE)) {
							lastSumIdx = i;
							break;
						}
					}
					const sinceSummary = lastSumIdx >= 0 ? branch.slice(lastSumIdx + 1) : branch;
					let composedTokens: number | undefined;
					for (let i = sinceSummary.length - 1; i >= 0; i--) {
						const e = sinceSummary[i];
						if (e?.type !== "message") continue;
						const m = e.message as { role?: string; details?: { liyuanComposedReply?: boolean }; usage?: unknown } | undefined;
						if (m?.role === "assistant" && m.details?.liyuanComposedReply) {
							const tks = promptTokensOfMessages([m as never]);
							if (tks && tks > 0) {
								composedTokens = tks;
								break;
							}
						}
					}
					const usedTokens =
						composedTokens ??
						(isV3Ws && fileStoryDir ? estStoryBefore : promptTokensOfMessages(authoringHistory(sinceSummary)));
					if (usedTokens && usedTokens > 0) {
						contextPressure = { usedTokens, contextWindow };
					}
				}
			}
			let compactLeafChecks = 0;
			const compactLeafBefore = sm.getLeafId();
			const effectiveState = resolveEffectiveWorldState(chatDir, branch, this.#deps.getStateFile?.(sid));
			const c = await runCompaction(
				{
					// 优先遵循连接配置中模型条目的 maxTokens（未配则回落 8192）
					sideText: (sp, ut) => this.#sideText(model, sp, ut, auth, undefined, "compact", "off", signal),
					appendSummaryEntry: (data: RpSummaryData) => sm.appendCustomEntry(SUMMARY_ENTRY_TYPE, data),
					getLeafId: () => {
						compactLeafChecks += 1;
						if (compactLeafChecks === 1) return compactLeafBefore;
						return stillSameSession() ? sm.getLeafId() : "__STALE_SESSION__";
					},
					archive: this.#deps.archiveCompacted
						? (text) => this.#deps.archiveCompacted!(sm.getSessionId(), text)
						: undefined,
					onActivity: (d) => ev.onActivity?.(d),
					onCompaction: (e) => ev.onCompaction?.({ ...e, kind: "story" }),
				},
				{
					branch,
					state: effectiveState,
					language: config.language,
					userName: config.userName,
					charName: card.name,
					everyNTurns,
					...(minChars !== undefined ? { minChars } : {}),
					...(keepRecentBeats !== undefined ? { keepRecentBeats } : {}),
					...(fileStoryDir ? { storyDir: fileStoryDir } : {}),
					...(effectiveRecap ? { alreadyCoveredFiles: effectiveRecap.coveredFiles } : {}),
					...(fileStoryDir && requireCadence ? { requireCadence: true } : {}),
					...(effectiveRecap?.summary
						? { previousSummaryFallback: effectiveRecap.summary }
						: chatDir
							? { previousSummaryFallback: readChatSummary(chatDir) }
							: {}),
					...(contextPressure ? { contextPressure } : {}),
				},
			);
			if (c.kind === "failed") console.error(`[stage-compact] 压缩跳过：${c.error}`);
			if (c.kind === "compacted") {
				sm.flush();
				if (isV3Ws && chatDir && fileStoryDir) {
					const coveredHashes = snapshotStoryFileHashes(fileStoryDir, c.coveredFiles ?? []);
					writeWorkspaceRecap(chatDir, {
						version: 1,
						summary: c.summary,
						coveredFiles: coveredHashes,
						coveredCount: Object.keys(coveredHashes).length,
						coveredChars: c.chars,
						updatedAt: Date.now(),
						updatedBy: isAgentMode ? "agent" : "roleplay",
					});
				} else if (chatDir) {
					writeChatSummary(chatDir, c.summary);
				}
			}
			// 指示器折算（旧非 V3 扮演压缩）：V3 扮演主循环吃 agentHistory 讨论层，压缩 story/ 不应篡改主循环上下文指示器
			if (c.kind === "compacted" && !isAgentMode && !isV3Ws && lastUserMode(branch) === undefined) {
				const real = promptTokensOfMessages(authoringHistory(branch));
				const after = sm.getBranch() as BranchEntryLike[];
				const estBefore = historyTokens(branch);
				const estAfter = historyTokens(after);
				if (real && estBefore > 0 && estAfter < estBefore) {
					this.#ctxOverride = {
						sessionId: sm.getSessionId(),
						tokens: Math.max(1, Math.round(real * (estAfter / estBefore))),
					};
				}
			}
			return c;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.error(`[stage-compact] 压缩异常：${msg}`);
			return { kind: "failed", error: msg };
		}
	}

	async #executeCollaboratorTool(
		o: {
			language: string;
			readDeps: StageToolDeps;
			readNames: Set<string>;
			mcpNames: Set<string>;
			cardDeps: CardDeps;
			allowScreenshot: boolean;
			modeLabel: string;
			source: "stage";
			onActivity?: (detail: string) => void;
			onAskStop: () => void;
		},
		name: string,
		_id: string,
		input: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<StageToolResult> {
		if (name === "update_plan") {
			const steps = normalizePlanSteps(input);
			return {
				content: [{ type: "text", text: steps.length > 0 ? "Plan updated" : "Plan cleared" }],
				details: { planSteps: steps },
			};
		}
		if (name === "ask" && this.#deps.askUser) {
			const en = getUiLocale() === "en";
			const askReq = normalizeAskInput(input, t("请你定夺"));
			const summaryQ = askSummaryTitle(askReq, en) || t("请你定夺");
			const firstOpts = (askReq.questions[0]?.options ?? []).map((opt) => opt.label);
			const rawReply = await this.#deps.askUser(askReq.questions[0]?.question ?? summaryQ, firstOpts, signal, o.source, askReq);
			const resolved = normalizeAskReply(rawReply, en);
			if (!resolved) {
				const stoppedChoice = buildChoiceRecord(askReq, { stopped: true });
				o.onActivity?.(t("ask「{q}」· 用户停止", { q: summaryQ.slice(0, 24) }));
				o.onAskStop();
				return { content: [], details: { askChoice: stoppedChoice } };
			}
			const choiceRecord = buildChoiceRecord(askReq, { value: resolved.value, answers: resolved.answers });
			o.onActivity?.(t("ask「{q}」· 用户作答", { q: summaryQ.slice(0, 24) }));
			return {
				content: [{ type: "text", text: formatAskToolResultText(askReq, resolved, { en }) }],
				details: { askChoice: choiceRecord },
			};
		}
		if (o.allowScreenshot && name === "screenshot" && this.#deps.screenshot) {
			const en = getUiLocale() === "en";
			const file = typeof input.file === "string" && input.file.trim() ? input.file.trim() : undefined;
			const target = input.target === "chat" ? "chat" : undefined;
			const shot = await this.#deps.screenshot(file, signal, target);
			if (!shot) {
				return {
					content: [
						{
							type: "text",
							text: en
								? "No screenshot captured: no page is open, or the page did not respond in time. Ask the user to open Liyuan in their browser and retry."
								: "没有截到画面：没有打开的页面，或页面没有在限时内回报。请让用户在浏览器里打开梨园后重试。",
						},
					],
					isError: true,
				};
			}
			o.onActivity?.(
				file
					? t("截图「{file}」 · {w}×{h}", { file, w: shot.width, h: shot.height })
					: t("截图（整页正文） · {w}×{h}", { w: shot.width, h: shot.height }),
			);
			return {
				content: [
					{
						type: "text",
						text: en
							? `Captured current view of ${file ? `"${file}"` : "the full manuscript"} (${shot.width}×${shot.height}).`
							: `已截取${file ? `「${file}」` : "整页正文"}的当前画面（${shot.width}×${shot.height}）。`,
					},
					{ type: "image", data: shot.png, mimeType: "image/png" },
				],
			};
		}
		if (name === "project_control" && this.#deps.projectControl) {
			const res = await runProjectControlTool(this.#deps.projectControl, input, o.source, signal);
			if (res.activity) o.onActivity?.(res.activity);
			return { content: [{ type: "text", text: res.text }], ...(res.isError ? { isError: true } : {}) };
		}
		if (o.mcpNames.has(name)) {
			const result = await runMcpStageTool(this.#deps.mcp!, name, input, signal);
			return { content: [{ type: "text", text: result?.text ?? (getUiLocale() === "en" ? "MCP tool unavailable." : "MCP 工具不可用。") }], isError: result?.isError ?? !result };
		}
		if (name === "skill_read" || o.readNames.has(name)) {
			const result = await runStageTool(o.readDeps, name, input, o.language);
			// skill_read 与 world_state_get 已由 onToolStart 精确展示中文标签与对象名，不再重复广播冗余 note
			if (result.activity && name !== "skill_read" && name !== "world_state_get") {
				o.onActivity?.(result.activity);
			}
			return { content: [{ type: "text", text: result.text }], isError: result.isError };
		}
		const result = await runAuthoringTool(name, input, o.language, o.cardDeps);
		if (result?.activity) o.onActivity?.(result.activity);
		if (result) {
			const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
				{ type: "text", text: result.text },
				...(result.images?.map((img) => ({ type: "image" as const, data: img.data, mimeType: img.mimeType })) ?? []),
			];
			return { content, details: result.details, isError: result.isError };
		}
		return {
			content: [
				{
					type: "text",
					text: getUiLocale() === "en" ? `This tool is not available in ${o.modeLabel} mode.` : `当前${o.modeLabel}模式没有此工具。`,
				},
			],
			isError: true,
		};
	}

	/**
	 * 台上工具的执行依赖（每次取用现读素材/账本——工具看到的世界与装配同源）。
	 * 写入许可统一由统一沙箱与门禁插件判断。
	 */
	#toolDeps(
		side: "stage" | "collaborator" = "stage",
		presetRole: StageAgentRole = "roleplay",
		opts?: { standalone?: boolean; allowStateUpdate?: boolean },
	): StageToolDeps {
		const cwd = this.#deps.cwd;
		const sm = this.#deps.getSession().sessionManager;
		const standalone = opts?.standalone === true;
		const readCurrentState = (): WorldState => {
			if (standalone) return resolveEffectiveWorldState(null, []);
			if (this.#deps.getCurrentState) return this.#deps.getCurrentState();
			const chatDir = chatDirOfSessionDir(sm.getSessionDir?.());
			const raw = resolveEffectiveWorldState(chatDir, sm.getBranch() as BranchEntryLike[], this.#deps.getStateFile?.(sm.getSessionId()));
			try {
				const m = loadStageMaterials(cwd);
				return seedMvuIfNeeded(
					raw,
					m.allLoreEntries ?? m.card.book,
					m.config.userName,
					m.card.name,
					m.cardAuthorScripts,
				) as WorldState;
			} catch {
				return raw;
			}
		};
		return {
			searchMemory: async (query) => {
				const search = this.#deps.searchMemory;
				try {
					const r = search ? await search(sm.getSessionId(), query) : { hits: [], sources: [{ scope: "session", status: "unavailable" as const }] };
					return Array.isArray(r) ? { hits: r, sources: [{ scope: "session", status: "ok" }] } : r;
				} catch (e) {
					return { hits: [], sources: [{ scope: "session", status: "error", error: e instanceof Error ? e.message : String(e) }] };
				}
			},
			getState: () => readCurrentState(),
			formatState,
			...( (side === "collaborator" || opts?.allowStateUpdate) && (this.#deps.applyStatePatch || this.#deps.getStateFile)
				? {
						updateState: async (patch: Record<string, unknown>): Promise<PatchResult> => {
							await this.waitForScribe();
							if (this.#deps.applyStatePatch) {
								return await this.#deps.applyStatePatch(patch);
							}
							const r = applyPatch(readCurrentState(), patch);
							const file = this.#deps.getStateFile?.(sm.getSessionId());
							if (file) saveState(file, r.state);
							sm.appendCustomEntry(STATE_ENTRY_TYPE, r.state);
							sm.flush();
							return r;
						},
					}
				: {}),
			getSkill: (name, file, start, end) => {
				// {{可用skill}} 动态表格随「skill指导」（8/19 拆循环时删除）一并退役——
				// 标准形态下这张表就是 skill_read 的工具描述本身，不再由某条 skill 正文转发。
				return readStageSkill(cwd, name, file, start, end, presetRole, standalone ? { standalone: true } : undefined);
			},
		};
	}

	// M-A 起 #revise 精修旁路退役（8/10 验收整体退役，revise.ts 已删除）。

	/** 旁路文本调用（场记/压缩用）：静默收集，不外发增量；失败返回 {error} */
	async #sideText(
		model: StageModelLike,
		systemPrompt: string,
		userText: string,
		auth: { apiKey?: string; headers?: Record<string, string | null> },
		maxTokens?: number,
		kind: SideTextStat["kind"] = "scribe",
		reasoning: string | undefined = "off",
		signal?: AbortSignal,
	): Promise<string | { error: string }> {
		/**
		 * 旁路走哪条条目只有这一个主人：配了旁路条目就走它，没配就跟随剧情模型（入参那个）。
		 * 两个调用点（场记 / 压缩）因此不必各自判一遍。
		 */
		const side = this.#deps.getSideEntry?.();
		const chosen = side?.model ?? model;
		/**
		 * 换了模型就得换 key：入参那份 auth 是调用点按**剧情模型**取的，
		 * 旁路模型若在另一个渠道上，拿它去发必然 401。
		 */
		let sideAuth = auth;
		if (chosen !== model) {
			try {
				sideAuth = await this.#deps.getAuth(chosen);
			} catch (err) {
				return {
					error: `旁路模型 ${chosen.provider ?? "?"}/${chosen.id} 取鉴权失败：${err instanceof Error ? err.message : String(err)}`,
				};
			}
		}
		/**
		 * 档跟着条目走——用户在连接配置里给那条条目写的是什么就是什么，这里不替他改。
		 * 没配旁路条目时才回落调用点的默认（历史行为：off）。
		 */
		const level = side ? side.thinking : reasoning;
		const modelMaxTokens =
			typeof chosen.maxTokens === "number" && Number.isFinite(chosen.maxTokens) && chosen.maxTokens > 0
				? Math.floor(chosen.maxTokens)
				: undefined;
		const resolvedMaxTokens =
			typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
				? Math.floor(maxTokens)
				: (modelMaxTokens ?? 8192);
		const effectiveSignal = signal ?? this.#abort?.signal;
		const options: Record<string, unknown> = {
			apiKey: sideAuth.apiKey,
			headers: sideAuth.headers,
			maxTokens: resolvedMaxTokens,
			signal: effectiveSignal,
			...(level !== undefined ? { reasoning: level } : {}),
		};
		const t0 = Date.now();
		let thinkChars = 0;
		let reported = false;
		/** 成败都要出回执——「跑了很久然后失败」和「很快失败」是两回事 */
		const report = (textChars: number) => {
			if (reported) return;
			reported = true;
			const stat: SideTextStat = {
				kind,
				model: `${chosen.provider ?? "?"}/${chosen.id}`,
				...(side?.label ? { entry: side.label } : {}),
				...(level !== undefined ? { thinking: level } : {}),
				ms: Date.now() - t0,
				thinkChars,
				textChars,
			};
			const line = sideStatLine(stat);
			this.#deps.events?.onActivity?.(line);
			console.log(`[stage-side] ${line}`);
		};
		const retryCfg = (
			this.#deps.getSession?.() as
				| { settingsManager?: { getRetrySettings?: () => { enabled: boolean; maxRetries: number; baseDelayMs: number } } }
				| undefined
		)?.settingsManager?.getRetrySettings?.();
		const maxRetries = retryCfg ? (retryCfg.enabled ? retryCfg.maxRetries : 0) : 5;
		const baseDelayMs = retryCfg?.baseDelayMs ?? 2000;
		const sideRelayFn = wrapSideRelayStreamFn(this.#deps.sideStreamFn, {
			getPolicy: () => loadStageConfig(this.#deps.cwd).relayPolicy,
			onRecoveryActivity: (detail) => {
				console.warn(`[stage-relay:side] ${chosen.provider ? `${chosen.provider}/` : ""}${chosen.id} ${detail}`);
				this.#deps.events?.onActivity?.(detail);
			},
		});
		const SIDE_FIRST_EVENT_TIMEOUT_MS = 90_000;
		let sideTimeoutCount = 0;
		for (let attempt = 0; ; attempt++) {
			thinkChars = 0;
			const attemptCtrl = new AbortController();
			const onExtAbort = () => attemptCtrl.abort();
			if (effectiveSignal?.aborted) {
				attemptCtrl.abort();
			} else {
				effectiveSignal?.addEventListener("abort", onExtAbort, { once: true });
			}
			try {
				const s = sideRelayFn(
					chosen,
					{
						systemPrompt,
						messages: [{ role: "user", content: [{ type: "text", text: userText }], timestamp: Date.now() }],
					},
					{ ...options, signal: attemptCtrl.signal },
				);
				let final: AssistantMsgLike | null = null;
				let errMsg: string | undefined;
				let timedOut = false;
				let sawSideContent = false;
				const iter = (s as AsyncIterable<StageStreamEvent>)[Symbol.asyncIterator]();
				while (true) {
					const waitMs = sawSideContent ? DEFAULT_STREAM_IDLE_TIMEOUT_MS : SIDE_FIRST_EVENT_TIMEOUT_MS;
					const step = await nextStreamEventWithTimeout(iter, waitMs, effectiveSignal);
					if (step.kind === "aborted") {
						errMsg = "stopReason=aborted";
						break;
					}
					if (step.kind === "timeout") {
						timedOut = true;
						sideTimeoutCount += 1;
						attemptCtrl.abort();
						try {
							void iter.return?.()?.catch?.(() => {});
						} catch {
							// best-effort teardown
						}
						errMsg = t("流式响应空闲超时（{sec}s 无新数据），已自动断开", {
							sec: Math.max(1, Math.round(waitMs / 1000)),
						});
						break;
					}
					if (step.result.done) break;
					const e = step.result.value;
					if (e.type === "thinking_delta") {
						sawSideContent = true;
						thinkChars += (e.delta ?? "").length;
					} else if (e.type === "text_delta") {
						sawSideContent = true;
					} else if (e.type === "done") {
						final = e.message ?? null;
					} else if (e.type === "error") {
						errMsg = e.error?.errorMessage || `stopReason=${e.error?.stopReason ?? "?"}`;
						break;
					}
				}
				if (errMsg !== undefined) {
					const canRetry =
						attempt < maxRetries &&
						!effectiveSignal?.aborted &&
						(timedOut
							? sideTimeoutCount <= 2
							: isRetryableAssistantError({ stopReason: "error", errorMessage: errMsg } as never));
					if (canRetry) {
						await new Promise<void>((resolve, reject) => {
							if (effectiveSignal?.aborted) { reject(new Error("aborted")); return; }
							const timer = setTimeout(resolve, baseDelayMs * 2 ** attempt);
							effectiveSignal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
						});
						continue;
					}
					report(0);
					return { error: errMsg };
				}
				if (!final) {
					report(0);
					return { error: "流未产出最终消息" };
				}
				const text = textOfAssistant(final);
				report(text.length);
				return text || { error: "最终消息无文本" };
			} catch (err) {
				const errMsg = err instanceof Error ? err.message : String(err);
				if (
					attempt < maxRetries &&
					!effectiveSignal?.aborted &&
					isRetryableAssistantError({ stopReason: "error", errorMessage: errMsg } as never)
				) {
					try {
						await new Promise<void>((resolve, reject) => {
							if (effectiveSignal?.aborted) { reject(new Error("aborted")); return; }
							const timer = setTimeout(resolve, baseDelayMs * 2 ** attempt);
							effectiveSignal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
						});
						continue;
					} catch {
						// aborted during retry backoff
					}
				}
				report(0);
				return { error: errMsg };
			} finally {
				effectiveSignal?.removeEventListener("abort", onExtAbort);
			}
		}
	}
}
