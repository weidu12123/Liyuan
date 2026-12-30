/**
 * 梨园内核统一工具执行管线（docs/PLAN-LIYUAN-KERNEL.md §4.3）。
 *
 * - 只读工具（access === "read"）组成有界并发池（默认上限 4）；
 * - 写工具与交互工具（access === "write" | "interactive"）作为独占屏障串行执行；
 * - 无论并发顺序如何，落盘与回喂严格保持模型调用的原始顺序；
 * - 中途 Abort 时，自动为所有未分发/被中断的工具补齐配对的合成取消回执。
 */

import type { ContextMessage } from "../conversation-mode.ts";
import { getUiLocale } from "../i18n/index.ts";
import { CARRIER_TOOL_NAME } from "../stage/provider-relay.ts";
import { createCarrierKernelTool } from "./native-tools.ts";
import type {
	KernelEvents,
	KernelPlugin,
	KernelToolCall,
	KernelToolDef,
	KernelToolResult,
	StepState,
	StepToolOutcome,
} from "./types.ts";

export interface RawToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	arguments?: Record<string, unknown>;
}

export interface ToolBatchOutcome {
	outcomes: StepToolOutcome[];
	concludesTurn: boolean;
	concludedByTool?: string;
	additionalContexts: string[];
	aborted: boolean;
}

interface SettledCall {
	call: KernelToolCall;
	result: KernelToolResult;
	blocked: boolean;
	concludesTurn: boolean;
	additionalContexts: string[];
}

function makeToolResultMessage(call: KernelToolCall, result: KernelToolResult): ContextMessage {
	const details =
		result.details && typeof result.details === "object" && !Array.isArray(result.details)
			? (result.details as Record<string, unknown>)
			: undefined;
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: result.content.length > 0 ? result.content : [{ type: "text", text: "(empty)" }],
		...(details ? { details } : {}),
		isError: result.isError === true,
		timestamp: Date.now(),
	};
}

function abortedBeforeDispatchResult(): KernelToolResult {
	return {
		content: [{ type: "text", text: "Error: tool call aborted before dispatch." }],
		isError: true,
	};
}

function abortedDuringExecutionResult(): KernelToolResult {
	return {
		content: [{ type: "text", text: "Error: tool execution aborted by user." }],
		isError: true,
	};
}

async function runSingleToolCall(
	call: KernelToolCall,
	toolDef: KernelToolDef | undefined,
	plugins: readonly KernelPlugin[],
	state: StepState,
	signal: AbortSignal,
	events?: KernelEvents,
): Promise<SettledCall> {
	events?.onToolStart?.(call.name, call.input);

	let blocked = false;
	let concludesTurn = false;
	const additionalContexts: string[] = [];
	let result: KernelToolResult;

	const effectiveToolDef = toolDef ?? (call.name === CARRIER_TOOL_NAME ? createCarrierKernelTool() : undefined);

	if (!effectiveToolDef) {
		blocked = true;
		const en = getUiLocale() === "en";
		result = {
			content: [
				{
					type: "text",
					text: en
						? `Tool "${call.name}" is not available in the current step.`
						: `工具「${call.name}」在当前步骤不可用。`,
				},
			],
			isError: true,
		};
	} else {
		// 1. preTool 串行检查，首个 block 立即短路
		let blockReason: string | undefined;
		let blockIsError = true;
		for (const plugin of plugins) {
			if (!plugin.preTool) continue;
			const decision = await plugin.preTool(call, state);
			if (decision && decision.action === "block") {
				blocked = true;
				blockReason = decision.reason ?? (getUiLocale() === "en" ? "Tool call blocked." : "工具调用已被拦截。");
				blockIsError = decision.isError !== false;
				if (decision.concludesTurn) concludesTurn = true;
				break;
			}
		}

		if (blocked) {
			result = {
				content: [{ type: "text", text: blockReason! }],
				isError: blockIsError,
				...(concludesTurn ? { concludesTurn: true } : {}),
			};
		} else if (signal.aborted) {
			result = abortedBeforeDispatchResult();
		} else {
			// 2. 执行工具本体
			try {
				result = await effectiveToolDef.execute(call.id, call.input, signal);
				if (result.concludesTurn) concludesTurn = true;
				if (result.additionalContext?.trim()) additionalContexts.push(result.additionalContext.trim());
			} catch (err) {
				if (signal.aborted) {
					result = abortedDuringExecutionResult();
				} else {
					const msg = err instanceof Error ? err.message : String(err);
					result = {
						content: [{ type: "text", text: `Error: ${msg}` }],
						isError: true,
					};
				}
			}
		}
	}

	// 3. postTool：即使被 block 也经过，便于 repeat-guard 统计重复死磕
	for (const plugin of plugins) {
		if (!plugin.postTool) continue;
		try {
			const post = await plugin.postTool(call, result, state);
			if (!post) continue;
			if (post.content) result = { ...result, content: post.content };
			if (post.isError !== undefined) result = { ...result, isError: post.isError };
			if (post.concludesTurn) {
				concludesTurn = true;
				result = { ...result, concludesTurn: true };
			}
			if (post.additionalContext?.trim()) additionalContexts.push(post.additionalContext.trim());
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			result = {
				content: [{ type: "text", text: `Error in postTool(${plugin.name}): ${msg}` }],
				isError: true,
			};
		}
	}

	return { call, result, blocked, concludesTurn, additionalContexts };
}

/** 有界并发执行只读工具组，返回与输入严格同序的结算数组（同批完全相同的只读调用合并执行，避免穿透去重缓存） */
async function runConcurrentReadGroup(
	group: Array<{ call: KernelToolCall; toolDef: KernelToolDef | undefined }>,
	maxParallel: number,
	plugins: readonly KernelPlugin[],
	state: StepState,
	signal: AbortSignal,
	events?: KernelEvents,
): Promise<SettledCall[]> {
	const results = new Array<SettledCall>(group.length);
	const inflightBySig = new Map<string, Promise<SettledCall>>();
	let cursor = 0;

	const callSignature = (call: KernelToolCall): string => {
		try {
			const keys = Object.keys(call.input ?? {}).sort();
			const norm: Record<string, unknown> = {};
			for (const k of keys) norm[k] = call.input[k];
			return `${call.name}:${JSON.stringify(norm)}`;
		} catch {
			return `${call.name}:${call.id}`;
		}
	};

	const worker = async (): Promise<void> => {
		while (true) {
			const idx = cursor++;
			if (idx >= group.length) return;
			const item = group[idx]!;
			if (signal.aborted) {
				results[idx] = {
					call: item.call,
					result: abortedBeforeDispatchResult(),
					blocked: false,
					concludesTurn: false,
					additionalContexts: [],
				};
				continue;
			}
			const sig = callSignature(item.call);
			const existing = inflightBySig.get(sig);
			if (existing) {
				const primary = await existing;
				results[idx] = { ...primary, call: item.call };
				continue;
			}
			const p = runSingleToolCall(item.call, item.toolDef, plugins, state, signal, events);
			inflightBySig.set(sig, p);
			results[idx] = await p;
		}
	};

	const concurrency = Math.max(1, Math.min(maxParallel, group.length));
	await Promise.all(Array.from({ length: concurrency }, () => worker()));
	return results;
}

export async function executeToolBatch(opts: {
	rawCalls: RawToolCallBlock[];
	toolMap: ReadonlyMap<string, KernelToolDef>;
	activeToolNames: ReadonlySet<string>;
	plugins: readonly KernelPlugin[];
	state: StepState;
	appendProcess: (msg: ContextMessage) => void;
	events?: KernelEvents;
	signal: AbortSignal;
	maxParallelReadTools?: number;
}): Promise<ToolBatchOutcome> {
	const {
		rawCalls,
		toolMap,
		activeToolNames,
		plugins,
		state,
		appendProcess,
		events,
		signal,
		maxParallelReadTools = 4,
	} = opts;

	const planned = rawCalls.map((raw) => {
		const def = activeToolNames.has(raw.name) ? toolMap.get(raw.name) : undefined;
		const input = raw.arguments && typeof raw.arguments === "object" ? { ...raw.arguments } : {};
		const call: KernelToolCall = {
			id: raw.id,
			name: raw.name,
			input,
			access: def ? (def.classifyAccess ? def.classifyAccess(input) : def.access) : "write",
		};
		return { call, toolDef: def };
	});

	const outcomes: StepToolOutcome[] = [];
	const additionalContexts: string[] = [];
	let concludesTurn = false;
	let concludedByTool: string | undefined;
	let aborted = false;

	const commitSettled = (settled: SettledCall): void => {
		const msg = makeToolResultMessage(settled.call, settled.result);
		appendProcess(msg);
		state.exchanges.push(msg);
		events?.onToolEnd?.(settled.call.name, settled.result, settled.result.isError === true, settled.call.input);
		outcomes.push({
			id: settled.call.id,
			name: settled.call.name,
			access: settled.call.access,
			blocked: settled.blocked,
			isError: settled.result.isError === true,
		});
		if (settled.concludesTurn && !concludesTurn) {
			concludesTurn = true;
			concludedByTool = settled.call.name;
		}
		for (const ctx of settled.additionalContexts) {
			additionalContexts.push(ctx);
		}
	};

	let i = 0;
	while (i < planned.length) {
		if (signal.aborted) {
			aborted = true;
			for (let j = i; j < planned.length; j++) {
				const item = planned[j]!;
				commitSettled({
					call: item.call,
					result: abortedBeforeDispatchResult(),
					blocked: false,
					concludesTurn: false,
					additionalContexts: [],
				});
			}
			break;
		}

		const cur = planned[i]!;
		if (cur.call.access === "read" && cur.toolDef) {
			// 收集连续只读组，并发执行但按原序提交
			let end = i + 1;
			while (end < planned.length && planned[end]!.call.access === "read" && planned[end]!.toolDef) {
				end++;
			}
			const group = planned.slice(i, end);
			const settledGroup = await runConcurrentReadGroup(
				group,
				maxParallelReadTools,
				plugins,
				state,
				signal,
				events,
			);
			for (const settled of settledGroup) {
				commitSettled(settled);
			}
			if (signal.aborted) aborted = true;
			i = end;
		} else {
			// 写 / 交互 / 不可用工具：独占屏障串行执行
			const settled = await runSingleToolCall(cur.call, cur.toolDef, plugins, state, signal, events);
			commitSettled(settled);
			if (signal.aborted) aborted = true;
			i++;
		}
	}

	return {
		outcomes,
		concludesTurn,
		...(concludedByTool ? { concludedByTool } : {}),
		additionalContexts,
		aborted,
	};
}
