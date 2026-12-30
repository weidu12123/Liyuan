import assert from "node:assert/strict";
import { test } from "node:test";

import { runLiyuanKernelTurn } from "../src/kernel/loop.ts";
import { createReadBudgetPlugin } from "../src/kernel/plugins/read-budget.ts";
import { canonicalToolArgs, createRepeatGuardPlugin, ReadFingerprintCache } from "../src/kernel/plugins/repeat-guard.ts";
import { createAbortRecoveryPlugin } from "../src/kernel/plugins/abort-recovery.ts";
import type { KernelPlugin, KernelToolDef, TurnAbortedRecord } from "../src/kernel/types.ts";
import type { ContextMessage } from "../src/conversation-mode.ts";
import type { AssistantMsgLike, StageStreamEvent, StageStreamFn } from "../src/stage/engine.ts";

function makeFakeStream(events: StageStreamEvent[], finalMsg: AssistantMsgLike): ReturnType<StageStreamFn> {
	return {
		async *[Symbol.asyncIterator]() {
			for (const ev of events) yield ev;
		},
		async result() {
			return finalMsg;
		},
	};
}

function makeAssistant(content: AssistantMsgLike["content"], stopReason = "stop"): AssistantMsgLike {
	return { role: "assistant", content, stopReason, timestamp: Date.now() };
}

const dummyModel = { id: "fake-model", provider: "fake", api: "openai-completions", contextWindow: 128000 };

test("刀2-1：连续 4 跳纯只读触发 read-budget，第 5 跳撤除只读工具强迫开口", async () => {
	const processEntries: ContextMessage[] = [];
	const toolSetsPerStep: string[][] = [];
	let step = 0;

	const streamFn: StageStreamFn = (_model, context) => {
		step++;
		const toolNames = ((context as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
		toolSetsPerStep.push(toolNames);
		if (step <= 4) {
			return makeFakeStream(
				[],
				makeAssistant([{ type: "toolCall", id: `r${step}`, name: "read", arguments: { path: `file${step}.md` } } as never]),
			);
		}
		return makeFakeStream(
			[{ type: "text_delta", delta: "已读完 4 份，现向你汇报方案。" }],
			makeAssistant([{ type: "text", text: "已读完 4 份，现向你汇报方案。" }]),
		);
	};

	const tools: KernelToolDef[] = [
		{
			name: "read",
			description: "read",
			parameters: { type: "object", properties: {} },
			access: "read",
			async execute(_id, input) {
				return { content: [{ type: "text", text: `ok:${String(input.path)}` }] };
			},
		},
		{
			name: "write",
			description: "write",
			parameters: { type: "object", properties: {} },
			access: "write",
			async execute() {
				return { content: [{ type: "text", text: "written" }] };
			},
		},
	];

	const outcome = await runLiyuanKernelTurn({
		turnId: "p1",
		userText: "检查整个工程",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		streamFn,
		tools,
		plugins: [createReadBudgetPlugin({ maxConsecutiveReadSteps: 4 })],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "检查整个工程" }] }, ...processEntries],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: () => {},
		appendTurnAborted: () => {},
		signal: new AbortController().signal,
	});

	assert.equal(outcome.reason.kind, "budget_forced_reply");
	assert.equal(outcome.steps, 5);
	assert.deepEqual(toolSetsPerStep[0], ["read", "write"]);
	assert.deepEqual(toolSetsPerStep[3], ["read", "write"]);
	assert.deepEqual(toolSetsPerStep[4], ["write"], "第 5 跳必须撤除只读工具 read，仅保留非只读工具");
});

test("刀2-2：同行同参重读第 2 次直接短路拦截；一旦写文件成功则清空缓存允许重读", async () => {
	assert.equal(
		canonicalToolArgs({ limit: 200, offset: 1, nested: { b: 2, a: 1 } }),
		canonicalToolArgs({ nested: { a: 1, b: 2 }, offset: 1, limit: 200 }),
	);

	const processEntries: ContextMessage[] = [];
	let readExecCount = 0;
	let step = 0;

	const streamFn: StageStreamFn = () => {
		step++;
		if (step === 1) {
			return makeFakeStream(
				[],
				makeAssistant([{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.md", offset: 1, limit: 200 } } as never]),
			);
		}
		if (step === 2) {
			// 参数键序不同但完全同参 → 应被 repeat-guard 直接短路拦截
			return makeFakeStream(
				[],
				makeAssistant([{ type: "toolCall", id: "c2", name: "read", arguments: { limit: 200, path: "a.md", offset: 1 } } as never]),
			);
		}
		if (step === 3) {
			// 写文件成功后应清空只读缓存
			return makeFakeStream(
				[],
				makeAssistant([{ type: "toolCall", id: "c3", name: "edit", arguments: { path: "a.md" } } as never]),
			);
		}
		if (step === 4) {
			// 写后再读同一区段必须放行
			return makeFakeStream(
				[],
				makeAssistant([{ type: "toolCall", id: "c4", name: "read", arguments: { path: "a.md", offset: 1, limit: 200 } } as never]),
			);
		}
		return makeFakeStream([], makeAssistant([{ type: "text", text: "改好了" }]));
	};

	const tools: KernelToolDef[] = [
		{
			name: "read",
			description: "read",
			parameters: { type: "object", properties: {} },
			access: "read",
			async execute() {
				readExecCount++;
				return { content: [{ type: "text", text: `v${readExecCount}` }] };
			},
		},
		{
			name: "edit",
			description: "edit",
			parameters: { type: "object", properties: {} },
			access: "write",
			async execute() {
				return { content: [{ type: "text", text: "edited" }] };
			},
		},
	];

	const outcome = await runLiyuanKernelTurn({
		turnId: "p2",
		userText: "改一下 a.md",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		streamFn,
		tools,
		plugins: [createRepeatGuardPlugin()],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "改一下 a.md" }] }, ...processEntries],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: () => {},
		appendTurnAborted: () => {},
		signal: new AbortController().signal,
	});

	assert.equal(outcome.reason.kind, "completed");
	assert.equal(readExecCount, 2, "第 2 次同参重读应被短路，只真正执行第 1 次与 edit 后的第 4 次");
	const tr2 = processEntries.find((m) => m.role === "toolResult" && m.toolCallId === "c2");
	assert.ok(tr2);
	assert.equal(tr2!.isError, false, "只读重复熔断不标为环境故障 isError");
	assert.match(JSON.stringify(tr2!.content), /无需重复读取|already read/);
});

test("刀2-3：模型连续死磕被沙箱拒绝的 bash 命令，第 3 次提醒、第 5 次撤全部工具强迫开口", async () => {
	const processEntries: ContextMessage[] = [];
	const toolCountsPerStep: number[] = [];
	const seenNotices: string[] = [];
	let step = 0;

	const streamFn: StageStreamFn = (_model, context) => {
		step++;
		toolCountsPerStep.push(((context as { tools?: unknown[] }).tools ?? []).length);
		const lastMsg = (context.messages as ContextMessage[]).at(-1);
		if (lastMsg?.details?.liyuanStepNotice) {
			seenNotices.push(JSON.stringify(lastMsg.content));
		}
		if (step <= 5) {
			return makeFakeStream(
				[],
				makeAssistant([{ type: "toolCall", id: `b${step}`, name: "bash", arguments: { command: "rm -rf ." } } as never]),
			);
		}
		return makeFakeStream([], makeAssistant([{ type: "text", text: "该命令被禁止，我改用其他方案。" }]));
	};

	const denyAllBash: KernelPlugin = {
		name: "sandbox-mock",
		preTool(call) {
			if (call.name === "bash") return { action: "block", reason: "已拦截：rm -rf 属不可恢复操作", isError: true };
		},
	};

	const tools: KernelToolDef[] = [
		{
			name: "bash",
			description: "bash",
			parameters: { type: "object", properties: {} },
			access: "write",
			async execute() {
				throw new Error("should never run");
			},
		},
	];

	const outcome = await runLiyuanKernelTurn({
		turnId: "p3",
		userText: "清理目录",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		streamFn,
		tools,
		plugins: [denyAllBash, createRepeatGuardPlugin({ repeatHammerThresholds: [3, 5] })],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "清理目录" }] }, ...processEntries],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: () => {},
		appendTurnAborted: () => {},
		signal: new AbortController().signal,
	});

	assert.equal(outcome.reason.kind, "budget_forced_reply");
	assert.equal(outcome.steps, 6);
	assert.equal(toolCountsPerStep[5], 0, "第 5 次死磕后，第 6 跳必须撤除全部工具强迫开口");
	assert.ok(seenNotices.some((s) => s.includes("连续 3 次")), "第 3 次后必须收到轻量提醒");
	assert.ok(seenNotices.some((s) => s.includes("触发熔断")), "第 5 次后必须收到熔断强迫开口提示");
});

test("刀2-4：Abort 写入 liyuan-turn-aborted，且次轮简短质问自动收紧只读预算为 1 跳 + 跨轮保留只读缓存", async () => {
	const sharedCache = new ReadFingerprintCache(2);
	const aborts: TurnAbortedRecord[] = [];
	const ac1 = new AbortController();
	const turn1Process: ContextMessage[] = [];
	let step1 = 0;

	// 第 1 轮：第 1 跳读了 a.md，第 2 跳思考中途被用户按停
	sharedCache.beginTurn();
	const r1 = await runLiyuanKernelTurn({
		turnId: "t1",
		userText: "修一下状态栏",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "high",
		streamFn: () => {
			step1++;
			if (step1 === 1) {
				return makeFakeStream(
					[],
					makeAssistant([{ type: "toolCall", id: "r1", name: "read", arguments: { path: "status.html" } } as never]),
				);
			}
			return {
				async *[Symbol.asyncIterator]() {
					yield { type: "thinking_delta", delta: "再读点别的..." };
					ac1.abort();
				},
				async result() {
					return makeAssistant([], "aborted");
				},
			};
		},
		tools: [
			{
				name: "read",
				description: "read",
				parameters: { type: "object", properties: {} },
				access: "read",
				async execute() {
					return { content: [{ type: "text", text: "<div>status</div>" }] };
				},
			},
		],
		plugins: [
			createAbortRecoveryPlugin({ appendTurnAborted: (rec) => aborts.push(rec) }),
			createRepeatGuardPlugin({ readCache: sharedCache }),
			createReadBudgetPlugin(),
		],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "修一下状态栏" }] }, ...turn1Process],
		appendProcess: (m) => turn1Process.push(m),
		appendAttempt: () => {},
		appendTurnAborted: (rec) => aborts.push(rec),
		signal: ac1.signal,
	});

	assert.equal(r1.reason.kind, "aborted");
	assert.equal(aborts.length, 1);
	assert.deepEqual(aborts[0]!.executedTools, ["read"]);

	// 第 2 轮：用户发简短质问「回答我的问题」→ 首跳含中止提醒 + 只读上限收紧为 1 跳 + 跨轮重读 status.html 被拦截
	sharedCache.beginTurn();
	const turn2Process: ContextMessage[] = [];
	const turn2ToolSets: string[][] = [];
	let step2 = 0;
	let read2Exec = 0;

	const r2 = await runLiyuanKernelTurn({
		turnId: "t2",
		userText: "回答我的问题",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		prevTurnAborted: true,
		streamFn: (_model, context) => {
			step2++;
			turn2ToolSets.push(((context as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name));
			if (step2 === 1) {
				// 模型试图又去重读上一轮刚读过的 status.html
				return makeFakeStream(
					[],
					makeAssistant([{ type: "toolCall", id: "r2", name: "read", arguments: { path: "status.html" } } as never]),
				);
			}
			return makeFakeStream([], makeAssistant([{ type: "text", text: "抱歉刚才一直在读文件，现在直接回答你。" }]));
		},
		tools: [
			{
				name: "read",
				description: "read",
				parameters: { type: "object", properties: {} },
				access: "read",
				async execute() {
					read2Exec++;
					return { content: [{ type: "text", text: "<div>status</div>" }] };
				},
			},
		],
		plugins: [
			createAbortRecoveryPlugin({ appendTurnAborted: () => {} }),
			createRepeatGuardPlugin({ readCache: sharedCache }),
			createReadBudgetPlugin({ maxConsecutiveReadSteps: 4, abortedFollowupMaxReadSteps: 1 }),
		],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "回答我的问题" }] }, ...turn2Process],
		appendProcess: (m) => turn2Process.push(m),
		appendAttempt: () => {},
		appendTurnAborted: () => {},
		signal: new AbortController().signal,
	});

	assert.equal(r2.reason.kind, "budget_forced_reply");
	assert.equal(read2Exec, 0, "跨轮同参重读 status.html 必须被短路拦截");
	assert.equal(turn2ToolSets[1]!.length, 0, "上一轮中止 + 简短质问，第 1 跳只读后第 2 跳立即撤工具强迫开口");
});
