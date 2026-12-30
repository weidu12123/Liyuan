/**
 * 连续只读探索步数预算插件（docs/PLAN-LIYUAN-KERNEL.md §五·插件 1）。
 *
 * 当模型在单轮内连续多跳仅调用只读工具（access === "read"）而未产出结论或写操作时，
 * 到达预算上限后暂挂只读工具（withdraw: "read"），强制模型先基于已读内容向用户汇报；
 * 若收紧后再次无进展仍未开口，升级为 withdraw: "all" 物理确保开口。
 */

import { getUiLocale } from "../../i18n/index.ts";
import type { AfterStepDecision, KernelPlugin, StepState } from "../types.ts";

export interface ReadBudgetOptions {
	/** 单轮允许的连续纯只读探索步数上限（默认 4） */
	maxConsecutiveReadSteps?: number;
	/** 上一轮刚被用户中止且本轮为简短追问时的收紧上限（默认 1） */
	abortedFollowupMaxReadSteps?: number;
	/** 自定义判断是否属于“中止后的简短追问”（默认 <= 40 字且不含路径/代码块） */
	isShortFollowup?: (userText: string) => boolean;
}

export function isShortInteractiveFollowup(userText: string): boolean {
	const t = userText.trim();
	if (!t || t.length > 40) return false;
	if (t.includes("```") || /[\\/][\w.-]+\.\w+/.test(t)) return false;
	return true;
}

export function createReadBudgetPlugin(opts: ReadBudgetOptions = {}): KernelPlugin {
	const normalMax = Math.max(1, opts.maxConsecutiveReadSteps ?? 4);
	const tightMax = Math.max(1, opts.abortedFollowupMaxReadSteps ?? 1);
	const isShort = opts.isShortFollowup ?? isShortInteractiveFollowup;
	let forcedOnce = false;
	let pauseReadThisStep = false;

	return {
		name: "read-budget",
		beforeStep() {
			// 若上一跳刚触发 force_reply(withdraw: "read")，本跳也拦截混合工具（如 card_project）的只读动作
		},
		preTool(call) {
			if (pauseReadThisStep && (call.access === "read" || call.access === "interactive")) {
				const en = getUiLocale() === "en";
				return {
					action: "block",
					isError: false,
					reason: en
						? `Read-only and interactive tools (${call.name}) are paused in this step due to the consecutive read budget. Reply directly to the user or proceed with a write action.`
						: `本跳因达到连续只读上限已暂挂只读与询问操作（${call.name}），请先直接向用户汇报结论或进入下一步修改动作。`,
				};
			}
		},
		afterStep(outcome, state: StepState): AfterStepDecision | void {
			pauseReadThisStep = false;
			if (state.consecutiveReadSteps === 0) {
				forcedOnce = false;
				return;
			}
			const effectiveMax = state.prevTurnAborted && isShort(state.userText) ? tightMax : normalMax;
			if (state.consecutiveReadSteps < effectiveMax) return;

			const en = getUiLocale() === "en";
			// 若已经暂挂过只读工具但下一跳仍试图调用工具未开口，则升级为撤全部工具
			const allBlocked = outcome.toolCalls.length > 0 && outcome.toolCalls.every((c) => c.blocked);
			const withdraw: "read" | "all" = forcedOnce || allBlocked ? "all" : "read";
			forcedOnce = true;
			if (withdraw === "read") pauseReadThisStep = true;

			return {
				action: "force_reply",
				withdraw,
				notice: en
					? withdraw === "all"
						? `[Session Loop] Reached ${state.consecutiveReadSteps} consecutive read-only steps (limit: ${effectiveMax}). Tools are paused for this step; summarize your findings or next plan directly to the user.`
						: `[Session Loop] Reached ${state.consecutiveReadSteps} consecutive read-only steps (limit: ${effectiveMax}). Read-only and ask tools are paused for this step; if you are ready to make edits, call a write tool now, otherwise summarize your findings directly to the user and end this turn.`
					: withdraw === "all"
						? `【会话循环】本轮已连续执行 ${state.consecutiveReadSteps} 步纯只读查阅（上限 ${effectiveMax} 步），本跳已暂挂全部工具；请直接向用户汇报结论或下一步方案。`
						: `【会话循环】本轮已连续执行 ${state.consecutiveReadSteps} 步纯只读查阅（上限 ${effectiveMax} 步），本跳已暂挂只读与询问工具；若已查明问题可直接调用修改工具执行改动，否则请直接向用户汇报结论与下一步方案并结束本轮。`,
			};
		},
	};
}
