import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
	ensureV3AgentsSanitized,
	projectCardToAgents,
	stripLegacyProjectionFromV3Agents,
} from "../src/card-agents.ts";
import { buildStageInjection, buildStageSystemPrompt } from "../src/stage/assemble.ts";
import { constantLoreOf, loadStageMaterials } from "../src/stage/materials.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import { createBlankWorkspace } from "../src/workspace.ts";
import { syncLorebookMirror } from "../server/rest.ts";

function makeTempCwd(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("Phase A: V3 preset pipeline, additive AGENTS.md & legacy projection sanitizer", () => {
	it("stripLegacyProjectionFromV3Agents strips card projection + lore mirrors while keeping presets and user rules idempotently", () => {
		const card = {
			name: "青梧",
			description: "青衫剑客，寡言少语。",
			personality: "冷峻克制",
			scenario: "江南烟雨客栈",
			firstMessage: "你推门而入。",
			mesExample: "<START>\n青梧：坐。",
			systemPrompt: "遵循古风叙事。",
			postHistoryInstructions: "末尾保持留白。",
			book: [],
		};
		const proj = projectCardToAgents(
			card,
			[
				{
					uid: 1,
					keys: ["门派"],
					comment: "青云门",
					content: "位于江南的剑修宗门。",
					enabled: true,
					constant: true,
					order: 10,
				},
			],
			{ ...DEFAULT_CONFIG, userName: "阿明" },
			{ bookOf: () => "江湖志" },
		);
		const combined = [
			proj,
			"",
			"## 文风要求（预设）",
			"用克制的白描写法，避免现代腔。",
			"",
			"<!--",
			"## 状态栏协议（预设）",
			"每回合输出 <status> 标签。",
			"-->",
			"",
			"## 我的自写规矩",
			"禁止出现穿越梗。",
			"",
			"# 我的专属约定",
			"雨夜场景重点描写水声与灯火。",
		].join("\n");

		const first = stripLegacyProjectionFromV3Agents(combined);
		assert.equal(first.changed, true);
		assert.doesNotMatch(first.text, /你扮演的角色/);
		assert.doesNotMatch(first.text, /青衫剑客/);
		assert.doesNotMatch(first.text, /冷峻克制/);
		assert.doesNotMatch(first.text, /江南烟雨客栈/);
		assert.doesNotMatch(first.text, /卡作者附加指令/);
		assert.doesNotMatch(first.text, /卡作者末端指令/);
		assert.doesNotMatch(first.text, /世界设定（常驻事实）/);
		assert.doesNotMatch(first.text, /青云门（世界书·江湖志）/);
		// 预设（含停用）与用户自写内容全部保留
		assert.match(first.text, /## 文风要求（预设）/);
		assert.match(first.text, /用克制的白描写法/);
		assert.match(first.text, /## 状态栏协议（预设）/);
		assert.match(first.text, /## 我的自写规矩/);
		assert.match(first.text, /禁止出现穿越梗/);
		assert.match(first.text, /# 我的专属约定/);
		assert.match(first.text, /雨夜场景重点描写水声与灯火/);

		// 幂等性校验
		const second = stripLegacyProjectionFromV3Agents(first.text);
		assert.equal(second.changed, false);
		assert.equal(second.text, first.text);
	});

	it("ensureV3AgentsSanitized backs up legacy AGENTS.md once and cleans it in-place", () => {
		const cwd = makeTempCwd("liyuan-phase-a-sanitize-");
		try {
			const ws = createBlankWorkspace(cwd, { name: "测试角色" });
			const rawLegacy = [
				"# 你扮演的角色：测试角色",
				"旧投影描述。",
				"",
				"## 性格",
				"温柔",
				"",
				"## 自定义小节",
				"这是用户手动加在角色后面的规则。",
				"",
				"## 叙事节奏（预设）",
				"慢热展开。",
			].join("\n");
			const agentsPath = join(ws.dir, "AGENTS.md");
			writeFileSync(agentsPath, rawLegacy, "utf8");

			const didClean = ensureV3AgentsSanitized(ws.dir);
			assert.equal(didClean, true);

			const backupPath = join(ws.dir, ".liyuan", "legacy-agents-backup.md");
			assert.equal(existsSync(backupPath), true);
			assert.equal(readFileSync(backupPath, "utf8"), rawLegacy);

			const after = readFileSync(agentsPath, "utf8");
			assert.doesNotMatch(after, /旧投影描述/);
			assert.doesNotMatch(after, /## 性格/);
			assert.doesNotMatch(after, /## 叙事节奏（预设）/);
			assert.match(after, /## 自定义小节/);
			assert.match(after, /这是用户手动加在角色后面的规则/);

			// 二次执行不写盘、不改备份
			assert.equal(ensureV3AgentsSanitized(ws.dir), false);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("V3 preset sync writes only into workspace dir (never cards/ parent), never creates projection or lorebook mirror", async () => {
		const cwd = makeTempCwd("liyuan-phase-a-preset-");
		try {
			const ws = createBlankWorkspace(cwd, { name: "苏清晏" });
			writeFileSync(join(ws.dir, "profile", "description.md"), "旧版设定：苏清晏是药师。", "utf8");
			writeFileSync(join(ws.dir, "profile", "system_prompt.md"), "卡作者系统指令内容。", "utf8");
			writeFileSync(join(ws.dir, "profile", "post_history.md"), "卡作者末端补充指令。", "utf8");
			mkdirSync(join(ws.dir, "lore", "card"), { recursive: true });
			writeFileSync(
				join(ws.dir, "lore", "card", "001_const.md"),
				"---\nuid: 1\ncomment: 天下格局\nkeys: [格局]\nenabled: true\nconstant: true\norder: 10\n---\n九州分立，北境寒霜常年不化。\n",
				"utf8",
			);

			mkdirSync(join(cwd, "assets", "presets"), { recursive: true });
			const presetRel = "assets/presets/test-preset.json";
			writeFileSync(
				join(cwd, presetRel),
				JSON.stringify(
					{
						prompts: [
							{ identifier: "p_id", name: "身份定位", role: "system", content: "你是与{{user}}共写故事的叙事者。", enabled: true },
							{ identifier: "p_style", name: "笔法约束", role: "system", content: "描绘{{char}}时多写细节动作。", enabled: true },
						],
						prompt_order: [
							{
								character_id: 100001,
								order: [
									{ identifier: "p_id", enabled: true },
									{ identifier: "p_style", enabled: true },
								],
							},
						],
					},
					null,
					2,
				),
				"utf8",
			);
			writeFileSync(
				join(cwd, "liyuan.config.json"),
				JSON.stringify(
					{
						...DEFAULT_CONFIG,
						configVersion: 3,
						workspace: ws.id,
						card: `cards/${ws.id}`,
						userName: "林辞",
					},
					null,
					2,
				),
				"utf8",
			);

			// V3 工作区手写规则仅留在工作区根目录 APPEND_SYSTEM.md / AGENTS.md，绝不污染父目录 cards/
			writeFileSync(join(ws.dir, "APPEND_SYSTEM.md"), "## 本局手写强约束\n保留手写强约束。\n", "utf8");
			writeFileSync(join(ws.dir, "AGENTS.md"), "## 本局手写守则\n保留手写守则。\n", "utf8");

			assert.equal(existsSync(join(cwd, "cards", "AGENTS.md")), false);
			assert.equal(existsSync(join(cwd, "cards", "APPEND_SYSTEM.md")), false);

			// 世界书镜像在 V3 直接短路为 none
			const loreRes = syncLorebookMirror(cwd);
			assert.deepEqual(loreRes, { state: "none", entries: 0 });
			assert.doesNotMatch(readFileSync(join(ws.dir, "AGENTS.md"), "utf8"), /世界书·/);

			// 装配验证：profile/*.md + 蓝灯 lore + card.systemPrompt 全部直读生效，不再读取/注入工作区根目录旧 APPEND_SYSTEM.md / AGENTS.md
			const materials = loadStageMaterials(cwd);
			assert.equal(materials.workspaceDir, ws.dir);
			assert.equal(materials.userRules.card, "");
			assert.equal(materials.cardAgents, "");
			const sys = buildStageSystemPrompt({
				card: materials.card,
				config: materials.config,
				constantLore: constantLoreOf(materials),
				userRules: materials.userRules,
				cardAgents: materials.cardAgents,
				additiveCardAgents: true,
			});
			assert.doesNotMatch(sys, /保留手写强约束。/);
			assert.doesNotMatch(sys, /保留手写守则。/);
			// profile + 蓝灯 + card.systemPrompt 全部同时生效
			assert.match(sys, /旧版设定：苏清晏是药师。/);
			assert.match(sys, /九州分立，北境寒霜常年不化。/);
			assert.match(sys, /卡作者系统指令内容。/);

			// 末端注入在 V3 叠加模式下始终保留 card.postHistoryInstructions
			const inj = buildStageInjection({
				state: { time: "", location: "", characters: {}, inventory: [], plot_threads: [], flags: {} },
				activatedLore: [],
				card: materials.card,
				config: materials.config,
				cardAgentsActive: false,
			});
			assert.match(inj, /卡作者末端补充指令。/);

			// 实时改 profile/description.md 立刻穿透生效，且不删磁盘上遗留的旧手写文件
			writeFileSync(join(ws.dir, "profile", "description.md"), "新版设定：苏清晏是隐世剑客。", "utf8");
			const updatedMaterials = loadStageMaterials(cwd);
			const updatedSys = buildStageSystemPrompt({
				card: updatedMaterials.card,
				config: updatedMaterials.config,
				constantLore: constantLoreOf(updatedMaterials),
				userRules: updatedMaterials.userRules,
				cardAgents: updatedMaterials.cardAgents,
				additiveCardAgents: true,
			});
			assert.match(updatedSys, /新版设定：苏清晏是隐世剑客。/);
			assert.doesNotMatch(updatedSys, /旧版设定：苏清晏是药师。/);
			assert.match(readFileSync(join(ws.dir, "APPEND_SYSTEM.md"), "utf8"), /保留手写强约束/);
			assert.match(readFileSync(join(ws.dir, "AGENTS.md"), "utf8"), /保留手写守则/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
