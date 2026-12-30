/**
 * 用户中止现场恢复与急停保护插件（docs/PLAN-LIYUAN-KERNEL.md §五·插件 3）。
 *
 * 1. onAbort：当本轮已执行过工具却尚未向用户产出文字回复时，落盘 liyuan-turn-aborted 事实条目，
 *    让下一轮模型明确知道“上一轮是被用户按停的”，彻底打破沉默狂调工具的上下文惯性；
 * 2. beforeStep：若紧邻上一轮处于中止态且本轮用户输入为简短质问/交互句，在首跳注入客观提醒
 *    （配合 read-budget 将首轮只读预算收紧为 1 跳）。
 */

import { contextText } from "../../conversation-mode.ts";
import { getUiLocale } from "../../i18n/index.ts";
import type { KernelPlugin, StepState, TurnAbortedRecord } from "../types.ts";
import { isShortInteractiveFollowup } from "./read-budget.ts";

export interface AbortRecoveryOptions {
	appendTurnAborted: (rec: TurnAbortedRecord) => void;
	isShortFollowup?: (userText: string) => boolean;
}

export function createAbortRecoveryPlugin(opts: AbortRecoveryOptions): KernelPlugin {
	const isShort = opts.isShortFollowup ?? isShortInteractiveFollowup;
	let abortedRecorded = false;

	return {
		name: "abort-recovery",

		beforeStep(state: StepState): void {
			if (!state.prevTurnAborted || state.stepIndex !== 1) return;
			if (!isShort(state.userText)) return;
			const en = getUiLocale() === "en";
			state.stepNotices.push(
				en
					? "[Session Loop] The previous turn was stopped by the user. Answer the user's current message directly first instead of silently running long tool chains."
					: "【会话循环】上一轮刚被用户手动中止，请优先直接回应用户当前的问题或要求，不要在未说明原因的情况下连续静默调用工具。",
			);
		},

		onAbort(state: StepState): void {
			if (abortedRecorded) return;
			abortedRecorded = true;

			const executedSet = new Set<string>();
			let hadPartialText = false;

			for (const msg of state.exchanges) {
				if (msg.role === "toolResult" && typeof msg.toolName === "string" && msg.toolName) {
					executedSet.add(msg.toolName);
				} else if (msg.role === "assistant" && contextText(msg.content).trim().length > 0) {
					hadPartialText = true;
				}
			}

			if (executedSet.size > 0 && !hadPartialText) {
				opts.appendTurnAborted({
					requestId: state.turnId,
					executedTools: [...executedSet].slice(0, 6),
					hadPartialText: false,
					timestamp: Date.now(),
				});
			}
		},
	};
}
