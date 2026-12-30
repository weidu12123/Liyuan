import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";

import { writeCardJsonToPng } from "../src/card.ts";
import { migrateLegacyCardsToV3Workspaces } from "../src/migrate-v3.ts";
import { createBlankWorkspace, deleteWorkspace, listWorkspaces } from "../src/workspace.ts";
import { listCardArchives } from "../server/rest-workspace.ts";

// 合法 1x1 透明 PNG
const MINIMAL_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

function makeTempCwd(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("Phase E: large-scale listing cache (<20ms) & V3 migrator polish", () => {
	it("lists 100 workspaces and 30 PNG card archives in <20ms on cached calls and invalidates accurately on mutations", () => {
		const cwd = makeTempCwd("liyuan-phase-e-perf-");
		try {
			const cardsLib = join(cwd, "assets", "cards");
			mkdirSync(cardsLib, { recursive: true });
			for (let i = 0; i < 30; i += 1) {
				const rawCard = {
					spec: "chara_card_v2",
					spec_version: "2.0",
					data: {
						name: `原包角色_${i}`,
						description: "描述文本".repeat(50),
						first_mes: "你好。",
						tags: ["武侠", `batch-${i % 3}`],
					},
				};
				const png = writeCardJsonToPng(MINIMAL_PNG, rawCard);
				writeFileSync(join(cardsLib, `card_${i}.png`), png);
			}
			// 混入 5 张非角色卡裸图 PNG 测试负命中缓存
			for (let i = 0; i < 5; i += 1) {
				writeFileSync(join(cardsLib, `cover_only_${i}.png`), MINIMAL_PNG);
			}

			// 创建 100 个 V3 工作区
			let lastWsId = "";
			for (let i = 0; i < 100; i += 1) {
				const ws = createBlankWorkspace(cwd, { name: `角色工作区_${i}` });
				lastWsId = ws.id;
			}

			// 首次预热
			const wsWarm = listWorkspaces(cwd);
			assert.equal(wsWarm.length, 100);
			const archWarm = listCardArchives(cwd);
			assert.equal(archWarm.length, 30);

			// 二次调用基准测量
			const t0 = performance.now();
			const wsFast = listWorkspaces(cwd);
			const wsMs = performance.now() - t0;

			const t1 = performance.now();
			const archFast = listCardArchives(cwd);
			const archMs = performance.now() - t1;

			assert.equal(wsFast.length, 100);
			assert.equal(archFast.length, 30);
			assert.ok(wsMs < 20, `listWorkspaces cached took ${wsMs.toFixed(2)}ms (expected < 20ms)`);
			assert.ok(archMs < 20, `listCardArchives cached took ${archMs.toFixed(2)}ms (expected < 20ms)`);

			// 删除工作区应精准失效列表缓存
			deleteWorkspace(cwd, lastWsId);
			assert.equal(listWorkspaces(cwd).length, 99);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("migrateLegacyCardsToV3Workspaces streams onProgress, reports orphan dirs, and prunes empty 0-session duplicate subprojects while preserving real data", () => {
		const cwd = makeTempCwd("liyuan-phase-e-mig-");
		const agentHome = join(cwd, ".agent");
		mkdirSync(agentHome, { recursive: true });
		try {
			// 1. 孤立空壳目录（无 .png/.json 卡文件）
			mkdirSync(join(cwd, "cards", "孤立空壳"), { recursive: true });

			// 2. 老卡 A：3 个子项目（1 个有会话、1 个有正文、1 个彻底空的测试壳）
			const cardADir = join(cwd, "cards", "老卡甲");
			mkdirSync(cardADir, { recursive: true });
			writeFileSync(
				join(cardADir, "老卡甲.json"),
				JSON.stringify({ spec: "chara_card_v2", data: { name: "老卡甲", description: "测试", first_mes: "开场" } }),
				"utf8",
			);
			// 子项目 1：有真实会话
			const chat1 = join(cardADir, "扮演对话", "chat-with-session");
			mkdirSync(join(chat1, "会话"), { recursive: true });
			writeFileSync(join(chat1, "对话.json"), JSON.stringify({ name: "主线会话", mode: "roleplay", createdAt: "2026-01-01T00:00:00Z" }), "utf8");
			writeFileSync(join(chat1, "会话", "s1.jsonl"), '{"type":"session","id":"s1"}\n', "utf8");
			// 子项目 2：无会话但有写作正文（不能被剪掉！）
			const chat2 = join(cardADir, "写作对话", "chat-with-story");
			mkdirSync(join(chat2, "正文"), { recursive: true });
			writeFileSync(join(chat2, "对话.json"), JSON.stringify({ name: "有稿分支", mode: "agent", createdAt: "2026-01-02T00:00:00Z" }), "utf8");
			writeFileSync(join(chat2, "正文", "001-序章.md"), "正文第一段。", "utf8");
			// 子项目 3：彻底空的 0 会话测试壳（应被裁剪跳过）
			const chat3 = join(cardADir, "扮演对话", "chat-empty-shell");
			mkdirSync(join(chat3, "会话"), { recursive: true });
			writeFileSync(join(chat3, "对话.json"), JSON.stringify({ name: "空测试壳", mode: "roleplay", createdAt: "2026-01-03T00:00:00Z" }), "utf8");

			// 3. 老卡 B：2 个子项目但全为空（应保留 1 个主工作区，不膨胀成 2 个）
			const cardBDir = join(cwd, "cards", "全空老卡");
			mkdirSync(cardBDir, { recursive: true });
			writeFileSync(
				join(cardBDir, "全空老卡.json"),
				JSON.stringify({ spec: "chara_card_v2", data: { name: "全空老卡", description: "测试", first_mes: "开场" } }),
				"utf8",
			);
			for (const id of ["empty-1", "empty-2"]) {
				const cDir = join(cardBDir, "扮演对话", id);
				mkdirSync(join(cDir, "会话"), { recursive: true });
				writeFileSync(join(cDir, "对话.json"), JSON.stringify({ name: id, mode: "roleplay", createdAt: "2026-01-01T00:00:00Z" }), "utf8");
			}

			const progressLines: string[] = [];
			const res = migrateLegacyCardsToV3Workspaces(cwd, agentHome, {
				skipBackup: true,
				onProgress: (line) => progressLines.push(line),
			});

			assert.equal(res.migrated, true);
			assert.ok(progressLines.length >= 4);
			assert.ok(progressLines.some((l) => l.includes("孤立空壳")));
			assert.ok(progressLines.some((l) => l.includes("[1/2]")));
			assert.ok(progressLines.some((l) => l.includes("跳过 1 个 0 会话")));

			const recA = res.records.find((r) => r.legacyFolder === "老卡甲");
			assert.ok(recA);
			assert.equal(recA.workspaces.length, 2); // 保留有会话 + 有正文，裁掉空测试壳

			const recB = res.records.find((r) => r.legacyFolder === "全空老卡");
			assert.ok(recB);
			assert.equal(recB.workspaces.length, 1); // 全空时仅保留 1 个主工作区
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
