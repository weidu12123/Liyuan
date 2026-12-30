import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { assetVault } from "../src/asset-vault.ts";
import { writeCardJsonToPng } from "../src/card.ts";
import { resolveConfigPath } from "../src/paths.ts";
import { WorkspaceRepo } from "../src/workspace-store/repo.ts";
import { resolveWorkspace } from "../src/workspace.ts";
import { buildWorkspacePreview } from "../server/card-preview.ts";
import { handleApiRequest, loadCardFrontSnapshot, type RestHost } from "../server/rest.ts";
import { WorkspaceWatcher } from "../server/workspace-watcher.ts";

// 最小合法 1x1 PNG
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

function makeSampleCardPng(): Buffer {
	const raw = {
		spec: "chara_card_v3",
		spec_version: "3.0",
		data: {
			name: "林清霜",
			description: "青云峰剑修师姐。",
			personality: "外冷内热",
			scenario: "雪夜论剑台",
			first_mes: "「{{user}}，雪已深了。」<status>灵力:100</status>",
			mes_example: "",
			tags: ["仙侠", "师姐"],
			character_book: {
				name: "青云剑宗录",
				entries: [
					{
						id: 1,
						keys: ["青云峰"],
						comment: "青云峰总览",
						content: "青云峰常年积雪。",
						enabled: true,
						constant: true,
						insertion_order: 100,
						position: "before_char",
					},
				],
			},
			extensions: {
				regex_scripts: [
					{
						id: "r1",
						scriptName: "状态栏皮肤",
						findRegex: "<status>([\\s\\S]*?)</status>",
						replaceString: "<div class=\"card-status\">$1</div>",
						placement: [2],
						disabled: false,
						markdownOnly: true,
					},
				],
			},
		},
	};
	return writeCardJsonToPng(TINY_PNG, raw);
}

function makeMockHost(cwd: string): { host: RestHost; switched: string[]; refreshed: number } {
	const state = { switched: [] as string[], refreshed: 0 };
	const stub = async () => {};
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
		refreshModels: stub,
		reloadSession: stub,
		softRefreshConfig: async () => {
			state.refreshed++;
		},
		settleCardPreview: () => true,
		settleScreenshot: () => true,
		runCardPreview: async () => ({ ok: true, id: "mock" }),
		switchToCard: async () => "switched" as const,
		switchWorkspace: async (wsId: string) => {
			state.switched.push(wsId);
			const cfgPath = resolveConfigPath(cwd);
			const cur = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
			writeFileSync(
				cfgPath,
				JSON.stringify({ ...cur, workspace: wsId, card: `cards/${wsId}`, configVersion: 3 }, null, 2),
				"utf8",
			);
			return "switched" as const;
		},
		promptCommand: stub,
		queueCommand: () => false,
		importPanels: async () => ({ imported: 0, names: [], errors: [] }),
		closePanel: stub,
		savePanel: async () => ({ name: "", kind: "markdown", updatedAt: 0 }),
		currentChatId: () => null,
		deleteChat: stub,
		sessions: async () => [],
		renameSession: stub,
		deleteSession: stub,
		deleteCardSessions: async () => 0,
		readSessionFile: async () => "",
		searchSessions: async () => [],
		applyStatePatch: async () => ({ applied: [], warnings: [] }),
		refreshState: async () => ({ kind: "skipped" }),
		notify: () => {},
		worldlineView: () => ({ saves: [], worldlines: [], activeId: null }) as unknown as ReturnType<RestHost["worldlineView"]>,
		storyView: () => ({ files: [] }),
		storyDiff: () => ({ files: [] }),
		editStoryFile: async () => ({}),
		deleteWorldlineSave: () => {},
		renameWorldline: () => {},
	} as unknown as RestHost;
	return { host, ...state, get refreshed() { return state.refreshed; } };
}

test("Phase 4: V3 REST 全链路（导入原包、世界书自动入库与按值复制、FS 作用域、直读体检/预览、打包回库、历史回滚）", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-p4-rest-"));
	const mock = makeMockHost(cwd);
	const server = createServer(async (req, res) => {
		const handled = await handleApiRequest(req, res, mock.host);
		if (!handled) {
			res.writeHead(404);
			res.end("not found");
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const base = `http://127.0.0.1:${addr.port}`;

	const jsonReq = async (path: string, init?: RequestInit) => {
		const res = await fetch(`${base}${path}`, init);
		const text = await res.text();
		return { status: res.status, data: text ? JSON.parse(text) : null };
	};

	try {
		// 1. 导入含世界书的 PNG 角色卡，选择不挂载自带世界书（但自带世界书必须自动复制进共享库！）
		const pngBuf = makeSampleCardPng();
		const imp = await jsonReq("/api/library/cards/import", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				fileName: "lin-qingshuang.png",
				dataBase64: pngBuf.toString("base64"),
				createWorkspace: true,
				mountEmbeddedLore: false,
				switch: true,
			}),
		});
		assert.equal(imp.status, 200, JSON.stringify(imp.data));
		assert.equal(imp.data.ok, true);
		assert.ok(imp.data.workspace?.id);
		assert.ok(imp.data.archivedLoreBook, "卡自带世界书应自动复制进共享世界书库");
		const wsId = imp.data.workspace.id as string;
		assert.deepEqual(mock.switched, [wsId]);

		// 2. 查卡库、共享世界书库、工作区列表
		const cardsRes = await jsonReq("/api/library/cards");
		assert.equal(cardsRes.status, 200);
		assert.equal(cardsRes.data.cards.length, 1);
		assert.equal(cardsRes.data.cards[0].linkedWorkspaces.length, 1);

		const loreLibRes = await jsonReq("/api/library/lorebooks");
		assert.equal(loreLibRes.status, 200);
		assert.equal(loreLibRes.data.books.length, 1);
		const libBookPath = loreLibRes.data.books[0].relPath as string;

		const wsListRes = await jsonReq("/api/workspaces");
		assert.equal(wsListRes.status, 200);
		assert.equal(wsListRes.data.currentWorkspaceId, wsId);

		// 工作区此刻未挂载世界书（lore/ 为空）
		const treeBefore = await jsonReq(`/api/fs/tree?scope=workspace&workspace=${encodeURIComponent(wsId)}`);
		assert.equal(treeBefore.status, 200);
		const loreNodeBefore = treeBefore.data.tree.find((n: { name: string }) => n.name === "lore");
		assert.equal(loreNodeBefore?.children?.length ?? 0, 0);

		// 3. 从共享世界书库按值复制到当前工作区
		const copyRes = await jsonReq("/api/library/lorebooks/copy-to-workspace", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ bookPath: libBookPath, workspaceId: wsId }),
		});
		assert.equal(copyRes.status, 200);
		assert.equal(copyRes.data.entryCount, 1);

		// 4. 通过 /api/fs/tree 与 /api/workspace/lore/entry 读写工作区文件
		const treeAfter = await jsonReq(`/api/fs/tree?scope=workspace&workspace=${encodeURIComponent(wsId)}`);
		assert.equal(treeAfter.status, 200);
		const loreFolder = treeAfter.data.tree.find((n: { name: string }) => n.name === "lore")?.children?.[0];
		assert.ok(loreFolder?.children?.some((f: { name: string }) => f.name.endsWith(".md")));
		const loreEntryRel = loreFolder.children.find((f: { name: string }) => f.name.endsWith(".md")).relPath as string;

		const entryGet = await jsonReq(
			`/api/workspace/lore/entry?scope=workspace&workspace=${encodeURIComponent(wsId)}&path=${encodeURIComponent(loreEntryRel)}`,
		);
		assert.equal(entryGet.status, 200);
		assert.equal(entryGet.data.entry.title, "青云峰总览");

		const entryPut = await jsonReq("/api/workspace/lore/entry", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				scope: "workspace",
				workspace: wsId,
				path: loreEntryRel,
				entry: { ...entryGet.data.entry, content: "青云峰常年积雪，剑气凛然。" },
			}),
		});
		assert.equal(entryPut.status, 200);

		// 用 /api/fs/file?scope=workspace 改 ui HTML 皮肤文件
		const uiTree = treeAfter.data.tree.find((n: { name: string }) => n.name === "ui");
		const htmlNode = uiTree.children.find((n: { name: string }) => n.name.endsWith(".html"));
		assert.ok(htmlNode);

		// 记录检查点以验证后续回滚
		const wsInfo = resolveWorkspace(cwd, wsId)!;
		const hist = new WorkspaceRepo(wsInfo.dir);
		const cp1 = hist.commit({ actor: "user", message: "修改前基线", force: true, coalesceWindowMs: 0 });
		assert.ok(cp1);

		const putHtml = await jsonReq(`/api/fs/file?scope=workspace&workspace=${encodeURIComponent(wsId)}`, {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				path: htmlNode.relPath,
				content: "<div class=\"card-status v2\">$1</div>",
			}),
		});
		assert.equal(putHtml.status, 200);

		// 5. 直读概览、体检、预览、cardfront 与封面快路径
		const ov = await jsonReq(`/api/workspace/overview?workspaceId=${encodeURIComponent(wsId)}`);
		assert.equal(ov.status, 200);
		assert.equal(ov.data.cardName, "林清霜");

		const chk = await jsonReq("/api/workspace/check", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ workspaceId: wsId }),
		});
		assert.equal(chk.status, 200);
		assert.equal(chk.data.ok, true);

		const prev = await jsonReq("/api/workspace/preview", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ workspaceId: wsId }),
		});
		assert.equal(prev.status, 200);
		assert.ok(prev.data.preview.front.rules.some((r: { replace: string }) => r.replace.includes("card-status v2")));

		// buildWorkspacePreview 直接函数断言
		const directPrev = buildWorkspacePreview(wsInfo.dir, "沈清秋", null);
		assert.equal(directPrev.front.userName, "沈清秋");
		assert.ok(directPrev.front.rules.some((r) => r.replace.includes("card-status v2")));

		// loadCardFrontSnapshot V3 直读
		const frontSnap = loadCardFrontSnapshot(cwd);
		assert.equal(frontSnap.enabled, true);
		assert.equal(frontSnap.rules.length, 1);

		// 封面快路径（?workspace= 与 ?path=cards/<id> 双兼容）
		const coverRes = await fetch(`${base}/api/cards/image?workspace=${encodeURIComponent(wsId)}`);
		assert.equal(coverRes.status, 200);
		assert.equal(coverRes.headers.get("content-type"), "image/png");
		const coverRes2 = await fetch(`${base}/api/cards/image?path=${encodeURIComponent(`cards/${wsId}`)}`);
		assert.equal(coverRes2.status, 200);

		// 6. 打包回原包库 + 下载导出 PNG
		const packLib = await jsonReq("/api/workspaces/pack", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ workspaceId: wsId, format: "png", loreMode: "all", fileNameStem: "林清霜-改版" }),
		});
		assert.equal(packLib.status, 200);
		assert.ok(existsSync(packLib.data.archiveAbsPath));

		const packDl = await fetch(`${base}/api/workspaces/pack`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ workspaceId: wsId, format: "json", loreMode: "all", download: true }),
		});
		assert.equal(packDl.status, 200);
		const dlJson = JSON.parse(await packDl.text());
		assert.equal(dlJson.data.name, "林清霜");

		// 7. 历史检查点查询与回滚恢复 HTML 皮肤
		const histRes = await jsonReq(`/api/workspaces/history?workspaceId=${encodeURIComponent(wsId)}`);
		assert.equal(histRes.status, 200);
		assert.ok(histRes.data.checkpoints.length >= 1);

		const restoreRes = await jsonReq("/api/workspaces/history/restore", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ workspaceId: wsId, checkpointId: cp1.id }),
		});
		assert.equal(restoreRes.status, 200);

		const readBack = await jsonReq(
			`/api/fs/file?scope=workspace&workspace=${encodeURIComponent(wsId)}&path=${encodeURIComponent(htmlNode.relPath)}`,
		);
		assert.equal(readBack.status, 200);
		assert.ok(!readBack.data.content.includes("v2"), "回滚后应恢复为修改前的皮肤 HTML");

		// 7.5 工作区级永久沙箱授权读写与清空
		const grantsPut = await jsonReq("/api/workspaces/sandbox-grants", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				workspaceId: wsId,
				sandboxAllow: ["assets/lorebooks", "assets/lorebooks"],
				sandboxBashAllow: ["git status", "git  status"],
			}),
		});
		assert.equal(grantsPut.status, 200);
		assert.deepEqual(grantsPut.data.sandboxAllow, ["assets/lorebooks"]);
		assert.deepEqual(grantsPut.data.sandboxBashAllow, ["git status"]);
		const grantsGet = await jsonReq(`/api/workspaces/sandbox-grants?workspace=${encodeURIComponent(wsId)}`);
		assert.equal(grantsGet.status, 200);
		assert.deepEqual(grantsGet.data.sandboxAllow, ["assets/lorebooks"]);
		assert.deepEqual(grantsGet.data.sandboxBashAllow, ["git status"]);
		const grantsClear = await jsonReq("/api/workspaces/sandbox-grants", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ workspaceId: wsId, sandboxAllow: [], sandboxBashAllow: [] }),
		});
		assert.equal(grantsClear.status, 200);
		assert.deepEqual(grantsClear.data.sandboxAllow, []);
		assert.deepEqual(grantsClear.data.sandboxBashAllow, []);

		// 8. 角色卡原包库持久化缓存、只读详情接口、剥离 chunk 封面快路径与回收站软删
		const libCards = await jsonReq("/api/library/cards");
		assert.equal(libCards.status, 200);
		assert.ok(libCards.data.cards.length >= 2);
		assert.ok(existsSync(join(cwd, ".liyuan-cache", "card-archives.json")), "应生成原包库磁盘持久化缓存");

		const detailRes = await jsonReq(
			`/api/library/cards/detail?path=${encodeURIComponent(packLib.data.archiveRelPath)}`,
		);
		assert.equal(detailRes.status, 200);
		assert.equal(detailRes.data.card.name, "林清霜");
		assert.ok(detailRes.data.card.description.includes("青云峰"));
		assert.ok(detailRes.data.card.embeddedLore.count >= 1);

		const stripImgRes = await fetch(
			`${base}/api/cards/image?path=${encodeURIComponent(packLib.data.archiveRelPath)}&strip=1`,
		);
		assert.equal(stripImgRes.status, 200);
		const stripBuf = Buffer.from(await stripImgRes.arrayBuffer());
		assert.ok(
			stripBuf.length < readFileSync(packLib.data.archiveAbsPath).length,
			"strip=1 封面应剥离内嵌卡数据 chunk 以显著缩小体积",
		);

		const delArchiveRes = await jsonReq(
			`/api/library/cards?path=${encodeURIComponent(packLib.data.archiveRelPath)}`,
			{ method: "DELETE" },
		);
		assert.equal(delArchiveRes.status, 200);
		assert.equal(delArchiveRes.data.trashed, true);
		assert.equal(existsSync(packLib.data.archiveAbsPath), false);
		const trashedItem = assetVault(cwd)
			.trashList()
			.find((it) => it.from === packLib.data.archiveRelPath);
		assert.ok(trashedItem, "删除原包应移入 assetVault 回收站而非不可逆硬删");
		assetVault(cwd).trashRestore(trashedItem.file);
		assert.equal(existsSync(packLib.data.archiveAbsPath), true, "从回收站应可完整还原已删原包");

		// 9. 共享世界书库持久化缓存、导出 ST JSON、JSON 一键转明文目录与目录软删进回收站
		const rawLoreAbs = join(cwd, "assets", "lorebooks", "外域志.json");
		writeFileSync(
			rawLoreAbs,
			JSON.stringify({
				name: "外域志",
				entries: {
					"0": { uid: 0, key: ["极北"], comment: "极北冰原", content: "终年暴雪。", disable: false, constant: true, order: 100 },
				},
			}),
			"utf8",
		);
		const loreListRes = await jsonReq("/api/library/lorebooks");
		assert.equal(loreListRes.status, 200);
		assert.ok(existsSync(join(cwd, ".liyuan-cache", "lorebook-library.json")), "应生成世界书库持久化缓存");
		const extLoreItem = loreListRes.data.books.find((b: { folder?: string }) => b.folder === "外域志.json");
		assert.ok(extLoreItem, "世界书列表应返回 folder 字段以供搜索");
		assert.equal(extLoreItem.constantCount, 1);

		const convRes = await jsonReq("/api/library/lorebooks/convert-to-dir", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: "assets/lorebooks/外域志.json" }),
		});
		assert.equal(convRes.status, 200);
		assert.equal(convRes.data.trashedSource, true);
		assert.equal(existsSync(rawLoreAbs), false, "转换后原 JSON 应移入回收站避免双份共存");
		assert.ok(existsSync(join(cwd, convRes.data.relPath, "book.json")));

		const exportDirRes = await fetch(
			`${base}/api/library/lorebooks/export?path=${encodeURIComponent(convRes.data.relPath)}`,
		);
		assert.equal(exportDirRes.status, 200);
		const exportedJson = JSON.parse(await exportDirRes.text());
		assert.equal(exportedJson.name, "外域志");
		assert.ok(exportedJson.entries && Object.keys(exportedJson.entries).length === 1);

		const delDirRes = await jsonReq(
			`/api/library/lorebooks?path=${encodeURIComponent(convRes.data.relPath)}`,
			{ method: "DELETE" },
		);
		assert.equal(delDirRes.status, 200);
		assert.equal(delDirRes.data.trashed, true);
		assert.equal(existsSync(join(cwd, convRes.data.relPath)), false);
		assert.ok(
			assetVault(cwd)
				.trashList()
				.some((it) => it.from.startsWith(`${convRes.data.relPath}/`)),
			"删除目录型世界书应将其内部文件移入 assetVault 回收站",
		);
	} finally {
		server.close();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("Phase 4: WorkspaceWatcher 防抖分流且忽略 .liyuan/ 内部运行态", async () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-p4-watch-"));
	mkdirSync(join(dir, "ui"), { recursive: true });
	mkdirSync(join(dir, "story"), { recursive: true });
	mkdirSync(join(dir, ".liyuan", "sessions"), { recursive: true });

	const events: { front: number; story: number; fs: string[][] } = { front: 0, story: 0, fs: [] };
	const watcher = new WorkspaceWatcher({
		onCardFrontChanged: () => {
			events.front++;
		},
		onWorkspaceMetaChanged: () => {},
		onStoryChanged: () => {
			events.story++;
		},
		onFsChanged: (_dir, paths) => {
			events.fs.push(paths);
		},
	});

	try {
		watcher.watch(dir);
		await new Promise((r) => setTimeout(r, 80));

		// 内部会话写入应被静默忽略
		writeFileSync(join(dir, ".liyuan", "sessions", "s1.jsonl"), "{}\n", "utf8");
		await new Promise((r) => setTimeout(r, 260));
		assert.equal(events.front, 0);
		assert.equal(events.story, 0);
		assert.equal(events.fs.length, 0);

		// ui/ 改动应触发 cardfront + fs
		writeFileSync(join(dir, "ui", "001-hud.html"), "<div>ok</div>", "utf8");
		// story/ 改动应触发 story + fs
		writeFileSync(join(dir, "story", "01.md"), "# 第一章", "utf8");
		await new Promise((r) => setTimeout(r, 520));

		assert.ok(events.front >= 1, "修改 ui/*.html 应触发 onCardFrontChanged");
		assert.ok(events.story >= 1, "修改 story/*.md 应触发 onStoryChanged");
		assert.ok(events.fs.length >= 1, "可见文件变更应触发 onFsChanged");
	} finally {
		watcher.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});
