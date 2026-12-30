import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { setUiLocale } from "../src/i18n/index.ts";
import { createPersona, explicitPersonaForCard, loadPersonas, savePersonas } from "../src/personas.ts";
import { agentSystemPrompt, formatAgentConstantLore } from "../src/stage/agent.ts";
import { buildChapterWriterPrompt, readWriterIncludeFiles } from "../src/stage/chapter-writer.ts";
import {
	DEFAULT_CONSTANT_LORE_AUTO_LIMIT,
	loadStageMaterials,
	partitionConstantLore,
} from "../src/stage/materials.ts";
import type { CharacterCard, LorebookEntry } from "../src/types.ts";

const makeLore = (uid: number, comment: string, chars: number, order = 100): LorebookEntry => ({
	uid,
	keys: [comment],
	secondaryKeys: [],
	comment,
	content: "甲".repeat(chars),
	constant: true,
	enabled: true,
	selective: false,
	order,
	sourceFile: `lore/card/${String(uid).padStart(3, "0")}-${comment}.md`,
});

const minimalCard: CharacterCard = {
	name: "冷鹰",
	description: "监察院使。",
	personality: "",
	scenario: "",
	firstMes: "",
	mesExample: "",
	systemPrompt: "",
	postHistoryInstructions: "",
	creatorNotes: "",
	alternateGreetings: [],
	tags: [],
	book: [],
};

test("partitionConstantLore: auto 32k 安全阀、inline 全量、index 全按需与格式化路径索引", () => {
	const small = [makeLore(1, "世界观", 8_000, 10), makeLore(2, "朝堂", 12_000, 20)];
	const pSmall = partitionConstantLore(small, "auto");
	assert.equal(pSmall.inline.length, 2);
	assert.equal(pSmall.indexed.length, 0);
	assert.equal(pSmall.totalChars, 20_000);
	assert.equal(DEFAULT_CONSTANT_LORE_AUTO_LIMIT, 32_000);

	// 超过 32k：按顺序保留完整条目在预算内，超出条目整条转按需索引不半截截断
	const large = [
		makeLore(1, "核心世界观", 15_000, 10),
		makeLore(2, "势力规则", 14_000, 20),
		makeLore(3, "超大地理志", 25_000, 30),
		makeLore(4, "细节补充", 2_000, 40),
	];
	const pAuto = partitionConstantLore(large, "auto");
	assert.deepEqual(
		pAuto.inline.map((e) => e.comment),
		["核心世界观", "势力规则", "细节补充"],
		"预算内条目保持完整直注，超出单条进索引",
	);
	assert.deepEqual(
		pAuto.indexed.map((e) => e.comment),
		["超大地理志"],
	);

	// inline 强制全量直注
	const pInline = partitionConstantLore(large, "inline");
	assert.equal(pInline.inline.length, 4);
	assert.equal(pInline.indexed.length, 0);

	// index 全部转目录索引
	const pIndex = partitionConstantLore(large, "index");
	assert.equal(pIndex.inline.length, 0);
	assert.equal(pIndex.indexed.length, 4);

	// 格式化验证（中英双语）
	const zhText = formatAgentConstantLore(pAuto.inline, (s) => s, false, pAuto.indexed);
	assert.ok(zhText.includes("【常驻世界设定】") && zhText.includes("### 核心世界观"));
	assert.ok(
		zhText.includes("【按需查阅的常驻世界设定索引】") &&
			zhText.includes("超大地理志（25000 字） — `lore/card/003-超大地理志.md`"),
	);

	const enText = formatAgentConstantLore([], (s) => s, true, [
		{ ...makeLore(1, "World", 500, 10), content: "A".repeat(500), sourceFile: "lore/card/001-world.md" },
	]);
	assert.ok(enText.includes("[On-Demand Constant Worldbook Index]"));
	assert.ok(enText.includes("World (500 chars) — `lore/card/001-world.md`"));
	assert.ok(!/[㐀-鿿]/.test(enText), "英文索引不应含中文字符");
});

test("用户角色双模式与双阶段对称：所见即所得——当前选中非空人设双模式双阶段均注入，空白人设仅扮演留兜底标题", () => {
	try {
		setUiLocale("zh");
		// 1. 扮演模式：userPersona 为空时，主循环与执笔侧均注入 `# 玩家角色：沈舟` + 兜底提示
		const rpStage1 = agentSystemPrompt({
			cwd: "/tmp/ws",
			cardPath: "cards/dq/card.json",
			mode: "roleplay",
			card: minimalCard,
			userPersona: "",
			macro: { charName: "冷鹰", userName: "沈舟" },
		});
		assert.ok(rpStage1.includes("# 玩家角色：沈舟") && rpStage1.includes("具体细节由玩家在剧情中自行呈现"));

		// 2. 写作模式：选中空白人设时，不注入主角角色设定块
		const agEmptyStage1 = agentSystemPrompt({
			cwd: "/tmp/ws",
			cardPath: "cards/novel/card.json",
			mode: "agent",
			card: minimalCard,
			userPersona: "",
			macro: { charName: "冷鹰", userName: "林远" },
		});
		assert.ok(!agEmptyStage1.includes("# 主角角色设定"));

		const agEmptyStage2 = buildChapterWriterPrompt({
			mode: "writing",
			card: minimalCard,
			macro: { charName: "冷鹰", userName: "林远" },
			userPersona: "",
			instruction: "续写第一章",
			prevChapters: [],
			includeDocs: [],
			styleDocs: [],
			skills: [],
			targetFilename: "001.md",
		});
		assert.ok(!agEmptyStage2.systemBlocks.includes("player_persona"));

		// 3. 写作模式：只要当前生效用户角色人设非空（即使未单独点本卡锁定），主循环与执笔通道均直接注入 `# 主角角色设定`
		const agActiveStage1 = agentSystemPrompt({
			cwd: "/tmp/ws",
			cardPath: "cards/novel/card.json",
			mode: "agent",
			card: minimalCard,
			userPersona: "女性，玩过《诅咒铠甲》的女玩家，性格直爽。",
			macro: { charName: "冷鹰", userName: "林晚" },
		});
		assert.ok(agActiveStage1.includes("# 主角角色设定：林晚") && agActiveStage1.includes("女性，玩过《诅咒铠甲》的女玩家"));

		const agActiveStage2 = buildChapterWriterPrompt({
			mode: "writing",
			card: minimalCard,
			macro: { charName: "冷鹰", userName: "林晚" },
			userPersona: "女性，玩过《诅咒铠甲》的女玩家，性格直爽。",
			instruction: "续写第一章",
			prevChapters: [],
			includeDocs: [],
			styleDocs: [],
			skills: [],
			targetFilename: "001.md",
		});
		assert.ok(agActiveStage2.systemPrompt.includes("# 主角角色设定：林晚") && agActiveStage2.systemPrompt.includes("女性，玩过《诅咒铠甲》的女玩家"));
		assert.ok(agActiveStage2.systemBlocks.includes("player_persona"));

		// 4. 写作模式：显式绑定 explicitPersona 时同样对称注入
		const bound = { name: "沈舟", persona: "监察院左副使，北境归来六载，腰悬绣春刀。" };
		const agBoundStage1 = agentSystemPrompt({
			cwd: "/tmp/ws",
			cardPath: "cards/dq/card.json",
			mode: "agent",
			card: minimalCard,
			explicitPersona: bound,
			macro: { charName: "冷鹰", userName: "沈舟" },
		});
		assert.ok(agBoundStage1.includes("# 主角角色设定：沈舟") && agBoundStage1.includes("监察院左副使"));

		const agBoundStage2 = buildChapterWriterPrompt({
			mode: "writing",
			card: minimalCard,
			macro: { charName: "冷鹰", userName: "沈舟" },
			explicitPersona: bound,
			instruction: "续写第一章",
			prevChapters: [],
			includeDocs: [],
			styleDocs: [],
			skills: [],
			targetFilename: "001.md",
		});
		assert.ok(agBoundStage2.systemPrompt.includes("# 主角角色设定：沈舟") && agBoundStage2.systemPrompt.includes("监察院左副使"));
		assert.ok(agBoundStage2.systemBlocks.includes("player_persona"));
	} finally {
		setUiLocale("zh");
	}
});

test("loadStageMaterials: 以 .liyuan-personas.json 为真源自动纠偏失步镜像、双模式所见即所得生效且穿透缓存", () => {
	const root = mkdtempSync(join(tmpdir(), "liyuan-lore-persona-"));
	try {
		const wsDir = join(root, "cards", "demo-ws");
		mkdirSync(join(wsDir, ".liyuan"), { recursive: true });
		mkdirSync(join(wsDir, "profile"), { recursive: true });
		mkdirSync(join(wsDir, "lore", "card"), { recursive: true });
		writeFileSync(join(wsDir, "card.json"), JSON.stringify({ name: "测试卡" }), "utf8");
		writeFileSync(
			join(wsDir, ".liyuan", "workspace.json"),
			JSON.stringify({
				version: 3,
				id: "demo-ws",
				name: "测试工作区",
				mode: "agent",
				createdAt: new Date().toISOString(),
			}),
			"utf8",
		);
		writeFileSync(
			join(wsDir, "lore", "card", "001-world.md"),
			"---\nuid: 1\ntitle: 核心世界观\nconstant: true\nenabled: true\norder: 10\n---\n大乾王朝位于九州之南。",
			"utf8",
		);
		writeFileSync(
			join(root, "liyuan.config.json"),
			JSON.stringify({
				workspace: "demo-ws",
				card: "cards/demo-ws/card.json",
				userName: "旧镜像名字",
				userPersona: "",
			}),
			"utf8",
		);

		// 全局 persona 已选中女性人设（但未单独点本卡锁定），且 liyuan.config.json 镜像仍是旧空串
		let store = loadPersonas(root);
		const r1 = createPersona(store, { name: "林晚", persona: "女性，独立冷静，随身带一本旧笔记。" });
		const r2 = createPersona(r1.store, { name: "沈舟", persona: "显式绑定给本工作区的主角设定" });
		store = { ...r2.store, current: r1.id };
		savePersonas(root, store);

		assert.equal(explicitPersonaForCard(store, "cards/demo-ws/card.json", "demo-ws"), null);

		const m1 = loadStageMaterials(root);
		assert.equal(m1.constantLoreMode, "auto");
		assert.equal(m1.config.userName, "林晚", "即使 config 镜像过期，也应以 .liyuan-personas.json 当前选中身份为准");
		assert.equal(m1.config.userPersona, "女性，独立冷静，随身带一本旧笔记。");
		assert.deepEqual(
			m1.explicitPersona,
			{ name: "林晚", persona: "女性，独立冷静，随身带一本旧笔记。" },
			"未锁定本卡时，当前选中的非空用户角色在写作模式也必须所见即所得生效",
		);
		assert.equal(m1.entries[0]?.sourceFile, "lore/card/001-world.md");

		// 切工作区 constantLoreMode 为 index 并锁定沈舟 → 必须穿透 materialsCache 立即生效
		writeFileSync(
			join(wsDir, ".liyuan", "workspace.json"),
			JSON.stringify({
				version: 3,
				id: "demo-ws",
				name: "测试工作区",
				mode: "agent",
				constantLoreMode: "index",
				createdAt: new Date().toISOString(),
			}),
			"utf8",
		);
		savePersonas(root, { ...store, byWorkspace: { "demo-ws": r2.id } });

		const m2 = loadStageMaterials(root);
		assert.equal(m2.constantLoreMode, "index");
		assert.deepEqual(m2.explicitPersona, { name: "沈舟", persona: "显式绑定给本工作区的主角设定" });

		// 工作区显式写 userPersona: "" 清空覆盖 → 绝不可再回落复活 locked 人设
		writeFileSync(
			join(wsDir, ".liyuan", "workspace.json"),
			JSON.stringify({
				version: 3,
				id: "demo-ws",
				name: "测试工作区",
				mode: "agent",
				constantLoreMode: "index",
				userPersona: "",
				createdAt: new Date().toISOString(),
			}),
			"utf8",
		);
		const m3 = loadStageMaterials(root);
		assert.equal(m3.explicitPersona, undefined, "工作区显式设 userPersona='' 应清除锁定人设");

		// 验证 Stage 2 include_files 读取 lore/*.md 自动剥离 YAML frontmatter，并在 buildChapterWriterPrompt 展开 {{user}}/{{char}} 宏
		writeFileSync(
			join(wsDir, "lore", "card", "002-macro.md"),
			"---\nuid: 2\ntitle: 关系备忘\nconstant: false\nenabled: true\nraw_extra: secret-yaml\n---\n{{user}}与{{char}}曾在北境同守孤城。",
			"utf8",
		);
		const inc = readWriterIncludeFiles(wsDir, ["lore/card/002-macro.md"], new Set());
		assert.equal(inc.loaded.length, 1);
		assert.ok(!inc.loaded[0]!.content.includes("raw_extra"), "lore/*.md 进 Stage 2 必须剥除 YAML frontmatter");
		const writerPrompt = buildChapterWriterPrompt({
			mode: "writing",
			targetFilename: "001.md",
			instruction: "起笔第一章",
			card: minimalCard,
			macro: { charName: "冷鹰", userName: "沈舟" },
			prevChapters: [],
			includeDocs: inc.loaded,
			styleDocs: [],
			skills: [],
		});
		const allWriterText = [
			writerPrompt.systemPrompt,
			...writerPrompt.messages.map((m) => m.text),
		].join("\n");
		assert.ok(allWriterText.includes("沈舟与冷鹰曾在北境同守孤城"), "Stage 2 loreDocs 必须完成宏展开");
		assert.ok(!allWriterText.includes("{{user}}"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
