/**
 * 梨园原生会话循环内核核心类型定义（docs/PLAN-LIYUAN-KERNEL.md）。
 *
 * 零 pi agentLoop 依赖；所有上层防失控守卫与未来小说特化工序均通过 KernelPlugin 挂载。
 */

import type { ContextMessage } from "../conversation-mode.ts";
import type { AssistantMsgLike, StageModelLike, StageStreamEvent, StageStreamFn } from "../stage/engine.ts";

export type ToolAccessKind = "read" | "write" | "interactive";

export type TurnEndReason =
	| { kind: "completed" }
	| { kind: "concluded_by_tool"; toolName: string }
	| { kind: "budget_forced_reply" }
	| { kind: "aborted"; by: "user" | "plugin"; reason?: string }
	| { kind: "error"; message: string };

export type KernelToolContentPart =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

export interface KernelToolResult {
	content: KernelToolContentPart[];
	details?: unknown;
	isError?: boolean;
	/** 借鉴 dsh concludesTurn：为 true 时，当前工具批次结算后立即停轮交还用户 */
	concludesTurn?: boolean;
	/** 本工具附带的客观事实提醒，将在当前批次全部 toolResult 落账后送入下一跳 */
	additionalContext?: string;
}

export interface KernelToolDef {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	/** 只读 / 读写 / 交互分类：用于预算记账与并发屏障调度，不靠工具名正则猜测 */
	access: ToolAccessKind;
	/** 可选按入参动态细分（如 card_project 的 read/guide/outline 属只读，apply/write 属写） */
	classifyAccess?(input: Record<string, unknown>): ToolAccessKind;
	execute(
		id: string,
		input: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<KernelToolResult>;
}

export interface KernelToolCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
	access: ToolAccessKind;
}

export interface StepState {
	readonly turnId: string;
	stepIndex: number;
	totalSteps: number;
	readonly userText: string;
	readonly allToolNames: readonly string[];
	/** 本跳实际暴露给模型的工具名（插件可在 beforeStep 中收缩） */
	activeToolNames: string[];
	/** 连续纯只读步数计数（发生写操作或交互工具时清零） */
	consecutiveReadSteps: number;
	/** 上一轮是否由用户手动中止（供次轮首跳急停保护判断） */
	readonly prevTurnAborted: boolean;
	/** 本跳追加到派生消息流尾部的客观状态说明（不污染历史前缀） */
	stepNotices: string[];
	/** 本轮已结算的原始交换记录 */
	readonly exchanges: ContextMessage[];
}

export interface PreToolDecision {
	action: "allow" | "block";
	reason?: string;
	isError?: boolean;
	concludesTurn?: boolean;
}

export interface PostToolDecision {
	content?: KernelToolContentPart[];
	isError?: boolean;
	concludesTurn?: boolean;
	additionalContext?: string;
}

export interface StepToolOutcome {
	id: string;
	name: string;
	access: ToolAccessKind;
	blocked: boolean;
	isError: boolean;
}

export interface AfterStepOutcome {
	stepIndex: number;
	toolCalls: StepToolOutcome[];
	assistantText: string;
}

export interface AfterStepDecision {
	action: "continue" | "force_reply" | "conclude";
	/** force_reply 时需要撤除的工具范围：默认 "read"，或 "all" */
	withdraw?: "read" | "all";
	notice?: string;
	reason?: string;
}

export interface AssistantMessageHookInfo {
	stepIndex: number;
	text: string;
	hasToolCalls: boolean;
	wasForcedReply: boolean;
	forcedWithdraw?: "read" | "all";
	isPartialContinuation: boolean;
}

export interface AssistantMessageDecision {
	/** 为 true 时，本跳不继续执行后续工具批次，立即结束本轮 */
	conclude?: boolean;
}

export interface KernelPlugin {
	readonly name: string;
	beforeStep?(state: StepState): Promise<void> | void;
	onAssistantMessage?(
		msg: AssistantMsgLike,
		info: AssistantMessageHookInfo,
		state: StepState,
	): Promise<AssistantMessageDecision | void> | AssistantMessageDecision | void;
	preTool?(call: KernelToolCall, state: StepState): Promise<PreToolDecision | void> | PreToolDecision | void;
	postTool?(
		call: KernelToolCall,
		result: KernelToolResult,
		state: StepState,
	): Promise<PostToolDecision | void> | PostToolDecision | void;
	afterStep?(outcome: AfterStepOutcome, state: StepState): Promise<AfterStepDecision | void> | AfterStepDecision | void;
	onAbort?(state: StepState): Promise<void> | void;
}

export interface AttemptRecord {
	requestId: string;
	turnStep: number;
	reason: "aborted" | "error" | "retry";
	errorMessage?: string;
	thinkingChars: number;
	timestamp: number;
}

export interface TurnAbortedRecord {
	requestId: string;
	executedTools: string[];
	hadPartialText: boolean;
	timestamp: number;
}

export interface KernelEvents {
	onDelta?: (kind: "text" | "thinking", delta: string) => void;
	/** 透传原始流式事件（如 toolcall_* 供扮演实时预览稿件参数） */
	onStreamEvent?: (ev: StageStreamEvent) => void;
	/** 节流的工具参数流式组装心跳（仅推实时活动条，不写持久化时间线，消除大 JSON 参数组装时的界面定格） */
	onToolStreamProgress?: (toolName: string, chars: number) => void;
	onToolStart?: (name: string, input: Record<string, unknown>) => void;
	onToolEnd?: (
		name: string,
		result: KernelToolResult,
		isError: boolean,
		input?: Record<string, unknown>,
	) => void;
	onRetryStart?: (attempt: number, maxAttempts: number, delayMs: number, errorMessage: string) => void;
	/** 单跳报错准备原地重试前的回调（供场景插件决定是否清理未归档的临时流状态） */
	onRetryReset?: (info: {
		stepIndex: number;
		attempt: number;
		hasSavedPartial: boolean;
		errorMessage: string;
	}) => void;
	onActivity?: (detail: string) => void;
}

export interface KernelTurnLimits {
	/** 单轮绝对最大跳数（硬安全天花板，默认 20） */
	maxTotalSteps?: number;
	/** 单跳报错最大自动重试次数（默认 5） */
	maxRetriesPerStep?: number;
	/** 只读工具组最大并行度（默认 4） */
	maxParallelReadTools?: number;
	/** 自定义重试退避计算（测试可注入 0ms） */
	retryDelayMs?: (attempt: number) => number;
	/** 单跳等待首个有效内容增量前的超时毫秒（默认 120_000；<=0 关闭） */
	firstEventTimeoutMs?: number;
	/** 单跳开始吐内容后相邻事件的最大静默超时毫秒（默认 60_000；<=0 关闭） */
	streamIdleTimeoutMs?: number;
	/** 非正文写入类工具的参数流上限字符数（默认 64_000，防高温度死循环卡死；<=0 关闭） */
	maxNonContentToolArgsChars?: number;
	/** 正文写入类工具（write/edit/draft_* 等）的参数流上限字符数（默认 300_000；<=0 关闭） */
	maxContentToolArgsChars?: number;
	/** 流式看门狗（空闲超时/参数膨胀熔断）在单跳内允许触发的最大原地重试次数（默认 2） */
	maxGuardRetries?: number;
}

export interface KernelTurnOptions {
	turnId: string;
	userText: string;
	systemPrompt: string;
	model: StageModelLike;
	auth: { apiKey?: string; headers?: Record<string, string | null> };
	thinkingLevel: string;
	streamFn: StageStreamFn;
	tools: KernelToolDef[];
	plugins: KernelPlugin[];
	prevTurnAborted?: boolean;
	deriveHistory: () => ContextMessage[];
	appendProcess: (msg: ContextMessage) => void;
	appendAttempt: (rec: AttemptRecord) => void;
	appendTurnAborted: (rec: TurnAbortedRecord) => void;
	onProviderHeaders?: (headers: Record<string, string>) => void;
	onProviderPayload?: (payload: unknown) => unknown;
	events?: KernelEvents;
	signal: AbortSignal;
	limits?: KernelTurnLimits;
}

export interface KernelTurnOutcome {
	reason: TurnEndReason;
	finalMessage: AssistantMsgLike | null;
	exchanges: ContextMessage[];
	steps: number;
	error?: string;
}
