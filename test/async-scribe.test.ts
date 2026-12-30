import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";

import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
} from "@liyuan/agent-runtime";
import { fauxAssistantMessage, fauxToolCall } from "@liyuan/ai/providers/faux";
import { getModel, registerFauxProvider, streamSimple } from "@liyuan/ai/compat";
import roleplayExtension from "../.liyuan/extensions/roleplay.ts";
import { StageEngine, type StageEngineDeps, type StageStreamFn } from "../src/stage/engine.ts";
import { STATE_ENTRY_TYPE } from "../src/stage/scribe-run.ts";
import { stateFromBranch, type BranchEntryLike } from "../src/stage/assemble.ts";
import { readWorkspaceState } from "../src/workspace-store/state-store.ts";

const SANDBOX_AGENT_DIR = realpathSync(mkdtempSync(join(tmpdir(), "liyuan-async-scribe-agent-")));
process.env.LIYUAN_CODING_AGENT_DIR = SANDBOX_AGENT_DIR;
after(() => rmSync(SANDBOX_AGENT_DIR, { recursive: true, force: true }));

const openSessions: Array<{ session: AgentSession; engine: StageEngine }> = [];
afterEach(async () => {
	for (const { session, engine } of openSessions.splice(0)) {
		await engine.cancelScribe();
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.dispose();
	}
});

function makeTempStage() {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-async-scribe-"));
	writeFileSync(
		join(cwd, "card.json"),
		JSON.stringify({ data: { name: "云澜", description: "{{user}}的师姐", first_mes: "你来了。" } }),
	);
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "card.json", userName: "沈舟" }));
	mkdirSync(join(cwd, ".liyuan"), { recursive: true });
	const sm = SessionManager.create(cwd, join(cwd, "sessions"));
	return { cwd, sm };
}

async function createTestEngine(
	deps: Omit<StageEngineDeps, "getSession"> & { sessionManager: SessionManager },
): Promise<{ engine: StageEngine; session: AgentSession }> {
	const selected = deps.getModel() ?? getModel("anthropic", "claude-sonnet-4-5");
	const agentDir = join(deps.cwd, ".pi-test");
	mkdirSync(agentDir, { recursive: true });
	const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
	modelRuntime.registerProvider(String(selected!.provider), {
		api: selected!.api,
		baseUrl: selected!.baseUrl,
		apiKey: "test-key",
		models: [selected as never],
	});
	await modelRuntime.setRuntimeApiKey(String(selected!.provider), "test-key");
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: deps.cwd,
		agentDir,
		settingsManager,
		extensionFactories: [roleplayExtension],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: deps.cwd,
		agentDir,
		modelRuntime,
		settingsManager,
		resourceLoader,
		sessionManager: deps.sessionManager,
		model: selected as never,
		thinkingLevel: "off",
		noTools: "builtin" as const,
	});
	await session.bindExtensions({ mode: "rpc" });
	session.agent.streamFunction = streamSimple as never;
	const engine = new StageEngine({ ...deps, getSession: () => session as never });
	openSessions.push({ session, engine });
	return { engine, session };
}

function makeSlowSideStream(
	handler: (ctx: unknown, options: { signal?: AbortSignal }) => Promise<string>,
): StageStreamFn {
	return ((model: unknown, context: unknown, options?: { signal?: AbortSignal }) => {
		const queue: Array<Record<string, unknown>> = [];
		let done = false;
		let notify: (() => void) | null = null;
		const push = (ev: Record<string, unknown>) => {
			queue.push(ev);
			notify?.();
			notify = null;
		};
		const finish = () => {
			done = true;
			notify?.();
			notify = null;
		};
		const promise = (async () => {
			try {
				const text = await handler(context, options ?? {});
				if (options?.signal?.aborted) {
					const errMsg = { role: "assistant", content: [], stopReason: "aborted", errorMessage: "aborted" };
					push({ type: "error", reason: "aborted", error: errMsg });
					finish();
					return errMsg;
				}
				const msg = fauxAssistantMessage(text);
				push({ type: "done", reason: "stop", message: msg });
				finish();
				return msg;
			} catch (err) {
				const errMsg = {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: err instanceof Error ? err.message : String(err),
				};
				push({ type: "error", reason: "error", error: errMsg });
				finish();
				return errMsg;
			}
		})();
		return {
			async *[Symbol.asyncIterator]() {
				while (!done || queue.length > 0) {
					if (queue.length > 0) yield queue.shift()!;
					else await new Promise<void>((r) => (notify = r));
				}
			},
			result: () => promise,
		};
	}) as unknown as StageStreamFn;
}

describe("Phase D: async background scribe & concurrency safety", () => {
	it("delivers prose & unlocks UI before slow scribe finishes, and next turn waits for scribe so no state is lost", async () => {
		const { cwd, sm } = makeTempStage();
		const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
		try {
			reg.setResponses([
				fauxAssistantMessage("云澜把灯盏放在石桌上。「今夜起风了，去藏书阁避雨。」"),
				fauxAssistantMessage("两人推门踏入藏书阁。"),
			] as never);

			let releaseScribe1!: () => void;
			let scribeCalls = 0;
			const stateFile = join(cwd, "state.json");
			const order: string[] = [];

			const { engine } = await createTestEngine({
				cwd,
				sessionManager: sm,
				getModel: () => reg.getModel("faux-rp") as never,
				getAuth: async () => ({}),
				getStateFile: () => stateFile,
				sideStreamFn: makeSlowSideStream(async (_ctx, _opts) => {
					scribeCalls += 1;
					if (scribeCalls === 1) {
						await new Promise<void>((r) => (releaseScribe1 = r));
						order.push("scribe1-done");
						return JSON.stringify({ patch: { location: "藏书阁", time: "亥时初" } });
					}
					order.push("scribe2-done");
					return JSON.stringify({ patch: { time: "亥时末" } });
				}),
				events: {
					onTurnEnd: () => order.push("turn-end"),
				},
			});

			// 第 1 拍应立即交付正文并结束，不等慢场记
			const info1 = await engine.performTurn("去避雨吧。");
			assert.equal(info1.aborted, false);
			assert.ok(info1.entryId);
			assert.equal(engine.isStreaming, false);
			assert.equal(engine.hasPendingScribe, true);
			assert.deepEqual(order, ["turn-end"]);

			// 立刻发起第 2 拍：必须自动等待第 1 拍场记落盘后再推进
			const turn2Promise = engine.performTurn("点亮烛火。");
			await new Promise((r) => setTimeout(r, 30));
			// 放行第 1 拍场记
			releaseScribe1();
			const info2 = await turn2Promise;
			assert.equal(info2.aborted, false);
			await engine.waitForScribe();

			// 确认顺序：第 1 拍交付 → 第 1 拍场记落盘 → 第 2 拍交付 → 第 2 拍场记落盘
			assert.equal(order[0], "turn-end");
			assert.equal(order[1], "scribe1-done");
			assert.equal(order[2], "turn-end");
			assert.equal(order[3], "scribe2-done");

			// 第 2 拍继承了第 1 拍的 location（无丢失）并叠加了新 time
			const finalState = stateFromBranch(sm.getBranch() as BranchEntryLike[]);
			assert.equal(finalState.location, "藏书阁");
			assert.equal(finalState.time, "亥时末");
			const diskState = JSON.parse(readFileSync(stateFile, "utf8")) as { location?: string; time?: string };
			assert.equal(diskState.location, "藏书阁");
			assert.equal(diskState.time, "亥时末");
		} finally {
			reg.unregister();
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("cancelScribe aborts in-flight scribe immediately on rewind/branch switch and never pollutes the new branch", async () => {
		const { cwd, sm } = makeTempStage();
		const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
		try {
			reg.setResponses([fauxAssistantMessage("她拔剑指向门外。")] as never);

			let sawAbort = false;
			let releaseScribe!: () => void;
			const stateFile = join(cwd, "state.json");

			const { engine, session } = await createTestEngine({
				cwd,
				sessionManager: sm,
				getModel: () => reg.getModel("faux-rp") as never,
				getAuth: async () => ({}),
				getStateFile: () => stateFile,
				sideStreamFn: makeSlowSideStream(async (_ctx, opts) => {
					await new Promise<void>((resolve) => {
						releaseScribe = resolve;
						opts.signal?.addEventListener("abort", () => {
							sawAbort = true;
							resolve();
						});
					});
					return JSON.stringify({ patch: { location: "绝对不该落盘的脏地点" } });
				}),
			});

			const turn1 = await engine.performTurn("拔剑！");
			assert.ok(turn1.entryId);
			assert.equal(engine.hasPendingScribe, true);

			// 模拟用户立即回退并取消场记
			const branch = sm.getBranch() as Array<{ id: string; type: string }>;
			const userEntry = branch.find((e) => e.type === "message");
			assert.ok(userEntry);
			await engine.cancelScribe();
			session.setLeaf(userEntry.id);
			releaseScribe?.();

			assert.equal(sawAbort, true);
			assert.equal(engine.hasPendingScribe, false);
			const stateEntries = sm.getEntries().filter((e) => e.type === "custom" && (e as { customType?: string }).customType === STATE_ENTRY_TYPE);
			assert.equal(stateEntries.length, 0);
		} finally {
			reg.unregister();
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("enforces leafBefore guard when branch leaf moves during async scribe and keeps panel/worldline tools off roleplay", async () => {
		const { cwd, sm } = makeTempStage();
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ card: "card.json", userName: "沈舟" }),
		);
		const reg = registerFauxProvider({ models: [{ id: "faux-rp" }] });
		try {
			const seenTools: string[] = [];
			reg.setResponses([
				(ctx: any) => {
					seenTools.push(...(ctx.tools ?? []).map((t: any) => t.name));
					return fauxAssistantMessage("她收剑入鞘，静待黎明。");
				},
				fauxAssistantMessage("风声渐歇。"),
			] as never);

			let scribeCount = 0;
			const stateFile = join(cwd, "state.json");

			const { engine, session } = await createTestEngine({
				cwd,
				sessionManager: sm,
				getModel: () => reg.getModel("faux-rp") as never,
				getAuth: async () => ({}),
				getStateFile: () => stateFile,
				loadPanels: () => ({}),
				writePanel: () => ({ ok: true, created: true, reopened: false, activeCount: 1, overLimit: false }),
				closePanel: () => ({ ok: true }),
				loadWorldline: () => [] as never,
				storeSave: () => ({ id: "s1", name: "s", worldlineId: "w1", worldlineName: "主线" }),
				sideStreamFn: makeSlowSideStream(async () => {
					scribeCount += 1;
					await new Promise((r) => setTimeout(r, 35));
					if (scribeCount === 1) {
						return JSON.stringify({ patch: { location: "山门石阶" } });
					}
					return JSON.stringify({ patch: { location: "不该落到旧叶的脏地点" } });
				}),
			});

			// 第 1 拍：扮演模式不再暴露 panel_* / worldline_*，后台场记正常落盘
			await engine.performTurn("先站稳山门。");
			await engine.waitForScribe();
			assert.ok(!seenTools.includes("panel_write") && !seenTools.includes("worldline_store"), "扮演不暴露面板与世界线工具");
			assert.equal(stateFromBranch(sm.getBranch() as BranchEntryLike[]).location, "山门石阶");

			// 第 2 拍：慢场记返回前外部悄悄切回第 1 拍叶节点，验证 leafBefore 守卫拦截脏状态不污染旧叶
			const leafAfterTurn1 = sm.getLeafId()!;
			await engine.performTurn("再写一拍。");
			session.setLeaf(leafAfterTurn1);
			await engine.waitForScribe();

			assert.equal(stateFromBranch(sm.getBranch() as BranchEntryLike[]).location, "山门石阶");
		} finally {
			reg.unregister();
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("写作模式（agent）写完新章落检查点后立即解锁 UI，场记在后台异步落盘不阻塞主拍", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "liyuan-async-agent-scribe-"));
		const wsDir = join(cwd, "cards", "青梧测试");
		mkdirSync(join(wsDir, "story"), { recursive: true });
		mkdirSync(join(wsDir, ".liyuan", "agent-sessions"), { recursive: true });
		mkdirSync(join(wsDir, ".liyuan", "sessions"), { recursive: true });
		writeFileSync(
			join(wsDir, ".liyuan", "workspace.json"),
			JSON.stringify({ version: 3, id: "青梧测试", name: "青梧", createdAt: Date.now() }),
		);
		writeFileSync(
			join(wsDir, "card.json"),
			JSON.stringify({ spec: "chara_card_v3", data: { name: "青梧", description: "测试角色" } }),
		);
		writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "cards/青梧测试", userName: "旅人" }));
		const sm = SessionManager.create(cwd, join(wsDir, ".liyuan", "agent-sessions"));

		const reg = registerFauxProvider({
			models: [{ id: "faux-agent", reasoning: false, contextWindow: 128000, maxTokens: 4096 }],
		});
		try {
			// 让主轮先直接把新章写入 story/，再返回简短收尾答复，触发检查点与新增章场记
			let turnStep = 0;
			let releaseScribe!: () => void;
			const scribeGate = new Promise<void>((r) => {
				releaseScribe = r;
			});
			let scribeStarted = false;
			let scribeFinished = false;
			const events: string[] = [];

			const { engine, session } = await createTestEngine({
				cwd,
				sessionManager: sm,
				getModel: () => reg.getModel("faux-agent") as never,
				getAuth: async () => ({}),
				events: {
					onTurnEnd: () => events.push("turn_end"),
				},
				sideStreamFn: makeSlowSideStream(async () => {
					scribeStarted = true;
					events.push("scribe_start");
					await scribeGate;
					scribeFinished = true;
					events.push("scribe_done");
					return JSON.stringify({ patch: { location: "观景车厢", time: "登车初夜" } });
				}),
			});

			// 用自定义 streamFn 在写作模式模拟「写入 story/001-登车.md 后返回收尾文本」
			session.agent.streamFunction = (() => {
				turnStep += 1;
				if (turnStep === 1) {
					writeFileSync(join(wsDir, "story", "001-登车.md"), "星推开了观景车厢的气压门，空气里浮着咖啡香。", "utf8");
				}
				const msg = fauxAssistantMessage("已写好第 1 章 `story/001-登车.md`。");
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "text_delta", delta: "已写好第 1 章 `story/001-登车.md`。" };
						yield { type: "done", reason: "stop", message: msg };
					},
					async result() {
						return msg;
					},
				};
			}) as never;

			const info = await engine.performTurn("开始写第 1 章");
			assert.equal(info.aborted, false);
			assert.equal(engine.isStreaming, false, "写作模式检查点落盘后主拍必须立刻解锁 UI");
			assert.equal(info.checkpoint?.added.length, 1);
			assert.equal(scribeFinished, false, "慢场记不得阻塞写作模式主拍返回");
			assert.equal(engine.hasPendingScribe, true, "后台场记应托管在 pendingScribe 中");

			await new Promise((r) => setTimeout(r, 25));
			assert.equal(scribeStarted, true, "onTurnEnd 之后后台场记应已启动");
			assert.equal(events[0], "turn_end", "onTurnEnd 必须先于后台场记触发");

			releaseScribe();
			await engine.waitForScribe();
			assert.equal(scribeFinished, true);
			assert.equal(engine.hasPendingScribe, false);

			const persistedState = readWorkspaceState(wsDir);
			assert.equal(persistedState?.location, "观景车厢");
			assert.equal(persistedState?.time, "登车初夜");
		} finally {
			reg.unregister();
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
