import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { ModelRuntime, createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@liyuan/agent-runtime";
import { fauxAssistantMessage, fauxToolCall } from "@liyuan/ai/providers/faux";
import { registerFauxProvider, streamSimple } from "@liyuan/ai/compat";

import { StageEngine, type StageStreamFn } from "../src/stage/engine.ts";
import { authoringHistory, CONVERSATION_PROCESS_TYPE } from "../src/conversation-mode.ts";
import { KERNEL_ATTEMPT_TYPE, KERNEL_TURN_ABORTED_TYPE } from "../src/kernel/ledger.ts";
import { storyDirectory } from "../src/stage/story-history.ts";

const AGENT_DIR = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-kint-agent-")));
process.env.LIYUAN_CODING_AGENT_DIR = AGENT_DIR;
const cleanDirs: string[] = [AGENT_DIR];
after(() => {
	for (const d of cleanDirs) rmSync(d, { recursive: true, force: true });
});

async function setupAgentProject() {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-kint-cwd-")));
	cleanDirs.push(cwd);
	const cardDir = join(cwd, "cards", "测试小说卡");
	const chatDir = join(cardDir, "对话", "proj1");
	const sessionDir = join(chatDir, "会话");
	const storyDir = storyDirectory(chatDir);
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(storyDir, { recursive: true });

	const cardPath = join(cardDir, "测试小说卡.json");
	writeFileSync(
		cardPath,
		JSON.stringify({
			spec: "chara_card_v2",
			data: { name: "测试主角", description: "测试简介", first_mes: "开场白" },
		}),
		"utf8",
	);
	writeFileSync(join(storyDir, "001-序章.md"), "# 序章\n\n雨夜灯火微弱。\n", "utf8");
	writeFileSync(join(cardDir, "卡.json"), JSON.stringify({}), "utf8");
	writeFileSync(join(chatDir, "对话.json"), JSON.stringify({ mode: "agent", name: "测试项目" }), "utf8");
	writeFileSync(
		join(cwd, "liyuan.config.json"),
		JSON.stringify({ card: "cards/测试小说卡/测试小说卡.json", userName: "作者" }),
		"utf8",
	);

	const reg = registerFauxProvider({
		provider: "faux-kint",
		models: [{ id: "faux-kint-m", name: "Faux Kernel" }],
	});
	const model = reg.getModel("faux-kint-m")!;

	const modelRuntime = await ModelRuntime.create({ authPath: join(AGENT_DIR, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider("faux-kint", {
		api: model.api,
		baseUrl: model.baseUrl,
		apiKey: "test-key",
		models: [model as never],
	});
	await modelRuntime.setRuntimeApiKey("faux-kint", "test-key");

	const sm = SessionManager.create(cwd, sessionDir);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: AGENT_DIR,
		settingsManager,
		noExtensions: true, // 刻意不加载 roleplayExtension，证明 agent 模式已彻底不依赖 pi 扩展桥！
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir: AGENT_DIR,
		modelRuntime,
		settingsManager,
		resourceLoader,
		sessionManager: sm,
		model: model as never,
		thinkingLevel: "off",
	});

	// 监控 session.prompt 是否被误调（绝不能再走 pi 原生循环）
	let piPromptCalled = false;
	const origPrompt = session.prompt.bind(session);
	session.prompt = (async (...args: Parameters<typeof origPrompt>) => {
		piPromptCalled = true;
		return origPrompt(...args);
	}) as typeof session.prompt;

	const toolStarts: string[] = [];
	const toolEnds: Array<{ name: string; isError: boolean }> = [];

	const engine = new StageEngine({
		cwd,
		getSession: () => session as never,
		getModel: () => model as never,
		getAuth: async () => ({ apiKey: "test-key" }),
		sideStreamFn: streamSimple as unknown as StageStreamFn,
		events: {
			onToolStart: (name) => toolStarts.push(name),
			onToolEnd: (name, _res, isErr) => toolEnds.push({ name, isError: isErr }),
		},
	});

	return {
		cwd,
		cardDir,
		chatDir,
		storyDir,
		sm,
		session,
		reg,
		model,
		engine,
		toolStarts,
		toolEnds,
		wasPiPromptCalled: () => piPromptCalled,
		cleanup: () => {
			session.dispose();
			reg.unregister();
		},
	};
}

test("刀3端到端：agent 模式不加载 pi 扩展也能跑通原生工具、重读短路拦截、沙箱黑名单与只读步数刹车", async () => {
	const env = await setupAgentProject();
	try {
		const storyFile = join(env.storyDir, "001-序章.md");
		// 第 1 跳：读 001-序章.md（放行）
		// 第 2 跳：同参重读 001-序章.md（被 repeat-guard 直接短路拦截）
		// 第 3 跳：试图跑 rm -rf /（被沙箱黑名单直接拦截）
		// 第 4 跳：正常回复并写新章 002-夜雨.md
		const chapter2 = join(env.storyDir, "002-夜雨.md");
		env.reg.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: storyFile })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("read", { path: storyFile })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "rm -rf /" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("write", { path: chapter2, content: "# 夜雨\n\n钟声敲响。\n" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("已根据序章写完第二章《夜雨》。"),
		]);

		const info = await env.engine.performTurnAndWait("跳过分析，读一下序章并续写第二章");
		assert.equal(env.wasPiPromptCalled(), false, "agent 模式必须完全脱离 pi session.prompt()");
		assert.equal(info.info.aborted, false);
		assert.equal(info.info.error, undefined);
		assert.equal(readFileSync(chapter2, "utf8"), "# 夜雨\n\n钟声敲响。\n");

		// 验证 onToolStart / onToolEnd 事件正常直推
		assert.deepEqual(env.toolStarts, ["read", "read", "bash", "write"]);
		assert.equal(env.toolEnds[0]!.isError, false);
		assert.equal(env.toolEnds[1]!.isError, false); // repeat-guard 短路不标环境故障
		assert.equal(env.toolEnds[2]!.isError, true);  // 黑名单拒绝标 isError=true
		assert.equal(env.toolEnds[3]!.isError, false);

		// 验证树上回放中包含重读拦截提示、黑名单拦截提示，且无空壳 assistant
		const branch = env.sm.getBranch() as Array<{ type: string; customType?: string; data?: unknown }>;
		const hist = authoringHistory(branch as never);
		const allToolResultTexts = hist
			.filter((m) => m.role === "toolResult")
			.map((m) => JSON.stringify(m.content))
			.join("\n");
		assert.match(allToolResultTexts, /无需重复读取|already read/);
		assert.match(allToolResultTexts, /不可恢复|已拦截|不允许/);
		assert.ok(info.info.checkpoint?.changed.added.includes("002-夜雨.md"), "StoryHistory 检查点照常自动落盘");
	} finally {
		env.cleanup();
	}
});

test("刀3端到端：agent 模式读档中途 Abort 落 liyuan-attempt + liyuan-turn-aborted，次轮回放不含空壳", async () => {
	const env = await setupAgentProject();
	try {
		const storyFile = join(env.storyDir, "001-序章.md");
		let step = 0;
		const origFn = env.session.agent.streamFunction;
		env.session.agent.streamFunction = ((model: never, context: never, options: { signal?: AbortSignal }) => {
			step++;
			if (step === 2) {
				// 第 2 跳刚吐思考立刻模拟用户点击停止
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "thinking_delta", delta: "再看一眼..." };
						env.engine.abort();
					},
					async result() {
						return { role: "assistant", content: [], stopReason: "aborted", timestamp: Date.now() };
					},
				} as never;
			}
			return origFn(model, context, options as never);
		}) as typeof env.session.agent.streamFunction;

		env.reg.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: storyFile })], { stopReason: "toolUse" }),
			fauxAssistantMessage("收到，刚才读完序章后被你按停，现在直接回答你的问题。"),
		]);

		const r1 = await env.engine.performTurnAndWait("帮我检查序章");
		assert.equal(r1.info.aborted, true);

		const branchAfterAbort = env.sm.getBranch() as Array<{ type: string; customType?: string }>;
		assert.ok(branchAfterAbort.some((e) => e.customType === KERNEL_ATTEMPT_TYPE), "零字取消必须落 liyuan-attempt");
		assert.ok(branchAfterAbort.some((e) => e.customType === KERNEL_TURN_ABORTED_TYPE), "已调工具却未开口中止必须落 liyuan-turn-aborted");

		// 验证回放流中绝无空 content:[] assistant，且包含客观中止事实
		const replayed = authoringHistory(branchAfterAbort as never);
		assert.equal(
			replayed.some((m) => m.role === "assistant" && Array.isArray(m.content) && m.content.length === 0),
			false,
			"回放历史绝不能出现空 content:[] 的 assistant 残骸",
		);
		assert.ok(
			replayed.some((m) => m.role === "user" && JSON.stringify(m.content).includes("被用户手动中止")),
			"回放历史必须携带客观中止事实",
		);

		// 验证第 2 轮简短质问正常开口回答
		const r2 = await env.engine.performTurnAndWait("回答我的问题");
		assert.equal(r2.info.aborted, false);
		assert.equal(r2.info.error, undefined);

		const procEntries = (env.sm.getBranch() as Array<{ customType?: string }>).filter((e) => e.customType === CONVERSATION_PROCESS_TYPE);
		assert.ok(procEntries.length >= 3);
	} finally {
		env.cleanup();
	}
});
