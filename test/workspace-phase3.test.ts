import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { writeCardJsonToPng } from "../src/card.ts";
import { cardDirOfChatDir, chatDataPath, chatDirOfSessionDir, chatModeOfSessionDir } from "../src/cardspace.ts";
import { sandboxScope, sandboxVerdict } from "../src/sandbox.ts";
import { authoringTools } from "../src/stage/authoring.ts";
import { draftDirectory } from "../src/stage/draft-store.ts";
import { loadStageMaterials } from "../src/stage/materials.ts";
import { importCardArchive } from "../src/workspace.ts";
import { buildWorkspaceOverview, checkWorkspaceIntegrity } from "../src/workspace-check.ts";
import { readFsFile, scanFsScopeTree, writeFsFile } from "../src/workspace-fs.ts";

const BASE_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

function setupV3Env() {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-ws-p3-"));
	const png = writeCardJsonToPng(
		BASE_PNG,
		{
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "玄霄",
				description: "初代人设描述",
				personality: "冷静",
				scenario: "昆仑巅",
				first_mes: "「剑来。」\n<StatusPlaceHolderImpl/>",
				character_book: {
					name: "玄霄世界书",
					entries: [
						{ id: 1, keys: ["剑阵"], comment: "九霄剑阵", content: "九柄飞剑结阵。", constant: true, enabled: true },
					],
				},
				extensions: {
					regex_scripts: [
						{
							scriptName: "状态栏",
							findRegex: "/<StatusPlaceHolderImpl\\/>/g",
							replaceString: "<div class=\"bar\">OK</div><script>const x = 1;</script>",
							placement: [2],
							disabled: false,
							markdownOnly: true,
							promptOnly: false,
						},
					],
					TavernHelper: {
						scripts: [
							{ id: "s1", name: "初始化", content: "const a = 1 + 2;", enabled: true },
						],
					},
				},
			},
		},
		{ syncBothChunks: true },
	);
	const imp = importCardArchive(cwd, png, { fileName: "xuanxiao.png", mountEmbeddedLore: true });
	const ws = imp.workspace!;
	writeFileSync(
		join(cwd, "liyuan.config.json"),
		JSON.stringify({ card: `cards/${ws.id}`, workspace: ws.id, userName: "旅人" }),
		"utf8",
	);
	return { cwd, ws };
}

test("Phase 3：materials.ts 直读 V3 工作区且改完明文文件立即穿透指纹缓存生效", () => {
	const { cwd, ws } = setupV3Env();
	try {
		const m1 = loadStageMaterials(cwd);
		assert.equal(m1.card.name, "玄霄");
		assert.equal(m1.card.description, "初代人设描述");
		assert.equal(m1.entries.length, 1);
		assert.equal(m1.entries[0]!.comment, "九霄剑阵");
		assert.equal(m1.cardAuthorScripts.length, 1);

		// 直接用文件写改 profile/description.md（模拟 Agent 原生 edit）
		writeFileSync(join(ws.paths.profileDir, "description.md"), "第二代明文修改人设", "utf8");
		const m2 = loadStageMaterials(cwd);
		assert.equal(m2.card.description, "第二代明文修改人设", "修改工作区明文文件后应立即穿透指纹缓存");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("Phase 3：cardspace 路径路由 & draftDirectory 原生兼容 V3 两层 .liyuan/sessions", () => {
	const { cwd, ws } = setupV3Env();
	try {
		const sdir = ws.paths.sessionsDir;
		assert.equal(chatDirOfSessionDir(sdir), ws.dir);
		assert.equal(cardDirOfChatDir(ws.dir), ws.dir);
		assert.equal(chatModeOfSessionDir(sdir), undefined);
		assert.equal(chatDataPath(cwd, sdir, "sid1", "state"), ws.paths.stateFile);
		assert.equal(chatDataPath(cwd, sdir, "sid1", "panels"), ws.paths.panelsFile);
		assert.equal(chatDataPath(cwd, sdir, "sid1", "worldline"), ws.paths.worldlineFile);
		assert.equal(draftDirectory(cwd, sdir, "sid1"), join(ws.paths.draftsDir, "sid1"));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("Phase 3：V3 沙箱允许原生写全部可见源码（含 AGENTS.md/ui/lore），硬拦截 .liyuan/ 与共享库写", () => {
	const { cwd, ws } = setupV3Env();
	try {
		const scope = sandboxScope(cwd, { card: `cards/${ws.id}`, workspace: ws.id }, ws.dir);
		assert.equal(scope.isV3Workspace, true);
		const grants = { dirs: [], bashAllow: [] };

		// 可见源码（含 AGENTS.md / ui / lore / scripts）全部放行写
		assert.equal(sandboxVerdict("edit", { path: "profile/description.md" }, scope, grants).kind, "allow");
		assert.equal(sandboxVerdict("write", { path: "AGENTS.md" }, scope, grants).kind, "allow");
		assert.equal(sandboxVerdict("edit", { path: "ui/001-状态栏.html" }, scope, grants).kind, "allow");
		assert.equal(sandboxVerdict("edit", { path: "lore/card/001-九霄剑阵.md" }, scope, grants).kind, "allow");

		// .liyuan/ 内部托管目录硬拒绝写
		assert.equal(sandboxVerdict("write", { path: ".liyuan/workspace.json" }, scope, grants).kind, "deny");
		assert.equal(sandboxVerdict("write", { path: ".liyuan/state/state.json" }, scope, grants).kind, "deny");

		// 共享库只读放行、写入走 ask
		assert.equal(sandboxVerdict("read", { path: "assets/lorebooks" }, scope, grants).kind, "allow");
		assert.equal(sandboxVerdict("write", { path: "assets/lorebooks/evil.md" }, scope, grants).kind, "ask");

		// bash 在工作区内走前缀授权（未授权询问、已授权放行），硬拦截 .liyuan/（含大小写变体）、..、绝对路径与内联执行逃逸
		assert.equal(sandboxVerdict("bash", { command: "ls ui" }, scope, grants).kind, "ask-bash");
		assert.equal(sandboxVerdict("bash", { command: "ls ui" }, scope, { dirs: [], bashAllow: ["ls"] }).kind, "allow");
		assert.equal(sandboxVerdict("bash", { command: "cat .liyuan/workspace.json" }, scope, grants).kind, "deny");
		assert.equal(sandboxVerdict("bash", { command: "cat .LIYUAN/workspace.json" }, scope, grants).kind, "deny");
		assert.equal(sandboxVerdict("bash", { command: "cat ../../liyuan.config.json" }, scope, grants).kind, "deny");
		assert.equal(sandboxVerdict("bash", { command: "cat /etc/passwd" }, scope, { dirs: [], bashAllow: ["cat"] }).kind, "deny");
		assert.equal(sandboxVerdict("bash", { command: "node -e \"console.log(1)\"" }, scope, { dirs: [], bashAllow: ["node"] }).kind, "deny");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("Phase 3：workspace-fs、workspace-check 静态语法体检与 V3 精简工具集", () => {
	const { cwd, ws } = setupV3Env();
	try {
		// workspace-fs 树隐藏 .liyuan/，可见 profile/lore/ui/scripts，并可直接读写
		const tree = scanFsScopeTree(cwd, { kind: "workspace", workspace: ws.id });
		const topNames = tree.map((n) => n.name);
		assert.ok(topNames.includes("profile"));
		assert.ok(topNames.includes("lore"));
		assert.ok(topNames.includes("ui"));
		assert.ok(!topNames.includes(".liyuan"), "文件树必须隐藏 .liyuan/ 运行态目录");

		writeFsFile(cwd, { kind: "workspace", workspace: ws.id }, "profile/description.md", "通过文件浏览器修改");
		assert.equal(readFsFile(cwd, { kind: "workspace", workspace: ws.id }, "profile/description.md").content, "通过文件浏览器修改");

		// library 作用域可直接列出共享世界书库
		const libTree = scanFsScopeTree(cwd, { kind: "library", lib: "lorebooks" });
		assert.ok(libTree.length >= 1);

		// workspace-check：正常通过 + 写坏 JS / HTML 后精准报出语法错误
		const okReport = checkWorkspaceIntegrity(ws.dir);
		assert.equal(okReport.ok, true);
		assert.equal(okReport.checked.scriptFiles, 1);
		assert.equal(okReport.checked.htmlTemplates, 1);

		writeFileSync(join(ws.paths.scriptsDir, "001-初始化.js"), "const broken = {{{;", "utf8");
		const badReport = checkWorkspaceIntegrity(ws.dir);
		assert.equal(badReport.ok, false);
		assert.ok(badReport.errors.some((e) => e.file === "scripts/001-初始化.js"));

		// buildWorkspaceOverview 返回真实相对路径与 frontendGraph
		const overview = buildWorkspaceOverview(cwd, ws.dir);
		assert.equal(overview.mode, "v3-workspace");
		assert.equal((overview.frontendGraph as any).cardDisplayRulesCount, 1);

		// authoringTools 在 V3 模式下屏蔽旧影子工具，仅暴露精简工具集
		const v3Tools = authoringTools("中文", {
			isV3Workspace: true,
			readCard: () => null,
			project: async () => ({}),
			createCard: () => null,
			listCards: () => ({ cards: [], current: "" }),
		}).map((t) => t.name);
		assert.ok(v3Tools.includes("card_overview"));
		assert.ok(v3Tools.includes("card_check"));
		assert.ok(v3Tools.includes("card_preview"));
		assert.ok(!v3Tools.includes("card_edit"), "V3 工作区不应再暴露旧黑盒代理 card_edit");
		assert.ok(!v3Tools.includes("card_apply"), "V3 工作区不应再暴露旧黑盒代理 card_apply");
		assert.equal(existsSync(ws.paths.metaFile), true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
