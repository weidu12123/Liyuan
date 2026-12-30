import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	activePanels,
	closeWorkspacePanel,
	formatPanelSnapshot,
	loadWorkspacePanels,
	savePanels,
	writeWorkspacePanel,
} from "../src/panels.ts";
import { createBlankWorkspace, workspaceContentStamp } from "../src/workspace.ts";
import { WorkspaceWatcher } from "../server/workspace-watcher.ts";

function makeTempCwd(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("Phase C: V3 custom panels in <ws>/panels/ & branch data separation", () => {
	it("supports create, update, kind switch without duplicate tabs, archive/reopen, Windows-safe filenames, and manually added files", () => {
		const cwd = makeTempCwd("liyuan-phase-c-panels-");
		try {
			const ws = createBlankWorkspace(cwd, { name: "叶孤城" });
			const stampBefore = workspaceContentStamp(ws.dir);

			// 1. 含 Windows 非法字符与保留名的面板
			const r1 = writeWorkspacePanel(ws.dir, {
				name: "地图: 北境/雪原?",
				kind: "html",
				content: "<div>{{location}}</div>",
			});
			assert.equal(r1.ok, true);
			if (!r1.ok) return;
			assert.equal(r1.created, true);
			assert.equal(r1.reopened, false);
			const p1 = r1.panels["地图: 北境/雪原?"];
			assert.ok(p1?.file?.startsWith("panels/"));
			assert.ok(p1?.file?.endsWith(".html"));

			const rCon = writeWorkspacePanel(ws.dir, {
				name: "CON",
				kind: "markdown",
				content: "# 备忘\n测试保留名",
			});
			assert.equal(rCon.ok, true);
			if (!rCon.ok) return;
			assert.notEqual(rCon.panels["CON"]?.file, "panels/CON.md");

			// 2. 切换 kind (html -> svg) 应删除旧 .html 防止双页签
			const rSwitch = writeWorkspacePanel(ws.dir, {
				name: "地图: 北境/雪原?",
				kind: "svg",
				content: "<svg><circle r='10'/></svg>",
			});
			assert.equal(rSwitch.ok, true);
			if (!rSwitch.ok) return;
			assert.equal(rSwitch.created, false);
			assert.ok(rSwitch.panels["地图: 北境/雪原?"]?.file?.endsWith(".svg"));
			const panelFilesAfterSwitch = readdirSync(join(ws.dir, "panels"));
			assert.equal(panelFilesAfterSwitch.filter((f) => f.endsWith(".html")).length, 0);
			assert.equal(panelFilesAfterSwitch.filter((f) => f.endsWith(".svg")).length, 1);

			// 3. 归档面板移入 .liyuan/state/panels-archived/，保持 panels/ 清爽
			const rClose = closeWorkspacePanel(ws.dir, "地图: 北境/雪原?");
			assert.equal(rClose.ok, true);
			assert.equal(readdirSync(join(ws.dir, "panels")).filter((f) => f.endsWith(".svg")).length, 0);
			assert.equal(activePanels(loadWorkspacePanels(ws.dir)).length, 1);

			// 4. 同名重写应恢复并报告 reopened: true
			const rReopen = writeWorkspacePanel(ws.dir, {
				name: "地图: 北境/雪原?",
				kind: "svg",
				content: "<svg><rect width='20' height='20'/></svg>",
			});
			assert.equal(rReopen.ok, true);
			if (!rReopen.ok) return;
			assert.equal(rReopen.reopened, true);
			assert.equal(activePanels(rReopen.panels).length, 2);

			// 5. 用户或 Agent 直接在 panels/ 手动新建的文件也会被自动收编
			writeFileSync(join(ws.dir, "panels", "手写线索板.md"), "- 线索 A", "utf8");
			const loaded = loadWorkspacePanels(ws.dir);
			assert.equal(loaded["手写线索板"]?.kind, "markdown");
			assert.equal(loaded["手写线索板"]?.file, "panels/手写线索板.md");

			// 6. 编辑 panels/ 绝不破坏 workspaceContentStamp（防误冲 materialsCache）
			const stampAfter = workspaceContentStamp(ws.dir);
			assert.equal(stampAfter, stampBefore);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("lazily migrates legacy panels.json without deleting the legacy file and formats v3Compact snapshot without HTML bloat", () => {
		const cwd = makeTempCwd("liyuan-phase-c-migrate-");
		try {
			const ws = createBlankWorkspace(cwd, { name: "花满楼" });
			const legacyFile = join(ws.dir, ".liyuan", "state", "panels.json");
			const hugeHtml = `<div>${"<span class='x'>markup</span>".repeat(200)}</div>`;
			savePanels(legacyFile, {
				状态HUD: { name: "状态HUD", kind: "html", content: hugeHtml, updatedAt: 1000 },
				纯外观装饰: { name: "纯外观装饰", kind: "html", content: hugeHtml, updatedAt: 1001 },
				旧归档: { name: "旧归档", kind: "markdown", content: "old", updatedAt: 1002, archived: true },
			});

			const panels = loadWorkspacePanels(ws.dir, { legacyPanelsFile: legacyFile });
			assert.equal(existsSync(legacyFile), true); // 不删旧文件
			assert.equal(activePanels(panels).length, 2);
			assert.equal(panels["旧归档"]?.archived, true);
			assert.ok(existsSync(join(ws.dir, panels["状态HUD"]!.file!)));

			// v3Compact：有数据面板喂数值，无数据 HTML/SVG 面板绝不灌大段标签源码
			const snap = formatPanelSnapshot(panels, {
				v3Compact: true,
				data: { 状态HUD: { 体力: 85, 状态: "清醒" } },
			});
			assert.ok(snap);
			assert.match(snap, /体力.*85/);
			assert.match(snap, /纯外观装饰.*html 模板位于/);
			assert.doesNotMatch(snap, /<span class='x'>/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("WorkspaceWatcher fires onPanelsChanged when files under <ws>/panels/ change", async () => {
		const cwd = makeTempCwd("liyuan-phase-c-watch-");
		let watcher: WorkspaceWatcher | null = null;
		try {
			const ws = createBlankWorkspace(cwd, { name: "陆小凤" });
			mkdirSync(join(ws.dir, "panels"), { recursive: true });
			let panelsTriggered = 0;
			watcher = new WorkspaceWatcher({
				onCardFrontChanged: () => {},
				onWorkspaceMetaChanged: () => {},
				onStoryChanged: () => {},
				onPanelsChanged: () => {
					panelsTriggered += 1;
				},
				onFsChanged: () => {},
			});
			watcher.watch(ws.dir);
			await new Promise((r) => setTimeout(r, 80));
			writeFileSync(join(ws.dir, "panels", "map.svg"), "<svg></svg>", "utf8");
			await new Promise((r) => setTimeout(r, 420));
			assert.ok(panelsTriggered >= 1, "expected WorkspaceWatcher onPanelsChanged to trigger");
		} finally {
			watcher?.dispose();
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
