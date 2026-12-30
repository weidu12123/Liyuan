import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { setUiLocale } from "../src/i18n/index.ts";
import { buildNativeCodingKernelTools } from "../src/kernel/native-tools.ts";
import { sandboxScope, sandboxVerdict } from "../src/sandbox.ts";
import { buildWorkspaceGuide } from "../src/stage/assemble.ts";
import { createBlankWorkspace } from "../src/workspace.ts";
import { uploadFsBuffer } from "../src/workspace-fs.ts";
import { WorkspaceRepo } from "../src/workspace-store/repo.ts";
import { handleApiRequest, type RestHost } from "../server/rest.ts";

const sha256 = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

function makeSampleStJsonl(): Buffer {
	const lines = [
		JSON.stringify({
			user_name: "沈青",
			character_name: "林清霜",
			create_date: "2026-12-01@20h15m",
		}),
		JSON.stringify({
			name: "林清霜",
			is_user: false,
			is_system: false,
			mes: "「雪停了，剑冢石阶上还留着昨夜的霜。」\n\n<think>保持克制语气</think>",
			swipes: ["「雪停了，剑冢石阶上还留着昨夜的霜。」\n\n<think>保持克制语气</think>"],
			swipe_id: 0,
		}),
		JSON.stringify({
			name: "沈青",
			is_user: true,
			is_system: false,
			mes: "我把青铜令牌放在石案上，问她是否认得上面的徽记。",
		}),
		JSON.stringify({
			name: "林清霜",
			is_user: false,
			is_system: false,
			mes: "她指尖停在令牌边缘，目光微沉：「这是十年前玄冥阁失窃的旧印。」",
		}),
	];
	// 故意保留 CRLF 与末尾无换行，验证逐字节无损
	return Buffer.from(lines.join("\r\n"), "utf8");
}

function makeMinimalRestHost(cwd: string): RestHost {
	const stub = async () => {};
	return {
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
		softRefreshConfig: stub,
		settleCardPreview: () => true,
		settleScreenshot: () => true,
		runCardPreview: async () => ({ ok: true, id: "mock" }),
		switchToCard: async () => "switched" as const,
		switchWorkspace: async () => "switched" as const,
		promptCommand: stub,
		queueCommand: () => false,
		importPanels: async () => ({ imported: 0, names: [], errors: [] }),
		closePanel: stub,
		deleteSession: stub,
		deleteChat: stub,
		deleteWorkspace: stub,
		refreshSessionsBroadcast: stub,
		sessions: async () => [],
		listWorldlines: () => ({ currentLineId: "main", lines: [], saves: [] }),
		jumpWorldline: async () => {},
		renameWorldline: () => {},
		deleteWorldlineSave: () => {},
		currentSessionFile: () => undefined,
		currentChatId: () => undefined,
		currentChatDir: () => undefined,
		currentWorkspaceId: () => undefined,
		currentMode: () => "roleplay" as const,
		switchMode: async () => {},
		currentCardRef: () => undefined,
		stateSnapshot: () => ({}),
		panelsSnapshot: () => ({}),
		storyOutline: () => null,
		storyDiff: () => [],
		restoreStory: stub,
		deleteStoryChapter: stub,
		notify: () => {},
		updateRestart: () => {},
	} as unknown as RestHost;
}

test("uploadFsBuffer(createOnly=true)：原字节保存 ST.jsonl，目标已存在时拒绝覆盖且不动既有正文", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-st-import-fs-"));
	try {
		const ws = createBlankWorkspace(cwd, { name: "剑冢旧录", firstMes: "初始开场白。" });
		const storyDir = join(ws.dir, "story");
		mkdirSync(storyDir, { recursive: true });
		const existingGreeting = "初始开场白。";
		const existingBeat = "> **沈青**：今日上山。\n\n山风猎猎。";
		writeFileSync(join(storyDir, "000-开场.md"), existingGreeting, "utf8");
		writeFileSync(join(storyDir, "001-第1拍.md"), existingBeat, "utf8");

		const raw = makeSampleStJsonl();
		const scope = { kind: "workspace" as const, workspace: ws.id };
		const saved = uploadFsBuffer(cwd, scope, "memory", "ST.jsonl", raw, { createOnly: true });
		assert.equal(saved.relPath, "memory/ST.jsonl");
		assert.equal(saved.sizeBytes, raw.byteLength);

		const onDisk = readFileSync(join(ws.dir, "memory", "ST.jsonl"));
		assert.equal(sha256(onDisk), sha256(raw), "写入字节必须与原档逐字节一致");

		// 同名冲突不得静默覆盖
		assert.throws(
			() => uploadFsBuffer(cwd, scope, "memory", "ST.jsonl", Buffer.from("overwrite", "utf8"), { createOnly: true }),
			/文件已存在，未覆盖/,
		);
		assert.equal(sha256(readFileSync(join(ws.dir, "memory", "ST.jsonl"))), sha256(raw));

		// 既有正文与开场白原封不动
		assert.equal(readFileSync(join(storyDir, "000-开场.md"), "utf8"), existingGreeting);
		assert.equal(readFileSync(join(storyDir, "001-第1拍.md"), "utf8"), existingBeat);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("buildWorkspaceGuide：按文件存在与否动态标注酒馆聊天记录（中英文、多份、删除还原、不含正文且字节稳定）", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-st-import-guide-"));
	try {
		const ws = createBlankWorkspace(cwd, { name: "导览测试" });
		const raw = makeSampleStJsonl();

		// 1. 未导入：保持原样
		setUiLocale("zh");
		const zhBefore = buildWorkspaceGuide(ws.dir);
		assert.match(zhBefore, /- `memory\/` — 工作区文档与产物/);
		assert.match(zhBefore, /`MEMORY\.md`/);
		assert.doesNotMatch(zhBefore, /ST\.jsonl/);

		setUiLocale("en");
		const enBefore = buildWorkspaceGuide(ws.dir);
		assert.match(enBefore, /- `memory\/` — Workspace docs & artifacts/);
		assert.match(enBefore, /`MEMORY\.md`/);
		assert.doesNotMatch(enBefore, /[\u4e00-\u9fff]/);

		// 2. 导入单份 ST.jsonl：同一行目录数据，不增行、不含聊天正文、字节稳定
		uploadFsBuffer(cwd, { kind: "workspace", workspace: ws.id }, "memory", "ST.jsonl", raw, { createOnly: true });
		setUiLocale("zh");
		const zhAfter1 = buildWorkspaceGuide(ws.dir);
		const zhAfter2 = buildWorkspaceGuide(ws.dir);
		assert.equal(zhAfter1, zhAfter2, "重复装配必须字节稳定");
		assert.equal(zhAfter1.split("\n").length, zhBefore.split("\n").length, "不增加额外行数或注入槽");
		assert.match(zhAfter1, /- `memory\/` — 工作区文档与产物（`MEMORY\.md` 索引、`ST\.jsonl`酒馆聊天记录）/);
		assert.doesNotMatch(zhAfter1, /玄冥阁失窃的旧印/, "目录导览不得包含聊天正文");

		setUiLocale("en");
		const enAfter = buildWorkspaceGuide(ws.dir);
		assert.match(enAfter, /- `memory\/` — Workspace docs & artifacts \(`MEMORY\.md` index, `ST\.jsonl` SillyTavern chat log\)/);
		assert.doesNotMatch(enAfter, /[\u4e00-\u9fff]/, "英文导览不得残留汉字");

		// 3. 放入第二份 .jsonl：同行列出且按字典序稳定
		uploadFsBuffer(cwd, { kind: "workspace", workspace: ws.id }, "memory", "part2.jsonl", raw, { createOnly: true });
		setUiLocale("zh");
		const zhMulti = buildWorkspaceGuide(ws.dir);
		assert.match(zhMulti, /`MEMORY\.md` 索引、`part2\.jsonl`、`ST\.jsonl`酒馆聊天记录/);

		setUiLocale("en");
		const enMulti = buildWorkspaceGuide(ws.dir);
		assert.match(enMulti, /`MEMORY\.md` index, `part2\.jsonl`, `ST\.jsonl` SillyTavern chat logs/);

		// 4. 删除全部 .jsonl 后自动恢复原样
		rmSync(join(ws.dir, "memory", "ST.jsonl"), { force: true });
		rmSync(join(ws.dir, "memory", "part2.jsonl"), { force: true });
		setUiLocale("zh");
		assert.equal(buildWorkspaceGuide(ws.dir), zhBefore);
	} finally {
		setUiLocale("zh");
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("统一工作区沙箱与原生工具：双模式可直接 read/grep 查出 memory/ST.jsonl 指定内容，同时硬拒 .liyuan/", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-st-import-sb-"));
	try {
		const ws = createBlankWorkspace(cwd, { name: "沙箱测试" });
		uploadFsBuffer(cwd, { kind: "workspace", workspace: ws.id }, "memory", "ST.jsonl", makeSampleStJsonl(), {
			createOnly: true,
		});
		const scope = sandboxScope(cwd, { card: `cards/${ws.id}`, workspace: ws.id }, ws.dir);
		const target = join(ws.dir, "memory", "ST.jsonl");
		assert.equal(sandboxVerdict("read", { path: target }, scope, { dirs: [], bashAllow: [] }).kind, "allow");
		assert.equal(sandboxVerdict("grep", { path: target, pattern: "玄冥阁" }, scope, { dirs: [], bashAllow: [] }).kind, "allow");
		assert.equal(sandboxVerdict("write", { path: target, content: "x" }, scope, { dirs: [], bashAllow: [] }).kind, "allow");
		assert.equal(sandboxVerdict("write", { path: join(ws.dir, ".liyuan", "workspace.json"), content: "x" }, scope, { dirs: [], bashAllow: [] }).kind, "deny");

		// 实际使用原生只读工具 read 读取 memory/ST.jsonl 指定楼层内容
		const tools = buildNativeCodingKernelTools({ cwd: ws.dir, allowedNames: ["read"] });
		const readTool = tools.find((t) => t.name === "read");
		assert.ok(readTool);
		const res = await readTool.execute("tc-read-st", { path: "memory/ST.jsonl", offset: 1, limit: 10 });
		const joined = res.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
		assert.match(joined, /玄冥阁失窃的旧印/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("WorkspaceRepo.diff：导入超大 .jsonl 时自动按大文件安全降级，不爆内存", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-st-import-diff-"));
	try {
		const ws = createBlankWorkspace(cwd, { name: "大档测试" });
		const repo = new WorkspaceRepo(ws.dir);
		repo.ensureBaseline();
		// 构造 > 512KB 的单文件 .jsonl
		const bigLine = JSON.stringify({ name: "林清霜", is_user: false, mes: "剑气纵横。".repeat(3000) });
		const bigBuf = Buffer.from(Array.from({ length: 40 }, () => bigLine).join("\n"), "utf8");
		assert.ok(bigBuf.byteLength > 512 * 1024);
		uploadFsBuffer(cwd, { kind: "workspace", workspace: ws.id }, "memory", "ST.jsonl", bigBuf, { createOnly: true });
		const commit = repo.commit({ actor: "user", message: "导入大酒馆记录", coalesceWindowMs: 0 });
		assert.ok(commit);
		const diffs = repo.diff(commit.id, "all");
		const stDiff = diffs.find((d) => d.name === "memory/ST.jsonl");
		assert.ok(stDiff);
		assert.equal(stDiff.kind, "added");
		assert.equal(stDiff.binary, true);
		assert.equal(stDiff.hunks.length, 0);
		assert.equal(stDiff.sizeAfter, bigBuf.byteLength);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("HTTP 复用通道：POST /api/fs/upload?createOnly=1 原字节落盘并落快照；旧 POST /api/import 返回 404", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-st-import-http-"));
	const ws = createBlankWorkspace(cwd, { name: "接口测试" });
	const host = makeMinimalRestHost(cwd);
	const server = createServer((req, res) => {
		void handleApiRequest(req, res, host);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as { port: number };
	const base = `http://127.0.0.1:${port}`;
	try {
		const raw = makeSampleStJsonl();
		const uploadUrl = `${base}/api/fs/upload?scope=workspace&workspace=${encodeURIComponent(ws.id)}&dir=memory&name=ST.jsonl&createOnly=1`;

		// 1. 首次二进制流上传成功，逐字节一致并生成版本快照
		const res1 = await fetch(uploadUrl, {
			method: "POST",
			headers: { "content-type": "application/octet-stream" },
			body: new Uint8Array(raw),
		});
		assert.equal(res1.status, 200);
		const json1 = (await res1.json()) as { ok: boolean; relPath: string; sizeBytes: number };
		assert.equal(json1.ok, true);
		assert.equal(json1.relPath, "memory/ST.jsonl");
		assert.equal(json1.sizeBytes, raw.byteLength);
		assert.equal(sha256(readFileSync(join(ws.dir, "memory", "ST.jsonl"))), sha256(raw));
		const commits = new WorkspaceRepo(ws.dir).list();
		assert.ok(commits.some((c) => c.changed.added.includes("memory/ST.jsonl")));

		// 2. 再次同名上传（createOnly=1）返回 400 且原档未被覆盖
		const res2 = await fetch(uploadUrl, {
			method: "POST",
			headers: { "content-type": "application/octet-stream" },
			body: Buffer.from("should-not-overwrite", "utf8"),
		});
		assert.equal(res2.status, 400);
		assert.equal(sha256(readFileSync(join(ws.dir, "memory", "ST.jsonl"))), sha256(raw));

		// 3. 旧 POST /api/import 已彻底退役返回 404
		const resLegacy = await fetch(`${base}/api/import`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: "{}" }),
		});
		assert.equal(resLegacy.status, 404);
		assert.equal(existsSync(join(cwd, ".liyuan", "cache", "imports")), false);
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
		rmSync(cwd, { recursive: true, force: true });
	}
});
