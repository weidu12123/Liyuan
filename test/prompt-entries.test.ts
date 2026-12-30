import assert from "node:assert/strict";
import { test } from "node:test";

import {
	PRESET_SOURCE_SUFFIX,
	appendEntry,
	deleteEntry,
	escapeEntryText,
	formatEntry,
	lorebookSourceSuffix,
	parseEntrySource,
	parsePromptEntries,
	renderForModel,
	renderSkillBodyForModel,
	setEntryContent,
	stripEntriesWhere,
	toggleEntry,
	uniqueEntryName,
} from "../src/prompt-entries.ts";

const MD = [
	"# 扮演定义",
	"",
	"你担任角色扮演 agent。",
	"",
	"## 文风：第一人称",
	"",
	"以「我」叙述。",
	"",
	"<!--",
	"## 文风：第二人称",
	"",
	"以「你」叙述。",
	"-->",
	"",
	"## 岔口",
	"",
	"该问就问。",
].join("\n");

test("解析：## 节＝条目；注释包裹的节＝关闭；备注注释不进条目", () => {
	const entries = parsePromptEntries(MD);
	assert.equal(entries.length, 4);
	assert.equal(entries[0].name, "扮演定义");
	assert.equal(entries[0].content, "你担任角色扮演 agent。");
	assert.equal(entries[1].name, "文风：第一人称");
	assert.equal(entries[1].enabled, true);
	assert.equal(entries[2].name, "文风：第二人称");
	assert.equal(entries[2].enabled, false, "注释包裹＝关闭");
	assert.equal(entries[2].content, "以「你」叙述。", "关闭条目正文保留");
	assert.equal(entries[3].name, "岔口");
});

test("CRLF 文件同样解析成条目（Windows 换行的卡档案回归）", () => {
	const crlf = MD.replace(/\n/g, "\r\n");
	const entries = parsePromptEntries(crlf);
	assert.equal(entries.length, 4, "CRLF 不再整份吞成一条无名条目");
	assert.equal(entries[0].name, "扮演定义");
	assert.equal(entries[1].name, "文风：第一人称");
	assert.equal(entries[2].name, "文风：第二人称");
	assert.equal(entries[2].enabled, false);
	assert.equal(entries[3].name, "岔口");
	// 手术也认得 CRLF 条目
	const toggled = toggleEntry(crlf, "文风：第二人称", true);
	assert.ok(toggled !== null && toggled.includes("## 文风：第二人称"));
	const removed = deleteEntry(crlf, "岔口");
	assert.ok(removed !== null && !removed.includes("该问就问"));
	// 送模：条目齐全
	const out = renderForModel(crlf);
	assert.ok(out.includes("文风：第一人称"));
	assert.ok(!out.includes("第二人称"));
});

test("引擎 renderForModel：关闭条目与备注不送模，开启条目带标题直通", () => {
	const out = renderForModel(MD);
	assert.ok(out.includes("## 文风：第一人称"), "开启条目带标题");
	assert.ok(out.includes("以「我」叙述。"));
	assert.ok(!out.includes("第二人称"), "关闭条目不送模");
	assert.ok(!out.includes("<!--"), "零注释");
	assert.ok(!out.includes("-->"), "零注释");
});

test("手术 toggle：人称切换（用户的核心例子）——开二关一，原文无损往返", () => {
	const person2On = toggleEntry(MD, "文风：第二人称", true);
	assert.ok(person2On!.includes("## 文风：第二人称"));
	assert.ok(!person2On!.includes("<!--\n## 文风：第二人称"));
	const switched = toggleEntry(person2On!, "文风：第一人称", false);
	assert.ok(switched!.includes("<!--\n## 文风：第一人称"), "一人称被注释包裹");
	const entries = parsePromptEntries(switched!);
	assert.equal(entries.find((e) => e.name === "文风：第一人称")?.enabled, false);
	assert.equal(entries.find((e) => e.name === "文风：第二人称")?.enabled, true);
	// 引擎只送二人称
	const out = renderForModel(switched!);
	assert.ok(!out.includes("以「我」叙述。"));
	assert.ok(out.includes("以「你」叙述。"));
});

test("手术 setContent / append / delete / 重名保护", () => {
	const edited = setEntryContent(MD, "岔口", "问用户。");
	assert.ok(renderForModel(edited!).includes("问用户。"));
	assert.ok(parsePromptEntries(edited!).find((e) => e.name === "岔口")?.content === "问用户。");

	const appended = appendEntry(MD, "新节", "新内容。");
	assert.ok(parsePromptEntries(appended!).some((e) => e.name === "新节" && e.content === "新内容。"));
	assert.equal(appendEntry(MD, "岔口", "x"), null, "重名拒绝");

	const deleted = deleteEntry(MD, "文风：第一人称");
	assert.ok(!parsePromptEntries(deleted!).some((e) => e.name === "文风：第一人称"));
	assert.ok(parsePromptEntries(deleted!).some((e) => e.name === "文风：第二人称"), "别的条目不动");
});

test("边界：未闭合注释按到文件尾；全关 ⇒ 送模空串（用户的选择）", () => {
	const unclosed = "## A\n正文\n<!--\n## B\n正文2";
	const entries = parsePromptEntries(unclosed);
	assert.equal(entries.find((e) => e.name === "B")?.enabled, false);
	const allOff = toggleEntry(toggleEntry(MD, "扮演定义", false), "文风：第一人称", false);
	// 扮演定义是标题条目（#），toggle 同样适用
	const out = renderForModel(allOff!);
	assert.equal(out.includes("以「你」叙述。"), false, "第二人称本就关");
	assert.equal(out.includes("以「我」叙述。"), false);
});

test("来源标注：标题尾部（预设）/（世界书·书名）解析成 source，显示名剥后缀；无后缀＝用户自己的", () => {
	const md = [
		"## 身份（预设）",
		"预设身份。",
		"## 门派（世界书·大世界）",
		"门派设定。",
		"## 武学（上）",
		"用户自己的。",
		"<!--",
		"## 思考（预设）",
		"关闭的机制段。",
		"-->",
	].join("\n");
	const entries = parsePromptEntries(md);
	assert.deepEqual(
		entries.map((e) => [e.name, e.title, e.source?.kind, (e.source as { book?: string } | undefined)?.book, e.enabled]),
		[
			["身份（预设）", "身份", "preset", undefined, true],
			["门派（世界书·大世界）", "门派", "lorebook", "大世界", true],
			["武学（上）", "武学（上）", undefined, undefined, true],
			["思考（预设）", "思考", "preset", undefined, false],
		],
	);
	assert.deepEqual(parseEntrySource("条目 3（世界书·书 A）"), { title: "条目 3", source: { kind: "lorebook", book: "书 A" } });
	assert.equal(lorebookSourceSuffix("大世界"), "（世界书·大世界）");
	assert.equal(PRESET_SOURCE_SUFFIX, "（预设）");
	// 手术仍按完整标题（含后缀）寻址
	assert.ok(!parsePromptEntries(deleteEntry(md, "门派（世界书·大世界）")!).some((e) => e.source?.kind === "lorebook"));
});

test("harness 生成条目：formatEntry / uniqueEntryName / stripEntriesWhere（按来源剥，无可剥原样返回）", () => {
	const used = new Set<string>();
	const n1 = uniqueEntryName("门派", lorebookSourceSuffix("大世界"), used);
	const n2 = uniqueEntryName("门派", lorebookSourceSuffix("大世界"), used);
	assert.equal(n1, "门派（世界书·大世界）");
	assert.equal(n2, "门派·2（世界书·大世界）", "同名追加序号");
	const md = [
		"# 我的档案",
		"档案正文。",
		formatEntry(n1, "# 内文标题\n门派设定。"),
		formatEntry("思考（预设）", "关闭的机制段。", false),
		"## 武学",
		"用户自己的。",
	].join("\n");
	const entries = parsePromptEntries(md);
	assert.deepEqual(
		entries.map((e) => [e.title, e.source?.kind, e.enabled]),
		[["我的档案", undefined, true], ["门派", "lorebook", true], ["思考", "preset", false], ["武学", undefined, true]],
	);
	assert.ok(entries[1].content.startsWith("＃ 内文标题"), "正文里的标题行转全角＃，不割裂条目");
	const noLore = stripEntriesWhere(md, (e) => e.source?.kind === "lorebook");
	assert.ok(!noLore.includes("门派设定") && noLore.includes("关闭的机制段") && noLore.includes("用户自己的"));
	const noPreset = stripEntriesWhere(md, (e) => e.source?.kind === "preset");
	assert.ok(noPreset.includes("门派设定") && !noPreset.includes("关闭的机制段"), "关闭态也剥");
	assert.equal(stripEntriesWhere(md, () => false), md, "无可剥 ⇒ 原样（一个字节不动）");
});

test("节点 2 推演文档 maxLevel=2：保留 ### 子标题与代码块不拆碎，renderSkillBodyForModel 全开原字节、关闭精准剔除", () => {
	const skillBody = [
		"# 演前反推总纲",
		"",
		"分析留在水下，正文只演水面。",
		"",
		"## 一、逐人推演",
		"",
		"### 1. 认知隔离墙",
		"只算他亲眼见过的事实。",
		"",
		"### 2. 反应落点",
		"```md",
		"## 代码块内的假标题不应拆条",
		"```",
		"",
		"## 二、真原文示范",
		"",
		"### 示范 1",
		"借扇机带双敲。",
	].join("\n");

	const entries = parsePromptEntries(skillBody, { maxLevel: 2 });
	assert.deepEqual(
		entries.map((e) => [e.name, e.level, e.enabled]),
		[
			["演前反推总纲", 1, true],
			["一、逐人推演", 2, true],
			["二、真原文示范", 2, true],
		],
	);
	assert.ok(entries[1]!.content.includes("### 1. 认知隔离墙") && entries[1]!.content.includes("### 2. 反应落点"));
	assert.ok(entries[1]!.content.includes("## 代码块内的假标题不应拆条"));

	// 全开时 renderSkillBodyForModel 原字节返回
	assert.equal(renderSkillBodyForModel(skillBody), skillBody);

	// 关掉「一、逐人推演」时，连同其下的 ### 1 / ### 2 整段消失，其余开启段保留
	const disabledOne = toggleEntry(skillBody, "一、逐人推演", false, { maxLevel: 2 })!;
	assert.ok(disabledOne);
	const rendered = renderSkillBodyForModel(disabledOne);
	assert.ok(rendered.includes("演前反推总纲") && rendered.includes("借扇机带双敲"));
	assert.ok(!rendered.includes("认知隔离墙") && !rendered.includes("反应落点"));

	// escapeEntryText({ maxLevel: 2 }) 只转义 #/##，保留 ### 子标题
	assert.equal(escapeEntryText("# 一级\n## 二级\n### 三级\n正文", { maxLevel: 2 }), "＃ 一级\n＃ 二级\n### 三级\n正文");

	// appendEntry + setEntryContent + deleteEntry 往返正常
	const appended = appendEntry(disabledOne, "三、悬疑伏笔", "### 子项\n检查前文暗线。", { maxLevel: 2 })!;
	assert.equal(parsePromptEntries(appended, { maxLevel: 2 }).length, 4);
	assert.ok(renderSkillBodyForModel(appended).includes("检查前文暗线"));
	const edited = setEntryContent(appended, "三、悬疑伏笔", "### 子项\n更新后的暗线核对。", { maxLevel: 2 })!;
	assert.ok(renderSkillBodyForModel(edited).includes("更新后的暗线核对"));
	const deleted = deleteEntry(edited, "三、悬疑伏笔", { maxLevel: 2 })!;
	assert.equal(parsePromptEntries(deleted, { maxLevel: 2 }).length, 3);
});
