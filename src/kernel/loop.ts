/**
 * 梨园原生会话循环内核（docs/PLAN-LIYUAN-KERNEL.md §4.4）。
 *
 * 极薄驱动器：负责 Turn → Step 生命周期、原地 5 次报错重试与半截正文断点续写、
 * 零字取消/失败隔离入 liyuan-attempt、撤工具刹车、以及工具 concludesTurn 主动停轮。
 * 所有上层策略（只读预算、重复读熔断、中止急停、未来小说反推/延时）均经 KernelPlugin 挂载。
 */

import { isContextOverflow } from "@liyuan/ai";
import { isRetryableAssistantError } from "@liyuan/ai/compat";
import { contextText, type ContextMessage } from "../conversation-mode.ts";
import { getUiLocale, t } from "../i18n/index.ts";
import type { AssistantMsgLike, StageStreamEvent } from "../stage/engine.ts";
import { executeToolBatch, type RawToolCallBlock } from "./tool-pipeline.ts";
import type {
	AfterStepDecision,
	KernelToolDef,
	KernelTurnOptions,
	KernelTurnOutcome,
	StepState,
	TurnEndReason,
} from "./types.ts";

const DEFAULT_MAX_TOTAL_STEPS = 20;
const DEFAULT_MAX_RETRIES_PER_STEP = 5;
export const DEFAULT_FIRST_EVENT_TIMEOUT_MS = 120_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_NON_CONTENT_TOOL_ARGS_CHARS = 64_000;
export const DEFAULT_MAX_CONTENT_TOOL_ARGS_CHARS = 300_000;
const DEFAULT_MAX_GUARD_RETRIES = 2;
const TOOL_BEAT_FIRST_MS = 2_500;
const TOOL_BEAT_FIRST_CHARS = 800;
const TOOL_BEAT_INTERVAL_MS = 4_000;
const TOOL_BEAT_DELTA_CHARS = 800;

const CONTENT_HEAVY_TOOLS = new Set(["write", "edit"]);

export type TimedNextResult<T> =
	| { kind: "item"; result: IteratorResult<T> }
	| { kind: "timeout" }
	| { kind: "aborted" };

/**
 * 带超时与外部中止竞速的异步迭代器步进：
 * 防止上游 SSE 半开连接假死导致 for-await 无限期阻塞。
 */
export async function nextStreamEventWithTimeout<T>(
	iterator: AsyncIterator<T>,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<TimedNextResult<T>> {
	if (signal?.aborted) return { kind: "aborted" };
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const nextPromise = iterator.next();
	// 超时或外部中止提前返回后，若底层 iterator.next() 随后 reject，静默吞掉防 UnhandledPromiseRejection
	nextPromise.catch(() => {});
	const racers: Array<Promise<TimedNextResult<T>>> = [
		nextPromise.then((result) => ({ kind: "item", result })),
	];
	if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
		racers.push(
			new Promise<TimedNextResult<T>>((resolve) => {
				timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
			}),
		);
	}
	if (signal) {
		racers.push(
			new Promise<TimedNextResult<T>>((resolve) => {
				onAbort = () => resolve({ kind: "aborted" });
				signal.addEventListener("abort", onAbort, { once: true });
			}),
		);
	}
	try {
		return await Promise.race(racers);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		if (signal && onAbort) signal.removeEventListener("abort", onAbort);
	}
}

function resolveStreamToolName(ev: StageStreamEvent, idx: number): string {
	if (typeof ev.toolCall?.name === "string" && ev.toolCall.name.trim()) {
		return ev.toolCall.name.trim();
	}
	const partialBlock = ev.partial?.content?.[idx];
	if (partialBlock && partialBlock.type === "toolCall" && typeof partialBlock.name === "string" && partialBlock.name.trim()) {
		return partialBlock.name.trim();
	}
	return "";
}

function textOfAssistant(msg: AssistantMsgLike | null | undefined): string {
	if (!msg || !Array.isArray(msg.content)) return "";
	return msg.content
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text ?? "")
		.join("");
}

function toolCallsOfAssistant(msg: AssistantMsgLike | null | undefined): RawToolCallBlock[] {
	if (!msg || !Array.isArray(msg.content)) return [];
	const out: RawToolCallBlock[] = [];
	for (const c of msg.content as Array<{ type?: string; id?: string; name?: string; arguments?: Record<string, unknown> }>) {
		if (c?.type === "toolCall" && typeof c.name === "string" && c.name) {
			out.push({
				type: "toolCall",
				id: typeof c.id === "string" && c.id ? c.id : `call_${out.length + 1}_${Date.now()}`,
				name: c.name,
				arguments: c.arguments && typeof c.arguments === "object" ? c.arguments : {},
			});
		}
	}
	return out;
}

function defaultRetryDelayMs(attempt: number): number {
	return Math.min(1000 * 2 ** attempt, 10000);
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
	if (ms <= 0) return !signal.aborted;
	if (signal.aborted) return false;
	return await new Promise<boolean>((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(!signal.aborted);
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function buildPartialAssistantMessage(
	base: AssistantMsgLike | null,
	partialText: string,
	partialThinking: string,
	stopReason: "length" | "aborted",
	model: { provider?: string; id: string; api?: unknown },
): ContextMessage {
	const kept: Array<{ type: string; text?: string; thinking?: string }> = [];
	if (base && Array.isArray(base.content)) {
		for (const b of base.content) {
			if (b.type === "thinking" && b.thinking) kept.push({ type: "thinking", thinking: b.thinking });
			else if (b.type === "text" && b.text) kept.push({ type: "text", text: b.text });
		}
	}
	if (!kept.some((b) => b.type === "thinking") && partialThinking) {
		kept.unshift({ type: "thinking", thinking: partialThinking });
	}
	if (!kept.some((b) => b.type === "text") && partialText) {
		kept.push({ type: "text", text: partialText });
	}
	return {
		...(base ?? {}),
		role: "assistant",
		api: base?.api ?? model.api ?? "openai-completions",
		provider: base?.provider ?? model.provider ?? "unknown",
		model: base?.model ?? model.id,
		content: kept,
		stopReason,
		errorMessage: undefined,
		timestamp: typeof base?.timestamp === "number" ? base.timestamp : Date.now(),
		details: {
			...((base?.details && typeof base.details === "object" ? (base.details as Record<string, unknown>) : {})),
			liyuanPartialContinuation: true,
		},
	};
}

function cleanHeaders(headers?: Record<string, string | null>): Record<string, string> | undefined {
	if (!headers) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) {
		if (typeof v === "string") out[k] = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export async function runLiyuanKernelTurn(opts: KernelTurnOptions): Promise<KernelTurnOutcome> {
	const {
		turnId,
		userText,
		systemPrompt,
		model,
		auth,
		thinkingLevel,
		streamFn,
		tools,
		plugins,
		prevTurnAborted = false,
		deriveHistory,
		appendProcess,
		appendAttempt,
		onProviderHeaders,
		onProviderPayload,
		events,
		signal,
		limits,
	} = opts;

	const maxTotalSteps = Math.max(2, limits?.maxTotalSteps ?? DEFAULT_MAX_TOTAL_STEPS);
	const maxRetriesPerStep = Math.max(0, limits?.maxRetriesPerStep ?? DEFAULT_MAX_RETRIES_PER_STEP);
	const maxParallelReadTools = Math.max(1, limits?.maxParallelReadTools ?? 4);
	const retryDelayFn = limits?.retryDelayMs ?? defaultRetryDelayMs;
	const firstEventTimeoutMs = limits?.firstEventTimeoutMs ?? DEFAULT_FIRST_EVENT_TIMEOUT_MS;
	const streamIdleTimeoutMs = limits?.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS;
	const maxNonContentToolArgsChars = limits?.maxNonContentToolArgsChars ?? DEFAULT_MAX_NON_CONTENT_TOOL_ARGS_CHARS;
	const maxContentToolArgsChars = limits?.maxContentToolArgsChars ?? DEFAULT_MAX_CONTENT_TOOL_ARGS_CHARS;
	const maxGuardRetries = Math.max(0, limits?.maxGuardRetries ?? DEFAULT_MAX_GUARD_RETRIES);

	const toolMap = new Map<string, KernelToolDef>();
	for (const tool of tools) toolMap.set(tool.name, tool);
	const allToolNames = tools.map((t) => t.name);

	const state: StepState = {
		turnId,
		stepIndex: 0,
		totalSteps: 0,
		userText,
		allToolNames,
		activeToolNames: [...allToolNames],
		consecutiveReadSteps: 0,
		prevTurnAborted,
		stepNotices: [],
		exchanges: [],
	};

	const runOnAbort = async (): Promise<void> => {
		for (const plugin of plugins) {
			if (!plugin.onAbort) continue;
			try {
				await plugin.onAbort(state);
			} catch {
				// 插件清理异常不覆盖中止结论
			}
		}
	};

	let finalMessage: AssistantMsgLike | null = null;
	let nextForceReply: { withdraw: "read" | "all"; notice?: string } | undefined;
	let pendingAdditionalContexts: string[] = [];

	const finishWith = (reason: TurnEndReason, error?: string): KernelTurnOutcome => ({
		reason,
		finalMessage,
		exchanges: state.exchanges,
		steps: state.totalSteps,
		...(error ? { error } : {}),
	});

	for (let stepIndex = 1; stepIndex <= maxTotalSteps; stepIndex++) {
		if (signal.aborted) {
			await runOnAbort();
			return finishWith({ kind: "aborted", by: "user" });
		}

		state.stepIndex = stepIndex;
		state.totalSteps = stepIndex;
		state.stepNotices = [...pendingAdditionalContexts];
		pendingAdditionalContexts = [];
		state.activeToolNames = [...allToolNames];

		let wasForcedReply = false;
		let forcedWithdraw: "read" | "all" | undefined;
		if (nextForceReply) {
			wasForcedReply = true;
			forcedWithdraw = nextForceReply.withdraw;
			if (nextForceReply.withdraw === "all") {
				state.activeToolNames = [];
			} else {
				// 暂挂只读工具时同步撤除 interactive（如 ask），彻底阻断靠弹选择卡刷新只读预算的后门
				state.activeToolNames = state.activeToolNames.filter((name) => {
					const acc = toolMap.get(name)?.access;
					return acc !== "read" && acc !== "interactive";
				});
			}
			if (nextForceReply.notice?.trim()) {
				state.stepNotices.push(nextForceReply.notice.trim());
			}
			nextForceReply = undefined;
		}

		for (const plugin of plugins) {
			if (!plugin.beforeStep) continue;
			await plugin.beforeStep(state);
		}

		if (signal.aborted) {
			await runOnAbort();
			return finishWith({ kind: "aborted", by: "user" });
		}

		const activeToolSet = new Set(state.activeToolNames);
		const toolsForLlm = state.activeToolNames
			.map((name) => toolMap.get(name))
			.filter((t): t is KernelToolDef => Boolean(t))
			.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));

		// 单跳原地重试循环（支持半截正文断点续写 + 流式空闲超时/工具参数膨胀熔断自愈）
		let stepAssistant: AssistantMsgLike | null = null;
		let retryContinuation = false;
		let retryOverflowNote: string | undefined;
		let hadPartialInStep = false;
		let lastPartialMessage: AssistantMsgLike | null = null;
		let guardAbortCount = 0;

		for (let attempt = 0; attempt <= maxRetriesPerStep; attempt++) {
			if (signal.aborted) {
				await runOnAbort();
				return finishWith({ kind: "aborted", by: "user" });
			}

			const derived = deriveHistory();
			const messagesForLlm: ContextMessage[] = [...derived];
			const transientNotes = [...state.stepNotices];
			if (retryContinuation) {
				transientNotes.push(
					getUiLocale() === "en"
						? "Continue directly from where your previous output was interrupted. Do not repeat already-emitted text."
						: "请紧接上文中断处继续输出，不要重复已经写出的内容。",
				);
			}
			if (retryOverflowNote) {
				transientNotes.push(retryOverflowNote);
				retryOverflowNote = undefined;
			}
			if (transientNotes.length > 0) {
				messagesForLlm.push({
					role: "user",
					content: [{ type: "text", text: transientNotes.join("\n\n") }],
					timestamp: Date.now(),
					details: { liyuanStepNotice: true },
				});
			}

			const attemptController = new AbortController();
			const forwardExternalAbort = () => attemptController.abort();
			if (signal.aborted) {
				attemptController.abort();
			} else {
				signal.addEventListener("abort", forwardExternalAbort, { once: true });
			}

			const baseHeaders = cleanHeaders(auth.headers);
			const streamOptions: Record<string, unknown> = {
				...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
				...(baseHeaders ? { headers: baseHeaders } : {}),
				...(thinkingLevel && thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
				sessionId: turnId,
				signal: attemptController.signal,
				...(onProviderHeaders
					? {
							transformHeaders: async (requestHeaders?: Record<string, string>) => {
								const next = { ...(requestHeaders ?? {}) };
								onProviderHeaders(next);
								return next;
							},
						}
					: {}),
				...(onProviderPayload
					? {
							onPayload: (payload: unknown) => {
								const replaced = onProviderPayload(payload);
								return replaced !== undefined ? replaced : payload;
							},
						}
					: {}),
			};

			let partialText = "";
			let partialThinking = "";
			let attemptMsg: AssistantMsgLike | null = null;
			let thrownError: string | undefined;
			type GuardAbortInfo =
				| { kind: "idle_timeout"; timeoutMs: number; afterContent: boolean }
				| { kind: "tool_args_overflow"; toolName: string; chars: number; limit: number };
			let guardAbort: GuardAbortInfo | undefined;

			try {
				const stream = await streamFn(
					model,
					{
						systemPrompt,
						messages: messagesForLlm,
						...(toolsForLlm.length > 0 ? { tools: toolsForLlm } : {}),
					} as { systemPrompt?: string; messages: unknown[] },
					streamOptions,
				);
				const iterator = (stream as AsyncIterable<StageStreamEvent>)[Symbol.asyncIterator]();
				let sawContentChunk = false;
				const toolStreamTrack = new Map<
					number,
					{ name: string; chars: number; startedAt: number; lastBeatAt: number; lastBeatChars: number }
				>();

				while (true) {
					if (signal.aborted) break;
					const waitMs = sawContentChunk ? streamIdleTimeoutMs : firstEventTimeoutMs;
					const step = await nextStreamEventWithTimeout(iterator, waitMs, signal);
					if (step.kind === "aborted") {
						try {
							void iterator.return?.()?.catch?.(() => {});
						} catch {
							// best-effort iterator teardown
						}
						break;
					}
					if (step.kind === "timeout") {
						guardAbort = { kind: "idle_timeout", timeoutMs: waitMs, afterContent: sawContentChunk };
						attemptController.abort();
						try {
							void iterator.return?.()?.catch?.(() => {});
						} catch {
							// best-effort iterator teardown
						}
						break;
					}
					if (step.result.done) break;
					const rawEv = step.result.value;
					events?.onStreamEvent?.(rawEv);

					if (rawEv.type === "text_delta" && rawEv.delta) {
						sawContentChunk = true;
						partialText += rawEv.delta;
						events?.onDelta?.("text", rawEv.delta);
					} else if (rawEv.type === "thinking_delta" && rawEv.delta) {
						sawContentChunk = true;
						partialThinking += rawEv.delta;
						events?.onDelta?.("thinking", rawEv.delta);
					} else if (rawEv.type === "toolcall_start" || rawEv.type === "toolcall_delta") {
						sawContentChunk = true;
						const idx = typeof rawEv.contentIndex === "number" ? rawEv.contentIndex : 0;
						const now = Date.now();
						let track = toolStreamTrack.get(idx);
						const resolvedName = resolveStreamToolName(rawEv, idx);
						if (!track) {
							track = { name: resolvedName, chars: 0, startedAt: now, lastBeatAt: 0, lastBeatChars: 0 };
							toolStreamTrack.set(idx, track);
						} else if (!track.name && resolvedName) {
							track.name = resolvedName;
						}
						if (typeof rawEv.delta === "string" && rawEv.delta.length > 0) {
							track.chars += rawEv.delta.length;
						}
						const isContentHeavy = CONTENT_HEAVY_TOOLS.has(track.name);
						const argLimit = isContentHeavy ? maxContentToolArgsChars : maxNonContentToolArgsChars;
						if (argLimit > 0 && track.chars > argLimit) {
							guardAbort = {
								kind: "tool_args_overflow",
								toolName: track.name || "tool",
								chars: track.chars,
								limit: argLimit,
							};
							attemptController.abort();
							try {
								void iterator.return?.()?.catch?.(() => {});
							} catch {
								// best-effort iterator teardown
							}
							break;
						}
						if (events?.onToolStreamProgress && track.name) {
							const shouldFirstBeat =
								track.lastBeatAt === 0 &&
								(track.chars >= TOOL_BEAT_FIRST_CHARS || now - track.startedAt >= TOOL_BEAT_FIRST_MS);
							const shouldNextBeat =
								track.lastBeatAt > 0 &&
								now - track.lastBeatAt >= TOOL_BEAT_INTERVAL_MS &&
								track.chars - track.lastBeatChars >= TOOL_BEAT_DELTA_CHARS;
							if (shouldFirstBeat || shouldNextBeat) {
								track.lastBeatAt = now;
								track.lastBeatChars = track.chars;
								events.onToolStreamProgress(track.name, track.chars);
							}
						}
					} else if (rawEv.type === "toolcall_end") {
						sawContentChunk = true;
					}
				}

				if (guardAbort || signal.aborted) {
					// 看门狗强切或用户外部中止：短竞速拿残值即可，绝不死等可能已挂死的底层 result()
					let resTimer: ReturnType<typeof setTimeout> | undefined;
					try {
						attemptMsg = await Promise.race([
							stream.result().catch(() => null),
							new Promise<null>((resolve) => {
								resTimer = setTimeout(() => resolve(null), 150);
							}),
						]);
					} finally {
						if (resTimer !== undefined) clearTimeout(resTimer);
					}
				} else {
					attemptMsg = await stream.result();
				}
			} catch (err) {
				thrownError = err instanceof Error ? err.message : String(err);
			} finally {
				signal.removeEventListener("abort", forwardExternalAbort);
			}

			// 1. 用户主动中止（区分外部取消与内部看门狗单跳中止）
			if (signal.aborted || (!guardAbort && attemptMsg?.stopReason === "aborted")) {
				const effectivePartial = partialText || textOfAssistant(attemptMsg);
				if (effectivePartial.trim().length > 0) {
					const partialRecord = buildPartialAssistantMessage(
						attemptMsg,
						effectivePartial,
						partialThinking,
						"aborted",
						model,
					);
					appendProcess(partialRecord);
					state.exchanges.push(partialRecord);
					finalMessage = partialRecord as unknown as AssistantMsgLike;
				} else {
					appendAttempt({
						requestId: turnId,
						turnStep: stepIndex,
						reason: "aborted",
						thinkingChars: partialThinking.length,
						timestamp: Date.now(),
					});
				}
				await runOnAbort();
				return finishWith({ kind: "aborted", by: "user" });
			}

			if (guardAbort) {
				guardAbortCount += 1;
				if (guardAbort.kind === "idle_timeout") {
					const sec = Math.max(1, Math.round(guardAbort.timeoutMs / 1000));
					thrownError = t("流式响应空闲超时（{sec}s 无新数据），已自动断开", { sec });
				} else {
					thrownError = t("工具「{name}」参数流异常膨胀（超过 {chars} 字符），已熔断中止", {
						name: guardAbort.toolName,
						chars: guardAbort.limit,
					});
					retryOverflowNote =
						getUiLocale() === "en"
							? `Your previous tool call "${guardAbort.toolName}" exceeded the safe argument size (${guardAbort.limit} chars) and was aborted. Keep tool arguments concise and well-structured, or split large updates into smaller steps.`
							: `上一跳调用工具「${guardAbort.toolName}」时参数长度异常超出安全上限（${guardAbort.limit} 字符）已被熔断。请显著精简工具参数字段、避免重复输出，或分步完成。`;
				}
			}

			// 2. 报错或异常抛出
			const isErrorResult = Boolean(guardAbort) || Boolean(thrownError) || !attemptMsg || attemptMsg.stopReason === "error";
			if (isErrorResult) {
				const errorMessage = thrownError || attemptMsg?.errorMessage || "provider error";
				const syntheticErr: AssistantMsgLike = attemptMsg && !guardAbort
					? attemptMsg
					: {
							role: "assistant",
							content: [],
							stopReason: "error",
							errorMessage,
						};
				const effectivePartial = partialText || textOfAssistant(attemptMsg);
				const hasPartial = effectivePartial.trim().length > 0;
				const cw = typeof model.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : undefined;
				const overflow = isContextOverflow(syntheticErr as never, cw);
				const retryable =
					!overflow &&
					attempt < maxRetriesPerStep &&
					(guardAbort
						? guardAbortCount <= maxGuardRetries
						: isRetryableAssistantError(syntheticErr as never) || hasPartial);

				if (hasPartial) {
					const cleanPartial = buildPartialAssistantMessage(
						attemptMsg,
						effectivePartial,
						partialThinking,
						"length",
						model,
					);
					appendProcess(cleanPartial);
					state.exchanges.push(cleanPartial);
					hadPartialInStep = true;
					lastPartialMessage = cleanPartial as unknown as AssistantMsgLike;
					finalMessage = lastPartialMessage;
					for (const plugin of plugins) {
						if (!plugin.onAssistantMessage) continue;
						await plugin.onAssistantMessage(
							lastPartialMessage,
							{
								stepIndex,
								text: effectivePartial,
								hasToolCalls: false,
								wasForcedReply,
								forcedWithdraw,
								isPartialContinuation: true,
							},
							state,
						);
					}
					retryContinuation = true;
				} else {
					appendAttempt({
						requestId: turnId,
						turnStep: stepIndex,
						reason: retryable ? "retry" : "error",
						errorMessage,
						thinkingChars: partialThinking.length,
						timestamp: Date.now(),
					});
				}

				if (retryable) {
					events?.onRetryReset?.({
						stepIndex,
						attempt: attempt + 1,
						hasSavedPartial: hadPartialInStep,
						errorMessage,
					});
					const delayMs = retryDelayFn(attempt);
					events?.onRetryStart?.(attempt + 1, maxRetriesPerStep, delayMs, errorMessage);
					const slept = await sleepAbortable(delayMs, signal);
					if (!slept) {
						await runOnAbort();
						return finishWith({ kind: "aborted", by: "user" });
					}
					continue;
				}

				finalMessage = hadPartialInStep && lastPartialMessage ? lastPartialMessage : syntheticErr;
				return finishWith({ kind: "error", message: errorMessage }, errorMessage);
			}

			// 3. 正常返回
			retryContinuation = false;
			stepAssistant = attemptMsg;
			break;
		}

		if (!stepAssistant) {
			return finishWith({ kind: "error", message: "step produced no assistant response" }, "step produced no assistant response");
		}

		const assistantText = textOfAssistant(stepAssistant);
		const toolCalls = toolCallsOfAssistant(stepAssistant);

		// 既无正文又无工具调用的空回复：首跳即空记入 attempt 日志，不污染主历史；若前跳已有过程则正常收口
		if (toolCalls.length === 0 && !assistantText.trim()) {
			if (state.exchanges.length === 0) {
				appendAttempt({
					requestId: turnId,
					turnStep: stepIndex,
					reason: "error",
					errorMessage: "empty-response",
					thinkingChars: 0,
					timestamp: Date.now(),
				});
			}
			finalMessage = stepAssistant;
			for (const plugin of plugins) {
				if (!plugin.onAssistantMessage) continue;
				await plugin.onAssistantMessage(
					stepAssistant,
					{
						stepIndex,
						text: "",
						hasToolCalls: false,
						wasForcedReply,
						forcedWithdraw,
						isPartialContinuation: false,
					},
					state,
				);
			}
			return finishWith(wasForcedReply ? { kind: "budget_forced_reply" } : { kind: "completed" });
		}

		// 正常落账本
		const clonedAssistant = structuredClone(stepAssistant) as unknown as ContextMessage;
		appendProcess(clonedAssistant);
		state.exchanges.push(clonedAssistant);
		finalMessage = stepAssistant;

		let concludeFromAssistant = false;
		for (const plugin of plugins) {
			if (!plugin.onAssistantMessage) continue;
			const decision = await plugin.onAssistantMessage(
				stepAssistant,
				{
					stepIndex,
					text: assistantText,
					hasToolCalls: toolCalls.length > 0,
					wasForcedReply,
					forcedWithdraw,
					isPartialContinuation: false,
				},
				state,
			);
			if (decision?.conclude) {
				concludeFromAssistant = true;
			}
		}

		// 无工具调用、插件指示收口、或撤除全部工具后仍幻觉调用 → 立即收口，不再执行或续轮
		if (toolCalls.length === 0 || concludeFromAssistant || (wasForcedReply && forcedWithdraw === "all")) {
			return finishWith(wasForcedReply ? { kind: "budget_forced_reply" } : { kind: "completed" });
		}

		// 执行本跳工具批次
		const batch = await executeToolBatch({
			rawCalls: toolCalls,
			toolMap,
			activeToolNames: activeToolSet,
			plugins,
			state,
			appendProcess,
			events,
			signal,
			maxParallelReadTools,
		});

		if (batch.additionalContexts.length > 0) {
			pendingAdditionalContexts.push(...batch.additionalContexts);
		}

		if (batch.aborted || signal.aborted) {
			await runOnAbort();
			return finishWith({ kind: "aborted", by: "user" });
		}

		if (batch.concludesTurn) {
			return finishWith({ kind: "concluded_by_tool", toolName: batch.concludedByTool ?? "tool" });
		}

		// 更新连续只读步数计数
		const nonBlocked = batch.outcomes.filter((o) => !o.blocked);
		const hasWriteOrInteractive = nonBlocked.some((o) => o.access !== "read");
		if (hasWriteOrInteractive) {
			state.consecutiveReadSteps = 0;
		} else if (batch.outcomes.length > 0 && batch.outcomes.every((o) => o.access === "read")) {
			state.consecutiveReadSteps++;
		}

		// 跳尾决策（插件优先）
		let decision: AfterStepDecision | undefined;
		for (const plugin of plugins) {
			if (!plugin.afterStep) continue;
			const d = await plugin.afterStep(
				{
					stepIndex,
					toolCalls: batch.outcomes,
					assistantText: contextText(stepAssistant.content),
				},
				state,
			);
			if (d && d.action !== "continue") {
				decision = d;
				break;
			}
		}

		if (decision?.action === "conclude") {
			return finishWith({ kind: "completed" });
		}
		if (decision?.action === "force_reply") {
			nextForceReply = {
				withdraw: decision.withdraw ?? "read",
				...(decision.notice ? { notice: decision.notice } : {}),
			};
		}
		if (stepIndex === maxTotalSteps - 1) {
			// 硬安全天花板：最后一跳必须撤全部工具（不被前置 withdraw:"read" 遮蔽），强制收尾开口
			const en = getUiLocale() === "en";
			nextForceReply = {
				withdraw: "all",
				notice: en
					? `[Session Loop] Reached the maximum step limit (${maxTotalSteps}). Tools are disabled for this final step; summarize current progress directly to the user.`
					: `【会话循环】本轮已达到最大步数上限（${maxTotalSteps} 步），最后一步已暂停全部工具；请直接向用户汇报当前进度与下一步建议。`,
			};
		}
	}

	return finishWith({ kind: "budget_forced_reply" });
}
