import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import roleplayExtension from "../.liyuan/extensions/roleplay.ts";
import { buildGreeting, resolveGreetingSelection } from "../src/greeting.ts";
import { getMcpHub } from "../src/mcp.ts";
import { resolveConfigPath } from "../src/paths.ts";
import { createPersona, loadPersonas, savePersonas } from "../src/personas.ts";
import { DEFAULT_CONFIG, type CharacterCard } from "../src/types.ts";
import { cloneWorkspace, createBlankWorkspace, readWorkspaceMeta } from "../src/workspace.ts";
import { handleApiRequest, type RestHost } from "../server/rest.ts";

function sampleCard(overrides?: Partial<CharacterCard>): CharacterCard {
	return {
		name: "星澜",
		description: "测试卡",
		personality: "",
		scenario: "",
		firstMes: "默认开场白：你好，{{user}}。",
		mesExample: "",
		systemPrompt: "",
		postHistoryInstructions: "",
		creatorNotes: "",
		alternateGreetings: ["", "备选二：{{char}}看着{{user}}。", "自由"],
		tags: [],
		book: [],
		...overrides,
	};
}

test("resolveGreetingSelection：V3 工作区严守 wsMeta.greetingIndex（绝不继承全局串台下标）并支持空首条回退", () => {
	const card = sampleCard();
	const staleGlobalCfg = { ...DEFAULT_CONFIG, userName: "沈舟", greeting: true, greetingIndex: 3 };

	// 1. 新工作区 wsMeta 未设 greetingIndex：必须取 00-default，绝不沿用全局残留的 3（"自由"）
	const fresh = resolveGreetingSelection(card, staleGlobalCfg, {});
	assert.ok(fresh);
	assert.equal(fresh!.fullIndex, 0);
	assert.equal(fresh!.index, 0);
	assert.equal(fresh!.total, 3);
	assert.match(fresh!.text, /默认开场白：你好，沈舟。/);

	// 2. 工作区显式指定 greetingIndex=2（跳过中间空槽 1）：非空序位应为 1/3
	const alt = resolveGreetingSelection(card, staleGlobalCfg, { greetingIndex: 2 });
	assert.ok(alt);
	assert.equal(alt!.fullIndex, 2);
	assert.equal(alt!.index, 1);
	assert.equal(alt!.total, 3);
	assert.match(alt!.text, /备选二：星澜看着沈舟。/);

	// 3. 默认开场白为空、仅备选非空：自动回落第一条非空开场白（fullIndex=2, index=0, total=2）
	const emptyFirstCard = sampleCard({ firstMes: "   " });
	const fallback = resolveGreetingSelection(emptyFirstCard, staleGlobalCfg, {});
	assert.ok(fallback);
	assert.equal(fallback!.fullIndex, 2);
	assert.equal(fallback!.index, 0);
	assert.equal(fallback!.total, 2);
	assert.match(fallback!.text, /备选二：星澜看着沈舟。/);

	// 4. 工作区显式关闭 greeting=false：即使全局 greeting=true 也不返回开场白
	assert.equal(resolveGreetingSelection(card, staleGlobalCfg, { greeting: false }), null);

	// 5. buildGreeting 兼容直调
	assert.match(buildGreeting(card, staleGlobalCfg, {}), /默认开场白：你好，沈舟。/);
});

test("roleplayExtension session_start：新工作区忽略残留 greetingIndex、支持空首条并携带 details.rpGreeting", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-ext-greeting-"));
	try {
		// 场景 A：新工作区有默认 + 备选开场白，全局 config 残留 greetingIndex=2（"自由"）
		const wsA = createBlankWorkspace(cwd, {
			name: "星澜测试",
			firstMes: "九千字默认开场白，欢迎 {{user}}。",
			alternateGreetings: ["备选开场白一", "自由"],
		});
		writeFileSync(
			resolveConfigPath(cwd),
			JSON.stringify(
				{
					...DEFAULT_CONFIG,
					configVersion: 3,
					workspace: wsA.id,
					card: `cards/${wsA.id}`,
					userName: "沈舟",
					greeting: true,
					greetingIndex: 2, // 模拟上一工作区残留的串台下标
				},
				null,
				2,
			),
			"utf8",
		);

		const runSessionStart = async (sessionDir: string) => {
			let handler: ((event: unknown, ctx: unknown) => Promise<void>) | null = null;
			const sent: Array<Record<string, unknown>> = [];
			const piStub = {
				on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => {
					if (name === "session_start") handler = fn;
				},
				registerTool: () => {},
				registerCommand: () => {},
				getActiveTools: () => ["read", "write"],
				setActiveTools: () => {},
				appendEntry: () => {},
				sendMessage: (msg: Record<string, unknown>) => {
					sent.push(msg);
				},
				sendUserMessage: () => {},
			};
			roleplayExtension(piStub as never);
			assert.ok(handler, "应注册 session_start 钩子");
			await handler!(
				{ type: "session_start", reason: "new" },
				{
					cwd,
					ui: { notify: () => {} },
					sessionManager: {
						getSessionDir: () => sessionDir,
						getSessionId: () => "sess-new-1",
						getEntries: () => [],
						getBranch: () => [],
					},
				},
			);
			return sent;
		};

		const sentA = await runSessionStart(wsA.paths.sessionsDir);
		assert.equal(sentA.length, 1, "扮演新会话应注入 1 条开场白");
		assert.equal(sentA[0]!.customType, "rp-greeting");
		assert.match(String(sentA[0]!.content), /九千字默认开场白，欢迎 沈舟。/, "不得被全局残留 greetingIndex=2 劫持成「自由」");
		assert.deepEqual(sentA[0]!.details, {
			rpGreeting: { index: 0, total: 3, fullIndex: 0 },
		});

		// 场景 B：00-default.md 为空，01-alt.md 有内容 -> 仍应自动加载并带出 rpGreeting 元数据
		const wsB = createBlankWorkspace(cwd, {
			name: "空首条测试",
			firstMes: "",
			alternateGreetings: ["备选开场白正文，{{user}} 登场。"],
		});
		writeFileSync(
			resolveConfigPath(cwd),
			JSON.stringify(
				{
					...DEFAULT_CONFIG,
					configVersion: 3,
					workspace: wsB.id,
					card: `cards/${wsB.id}`,
					userName: "沈舟",
					greeting: true,
					greetingIndex: 0,
				},
				null,
				2,
			),
			"utf8",
		);
		const sentB = await runSessionStart(wsB.paths.sessionsDir);
		assert.equal(sentB.length, 1, "首条为空但备选非空时也必须注入开场白");
		assert.match(String(sentB[0]!.content), /备选开场白正文，沈舟 登场。/);
		assert.deepEqual(sentB[0]!.details, {
			rpGreeting: { index: 0, total: 1, fullIndex: 1 },
		});

		// 场景 C：写作模式会话目录 (.liyuan/agent-sessions) 不往讨论树注 rp-greeting
		const sentAgent = await runSessionStart(wsA.paths.agentSessionsDir);
		assert.equal(sentAgent.length, 0);
	} finally {
		await getMcpHub(cwd).closeAll().catch(() => {});
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("cloneWorkspace：默认不携带旧 story/ 正文（避免挡住新开场白）；勾选 includeSessionsAndState 时完整保留", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-clone-story-"));
	try {
		const src = createBlankWorkspace(cwd, {
			name: "源工作区",
			firstMes: "雨夜初见。",
		});
		mkdirSync(src.paths.storyDir, { recursive: true });
		writeFileSync(join(src.paths.storyDir, "000-开场.md"), "旧开场", "utf8");
		writeFileSync(join(src.paths.storyDir, "001-第一章.md"), "旧剧情正文", "utf8");

		const freshClone = cloneWorkspace(cwd, src.id, { name: "干净平行线" });
		assert.equal(existsSync(join(freshClone.paths.storyDir, "001-第一章.md")), false, "默认克隆不应把源工作区旧正文拷进新线");
		assert.equal(existsSync(join(freshClone.paths.greetingsDir, "00-default.md")), true, "克隆必须保留开场白素材");

		const fullClone = cloneWorkspace(cwd, src.id, { name: "续写分支", includeSessionsAndState: true });
		assert.equal(readFileSync(join(fullClone.paths.storyDir, "001-第一章.md"), "utf8"), "旧剧情正文");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("REST：GET /api/card 严守 V3 ws.meta.greetingIndex，PUT /api/workspace/meta 变更开场白触发 syncWorkspaceGreeting", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-rest-greeting-"));
	try {
		const ws = createBlankWorkspace(cwd, {
			name: "清霜",
			firstMes: "开场零",
			alternateGreetings: ["开场一", "开场二"],
		});
		writeFileSync(
			resolveConfigPath(cwd),
			JSON.stringify(
				{
					...DEFAULT_CONFIG,
					configVersion: 3,
					workspace: ws.id,
					card: `cards/${ws.id}`,
					greeting: true,
					greetingIndex: 6, // 残留脏下标
				},
				null,
				2,
			),
			"utf8",
		);

		const syncedWorkspaces: string[] = [];
		const host = {
			cwd,
			isStreaming: () => false,
			currentModel: () => null,
			availableModels: () => [],
			setModel: async () => {},
			setThinking: () => {},
			setAuthKey: async () => {},
			removeAuth: async () => {},
			agentDir: () => join(cwd, ".agent"),
			providerSnapshot: () => null,
			refreshModels: async () => {},
			reloadSession: async () => {},
			softRefreshConfig: async () => {},
			syncWorkspaceGreeting: async (wsId: string) => {
				syncedWorkspaces.push(wsId);
			},
			settleCardPreview: () => true,
			settleScreenshot: () => true,
			runCardPreview: async () => ({ ok: true, id: "mock" }),
			switchToCard: async () => "switched" as const,
			promptCommand: async () => {},
			queueCommand: () => false,
			importPanels: async () => ({ imported: 0, names: [], errors: [] }),
			closePanel: async () => {},
			savePanel: async () => ({ name: "", kind: "markdown", updatedAt: 0 }),
			currentChatId: () => null,
			deleteChat: async () => {},
			sessions: async () => [],
			renameSession: async () => {},
			deleteSession: async () => {},
			deleteCardSessions: async () => 0,
			readSessionFile: async () => "",
			searchSessions: async () => [],
			applyStatePatch: async () => ({ applied: [], warnings: [] }),
			refreshState: async () => ({ kind: "skipped" }),
			notify: () => {},
			worldlineView: () => ({ saves: [], worldlines: [], activeId: null }),
			storyView: () => ({ files: [] }),
			storyDiff: () => ({ files: [] }),
			editStoryFile: async () => ({}),
			deleteWorldlineSave: () => {},
			renameWorldline: () => {},
		} as unknown as RestHost;

		const srv = createServer((req, res) => {
			void handleApiRequest(req, res, host).then((handled) => {
				if (!handled) {
					res.statusCode = 404;
					res.end("not found");
				}
			});
		});
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
		const addr = srv.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		const base = `http://127.0.0.1:${port}`;

		try {
			const cardRes = await fetch(`${base}/api/card`);
			assert.equal(cardRes.status, 200);
			const cardJson = (await cardRes.json()) as { greetingIndex: number; greetings: unknown[] };
			assert.equal(cardJson.greetingIndex, 0, "GET /api/card 不应把全局残留 greetingIndex=6 投影到新工作区");
			assert.equal(cardJson.greetings.length, 3);

			const metaRes = await fetch(`${base}/api/workspace/meta`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ workspaceId: ws.id, patch: { greetingIndex: 2 } }),
			});
			assert.equal(metaRes.status, 200);
			assert.equal(readWorkspaceMeta(ws.dir)?.greetingIndex, 2);
			assert.deepEqual(syncedWorkspaces, [ws.id], "修改当前工作区 greetingIndex 必须触发 syncWorkspaceGreeting");

			// 人设锁定与解除锁定：解除本卡锁定（lockToCard: false）绝不可串改全局默认 current
			let pStore = loadPersonas(cwd);
			const pA = createPersona(pStore, { name: "全局默认沈舟", persona: "全局默认身份" });
			const pB = createPersona(pA.store, { name: "本卡专属沈舟", persona: "本卡锁定身份" });
			pStore = { ...pB.store, current: pA.id };
			savePersonas(cwd, pStore);

			const lockRes = await fetch(`${base}/api/personas/select`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ id: pB.id, lockToCard: true }),
			});
			assert.equal(lockRes.status, 200);
			let afterLock = loadPersonas(cwd);
			assert.equal(afterLock.current, pA.id, "锁定本卡不应改动全局默认 current");
			assert.equal(afterLock.byWorkspace?.[ws.id], pB.id);

			const unlockRes = await fetch(`${base}/api/personas/select`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ id: pB.id, lockToCard: false }),
			});
			assert.equal(unlockRes.status, 200);
			const afterUnlock = loadPersonas(cwd);
			assert.equal(afterUnlock.current, pA.id, "解除本卡锁定绝不能把全局默认 current 串改为被解锁的人设");
			assert.equal(afterUnlock.byWorkspace?.[ws.id], undefined);
		} finally {
			srv.closeAllConnections();
			await new Promise<void>((r) => srv.close(() => r()));
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
