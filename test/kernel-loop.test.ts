import assert from "node:assert/strict";
import { test } from "node:test";

import { runLiyuanKernelTurn } from "../src/kernel/loop.ts";
import { isEmptyFailedAssistant, repairUnclosedToolCalls } from "../src/kernel/ledger.ts";
import type { AttemptRecord, KernelPlugin, KernelToolDef, TurnAbortedRecord } from "../src/kernel/types.ts";
import type { ContextMessage } from "../src/conversation-mode.ts";
import type { AssistantMsgLike, StageStreamEvent, StageStreamFn } from "../src/stage/engine.ts";

function makeFakeStream(events: StageStreamEvent[], finalMsg: AssistantMsgLike): ReturnType<StageStreamFn> {
	return {
		async *[Symbol.asyncIterator]() {
			for (const ev of events) {
				yield ev;
			}
		},
		async result() {
			return finalMsg;
		},
	};
}

function makeAssistant(content: AssistantMsgLike["content"], stopReason = "stop", errorMessage?: string): AssistantMsgLike {
	return {
		role: "assistant",
		content,
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp: Date.now(),
	};
}

const dummyModel = { id: "fake-model", provider: "fake", api: "openai-completions", contextWindow: 128000 };

test("刀1-1：正常多跳、只读并行与写工具独占屏障严格按模型调用顺序落账", async () => {
	const log: string[] = [];
	const processEntries: ContextMessage[] = [];
	const attempts: AttemptRecord[] = [];
	const aborts: TurnAbortedRecord[] = [];
	const seenToolLists: string[][] = [];

	let callCount = 0;
	const streamFn: StageStreamFn = (_model, context) => {
		callCount++;
		const ctxTools = ((context as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
		seenToolLists.push(ctxTools);
		if (callCount === 1) {
			return makeFakeStream(
				[],
				makeAssistant([
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.md" } } as never,
					{ type: "toolCall", id: "c2", name: "read", arguments: { path: "b.md" } } as never,
					{ type: "toolCall", id: "c3", name: "write", arguments: { path: "c.md" } } as never,
				]),
			);
		}
		return makeFakeStream(
			[{ type: "text_delta", delta: "已完成修改。" }],
			makeAssistant([{ type: "text", text: "已完成修改。" }]),
		);
	};

	const tools: KernelToolDef[] = [
		{
			name: "read",
			description: "read",
			parameters: { type: "object", properties: {} },
			access: "read",
			async execute(_id, input) {
				const p = String(input.path);
				log.push(`start:read:${p}`);
				// 故意让 a.md 比 b.md 慢，验证提交仍保持 c1 -> c2 -> c3 顺序
				await new Promise((r) => setTimeout(r, p === "a.md" ? 30 : 5));
				log.push(`end:read:${p}`);
				return { content: [{ type: "text", text: `content:${p}` }] };
			},
		},
		{
			name: "write",
			description: "write",
			parameters: { type: "object", properties: {} },
			access: "write",
			async execute(_id, input) {
				const p = String(input.path);
				log.push(`start:write:${p}`);
				return { content: [{ type: "text", text: `written:${p}` }] };
			},
		},
	];

	const outcome = await runLiyuanKernelTurn({
		turnId: "u1",
		userText: "帮我读两个文件然后写第三个",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		streamFn,
		tools,
		plugins: [],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "帮我读两个文件然后写第三个" }] }, ...processEntries],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: (r) => attempts.push(r),
		appendTurnAborted: (r) => aborts.push(r),
		signal: new AbortController().signal,
	});

	assert.equal(outcome.reason.kind, "completed");
	assert.equal(outcome.steps, 2);
	assert.equal(attempts.length, 0);
	assert.equal(aborts.length, 0);
	assert.deepEqual(seenToolLists[0], ["read", "write"]);

	// write 必须在两个 read 都结束后才启动（独占屏障）
	const writeStartIdx = log.indexOf("start:write:c.md");
	assert.ok(writeStartIdx > log.indexOf("end:read:a.md"));
	assert.ok(writeStartIdx > log.indexOf("end:read:b.md"));

	// 落账顺序严格按模型调用顺序 c1, c2, c3
	const toolResults = processEntries.filter((m) => m.role === "toolResult");
	assert.deepEqual(toolResults.map((m) => m.toolCallId), ["c1", "c2", "c3"]);
});

test("刀1-2：半路 Abort（零正文）写入 liyuan-attempt 而不向 liyuan-process 写空残骸", async () => {
	const ac = new AbortController();
	const processEntries: ContextMessage[] = [];
	const attempts: AttemptRecord[] = [];
	let onAbortCalled = false;

	const streamFn: StageStreamFn = () => ({
		async *[Symbol.asyncIterator]() {
			yield { type: "thinking_delta", delta: "正在思考..." };
			ac.abort();
			yield { type: "thinking_delta", delta: "后续" };
		},
		async result() {
			return makeAssistant([], "aborted");
		},
	});

	const spyPlugin: KernelPlugin = {
		name: "spy",
		onAbort() {
			onAbortCalled = true;
		},
	};

	const outcome = await runLiyuanKernelTurn({
		turnId: "u2",
		userText: "开始",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "high",
		streamFn,
		tools: [],
		plugins: [spyPlugin],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "开始" }] }],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: (r) => attempts.push(r),
		appendTurnAborted: () => {},
		signal: ac.signal,
	});

	assert.equal(outcome.reason.kind, "aborted");
	assert.equal(onAbortCalled, true);
	assert.equal(processEntries.length, 0, "零字取消严禁向主过程写入空 assistant 残骸");
	assert.equal(attempts.length, 1);
	assert.equal(attempts[0]!.reason, "aborted");
	assert.ok(attempts[0]!.thinkingChars > 0);
});

test("刀1-3：多工具批次中途 Abort 自动为未分发工具补齐配对取消回执", async () => {
	const ac = new AbortController();
	const processEntries: ContextMessage[] = [];
	let executedCount = 0;

	const streamFn: StageStreamFn = () =>
		makeFakeStream(
			[],
			makeAssistant([
				{ type: "toolCall", id: "t1", name: "edit", arguments: { f: 1 } } as never,
				{ type: "toolCall", id: "t2", name: "edit", arguments: { f: 2 } } as never,
				{ type: "toolCall", id: "t3", name: "edit", arguments: { f: 3 } } as never,
				{ type: "toolCall", id: "t4", name: "edit", arguments: { f: 4 } } as never,
			]),
		);

	const tools: KernelToolDef[] = [
		{
			name: "edit",
			description: "edit",
			parameters: { type: "object", properties: {} },
			access: "write",
			async execute(id) {
				executedCount++;
				if (id === "t2") {
					ac.abort();
					throw new Error("aborted");
				}
				return { content: [{ type: "text", text: `ok:${id}` }] };
			},
		},
	];

	const outcome = await runLiyuanKernelTurn({
		turnId: "u3",
		userText: "改四个文件",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		streamFn,
		tools,
		plugins: [],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "改四个文件" }] }, ...processEntries],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: () => {},
		appendTurnAborted: () => {},
		signal: ac.signal,
	});

	assert.equal(outcome.reason.kind, "aborted");
	assert.equal(executedCount, 2, "t3/t4 必须在 Abort 后跳过执行");
	const toolResults = processEntries.filter((m) => m.role === "toolResult");
	assert.deepEqual(toolResults.map((m) => m.toolCallId), ["t1", "t2", "t3", "t4"], "4 个 toolCall 必须全部有配对回执");
	assert.equal(toolResults[0]!.isError, false);
	assert.equal(toolResults[1]!.isError, true);
	assert.equal(toolResults[2]!.isError, true);
	assert.equal(toolResults[3]!.isError, true);
});

test("刀1-4：半截正文断流保留已吐正文并原地断点续写，且不重复写 user 消息", async () => {
	const processEntries: ContextMessage[] = [];
	const retryLogs: number[] = [];
	const sentMessageCounts: number[] = [];
	let attempt = 0;

	const streamFn: StageStreamFn = (_model, context) => {
		attempt++;
		sentMessageCounts.push((context.messages as unknown[]).length);
		if (attempt === 1) {
			return makeFakeStream(
				[{ type: "text_delta", delta: "前半段正文已经写出来了。" }],
				makeAssistant([{ type: "text", text: "前半段正文已经写出来了。" }], "error", "rate_limit_exceeded"),
			);
		}
		return makeFakeStream(
			[{ type: "text_delta", delta: "后半段接着写完。" }],
			makeAssistant([{ type: "text", text: "后半段接着写完。" }], "stop"),
		);
	};

	const outcome = await runLiyuanKernelTurn({
		turnId: "u4",
		userText: "写一段话",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		streamFn,
		tools: [],
		plugins: [],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "写一段话" }] }, ...processEntries],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: () => {},
		appendTurnAborted: () => {},
		events: { onRetryStart: (a) => retryLogs.push(a) },
		signal: new AbortController().signal,
		limits: { retryDelayMs: () => 0 },
	});

	assert.equal(outcome.reason.kind, "completed");
	assert.deepEqual(retryLogs, [1]);
	assert.equal(processEntries.length, 2, "前段断点续写记录 + 后段完成记录");
	assert.equal((processEntries[0]!.details as { liyuanPartialContinuation?: boolean })?.liyuanPartialContinuation, true);
	assert.equal(sentMessageCounts[0], 1);
	assert.equal(sentMessageCounts[1], 3, "原 user + 前段保留正文 + 临时续写锚点");
});

test("刀1-5：工具返回 concludesTurn=true 时立即停轮交还用户（为阶段三小说草稿停靠铺路）", async () => {
	let modelCalls = 0;
	const processEntries: ContextMessage[] = [];

	const streamFn: StageStreamFn = () => {
		modelCalls++;
		return makeFakeStream(
			[],
			makeAssistant([{ type: "toolCall", id: "draft1", name: "save_draft", arguments: { chapter: 1 } } as never]),
		);
	};

	const tools: KernelToolDef[] = [
		{
			name: "save_draft",
			description: "save draft",
			parameters: { type: "object", properties: {} },
			access: "write",
			async execute() {
				return {
					content: [{ type: "text", text: "草稿已落盘，等待用户审阅。" }],
					concludesTurn: true,
				};
			},
		},
	];

	const outcome = await runLiyuanKernelTurn({
		turnId: "u5",
		userText: "构思第一章",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		streamFn,
		tools,
		plugins: [],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "构思第一章" }] }, ...processEntries],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: () => {},
		appendTurnAborted: () => {},
		signal: new AbortController().signal,
	});

	assert.equal(modelCalls, 1, "concludesTurn 必须立即停轮，绝不再发第 2 跳请求");
	assert.deepEqual(outcome.reason, { kind: "concluded_by_tool", toolName: "save_draft" });
});

test("刀1-6：ledger 辅助函数正确识别空壳与修补崩溃遗留的未闭合 toolCall", () => {
	assert.equal(isEmptyFailedAssistant({ role: "assistant", content: [], stopReason: "aborted" }), true);
	assert.equal(isEmptyFailedAssistant({ role: "assistant", content: [{ type: "text", text: "半截" }], stopReason: "aborted" }), false);
	assert.equal(isEmptyFailedAssistant({ role: "assistant", content: [], stopReason: "stop" }), false);

	const broken: ContextMessage[] = [
		{ role: "user", content: [{ type: "text", text: "hi" }] },
		{
			role: "assistant",
			content: [
				{ type: "toolCall", id: "x1", name: "read", arguments: {} },
				{ type: "toolCall", id: "x2", name: "read", arguments: {} },
			],
		},
		{ role: "toolResult", toolCallId: "x1", toolName: "read", content: [{ type: "text", text: "ok" }] },
		{ role: "user", content: [{ type: "text", text: "next" }] },
	];
	const repaired = repairUnclosedToolCalls(broken);
	assert.equal(repaired.length, 5);
	assert.equal(repaired[3]!.role, "toolResult");
	assert.equal(repaired[3]!.toolCallId, "x2");
	assert.equal(repaired[3]!.isError, true);
});

test("刀1-7：SSE 流式空闲超时后看门狗自动切断挂起流并原地断点续写，不误判为用户中止", async () => {
	let callCount = 0;
	let sawAttemptAbort = false;
	const retries: Array<{ attempt: number; err: string }> = [];
	const processEntries: ContextMessage[] = [];
	const seenHistories: ContextMessage[][] = [];

	const streamFn: StageStreamFn = (_model, context, options) => {
		callCount++;
		seenHistories.push((context.messages ?? []) as ContextMessage[]);
		const sig = options?.signal as AbortSignal | undefined;
		if (callCount === 1) {
			return {
				async *[Symbol.asyncIterator]() {
					yield { type: "text_delta", delta: "让我们执行吧！" };
					// 模拟中转站半开连接挂死（甚至忽略 abort 也不立即结束）
					await new Promise<void>((resolve) => {
						sig?.addEventListener("abort", () => {
							sawAttemptAbort = true;
							// 故意不立即 resolve，验证内核看门狗绝不会被挂死流锁住
						}, { once: true });
						setTimeout(resolve, 60_000).unref();
					});
				},
				async result() {
					return await new Promise<AssistantMsgLike>((resolve) => {
						setTimeout(() => resolve(makeAssistant([], "aborted")), 60_000).unref();
					});
				},
			};
		}
		return makeFakeStream(
			[{ type: "text_delta", delta: "账本已更新完毕。" }],
			makeAssistant([{ type: "text", text: "账本已更新完毕。" }]),
		);
	};

	const t0 = Date.now();
	const outcome = await runLiyuanKernelTurn({
		turnId: "u7",
		userText: "继续",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		streamFn,
		tools: [],
		plugins: [],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "继续" }] }, ...processEntries],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: () => {},
		appendTurnAborted: () => {},
		events: {
			onRetryStart: (attempt, _max, _delay, err) => retries.push({ attempt, err }),
		},
		signal: new AbortController().signal,
		limits: {
			firstEventTimeoutMs: 500,
			streamIdleTimeoutMs: 60,
			retryDelayMs: () => 0,
		},
	});

	assert.equal(outcome.reason.kind, "completed", "空闲超时必须走原地续写恢复，不能误判 aborted");
	assert.equal(callCount, 2);
	assert.equal(sawAttemptAbort, true, "超时后应取消当跳 attemptController.signal 释放底层连接");
	assert.equal(retries.length, 1);
	assert.match(retries[0]!.err, /空闲超时|idle timeout/i);
	assert.ok(Date.now() - t0 < 2000, "挂起流应在毫秒级超时切出，不能卡住");
	assert.equal(processEntries.length, 2, "前段 partial 与续写成品均应入账");
	assert.ok(
		seenHistories[1]!.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("让我们执行吧！")),
		"续写重试应携带上一跳已吐出的前段文本",
	);
});

test("刀1-8：非正文工具参数流异常膨胀触发熔断重试，但正文写入工具 write 不受非正文阈值误杀", async () => {
	let callCount = 0;
	const processEntries: ContextMessage[] = [];
	const seenContexts: ContextMessage[][] = [];
	let writeCalled = false;

	const streamFn: StageStreamFn = (_model, context) => {
		callCount++;
		seenContexts.push((context.messages ?? []) as ContextMessage[]);
		if (callCount === 1) {
			// 模拟高温度下 world_state_update JSON 陷入死循环膨胀
			return {
				async *[Symbol.asyncIterator]() {
					yield {
						type: "toolcall_start",
						contentIndex: 0,
						toolCall: { name: "world_state_update" },
					};
					for (let i = 0; i < 10; i++) {
						yield { type: "toolcall_delta", contentIndex: 0, delta: "x".repeat(40) };
					}
				},
				async result() {
					return makeAssistant([], "aborted");
				},
			};
		}
		if (callCount === 2) {
			// 第 2 次改调 write 写 300 字正文（高于非正文 200 字上限，但低于正文 5000 字上限）
			const body = "文".repeat(300);
			return makeFakeStream(
				[
					{ type: "toolcall_start", contentIndex: 0, toolCall: { name: "write" } },
					{ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify({ path: "story/001.md", content: body }) },
				],
				makeAssistant([{ type: "toolCall", id: "w1", name: "write", arguments: { path: "story/001.md", content: body } } as never]),
			);
		}
		return makeFakeStream(
			[{ type: "text_delta", delta: "已完成写入。" }],
			makeAssistant([{ type: "text", text: "已完成写入。" }]),
		);
	};

	const tools: KernelToolDef[] = [
		{
			name: "world_state_update",
			description: "update state",
			parameters: { type: "object", properties: {} },
			access: "write",
			async execute() {
				return { content: [{ type: "text", text: "ok" }] };
			},
		},
		{
			name: "write",
			description: "write file",
			parameters: { type: "object", properties: {} },
			access: "write",
			async execute() {
				writeCalled = true;
				return { content: [{ type: "text", text: "wrote 300 chars" }] };
			},
		},
	];

	const outcome = await runLiyuanKernelTurn({
		turnId: "u8",
		userText: "写一章并同步状态",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		streamFn,
		tools,
		plugins: [],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "写一章并同步状态" }] }, ...processEntries],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: () => {},
		appendTurnAborted: () => {},
		signal: new AbortController().signal,
		limits: {
			maxNonContentToolArgsChars: 200,
			maxContentToolArgsChars: 5000,
			retryDelayMs: () => 0,
		},
	});

	assert.equal(outcome.reason.kind, "completed");
	assert.equal(writeCalled, true, "正文写入工具 write 不应被非正文 200 字阈值误杀");
	assert.ok(
		seenContexts[1]!.some((m) => JSON.stringify(m.content).includes("world_state_update")),
		"参数膨胀熔断重试时应提示模型精简该工具参数",
	);
});

test("刀1-9：大参数工具流式组装期间触发节流 onToolStreamProgress 心跳", async () => {
	const beats: Array<{ name: string; chars: number }> = [];
	const processEntries: ContextMessage[] = [];
	const streamFn: StageStreamFn = () =>
		makeFakeStream(
			[
				{ type: "toolcall_start", contentIndex: 0, toolCall: { name: "world_state_update" } },
				{ type: "toolcall_delta", contentIndex: 0, delta: "a".repeat(500) },
				{ type: "toolcall_delta", contentIndex: 0, delta: "b".repeat(500) },
			],
			makeAssistant([{ type: "text", text: "完成" }]),
		);

	const outcome = await runLiyuanKernelTurn({
		turnId: "u9",
		userText: "测试心跳",
		systemPrompt: "sys",
		model: dummyModel,
		auth: {},
		thinkingLevel: "off",
		streamFn,
		tools: [],
		plugins: [],
		deriveHistory: () => [{ role: "user", content: [{ type: "text", text: "测试心跳" }] }, ...processEntries],
		appendProcess: (m) => processEntries.push(m),
		appendAttempt: () => {},
		appendTurnAborted: () => {},
		events: {
			onToolStreamProgress: (name, chars) => beats.push({ name, chars }),
		},
		signal: new AbortController().signal,
	});

	assert.equal(outcome.reason.kind, "completed");
	assert.equal(beats.length, 1, "累计超过 800 字符应发一次节流心跳");
	assert.deepEqual(beats[0], { name: "world_state_update", chars: 1000 });
});
