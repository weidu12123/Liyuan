import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { writeStoreZip } from "../src/backup.ts";
import { defaultState } from "../src/state.ts";
import { cloneWorkspace, createBlankWorkspace, readWorkspaceMeta, writeWorkspaceMeta } from "../src/workspace.ts";
import {
	WORKSPACE_ARCHIVE_FORMAT,
	WORKSPACE_ARCHIVE_MANIFEST,
	WORKSPACE_ARCHIVE_VERSION,
	WorkspaceRepo,
	exportWorkspaceArchive,
	importWorkspaceArchive,
	readWorkspaceRecap,
	readWorkspaceState,
	writeWorkspaceRecap,
	writeWorkspaceState,
} from "../src/workspace-store/index.ts";

test("WorkspaceArchive：整工作区 .zip 导出导入完整保留可见文件+双轨会话+状态+前情+记忆，默认排除 repo 且不覆盖同名工作区", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-ws-archive-"));
	try {
		const ws = createBlankWorkspace(cwd, { name: "苍岚迁移测试", mode: "roleplay" });
		// 写入可见内容（story/memory/ui/lore）
		writeFileSync(join(ws.paths.storyDir, "000-开场.md"), "风雪茶馆开场白", "utf8");
		writeFileSync(join(ws.paths.storyDir, "001-第1拍.md"), "> **玩家**：进门点茶。\n\n掌柜端上热茶。", "utf8");
		mkdirSync(ws.paths.memoryDir, { recursive: true });
		writeFileSync(join(ws.paths.memoryDir, "MEMORY.md"), "# 记忆索引\n- [伏笔](foreshadow.md)\n", "utf8");
		writeFileSync(join(ws.paths.memoryDir, "foreshadow.md"), "茶馆掌柜其实是隐世剑修。", "utf8");
		// 写入双轨会话、状态、前情、草稿（草稿不应被导出）
		mkdirSync(ws.paths.sessionsDir, { recursive: true });
		mkdirSync(ws.paths.agentSessionsDir, { recursive: true });
		mkdirSync(ws.paths.draftsDir, { recursive: true });
		writeFileSync(join(ws.paths.sessionsDir, "rp.jsonl"), '{"type":"session"}\n', "utf8");
		writeFileSync(join(ws.paths.agentSessionsDir, "ag.jsonl"), '{"type":"session"}\n', "utf8");
		writeFileSync(join(ws.paths.draftsDir, "temp.json"), '{"draft":"should-not-export"}\n', "utf8");
		writeWorkspaceState(ws.dir, { ...defaultState(), location: "风雪茶馆", mvu: { hp: 88 } });
		writeWorkspaceRecap(ws.dir, {
			version: 1,
			summary: "前情：刚进茶馆避雪。",
			coveredFiles: { "000-开场.md": "abc" },
			coveredCount: 1,
			coveredChars: 10,
			updatedAt: Date.now(),
			updatedBy: "roleplay",
		});
		const repo = new WorkspaceRepo(ws.dir);
		repo.commit({ actor: "roleplay", message: "落盘第 1 拍" });
		repo.commit({ actor: "user", message: "补记基线", force: true, coalesceWindowMs: 0 });
		assert.ok(repo.list().length >= 3);

		// 1. 默认导出（includeHistory = false）
		const zipNoHist = join(cwd, "out-no-hist.liyuan-ws.zip");
		const exp1 = exportWorkspaceArchive(cwd, ws.id, zipNoHist);
		assert.equal(exp1.manifest.includeHistory, false);
		assert.ok(existsSync(zipNoHist));

		// 导入回同一仓库 → 自动分配不碰撞 ID，绝不覆盖原工作区
		const imp1 = await importWorkspaceArchive(cwd, zipNoHist);
		assert.notEqual(imp1.workspace.id, ws.id, "导入不得覆盖已存在的同名工作区");
		assert.equal(readFileSync(join(imp1.workspace.paths.storyDir, "001-第1拍.md"), "utf8"), "> **玩家**：进门点茶。\n\n掌柜端上热茶。");
		assert.equal(readFileSync(join(imp1.workspace.paths.memoryDir, "foreshadow.md"), "utf8"), "茶馆掌柜其实是隐世剑修。");
		assert.equal(existsSync(join(imp1.workspace.paths.sessionsDir, "rp.jsonl")), true);
		assert.equal(existsSync(join(imp1.workspace.paths.agentSessionsDir, "ag.jsonl")), true);
		assert.equal(existsSync(join(imp1.workspace.paths.draftsDir, "temp.json")), false, "临时断流稿纸不应被导出");
		assert.equal(readWorkspaceState(imp1.workspace.dir).location, "风雪茶馆");
		assert.deepEqual(readWorkspaceState(imp1.workspace.dir).mvu, { hp: 88 });
		assert.equal(readWorkspaceRecap(imp1.workspace.dir)?.summary, "前情：刚进茶馆避雪。");
		// 默认不含旧历史，但导入后自动初始化 1 条基线提交
		assert.equal(new WorkspaceRepo(imp1.workspace.dir).list().length, 1);

		// 2. 勾选携带完整版本历史导出（includeHistory = true）
		const zipWithHist = join(cwd, "out-with-hist.liyuan-ws.zip");
		const exp2 = exportWorkspaceArchive(cwd, ws.id, zipWithHist, { includeHistory: true });
		assert.equal(exp2.manifest.includeHistory, true);
		const imp2 = await importWorkspaceArchive(cwd, zipWithHist, { name: "带历史副本" });
		assert.equal(imp2.workspace.meta.name, "带历史副本");
		assert.ok(new WorkspaceRepo(imp2.workspace.dir).list().length >= 3, "带历史导入应完整保留原有提交记录");

		// 3. 兼容旧迁移包：zip 中仍含 .liyuan/btw/ 时可平滑导入不报错
		const legacyZip = join(cwd, "legacy-with-btw.liyuan-ws.zip");
		writeStoreZip(
			[
				{
					name: WORKSPACE_ARCHIVE_MANIFEST,
					data: Buffer.from(
						JSON.stringify({
							format: WORKSPACE_ARCHIVE_FORMAT,
							version: WORKSPACE_ARCHIVE_VERSION,
							workspaceId: "legacy-ws",
							name: "老迁移包",
							mode: "roleplay",
							exportedAt: new Date().toISOString(),
							includeHistory: false,
							fileCount: 2,
						}),
						"utf8",
					),
				},
				{
					name: "workspace/.liyuan/workspace.json",
					data: Buffer.from(
						JSON.stringify({ version: 3, id: "legacy-ws", name: "老迁移包", mode: "roleplay", createdAt: new Date().toISOString() }),
						"utf8",
					),
				},
				{ name: "workspace/story/000-开场.md", data: Buffer.from("老归档开场", "utf8") },
				{ name: "workspace/.liyuan/btw/old.jsonl", data: Buffer.from('{"type":"session"}\n', "utf8") },
			],
			legacyZip,
		);
		const impLegacy = await importWorkspaceArchive(cwd, legacyZip);
		assert.equal(readFileSync(join(impLegacy.workspace.paths.storyDir, "000-开场.md"), "utf8"), "老归档开场");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("WorkspaceArchive：恶意路径穿越（zip-slip）与损坏清单必须被硬拒绝", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-ws-archive-sec-"));
	try {
		const evilZip = join(cwd, "evil.zip");
		writeStoreZip(
			[
				{
					name: WORKSPACE_ARCHIVE_MANIFEST,
					data: Buffer.from(
						JSON.stringify({
							format: WORKSPACE_ARCHIVE_FORMAT,
							version: WORKSPACE_ARCHIVE_VERSION,
							appVersion: "1.7.2",
							workspaceId: "evil",
							workspaceName: "evil",
							includeHistory: false,
							exportedAt: new Date().toISOString(),
							fileCount: 1,
						}),
						"utf8",
					),
				},
				{ name: "../escaped.txt", data: Buffer.from("pwned", "utf8") },
			],
			evilZip,
		);
		await assert.rejects(() => importWorkspaceArchive(cwd, evilZip));
		assert.equal(existsSync(join(cwd, "escaped.txt")), false);

		const badZip = join(cwd, "not-ws.zip");
		writeStoreZip([{ name: "hello.txt", data: Buffer.from("nope", "utf8") }], badZip);
		await assert.rejects(() => importWorkspaceArchive(cwd, badZip), /liyuan-workspace-archive\.json/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("WorkspaceArchive & cloneWorkspace：跨机导入自动重写会话 cwd、剔除非白名单 .liyuan 文件与 sourceCard、导出不自套娃且克隆保留 recap.json", async () => {
	const cwdA = mkdtempSync(join(tmpdir(), "liyuan-ws-cross-a-"));
	const cwdB = mkdtempSync(join(tmpdir(), "liyuan-ws-cross-b-"));
	try {
		const ws = createBlankWorkspace(cwdA, { name: "跨机作品", mode: "roleplay" });
		writeWorkspaceMeta(ws.dir, { ...ws.meta, sourceCard: "assets/cards/original.png" });
		mkdirSync(ws.paths.sessionsDir, { recursive: true });
		mkdirSync(ws.paths.agentSessionsDir, { recursive: true });
		writeFileSync(
			join(ws.paths.sessionsDir, "rp1.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00Z", cwd: "Z:\\NonExistentMachine\\OldPath" })}\n{"type":"custom","id":"n1"}\n`,
			"utf8",
		);
		writeFileSync(
			join(ws.paths.agentSessionsDir, "ag1.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "a1", timestamp: "2026-01-01T00:00:00Z", cwd: "/opt/other-host/old" })}\n`,
			"utf8",
		);
		writeFileSync(join(ws.paths.storyDir, "001.md"), "正文一", "utf8");
		writeWorkspaceRecap(ws.dir, {
			version: 1,
			summary: "前情摘要",
			coveredFiles: { "001.md": "abc" },
			coveredCount: 1,
			coveredChars: 3,
			updatedAt: Date.now(),
			updatedBy: "agent",
		});
		// 在工作区放一个旧导出的 .liyuan-ws.zip，验证再次导出不会自套娃
		writeFileSync(join(ws.dir, "old-backup.liyuan-ws.zip"), Buffer.from("fake-zip"));

		const zipOut = join(cwdA, "out.liyuan-ws.zip");
		exportWorkspaceArchive(cwdA, ws.id, zipOut);

		// 1) 导入到另一台机（cwdB）
		const imp = await importWorkspaceArchive(cwdB, zipOut);
		const rpHeader = JSON.parse(readFileSync(join(imp.workspace.paths.sessionsDir, "rp1.jsonl"), "utf8").split("\n")[0]!);
		const agHeader = JSON.parse(readFileSync(join(imp.workspace.paths.agentSessionsDir, "ag1.jsonl"), "utf8").split("\n")[0]!);
		assert.equal(rpHeader.cwd, resolve(cwdB), "扮演会话首行 cwd 必须重写为目标机 cwd");
		assert.equal(agHeader.cwd, resolve(cwdB), "写作会话首行 cwd 必须重写为目标机 cwd");
		assert.equal(readWorkspaceMeta(imp.workspace.dir)?.sourceCard, undefined, "导入后不应保留原机 sourceCard 指针");
		assert.equal(existsSync(join(imp.workspace.dir, "old-backup.liyuan-ws.zip")), false, "导出不应套娃打包 *.liyuan-ws.zip");

		// 2) 构造含非白名单 .liyuan/ 杂文件的压缩包，导入必须自动剔除
		const dirtyZip = join(cwdB, "dirty.liyuan-ws.zip");
		writeStoreZip(
			[
				{
					name: WORKSPACE_ARCHIVE_MANIFEST,
					data: Buffer.from(
						JSON.stringify({
							format: WORKSPACE_ARCHIVE_FORMAT,
							version: WORKSPACE_ARCHIVE_VERSION,
							appVersion: "1.0.0",
							workspaceId: "dirty-ws",
							workspaceName: "脏包测试",
							includeHistory: false,
							exportedAt: new Date().toISOString(),
							fileCount: 2,
						}),
					),
				},
				{
					name: "workspace/.liyuan/workspace.json",
					data: Buffer.from(JSON.stringify({ version: 3, id: "dirty-ws", name: "脏包测试", mode: "roleplay", createdAt: new Date().toISOString() })),
				},
				{ name: "workspace/.liyuan/sneaky.txt", data: Buffer.from("should be stripped") },
				{ name: "workspace/.liyuan/drafts/d.txt", data: Buffer.from("draft stripped") },
				{ name: "workspace/card.json", data: Buffer.from(JSON.stringify({ name: "脏包测试" })) },
			],
			dirtyZip,
		);
		const cleanImp = await importWorkspaceArchive(cwdB, dirtyZip);
		assert.equal(existsSync(join(cleanImp.workspace.dir, ".liyuan", "sneaky.txt")), false);
		assert.equal(existsSync(join(cleanImp.workspace.dir, ".liyuan", "drafts", "d.txt")), false);

		// 3) cloneWorkspace(includeSessionsAndState: true) 必须连同 recap.json 一起拷贝
		const cloned = cloneWorkspace(cwdA, ws.id, { name: "克隆带前情", includeSessionsAndState: true });
		assert.equal(existsSync(cloned.paths.recapJsonFile), true);
		assert.deepEqual(readWorkspaceRecap(cloned.dir)?.coveredFiles, { "001.md": "abc" });
	} finally {
		rmSync(cwdA, { recursive: true, force: true });
		rmSync(cwdB, { recursive: true, force: true });
	}
});
