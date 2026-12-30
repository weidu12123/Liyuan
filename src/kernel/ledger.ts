/**
 * 梨园内核账本协议与安全投影辅助（docs/PLAN-LIYUAN-KERNEL.md §4.1）。
 *
 * 严格区分「进入模型视野的事实」与「仅供日志排查的失败/空取消尝试」，
 * 并在投影层兜底修复崩溃遗留的未闭合工具调用对。
 */

import { contextText, type ContextMessage, type ConversationEntry } from "../conversation-mode.ts";
import { getUiLocale } from "../i18n/index.ts";
import type { TurnAbortedRecord } from "./types.ts";

/** 纯日志尝试条目（失败、重试、零字取消）：落盘可排查，绝不进入模型派生历史 */
export const KERNEL_ATTEMPT_TYPE = "liyuan-attempt";

/** 显式用户中止事实条目：在执行过工具却未产出文字回复时落盘，阻断次轮沉默重读惯性 */
export const KERNEL_TURN_ABORTED_TYPE = "liyuan-turn-aborted";

/** 判断一条 assistant 消息是否为「无正文、无工具调用的失败/取消空壳」 */
export function isEmptyFailedAssistant(msg: ContextMessage | undefined): boolean {
	if (!msg || msg.role !== "assistant") return false;
	const stop = typeof msg.stopReason === "string" ? msg.stopReason : "";
	if (stop !== "aborted" && stop !== "error") return false;
	if (contextText(msg.content).trim().length > 0) return false;
	if (Array.isArray(msg.content)) {
		const hasToolCall = (msg.content as Array<{ type?: string }>).some((b) => b?.type === "toolCall");
		if (hasToolCall) return false;
	}
	return true;
}

/** 将 liyuan-turn-aborted 事实格式化为客观的 user-role 上下文消息 */
export function formatTurnAbortedMessage(rec: TurnAbortedRecord, locale = getUiLocale()): ContextMessage {
	const tools = rec.executedTools.filter(Boolean).slice(0, 6);
	const list = tools.length > 0 ? tools.join(", ") : locale === "en" ? "tools" : "工具";
	const text = locale === "en"
		? `[System Record] The previous turn was manually stopped by the user after tool calls (${list}) before any text reply was delivered. Respond directly to the user's next message first instead of silently re-reading files.`
		: `【系统记录】上一轮在调用工具（${list}）后被用户手动中止，助手尚未给出文字回复。请先直接回应用户接下来的输入，勿在未说明原因的情况下继续静默重复读取。`;
	return {
		role: "user",
		content: [{ type: "text", text }],
		timestamp: rec.timestamp || 0,
		details: { liyuanTurnAbortedNotice: true },
	};
}

/**
 * 检查当前分支中「紧邻上一轮」是否处于用户中止且未收尾状态。
 * currentUserId：若当前轮的 user 消息已经落盘，跳过它之后再看上一轮。
 */
export function hasPrevTurnAborted(branch: ConversationEntry[], currentUserId?: string): boolean {
	let seenCurrentUser = !currentUserId;
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (!e) continue;
		if (!seenCurrentUser) {
			if (e.id === currentUserId) seenCurrentUser = true;
			continue;
		}
		if (e.type === "custom" && e.customType === KERNEL_TURN_ABORTED_TYPE) {
			const d = e.data as Partial<TurnAbortedRecord> | undefined;
			return Boolean(d && Array.isArray(d.executedTools) && d.executedTools.length > 0 && !d.hadPartialText);
		}
		if (e.type === "message" && e.message) {
			const m = e.message as ContextMessage;
			if (m.role === "assistant") {
				const stop = typeof m.stopReason === "string" ? m.stopReason : "";
				if (stop === "aborted") return true;
				if (contextText(m.content).trim().length > 0) return false;
			}
			if (m.role === "user") {
				return false;
			}
		}
	}
	return false;
}

/**
 * 修复历史消息流中「有 toolCall 但缺失配对 toolResult」的断口（如进程硬崩遗留）。
 * 纯函数，不修改输入数组；若已完全配对则原样返回浅拷贝。
 */
export function repairUnclosedToolCalls(messages: ContextMessage[]): ContextMessage[] {
	const out: ContextMessage[] = [];
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i]!;
		out.push(m);
		if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
		const calls = (m.content as Array<{ type?: string; id?: string; name?: string }>).filter(
			(b) => b?.type === "toolCall" && typeof b.id === "string" && b.id.length > 0,
		);
		if (calls.length === 0) continue;

		// 收集紧跟在这条 assistant 后面的 toolResult 集合
		const answered = new Set<string>();
		let j = i + 1;
		while (j < messages.length && messages[j]?.role === "toolResult") {
			const tr = messages[j]!;
			if (typeof tr.toolCallId === "string") answered.add(tr.toolCallId);
			out.push(tr);
			j++;
		}
		// 对缺失结果的 call 补齐合成错误回执，确保上游协议合法
		for (const call of calls) {
			if (answered.has(call.id!)) continue;
			out.push({
				role: "toolResult",
				toolCallId: call.id!,
				toolName: call.name ?? "tool",
				content: [{ type: "text", text: "Error: tool execution was interrupted before completion." }],
				isError: true,
				timestamp: typeof m.timestamp === "number" ? m.timestamp : 0,
			});
		}
		i = j - 1;
	}
	return out;
}
