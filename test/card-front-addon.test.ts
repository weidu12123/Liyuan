import assert from "node:assert/strict";
import { test } from "node:test";

import type { DisplayRule } from "../src/cardfront.ts";
import {
	appendFrontAddonForDisplay,
	buildCardFrontAddonPrompt,
	extractAuthorFrontExamples,
	extractBranchFrontAddons,
	extractCardFrontFormatHints,
	findMissingBlockRules,
	FRONT_ADDON_ENTRY_TYPE,
	isBlockFrontendRule,
	runCardFrontAddonTurn,
	tryResolveStaticFrontAddon,
	verifyFrontAddon,
} from "../src/stage/card-front-addon.ts";
import { toWireHistory } from "../server/wire.ts";
import { applyConfigPatch } from "../server/rest.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";

const MACROS = { charName: "星澜", userName: "旅人" };

const STATUS_BAR_RULE: DisplayRule = {
	name: "状态栏美化",
	source: "<status>([\\s\\S]*?)</status>",
	flags: "gi",
	replace: "<div class=\"card-status-panel\">$1</div>",
	origin: "card",
};

const INLINE_QUOTE_RULE: DisplayRule = {
	name: "引号上色",
	source: "「([^」]+)」",
	flags: "g",
	replace: "<span class=\"quote\">「$1」</span>",
	origin: "card",
};

const STRIP_COT_RULE: DisplayRule = {
	name: "隐藏思考标签",
	source: "<think>[\\s\\S]*?</think>",
	flags: "gi",
	replace: "",
	origin: "card",
};

const STATIC_MVU_RULE: DisplayRule = {
	name: "MVU 状态栏挂载",
	source: "<mvu_status_bar\\s*/>",
	flags: "gi",
	replace: "<div class=\"mvu-bar\"><script>window.renderMvu()</script></div>",
	origin: "card",
};

test("card-front-addon：精准识别结构化前端正则，排除行内引号染色与纯清理规则", () => {
	assert.equal(isBlockFrontendRule(STATUS_BAR_RULE), true);
	assert.equal(isBlockFrontendRule(STATIC_MVU_RULE), true);
	assert.equal(isBlockFrontendRule(INLINE_QUOTE_RULE), false, "行内引号上色不需要旁路补块");
	assert.equal(isBlockFrontendRule(STRIP_COT_RULE), false, "空替换清理规则不需要旁路补块");

	const rules = [STATUS_BAR_RULE, INLINE_QUOTE_RULE, STRIP_COT_RULE];
	const missingOnPureProse = findMissingBlockRules(rules, "夜雨落满石阶，她偏过头轻声一笑。", MACROS);
	assert.deepEqual(missingOnPureProse.map((r) => r.name), ["状态栏美化"]);

	const missingWhenAlreadyPresent = findMissingBlockRules(
		rules,
		"夜雨落满石阶。\n\n<status>时间：亥时｜好感：40</status>",
		MACROS,
	);
	assert.equal(missingWhenAlreadyPresent.length, 0, "正文已自带目标标签时不重复触发旁路");
});

test("card-front-addon：从开场白精准抠出作者标准范本，并支持纯静态 MVU 占位符零调用直通", async () => {
	const greeting = "雨停了。\n\n<status>\n时间：初春·傍晚\n地点：旧巷酒馆\n好感：12\n</status>\n<mvu_status_bar />";
	const examples = extractAuthorFrontExamples([STATUS_BAR_RULE, STATIC_MVU_RULE], [greeting], MACROS);
	assert.equal(examples.length, 2);
	assert.ok(examples[0]!.sample.includes("时间：初春·傍晚"));
	assert.equal(examples[1]!.sample, "<mvu_status_bar />");

	// 静态触发占位符：零 LLM 调用直接复用作者标准触发串
	const staticOnly = tryResolveStaticFrontAddon([STATIC_MVU_RULE], [examples[1]!], MACROS);
	assert.ok(staticOnly);
	assert.equal(staticOnly.addon, "<mvu_status_bar />");
	assert.deepEqual(staticOnly.matchedRules, ["MVU 状态栏挂载"]);

	// 验证 runCardFrontAddonTurn 对静态 MVU 占位符确实 0 次调用 sideText
	let sideCalls = 0;
	const saved: unknown[] = [];
	const out = await runCardFrontAddonTurn(
		{
			sideText: async () => {
				sideCalls += 1;
				return "";
			},
			appendAddonEntry: (rec) => saved.push(rec),
			getLeafId: () => "leaf-1",
		},
		{
			entryId: "e-1",
			storyFile: "001-初遇.md",
			rules: [STATIC_MVU_RULE],
			greetings: [greeting],
			userText: "推门进去",
			assistantText: "酒馆门铃轻轻晃响。",
			macros: MACROS,
		},
	);
	assert.equal(out.kind, "applied");
	assert.equal(sideCalls, 0, "静态占位触发规则无需消耗旁路模型调用");
	assert.equal(saved.length, 1);
});

test("card-front-addon：旁路模型填空、去外层代码围栏验真、未命中静默丢弃与叶守卫防串分支", async () => {
	const greeting = "开场。\n\n<status>时间：清晨｜地点：廊下｜好感：10</status>";
	const loreEntries = [
		{
			uid: 1,
			comment: "状态栏格式规范",
			keys: ["status"],
			content: "每轮结尾输出 <status>时间：xxx｜地点：xxx｜好感：数字</status>",
			enabled: false,
			constant: false,
			selective: false,
			order: 100,
			position: "after_char" as const,
		},
		{
			uid: 2,
			comment: "mvu_update",
			keys: ["mvu"],
			content: "必须输出 <UpdateVariable> JSON Patch 更新 stat_data",
			enabled: false,
			constant: false,
			selective: false,
			order: 101,
			position: "after_char" as const,
		},
	];
	const hints = extractCardFrontFormatHints([STATUS_BAR_RULE], loreEntries);
	assert.ok(hints.includes("状态栏格式规范"), "应提取与显示正则匹配的格式规范条目");
	assert.ok(!hints.includes("UpdateVariable"), "非 MVU 显示正则不应混入 UpdateVariable 记账指令");

	const prompt = buildCardFrontAddonPrompt({
		missingRules: [STATUS_BAR_RULE],
		authorExamples: extractAuthorFrontExamples([STATUS_BAR_RULE], [greeting], MACROS),
		formatHints: hints,
		state: {
			time: "午后",
			location: "听雨轩",
			characters: { 星澜: { affinity: 18, status: "嘴硬心软" } },
			inventory: [],
			flags: {},
			plot_threads: [],
		},
		userText: "我递给她一把伞。",
		assistantText: "她别过脸接过伞柄，指尖却没松开。",
		macros: MACROS,
	});
	assert.ok(prompt.userText.includes("好感 18") && prompt.userText.includes("听雨轩"));
	assert.ok(prompt.userText.includes("开场白作者范本"));

	// 1. 旁路模型外包了一层 markdown 代码围栏 → 自动剥壳并校验命中
	const fenced = verifyFrontAddon("```html\n<status>时间：午后｜地点：听雨轩｜好感：18</status>\n```", [STATUS_BAR_RULE], MACROS);
	assert.ok(fenced);
	assert.equal(fenced.addon, "<status>时间：午后｜地点：听雨轩｜好感：18</status>");

	// 2. 旁路模型乱回废话未命中正则 → 判 null 绝不泄漏裸文本
	assert.equal(verifyFrontAddon("好的，这一拍好感度涨到了18。", [STATUS_BAR_RULE], MACROS), null);

	// 3. 完整运行：命中后落盘并通过 extractBranchFrontAddons 按 entryId 与 storyFile 双向索引
	const branch: Array<{ type: string; customType?: string; data?: unknown }> = [];
	let currentLeaf = "leaf-ok";
	const applied = await runCardFrontAddonTurn(
		{
			sideText: async () => "<status>时间：午后｜地点：听雨轩｜好感：18</status>",
			appendAddonEntry: (rec) => branch.push({ type: "custom", customType: FRONT_ADDON_ENTRY_TYPE, data: rec }),
			getLeafId: () => currentLeaf,
		},
		{
			entryId: "msg-2",
			storyFile: "002-听雨轩.md",
			rules: [STATUS_BAR_RULE],
			greetings: [greeting],
			allLoreEntries: loreEntries,
			userText: "我递给她一把伞。",
			assistantText: "她别过脸接过伞柄，指尖却没松开。",
			macros: MACROS,
		},
	);
	assert.equal(applied.kind, "applied");
	const index = extractBranchFrontAddons(branch);
	assert.equal(index.byEntryId.get("msg-2")?.addon, "<status>时间：午后｜地点：听雨轩｜好感：18</status>");
	assert.equal(index.byStoryFile.get("002-听雨轩.md")?.addon, "<status>时间：午后｜地点：听雨轩｜好感：18</status>");

	// 4. 叶守卫：调用期间切换分支 → 丢弃结果不落盘
	let leafDuringCall = "leaf-a";
	let appendedOnStale = 0;
	const stale = await runCardFrontAddonTurn(
		{
			sideText: async () => {
				leafDuringCall = "leaf-b";
				return "<status>时间：午后｜地点：听雨轩｜好感：18</status>";
			},
			appendAddonEntry: () => {
				appendedOnStale += 1;
			},
			getLeafId: () => leafDuringCall,
		},
		{
			entryId: "msg-3",
			rules: [STATUS_BAR_RULE],
			greetings: [greeting],
			userText: "测试",
			assistantText: "纯正文。",
			macros: MACROS,
		},
	);
	assert.equal(stale.kind, "stale");
	assert.equal(appendedOnStale, 0);
});

test("wire 回放与开关隔离：开启皮肤时气泡与时间线同步渲染旁路卡前端，关闭皮肤时自动隐藏不露裸标签", () => {
	const pureBody = "她收起油纸伞，轻轻哼了一声。";
	const addon = "<status>时间：午后｜地点：听雨轩｜好感：18</status>";
	const rawBranchMsg = {
		role: "assistant",
		content: [{ type: "text", text: pureBody }],
		details: {
			rpFrontAddon: addon,
			rpTimeline: [
				{ kind: "thinking", text: "推演思路" },
				{ kind: "text", text: pureBody, draft: true },
			],
		},
	};

	// 开启皮肤 → 气泡正文与时间线末段均渲染为 HTML 状态栏
	const withSkin = toWireHistory([rawBranchMsg], MACROS, {
		skin: { rules: [STATUS_BAR_RULE], charName: MACROS.charName, userName: MACROS.userName },
	});
	assert.equal(withSkin.length, 1);
	assert.ok(withSkin[0]!.text.includes("card-status-panel") && withSkin[0]!.text.includes("好感：18"));
	const tlText = withSkin[0]!.timeline?.find((s) => s.kind === "text");
	assert.ok(tlText && tlText.kind === "text" && tlText.text.includes("card-status-panel"));

	// 关闭皮肤（skin: null）→ 旁路标签自动隐藏，100% 回归纯净正文，绝不暴露裸 <status>
	const withoutSkin = toWireHistory([rawBranchMsg], MACROS, { skin: null });
	assert.equal(withoutSkin.length, 1);
	assert.equal(withoutSkin[0]!.text, pureBody);
	assert.ok(!withoutSkin[0]!.text.includes("<status>"));
	const tlPlain = withoutSkin[0]!.timeline?.find((s) => s.kind === "text");
	assert.ok(tlPlain && tlPlain.kind === "text" && tlPlain.text === pureBody);

	// 拼接函数单测与 config patch 校验
	assert.equal(appendFrontAddonForDisplay(pureBody, addon, false), pureBody);
	const off = applyConfigPatch(DEFAULT_CONFIG, { cardFrontSidecar: false });
	assert.equal(off.cardFrontSidecar, false);
	const on = applyConfigPatch(off, { cardFrontSidecar: true });
	assert.equal(on.cardFrontSidecar, true);
});
