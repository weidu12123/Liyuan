import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { clearPassword, loadAccess, setPassword, verifyPassword } from "../src/access.ts";
import { ensureV3AgentsSanitized } from "../src/card-agents.ts";
import { createChat, saveCardConfig } from "../src/cardspace.ts";
import { embedTextsCloud } from "../src/memory/embed.ts";
import { saveMemoryConfig } from "../src/memory/config.ts";
import { loadChunks, saveChunks } from "../src/memory/store.ts";
import { migrateLegacyCardsToV3Workspaces } from "../src/migrate-v3.ts";
import {
	ensureShippedAssetsSkills,
	seedBuiltinSkills,
	seedStageSystemPrompt,
} from "../src/paths.ts";
import { personaForCard } from "../src/personas.ts";
import {
	backfillRoleplayBranchToStory,
	extractRoleplayBranchBeats,
	STORY_BACKFILL_TYPE,
	syncStoryFromRoleplayBranch,
} from "../src/stage/story-beat.ts";
import type { BranchEntryLike } from "../src/stage/assemble.ts";
import { extractCustomGlobalSlotEntries, isShippedSlotDefault } from "../src/user-rules.ts";
import { listWorkspaces, resolveWorkspace } from "../src/workspace.ts";
import { resolveEffectiveWorkspaceRecap } from "../src/workspace-store/recap.ts";
import { syncWorkspaceVectorMemory, workspaceVectorScope } from "../src/workspace-store/memory-sync.ts";
import { splitRoleplayTimeline } from "../web/src/timeline.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function gitShowOrNull(spec: string): string | null {
	try {
		return execSync(`git show ${spec}`, { cwd: REPO_ROOT, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
	} catch {
		return null;
	}
}

test("v1.7.2→v1.8.0：未手改旧默认 APPEND_SYSTEM / AGENT_APPEND_SYSTEM（中英文）自动平滑升级且零漏灌执笔层，手改版绝不覆盖", (t) => {
	const v172AppendZh = gitShowOrNull("v1.7.2:assets/APPEND_SYSTEM.md");
	const v172AppendEn = gitShowOrNull("v1.7.2:assets/APPEND_SYSTEM.en.md");
	const v172AgentZh = gitShowOrNull("v1.7.2:assets/AGENT_APPEND_SYSTEM.md");
	const v172AgentEn = gitShowOrNull("v1.7.2:assets/AGENT_APPEND_SYSTEM.en.md");
	if (!v172AppendZh || !v172AppendEn || !v172AgentZh || !v172AgentEn) {
		t.skip("shallow clone without v1.7.2 tag");
		return;
	}

	// 验证 isShippedSlotDefault 与防执笔层漏灌
	assert.equal(isShippedSlotDefault("APPEND_SYSTEM.md", v172AppendZh), true);
	assert.equal(isShippedSlotDefault("APPEND_SYSTEM.md", v172AppendEn), true);
	assert.equal(isShippedSlotDefault("AGENT_APPEND_SYSTEM.md", v172AgentZh), true);
	assert.equal(isShippedSlotDefault("AGENT_APPEND_SYSTEM.md", v172AgentEn), true);
	assert.equal(extractCustomGlobalSlotEntries("APPEND_SYSTEM.md", v172AppendZh), "");
	assert.equal(extractCustomGlobalSlotEntries("AGENT_APPEND_SYSTEM.md", v172AgentZh), "");

	const agentHome = mkdtempSync(join(tmpdir(), "liyuan-upg-prompts-"));
	try {
		writeFileSync(join(agentHome, "APPEND_SYSTEM.md"), v172AppendZh, "utf8");
		writeFileSync(join(agentHome, "AGENT_APPEND_SYSTEM.md"), v172AgentZh, "utf8");

		seedStageSystemPrompt(REPO_ROOT, agentHome);

		const nextAppend = readFileSync(join(agentHome, "APPEND_SYSTEM.md"), "utf8");
		const nextAgent = readFileSync(join(agentHome, "AGENT_APPEND_SYSTEM.md"), "utf8");
		assert.equal(
			nextAppend.replace(/\r\n/g, "\n").trim(),
			readFileSync(join(REPO_ROOT, "assets", "APPEND_SYSTEM.md"), "utf8").replace(/\r\n/g, "\n").trim(),
			"未手改的 v1.7.2 APPEND_SYSTEM.md 必须平滑升级为 v1.8.0 默认版",
		);
		assert.equal(
			nextAgent.replace(/\r\n/g, "\n").trim(),
			readFileSync(join(REPO_ROOT, "assets", "AGENT_APPEND_SYSTEM.md"), "utf8").replace(/\r\n/g, "\n").trim(),
			"未手改的 v1.7.2 AGENT_APPEND_SYSTEM.md 必须平滑升级为 v1.8.0 默认版",
		);
		assert.equal(existsSync(join(agentHome, "RP_WRITER.md")), true);
		assert.equal(existsSync(join(agentHome, "AGENT_WRITER.md")), true);

		// 用户手改版绝不被覆盖
		const custom = `${v172AppendZh}\n\n## 我的私房规则\n永远不要用叹号。\n`;
		writeFileSync(join(agentHome, "APPEND_SYSTEM.md"), custom, "utf8");
		seedStageSystemPrompt(REPO_ROOT, agentHome);
		assert.equal(readFileSync(join(agentHome, "APPEND_SYSTEM.md"), "utf8"), custom);
	} finally {
		rmSync(agentHome, { recursive: true, force: true });
	}
});

test("v1.7.2→v1.8.0：旧一键更新器漏拷 assets/skills/ 时从内置 bundle 自动自愈，且平滑升级旧 card-authoring 并保留开关", (t) => {
	// 1. 强断言 src/builtin-skills-bundle.json 与 assets/skills/ 全量字节一致
	const bundle = JSON.parse(
		readFileSync(join(REPO_ROOT, "src", "builtin-skills-bundle.json"), "utf8"),
	) as { files: Record<string, string> };
	const diskFiles: Record<string, string> = {};
	const walk = (dir: string, rel: string) => {
		for (const ent of readdirSync(dir, { withFileTypes: true })) {
			const r = rel ? `${rel}/${ent.name}` : ent.name;
			const abs = join(dir, ent.name);
			if (ent.isDirectory()) walk(abs, r);
			else if (ent.isFile()) diskFiles[r] = readFileSync(abs, "utf8");
		}
	};
	walk(join(REPO_ROOT, "assets", "skills"), "");
	assert.deepEqual(
		Object.keys(bundle.files).sort(),
		Object.keys(diskFiles).sort(),
		"src/builtin-skills-bundle.json 文件清单必须与 assets/skills/ 100% 一致",
	);
	for (const [k, v] of Object.entries(diskFiles)) {
		assert.equal(bundle.files[k], v, `builtin-skills-bundle.json 与 assets/skills/${k} 内容必须字节一致`);
	}

	// 2. 模拟被 v1.7.2 旧版 apply-update.mjs 覆盖后的源码包现场：assets/skills/ 与 skills/ 均只有旧版 card-authoring
	const oldCardAuthoring = gitShowOrNull("v1.7.2:assets/skills/card-authoring/SKILL.md");
	if (!oldCardAuthoring) {
		t.skip("shallow clone without v1.7.2 tag (builtin-skills-bundle parity already verified)");
		return;
	}

	const fakeInstall = mkdtempSync(join(tmpdir(), "liyuan-upg-updater-"));
	try {
		mkdirSync(join(fakeInstall, "assets", "skills", "card-authoring"), { recursive: true });
		writeFileSync(join(fakeInstall, "assets", "skills", "card-authoring", "SKILL.md"), oldCardAuthoring, "utf8");

		// 用户原本在 skills/card-authoring/ 设了 disable-model-invocation: true
		mkdirSync(join(fakeInstall, "skills", "card-authoring"), { recursive: true });
		const disabledOld = oldCardAuthoring.replace(/^---\r?\n/, "---\ndisable-model-invocation: true\n");
		writeFileSync(join(fakeInstall, "skills", "card-authoring", "SKILL.md"), disabledOld, "utf8");

		const restored = ensureShippedAssetsSkills(fakeInstall);
		assert.ok(restored >= 20, "应自动从 builtin-skills-bundle.json 回补缺失的 assets/skills/ 模板与新版 card-authoring");

		const seeded = seedBuiltinSkills(fakeInstall, fakeInstall);
		assert.ok(seeded.includes("rp-scene-analysis"));
		assert.ok(seeded.includes("rp-scene-analysis-user"));
		assert.ok(seeded.includes("scene-character-analysis"));
		assert.ok(seeded.includes("liyuan-guide"));
		assert.ok(seeded.includes("card-authoring"));

		const upgradedCardSkill = readFileSync(join(fakeInstall, "skills", "card-authoring", "SKILL.md"), "utf8");
		assert.match(upgradedCardSkill, /disable-model-invocation:\s*true/, "平滑升级后必须保留原停用开关");
		assert.ok(!upgradedCardSkill.includes("card_project"), "升级后的 card-authoring 不得再残留已删旧工具 card_project");
		assert.equal(existsSync(join(fakeInstall, "skills", "card-authoring", "references", "frontend-craft.md")), true);

		// 用户手改过的 card-authoring 绝不被覆盖
		const handEdited = `${oldCardAuthoring}\n\n## 我的私有写卡笔记\n手写内容。\n`;
		writeFileSync(join(fakeInstall, "skills", "card-authoring", "SKILL.md"), handEdited, "utf8");
		seedBuiltinSkills(fakeInstall, fakeInstall);
		assert.equal(readFileSync(join(fakeInstall, "skills", "card-authoring", "SKILL.md"), "utf8"), handEdited);
	} finally {
		rmSync(fakeInstall, { recursive: true, force: true });
	}
});

test("v1.7.2→v1.8.0：V2→V3 迁移支持 card.json、中文脚本变量、多对话全量继承与非空子项目保护", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-upg-v3-"));
	const agentHome = mkdtempSync(join(tmpdir(), "liyuan-upg-v3-agent-"));
	try {
		// 卡一：文件恰好名为 card.json（旧版合法，曾被误跳过）
		const c1 = join(cwd, "cards", "旧名卡");
		mkdirSync(c1, { recursive: true });
		writeFileSync(
			join(c1, "card.json"),
			JSON.stringify({ spec: "chara_card_v2", spec_version: "2.0", data: { name: "旧名卡", first_mes: "你好。" } }),
			"utf8",
		);

		// 卡二：中文名卡含 3 个非空子项目（扮演 + 写作 + 仅含向量记忆与自定义大纲.md 的子项目）+ 卡根自定义文件
		const c2 = join(cwd, "cards", "苍岚");
		mkdirSync(c2, { recursive: true });
		writeFileSync(
			join(c2, "canglan.json"),
			JSON.stringify({ spec: "chara_card_v2", spec_version: "2.0", data: { name: "苍岚", first_mes: "入宗。" } }),
			"utf8",
		);
		writeFileSync(join(c2, "卡根设定补充.md"), "这是卡根自建资料。", "utf8");
		saveCardConfig(c2, { displayName: "苍岚" });

		const rpChat = createChat(c2, { id: "20261201-100000-rp01", name: "扮演线", mode: "roleplay" });
		writeFileSync(join(rpChat.sessionsDir, "rp.jsonl"), '{"type":"session","id":"rp"}\n', "utf8");

		const agentChat = createChat(c2, { id: "20261202-100000-ag02", name: "写作线", mode: "agent" });
		writeFileSync(join(agentChat.sessionsDir, "ag.jsonl"), '{"type":"session","id":"ag"}\n', "utf8");
		writeFileSync(join(agentChat.dir, "正文", "001-开篇.md"), "长剑出鞘。", "utf8");

		// 第 3 个子项目无 .jsonl 会话，但含自定义大纲与向量库，绝不可被当空壳删掉
		const notesChat = createChat(c2, { id: "20261203-100000-nt03", name: "资料线", mode: "agent" });
		writeFileSync(join(notesChat.dir, "大纲.md"), "# 卷一大纲\n伏笔列表", "utf8");

		// 中文卡脚本变量（按 v1.7.2 sanitizeScopeId 规则保留汉字）
		const charScriptDir = join(cwd, ".liyuan-state", "script-data", "character");
		mkdirSync(charScriptDir, { recursive: true });
		writeFileSync(
			join(charScriptDir, "cards_苍岚_canglan.json.json"),
			JSON.stringify({ affection: 88, title: "掌门" }),
			"utf8",
		);

		// 全局配置、人设锁、收藏、常用排序
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ card: "cards/苍岚/canglan.json", displayName: "旧显示名" }),
			"utf8",
		);
		writeFileSync(
			join(cwd, ".liyuan-personas.json"),
			JSON.stringify({
				version: 1,
				current: "p-default",
				personas: [
					{ id: "p-default", name: "默认旅人", persona: "" },
					{ id: "p-locked", name: "林远", persona: "青云弟子" },
				],
				byCard: { "cards/苍岚/canglan.json": "p-locked" },
			}),
			"utf8",
		);
		mkdirSync(join(cwd, ".liyuan-cache"), { recursive: true });
		writeFileSync(join(cwd, ".liyuan-cache", "card-favs.json"), JSON.stringify(["cards/苍岚/canglan.json"]), "utf8");
		writeFileSync(
			join(cwd, ".liyuan-cache", "usage-order.json"),
			JSON.stringify({ cards: { "cards/苍岚/canglan.json": 1700000000 }, personas: {}, lorebooks: {} }),
			"utf8",
		);

		const res = migrateLegacyCardsToV3Workspaces(cwd, agentHome);
		assert.equal(res.migrated, true);
		const allWs = listWorkspaces(cwd);
		assert.equal(allWs.length, 4, "旧名卡(1) + 苍岚 3 个非空子项目(3) = 共 4 个工作区");
		assert.ok(resolveWorkspace(cwd, "旧名卡"), "名为 card.json 的旧卡必须成功迁移");

		const canglanWorkspaces = allWs.filter((w) => w.id === "苍岚" || w.id.startsWith("苍岚-"));
		assert.equal(canglanWorkspaces.length, 3);

		// 验证写作会话直接落在 .liyuan/agent-sessions/ 而非 .liyuan/sessions/
		const agentWs = canglanWorkspaces.find((w) => existsSync(join(w.paths.storyDir, "001-开篇.md")))!;
		assert.ok(agentWs);
		assert.equal(existsSync(join(agentWs.paths.agentSessionsDir, "ag.jsonl")), true);
		assert.equal(existsSync(join(agentWs.paths.sessionsDir, "ag.jsonl")), false);
		assert.equal(agentWs.meta.agentSessionsMigrated, true);

		// 3 个拆出工作区全部继承卡根自建文件、中文脚本变量、人设锁、收藏与常用排序
		const personas = JSON.parse(readFileSync(join(cwd, ".liyuan-personas.json"), "utf8")) as {
			byWorkspace?: Record<string, string>;
		};
		const favs = JSON.parse(readFileSync(join(cwd, ".liyuan-cache", "card-favs.json"), "utf8")) as string[];
		const usage = JSON.parse(readFileSync(join(cwd, ".liyuan-cache", "usage-order.json"), "utf8")) as {
			cards: Record<string, number>;
		};
		for (const ws of canglanWorkspaces) {
			assert.equal(readFileSync(join(ws.dir, "卡根设定补充.md"), "utf8"), "这是卡根自建资料。");
			const sc = JSON.parse(readFileSync(join(ws.paths.scriptDataDir, "_character.json"), "utf8")) as { affection: number };
			assert.equal(sc.affection, 88, `工作区 ${ws.id} 必须继承中文卡脚本变量`);
			assert.equal(personas.byWorkspace?.[ws.id], "p-locked", `工作区 ${ws.id} 必须继承原卡人设锁`);
			assert.ok(favs.includes(ws.id), `工作区 ${ws.id} 必须继承原卡收藏`);
			assert.equal(usage.cards[ws.id], 1700000000, `工作区 ${ws.id} 必须继承常用排序`);
		}

		// 仅含大纲.md 的第 3 个子项目无损保全
		assert.ok(
			canglanWorkspaces.some((w) => existsSync(join(w.dir, "大纲.md"))),
			"含大纲.md 的子项目不得被当空壳删掉",
		);

		// liyuan.config.json 清理旧 displayName 并指向规范 V3 路径
		const cfg = JSON.parse(readFileSync(join(cwd, "liyuan.config.json"), "utf8")) as Record<string, unknown>;
		assert.equal(cfg.workspace, "苍岚");
		assert.equal(cfg.card, "cards/苍岚");
		assert.equal("displayName" in cfg, false);

		// personaForCard 即使只有 legacyCardRef 也能兜底命中
		const legacyOnlyStore = {
			version: 1 as const,
			current: "p-default",
			personas: [
				{ id: "p-default", name: "默认旅人", persona: "" },
				{ id: "p-locked", name: "林远", persona: "青云弟子" },
			],
			byCard: { "cards/苍岚/canglan.json": "p-locked" },
			byWorkspace: {},
		};
		assert.equal(personaForCard(legacyOnlyStore, "cards/苍岚", "苍岚", "cards/苍岚/canglan.json")?.id, "p-locked");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
		rmSync(agentHome, { recursive: true, force: true });
	}
});

test("v1.7.2→v1.8.0：旧扮演会话回填兼容 rp-import / rp-edited-reply / toolCall / //戏外，且世界线、Swipe 与 rp-summary 零丢失零双注", () => {
	const wsDir = mkdtempSync(join(tmpdir(), "liyuan-upg-rp-"));
	try {
		mkdirSync(join(wsDir, ".liyuan"), { recursive: true });
		writeFileSync(
			join(wsDir, ".liyuan", "workspace.json"),
			JSON.stringify({ version: 3, id: "test-ws", name: "测试", mode: "roleplay", createdAt: new Date().toISOString() }),
			"utf8",
		);

		// 构造包含全部 v1.7.2 历史特征的会话树：
		// root: greeting -> rp-import -> u1 -> [a1_tool, a1_final] (旁支 swipe a1_swipeB) -> rp-summary(covers through a1_final) -> u2 -> (原 a2_orig 进旁支, 主线为 rp-edited-reply e2) -> u3(// 戏外) -> a3_ooc
		// 另加一条在 a1_final 后分叉的旧世界线分支 B：u2b -> a2b
		const eGreeting: BranchEntryLike = { type: "custom_message", id: "g0", customType: "rp-greeting", content: "月光照在青石阶上。" };
		const eImport: BranchEntryLike = { type: "custom_message", id: "imp1", parentId: "g0", customType: "rp-import", content: "【导入前情】两人曾在江南同行三日。" };
		const eU1: BranchEntryLike = { type: "message", id: "u1", parentId: "imp1", message: { role: "user", content: "我推开木门。" } };
		const eA1Tool: BranchEntryLike = {
			type: "message",
			id: "a1t",
			parentId: "u1",
			message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "lorebook_search", arguments: {} }] },
		};
		const eA1: BranchEntryLike = { type: "message", id: "a1", parentId: "a1t", message: { role: "assistant", content: "门轴发出吱呀一声，灯火摇曳。" } };
		const eA1SwipeB: BranchEntryLike = { type: "message", id: "a1b", parentId: "u1", message: { role: "assistant", content: "门后无人，只有冷风扑面。" } };
		const eU2: BranchEntryLike = { type: "message", id: "u2", parentId: "a1", message: { role: "user", content: "师姐还在吗？" } };
		const eSum: BranchEntryLike = {
			type: "custom",
			id: "sum1",
			parentId: "u2",
			customType: "rp-summary",
			data: { summary: "前情：推门入室。", coversThroughId: "a1" },
		};
		const eA2Orig: BranchEntryLike = { type: "message", id: "a2orig", parentId: "sum1", message: { role: "assistant", content: "原版第二拍。" } };
		const eA2Edited: BranchEntryLike = { type: "custom_message", id: "e2", parentId: "sum1", customType: "rp-edited-reply", content: "改稿后的第二拍：她回过头来。" };
		const eU3Ooc: BranchEntryLike = { type: "message", id: "u3", parentId: "e2", message: { role: "user", content: "// 下一拍节奏慢一点" } };
		const eA3Ooc: BranchEntryLike = { type: "message", id: "a3", parentId: "u3", message: { role: "assistant", content: "好的，下一拍放慢节奏。" } };
		// 世界线分叉 B（从 a1 分叉）
		const eU2B: BranchEntryLike = { type: "message", id: "u2b", parentId: "a1", message: { role: "user", content: "我转身下山。" } };
		const eA2B: BranchEntryLike = { type: "message", id: "a2b", parentId: "u2b", message: { role: "assistant", content: "山风卷起衣袂，你头也不回。" } };

		const mainBranch: BranchEntryLike[] = [eGreeting, eImport, eU1, eA1Tool, eA1, eU2, eSum, eA2Edited, eU3Ooc, eA3Ooc];
		const allEntries: BranchEntryLike[] = [...mainBranch, eA1SwipeB, eA2Orig, eU2B, eA2B];

		const appendBackfill = (map: Record<string, string>) => {
			allEntries.push({ type: "custom", id: `bf-${allEntries.length}`, customType: STORY_BACKFILL_TYPE, data: { map } });
		};

		// 1. 回填主线
		const bf = backfillRoleplayBranchToStory(wsDir, mainBranch, allEntries, {
			userName: "林远",
			appendBackfillMap: appendBackfill,
		});
		assert.equal(bf.backfilled, 4, "应回填 000-开场 + 001-导入前情 + 002-第2拍(Turn1) + 003-第3拍(Turn2改稿)，过滤 // 戏外轮");
		const storyFiles = readdirSync(join(wsDir, "story")).sort();
		assert.deepEqual(storyFiles, ["000-开场.md", "001-导入前情.md", "002-第2拍.md", "003-第3拍.md"]);
		assert.match(readFileSync(join(wsDir, "story", "001-导入前情.md"), "utf8"), /江南同行三日/);
		const beat2 = readFileSync(join(wsDir, "story", "002-第2拍.md"), "utf8");
		assert.match(beat2, /> \*\*林远\*\*：我推开木门。/, "纯 toolCall 中间轮绝不可吞掉玩家发言");
		assert.match(beat2, /灯火摇曳/, "Turn 2 的 /editreply 绝不可串改 Turn 1 正文");
		const beat3 = readFileSync(join(wsDir, "story", "003-第3拍.md"), "utf8");
		assert.match(beat3, /> \*\*林远\*\*：师姐还在吗？/);
		assert.match(beat3, /改稿后的第二拍/);

		// 2. rp-summary 升格必须识别 rp-story-backfill，防双份送模
		const recap = resolveEffectiveWorkspaceRecap(wsDir, mainBranch, allEntries);
		assert.equal(recap.summary, "前情：推门入室。");
		assert.ok(recap.coveredFiles.has("001-导入前情.md"), "cut 之前的导入前情必须记入 coveredFiles");
		assert.ok(recap.coveredFiles.has("002-第2拍.md"), "cut 之前的 Turn 1 必须记入 coveredFiles，杜绝双份注入");
		assert.equal(recap.coveredFiles.has("003-第3拍.md"), false, "cut 之后的 Turn 2 必须保持活跃");

		// 3. 切到 v1.7.2 旧 Swipe 兄弟变体：应复用同一文件名 002-第2拍.md
		const swipeBranch: BranchEntryLike[] = [eGreeting, eImport, eU1, eA1SwipeB];
		const swipeBeats = extractRoleplayBranchBeats(swipeBranch, allEntries).filter((b) => !b.isGreeting);
		const swipeTurn = swipeBeats.find((b) => b.entryId === "a1b");
		assert.equal(swipeTurn?.fileName, "002-第2拍.md", "旧 Swipe 变体必须自动认领兄弟的 storyFile");
		assert.match(swipeTurn?.aiText ?? "", /冷风扑面/);

		// 4. 切到 v1.7.2 旁支世界线 B：应移除主线 003-第3拍.md 并自动为旁支 B 分配并落盘新文件，杜绝失忆
		const branchB: BranchEntryLike[] = [eGreeting, eImport, eU1, eA1Tool, eA1, eU2B, eA2B];
		syncStoryFromRoleplayBranch(wsDir, allEntries, branchB, {
			userName: "林远",
			appendBackfillMap: appendBackfill,
		});
		const afterJump = readdirSync(join(wsDir, "story")).sort();
		assert.equal(afterJump.includes("003-第3拍.md"), false, "旧主线分叉后文件应移除");
		const branchBFile = afterJump.find((f) => f !== "000-开场.md" && f !== "001-导入前情.md" && f !== "002-第2拍.md");
		assert.ok(branchBFile, "旁支世界线 B 的旧拍必须自动回填到 story/");
		assert.match(readFileSync(join(wsDir, "story", branchBFile!), "utf8"), /山风卷起衣袂/);
	} finally {
		rmSync(wsDir, { recursive: true, force: true });
	}
});

test("v1.7.2→v1.8.0：access.json 软链安全、APPEND_SYSTEM 清洗备份、空 story 保留旧向量记忆、云端 32 条分批嵌入与旧时间线状态栏回放", async () => {
	// 1. access.json 原子保存与清除（若宿主机支持创建软链则连同验证软链绝不被打断）
	const root = mkdtempSync(join(tmpdir(), "liyuan-upg-misc-"));
	try {
		const volDir = join(root, "vol");
		mkdirSync(volDir, { recursive: true });
		mkdirSync(join(root, ".liyuan"), { recursive: true });
		const linkPath = join(root, ".liyuan", "access.json");
		const realPath = join(volDir, "access.json");
		let testedSymlink = false;
		try {
			symlinkSync(realPath, linkPath);
			testedSymlink = true;
		} catch {
			/* Windows 无管理员/开发者模式时允许回退普通文件校验 */
		}
		setPassword(root, "secret-123");
		if (testedSymlink) {
			assert.equal(lstatSync(linkPath).isSymbolicLink(), true, "save() 绝不可打断 Docker access.json 软链");
			assert.equal(existsSync(realPath), true, "密码必须写入软链指向的持久化卷真身");
		}
		const loaded = loadAccess(root)!;
		assert.equal(verifyPassword(loaded, "secret-123"), true);
		clearPassword(root);
		assert.equal(loadAccess(root), null, "clearPassword() 必须清除真身");
		if (testedSymlink) {
			assert.equal(lstatSync(linkPath).isSymbolicLink(), true, "clearPassword() 应保留软链本身以便后续重建密码仍写持久化卷");
			assert.equal(existsSync(realPath), false, "真身已删除，重建容器不会复活旧密码");
		}

		// 2. ensureV3AgentsSanitized 清洗 APPEND_SYSTEM.md 预设块前自动备份原文
		const wsDir = join(root, "cards", "ws-clean");
		mkdirSync(join(wsDir, ".liyuan"), { recursive: true });
		writeFileSync(
			join(wsDir, ".liyuan", "workspace.json"),
			JSON.stringify({ version: 3, id: "ws-clean", name: "测试", mode: "roleplay", createdAt: new Date().toISOString() }),
			"utf8",
		);
		const rawAppend = "## 文风（预设）\n旧预设内容。\n";
		writeFileSync(join(wsDir, "APPEND_SYSTEM.md"), rawAppend, "utf8");
		assert.equal(ensureV3AgentsSanitized(wsDir), true);
		assert.equal(existsSync(join(wsDir, "APPEND_SYSTEM.md")), false);
		assert.equal(readFileSync(join(wsDir, ".liyuan", "legacy-append-system-backup.md"), "utf8"), rawAppend);

		// 3. 空 story/ 首次同步不误清迁移来的旧 narrative 向量记忆
		saveMemoryConfig(root, { enabled: true, embedMode: "local" });
		const scope = workspaceVectorScope(wsDir);
		saveChunks(root, scope, "narrative", [
			{
				id: "legacy-c1",
				text: "旧记忆片段：宗门禁地藏有一枚玉佩。",
				embedding: [1, 0, 0],
				meta: { source: "archive" },
				createdAt: new Date().toISOString(),
			},
		]);
		const syncRes = await syncWorkspaceVectorMemory(root, wsDir);
		assert.equal(syncRes.reason, "preserve-legacy-empty-story");
		assert.equal(loadChunks(root, scope, "narrative").length, 1, "空 story/ 绝不可误清空旧 narrative 分片");

		// 4. embedTextsCloud 自动按 32 条分批请求（70 条 → 32 + 32 + 6）
		const batchSizes: number[] = [];
		const origFetch = globalThis.fetch;
		globalThis.fetch = (async (_url, init) => {
			const parsed = JSON.parse(String(init?.body ?? "{}")) as { input: string | string[] };
			const arr = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
			batchSizes.push(arr.length);
			return new Response(
				JSON.stringify({
					data: arr.map((_, idx) => ({ index: idx, embedding: [1, 0, 0, 0] })),
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;
		try {
			const inputs = Array.from({ length: 70 }, (_, i) => `章节切片 #${i + 1}`);
			const vecs = await embedTextsCloud(inputs, {
				baseUrl: "https://example.invalid/v1",
				apiKey: "sk-test",
				model: "text-embedding-3-small",
			});
			assert.equal(vecs.length, 70);
			assert.deepEqual(batchSizes, [32, 32, 6], "云端 embedding 必须按 32 条分批避免超限/超时");
		} finally {
			globalThis.fetch = origFetch;
		}

		// 5. 旧 v1.7.2 rpTimeline（draft=true 正文 + 尾部状态栏文本）回放时尾部状态栏保留在正文轨，不误折进筹备折卡
		const split = splitRoleplayTimeline([
			{ kind: "text", text: "幕前构思备忘" },
			{ kind: "text", text: "这是正式正文段落。", draft: true },
			{ kind: "text", text: "<details><summary>状态栏</summary>好感度 60</details>" },
		]);
		assert.equal(split.prepSegs.length, 1);
		assert.equal(split.proseSegs.length, 2);
		assert.match(split.proseSegs[1]!.text, /状态栏/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
