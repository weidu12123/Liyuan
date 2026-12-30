/**
 * 梨园通用讨论层压缩模块（写作 agent 模式消费）。
 *
 * 判据基于 `planDiscussionCompaction`（优先真实 prompt usage，无 usage 回落估算），
 * 摘要写入 `DISCUSSION_SUMMARY_TYPE`（`liyuan-discussion-summary`）自定义条目，
 * 并通过叶守卫保证分支切换期间不会污染错误叶位。
 */

import type { ConversationEntry } from "../conversation-mode.ts";
import { t } from "../i18n/index.ts";
import {
	buildDiscussionSummaryPrompt,
	DISCUSSION_SUMMARY_TYPE,
	discussionTokens,
	livePromptTokens,
	MANUAL_MIN_DISCUSSION_TOKENS,
	planDiscussionCompaction,
} from "../stage/discussion.ts";

export interface DiscussionCompactionSessionManager {
	getSessionId(): string;
	getLeafId(): string | null;
	getBranch(): unknown[];
	appendCustomEntry(customType: string, data?: unknown): string;
	flush(): void;
}

export type DiscussionCompactionOutcome =
	| { kind: "skipped"; reason: string }
	| { kind: "compacted"; summary: string; turns: number; chars: number; overrideTokens?: number }
	| { kind: "stale" }
	| { kind: "failed"; error: string };

export interface RunDiscussionCompactionOptions {
	contextWindow: number;
	sm: DiscussionCompactionSessionManager;
	summarize: (systemPrompt: string, userText: string) => Promise<string | { error: string }>;
	force?: boolean;
	minCoveredTokens?: number;
	excludeLegacyAuthoring?: boolean;
	onActivity?: (detail: string) => void;
	onCompaction?: (ev: { state: "start" | "end"; kind: "discussion"; ok?: boolean; detail: string }) => void;
	logPrefix?: string;
}

export async function runDiscussionCompaction(
	opts: RunDiscussionCompactionOptions,
): Promise<DiscussionCompactionOutcome> {
	const {
		contextWindow,
		sm,
		summarize,
		force,
		excludeLegacyAuthoring,
		onActivity,
		onCompaction,
		logPrefix = "[discussion-compact]",
	} = opts;
	if (!(contextWindow > 0)) return { kind: "skipped", reason: "no-window" };
	try {
		const branch = sm.getBranch() as ConversationEntry[];
		const plan = planDiscussionCompaction(branch, {
			contextWindow,
			...(excludeLegacyAuthoring ? { excludeLegacyAuthoring: true } : {}),
			...(force ? { force: true, minCoveredTokens: opts.minCoveredTokens ?? MANUAL_MIN_DISCUSSION_TOKENS } : {}),
		});
		if (!plan) return { kind: "skipped", reason: force ? "nothing-to-compact" : "not-due" };
		const leafBefore = sm.getLeafId();
		const startDetail = t("正在压缩讨论（{turns} 轮 · 约 {tokens} token）…", {
			turns: plan.turns,
			tokens: plan.tokensBefore,
		});
		onActivity?.(startDetail);
		onCompaction?.({ state: "start", kind: "discussion", detail: startDetail });
		const prompt = buildDiscussionSummaryPrompt({
			conversationText: plan.conversationText,
			...(plan.previousSummary ? { previousSummary: plan.previousSummary } : {}),
		});
		const resp = await summarize(prompt.systemPrompt, prompt.userText);
		if (typeof resp !== "string" || !resp.trim()) {
			const error = typeof resp === "string" ? t("摘要为空") : resp.error;
			console.error(`${logPrefix} 压缩跳过：${error}`);
			onCompaction?.({ state: "end", kind: "discussion", ok: false, detail: t("讨论压缩失败：{error}", { error }) });
			return { kind: "failed", error };
		}
		if (sm.getLeafId() !== leafBefore) {
			const staleMsg = t("讨论压缩已丢弃（期间切换了分支）");
			onActivity?.(staleMsg);
			onCompaction?.({ state: "end", kind: "discussion", ok: false, detail: staleMsg });
			return { kind: "stale" };
		}
		const summary = resp.trim();
		sm.appendCustomEntry(DISCUSSION_SUMMARY_TYPE, {
			summary,
			firstKeptEntryId: plan.firstKeptEntryId,
			tokensBefore: plan.tokensBefore,
			turns: plan.turns,
			chars: plan.conversationText.length,
		});
		sm.flush();

		const after = sm.getBranch() as ConversationEntry[];
		const histOpts = excludeLegacyAuthoring ? { excludeLegacyAuthoring: true } : undefined;
		const estAfter = discussionTokens(after, histOpts);
		const real = livePromptTokens(after, histOpts);
		const overrideTokens =
			real && plan.estimatedTokens > 0 && estAfter < plan.estimatedTokens
				? Math.max(1, Math.round(real * (estAfter / plan.estimatedTokens)))
				: undefined;

		const doneDetail = t("讨论已压缩：{turns} 轮 → 摘要 {summaryChars} 字", {
			turns: plan.turns,
			summaryChars: summary.length,
		});
		onActivity?.(doneDetail);
		onCompaction?.({ state: "end", kind: "discussion", ok: true, detail: doneDetail });
		return {
			kind: "compacted",
			summary,
			turns: plan.turns,
			chars: plan.conversationText.length,
			...(overrideTokens !== undefined ? { overrideTokens } : {}),
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(`${logPrefix} 压缩异常：${msg}`);
		onCompaction?.({ state: "end", kind: "discussion", ok: false, detail: t("讨论压缩异常：{msg}", { msg }) });
		return { kind: "failed", error: msg };
	}
}
