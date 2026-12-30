import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, afterEach, after } from "node:test";
import { createServer } from "node:http";

import { ModelRuntime, createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type AgentSession } from "@liyuan/agent-runtime";
import roleplayExtension from "../.liyuan/extensions/roleplay.ts";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@liyuan/ai/providers/faux";
import { getModel, registerFauxProvider, streamSimple } from "@liyuan/ai/compat";

import { StageEngine, type StageStreamFn, type StageEngineDeps } from "../src/stage/engine.ts";
import { applyDraftRevisions } from "../src/stage/draft-projection.ts";
import { DraftStore, draftDirectory } from "../src/stage/draft-store.ts";
import { authoringHistory, conversationMode, CONVERSATION_MODE_TYPE, CONVERSATION_PROCESS_TYPE, storyBranch } from "../src/conversation-mode.ts";
import { loadCardConfig } from "../src/cardspace.ts";
import { loadCardFile } from "../src/card.ts";
import { setUiLocale } from "../src/i18n/index.ts";
import { listReplyVariants } from "../src/swipe.ts";
import { createBlankWorkspace, workspaceSessionsDirForMode } from "../src/workspace.ts";
import { shippedSlotPrompt } from "../src/user-rules.ts";

/** 沙箱每拍读 <agentDir>/BASH_DENYLIST.txt：把 agentDir 指到临时目录，测试不读用户本机 */
const SANDBOX_AGENT_DIR = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-eng-agent-")));
process.env.LIYUAN_CODING_AGENT_DIR = SANDBOX_AGENT_DIR;
after(() => rmSync(SANDBOX_AGENT_DIR, { recursive: true, force: true }));

const sessions: AgentSession[] = [];
const engines: StageEngine[] = [];
const sessionByEngine = new WeakMap<StageEngine, AgentSession>();
const hookErrors: string[] = [];
afterEach(async () => {
	for (const engine of engines.splice(0)) {
		await engine.cancelScribe();
	}
	for (const session of sessions.splice(0)) {
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
	assert.deepEqual(hookErrors.splice(0), [], "真实 pi 扩展不得静默丢钩子");
});

async function makePiEngine(deps: Omit<StageEngineDeps, "getSession"> & { sessionManager: SessionManager }, nativeProvider = false, nativeTools = false) {
	const selected = deps.getModel() ?? getModel("anthropic", "claude-sonnet-4-5");
	const agentDir = join(deps.cwd, ".pi-test");
	mkdirSync(agentDir, { recursive: true });
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider(String(selected!.provider), { api: selected!.api, baseUrl: selected!.baseUrl, apiKey: "test-key", models: [selected as never] });
	await modelRuntime.setRuntimeApiKey(String(selected!.provider), "test-key");
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: deps.cwd, agentDir, settingsManager,
		extensionFactories: [roleplayExtension],
		noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: deps.cwd, agentDir, modelRuntime, settingsManager, resourceLoader,
		sessionManager: deps.sessionManager, model: selected as never, thinkingLevel: "off", ...(nativeTools ? {} : { noTools: "builtin" as const }),
	});
	await session.bindExtensions({ mode: "rpc", onError: (event) => hookErrors.push(event.event + ": " + event.error) });
	// faux 流注入真实 Agent 的 provider seam；context / tool_call / 生命周期均走生产钩子。
	if (!nativeProvider) session.agent.streamFunction = deps.sideStreamFn as never;
	sessions.push(session);
	const engine = new StageEngine({ ...deps, getSession: () => session as never });
	engines.push(engine);
	sessionByEngine.set(engine, session);
	return engine;
}

/** 临时舞台：配置+卡+独立会话目录 */
const makeStage = () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-eng-"));
	writeFileSync(
		join(cwd, "card.json"),
		JSON.stringify({ data: { name: "云澜", description: "{{user}}的师姐", first_mes: "你来了。" } }),
	);
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "card.json", userName: "沈舟" }));
	mkdirSync(join(cwd, ".liyuan"), { recursive: true });
	const sm = SessionManager.create(cwd, join(cwd, "sessions"));
	return { cwd, sm };
};

const makeEngine = async (
	cwd: string,
	sm: InstanceType<typeof SessionManager>,
	model: unknown,
	events: ConstructorParameters<typeof StageEngine>[0]["events"] = {},
) =>
	await makePiEngine({
		cwd,
		sessionManager: sm,
		getModel: () => model as never,
		getAuth: async () => ({}),
		sideStreamFn: streamSimple as unknown as StageStreamFn,
		events,
	});

/** 封笔后的场记旁路。 */
const fauxScribeEmpty = () => fauxAssistantMessage(JSON.stringify({ patch: {} }));

/** 当前基线：一发正文，随后一发场记；不再有催告/记账注入轮。 */
const directBeat = (text: string | ((ctx: unknown) => unknown)) => [
	typeof text === "string" ? fauxAssistantMessage(text) : text,
	fauxScribeEmpty(),
];

test("引擎：一拍全链路（user 落树 → 流式 → assistant 落树 → 谢幕）", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		reg.setResponses(directBeat("云澜垂眸受了半礼。「山门夜巡未归的人，是你？」") as never);
		let partials = 0;
		let end: { aborted: boolean; entryId?: string; error?: string } | null = null;
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"), {
			onDelta: () => partials++,
			onTurnEnd: (info) => (end = info),
		});

		await engine.performTurn("我上前行礼。");

		const branch = sm.getBranch() as Array<{ type: string; message?: { role?: string; content?: unknown } }>;
		const roles = branch.filter((e) => e.type === "message").map((e) => e.message?.role);
		assert.deepEqual(roles, ["user", "assistant"]);
		assert.ok(partials > 0, "流式部分事件应外发");
		assert.ok(end && !end.aborted && !end.error && end.entryId, "谢幕信息应带落树条目 id");
		assert.ok(JSON.stringify(branch).includes("山门夜巡"), "正文在树上");
		assert.equal(engine.isStreaming, false);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});



test("引擎：abort 半拍——已流出的正文落树、标记 aborted", async () => {
	const { cwd, sm } = makeStage();
	// 放慢出字速度，保证 abort 打在流中
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }], tokensPerSecond: 30 });
	try {
		reg.setResponses([
			fauxAssistantMessage("很长的一拍正文，慢慢地流出来，一句接一句，足够被中途打断的长度，再加一句压秤。"),
		]);
		let end: { aborted: boolean; entryId?: string } | null = null;
		let streamed = "";
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"), {
			onDelta: (kind, delta) => {
				if (kind !== "text") return;
				streamed += delta;
				if (streamed.length >= 8 && engine.isStreaming) engine.abort();
			},
			onTurnEnd: (info) => (end = info),
		});
		await engine.performTurn("开演。");

		assert.ok(end, "谢幕必须发生");
		assert.equal((end as { aborted: boolean }).aborted, true, "应标记为中断");
		const asst = (sm.getBranch() as Array<{ type: string; message?: { role?: string; stopReason?: string } }>).find(
			(e) => e.type === "message" && e.message?.role === "assistant",
		);
		assert.ok(asst, "半拍正文仍应落树（用户看过的戏不消失）");
		assert.equal(asst?.message?.stopReason, "aborted");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("引擎：无模型/无用户输入的失败路径走通知，不落错误正文", async () => {
	const { cwd, sm } = makeStage();
	const notices: string[] = [];
	const engine = await makePiEngine({
		cwd,
		sessionManager: sm,
		getModel: () => undefined,
		getAuth: async () => ({}),
		sideStreamFn: streamSimple as unknown as StageStreamFn,
		events: { onNotify: (_l, t) => notices.push(t) },
	});
	await engine.performTurn("你好。");
	assert.ok(notices.some((t) => t.includes("剧情模型")), "无模型应有人话提示");
	const asst = (sm.getBranch() as Array<{ type: string; message?: { role?: string } }>).filter(
		(e) => e.type === "message" && e.message?.role === "assistant",
	);
	assert.equal(asst.length, 0, "不落任何 assistant 消息");
	rmSync(cwd, { recursive: true, force: true });
});

// ---------------- M-A：宽进严出 + 验收报告喂回（取代 M2 幕后精修） ----------------

import { writeFileSync as wf } from "node:fs";
import { rebuildHistory, stateFromBranch, type BranchEntryLike } from "../src/stage/assemble.ts";

/** 在临时舞台上加一个带纪律块（禁词表）的预设 */
const addBannedWordPreset = (cwd: string) => {
	wf(
		join(cwd, "preset.json"),
		JSON.stringify({
			blocks: [{ id: "pol", channel: "system", enabled: true, content: '词汇黑名单 = { "闪过" }' }],
			samplers: {},
		}),
	);
	wf(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "card.json", userName: "沈舟", preset: "preset.json" }));
};


test("引擎：直出正文如实交付，不因预设词表改写模型措辞", async () => {
	const { cwd, sm } = makeStage();
	addBannedWordPreset(cwd);
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		reg.setResponses([
			fauxAssistantMessage("她眼中闪过一丝冷意，收剑入鞘。"),
			fauxScribeEmpty(),
		]);
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"));
		await engine.performTurn("拔剑指向她。");

		const { history } = rebuildHistory(sm.getBranch() as BranchEntryLike[]);
		const finalText = history[history.length - 1].text;
		assert.ok(finalText.includes("闪过"), "模型拒改 → 保留现稿（引擎不替模型做决定）");
		assert.ok(!finalText.includes("就这样吧"), "收笔闲聊不进正文");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});


// ---------------- M3：场记记账（R8 独占 + R4 账本=f(分支)） ----------------


const fauxScribe = (patch: Record<string, unknown>) => fauxAssistantMessage(JSON.stringify({ patch }));



test("引擎记账：中断的半拍不记账（半截正文不进账本）", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }], tokensPerSecond: 30 });
	try {
		reg.setResponses([
			fauxAssistantMessage("很长的一拍正文，慢慢地流出来，一句接一句，足够被中途打断的长度，再加一句压秤。"),
			fauxScribe({ time: "不该被记下的时间" }),
		]);
		let streamed = "";
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"), {
			onDelta: (kind, delta) => {
				if (kind !== "text") return;
				streamed += delta;
				if (streamed.length >= 8 && engine.isStreaming) engine.abort();
			},
		});
		await engine.performTurn("开演。");

		const snaps = (sm.getBranch() as Array<{ type?: string; customType?: string }>).filter(
			(e) => e.type === "custom" && e.customType === "rp-state",
		);
		assert.equal(snaps.length, 0, "中断拍不落账本快照");
		assert.equal(reg.getPendingResponseCount(), 1, "场记那一发根本没发出");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

// ---------------- M3：台上检索工具循环（R2 查资料 + R6 动笔即收敛） ----------------








test("引擎循环：格式尾巴（状态栏占位+catsay）走 text 通道 → 并入定稿正文与持久化时间线", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		reg.setResponses([
			// 当前工具面已撤下 draft_write：正文经 text，查账后输出格式尾巴。
			fauxAssistantMessage(
				[
					fauxThinking("The user decides. Now the status bar and cat commentary."),
					{ type: "text", text: "暮色四合，两人到了溪桥。" },
					fauxToolCall("world_state_get", {}),
				],
				{ stopReason: "toolUse" },
			),
			// 尾巴轮：状态栏占位 + 咪咪点评（预设格式栈，不走 draft_write）
			fauxAssistantMessage(
				"<StatusPlaceHolderImpl/>\n\n<catsay>\n<details><summary>😼咪咪点评</summary>\n选天赋磨叽半天喵呜。\n</details>\n</catsay>",
			),
			fauxScribeEmpty(),
		]);
		const activities: string[] = [];
		let streamed = "";
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"), {
			onActivity: (d) => activities.push(d),
			onDelta: (kind, d) => {
				if (kind === "text") streamed += d;
			},
		});
		await engine.performTurn("往溪桥去。");

		const { history } = rebuildHistory(sm.getBranch() as BranchEntryLike[]);
		// 树上正文 = 用户面定稿：正文 + 状态栏占位 + 咪咪点评都在
		const branch = sm.getBranch() as Array<{
			type: string;
			message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
		}>;
		const lastMsg = [...branch].reverse().find((e) => e.type === "message" && e.message?.role === "assistant");
		const treeText = (lastMsg?.message?.content ?? [])
			.filter((c) => c.type === "text")
			.map((c) => c.text ?? "")
			.join("");
		assert.ok(treeText.includes("暮色四合"), "正文在树上");
		assert.ok(treeText.includes("StatusPlaceHolderImpl"), "状态栏占位并入定稿——不再被过滤");
		assert.ok(treeText.includes("咪咪点评"), "咪咪点评并入定稿——不再被过滤");
		assert.ok(streamed.includes("咪咪点评"), "尾巴也流式上屏过");
		// 模型面历史仍整块剥 catsay（防往拍模仿）——「历史剥、树留」双语义各就位
		assert.ok(history[history.length - 1].text.includes("暮色四合"), "历史含正文");
		assert.ok(!history[history.length - 1].text.includes("咪咪点评"), "历史剥掉格式栈（往拍模仿源）");

		// 时间线随 details 持久化：resync/刷新后尾巴仍在
		const entry = branch.filter((e) => e.type === "message" && e.message?.content).pop();
		const timeline = entry?.message?.details?.rpTimeline as
			| Array<{ kind: string; text?: string; draft?: boolean }>
			| undefined;
		assert.ok(Array.isArray(timeline), "rpTimeline 落树持久化");
		const textSegs = (timeline ?? []).filter((s) => s.kind === "text");
		const tlText = textSegs.map((s) => s.text ?? "").join("\n\n");
		assert.ok(tlText.includes("咪咪点评"), "持久化时间线含尾巴");
		// 当前直出路径保留正文与格式尾巴，并统一带 draft 标记落入持久化时间线。
		assert.ok(textSegs.length >= 1, "正文与格式尾巴完整保留");
		assert.ok(textSegs.every((s) => s.draft === true), "正文段带 draft 标记");
		assert.ok(tlText.includes("暮色四合"), "时间线保留主正文");
		assert.ok(tlText.includes("咪咪点评"), "格式尾巴不能因经过内核丢失");
		assert.ok(!activities.some((a) => a.includes("draft_write")), "直出正文不再刷旧 draft_write 代收提示");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});



test("引擎：模型停手但无正文 → 收拍并通知，不擅自催告续轮", async () => {
	const { cwd, sm } = makeStage();
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "card.json", userName: "沈舟", relayPolicy: { refusalRetry: false } }));
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		reg.setResponses([fauxAssistantMessage(""), fauxAssistantMessage("")]);
		const notices: string[] = [];
		let end: { error?: string } | null = null;
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"), {
			onNotify: (_l, t) => notices.push(t),
			onTurnEnd: (info) => (end = info),
		});
		await engine.performTurn("开演。");

		assert.ok(notices.some((t) => t.includes("未交出任何正文")), "空拍必须有人话通知");
		assert.equal((end as { error?: string } | null)?.error, "no-draft");
		const asst = (sm.getBranch() as Array<{ type: string; message?: { role?: string } }>).filter(
			(e) => e.type === "message" && e.message?.role === "assistant",
		);
		assert.equal(asst.length, 0, "空拍不落树");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});


// ---------------- M4 长局压缩（引擎自管） ----------------

/** 写配置：压缩周期可调 */
const setCompactEvery = (cwd: string, everyNTurns: number) =>
	writeFileSync(
		join(cwd, "liyuan.config.json"),
		JSON.stringify({ card: "card.json", userName: "沈舟", compactEveryNTurns: everyNTurns }),
	);




test("引擎压缩：compactNow() 手动压缩不等周期；流式中拒绝", async () => {
	const { cwd, sm } = makeStage();
	setCompactEvery(cwd, 0); // 自动压缩关闭
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const responses: unknown[] = [];
		for (let i = 1; i <= 8; i++) {
			responses.push(fauxAssistantMessage(`第 ${i} 拍的正文。${"云".repeat(1200)}`));
			responses.push(fauxScribeEmpty());
		}
		reg.setResponses(responses as never);
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"));
		for (let i = 1; i <= 8; i++) await engine.performTurn(`第 ${i} 拍我说的话。`);

		assert.equal(
			(sm.getBranch() as Array<{ customType?: string }>).filter((e) => e.customType === "rp-summary").length,
			0,
			"everyNTurns=0 时不自动压缩",
		);

		reg.setResponses([fauxAssistantMessage("## 前情提要\n手动压缩产出的摘要。")]);
		const r = await engine.compactNow();
		assert.equal(r.kind, "compacted");
		assert.equal(
			(sm.getBranch() as Array<{ customType?: string }>).filter((e) => e.customType === "rp-summary").length,
			1,
			"手动压缩落一条摘要",
		);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("扮演压缩：拍压缩后指示器折算——contextUsage 刷新为压缩后的值（小于 pi 的压缩前值）", async () => {
	const { cwd, sm } = makeStage();
	setCompactEvery(cwd, 0); // 自动压缩关闭，只测手动压缩后的折算
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const responses: unknown[] = [];
		for (let i = 1; i <= 8; i++) {
			responses.push(fauxAssistantMessage(`第 ${i} 拍的正文。${"云".repeat(1200)}`));
			responses.push(fauxScribeEmpty());
		}
		reg.setResponses(responses as never);
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"));
		for (let i = 1; i <= 8; i++) await engine.performTurn(`第 ${i} 拍我说的话。`);

		assert.equal(engine.contextUsage(), undefined, "未压缩时不给折算值——指示器用 pi 的实测占用");

		reg.setResponses([fauxAssistantMessage("## 前情提要\n手动压缩产出的摘要。")]);
		const r = await engine.compactNow();
		assert.equal(r.kind, "compacted");

		const folded = engine.contextUsage();
		assert.ok(folded, "拍压缩后指示器应给出折算值（否则右下角停在压缩前）");
		const piTokens = sessionByEngine.get(engine)!.getSessionStats().contextUsage?.tokens ?? 0;
		assert.ok(folded!.tokens > 0, "折算值为正");
		assert.ok(folded!.tokens < piTokens, `折算后 ${folded!.tokens} 应小于压缩前真实占用 ${piTokens}`);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});



















// ---------------- P7：ask 工具（剧情共创决策） ----------------

test("统一单 Agent 双模式：扮演模式注入 askUser 时同样暴露 ask 工具（与写作模式完全对齐）", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const ctxs: Array<{ tools?: Array<{ name: string }> }> = [];
		reg.setResponses([
			(ctx) => {
				ctxs.push(ctx as never);
				return fauxAssistantMessage("你好。");
			},
			fauxScribeEmpty(),
		]);
		const engine = await makePiEngine({
			cwd,
			sessionManager: sm,
			getModel: () => reg.getModel("faux-rp"),
			getAuth: async () => ({}),
			sideStreamFn: streamSimple as unknown as StageStreamFn,
			askUser: async () => "好",
		});
		await engine.performTurn("开演。");
		const names = (ctxs[0].tools ?? []).map((t) => t.name);
		assert.ok(names.includes("ask"), "扮演模式与写作模式共享 ask 决策工具");
		assert.ok(names.includes("stage_perform"), "扮演模式暴露脱壳演出工具 stage_perform");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});








/**
 * 旁路条目（RpConfig.sideModel → StageEngineDeps.getSideEntry）：
 * 场记/压缩不再跟随剧情模型，模型和思考档都取自连接配置里那一条条目。
 */
test("引擎：旁路调用走 sideEntry 的模型与它自己的档，并按它重取鉴权", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }, { id: "faux-side" }] });
	try {
		reg.setResponses(directBeat("云澜垂眸受了半礼。") as never);
		const calls: Array<{ id: string; reasoning: unknown }> = [];
		const authFor: string[] = [];
		const recording = ((model: { id: string }, ctx: unknown, options: { reasoning?: unknown }) => {
			calls.push({ id: model.id, reasoning: options?.reasoning });
			return (streamSimple as unknown as StageStreamFn)(model as never, ctx as never, options as never);
		}) as unknown as StageStreamFn;

		const engine = await makePiEngine({
			cwd,
			sessionManager: sm,
			getModel: () => reg.getModel("faux-rp") as never,
			getSideEntry: () => ({ model: reg.getModel("faux-side") as never, thinking: "off", label: "flash off" }),
			getAuth: async (m) => {
				authFor.push(String((m as { id: string }).id));
				return {};
			},
			sideStreamFn: recording,
			events: {},
		});
		await engine.performTurn("我上前行礼。");

		assert.ok(calls.some((c) => c.id === "faux-rp"), "台上仍走剧情模型");
		const side = calls.filter((c) => c.id === "faux-side");
		assert.ok(side.length > 0, "场记那一发走旁路条目的模型");
		assert.equal(side[0]!.reasoning, "off", "档取自那条条目，不是引擎自己定的");
		assert.ok(authFor.includes("faux-side"), "鉴权按旁路模型重取，不能沿用剧情模型的 key");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

/** 回归：没配旁路条目时逐字旧行为——旁路仍跟随剧情模型，且不多取一次鉴权 */
test("引擎：未配旁路条目时旁路跟随剧情模型（旧行为不变）", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		reg.setResponses(directBeat("云澜垂眸受了半礼。") as never);
		const ids: string[] = [];
		let authCalls = 0;
		const recording = ((model: { id: string }, ctx: unknown, options: unknown) => {
			ids.push(model.id);
			return (streamSimple as unknown as StageStreamFn)(model as never, ctx as never, options as never);
		}) as unknown as StageStreamFn;

		const engine = await makePiEngine({
			cwd,
			sessionManager: sm,
			getModel: () => reg.getModel("faux-rp") as never,
			getAuth: async () => {
				authCalls++;
				return {};
			},
			sideStreamFn: recording,
			events: {},
		});
		await engine.performTurn("我上前行礼。");

		assert.ok(ids.length > 0 && ids.every((i) => i === "faux-rp"), "全部调用都走剧情模型");
		assert.equal(authCalls, 1, "只按剧情模型取一次鉴权（旁路没换模型就不该重取）");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

/** 第四步：旁路要留下「思考了没有、思考了多久」的痕迹，否则用户无从判断 */
test("引擎：旁路每一发都出回执——思考字数与耗时", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }, { id: "faux-side" }] });
	try {
		reg.setResponses(directBeat("云澜垂眸受了半礼。") as never);
		const activity: string[] = [];
		const engine = await makePiEngine({
			cwd,
			sessionManager: sm,
			getModel: () => reg.getModel("faux-rp") as never,
			getSideEntry: () => ({ model: reg.getModel("faux-side") as never, thinking: "off", label: "flash off" }),
			getAuth: async () => ({}),
			sideStreamFn: streamSimple as unknown as StageStreamFn,
			events: { onActivity: (d) => activity.push(d) },
		});
		await engine.performTurn("我上前行礼。");
		await engine.waitForScribe();

		const receipts = activity.filter((a) => a.includes("旁路"));
		assert.ok(receipts.length > 0, "旁路跑过就得留下回执");
		const r = receipts[0]!;
		assert.ok(r.includes("flash off"), "回执要指名是哪条条目");
		assert.match(r, /思考 \d+ 字/, "思考字数是这行存在的理由");
		assert.match(r, /\d+\.\ds/, "耗时也要有");
		assert.ok(r.includes("档 off"), "请求的档要写出来——它和实际思考字数对不上时才看得见问题");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});



// ---------------- 回归 pi：真实钩子、会话树与工具循环 ----------------

const piDeps = (cwd: string, sm: SessionManager, model: unknown): Omit<StageEngineDeps, "getSession"> & { sessionManager: SessionManager } => ({
	cwd, sessionManager: sm, getModel: () => model as never,
	getAuth: async () => ({}), sideStreamFn: streamSimple as unknown as StageStreamFn,
});
const userEntries = (sm: SessionManager) => sm.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "user");
const assertSessionAligned = (session: AgentSession) => {
	// pi assigns the live custom message and its tree entry separate timestamps.
	// A millisecond boundary is not a content/history mismatch; ordinary message timestamps still match exactly.
	const comparable = (messages: AgentSession["messages"]) => messages.map((message) => {
		if (message.role !== "custom") return message;
		const { timestamp, ...content } = message;
		return content;
	});
	assert.deepEqual(comparable(session.messages), comparable(session.sessionManager.buildSessionContext().messages), "树与 pi 内存必须一致");
};

test("旧工作模式会话：遗留条目读得回来，维护段不再进台前上下文，续演照常", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		// 造一条「工作模式时代」的分支：mode 条目 + 维护轮（user/assistant，带 liyuanMode）+ 原始过程条目
		sm.appendCustomEntry(CONVERSATION_MODE_TYPE, { mode: "authoring", source: "user" });
		sm.appendMessage({ role: "user", content: [{ type: "text", text: "AUTHOR_REQUEST_SENTINEL：把前端改一下。" }], timestamp: Date.now(), details: { liyuanMode: "authoring" } });
		sm.appendCustomEntry(CONVERSATION_PROCESS_TYPE, {
			requestId: "old-work-turn", mode: "authoring",
			message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "write", arguments: { path: "web/src/a.ts", content: "NATIVE_EDIT_SENTINEL" } }] },
		});
		sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "AUTHOR_REPORT_SENTINEL：改好了。" }], timestamp: Date.now(), details: { liyuanMode: "authoring", liyuanAuthoringReply: true } });
		sm.flush();
		assert.equal(conversationMode(sm.getBranch() as never), "authoring", "树上遗留的值照旧读得回来");

		const engine = await makePiEngine(piDeps(cwd, sm, reg.getModel("faux-rp")), false, true);
		assert.equal(engine.mode, "roleplay", "运行视图按扮演走——工作模式没有入口了");
		reg.setResponses([
			(ctx) => {
				assert.doesNotMatch(JSON.stringify(ctx.messages), /【写卡维护】|AUTHOR_REQUEST_SENTINEL|AUTHOR_REPORT_SENTINEL|NATIVE_EDIT_SENTINEL/, "维护段与工具过程都不进台前上下文");
				assert.ok(!ctx.tools.some((t: any) => ["conversation_mode", "lorebook_write"].includes(t.name)));
				return fauxAssistantMessage("她仍在山门旁等你。");
			},
			fauxScribeEmpty(),
		]);
		await engine.performTurn("走到山门前。");
		assert.match(rebuildHistory(sm.getBranch()).history.at(-1)!.text, /山门旁/);
		assert.doesNotMatch(JSON.stringify(rebuildHistory(sm.getBranch()).history), /AUTHOR_REQUEST_SENTINEL/, "维护文本不进 story 流");
		assert.match(JSON.stringify(authoringHistory(sm.getBranch())), /AUTHOR_REQUEST_SENTINEL.*NATIVE_EDIT_SENTINEL/s, "原始记录仍在共享会话里（旧会话读得回来）");
	} finally { reg.unregister(); rmSync(cwd, { recursive: true, force: true }); }
});

test("统一单 Agent 工具面：扮演模式共享完整工作区工具 + stage_perform，仍屏蔽已废弃旧工具", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-tools-face-"));
	const cardDir = join(cwd, "cards", "云澜");
	mkdirSync(cardDir, { recursive: true });
	writeFileSync(join(cardDir, "云澜.json"), JSON.stringify({ data: { name: "云澜", description: "{{user}}的师姐", first_mes: "你来了。" } }));
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "cards/云澜/云澜.json", userName: "沈舟" }));
	mkdirSync(join(cwd, ".liyuan"), { recursive: true });
	const sm = SessionManager.create(cwd, join(cwd, "sessions"));
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const engine = await makePiEngine({
			...piDeps(cwd, sm, reg.getModel("faux-rp")),
			loadPanels: () => ({}), writePanel: () => ({ ok: true, created: true, reopened: false, activeCount: 1, overLimit: false }), closePanel: () => ({ ok: true }),
			loadWorldline: () => ({ saves: [] }) as never,
			storeSave: () => null,
			media: true,
			ttsAvailable: () => true,
			getStateFile: () => join(cwd, "state.json"),
			askUser: async () => undefined,
		}, false, true);
		const seen: string[] = [];
		reg.setResponses([
			(ctx) => { seen.push(...ctx.tools.map((t: any) => t.name)); return fauxAssistantMessage("她点了点头。"); },
			fauxScribeEmpty(),
		]);
		await engine.performTurn("继续走。");
		for (const gone of [
			"conversation_mode", "lorebook_search", "lorebook_read", "lorebook_list", "lorebook_files", "lorebook_toggle", "lorebook_mount",
			"lorebook_write", "lorebook_update", "lorebook_delete", "lorebook_create",
			"memory_read", "memory_list", "memory_add", "memory_delete", "memory_update",
			"card_project", "story_compose",
			"draft_write", "draft_append", "draft_read", "draft_search", "draft_edit", "draft_seal",
			"previous_draft_read", "previous_draft_edit", "beat_plan",
			"panel_write", "panel_read", "panel_close",
			"worldline_list", "worldline_store",
			"show_image", "show_audio", "show_video", "show_html", "tts",
		]) {
			assert.ok(!seen.includes(gone), `台上不该有已废弃工具 ${gone}`);
		}
		for (const expected of ["read", "write", "edit", "ls", "grep", "find", "json_query", "memory_search", "world_state_get", "world_state_update", "stage_perform", "update_plan", "ask"]) {
			assert.ok(seen.includes(expected), `统一扮演模式应暴露 ${expected}`);
		}
	} finally { reg.unregister(); rmSync(cwd, { recursive: true, force: true }); }
});

test("pi：工具过程持久化但扮演隐藏；重生成复用同一 user 并隔离旧分支", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const contexts: any[] = [];
		reg.setResponses([
			fauxAssistantMessage([fauxThinking("先查账。"), fauxToolCall("world_state_get", {})], { stopReason: "toolUse" }),
			(ctx) => { contexts.push(ctx); return fauxAssistantMessage("她踏上旧桥。"); },
			fauxScribe({ location: "旧桥" }),
		]);
		const ends: any[] = [];
		const startedTools: string[] = [];
		let turnStarts = 0;
		const engine = await makePiEngine({
			...piDeps(cwd, sm, reg.getModel("faux-rp")),
			events: {
				onTurnStart: () => { turnStarts++; },
				onToolStart: (name) => startedTools.push(name),
				onTurnEnd: (info) => ends.push(info),
			},
		});
		const session = sessionByEngine.get(engine)!;
		await engine.performTurn("到桥边去。");
		assert.ok(ends[0]?.entryId && !ends[0]?.error);
		assert.equal(turnStarts, 1);
		assert.equal(ends.length, 1);
		assert.deepEqual(startedTools, ["world_state_get"]);
		assert.ok(contexts[0].messages.some((message: any) => message.role === "toolResult" && JSON.stringify(message.content).includes("RAW:")));
		const user = userEntries(sm)[0]!;
		const variants = () => listReplyVariants(sm.getEntries().map((e) => ({ ...e, role: e.type === "message" ? e.message.role : undefined })), user.id, sm.getLeafId());
		assert.equal(variants().length, 1, "原始过程条目不打断回复变体寻址");
		assert.ok(sm.getBranch().some((e) => e.type === "custom" && e.customType === CONVERSATION_PROCESS_TYPE));
		assert.equal(sm.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "toolResult").length, 0);
		assertSessionAligned(session);

		session.setLeaf(user.id);
		reg.setResponses([
			(ctx) => { contexts.push(ctx); return fauxAssistantMessage("她留在岸上。"); },
			fauxScribeEmpty(),
		]);
		await engine.regenerate();
		assert.ok(ends[1]?.entryId && !ends[1]?.error);
		assert.equal(userEntries(sm).length, 1, "重生成不能追加第二条用户输入");
		assert.equal(variants().length, 2, "两次生成各自保留原始过程与最终回复");
		assert.ok(!JSON.stringify(contexts[1].messages).includes("她踏上旧桥"), "旧回复不能进入新变体");
		assert.ok(!JSON.stringify(contexts[1].messages).includes("旧桥"), "旧变体的账本不能泄漏");
		assertSessionAligned(session);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("引擎：导演备注随本拍装配送达、不落树、一次即焚（PLAN-DIRECTOR-NOTE）", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const contexts: any[] = [];
		reg.setResponses([
			...directBeat((ctx) => { contexts.push(ctx); return fauxAssistantMessage("第一拍。"); }),
			...directBeat((ctx) => { contexts.push(ctx); return fauxAssistantMessage("第二拍。"); }),
		] as never);
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"));

		await engine.performTurn("我上前行礼。", "让她傲娇一点，别急着答应。");
		await engine.performTurn("我再走近一步。");

		const first = JSON.stringify(contexts[0].messages);
		const second = JSON.stringify(contexts[1].messages);
		assert.ok(first.includes("【导演备注】") && first.includes("让她傲娇一点"), "第一拍送模带备注");
		assert.ok(!second.includes("【导演备注】"), "备注一次即焚，下一拍不带");
		const users = (sm.getBranch() as any[]).filter((e) => e.type === "message" && e.message?.role === "user");
		assert.equal(users.length, 2, "两拍各一条原话");
		assert.ok(!JSON.stringify(users.map((e) => e.message.content)).includes("导演备注"), "树上只有原话，备注不落树");
		// 只作显示的记录：随回复落 details.rpNotes（前端在用户气泡下渲染备注小气泡；模型看不见）
		const asst = (sm.getBranch() as any[]).filter((e) => e.type === "message" && e.message?.role === "assistant");
		assert.deepEqual(asst[0]?.message?.details?.rpNotes, ["让她傲娇一点，别急着答应。"], "第一拍回复记下备注");
		assert.equal(asst[1]?.message?.details?.rpNotes, undefined, "无备注的拍不记");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("引擎：重 roll 带导演备注（regenerate 路径），树上仍只有原话", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const contexts: any[] = [];
		reg.setResponses(directBeat((ctx) => { contexts.push(ctx); return fauxAssistantMessage("第一版。"); }) as never);
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"));
		await engine.performTurn("我推开门。");

		// 重 roll：叶钉回 user（与 regenerateSwipe 同形），带备注再生成
		const session = sessionByEngine.get(engine)!;
		const user = (sm.getBranch() as any[]).find((e) => e.type === "message" && e.message?.role === "user");
		session.setLeaf(user.id);
		reg.setResponses(directBeat((ctx) => { contexts.push(ctx); return fauxAssistantMessage("第二版。"); }) as never);
		await engine.regenerate("更冷淡一些，别马上软化。");

		const rolled = JSON.stringify(contexts[1].messages);
		assert.ok(rolled.includes("【导演备注】") && rolled.includes("更冷淡一些"), "重 roll 送模带备注");
		const users = (sm.getBranch() as any[]).filter((e) => e.type === "message" && e.message?.role === "user");
		assert.equal(users.length, 1, "重 roll 不追加用户输入");
		assert.ok(!JSON.stringify(users[0].message.content).includes("导演备注"), "备注不落树");
		assert.equal(listReplyVariants(sm.getEntries().map((e) => ({ ...e, role: e.type === "message" ? e.message.role : undefined })), user.id, sm.getLeafId()).length, 2, "两条变体各自保留");
		// 记录挂在**变体**上：重 roll 出的新回复带自己的备注（切变体时气泡跟着变）
		const asst = (sm.getBranch() as any[]).filter((e) => e.type === "message" && e.message?.role === "assistant");
		assert.deepEqual(asst[asst.length - 1]?.message?.details?.rpNotes, ["更冷淡一些，别马上软化。"], "重 roll 变体记下备注");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("项目级记忆与前情：记忆/*.md、MEMORY.md 与前情提要同项目跨会话可见、跨项目物理隔离", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-chat-mem-"));
	const cardDir = join(cwd, "cards", "云澜");
	mkdirSync(cardDir, { recursive: true });
	writeFileSync(join(cardDir, "云澜.json"), JSON.stringify({ data: { name: "云澜", description: "{{user}}的师姐", first_mes: "你来了。" } }));
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "cards/云澜/云澜.json", userName: "沈舟" }));
	mkdirSync(join(cwd, ".liyuan"), { recursive: true });
	const chat1SessDir = join(cardDir, "对话", "chat-1", "会话");
	const chat2SessDir = join(cardDir, "对话", "chat-2", "会话");
	mkdirSync(chat1SessDir, { recursive: true });
	mkdirSync(chat2SessDir, { recursive: true });
	mkdirSync(join(cardDir, "对话", "chat-1", "记忆"), { recursive: true });
	writeFileSync(join(cardDir, "对话", "chat-1", "记忆", "东门之约.md"), "明日清晨在东门等候沈舟。\n", "utf8");
	writeFileSync(join(cardDir, "对话", "chat-1", "记忆", "MEMORY.md"), "- [东门之约](东门之约.md) — 明日清晨在东门等候沈舟。\n", "utf8");
	writeFileSync(join(cardDir, "对话", "chat-1", "APPEND_SYSTEM.md"), "CHAT1_LOCAL_RULE_SENTINEL", "utf8");
	writeFileSync(join(cardDir, "对话", "chat-1", "前情提要.md"), "CHAT1_SUMMARY_SENTINEL", "utf8");
	const sm1a = SessionManager.create(cwd, chat1SessDir);
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const engine1a = await makePiEngine(piDeps(cwd, sm1a, reg.getModel("faux-rp")), false, true);
		let sys1a = "";
		let msgs1a = "";
		reg.setResponses([
			(ctx) => {
				sys1a = String(ctx.systemPrompt ?? "");
				msgs1a = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("她收起了信物。");
			},
			fauxScribeEmpty(),
		]);
		await engine1a.performTurn("记住东门的约定。");
		assert.doesNotMatch(sys1a, /CHAT1_LOCAL_RULE_SENTINEL/, "工作区/项目级旧 APPEND_SYSTEM.md 已停止注入");
		assert.match(sys1a, /东门之约\.md/, "项目 1 装配含项目级 MEMORY.md 索引");
		assert.match(msgs1a, /CHAT1_SUMMARY_SENTINEL/, "项目 1 新会话自动接力读取项目级前情提要.md");

		// 同一项目 chat-1 下新建第二个会话 sm1b：立即看到 MEMORY.md 索引与前情提要.md
		const sm1b = SessionManager.create(cwd, chat1SessDir);
		const engine1b = await makePiEngine(piDeps(cwd, sm1b, reg.getModel("faux-rp")), false, true);
		let sys1b = "";
		let msgs1b = "";
		reg.setResponses([
			(ctx) => {
				sys1b = String(ctx.systemPrompt ?? "");
				msgs1b = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("她已在东门等候。");
			},
			fauxScribeEmpty(),
		]);
		await engine1b.performTurn("我来到东门。");
		assert.doesNotMatch(sys1b, /CHAT1_LOCAL_RULE_SENTINEL/, "项目级旧 APPEND_SYSTEM.md 不再注入");
		assert.match(sys1b, /东门之约\.md/, "同项目新会话常驻看到 MEMORY.md 索引");
		assert.match(msgs1b, /CHAT1_SUMMARY_SENTINEL/, "同项目新会话继承项目级前情提要");

		// 切换到同卡另一个项目 chat-2：完全隔离，不见 chat-1 的 MEMORY.md 与前情提要
		const sm2 = SessionManager.create(cwd, chat2SessDir);
		const engine2 = await makePiEngine(piDeps(cwd, sm2, reg.getModel("faux-rp")), false, true);
		let sys2 = "";
		let msgs2 = "";
		reg.setResponses([
			(ctx) => {
				sys2 = String(ctx.systemPrompt ?? "");
				msgs2 = JSON.stringify(ctx.messages);
				return fauxAssistantMessage("初次见面。");
			},
			fauxScribeEmpty(),
		]);
		await engine2.performTurn("你好。");
		assert.doesNotMatch(sys2, /CHAT1_LOCAL_RULE_SENTINEL|东门之约/, "不同项目间 MEMORY.md 完全隔离");
		assert.doesNotMatch(msgs2, /CHAT1_SUMMARY_SENTINEL/, "不同项目间前情提要完全隔离");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("pi：缺少稿件版本的调用由原生 schema 拒绝，模型可改走正文通道", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		let result: any;
		reg.setResponses([
			fauxAssistantMessage([fauxToolCall("draft_write", { content: "这份未受理的稿不应上屏。" })], { stopReason: "toolUse" }),
			(ctx) => { result = ctx.messages.findLast((message: any) => message.role === "toolResult"); return fauxAssistantMessage("她打开窗。"); },
			fauxScribeEmpty(),
		]);
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"));
		await engine.performTurn("继续。");
		assert.equal(result.isError, true);
		const history = rebuildHistory(sm.getBranch() as BranchEntryLike[]).history;
		assert.equal(history.at(-1)?.text, "她打开窗。");
		assertSessionAligned(sessionByEngine.get(engine)!);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("内核：49 轮工具后第 50 轮撤工具只再请求一次；不新增催告或续轮指令", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		let lastContext: any;
		reg.setResponses([
			...Array.from({ length: 49 }, (_, idx) =>
				fauxAssistantMessage([fauxToolCall("write", { path: `memory/step-${idx + 1}.md`, content: `第 ${idx + 1} 步` })], { stopReason: "toolUse" }),
			),
			(ctx) => { lastContext = ctx; return fauxAssistantMessage("天色已晚。"); },
			fauxScribeEmpty(),
		]);
		let calls = 0;
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"), {
			onToolStart: () => { calls++; },
		});
		const session = sessionByEngine.get(engine)!;
		await engine.performTurn("看看周围。");
		assert.equal(calls, 49);
		assert.equal(lastContext.tools?.length ?? 0, 0);
		assert.equal(
			lastContext.messages.filter((message: any) => message.role === "user" && !message.details?.liyuanStepNotice).length,
			1,
			"会话内只有本拍用户输入，步数上限提醒仅作瞬态 liyuanStepNotice 不落树",
		);
		assert.equal(userEntries(sm).length, 1);
		assert.equal(reg.getPendingResponseCount(), 0);
		assertSessionAligned(session);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("内核：撤工具后模型仍给工具调用，也在第 50 次回应停止", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		reg.setResponses([
			...Array.from({ length: 50 }, (_, idx) =>
				fauxAssistantMessage([fauxToolCall("write", { path: `memory/step-${idx + 1}.md`, content: `第 ${idx + 1} 步` })], { stopReason: "toolUse" }),
			),
			fauxAssistantMessage("这一发不该消耗。"),
		]);
		const engine = await makeEngine(cwd, sm, reg.getModel("faux-rp"));
		await engine.performTurn("看看周围。");
		assert.equal(reg.getPendingResponseCount(), 1);
		assertSessionAligned(sessionByEngine.get(engine)!);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("pi：忙时排队的下一拍在前拍落树后装配", { timeout: 5000 }, async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	const entered = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	try {
		let secondContext: any;
		reg.setResponses([
			fauxAssistantMessage([fauxToolCall("memory_search", { query: "门槛" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("她跨过门槛。"), fauxScribe({ location: "门内" }),
			(ctx) => { secondContext = ctx; return fauxAssistantMessage("她停在廊下。"); }, fauxScribeEmpty(),
		]);
		const ends: any[] = [];
		const engine = await makePiEngine({
			...piDeps(cwd, sm, reg.getModel("faux-rp")),
			searchMemory: async () => {
				entered.resolve();
				await resume.promise;
				return [{ text: "门槛旧事" }];
			},
			events: { onTurnEnd: info => ends.push(info) },
		});
		const first = engine.performTurn("往前走。");
		await entered.promise;
		await engine.performTurn("进门以后停下。");
		assert.equal(userEntries(sm).length, 1);
		resume.resolve();
		await first;
		assert.equal(ends.length, 2);
		assert.ok(ends.every(info => info.entryId && !info.error));
		assert.equal(userEntries(sm).length, 2);
		assert.ok(JSON.stringify(secondContext.messages).includes("她跨过门槛"));
		assert.ok(JSON.stringify(secondContext.messages).includes("门内"));
		assertSessionAligned(sessionByEngine.get(engine)!);
	} finally {
		resume.resolve();
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("pi：错误与空回复不存过程正文，后续拍仍可继续", async () => {
	const { cwd, sm } = makeStage();
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "card.json", userName: "沈舟", relayPolicy: { refusalRetry: false } }));
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const ends: any[] = [];
		const engine = await makePiEngine({ ...piDeps(cwd, sm, reg.getModel("faux-rp")), events: { onTurnEnd: info => ends.push(info) } });
		for (const response of [fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider unavailable" }), fauxAssistantMessage("")]) {
			reg.setResponses([response]);
			await engine.performTurn("继续。");
			assertSessionAligned(sessionByEngine.get(engine)!);
		}
		assert.ok(ends[0].error.includes("provider unavailable"));
		assert.equal(ends[1].error, "no-draft");
		assert.equal(sm.getEntries().filter(entry => entry.type === "message" && entry.message.role === "assistant").length, 0);
		reg.setResponses(directBeat("雨停了。") as never);
		await engine.performTurn("等雨停。");
		assert.ok(ends[2].entryId && !ends[2].error);
		assertSessionAligned(sessionByEngine.get(engine)!);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("pi SDK：真实 HTTP 请求保留上下文、鉴权、工具续轮与采样隔离（主循环稳健，stage_perform 独享扮演采样）", { timeout: 15000 }, async () => {
	const { cwd, sm } = makeStage();
	const requests: any[] = [];
	const auth: unknown[] = [];
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		requests.push(JSON.parse(raw));
		auth.push(req.headers.authorization);
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const idx = requests.length;
		const delta =
			idx === 1
				? { role: "assistant", tool_calls: [{ index: 0, id: "call-native", type: "function", function: { name: "world_state_get", arguments: "{}" } }] }
				: idx === 2
					? { role: "assistant", tool_calls: [{ index: 0, id: "call-perform", type: "function", function: { name: "stage_perform", arguments: JSON.stringify({ instruction: "她收起地图。" }) } }] }
					: { role: "assistant", content: "她收起了地图。" };
		const reason = idx <= 2 ? "tool_calls" : "stop";
		for (const [part, fin] of [[delta, null], [{}, reason]]) {
			res.write(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1, model: "native-test", choices: [{ index: 0, delta: part, finish_reason: fin }] })}\n\n`);
		}
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	try {
		writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "card.json", userName: "沈舟", samplers: { temperature: 0.37, top_p: 0.71 } }));
		const model = { ...getModel("openai", "gpt-4o-mini")!, api: "openai-completions", provider: "native-test", id: "native-test", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
		const side: StageStreamFn = () => ({ async *[Symbol.asyncIterator]() { yield { type: "done", message: fauxScribeEmpty() }; }, result: async () => fauxScribeEmpty() });
		const ends: any[] = [];
		const engine = await makePiEngine({ ...piDeps(cwd, sm, model), sideStreamFn: side, events: { onTurnEnd: info => ends.push(info) } }, true);
		await engine.performTurn("收起地图。");
		assert.equal(ends[0].error, undefined);
		assert.ok(ends[0].entryId && !ends[0].error);
		assert.equal(requests.length, 3);
		assert.deepEqual(auth, ["Bearer test-key", "Bearer test-key", "Bearer test-key"]);
		// 主 Agent 两跳保持稳健采样（不污染扮演预设激进采样），同时保留工具续轮与角色卡设定
		for (const body of requests.slice(0, 2)) {
			assert.equal(body.temperature, undefined);
			assert.equal(body.top_p, undefined);
			assert.ok(body.tools.some((tool: any) => tool.function.name === "world_state_get"));
			assert.ok(JSON.stringify(body.messages).includes("沈舟的师姐"));
			assert.ok(JSON.stringify(body.messages).includes("收起地图"));
		}
		assert.ok(requests[1].messages.some((message: any) => message.role === "tool" && message.tool_call_id === "call-native"));
		// 第 3 跳为脱壳纯文本 stage_perform 子代理：零工具，独享扮演采样参数（0.37 / 0.71）
		assert.equal(requests[2].tools, undefined);
		assert.equal(requests[2].temperature, 0.37);
		assert.equal(requests[2].top_p, 0.71);
		assertSessionAligned(sessionByEngine.get(engine)!);
	} finally {
		await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("双端工具清场：扮演与写作模式均不再暴露媒体交付（show_image/audio/video/html/tts）、旧面板（panel_*）与 card_list，写作保留 V3 核心工具", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-tool-prune-both-")));
	const ws = createBlankWorkspace(cwd, { name: "云澜", description: "{{user}}的师姐", firstMes: "你来了。" });
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: `cards/${ws.id}/card.json`, workspace: ws.id, userName: "沈舟" }));
	const rpSessDir = join(ws.dir, ".liyuan", "sessions");
	const agSessDir = join(ws.dir, ".liyuan", "agent-sessions");
	mkdirSync(rpSessDir, { recursive: true });
	mkdirSync(agSessDir, { recursive: true });
	const rpSm = SessionManager.create(cwd, rpSessDir);
	const agSm = SessionManager.create(cwd, agSessDir);
	const reg = registerFauxProvider({ models: [{ id: "faux-clean" }] });
	try {
		const rpSeen: string[] = [];
		const agSeen: string[] = [];
		const sharedExtra = {
			media: true,
			ttsAvailable: () => true,
			applyStatePatch: () => ({ state: defaultState(), applied: [], warnings: [] }),
			askUser: async () => "ok",
			loadPanels: () => ({}),
			writePanel: () => ({ ok: true as const, created: true, reopened: false, activeCount: 1, overLimit: false }),
			closePanel: () => ({ ok: true }),
			authoring: {
				project: async () => ({ ok: true }),
				createCard: () => ({ name: "x", path: "cards/x/card.json" }),
				listCards: () => ({ cards: [], current: "" }),
			},
			projectControl: { discover: () => [], call: async () => ({ ok: true, status: 200, body: {} }) },
		};
		reg.setResponses([
			(ctx: any) => {
				rpSeen.push(...(ctx.tools ?? []).map((t: any) => t.name));
				return fauxAssistantMessage("她展开地图。");
			},
			fauxScribeEmpty(),
			(ctx: any) => {
				agSeen.push(...(ctx.tools ?? []).map((t: any) => t.name));
				return fauxAssistantMessage("工具面已就绪。");
			},
		] as never);

		const rpEngine = await makePiEngine({ ...piDeps(cwd, rpSm, reg.getModel("faux-clean")), ...sharedExtra }, false, true);
		await rpEngine.performTurn("给我看地图。");
		await rpEngine.waitForScribe();

		const agEngine = await makePiEngine({ ...piDeps(cwd, agSm, reg.getModel("faux-clean")), ...sharedExtra }, false, true);
		await agEngine.performTurn("核对工具清单。");

		const removedBoth = [
			"show_image", "show_audio", "show_video", "show_html", "tts",
			"panel_write", "panel_read", "panel_close",
			"card_list",
		];
		for (const gone of removedBoth) {
			assert.ok(!rpSeen.includes(gone), `扮演模式不应暴露 ${gone}`);
			assert.ok(!agSeen.includes(gone), `写作模式不应暴露 ${gone}`);
		}
		for (const keep of [
			"story_compose", "update_plan", "ask", "project_control",
			"world_state_get", "world_state_update", "memory_search",
			"card_overview", "card_check", "card_preview", "card_create",
			"read", "write", "edit", "ls", "find", "grep", "bash", "json_query",
		]) {
			assert.ok(agSeen.includes(keep), `写作模式应保留核心工具 ${keep}`);
		}
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("内核：session.reload 后无需外部连接重绑，仍照常走统一内核循环", async () => {
	const { cwd, sm } = makeStage();
	const model = getModel("anthropic", "claude-sonnet-4-5")!;
	const responses = [fauxAssistantMessage("她翻开第一页。"), fauxScribeEmpty(), fauxAssistantMessage("她翻到第二页。"), fauxScribeEmpty()];
	const stream: StageStreamFn = () => {
		const message = responses.shift()!;
		return { async *[Symbol.asyncIterator]() { yield { type: "done", message }; }, result: async () => message };
	};
	try {
		const ends: any[] = [];
		const engine = await makePiEngine({ ...piDeps(cwd, sm, model), sideStreamFn: stream, events: { onTurnEnd: info => ends.push(info) } });
		const session = sessionByEngine.get(engine)!;
		await engine.performTurn("打开书。");
		await session.reload();
		await engine.performTurn("翻一页。");
		assert.ok(ends.every(info => info.entryId && !info.error));
		assert.equal(ends.length, 2);
		assertSessionAligned(session);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("扮演直出：只读工具查档两侧的直接正文完整保留", async () => {
	const { cwd, sm } = makeStage(); const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		reg.setResponses([
			fauxAssistantMessage([{ type: "text", text: "她握住窗闩。" }, fauxToolCall("world_state_get", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("她推开窗。"), fauxScribeEmpty(),
		]);
		const engine = await makePiEngine(piDeps(cwd, sm, reg.getModel("faux-rp")));
		await engine.performTurn("继续演。");
		const lastAsst = [...(sm.getBranch() as any[])].reverse().find((e) => e.type === "message" && e.message?.role === "assistant");
		const persisted = (lastAsst?.message?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
		assert.equal(persisted, "她握住窗闩。\n\n她推开窗。");
		const tl = (lastAsst?.message?.details?.rpTimeline ?? []) as Array<{ kind: string; text?: string }>;
		assert.equal(tl.filter((s) => s.kind === "text").map((s) => s.text).join(""), "她握住窗闩。她推开窗。");
	} finally { reg.unregister(); rmSync(cwd, { recursive: true, force: true }); }
});

test("pi：半截报错自动重试从断点继续（保留已生成前半截、不清屏重来），content_filter 截断处完整落盘", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		let clears = 0;
		let streamed = "";
		let end: any = null;
		const engine = await makePiEngine({
			...piDeps(cwd, sm, reg.getModel("faux-rp")),
			events: {
				onDelta: (kind, delta) => { if (kind === "text") streamed += delta; },
				onStreamClear: () => clears++,
				onTurnEnd: (info) => (end = info),
			},
		});
		const session = sessionByEngine.get(engine)!;
		assert.equal(session.settingsManager.getRetrySettings().maxRetries, 5, "默认重试上限为 5 次");
		session.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 5, baseDelayMs: 1 } });

		const seenContexts: any[] = [];
		reg.setResponses([
			fauxAssistantMessage("云散月明，", { stopReason: "error", errorMessage: "上游网关连接中断" }),
			(ctx: any) => {
				seenContexts.push(ctx);
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "502 Bad Gateway" });
			},
			(ctx: any) => {
				seenContexts.push(ctx);
				return fauxAssistantMessage("她推窗望向山道。");
			},
		] as never);

		await engine.performTurn("推窗。");
		assert.ok(end && !end.error && end.entryId, "断点续写重试成功后应正常落树");
		assert.equal(clears, 0, "已有半截正文时重试不得触发 onStreamClear 清空屏幕");
		assert.equal(streamed, "云散月明，她推窗望向山道。", "流式输出应无缝拼接前半截与续写后半截");
		assert.ok(
			seenContexts.length >= 2 && JSON.stringify(seenContexts[0].messages).includes("云散月明，"),
			"续写请求上下文必须携带已生成的前半截内容",
		);
		const replies = sm.getBranch().filter((e) => e.type === "message" && e.message.role === "assistant") as any[];
		assert.equal(replies.length, 1);
		assert.equal(replies[0].message.content.find((c: any) => c.type === "text")?.text, "云散月明，她推窗望向山道。");
		assert.equal(replies[0].message.stopReason, "stop");
		assertSessionAligned(session);

		// 验证 content_filter 在输出接近完成时报错：重试若仍被拦截，已输出内容必须完整保留落树，绝不丢失
		streamed = "";
		end = null;
		reg.setResponses([
			fauxAssistantMessage("长街灯火次第亮起，她转身步入茶楼。", {
				stopReason: "error",
				errorMessage: "Provider finish_reason: content_filter",
			}),
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "Provider finish_reason: content_filter",
			}),
		] as never);
		await engine.performTurn("进茶楼。");
		assert.ok(end?.entryId, "content_filter 截断后已生成内容必须落盘生成 entryId");
		const allReplies = sm.getBranch().filter((e) => e.type === "message" && e.message.role === "assistant") as any[];
		assert.equal(allReplies.length, 2);
		assert.equal(
			allReplies[1].message.content.find((c: any) => c.type === "text")?.text,
			"长街灯火次第亮起，她转身步入茶楼。",
		);
		assert.equal(allReplies[1].message.stopReason, "stop", "落盘消息 stopReason 必须归一为 stop 以免后续轮次被过滤");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("pi（agent 写作模式）：content_filter 截断与半截报错断点续写均完整保留已输出内容", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		let clears = 0;
		let streamed = "";
		let end: any = null;
		const engine = await makePiEngine({
			...piDeps(cwd, sm, reg.getModel("faux-rp")),
			events: {
				onDelta: (kind, delta) => { if (kind === "text") streamed += delta; },
				onStreamClear: () => clears++,
				onTurnEnd: (info) => (end = info),
			},
		});
		const session = sessionByEngine.get(engine)!;
		session.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 5, baseDelayMs: 1 } });

		// 1. 写作模式输出完毕末尾报 content_filter（重试返回空 content_filter 后停在截断处）：正文完整保留
		reg.setResponses([
			fauxAssistantMessage("第一章大纲已整理完毕，共分三幕。", {
				stopReason: "error",
				errorMessage: "Provider finish_reason: content_filter",
			}),
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "Provider finish_reason: content_filter",
			}),
		] as never);
		await engine.performTurn("整理第一章大纲。", undefined, { mode: "agent" });
		assert.ok(end?.entryId, "写作模式 content_filter 报错后必须保存已生成的正文");
		assert.equal(clears, 0);
		let replies = sm.getBranch().filter((e) => e.type === "message" && e.message.role === "assistant") as any[];
		assert.equal(replies.length, 1);
		assert.equal(replies[0].message.content.find((c: any) => c.type === "text")?.text, "第一章大纲已整理完毕，共分三幕。");
		assert.equal(replies[0].message.stopReason, "stop");

		// 2. 写作模式半截断流后自动续写：前半截 + 后半截无缝合并
		streamed = "";
		end = null;
		reg.setResponses([
			fauxAssistantMessage("第二章聚焦男主入京，", {
				stopReason: "error",
				errorMessage: "Provider finish_reason: network_error",
			}),
			fauxAssistantMessage("在城门偶遇旧友。"),
		] as never);
		await engine.performTurn("继续整理第二章。", undefined, { mode: "agent" });
		assert.ok(end && !end.error && end.entryId, "写作模式断点续写成功后应无错收尾");
		assert.equal(streamed, "第二章聚焦男主入京，在城门偶遇旧友。");
		replies = sm.getBranch().filter((e) => e.type === "message" && e.message.role === "assistant") as any[];
		assert.equal(replies.length, 2);
		assert.equal(replies[1].message.content.find((c: any) => c.type === "text")?.text, "第二章聚焦男主入京，在城门偶遇旧友。");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("刀1 · getPromptFragments 经 StageEngine 真实送模链路精确注入 system / depth / after 并剥除预填", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		let turn = 0;
		let capturedSys = "";
		let capturedMsgs: Array<{ role: string; text: string }> = [];
		const engine = await makePiEngine({
			...piDeps(cwd, sm, reg.getModel("faux-rp")),
			getPromptFragments: () =>
				turn === 2
					? [
							{ id: "s1", placement: "system", role: "system", text: "KNIFE1_SYS_FRAG" },
							{ id: "d1", placement: "depth", role: "system", text: "KNIFE1_DEPTH1_FRAG", depth: 1, order: 10 },
							{ id: "a1", placement: "after", role: "system", text: "KNIFE1_AFTER_FRAG" },
							{ id: "pf", placement: "after", role: "assistant", text: "KNIFE1_PREFILL_SHOULD_DROP" },
						]
					: [],
		});
		turn = 1;
		reg.setResponses([fauxAssistantMessage("第一拍助手回复。"), fauxScribeEmpty()]);
		await engine.performTurn("第一拍用户输入。");

		turn = 2;
		reg.setResponses([
			(ctx) => {
				capturedSys = String(ctx.systemPrompt ?? "");
				capturedMsgs = (ctx.messages as Array<{ role: string; content: Array<{ text?: string }> }>).map((m) => ({
					role: m.role,
					text: m.content.map((c) => c.text ?? "").join(""),
				}));
				return fauxAssistantMessage("第二拍助手回复。");
			},
			fauxScribeEmpty(),
		]);
		await engine.performTurn("第二拍用户输入。");

		const roleIdx = capturedSys.indexOf("# 扮演模式");
		const fragIdx = capturedSys.indexOf("KNIFE1_SYS_FRAG");
		assert.ok(fragIdx >= 0 && roleIdx > fragIdx, "system 片段进入统一 systemPrompt 最前沿（位于模式说明之前）");
		const d1Idx = capturedMsgs.findIndex((m) => m.text.includes("KNIFE1_DEPTH1_FRAG"));
		const u2Idx = capturedMsgs.findIndex((m) => m.text.includes("第二拍用户输入"));
		assert.ok(d1Idx >= 0 && u2Idx > d1Idx, "depth=1 片段落于第二拍用户输入之前");
		assert.ok(capturedMsgs[u2Idx]!.text.includes("KNIFE1_AFTER_FRAG"), "after 片段落于末端");
		assert.equal(capturedMsgs.some((m) => m.text.includes("KNIFE1_PREFILL_SHOULD_DROP")), false, "末尾 assistant 预填已剥除");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("引擎：外语卡连续两拍经真实送模链路不注入【语言】或【语言纠正】", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		writeFileSync(
			join(cwd, "card.json"),
			JSON.stringify({
				data: {
					name: "Анна",
					description: "Русская карточка персонажа.",
					first_mes: "Привет. Сегодня холодный вечер.",
				},
			}),
		);
		const captured: any[] = [];
		const ruReply =
			"Анна тихо закрыла тяжёлую деревянную дверь и посмотрела в тёмное окно, где за стеклом уже кружился первый ноябрьский снег.";
		reg.setResponses([
			(ctx) => { captured.push(ctx); return fauxAssistantMessage(ruReply); },
			fauxScribeEmpty(),
			(ctx) => { captured.push(ctx); return fauxAssistantMessage("Она улыбнулась и налила горячий чай."); },
			fauxScribeEmpty(),
		] as never);
		const engine = await makePiEngine(piDeps(cwd, sm, reg.getModel("faux-rp")));
		await engine.performTurn("Я вошёл в комнату.");
		await engine.performTurn("Что происходит за окном?");

		assert.equal(captured.length, 2);
		for (const ctx of captured) {
			const payload = JSON.stringify({ sys: ctx.systemPrompt, messages: ctx.messages, tools: ctx.tools });
			assert.ok(!payload.includes("【语言】"), "不得向送模消息注入【语言】");
			assert.ok(!payload.includes("【语言纠正】"), "非中文卡上一拍不得触发【语言纠正】");
			assert.ok(!payload.includes("以中文写叙事与对白"), "不得强制要求中文叙事");
		}
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("引擎：旁路场记遵循模型条目 maxTokens（不再硬锁 2048），解析失败通过 onActivity 可见", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }, { id: "faux-side" }] });
	try {
		reg.setResponses([
			fauxAssistantMessage("云澜垂眸受了半礼。"),
			fauxAssistantMessage('{"patch":{"time":"次日"'), // 模拟被截断的不完整 JSON
		] as never);
		const sideMaxTokens: Array<unknown> = [];
		const activities: string[] = [];
		const recording = ((model: { id: string }, ctx: unknown, options: { maxTokens?: unknown }) => {
			if (model.id === "faux-side") sideMaxTokens.push(options?.maxTokens);
			return (streamSimple as unknown as StageStreamFn)(model as never, ctx as never, options as never);
		}) as unknown as StageStreamFn;

		const sideBase = reg.getModel("faux-side") as Record<string, unknown>;
		const engine = await makePiEngine({
			cwd,
			sessionManager: sm,
			getModel: () => reg.getModel("faux-rp") as never,
			getSideEntry: () => ({ model: { ...sideBase, maxTokens: 16000 } as never, thinking: "off", label: "flash 16k" }),
			getAuth: async () => ({}),
			sideStreamFn: recording,
			events: { onActivity: (d) => activities.push(d) },
		});
		await engine.performTurn("我上前行礼。");
		await engine.waitForScribe();

		assert.equal(sideMaxTokens.length, 1);
		assert.equal(sideMaxTokens[0], 16000, "场记应遵循模型配置的 maxTokens，而非硬编码 2048");
		assert.ok(
			activities.some((a) => a.includes("记账跳过：")),
			"场记解析失败时应通过活动条反馈给用户",
		);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("引擎：rescribeNow 手动补跑场记可刷新最新拍状态，无历史时跳过", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const cfgPath = join(cwd, "liyuan.config.json");
		const origCfg = readFileSync(cfgPath, "utf8");
		writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(origCfg), greeting: false }));
		const emptySm = SessionManager.inMemory();
		const emptyEngine = await makePiEngine(piDeps(cwd, emptySm, reg.getModel("faux-rp")));
		const emptyOut = await emptyEngine.rescribeNow();
		assert.equal(emptyOut.kind, "skipped");
		writeFileSync(cfgPath, origCfg);

		const engine = await makePiEngine(piDeps(cwd, sm, reg.getModel("faux-rp")));
		reg.setResponses([
			fauxAssistantMessage("众人踏入铁王座大厅，夜色渐深。"),
			fauxAssistantMessage('{"patch":{"time":"第一夜"'), // 首轮场记模拟截断失败
			fauxAssistantMessage('{"patch":{"time":"第一夜","location":"铁王座大厅"}}'), // 手动补跑成功
		] as never);
		await engine.performTurn("我推开大门走进去。");
		assert.equal(stateFromBranch(sm.getBranch() as never).location, "", "首轮截断时状态未更新");

		const refreshed = await engine.rescribeNow();
		assert.equal(refreshed.kind, "applied");
		assert.equal(stateFromBranch(sm.getBranch() as never).location, "铁王座大厅");
		assert.equal(stateFromBranch(sm.getBranch() as never).time, "第一夜");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("引擎压缩：compactEveryNTurns=0 时，上下文吃紧自动触发被动压缩（且次拍不重复误触）", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp", contextWindow: 2400 }] });
	try {
		const cfgPath = join(cwd, "liyuan.config.json");
		writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(readFileSync(cfgPath, "utf8")), compactEveryNTurns: 0 }));
		const model = { ...(reg.getModel("faux-rp") as Record<string, unknown>), contextWindow: 2400 };
		const longReply = "风雪压城，群臣于殿中议事。".repeat(320); // 约 4160 字 ≈ 1040+ token
		reg.setResponses([
			fauxAssistantMessage(longReply),
			fauxScribeEmpty(),
			fauxAssistantMessage("第二拍：群臣商议北境军情。".repeat(200)),
			fauxScribeEmpty(),
			fauxAssistantMessage("## 前情提要\n第一拍群臣殿中议事。"),
		] as never);
		const engine = await makePiEngine(piDeps(cwd, sm, model));
		await engine.performTurn("第一拍：走进大厅。");
		assert.equal(
			sm.getBranch().some((e) => e.type === "custom" && e.customType === "rp-summary"),
			false,
			"第一拍尚未吃紧不压缩",
		);

		await engine.performTurn("第二拍：询问战报。");
		await engine.waitForScribe();
		const summaries = sm.getBranch().filter((e) => e.type === "custom" && e.customType === "rp-summary");
		assert.equal(summaries.length, 1, "上下文吃紧应自动落一条 rp-summary");
		assert.ok(engine.contextUsage(), "压缩后应刷新估算 contextUsage");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("引擎：uiLanguage=en 下真实送模链路（主请求+工具+场记+活动条）全程零中文残留", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	const sysPath = join(SANDBOX_AGENT_DIR, "SYSTEM.md");
	const appPath = join(SANDBOX_AGENT_DIR, "APPEND_SYSTEM.md");
	const han = /[㐀-鿿豈-﫿]/;
	const stripDisk = (s: string) => s.replace(/记忆\/\*\.md/g, "").replace(/记忆\//g, "").replace(/正文\//g, "");
	try {
		// 模拟老用户盘上存着未手改的中文默认 SYSTEM.md / APPEND_SYSTEM.md
		writeFileSync(sysPath, shippedSlotPrompt("SYSTEM.md", "zh"), "utf8");
		writeFileSync(appPath, shippedSlotPrompt("APPEND_SYSTEM.md", "zh"), "utf8");
		writeFileSync(
			join(cwd, "card.json"),
			JSON.stringify({
				data: {
					name: "Lyra",
					description: "Clockwork observatory astronomer.",
					personality: "Sharp and calm.",
					scenario: "Midnight tower.",
					first_mes: "The lens is aligned, {{user}}.",
				},
			}),
		);
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ card: "card.json", userName: "Alex", language: "English", uiLanguage: "en" }),
		);
		setUiLocale("en");

		const capturedMain: unknown[] = [];
		const capturedSide: unknown[] = [];
		const activities: string[] = [];
		reg.setResponses([
			(ctx) => {
				capturedMain.push(ctx);
				return fauxAssistantMessage("Lyra turned the brass wheel and studied the horizon.");
			},
			(ctx) => {
				capturedSide.push(ctx);
				return fauxAssistantMessage(JSON.stringify({ patch: { time: "Day 1 Midnight", location: "Observatory" } }));
			},
		] as never);

		const engine = await makePiEngine({
			...piDeps(cwd, sm, reg.getModel("faux-rp")),
			events: { onActivity: (d) => activities.push(d) },
		});
		await engine.performTurn("I step onto the balcony.");
		await engine.waitForScribe();

		assert.equal(capturedMain.length, 1);
		assert.equal(capturedSide.length, 1);
		const mainPayload = stripDisk(JSON.stringify(capturedMain[0]));
		const sidePayload = stripDisk(JSON.stringify(capturedSide[0]));
		const actJoined = stripDisk(activities.join("\n"));

		const m1 = han.exec(mainPayload);
		assert.equal(m1, null, `主请求含中文：${m1 ? mainPayload.slice(Math.max(0, m1.index - 30), m1.index + 50) : ""}`);
		const m2 = han.exec(sidePayload);
		assert.equal(m2, null, `场记请求含中文：${m2 ? sidePayload.slice(Math.max(0, m2.index - 30), m2.index + 50) : ""}`);
		const m3 = han.exec(actJoined);
		assert.equal(m3, null, `过程条含中文：${m3 ? actJoined.slice(Math.max(0, m3.index - 30), m3.index + 50) : ""}`);
		assert.ok(activities.some((a) => /Ledger:/i.test(a)), `应产出英文记账活动条，实际：${actJoined}`);
	} finally {
		setUiLocale("zh");
		rmSync(sysPath, { force: true });
		rmSync(appPath, { force: true });
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("Issue #18：写作与扮演统一双模式均可调用 world_state_update 修改标准字段与 mvu.任务栏", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-eng-mvu-"));
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const ws = createBlankWorkspace(cwd, { name: "云澜", description: "{{user}}的师姐", firstMes: "你来了。" });
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ configVersion: 3, workspace: ws.id, card: `cards/${ws.id}`, userName: "沈舟" }),
		);
		const stateFile = join(ws.dir, ".liyuan", "state", "state.json");
		const agentSm = SessionManager.create(cwd, workspaceSessionsDirForMode(ws.dir, "agent"));
		const rpSm = SessionManager.create(cwd, workspaceSessionsDirForMode(ws.dir, "roleplay"));
		const initState = {
			time: "午后",
			location: "罗玛利亚城门",
			characters: {},
			inventory: [],
			flags: {},
			plot_threads: [],
			mvu: {
				任务栏: {
					初入罗玛利亚: {
						伪装名: ["进城补给", "伪装名"],
						状态: ["进行中", "进行中/已完成"],
					},
				},
			},
		};
		agentSm.appendCustomEntry("rp-state", initState);
		rpSm.appendCustomEntry("rp-state", initState);
		const agentToolsSeen: string[][] = [];
		const mainToolsSeen: string[][] = [];
		reg.setResponses([
			(ctx) => {
				agentToolsSeen.push(((ctx.tools ?? []) as Array<{ name: string }>).map((t) => t.name));
				return fauxAssistantMessage(
					[
						fauxToolCall("world_state_update", {
							location: "冒险者公会",
							mvu_patch: { "任务栏.初入罗玛利亚.状态": "已完成" },
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("已把任务栏中的初入罗玛利亚更新为已完成，并移动到冒险者公会。"),
			(ctx) => {
				mainToolsSeen.push(((ctx.tools ?? []) as Array<{ name: string }>).map((t) => t.name));
				return fauxAssistantMessage("城门守卫挥手放行。");
			},
			fauxScribeEmpty(),
		] as never);

		const agentEngine = await makePiEngine({
			...piDeps(cwd, agentSm, reg.getModel("faux-rp")),
			getStateFile: () => stateFile,
		});

		// 1. 写作模式工具集包含 world_state_update，且能直接改 mvu.任务栏并落盘+写树
		await agentEngine.performTurn("把任务栏初入罗玛利亚改成已完成并切到冒险者公会。");
		assert.equal(agentToolsSeen.length, 1);
		assert.ok(agentToolsSeen[0]!.includes("world_state_update"), "写作模式工具清单应包含 world_state_update");
		const afterBranch = stateFromBranch(agentSm.getBranch() as never);
		assert.equal(afterBranch.location, "冒险者公会");
		assert.deepEqual((afterBranch.mvu as any).任务栏.初入罗玛利亚.状态, ["已完成", "进行中/已完成"]);
		const afterDisk = JSON.parse(readFileSync(stateFile, "utf8"));
		assert.deepEqual(afterDisk.mvu.任务栏.初入罗玛利亚.状态, ["已完成", "进行中/已完成"]);

		// 2. 扮演模式与写作模式统一为同一个 Agent，同样可调用 world_state_update 处理玩家 OOC 改账
		const rpEngine = await makePiEngine({
			...piDeps(cwd, rpSm, reg.getModel("faux-rp")),
			getStateFile: () => stateFile,
		});
		await rpEngine.performTurn("我走进城门。");
		assert.equal(mainToolsSeen.length, 1);
		assert.equal(mainToolsSeen[0]!.includes("world_state_update"), true, "统一扮演模式应可处理玩家 OOC 改账");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("扮演模式文件查阅能力：可直接 read .liyuan-uploads 附件与卡目录真实相对路径", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-rp-read-")));
	const cardDir = join(cwd, "cards", "云澜");
	const chatDir = join(cardDir, "扮演对话", "chat-read-1");
	const sessDir = join(chatDir, "会话");
	mkdirSync(sessDir, { recursive: true });
	mkdirSync(join(cwd, ".liyuan-uploads"), { recursive: true });
	mkdirSync(join(cwd, ".liyuan"), { recursive: true });
	writeFileSync(join(cardDir, "云澜.json"), JSON.stringify({ data: { name: "云澜", description: "{{user}}的师姐", first_mes: "你来了。" } }));
	writeFileSync(join(cardDir, "AGENTS.md"), "# 师姐卡档案\n暗河之约\n", "utf8");
	writeFileSync(join(cwd, ".liyuan-uploads", "clue.txt"), "密信内容：三更时分城南集合\n", "utf8");
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "cards/云澜/云澜.json", userName: "沈舟" }));
	const sm = SessionManager.create(cwd, sessDir);
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const engine = await makePiEngine(piDeps(cwd, sm, reg.getModel("faux-rp")), false, true);
		let readUploadResult = "";
		let readCardResult = "";
		reg.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: ".liyuan-uploads/clue.txt" })], { stopReason: "toolUse" }),
			(ctx) => {
				const tr = ctx.messages.findLast((m: any) => m.role === "toolResult") as any;
				readUploadResult = tr?.content?.[0]?.text ?? "";
				return fauxAssistantMessage([fauxToolCall("read", { path: "@cards/云澜/AGENTS.md" })], { stopReason: "toolUse" });
			},
			(ctx) => {
				const tr = ctx.messages.findLast((m: any) => m.role === "toolResult") as any;
				readCardResult = tr?.content?.[0]?.text ?? "";
				return fauxAssistantMessage("她看完密信与档案，微微颔首。");
			},
			fauxScribeEmpty(),
		]);
		await engine.performTurn("看看这封信 @cards/云澜/AGENTS.md\n（附件：.liyuan-uploads/clue.txt）");
		assert.ok(readUploadResult.includes("密信内容：三更时分城南集合"), `扮演模式应能读取 .liyuan-uploads 文件，实际：${readUploadResult}`);
		assert.ok(readCardResult.includes("暗河之约"), `扮演模式应能读取 @cards/云澜/AGENTS.md，实际：${readCardResult}`);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("统一内核（roleplay）：彻底不依赖 roleplayExtension 与 AgentSession.prompt 仍可完整演出与调用工具", async () => {
	const { cwd, sm } = makeStage();
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const model = reg.getModel("faux-rp")!;
		// 最小结构宿主：只提供 SessionManager 落盘，不含 prompt/abort，也未挂载任何 pi 扩展
		const bareSession = {
			sessionManager: sm,
			appendMessage: (msg: unknown) => sm.appendMessage(msg as never),
			getAllTools: () => [],
			setActiveToolsByName: () => {},
		};
		const started: string[] = [];
		let endInfo: { aborted: boolean; entryId?: string; error?: string } | undefined;
		const engine = new StageEngine({
			cwd,
			getSession: () => bareSession as never,
			getModel: () => model as never,
			getAuth: async () => ({}),
			sideStreamFn: streamSimple as unknown as StageStreamFn,
			events: {
				onToolStart: (name) => started.push(name),
				onTurnEnd: (info) => { endInfo = info; },
			},
		});
		engines.push(engine);

		reg.setResponses([
			fauxAssistantMessage([fauxToolCall("world_state_get", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage("云澜收剑入鞘，抬眸望来。"),
			fauxScribeEmpty(),
		] as never);

		await engine.performTurn("上前见礼。");
		assert.deepEqual(started, ["world_state_get"]);
		assert.ok(endInfo && !endInfo.aborted && !endInfo.error && endInfo.entryId, "零扩展宿主应正常定稿落树");
		assert.equal(rebuildHistory(sm.getBranch() as BranchEntryLike[]).history.at(-1)?.text, "云澜收剑入鞘，抬眸望来。");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("统一内核（roleplay）：连续 10 跳纯只读触发 read-budget 撤只读工具，重复读触发 repeat-guard 熔断", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-rp-budget-")));
	const cardDir = join(cwd, "cards", "云澜");
	const chatDir = join(cardDir, "扮演对话", "chat-budget");
	const sessDir = join(chatDir, "会话");
	mkdirSync(sessDir, { recursive: true });
	mkdirSync(join(cwd, ".liyuan"), { recursive: true });
	writeFileSync(join(cardDir, "云澜.json"), JSON.stringify({ data: { name: "云澜", description: "{{user}}的师姐", first_mes: "你来了。" } }));
	for (let i = 1; i <= 10; i++) writeFileSync(join(cardDir, `f${i}.md`), `设定${i}`, "utf8");
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "cards/云澜/云澜.json", userName: "沈舟" }));
	const sm = SessionManager.create(cwd, sessDir);
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const engine = await makePiEngine(piDeps(cwd, sm, reg.getModel("faux-rp")), false, true);
		let step11Tools: string[] = [];
		let repeatFeedback = "";
		reg.setResponses([
			// 第 1 跳：读 f1.md
			fauxAssistantMessage([fauxToolCall("read", { path: "cards/云澜/f1.md" })], { stopReason: "toolUse" }),
			// 第 2 跳：重复读 f1.md（触发 repeat-guard）+ 读 f2.md
			fauxAssistantMessage(
				[fauxToolCall("read", { path: "cards/云澜/f1.md" }), fauxToolCall("read", { path: "cards/云澜/f2.md" })],
				{ stopReason: "toolUse" },
			),
			// 第 3 跳：捕获 repeat-guard 提醒并读 f3.md
			(ctx: any) => {
				const trs = ctx.messages.filter((m: any) => m.role === "toolResult");
				repeatFeedback = JSON.stringify(trs.slice(-2));
				return fauxAssistantMessage([fauxToolCall("read", { path: "cards/云澜/f3.md" })], { stopReason: "toolUse" });
			},
			// 第 4–10 跳：继续连续只读达统一上限 10 跳
			...Array.from({ length: 7 }, (_, k) =>
				fauxAssistantMessage([fauxToolCall("read", { path: `cards/云澜/f${k + 4}.md` })], { stopReason: "toolUse" }),
			),
			// 第 11 跳：read-budget 应撤除全部只读工具，仅留写/演出工具或直接落笔
			(ctx: any) => {
				step11Tools = (ctx.tools ?? []).map((t: any) => t.name);
				return fauxAssistantMessage("她将十页手记合上，轻声开口。");
			},
			fauxScribeEmpty(),
		] as never);

		await engine.performTurn("查清十份线索后再演。");
		assert.match(repeatFeedback, /重复|已读取|未变化|already read|unchanged|repeat/i, "重复读取未变化文件应触发 repeat-guard 提醒");
		assert.equal(step11Tools.includes("read"), false, "连读 10 跳后第 11 跳应撤除只读工具 read");
		assert.equal(step11Tools.includes("world_state_get"), false, "连读 10 跳后第 11 跳应撤除只读工具 world_state_get");
		assert.equal(step11Tools.includes("stage_perform"), true, "撤除只读工具后保留 stage_perform 演出工具");
		assert.equal(rebuildHistory(sm.getBranch() as BranchEntryLike[]).history.at(-1)?.text, "她将十页手记合上，轻声开口。");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("统一内核（roleplay）：跨轮重读同一 skill_read 不被 repeat-guard 误拦（因往拍过程不进历史流）", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-rp-skill-repeat-")));
	const ws = createBlankWorkspace(cwd, { name: "云澜", description: "{{user}}的师姐", firstMes: "你来了。" });
	const skillDir = join(cwd, "skills", "rp-test-skill");
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(
		join(skillDir, "SKILL.md"),
		"---\nname: rp-test-skill\ndescription: 扮演测试技能\nmode: roleplay\n---\n\n# 扮演技能正文\nSENTINEL_RP_SKILL_BODY\n",
		"utf8",
	);
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: `cards/${ws.id}/card.json`, workspace: ws.id, userName: "沈舟" }));
	const sessDir = join(ws.dir, ".liyuan", "sessions");
	mkdirSync(sessDir, { recursive: true });
	const sm = SessionManager.create(cwd, sessDir);
	const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
	try {
		const engine = await makePiEngine(piDeps(cwd, sm, reg.getModel("faux-rp")), false, true);
		let turn1Result = "";
		let turn2Result = "";
		reg.setResponses([
			// 第 1 拍：读取 rp-test-skill → 输出正文
			fauxAssistantMessage([fauxToolCall("skill_read", { name: "rp-test-skill" })], { stopReason: "toolUse" }),
			(ctx: any) => {
				const tr = ctx.messages.filter((m: any) => m.role === "toolResult").at(-1);
				turn1Result = JSON.stringify(tr);
				return fauxAssistantMessage("第一拍演完。");
			},
			fauxScribeEmpty(),
			// 第 2 拍：再次读取同一个 rp-test-skill，必须拿到真实正文，绝不能被 repeat-guard 跨轮短路
			fauxAssistantMessage([fauxToolCall("skill_read", { name: "rp-test-skill" })], { stopReason: "toolUse" }),
			(ctx: any) => {
				const tr = ctx.messages.filter((m: any) => m.role === "toolResult").at(-1);
				turn2Result = JSON.stringify(tr);
				return fauxAssistantMessage("第二拍演完。");
			},
			fauxScribeEmpty(),
		] as never);

		await engine.performTurn("第一拍重场戏。");
		await engine.waitForScribe();
		await engine.performTurn("第二拍重场戏。");
		await engine.waitForScribe();

		assert.ok(turn1Result.includes("SENTINEL_RP_SKILL_BODY"), "第 1 拍应读到完整 skill 正文");
		assert.ok(turn2Result.includes("SENTINEL_RP_SKILL_BODY"), "第 2 拍重读同一 skill 必须拿到完整正文，不可被 repeat-guard 跨轮误拦");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("SYSTEM.md 双端共享底盘：扮演与写作共用 SYSTEM.md，模式追加槽各自隔离（APPEND_SYSTEM vs AGENT_APPEND_SYSTEM）", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-sys-iso-")));
	const ws = createBlankWorkspace(cwd, { name: "云澜", description: "{{user}}的师姐", firstMes: "你来了。" });
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: `cards/${ws.id}/card.json`, workspace: ws.id, userName: "沈舟" }));
	const sysPath = join(SANDBOX_AGENT_DIR, "SYSTEM.md");
	const loaderSysPath = join(cwd, ".pi-test", "SYSTEM.md");
	const appPath = join(SANDBOX_AGENT_DIR, "APPEND_SYSTEM.md");
	const agentAppPath = join(SANDBOX_AGENT_DIR, "AGENT_APPEND_SYSTEM.md");
	const reg = registerFauxProvider({ models: [{ id: "faux-iso" }] });
	try {
		mkdirSync(join(cwd, ".pi-test"), { recursive: true });
		const sysSentinel = "SHARED_SYSTEM_SENTINEL：双端共享工程底盘。\n\n## 工作区模型与文件路由\n- project_control";
		writeFileSync(sysPath, sysSentinel, "utf8");
		writeFileSync(loaderSysPath, sysSentinel, "utf8");
		writeFileSync(appPath, "RP_APPEND_SENTINEL：扮演专属规则。", "utf8");
		writeFileSync(agentAppPath, "AGENT_APPEND_SENTINEL：写作专属规则。", "utf8");

		// 1) 扮演模式：共享 SYSTEM.md + 吃 APPEND_SYSTEM.md，不混入 AGENT_APPEND_SYSTEM.md
		const rpSessDir = join(ws.dir, ".liyuan", "sessions");
		mkdirSync(rpSessDir, { recursive: true });
		const rpSm = SessionManager.create(cwd, rpSessDir);
		const rpEngine = await makePiEngine(piDeps(cwd, rpSm, reg.getModel("faux-iso")), false, true);
		let rpSys = "";
		reg.setResponses([
			(ctx: any) => {
				rpSys = String(ctx.systemPrompt ?? "");
				return fauxAssistantMessage("云澜抬眸看了一眼檐下雨。");
			},
			fauxScribeEmpty(),
		] as never);
		await rpEngine.performTurn("推门进来。");
		assert.ok(rpSys.includes("SHARED_SYSTEM_SENTINEL"), "扮演模式与写作模式共享 SYSTEM.md 底盘");
		assert.ok(rpSys.includes("RP_APPEND_SENTINEL"), "扮演模式加载 APPEND_SYSTEM.md");
		assert.ok(!rpSys.includes("AGENT_APPEND_SENTINEL"), "扮演模式不混入写作 AGENT_APPEND_SYSTEM.md");
		assert.ok(rpSys.includes("云澜"), "扮演模式保留角色卡主体");

		// 2) 写作模式：共享 SYSTEM.md + 吃 AGENT_APPEND_SYSTEM.md，不混入扮演 APPEND_SYSTEM.md
		const agentSessDir = join(ws.dir, ".liyuan", "agent-sessions");
		mkdirSync(agentSessDir, { recursive: true });
		const agentSm = SessionManager.create(cwd, agentSessDir);
		const agentEngine = await makePiEngine(piDeps(cwd, agentSm, reg.getModel("faux-iso")), false, true);
		let agentSys = "";
		reg.setResponses([
			(ctx: any) => {
				agentSys = String(ctx.systemPrompt ?? "");
				return fauxAssistantMessage("好的，先看工作区目录。");
			},
		] as never);
		await agentEngine.performTurn("检查一下工作区结构。");
		assert.ok(agentSys.includes("SHARED_SYSTEM_SENTINEL"), "写作模式共享 SYSTEM.md 工程底盘");
		assert.ok(agentSys.includes("AGENT_APPEND_SENTINEL"), "写作模式保留 AGENT_APPEND_SYSTEM.md");
		assert.ok(!agentSys.includes("RP_APPEND_SENTINEL"), "写作模式不混入扮演 APPEND_SYSTEM.md");
	} finally {
		rmSync(sysPath, { force: true });
		rmSync(appPath, { force: true });
		rmSync(agentAppPath, { force: true });
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("扮演统一双层架构端到端：主 Agent 写 memory/rp-notes/ 推演单 → 脱壳演员 stage_perform 冷热分区零工具流式演出（支持独立 actorModel）并立即收拍", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-rp-dir-e2e-")));
	const ws = createBlankWorkspace(cwd, { name: "冷鹰", description: "监察院使。", firstMes: "你回来了。" });
	const loreFile = join(ws.dir, "lore", "card", "01-烂柯寺.md");
	mkdirSync(join(ws.dir, "lore", "card"), { recursive: true });
	writeFileSync(loreFile, "---\nname: 烂柯寺\nconstant: false\n---\n\n城南烂柯寺乃大慈恩寺下院。", "utf8");
	writeFileSync(
		join(cwd, "liyuan.config.json"),
		JSON.stringify({ card: `cards/${ws.id}/card.json`, workspace: ws.id, userName: "沈舟" }),
	);
	const sessDir = join(ws.dir, ".liyuan", "sessions");
	mkdirSync(sessDir, { recursive: true });
	const sm = SessionManager.create(cwd, sessDir);
	const reg = registerFauxProvider({ models: [{ id: "faux-director" }, { id: "faux-actor" }] });
	try {
		const directorModel = reg.getModel("faux-director");
		const actorModel = reg.getModel("faux-actor");
		const sid = sm.getSessionId().slice(0, 8);
		const noteRel = `memory/rp-notes/${sid}/current-beat.md`;

		let directorTools: string[] = [];
		let actorSawTools: unknown = "UNSET";
		let actorSawModel = "";
		let actorAllMsgsText = "";
		let actorTailText = "";
		let directorCalls = 0;
		const streamedToUi: string[] = [];

		reg.setResponses([
			// 主 Agent 第 1 跳：先查世界书并落盘演前推演单
			(ctx: any) => {
				directorCalls++;
				directorTools = (ctx.tools ?? []).map((t: any) => t.name);
				return fauxAssistantMessage(
					[
						fauxToolCall("read", { path: "lore/card/01-烂柯寺.md" }),
						fauxToolCall("write", { path: noteRel, content: "1.玩家意图：试探底线\n2.认知墙：冷鹰不知背后真相\n3.禁口：不提旧案\n4.落点：推匣收口" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			// 主 Agent 第 2 跳：调用 stage_perform 交由脱壳纯文本演员演出
			() => {
				directorCalls++;
				return fauxAssistantMessage(
					[
						fauxToolCall("stage_perform", {
							instruction: "冷鹰压住心绪，借案卷接住试探。",
							include_files: [noteRel, "lore/card/01-烂柯寺.md"],
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			// 演员调用（零工具 + 独立 actorModel）
			(ctx: any) => {
				actorSawTools = ctx.tools;
				actorSawModel = actorModel.id;
				actorAllMsgsText = JSON.stringify(ctx.messages ?? []);
				actorTailText = String(ctx.messages?.at(-1)?.content?.[0]?.text ?? ctx.messages?.at(-1)?.content ?? "");
				return fauxAssistantMessage("冷鹰指尖按住玄漆薄匣，朝前一推：“三日之内，本官要结果。”");
			},
			fauxScribeEmpty(),
		] as never);

		const engine = await makePiEngine(
			{
				...piDeps(cwd, sm, directorModel),
				getActorEntry: () => ({ model: actorModel, thinking: "off", label: "neon-actor" }),
				events: {
					onDelta: (kind, d) => {
						if (kind === "text") streamedToUi.push(d);
					},
				},
			},
			false,
			true,
		);

		const end = await engine.performTurn("我直视冷鹰，问起城南烂柯寺的差事。");
		await engine.waitForScribe();

		assert.equal(end.error, undefined);
		assert.equal(directorCalls, 2, "stage_perform 成功后应由 concludesTurn 立即收拍，主 Agent 不得多跑第 3 跳");
		assert.ok(directorTools.includes("stage_perform") && directorTools.includes("write"), "主 Agent 工具应含 stage_perform 与工作区写能力");
		assert.equal(actorSawTools, undefined, "脱壳演员调用必须零工具");
		assert.equal(actorSawModel, "faux-actor", "应通过 getActorEntry 路由至独立演员模型");
		assert.ok(actorTailText.includes("本拍水下演前推演"), "演员末尾热区应直接收到主 Agent 刚落盘的演前推演单");
		assert.ok(actorAllMsgsText.includes("城南烂柯寺乃大慈恩寺下院"), "演员冷背景区应收到主 Agent 点名的局部世界书");
		assert.ok(streamedToUi.join("").includes("三日之内，本官要结果"), "演员正文应实时流式推送给前台");
		assert.equal(
			rebuildHistory(sm.getBranch() as BranchEntryLike[]).history.at(-1)?.text,
			"冷鹰指尖按住玄漆薄匣，朝前一推：“三日之内，本官要结果。”",
		);
		assert.ok(readFileSync(join(ws.dir, noteRel), "utf8").includes("玩家意图：试探底线"), "演前推演单应真实落盘于工作区 memory/rp-notes/");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("共享主 Agent 视角端到端（roleplay）：双端同步加载全局自定义 APPEND_SYSTEM 规则并忽略工作区根目录旧 APPEND_SYSTEM/AGENTS，且不传 include_files 时自动共享刚 read 的 lore/ 与刚 write 的演前笔记", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-rp-shared-e2e-")));
	const ws = createBlankWorkspace(cwd, { name: "冷鹰", description: "揽客司提辖", firstMes: "烛火摇曳，冷鹰将玄漆薄匣搁上案头。" });
	mkdirSync(join(ws.dir, "lore", "card"), { recursive: true });
	writeFileSync(join(ws.dir, "lore", "card", "01-烂柯寺.md"), "城南烂柯寺藏着一册失落旧账。", "utf8");
	writeFileSync(join(ws.dir, "APPEND_SYSTEM.md"), "RP_LEGACY_WS_APPEND_SENTINEL", "utf8");
	writeFileSync(join(ws.dir, "AGENTS.md"), "RP_LEGACY_WS_AGENTS_SENTINEL", "utf8");
	const globalAppendPath = join(SANDBOX_AGENT_DIR, "APPEND_SYSTEM.md");
	writeFileSync(globalAppendPath, "RP_GLOBAL_APPEND_SENTINEL", "utf8");
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: `cards/${ws.id}/card.json`, workspace: ws.id, userName: "沈舟" }));

	const sessDir = join(ws.dir, ".liyuan", "sessions");
	mkdirSync(sessDir, { recursive: true });
	const sm = SessionManager.create(cwd, sessDir);
	const reg = registerFauxProvider({ models: [{ id: "faux-main" }, { id: "faux-actor" }] });
	try {
		const mainModel = reg.getModel("faux-main");
		const actorModel = reg.getModel("faux-actor");
		const sid = sm.getSessionId();
		const noteRel = `memory/rp-notes/${sid}/beat-1.md`;

		let mainSystemPrompt = "";
		let actorSystemPrompt = "";
		let actorAllMsgsText = "";
		let actorTailText = "";

		reg.setResponses([
			(ctx: any) => {
				mainSystemPrompt = String(ctx.systemPrompt ?? "");
				return fauxAssistantMessage(
					[
						fauxToolCall("read", { path: "lore/card/01-烂柯寺.md" }),
						fauxToolCall("write", { path: noteRel, content: "水下笔记：冷鹰压着旧账不表，只借差事试探。" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			// 注意：此处刻意不传 include_files，检验共享视角投影器自动共享主 Agent 刚读的 lore/ 与刚写的演前笔记
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall("stage_perform", {
							instruction: "冷鹰借差事试探沈舟反应。",
						}),
					],
					{ stopReason: "toolUse" },
				),
			(ctx: any) => {
				actorSystemPrompt = String(ctx.systemPrompt ?? "");
				actorAllMsgsText = JSON.stringify(ctx.messages ?? []);
				actorTailText = String(ctx.messages?.at(-1)?.content?.[0]?.text ?? ctx.messages?.at(-1)?.content ?? "");
				return fauxAssistantMessage("冷鹰指节轻叩案面：“城南这趟差事，世子打算带几个人？”");
			},
			fauxScribeEmpty(),
		] as never);

		const engine = await makePiEngine(
			{
				...piDeps(cwd, sm, mainModel),
				getActorEntry: () => ({ model: actorModel, thinking: "off", label: "actor" }),
			},
			false,
			true,
		);

		const end = await engine.performTurn("我拱手接过腰牌，顺口问起城南烂柯寺的差事。");
		await engine.waitForScribe();

		assert.equal(end.error, undefined);
		assert.ok(mainSystemPrompt.includes("RP_GLOBAL_APPEND_SENTINEL"), "扮演主 Agent 必须吃进全局自定义 APPEND_SYSTEM 规则");
		assert.ok(actorSystemPrompt.includes("RP_GLOBAL_APPEND_SENTINEL"), "stage_perform 演员同步吃进全局自定义 APPEND_SYSTEM 规则");
		assert.ok(!mainSystemPrompt.includes("RP_LEGACY_WS_APPEND_SENTINEL") && !mainSystemPrompt.includes("RP_LEGACY_WS_AGENTS_SENTINEL"), "扮演主 Agent 不再吃工作区根目录旧 APPEND_SYSTEM/AGENTS");
		assert.ok(!actorSystemPrompt.includes("RP_LEGACY_WS_APPEND_SENTINEL") && !actorAllMsgsText.includes("RP_LEGACY_WS_AGENTS_SENTINEL"), "stage_perform 演员不再吃工作区根目录旧 APPEND_SYSTEM/AGENTS");
		assert.ok(actorAllMsgsText.includes("城南烂柯寺藏着一册失落旧账"), "不填 include_files 时主 Agent 刚 read 的 lore/ 自动进入演员冷背景");
		assert.ok(actorTailText.includes("冷鹰压着旧账不表，只借差事试探"), "不填 include_files 时主 Agent 刚写的演前笔记自动进入演员热区");
	} finally {
		rmSync(globalAppendPath, { force: true });
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("扮演模式戏外 OOC 讨论不污染 story/、不触发场记，并在下一拍 stage_perform 自动作为戏外共识共享", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-rp-ooc-e2e-")));
	const ws = createBlankWorkspace(cwd, {
		name: "青云志",
		description: "冷鹰性情冷峻，执掌绣衣卫。",
		firstMes: "雨夜书房，冷鹰抬眸看向你。",
	});
	const sDir = join(ws.dir, "story");
	mkdirSync(sDir, { recursive: true });
	writeFileSync(join(sDir, "000-开场白.md"), "雨夜书房，冷鹰抬眸看向你。", "utf8");
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: `cards/${ws.id}/card.json`, workspace: ws.id, userName: "沈舟" }));

	const sessDir = join(ws.dir, ".liyuan", "sessions");
	mkdirSync(sessDir, { recursive: true });
	const sm = SessionManager.create(cwd, sessDir);
	const reg = registerFauxProvider({ models: [{ id: "main-ooc-e2e" }] });
	try {
		const mainModel = reg.getModel("main-ooc-e2e");
		let scribeCalls = 0;
		let stagePerformMsgsJson = "";
		let stagePerformMsgCount = 0;

		reg.setResponses([
			// 第 1 轮：戏外 OOC 对话，主 Agent 不调 stage_perform 直接回复
			() => fauxAssistantMessage("明白，后续演冷鹰时保持克制平实，不写冷笑。"),
			// 第 2 轮：正式戏内拍，主 Agent 先写笔记再调 stage_perform
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "memory/notes/beat-001.md", content: "冷鹰按约定克制回应。" })],
					{ stopReason: "toolUse" },
				),
			() =>
				fauxAssistantMessage(
					[fauxToolCall("stage_perform", { instruction: "承接问话自然续演。" })],
					{ stopReason: "toolUse" },
				),
			(ctx: any) => {
				stagePerformMsgCount = Array.isArray(ctx.messages) ? ctx.messages.length : 0;
				stagePerformMsgsJson = JSON.stringify(ctx.messages ?? []);
				return fauxAssistantMessage("冷鹰放下茶盏，目光平稳：“城南那桩案卷，今早才递到我案头。”");
			},
			fauxScribeEmpty(),
		] as never);

		const engine = await makePiEngine(
			{
				...piDeps(cwd, sm, mainModel),
				events: {
					onActivity: (d) => {
						if (d.includes("记账旁路")) scribeCalls++;
					},
				},
			},
			false,
			true,
		);

		// 第 1 轮：戏外 OOC
		const r1 = await engine.performTurn("OOC：后面冷鹰对白尽量克制，别老写她冷笑。");
		await engine.waitForScribe();
		assert.equal(r1.error, undefined);
		assert.deepEqual(readdirSync(sDir).sort(), ["000-开场白.md"], "戏外 OOC 轮绝不能污染 story/*.md");
		assert.equal(scribeCalls, 0, "戏外 OOC 轮不应触发场记");
		const branchAfterOoc = sm.getBranch() as Array<{ type?: string; message?: { role?: string; details?: Record<string, unknown> } }>;
		const oocAssistant = [...branchAfterOoc].reverse().find((e) => e.type === "message" && e.message?.role === "assistant");
		assert.equal(oocAssistant?.message?.details?.liyuanOocReply, true, "戏外答复应标记 liyuanOocReply");
		assert.equal(oocAssistant?.message?.details?.storyFile, undefined, "戏外答复不应分配 storyFile");

		// 第 2 轮：正式戏内演出
		const r2 = await engine.performTurn("我放下茶盏，问起城南案卷的来路。");
		await engine.waitForScribe();
		assert.equal(r2.error, undefined);
		const storyFilesAfter2 = readdirSync(sDir).sort();
		assert.equal(storyFilesAfter2.length, 2, "正式戏内拍应归档进 story/*.md");
		assert.ok(scribeCalls >= 1, "正式戏内拍应正常触发场记");
		assert.ok(stagePerformMsgsJson.includes("戏外讨论共识") && stagePerformMsgsJson.includes("别老写她冷笑"), "下一拍 stage_perform 必须自动带入戏外 OOC 共识");
		assert.equal(stagePerformMsgCount, 3, "OOC 轮不得混进戏内交替消息流（仅冷背景+开场白+本拍末条 user）");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("扮演模式不打 OOC 前缀直接交办杂活（调用工作区工具且未调 stage_perform）自动识别为戏外协作轮，不污染 story/ 也不触发场记", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-rp-unprefixed-ooc-")));
	const ws = createBlankWorkspace(cwd, {
		name: "青云志",
		description: "冷鹰性情冷峻，执掌绣衣卫。",
		firstMes: "雨夜书房，冷鹰抬眸看向你。",
	});
	const sDir = join(ws.dir, "story");
	mkdirSync(sDir, { recursive: true });
	writeFileSync(join(sDir, "000-开场白.md"), "雨夜书房，冷鹰抬眸看向你。", "utf8");
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: `cards/${ws.id}/card.json`, workspace: ws.id, userName: "沈舟" }));

	const sessDir = join(ws.dir, ".liyuan", "sessions");
	mkdirSync(sessDir, { recursive: true });
	const sm = SessionManager.create(cwd, sessDir);
	const reg = registerFauxProvider({ models: [{ id: "main-unprefixed-ooc" }] });
	try {
		const mainModel = reg.getModel("main-unprefixed-ooc");
		let scribeCalls = 0;

		reg.setResponses([
			// 用户不写 OOC 前缀，直接问设定；主 Agent 调用 read 查完直接口头汇报，不调 stage_perform
			() => fauxAssistantMessage([fauxToolCall("read", { path: "profile/description.md" })], { stopReason: "toolUse" }),
			() => fauxAssistantMessage("已核对档案：冷鹰性情冷峻，执掌绣衣卫。"),
		] as never);

		const engine = await makePiEngine(
			{
				...piDeps(cwd, sm, mainModel),
				events: {
					onActivity: (d) => {
						if (d.includes("记账旁路")) scribeCalls++;
					},
				},
			},
			false,
			true,
		);

		const r1 = await engine.performTurn("帮我查一下冷鹰的设定档案里写了什么。");
		await engine.waitForScribe();
		assert.equal(r1.error, undefined);
		assert.deepEqual(readdirSync(sDir).sort(), ["000-开场白.md"], "未带 OOC 前缀的杂活轮绝不能污染 story/*.md");
		assert.equal(scribeCalls, 0, "未带 OOC 前缀的杂活轮不应触发场记");
		const branch = sm.getBranch() as Array<{ type?: string; message?: { role?: string; details?: Record<string, unknown> } }>;
		const lastAssistant = [...branch].reverse().find((e) => e.type === "message" && e.message?.role === "assistant");
		assert.equal(lastAssistant?.message?.details?.liyuanOocReply, true, "应自动标为 liyuanOocReply");
		assert.equal(lastAssistant?.message?.details?.storyFile, undefined, "不应分配 storyFile");
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("扮演模式 stage_perform 失败时主 Agent 道歉回复绝不落盘进 story/*.md 也不触发场记", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-rp-perform-fail-")));
	const ws = createBlankWorkspace(cwd, {
		name: "青云志",
		description: "冷鹰性情冷峻。",
		firstMes: "雨夜书房。",
	});
	const sDir = join(ws.dir, "story");
	mkdirSync(sDir, { recursive: true });
	writeFileSync(join(sDir, "000-开场白.md"), "雨夜书房。", "utf8");
	writeFileSync(
		join(cwd, "liyuan.config.json"),
		JSON.stringify({ card: `cards/${ws.id}/card.json`, workspace: ws.id, userName: "沈舟", rpDelayGuard: false }),
	);

	const sessDir = join(ws.dir, ".liyuan", "sessions");
	mkdirSync(sessDir, { recursive: true });
	const sm = SessionManager.create(cwd, sessDir);
	const reg = registerFauxProvider({ models: [{ id: "main-perform-fail" }] });
	try {
		const mainModel = reg.getModel("main-perform-fail");
		let scribeCalls = 0;

		let mainStep = 0;
		const router = (ctx: any) => {
			const hasStagePerform = ((ctx.tools ?? []) as Array<{ name: string }>).some((t) => t.name === "stage_perform");
			if (!hasStagePerform) {
				// 脱壳子调用（含全部重试）一律上游 502 失败
				return fauxAssistantMessage([], {
					stopReason: "error",
					errorMessage: "upstream 502 bad gateway",
				});
			}
			mainStep += 1;
			if (mainStep === 1) {
				return fauxAssistantMessage([fauxToolCall("stage_perform", { instruction: "承接开场" })], { stopReason: "toolUse" });
			}
			return fauxAssistantMessage("抱歉，刚才演出接口返回 502，请稍后重试。");
		};
		reg.setResponses(Array.from({ length: 12 }, () => router) as never);

		const engine = await makePiEngine(
			{
				...piDeps(cwd, sm, mainModel),
				events: {
					onActivity: (d) => {
						if (d.includes("记账旁路")) scribeCalls++;
					},
				},
			},
			false,
			true,
		);

		const res = await engine.performTurn("我推门走了进去。");
		await engine.waitForScribe();
		assert.equal(res.error, undefined);
		assert.deepEqual(readdirSync(sDir).sort(), ["000-开场白.md"], "stage_perform 失败的道歉语绝不能写入 story/*.md");
		assert.equal(scribeCalls, 0, "stage_perform 失败时不应触发场记");
		const branch = sm.getBranch() as Array<{ type?: string; message?: { role?: string; details?: Record<string, unknown> } }>;
		const lastAssistant = [...branch].reverse().find((e) => e.type === "message" && e.message?.role === "assistant");
		assert.equal(lastAssistant?.message?.details?.storyFile, undefined);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("扮演模式双轨时间线：主循环步骤一/二/三幕后备忘保留进 rpTimeline，stage_perform 正式正文以 draft=true 流式直出且不污染 story/*.md", async () => {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-rp-dual-track-")));
	const ws = createBlankWorkspace(cwd, {
		name: "青云志",
		description: "冷鹰性情冷峻。",
		firstMes: "雨夜书房，冷鹰抬眸看向你。",
	});
	const sDir = join(ws.dir, "story");
	mkdirSync(sDir, { recursive: true });
	writeFileSync(join(sDir, "000-开场白.md"), "雨夜书房，冷鹰抬眸看向你。", "utf8");
	writeFileSync(
		join(cwd, "liyuan.config.json"),
		JSON.stringify({ card: `cards/${ws.id}/card.json`, workspace: ws.id, userName: "沈舟", rpDelayGuard: false }),
	);

	const sessDir = join(ws.dir, ".liyuan", "sessions");
	mkdirSync(sessDir, { recursive: true });
	const sm = SessionManager.create(cwd, sessDir);
	const reg = registerFauxProvider({ models: [{ id: "main-dual-track" }] });
	try {
		const mainModel = reg.getModel("main-dual-track");
		const deltaLog: Array<{ kind: string; text: string; draft?: boolean; reset?: boolean }> = [];
		let streamClears = 0;

		let mainStep = 0;
		const router = (ctx: any) => {
			const hasStagePerform = ((ctx.tools ?? []) as Array<{ name: string }>).some((t) => t.name === "stage_perform");
			if (!hasStagePerform) {
				return fauxAssistantMessage("烛火一跳，冷鹰指尖扣住案角，目光冷沉。");
			}
			mainStep += 1;
			if (mainStep === 1) {
				return fauxAssistantMessage(
					[
						{ type: "text", text: "步骤一/二：沈舟问权限是在试探边界，本拍点将冷鹰，查设定后入戏推演。" },
						fauxToolCall("read", { path: "profile/description.md" }),
					],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage(
				[
					{ type: "text", text: "已核对冷鹰冷峻底色，直接开演。" },
					fauxToolCall("stage_perform", {}),
				],
				{ stopReason: "toolUse" },
			);
		};
		reg.setResponses(Array.from({ length: 8 }, () => router) as never);

		const engine = await makePiEngine(
			{
				...piDeps(cwd, sm, mainModel),
				events: {
					onDelta: (kind, text, draft, reset) => deltaLog.push({ kind, text, draft, reset }),
					onStreamClear: () => streamClears++,
				},
			},
			false,
			true,
		);

		const res = await engine.performTurn("卑职领命，只是不知权限到哪一步？");
		await engine.waitForScribe();
		assert.equal(res.error, undefined);
		assert.equal(streamClears, 0, "进入 stage_perform 不得调用 onStreamClear 抹掉幕后备忘");
		const prepStreamText = deltaLog
			.filter((d) => d.kind === "text" && !d.draft)
			.map((d) => d.text)
			.join("");
		const draftStreamText = deltaLog
			.filter((d) => d.kind === "text" && d.draft === true)
			.map((d) => d.text)
			.join("");
		assert.ok(prepStreamText.includes("步骤一/二"), "主循环幕后备忘应作为非 draft 文本流式推给前端筹备区");
		assert.ok(
			draftStreamText.includes("冷鹰指尖扣住案角"),
			`stage_perform 正式正文应打标 draft=true 触发前端自动收拢筹备区，实际 draftStream=${JSON.stringify(draftStreamText)}`,
		);

		const storyFiles = readdirSync(sDir).sort();
		assert.equal(storyFiles.length, 2);
		const beatMd = readFileSync(join(sDir, storyFiles[1]!), "utf8");
		assert.ok(beatMd.includes("冷鹰指尖扣住案角"), "story/*.md 应包含正式正文");
		assert.ok(!beatMd.includes("步骤一/二") && !beatMd.includes("已核对冷鹰"), "story/*.md 绝不可混入幕后备忘");

		const branch = sm.getBranch() as Array<{ type?: string; message?: { role?: string; content?: unknown; details?: Record<string, unknown> } }>;
		const lastAssistant = [...branch].reverse().find((e) => e.type === "message" && e.message?.role === "assistant");
		const tl = (lastAssistant?.message?.details?.rpTimeline ?? []) as Array<{ kind: string; text?: string; draft?: boolean }>;
		assert.ok(
			tl.some((s) => s.kind === "text" && s.draft !== true && s.text?.includes("步骤一/二")),
			"定稿 rpTimeline 应保留步骤一/二幕后备忘供展开回看",
		);
		assert.ok(
			tl.some((s) => s.kind === "text" && s.draft === true && s.text?.includes("冷鹰指尖扣住案角")),
			"定稿 rpTimeline 末尾应保留 draft=true 的正式正文段",
		);
	} finally {
		reg.unregister();
		rmSync(cwd, { recursive: true, force: true });
	}
});




