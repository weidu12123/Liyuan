import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	LEGACY_AGENT_WRITER_SYSTEMS,
	LEGACY_DRAFT_APPEND_SYSTEMS,
	LEGACY_RP_WRITER_SYSTEMS,
	seedStageSystemPrompt,
} from "../src/paths.ts";
import { parsePromptEntries, renderForModel, toggleEntry } from "../src/prompt-entries.ts";
import { readLocalizedGlobalSlot } from "../src/user-rules.ts";

const repoRoot = process.cwd();

/** 造一个最小假仓库（包含 assets/ 三份随包提示词正本） */
const makeEnv = () => {
	const root = mkdtempSync(join(tmpdir(), "liyuan-seed-"));
	mkdirSync(join(root, "assets"), { recursive: true });
	copyFileSync(join(repoRoot, "assets", "SYSTEM.md"), join(root, "assets", "SYSTEM.md"));
	copyFileSync(join(repoRoot, "assets", "APPEND_SYSTEM.md"), join(root, "assets", "APPEND_SYSTEM.md"));
	copyFileSync(join(repoRoot, "assets", "AGENT_APPEND_SYSTEM.md"), join(root, "assets", "AGENT_APPEND_SYSTEM.md"));
	copyFileSync(join(repoRoot, "assets", "RP_WRITER.md"), join(root, "assets", "RP_WRITER.md"));
	copyFileSync(join(repoRoot, "assets", "AGENT_WRITER.md"), join(root, "assets", "AGENT_WRITER.md"));
	const agentDir = join(root, "agent");
	return { root, agentDir };
};

test("全新环境：播种双端共同底层 SYSTEM.md 与极简扮演差异 APPEND_SYSTEM.md（工程完备且零左右脑互博/越权创作指令）", () => {
	const { root, agentDir } = makeEnv();
	try {
		seedStageSystemPrompt(root, agentDir);
		const sys = readFileSync(join(agentDir, "SYSTEM.md"), "utf8");
		const append = readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8");
		assert.ok(
			sys.includes("## 工作区模型与文件路由") &&
				sys.includes("## 事实真源与查证门禁") &&
				sys.includes("## 工具协同与防重复读取") &&
				sys.includes("## 执行纪律与阻塞处理"),
			"共同底层包含完整四块工程契约",
		);
		assert.ok(sys.includes("json_query") && sys.includes("skill_read"), "共同底层声明跨工具路由");
		assert.ok(!sys.includes("draft_write") && !sys.includes("角色扮演"), "共同底层不含具体模式差异");
		assert.ok(
			append.includes("# 扮演模式") &&
				append.includes("## 正文交付") &&
				append.includes("## 任务理解与执行协议（最高优先级）") &&
				append.includes("## 演前延时准备与技能启动") &&
				append.includes("## 过程与状态边界"),
			"扮演差异与统一工作流在 APPEND_SYSTEM.md",
		);
		assert.ok(
			append.includes("步骤一｜意图理解与双层剥离") &&
				append.includes("步骤二｜揣测剧中角色 `{{user}}` 的言行") &&
				append.includes("步骤三｜点将与翻底本") &&
				append.includes("步骤四｜依次入戏扮演并落盘") &&
				append.includes("步骤五｜登台开演"),
			"新版节点一包含扮演者五步工作流骨架",
		);
		assert.ok(!append.includes("draft_write") && !append.includes("draft_edit") && !append.includes("draft_seal") && !append.includes("previous_draft_read"), "扮演差异已移除旧稿纸工具协议");
		assert.ok(!append.includes("共同作者") && !append.includes("岔口交给用户") && !append.includes("不要替用户决定") && !append.includes("严禁代写") && !append.includes("把局势交回玩家") && !append.includes("严格只读"), "扮演底层不含叙事主权、文风教条或已废除的只读限制");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("迁移：旧底座（扮演错位或旧单句 SYSTEM.md）→ 底座升级为共同底层，用户自定义不动", () => {
	const { root, agentDir } = makeEnv();
	try {
		const legacySystem =
			"你在 **梨园**（Liyuan）里担任角色扮演 agent。你不是编码助手：你的产出是剧情正文。\n\n" +
			"## 一拍\n\n用户发一次输入，你演一拍。\n\n## 记账不用你操心\n\n场记自动记。";
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "SYSTEM.md"), legacySystem, "utf8");

		seedStageSystemPrompt(root, agentDir);
		const sys = readFileSync(join(agentDir, "SYSTEM.md"), "utf8");
		const append = readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8");
		assert.ok(sys.includes("## 工作区模型与文件路由"), "SYSTEM.md 升级为共同底层");
		assert.ok(!sys.includes("角色扮演"), "扮演定义不再在底座");
		assert.ok(append.includes("## 一拍"), "旧底座全文挪进 APPEND");
		assert.ok(append.includes("角色扮演 agent"), "身份定义保留");

		// 旧版单句环境底座也应自动平滑升级为新版共同底层
		writeFileSync(
			join(agentDir, "SYSTEM.md"),
			"You are an agent operating inside 梨园（Liyuan）. Your working directory is the current project asset workspace (当前角色卡的项目资产目录); external resources are operated via dedicated tools.",
			"utf8",
		);
		seedStageSystemPrompt(root, agentDir);
		assert.ok(readFileSync(join(agentDir, "SYSTEM.md"), "utf8").includes("## 工作区模型与文件路由"), "旧单句底座应平滑升级");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("不越权：用户改写过的 SYSTEM.md 一字不动；已有 APPEND 不被覆盖", () => {
	const { root, agentDir } = makeEnv();
	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "SYSTEM.md"), "用户自己写的底座。", "utf8");
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "用户自己的追加。", "utf8");
		seedStageSystemPrompt(root, agentDir);
		assert.equal(readFileSync(join(agentDir, "SYSTEM.md"), "utf8"), "用户自己写的底座。", "用户 SYSTEM.md 不动");
		assert.equal(readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8"), "用户自己的追加。", "用户 APPEND 不动");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("半迁移态：旧 SYSTEM.md + 用户已有 APPEND → 只换底座，APPEND 不覆盖（扮演定义以用户的为准）", () => {
	const { root, agentDir } = makeEnv();
	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "SYSTEM.md"), "你在 **梨园**（Liyuan）里担任角色扮演 agent。旧版错位内容。", "utf8");
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "用户自定义的扮演方式。", "utf8");
		seedStageSystemPrompt(root, agentDir);
		const sys = readFileSync(join(agentDir, "SYSTEM.md"), "utf8");
		assert.ok(sys.includes("## 工作区模型与文件路由"), "底座换新为共同底层");
		assert.equal(readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8"), "用户自定义的扮演方式。", "APPEND 是用户的，不塞旧底座");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("agent 模式追加槽：全新环境播种 AGENT_APPEND_SYSTEM.md（零左右脑互博）；用户已有的不覆盖", () => {
	const { root, agentDir } = makeEnv();
	try {
		seedStageSystemPrompt(root, agentDir);
		const agent = readFileSync(join(agentDir, "AGENT_APPEND_SYSTEM.md"), "utf8");
		assert.ok(agent.includes("# 写作模式") && agent.includes("## 正文是文件") && agent.includes("## 讨论区交付与素材区分"), "写作差异在 AGENT_APPEND_SYSTEM.md");
		assert.ok(agent.includes("绝不在讨论区倾倒整章正文"), "写作差异包含讨论区不复述正文契约");
		assert.ok(!agent.includes("draft_write"), "不含扮演的稿纸工具");
		assert.ok(!agent.includes("都是**稿子的写作要求**") && !agent.includes("共同作者") && !agent.includes("岔口交给用户"), "已清除单预设左右脑互博与越权句");
		writeFileSync(join(agentDir, "AGENT_APPEND_SYSTEM.md"), "用户自己的 agent 规矩。", "utf8");
		seedStageSystemPrompt(root, agentDir);
		assert.equal(readFileSync(join(agentDir, "AGENT_APPEND_SYSTEM.md"), "utf8"), "用户自己的 agent 规矩。");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("迁移：旧版默认 APPEND_SYSTEM.md（99cab45 缩水版与旧稿纸版）自动升级回新版直出协议；用户已改的不动", () => {
	const { root, agentDir } = makeEnv();
	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "APPEND_SYSTEM.md"),
			"# 角色扮演\n\n你担任角色扮演 agent。\n\n## 个人写作规矩（可自由编辑）\n\n占位说明。",
			"utf8",
		);
		seedStageSystemPrompt(root, agentDir);
		const upgraded = readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8");
		assert.ok(upgraded.includes("## 正文交付") && !upgraded.includes("draft_write"), "默认缩水版应平滑升级为统一协议");

		// 模拟用户盘上仍是未手改的旧版稿纸交付默认 APPEND_SYSTEM.md → 自动平滑升级
		const legacyDraftAppend = `# 扮演模式

你在台前担任角色扮演 agent，产出为剧情正文。

## 稿纸交付

- 长篇剧情正文与格式附页通过稿纸工具交付：\`draft_write\` 建稿或全量替换、\`draft_append\` 续写、\`draft_edit\` 局部定点修改、\`draft_search\` 稿内检索，完成后调用 \`draft_seal\` 收笔。小范围修正优先用 \`draft_edit\`，避免整篇重写。
- 收笔后本拍稿件不可再改，也绝不要在后续聊天文本中重复输出已封笔正文。
- 寒暄、简短回应或提问可直接输出，不必上稿纸。
- 回改上一拍已定稿回复时，使用 \`previous_draft_read\` / \`previous_draft_edit\` 原位修订。

## 台前边界

- 台前对工作区文件严格只读；世界状态、名录与面板数据由场记在收笔后自动维护，无需在正文里输出状态快照来同步（除非卡作者明确要求特定版式）。
- 若历史回忆与 \`【世界状态】\` 或 \`【活跃面板】\` 冲突，以当前状态为准并在叙事内自然圆回，绝不跳出剧情解释。
- 仅在用户明确要求提供选项，或遇到必须由用户拍板且无法从设定推演的关键分岔时才调用 \`ask\`，不无故打断演出。`;
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), legacyDraftAppend, "utf8");
		seedStageSystemPrompt(root, agentDir);
		const upgraded2 = readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8");
		assert.ok(upgraded2.includes("## 正文交付") && !upgraded2.includes("draft_write"), "未改动的旧稿纸默认版应平滑升级");

		// 模拟用户盘上仍是未手改的上一版直出默认 APPEND_SYSTEM.md → 自动升级为含扮演工作流的新版
		const prevDirectAppend = `# 扮演模式

你在台前担任角色扮演 agent，产出为剧情正文。

## 正文直出

- 直接流式输出本拍剧情正文与卡作者要求的格式块/状态栏，不输出戏外过程旁白或多余解释。

## 台前边界

- 台前对工作区文件严格只读；世界状态、名录与面板数据由场记在收笔后自动维护，无需在正文里输出状态快照来同步（除非卡作者明确要求特定版式）。
- 若历史回忆与 \`【世界状态】\` 或 \`【活跃面板】\` 冲突，以当前状态为准并在叙事内自然圆回，绝不跳出剧情解释。
- 调用只读工具查证设定或前文时，绝不在正文区输出过程旁白；台下构思随戏份轻重自然伸缩——轻日常顺戏直出，重场戏或关键交锋先在台下对齐「玩家这拍递来的行动焦点 → 在场各人的真实意图与留白边界 → 落笔动作与对白」，只把戏送上台。`;
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), prevDirectAppend, "utf8");
		seedStageSystemPrompt(root, agentDir);
		assert.ok(readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8").includes("## 演前延时准备与技能启动"), "未手改的上一版直出默认版应自动升级为统一扮演工作流");
		assert.ok(readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8").includes("stage_perform"), "新版扮演工作流底盘应包含 stage_perform 脱壳演员协议");

		// 模拟用户盘上仍是旧静默扮演版 APPEND_SYSTEM.md（含早期写字/场景技法过渡默认版）→ 实时读取与启动播种均自动平滑升级到五步扮演者工作流
		const legacySilentZh = [...LEGACY_DRAFT_APPEND_SYSTEMS].find((s) => s.includes("戏内正常演出") && s.includes("静默完成"));
		assert.ok(legacySilentZh, "LEGACY_DRAFT_APPEND_SYSTEMS 应保留旧静默扮演默认版指纹");
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), legacySilentZh!, "utf8");
		const liveUpgradedAppend = readLocalizedGlobalSlot(join(agentDir, "APPEND_SYSTEM.md"), "APPEND_SYSTEM.md");
		assert.ok(liveUpgradedAppend.includes("步骤一｜意图理解与双层剥离"), "未手改旧静默版实时读取自动升级到新版五步工作流");
		seedStageSystemPrompt(root, agentDir);
		assert.ok(readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8").includes("步骤一｜意图理解与双层剥离"), "未手改旧静默版启动播种自动升级落盘");

		const legacySceneCraftZh = [...LEGACY_DRAFT_APPEND_SYSTEMS].find(
			(s) => s.includes("写字/场景技法技能") && s.includes("角色状态推演笔记"),
		);
		assert.ok(legacySceneCraftZh, "LEGACY_DRAFT_APPEND_SYSTEMS 应覆盖早期写字/场景技法过渡默认版");
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), legacySceneCraftZh!, "utf8");
		assert.ok(
			readLocalizedGlobalSlot(join(agentDir, "APPEND_SYSTEM.md"), "APPEND_SYSTEM.md").includes("步骤一｜意图理解与双层剥离"),
			"过渡默认版实时读取自动升级到新版五步工作流",
		);
		seedStageSystemPrompt(root, agentDir);
		assert.ok(
			readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8").includes("步骤一｜意图理解与双层剥离"),
			"过渡默认版启动播种自动升级落盘",
		);

		// 用户自己改动过的稿纸版 APPEND_SYSTEM.md 一字不动
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), `${legacyDraftAppend}\n\n- 用户自加的一条规则。`, "utf8");
		seedStageSystemPrompt(root, agentDir);
		assert.ok(readFileSync(join(agentDir, "APPEND_SYSTEM.md"), "utf8").includes("用户自加的一条规则"), "用户改过的 APPEND 不得覆盖");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("APPEND_SYSTEM.md 内置「正文交付」条目可独立识别关闭", () => {
	const raw = readFileSync(join(repoRoot, "assets", "APPEND_SYSTEM.md"), "utf8");
	const entries = parsePromptEntries(raw);
	const target = entries.find((e) => e.name === "正文交付");
	assert.ok(target && target.enabled === true, "默认包含启用态「正文交付」条目");
	const disabledMd = toggleEntry(raw, "正文交付", false);
	assert.ok(disabledMd !== null, "应可通过标准 toggleEntry 关闭该条目");
	const rendered = renderForModel(disabledMd!);
	assert.ok(!rendered.includes("正文交付"), "关闭后不进送模文本");
	assert.ok(rendered.includes("扮演模式"), "同文件其余协议条目保持生效");
});

test("节点 3 动笔提示词：播种 RP_WRITER.md 与 AGENT_WRITER.md，默认含全套叙事人称且仅「跟随前文」开启，用户手改不覆盖", () => {
	const { root, agentDir } = makeEnv();
	try {
		seedStageSystemPrompt(root, agentDir);
		const rpWriter = readFileSync(join(agentDir, "RP_WRITER.md"), "utf8");
		const agentWriter = readFileSync(join(agentDir, "AGENT_WRITER.md"), "utf8");

		const rpEntries = parsePromptEntries(rpWriter);
		assert.equal(rpEntries.length, 21, "扮演动笔提示词包含 5 组互斥条目（18 条）+ 2 条去八股 + 1 条环境描写");
		assert.deepEqual(
			rpEntries.filter((e) => e.enabled).map((e) => e.name),
			[
				"叙事人称：跟随前文",
				"玩家控制：严禁扮演与描写心理",
				"篇幅字数：模型自行决定",
				"输入转述：轻转述衔接",
				"内心描写：黑箱白描（只演水面）",
				"去八股：对白说人话",
				"去八股：禁词与反套路",
				"环境描写：景随心生（以物映心）",
			],
			"默认各互斥组仅开启 1 条兜底项，两条去八股与环境描写默认同时开启",
		);
		const rpRendered = renderForModel(rpWriter);
		assert.ok(
			rpRendered.includes("跟随前文") &&
				rpRendered.includes("严禁扮演与描写心理") &&
				rpRendered.includes("模型自行决定") &&
				rpRendered.includes("轻转述衔接") &&
				rpRendered.includes("黑箱白描") &&
				rpRendered.includes("对白说人话") &&
				rpRendered.includes("禁词与反套路") &&
				rpRendered.includes("景随心生") &&
				rpRendered.includes("不忍再听") &&
				!rpRendered.includes("第二人称（你）") &&
				!rpRendered.includes("允许自然扮演玩家") &&
				!rpRendered.includes("简短精悍") &&
				!rpRendered.includes("扩写玩家输入") &&
				!rpRendered.includes("独立心声穿插"),
			"渲染结果不含关闭的互斥条目且包含启用的去八股与环境描写条目",
		);

		const agentEntries = parsePromptEntries(agentWriter);
		assert.equal(agentEntries.length, 14, "写作动笔提示词包含 3 组互斥条目（11 条）+ 2 条去八股 + 1 条环境描写");
		assert.deepEqual(
			agentEntries.filter((e) => e.enabled).map((e) => e.name),
			[
				"叙事人称：跟随前文",
				"篇幅字数：模型自行决定",
				"内心描写：克制外化（水面为主）",
				"去八股：对白说人话",
				"去八股：禁词与反套路",
				"环境描写：景随心生（以物映心）",
			],
		);

		writeFileSync(join(agentDir, "RP_WRITER.md"), "## 自定义\n\n用户手写执笔规则。\n", "utf8");
		seedStageSystemPrompt(root, agentDir);
		assert.ok(readFileSync(join(agentDir, "RP_WRITER.md"), "utf8").includes("用户手写执笔规则"), "用户改过的 RP_WRITER.md 不覆盖");

		// 迁移：磁盘上仍是未手改的旧随包默认版（含 1edda62 版 20 条/13 条默认版）→ 实时读取与启动播种均自动平滑升级到最新版
		const legacyRpList = [...LEGACY_RP_WRITER_SYSTEMS];
		const legacyAgentList = [...LEGACY_AGENT_WRITER_SYSTEMS];
		const legacyRp20 = legacyRpList.find((s) => s.includes("去八股：禁词与反套路"));
		const legacyAgent13 = legacyAgentList.find((s) => s.includes("去八股：禁词与反套路"));
		assert.ok(legacyRp20 && legacyAgent13, "应包含 1edda62 版 20 条/13 条旧默认版指纹");

		for (const legacyRp of [legacyRpList[0]!, legacyRp20!]) {
			writeFileSync(join(agentDir, "RP_WRITER.md"), legacyRp, "utf8");
			const liveUpgradedRp = readLocalizedGlobalSlot(join(agentDir, "RP_WRITER.md"), "RP_WRITER.md");
			assert.equal(parsePromptEntries(liveUpgradedRp).length, 21, "旧未改 RP_WRITER.md 实时读取即自动升级为最新 21 条");
			seedStageSystemPrompt(root, agentDir);
			assert.equal(
				parsePromptEntries(readFileSync(join(agentDir, "RP_WRITER.md"), "utf8")).length,
				21,
				"旧未改 RP_WRITER.md 启动播种自动升级落盘",
			);
		}
		for (const legacyAgent of [legacyAgentList[0]!, legacyAgent13!]) {
			writeFileSync(join(agentDir, "AGENT_WRITER.md"), legacyAgent, "utf8");
			const liveUpgradedAgent = readLocalizedGlobalSlot(join(agentDir, "AGENT_WRITER.md"), "AGENT_WRITER.md");
			assert.equal(parsePromptEntries(liveUpgradedAgent).length, 14, "旧未改 AGENT_WRITER.md 实时读取即自动升级为最新 14 条");
			seedStageSystemPrompt(root, agentDir);
			assert.equal(
				parsePromptEntries(readFileSync(join(agentDir, "AGENT_WRITER.md"), "utf8")).length,
				14,
				"旧未改 AGENT_WRITER.md 启动播种自动升级落盘",
			);
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
