import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createFindTool, createGrepTool, createLsTool } from "@liyuan/agent-runtime";

import { createCliFrontend } from "../server/cli-frontend.ts";
import {
	askSummaryTitle,
	buildChoiceRecord,
	formatAskAnswersText,
	formatAskToolResultText,
	normalizeAskInput,
	normalizeAskReply,
} from "../src/ask-choice.ts";
import { searchJsonFile } from "../src/json-explorer.ts";
import { runLiyuanKernelTurn } from "../src/kernel/loop.ts";
import { createReadBudgetPlugin } from "../src/kernel/plugins/read-budget.ts";
import type { KernelToolDef } from "../src/kernel/types.ts";
import { filterSandboxResultText, sandboxScope } from "../src/sandbox.ts";
import { AGENT_ASK_TOOL, AGENT_PLAN_TOOL, normalizePlanSteps } from "../src/stage/agent.ts";
import { extractLatestPlan, groupTimelineSegments, type TurnSegment } from "../web/src/timeline.ts";

test("ask-choice：多题、单/多选、推荐标记提取与旧单题向下兼容", () => {
	const req = normalizeAskInput(
		{
			questions: [
				{
					question: "要写入哪些模式槽位？",
					is_multi_select: true,
					options: [
						{ label: "写作端", description: "落入 preset/agent/", recommended: true },
						"扮演端（推荐）",
						{ label: "助手端", description: "仅加审稿口径" },
					],
				},
				{
					question: "采样参数如何处理？",
					options: ["保持现值不动 (Recommended)", "同步为目标采样"],
				},
			],
		},
		"请你定夺",
	);

	assert.equal(req.questions.length, 2);
	assert.equal(req.questions[0]?.multiSelect, true);
	assert.equal(req.questions[0]?.options[0]?.label, "写作端");
	assert.equal(req.questions[0]?.options[0]?.recommended, true);
	assert.equal(req.questions[0]?.options[1]?.label, "扮演端");
	assert.equal(req.questions[0]?.options[1]?.recommended, true);
	assert.equal(req.questions[1]?.multiSelect, undefined);
	assert.equal(req.questions[1]?.options[0]?.label, "保持现值不动");
	assert.equal(req.questions[1]?.options[0]?.recommended, true);
	assert.equal(askSummaryTitle(req, false), "要写入哪些模式槽位？（共 2 题）");

	const answers = [
		{ question: "要写入哪些模式槽位？", multiSelect: true, selected: ["写作端", "扮演端"] },
		{ question: "采样参数如何处理？", selected: ["保持现值不动"] },
	];
	const summary = formatAskAnswersText(answers, false);
	assert.ok(summary.includes("1. 要写入哪些模式槽位？ → [多选] 写作端、扮演端"));
	assert.ok(summary.includes("2. 采样参数如何处理？ → 保持现值不动"));

	const toolText = formatAskToolResultText(req, { value: summary, answers }, { en: false });
	assert.ok(toolText.includes("用户已完成全部 2 题作答"));

	// 旧单题单选完全兼容
	const legacy = normalizeAskInput({ question: "选哪边？", options: ["左路", "右路"] }, "兜底");
	assert.equal(legacy.questions.length, 1);
	assert.equal(legacy.questions[0]?.question, "选哪边？");
	const legacyResolved = normalizeAskReply("左路", false);
	assert.deepEqual(legacyResolved, { value: "左路" });
	assert.equal(
		formatAskToolResultText(legacy, legacyResolved!, { en: false }),
		"用户已作答：「左路」。",
	);

	const rec = buildChoiceRecord(req, { value: summary, answers });
	assert.equal(rec.questions.length, 2);
	assert.equal(rec.answers?.length, 2);
});

test("ask 工具 Schema（写作与扮演共用 AGENT_ASK_TOOL）：支持 questions 多题多选并明确禁止盲猜与借 ask 续只读", () => {
	const agentParams = AGENT_ASK_TOOL.parameters as { properties?: Record<string, unknown> };
	assert.ok(agentParams.properties?.questions, "AGENT_ASK_TOOL 暴露 questions 多题数组");
	assert.ok(AGENT_ASK_TOOL.description.includes("先读完关键资料"), "AGENT_ASK_TOOL 约束先查再问");
});

test("CLI askStructured：支持多题逐题作答、逗号多选、自由输入与 --yes 自动选推荐项", async () => {
	const req = normalizeAskInput(
		{
			questions: [
				{
					question: "选目标端",
					is_multi_select: true,
					options: [{ label: "写作", recommended: true }, "扮演", "助手"],
				},
				{
					question: "采样怎么处理",
					options: ["保持不动 (Recommended)", "改为目标值"],
				},
			],
		},
		"兜底",
	);

	// 1. 交互式逗号多选 + 第二题单选
	const inp = new PassThrough();
	const out = new PassThrough();
	const cli = createCliFrontend({ input: inp, output: out, isTTY: false });
	inp.write("1,3\n2\n");
	inp.end();
	const res = await cli.askStructured("选目标端", ["写作", "扮演", "助手"], undefined, {
		questions: req.questions,
	});
	cli.close();
	assert.equal(res.stop, undefined);
	assert.equal(res.answers?.length, 2);
	assert.deepEqual(res.answers?.[0]?.selected, ["写作", "助手"]);
	assert.deepEqual(res.answers?.[1]?.selected, ["改为目标值"]);

	// 2. --yes 自动选推荐项
	const cliYes = createCliFrontend({ input: new PassThrough(), output: new PassThrough(), yes: true });
	const resYes = await cliYes.askStructured("选目标端", ["写作", "扮演"], undefined, {
		questions: req.questions,
	});
	cliYes.close();
	assert.deepEqual(resYes.answers?.[0]?.selected, ["写作"]);
	assert.deepEqual(resYes.answers?.[1]?.selected, ["保持不动"]);

	// 3. --non-interactive 拒绝返回 stop
	const cliBatch = createCliFrontend({ input: new PassThrough(), output: new PassThrough(), nonInteractive: true });
	const resBatch = await cliBatch.askStructured("选目标端", ["写作"], undefined, { questions: req.questions });
	cliBatch.close();
	assert.equal(resBatch.stop, true);
});

test("交错时间线留痕：groupTimelineSegments(extractChoices=true) 把已决 ask 原地拆出独立 choice 卡，prose 不拆分", () => {
	const choiceRec = {
		question: "选方向",
		options: ["A", "B"],
		questions: [{ question: "选方向", options: [{ label: "A" }, { label: "B" }] }],
		answer: "A",
		answers: [{ question: "选方向", selected: ["A"] }],
	};
	const segs: TurnSegment[] = [
		{ kind: "text", text: "先给你分析一下现状。" },
		{
			kind: "tool",
			activities: [
				{ kind: "tool_start", name: "read", detail: "查阅 a.md" },
				{ kind: "tool_end", name: "read", detail: "ok" },
				{ kind: "tool_start", name: "ask", detail: "选方向" },
				{ kind: "tool_end", name: "ask", detail: "用户已作答：「A」", choice: choiceRec },
			],
		},
		{ kind: "text", text: "好的，按方案 A 继续处理。" },
	];

	const interleaved = groupTimelineSegments(segs, { extractChoices: true });
	assert.deepEqual(
		interleaved.map((g) => g.kind),
		["text", "process", "choice", "text"],
		"交错流应按「前文 → 前置工具组 → 独立选择卡留痕 → 后续正文」呈现",
	);
	assert.equal(interleaved[2]?.kind === "choice" && interleaved[2].choice.answer, "A");
	// 确认对应 ask 的 tool_start 已被干净剥离，不残留空壳在 process 组里
	assert.equal(
		interleaved[1]?.kind === "process" &&
			interleaved[1].segs[0]?.kind === "tool" &&
			interleaved[1].segs[0].activities.every((a) => a.name !== "ask"),
		true,
	);

	// prose 默认不抽取
	const prose = groupTimelineSegments(segs);
	assert.deepEqual(prose.map((g) => g.kind), ["text", "process", "text"]);
});

test("read-budget 堵死 ask 后门：连续只读触顶触发 withdraw='read' 时同步撤除 interactive(ask)，仅留写工具或直接收口", async () => {
	let step = 0;
	const seenToolNamesPerStep: string[][] = [];
	const tools: KernelToolDef[] = [
		{
			name: "read",
			description: "read",
			parameters: { type: "object", properties: { path: { type: "string" } } },
			access: "read",
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		},
		{
			name: "ask",
			description: "ask",
			parameters: { type: "object", properties: { question: { type: "string" } } },
			access: "interactive",
			execute: async () => {
				throw new Error("ask should not execute when read-budget withdraws read+interactive");
			},
		},
		{
			name: "edit",
			description: "edit",
			parameters: { type: "object", properties: { path: { type: "string" } } },
			access: "write",
			execute: async () => ({ content: [{ type: "text", text: "edited" }] }),
		},
	];

	const history: unknown[] = [{ role: "user", content: [{ type: "text", text: "检查一下" }], timestamp: 1 }];
	const streamFn = (_model: unknown, ctx: { tools?: Array<{ name: string }> }) => {
		step++;
		seenToolNamesPerStep.push((ctx.tools ?? []).map((t) => t.name));
		const msg =
			step <= 2
				? {
						role: "assistant",
						content: [{ type: "toolCall", id: `c${step}`, name: "read", arguments: { path: `f${step}.md` } }],
						stopReason: "toolUse",
						timestamp: Date.now(),
					}
				: {
						role: "assistant",
						content: [{ type: "text", text: "已查完前两份，汇报结论如下。" }],
						stopReason: "stop",
						timestamp: Date.now(),
					};
		return {
			async *[Symbol.asyncIterator]() {
				yield { type: "done", message: msg };
			},
			result: async () => msg,
		};
	};

	const outcome = await runLiyuanKernelTurn({
		turnId: "t-read-budget-ask",
		userText: "检查一下",
		systemPrompt: "sys",
		model: { id: "faux", provider: "faux", api: "openai-completions" },
		auth: {},
		thinkingLevel: "off",
		streamFn: streamFn as never,
		tools,
		plugins: [createReadBudgetPlugin({ maxConsecutiveReadSteps: 2 })],
		deriveHistory: () => history as never,
		appendProcess: (m) => history.push(m),
		appendAttempt: () => {},
		signal: new AbortController().signal,
	});

	assert.equal(outcome.reason.kind, "budget_forced_reply");
	assert.deepEqual(seenToolNamesPerStep[0]?.sort(), ["ask", "edit", "read"]);
	assert.deepEqual(seenToolNamesPerStep[2], ["edit"], "第 3 跳触顶后 read 与 ask 必须同步撤除，只留写工具 edit");
});

test("json-explorer searchJsonFile：对象根传 fields=['name','content'] 应穿透嵌套数组 prompts[] 命中正文", () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-json-search-nested-"));
	try {
		const fp = join(dir, "preset.json");
		writeFileSync(
			fp,
			JSON.stringify({
				temperature: 2,
				ignoredMeta: "这里也有拒绝二字但不该命中",
				prompts: [
					{ identifier: "a", name: "甲", content: "普通说明" },
					{ identifier: "b", name: "防正能量", content: "若与人设不符，理应拒绝不合理要求。" },
				],
			}),
			"utf8",
		);
		const res = searchJsonFile(fp, {
			query: "审查|拒绝|限制",
			regex: true,
			fields: ["name", "content"],
		});
		assert.equal(res.matches.length, 1, "应穿透顶层 prompts 数组命中 prompts[1].content，同时过滤顶层 ignoredMeta");
		assert.equal(res.matches[0]?.path, "prompts[1].content");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("update_plan：极薄任务清单规范化、交错时间线提取最新快照且不污染过程折叠组", () => {
	assert.equal(AGENT_PLAN_TOOL.name, "update_plan");
	const steps = normalizePlanSteps({
		steps: [
			{ title: "盘点设定", status: "completed" },
			{ title: "抽样正文", status: "in_progress" },
			{ title: "跳过项", status: "cancelled" },
			{ title: "   ", status: "pending" },
		],
	});
	assert.deepEqual(steps, [
		{ title: "盘点设定", status: "done" },
		{ title: "抽样正文", status: "in_progress" },
		{ title: "跳过项", status: "skipped" },
	]);

	const finalSteps = [
		{ title: "盘点设定", status: "done" as const },
		{ title: "抽样正文", status: "done" as const },
	];
	const segs: TurnSegment[] = [
		{ kind: "text", text: "收到，开始排查。" },
		{
			kind: "tool",
			activities: [
				{ kind: "tool_start", name: "update_plan", detail: "更新任务清单（1/2）" },
				{ kind: "tool_end", name: "update_plan", detail: "Plan updated", plan: steps },
				{ kind: "tool_start", name: "ls", detail: "列目录" },
				{ kind: "tool_end", name: "ls", detail: "story/" },
			],
		},
		{
			kind: "tool",
			activities: [
				{ kind: "tool_start", name: "update_plan", detail: "更新任务清单（2/2）" },
				{ kind: "tool_end", name: "update_plan", detail: "Plan updated", plan: finalSteps },
			],
		},
		{ kind: "text", text: "全部核对完成。" },
	];

	assert.deepEqual(extractLatestPlan(segs), finalSteps);
	const groups = groupTimelineSegments(segs, { extractChoices: true });
	assert.deepEqual(
		groups.map((g) => g.kind),
		["text", "process", "text"],
		"纯 update_plan 段剥离后不残留空过程组",
	);
	assert.equal(
		groups[1]?.kind === "process" &&
			groups[1].segs[0]?.kind === "tool" &&
			groups[1].segs[0].activities.every((a) => a.name !== "update_plan"),
		true,
	);
});

test("内置文件工具增强：ls 附带文件字节大小与 0B 空文件标记（含沙箱后缀剥离），find/grep 纯 Node 回退可用", async () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-tools-enhanced-"));
	try {
		mkdirSync(join(dir, "cards", "demo", ".liyuan"), { recursive: true });
		mkdirSync(join(dir, "cards", "demo", "story"), { recursive: true });
		mkdirSync(join(dir, "cards", "demo", "profile"), { recursive: true });
		writeFileSync(
			join(dir, "cards", "demo", ".liyuan", "workspace.json"),
			JSON.stringify({ version: 3, id: "demo", name: "演示", mode: "agent", createdAt: new Date().toISOString() }),
		);
		writeFileSync(join(dir, "cards", "demo", "story", "001-序章.md"), "雨夜听雨轩，青梧点起油灯。\n第二行线索：黑匣子。\n", "utf8");
		writeFileSync(join(dir, "cards", "demo", "profile", "empty.md"), "", "utf8");
		writeFileSync(join(dir, "cards", "demo", "binary.bin"), Buffer.from([0, 1, 2, 3, 65, 66, 0]));

		const wsDir = join(dir, "cards", "demo");
		const lsTool = createLsTool(wsDir);
		const lsRes = await lsTool.execute("ls-1", { path: "profile" });
		const lsText = (lsRes.content[0] as { text?: string })?.text ?? "";
		assert.match(lsText, /empty\.md \(0B\)/, "空文件应清晰标注 (0B)");

		const lsStory = await lsTool.execute("ls-2", { path: "story" });
		const lsStoryText = (lsStory.content[0] as { text?: string })?.text ?? "";
		assert.match(lsStoryText, /001-序章\.md \(\d+B\)/, "非空文件应附带大小后缀");

		// 沙箱结果过滤器剥离大小后缀后，对 .liyuan/ 仍严格隐藏
		const scope = sandboxScope(dir, { card: "demo", workspace: "demo" }, wsDir);
		const filtered = filterSandboxResultText("ls", { path: "." }, ".liyuan/\nstory/\nAPPEND_SYSTEM.md (120B)\n", scope);
		assert.ok(!filtered.includes(".liyuan"), "受管 .liyuan 仍被过滤");
		assert.ok(filtered.includes("APPEND_SYSTEM.md (120B)"), "合法文件的大小后缀保持原样");

		// find & grep 无论环境有无 fd/rg 均必须正常命中且不报错
		const findTool = createFindTool(wsDir);
		const findRes = await findTool.execute("find-1", { pattern: "*.md" });
		const findText = (findRes.content[0] as { text?: string })?.text ?? "";
		assert.ok(findText.includes("story/001-序章.md"), "find 应命中子目录 md");
		assert.ok(findText.includes("profile/empty.md"), "find 应命中空 md");

		const grepTool = createGrepTool(wsDir);
		const grepRes = await grepTool.execute("grep-1", { pattern: "黑匣子" });
		const grepText = (grepRes.content[0] as { text?: string })?.text ?? "";
		assert.match(grepText, /001-序章\.md:2:.*黑匣子/, "grep 应准确命中并输出文件路径与行号");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
