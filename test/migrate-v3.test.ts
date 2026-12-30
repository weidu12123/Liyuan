import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { writeCardJsonToPng } from "../src/card.ts";
import { createChat, saveCardConfig } from "../src/cardspace.ts";
import { loreFingerprint } from "../src/lorebook.ts";
import { migrateLegacyCardsToV3Workspaces } from "../src/migrate-v3.ts";
import { isV3WorkspaceDir, listLibraryLoreBooks, listWorkspaces, resolveWorkspace } from "../src/workspace.ts";
import { readWorkspaceCardData } from "../src/workspace-codec.ts";
import { listWorkspaceLoreBooks } from "../src/workspace-lore.ts";

const BASE_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

function makePngCard(name: string, desc: string, loreText: string): Buffer {
	return writeCardJsonToPng(
		BASE_PNG,
		{
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name,
				description: desc,
				personality: "冷静",
				scenario: "古宗门",
				first_mes: "欢迎。",
				character_book: {
					name: `${name}世界书`,
					entries: [
						{ id: 1, keys: ["宗门"], comment: "宗门规矩", content: loreText, enabled: true, insertion_order: 10 },
					],
				},
			},
		},
		{ syncBothChunks: true },
	);
}

test("migrate-v3：一卡多子项目（扮演+写作）无损拆成独立工作区、前置备份含 cards/、全局索引改写且重跑幂等", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-mig-v3-multi-"));
	const agentHome = mkdtempSync(join(tmpdir(), "liyuan-mig-agent-"));
	try {
		// 1. 准备共享外部世界书（用来测试卡级挂载复制 + disabledLore 同步 + 卡级空数组 [] 语义）
		mkdirSync(join(cwd, "assets", "lorebooks"), { recursive: true });
		const extLoreContent = "这是一条将被停用的外部设定。";
		writeFileSync(
			join(cwd, "assets", "lorebooks", "通用修仙.json"),
			JSON.stringify({
				entries: {
					"0": { uid: 0, key: ["飞升"], comment: "飞升法则", content: extLoreContent, disable: false, order: 100 },
				},
			}),
			"utf8",
		);

		// 2. 卡一：苍岚（含 2 个子项目：1 个扮演线 + 1 个写作线 + 角色脚本变量 + 停用指纹）
		const card1Dir = join(cwd, "cards", "苍岚");
		mkdirSync(card1Dir, { recursive: true });
		writeFileSync(join(card1Dir, "canglan.png"), makePngCard("苍岚", "原版描述", "宗门严禁私斗。"));
		saveCardConfig(card1Dir, {
			lorebooks: ["assets/lorebooks/通用修仙.json"],
			disabledLore: [loreFingerprint(extLoreContent)],
			displayName: "苍岚·主线",
			greetingIndex: 0,
		});
		const rpChat = createChat(card1Dir, { id: "20261101-100000-aaaa", name: "正道线" });
		writeFileSync(join(rpChat.sessionsDir, "s1.jsonl"), '{"type":"session","id":"s1"}\n', "utf8");
		writeFileSync(join(rpChat.dir, "世界状态.json"), JSON.stringify({ location: "青云峰" }), "utf8");

		const agentChat = createChat(card1Dir, { id: "20261102-100000-bbbb", name: "同人小说", mode: "agent" });
		writeFileSync(join(agentChat.sessionsDir, "s2.jsonl"), '{"type":"session","id":"s2"}\n', "utf8");
		writeFileSync(join(agentChat.dir, "正文", "001-第一章.md"), "# 第一章\n剑气纵横。", "utf8");

		// 3. 卡二：JSON 卡 + 侧挂裸封面 .png + 无子项目 + 补充设定集.json + 显式 lorebooks: []（绝不继承全局书）
		const card2Dir = join(cwd, "cards", "青梧");
		mkdirSync(card2Dir, { recursive: true });
		writeFileSync(
			join(card2Dir, "青梧.json"),
			JSON.stringify({ spec: "chara_card_v2", spec_version: "2.0", data: { name: "青梧", description: "茶馆掌柜", first_mes: "请用茶。" } }),
			"utf8",
		);
		writeFileSync(join(card2Dir, "青梧.png"), BASE_PNG); // 裸图侧挂封面（无 chara chunk）
		saveCardConfig(card2Dir, { lorebooks: [] }); // 显式不挂外部书！
		writeFileSync(
			join(card2Dir, "补充设定集.json"),
			JSON.stringify({ entries: [{ uid: 5, keys: ["茶经"], comment: "茶经", content: "碧螺春为上品。", enabled: true }] }),
			"utf8",
		);

		// 4. 全局配置与按旧路径键控的索引
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ card: "cards/苍岚/canglan.png", lorebooks: ["assets/lorebooks/通用修仙.json"] }),
			"utf8",
		);
		writeFileSync(
			join(cwd, ".liyuan-personas.json"),
			JSON.stringify({ version: 1, byCard: { "cards/苍岚/canglan.png": "p-hero" } }),
			"utf8",
		);
		mkdirSync(join(cwd, ".liyuan-cache"), { recursive: true });
		writeFileSync(join(cwd, ".liyuan-cache", "card-favs.json"), JSON.stringify(["cards/苍岚/canglan.png"]), "utf8");

		// 执行迁移
		const res = migrateLegacyCardsToV3Workspaces(cwd, agentHome);
		assert.equal(res.migrated, true);
		assert.ok(res.backupZip && existsSync(join(cwd, res.backupZip)), "迁移前必须生成完整备份 zip");
		assert.equal(res.records.length, 2);

		// 验证：苍岚 2 个子项目被拆为 2 个独立 V3 工作区 + 青梧 1 个工作区 = 共 3 个工作区
		const allWs = listWorkspaces(cwd);
		assert.equal(allWs.length, 3);
		assert.equal(isV3WorkspaceDir(join(cwd, "cards", "苍岚")), true);
		assert.equal(isV3WorkspaceDir(join(cwd, "cards", "青梧")), true);

		// 验证：扮演线与写作线彻底隔离，各自会话/世界状态/正文 0 丢失
		const wsAgent = allWs.find((w) => w.meta.mode === "agent")!;
		assert.ok(wsAgent, "写作子项目应迁移为独立的 agent 模式工作区");
		assert.equal(readFileSync(join(wsAgent.paths.storyDir, "001-第一章.md"), "utf8"), "# 第一章\n剑气纵横。");
		assert.equal(existsSync(join(wsAgent.paths.agentSessionsDir, "s2.jsonl")), true);

		const wsRp = allWs.find((w) => w.meta.mode === "roleplay" && w.id !== "青梧")!;
		assert.ok(wsRp, "扮演子项目应迁移为独立的 roleplay 模式工作区");
		const rpState = JSON.parse(readFileSync(wsRp.paths.stateFile, "utf8")) as { location: string };
		assert.equal(rpState.location, "青云峰");

		// 验证：disabledLore 已准确写进苍岚副本对应 .md 的 enabled: false
		const canglanData = readWorkspaceCardData(wsRp.dir);
		const extEntry = canglanData.loreEntries.find((e) => e.comment === "飞升法则")!;
		assert.ok(extEntry, "挂载的外部书应按值复制进苍岚工作区 lore/");
		assert.equal(extEntry.enabled, false, "老 disabledLore 应精确同步到副本 Frontmatter enabled=false");

		// 验证：卡自带世界书已自动复制入共享库
		assert.ok(listLibraryLoreBooks(cwd).some((b) => b.name.includes("苍岚")), "卡内嵌世界书应自动收录到共享世界书库");

		// 验证：青梧（JSON + 侧挂封面 + 补充设定 + 显式 lorebooks:[]）
		const wsQingwu = resolveWorkspace(cwd, "青梧")!;
		assert.equal(wsQingwu.hasCover, true, "JSON 侧挂裸图封面应迁移为 cover.png");
		const qingwuBooks = listWorkspaceLoreBooks(wsQingwu.dir).map((b) => b.folder);
		assert.ok(qingwuBooks.includes("补充设定"), "无子项目的补充设定集必须保全迁入 lore/补充设定/");
		assert.ok(!qingwuBooks.some((f) => f.includes("通用修仙")), "卡级显式 lorebooks: [] 不得被全局挂载覆盖");

		// 验证：全局索引改写（含清理旧 V2 全局 lorebooks 残留）
		const nextCfg = JSON.parse(readFileSync(join(cwd, "liyuan.config.json"), "utf8")) as Record<string, unknown>;
		assert.equal(nextCfg.workspace, "苍岚");
		assert.equal("lorebooks" in nextCfg, false, "V3 迁移后应清除旧全局 lorebooks 残留字段");
		assert.equal("lorebook" in nextCfg, false, "V3 迁移后应清除旧全局 lorebook 残留字段");
		const nextPersonas = JSON.parse(readFileSync(join(cwd, ".liyuan-personas.json"), "utf8")) as {
			byWorkspace?: Record<string, string>;
		};
		assert.equal(nextPersonas.byWorkspace?.["苍岚"], "p-hero");
		const nextFavs = JSON.parse(readFileSync(join(cwd, ".liyuan-cache", "card-favs.json"), "utf8")) as string[];
		assert.ok(nextFavs.includes("苍岚"));

		// 验证幂等性：再跑一次零改动
		const res2 = migrateLegacyCardsToV3Workspaces(cwd, agentHome);
		assert.equal(res2.migrated, false);
		assert.equal(res2.records.length, 0);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
		rmSync(agentHome, { recursive: true, force: true });
	}
});

test("migrate-v3：同卡内嵌世界书与外部同名书自动去重，且全局 lorebooks 不串味污染无关卡", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-mig-v3-dedup-"));
	const agentHome = mkdtempSync(join(tmpdir(), "liyuan-mig-agent3-"));
	try {
		mkdirSync(join(cwd, "assets", "lorebooks"), { recursive: true });
		// 模拟 V2 时卡自带世界书被导出为独立 ST json 并挂在配置里的常见场景（含 CRLF 差异）
		writeFileSync(
			join(cwd, "assets", "lorebooks", "星洲皇朝.json"),
			JSON.stringify({
				entries: {
					"0": { uid: 0, key: ["宗门"], comment: "宗门规矩", content: "皇朝律法第一条。\r\n严禁僭越。", disable: false, order: 10 },
				},
			}),
			"utf8",
		);

		// 卡一（当前活跃卡）：自带书与 assets/lorebooks/星洲皇朝.json 内容一致，且卡配置也挂了它
		const card1Dir = join(cwd, "cards", "星洲皇朝");
		mkdirSync(card1Dir, { recursive: true });
		writeFileSync(join(card1Dir, "xingzhou.png"), makePngCard("星洲皇朝", "皇朝设定", "皇朝律法第一条。\n严禁僭越。"));
		saveCardConfig(card1Dir, { lorebooks: ["assets/lorebooks/星洲皇朝.json"] });

		// 卡二（未单独配置 cardCfg.lorebooks 的其他卡）：绝对不得被全局配置里的 星洲皇朝.json 串味塞入
		const card2Dir = join(cwd, "cards", "无关角色卡");
		mkdirSync(card2Dir, { recursive: true });
		writeFileSync(join(card2Dir, "other.png"), makePngCard("无关角色卡", "校园设定", "校园社团规章。"));

		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ card: "cards/星洲皇朝/xingzhou.png", lorebooks: ["assets/lorebooks/星洲皇朝.json"] }),
			"utf8",
		);

		const res = migrateLegacyCardsToV3Workspaces(cwd, agentHome, { skipBackup: true });
		assert.equal(res.migrated, true);

		const ws1 = resolveWorkspace(cwd, "星洲皇朝")!;
		const books1 = listWorkspaceLoreBooks(ws1.dir);
		assert.equal(books1.length, 1, "卡自带世界书与外部同名重复书应去重，只保留 lore/card/");
		assert.equal(books1[0]!.folder, "card");

		const ws2 = resolveWorkspace(cwd, "无关角色卡")!;
		const books2 = listWorkspaceLoreBooks(ws2.dir);
		assert.equal(books2.length, 1, "无关角色卡不得继承全局活跃卡的世界书");
		assert.equal(books2[0]!.folder, "card");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
		rmSync(agentHome, { recursive: true, force: true });
	}
});

test("migrate-v3：检测到旧版 创作/ 影子草稿目录时按原包拆解并完整保留至 .liyuan/legacy-authoring/", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-mig-v3-dirty-"));
	const agentHome = mkdtempSync(join(tmpdir(), "liyuan-mig-agent2-"));
	try {
		const cardDir = join(cwd, "cards", "未应用草稿卡");
		mkdirSync(cardDir, { recursive: true });
		const cardAbs = join(cardDir, "draft.png");
		writeFileSync(cardAbs, makePngCard("未应用草稿卡", "原版人设", "旧设定"));

		// 模拟旧版 创作/ 目录中的未应用草稿
		const legacyAuthoringDir = join(cardDir, "创作");
		mkdirSync(legacyAuthoringDir, { recursive: true });
		writeFileSync(join(legacyAuthoringDir, "描述.md"), "用户在旧工坊里改了一半的新人设！", "utf8");

		const res = migrateLegacyCardsToV3Workspaces(cwd, agentHome, { skipBackup: true });
		assert.equal(res.migrated, true);

		const ws = resolveWorkspace(cwd, "未应用草稿卡")!;
		assert.equal(readWorkspaceCardData(ws.dir).card.description, "原版人设", "按原包拆解人设字段");
		const preservedDraft = join(ws.dir, ".liyuan", "legacy-authoring", "描述.md");
		assert.equal(existsSync(preservedDraft), true, "旧版 创作/ 目录必须完整保全至 .liyuan/legacy-authoring/");
		assert.equal(readFileSync(preservedDraft, "utf8"), "用户在旧工坊里改了一半的新人设！");
		// 原包归档仍保留原样
		assert.ok(existsSync(join(cwd, res.records[0]!.archiveRel)));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
		rmSync(agentHome, { recursive: true, force: true });
	}
});
