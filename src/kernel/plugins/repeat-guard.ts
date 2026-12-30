/**
 * 同行同参重复调用熔断插件（docs/PLAN-LIYUAN-KERNEL.md §五·插件 2）。
 *
 * 双轨防护：
 * 1. 只读工具（access === "read"）：基于深键排序的规范化参数精确判等；同一未修改资源的
 *    第 2 次完全同参重读直接在 preTool 短路拦截（不浪费 IO 与上下文），一旦任意写工具执行成功
 *    立即清空只读缓存，避免误伤「改后再读」。同一轮连撞 3 次熔断升级为强制开口。
 * 2. 非只读/被拒工具连续死磕（借鉴 dsh repeat-tool-reminder）：在 postTool 计数完全相同的连续调用，
 *    第 3 次附轻量事实提醒，第 5 次升级为撤全部工具强迫开口。
 */

import { getUiLocale } from "../../i18n/index.ts";
import type {
	AfterStepDecision,
	KernelPlugin,
	KernelToolCall,
	KernelToolResult,
	PostToolDecision,
	PreToolDecision,
	StepState,
} from "../types.ts";

function sortJsonValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortJsonValue);
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			if (record[key] !== undefined) sorted[key] = sortJsonValue(record[key]);
		}
		return sorted;
	}
	return value;
}

/** 规范化工具参数字符串（深键排序 + JSON.stringify），确保参数键序不同仍判定为同参 */
export function canonicalToolArgs(input: Record<string, unknown>): string {
	return JSON.stringify(sortJsonValue(input));
}

export function toolCallKey(name: string, input: Record<string, unknown>): string {
	return `${name}::${canonicalToolArgs(input)}`;
}

/**
 * 可选跨轮共享的只读指纹仓（保留最近 N 轮内未修改的成功只读调用，联动阶段一 24k 未决保留）。
 * 在单次 Turn 内可不传（每次独立新建）；跨轮复用时传入同一个实例即可。
 */
export class ReadFingerprintCache {
	readonly #entries = new Map<string, { turnSeq: number; stamp?: string }>();
	#turnSeq = 0;
	readonly #maxTurnAge: number;

	constructor(maxTurnAge = 2) {
		this.#maxTurnAge = Math.max(0, maxTurnAge);
	}

	beginTurn(): void {
		this.#turnSeq++;
		for (const [k, v] of this.#entries) {
			if (this.#turnSeq - v.turnSeq > this.#maxTurnAge) {
				this.#entries.delete(k);
			}
		}
	}

	has(key: string, currentStamp?: string): boolean {
		const hit = this.#entries.get(key);
		if (!hit) return false;
		if (currentStamp !== undefined && hit.stamp !== currentStamp) {
			this.#entries.delete(key);
			return false;
		}
		return true;
	}

	record(key: string, stamp?: string): void {
		this.#entries.set(key, { turnSeq: this.#turnSeq, ...(stamp !== undefined ? { stamp } : {}) });
	}

	clear(): void {
		this.#entries.clear();
	}

	get size(): number {
		return this.#entries.size;
	}
}

export interface RepeatGuardOptions {
	/** 跨轮只读指纹缓存（省略则仅在本轮内生效） */
	readCache?: ReadFingerprintCache;
	/** 可选外部资源指纹探针（如磁盘 mtime:size），用户手改或写作 Agent 修改文件后自动击穿跨轮只读缓存 */
	getResourceStamp?: (call: KernelToolCall) => string | undefined;
	/** 单轮内连续撞到只读重复熔断多少次后升级强迫开口（默认 3） */
	duplicateReadForceReplyThreshold?: number;
	/** 连续重复死磕同一非只读/被拒调用的提醒与停手阈值（默认 [3, 5]） */
	repeatHammerThresholds?: [number, number];
}

export function createRepeatGuardPlugin(opts: RepeatGuardOptions = {}): KernelPlugin {
	const readCache = opts.readCache ?? new ReadFingerprintCache(0);
	const dupReadLimit = Math.max(2, opts.duplicateReadForceReplyThreshold ?? 3);
	const [softHammer, hardHammer] = opts.repeatHammerThresholds ?? [3, 5];

	let dupReadHitsInTurn = 0;
	let consecutiveKey = "";
	let consecutiveCount = 0;
	let needForceReplyAll = false;

	return {
		name: "repeat-guard",

		preTool(call: KernelToolCall): PreToolDecision | void {
			if (call.access !== "read") return;
			const key = toolCallKey(call.name, call.input);
			const stamp = opts.getResourceStamp?.(call);
			if (!readCache.has(key, stamp)) return;

			dupReadHitsInTurn++;
			const en = getUiLocale() === "en";
			return {
				action: "block",
				isError: false,
				reason: en
					? `This exact resource slice (${call.name}) was already read earlier and has not been modified since. Continue or reply directly using the content already in context.`
					: `该资源（${call.name}）的同一区段已在前文完整读取且期间未被修改，无需重复读取。请直接基于上下文中已有内容继续处理或回复用户。`,
			};
		},

		postTool(call: KernelToolCall, result: KernelToolResult): PostToolDecision | void {
			const key = toolCallKey(call.name, call.input);

			// 任意写工具成功执行 → 清空只读缓存（文件可能已改动，修改后再读完全合法）
			if (call.access === "write" && !result.isError) {
				readCache.clear();
			} else if (call.access === "read" && !result.isError) {
				const stamp = opts.getResourceStamp?.(call);
				if (!readCache.has(key, stamp)) readCache.record(key, stamp);
			}

			// 连续完全相同调用死磕计数（含被拒/报错的工具）
			if (consecutiveKey === key) {
				consecutiveCount++;
			} else {
				consecutiveKey = key;
				consecutiveCount = 1;
			}

			if (consecutiveCount === softHammer || consecutiveCount >= hardHammer) {
				if (consecutiveCount >= hardHammer) {
					needForceReplyAll = true;
				}
				const en = getUiLocale() === "en";
				const preview = canonicalToolArgs(call.input).slice(0, 240);
				return {
					additionalContext: en
						? `[Session Loop] Repeated identical tool call detected (${call.name} × ${consecutiveCount}, args=${preview}). Stop repeating the same call; change approach or explain the blocker directly to the user.`
						: `【会话循环】检测到连续 ${consecutiveCount} 次完全相同的工具调用（${call.name}，参数=${preview}）。请停止重复同一调用，改用其他方式或直接向用户说明当前阻塞点。`,
				};
			}
		},

		afterStep(_outcome, _state: StepState): AfterStepDecision | void {
			const en = getUiLocale() === "en";
			if (needForceReplyAll) {
				needForceReplyAll = false;
				return {
					action: "force_reply",
					withdraw: "all",
					notice: en
						? "[Session Loop] Repeated tool calls hit the circuit breaker. Tools are paused for this step; explain the situation directly to the user."
						: "【会话循环】连续重复调用触发熔断，本跳已暂挂工具；请直接向用户说明情况与阻塞原因。",
				};
			}
			if (dupReadHitsInTurn >= dupReadLimit) {
				dupReadHitsInTurn = 0;
				return {
					action: "force_reply",
					withdraw: "read",
					notice: en
						? "[Session Loop] Multiple duplicate read attempts were blocked in this turn. Read tools are paused for this step; answer or proceed using the content already in context."
						: "【会话循环】本轮多次触发同参重复读取拦截，本跳已暂挂只读工具；请直接基于已有上文作答或推进任务。",
				};
			}
		},
	};
}
