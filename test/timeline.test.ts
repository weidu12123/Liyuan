/**
 * 回合时间线（web/src/timeline.ts）：思考/工具/正文按发生顺序分段。
 *
 * 本文件钉死的核心不变量：
 * - 时序即渲染序（旧结构的三分区固定顺序是病根，不能回退）
 * - 分段只影响排列，不改写任何正文字符（D10）
 * - stream:clear 只删末尾正文段，已定稿的前文与过程记录不动
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	activitiesOf,
	appendActivity,
	appendDelta,
	concatSegments,
	dropTrailingText,
	estimateTokens,
	extractThinkingPreview,
	formatTokenCount,
	groupTimelineSegments,
	pairToolActivities,
	pruneEmpty,
	segmentsFromLegacy,
	splitRoleplayTimeline,
	summarizeProcessGroup,
	textOf,
	thinkingOf,
	trailingText,
	type TurnSegment,
} from "../web/src/timeline.ts";
import type { WireActivity } from "../web/src/wire.ts";

const call = (name: string): WireActivity => ({ kind: "tool_start", name, detail: "" });
const done = (name: string): WireActivity => ({ kind: "tool_end", name, detail: "" });

test("同类增量并入末段，异类开新段——时序即渲染序", () => {
	let segs: TurnSegment[] = [];
	segs = appendDelta(segs, "thinking", "先想");
	segs = appendDelta(segs, "thinking", "一下");
	segs = appendDelta(segs, "text", "正文甲");
	segs = appendDelta(segs, "thinking", "再想");
	segs = appendDelta(segs, "text", "正文乙");

	assert.deepEqual(
		segs.map((s) => s.kind),
		["thinking", "text", "thinking", "text"],
	);
	assert.equal(segs[0].kind === "thinking" && segs[0].text, "先想一下");
	// 关键：第二段思考排在正文甲之后，而不是被抽到顶上与第一段合并
	assert.equal(segs[2].kind === "thinking" && segs[2].text, "再想");
});

test("空增量不产生空段", () => {
	const segs = appendDelta(appendDelta([], "text", ""), "thinking", "");
	assert.deepEqual(segs, []);
});

test("连续工具聚成一段，被正文打断则开新段", () => {
	let segs: TurnSegment[] = [];
	segs = appendActivity(segs, call("draft_write"));
	segs = appendActivity(segs, done("draft_write"));
	assert.equal(segs.length, 1);
	assert.equal(segs[0].kind === "tool" && segs[0].activities.length, 2);

	segs = appendDelta(segs, "text", "改完的正文");
	segs = appendActivity(segs, call("draft_check"));
	assert.deepEqual(
		segs.map((s) => s.kind),
		["tool", "text", "tool"],
	);
});

test("思考→工具→正文→思考 的完整一拍：顺序原样保留", () => {
	let segs: TurnSegment[] = [];
	segs = appendDelta(segs, "thinking", "读题");
	segs = appendActivity(segs, call("lorebook_search"));
	segs = appendDelta(segs, "text", "初稿");
	segs = appendDelta(segs, "thinking", "自检");
	segs = appendActivity(segs, call("draft_edit"));
	segs = appendDelta(segs, "text", "改后");

	assert.deepEqual(
		segs.map((s) => s.kind),
		["thinking", "tool", "text", "thinking", "tool", "text"],
	);
	// 合流口径：正文只取 text 段，思考只取 thinking 段，互不串味
	assert.equal(textOf(segs), "初稿改后");
	assert.equal(thinkingOf(segs), "读题\n\n自检");
	assert.equal(activitiesOf(segs).length, 2);
});

test("dropTrailingText 只删末尾正文段，思考与工具保留", () => {
	let segs: TurnSegment[] = [];
	segs = appendDelta(segs, "thinking", "想");
	segs = appendActivity(segs, call("draft_write"));
	segs = appendDelta(segs, "text", "中间态计划旁白");

	const after = dropTrailingText(segs);
	assert.deepEqual(
		after.map((s) => s.kind),
		["thinking", "tool"],
	);
});

test("dropTrailingText 不动前面轮次已定稿的正文", () => {
	let segs: TurnSegment[] = [];
	segs = appendDelta(segs, "text", "第一轮定稿");
	segs = appendActivity(segs, call("draft_check"));
	segs = appendDelta(segs, "text", "待丢的半截");

	const after = dropTrailingText(segs);
	assert.equal(textOf(after), "第一轮定稿");
	assert.equal(after.length, 2);
});

test("trailingText 取末尾中间态正文（留档成 note 用）", () => {
	let segs: TurnSegment[] = [];
	segs = appendDelta(segs, "thinking", "想");
	segs = appendDelta(segs, "text", "计划：先查设定");
	assert.equal(trailingText(segs), "计划：先查设定");

	// 末段不是正文时为空
	segs = appendActivity(segs, call("x"));
	assert.equal(trailingText(segs), "");
});

test("无末尾正文时 dropTrailingText 返回原数组（不做无谓拷贝）", () => {
	const segs: TurnSegment[] = [{ kind: "thinking", text: "想" }];
	assert.equal(dropTrailingText(segs), segs);
});

test("estimateTokens：中文按字计，英文按 1/4 计", () => {
	// 纯中文 10 字 → 约 10 token（按 /4 会低报到 2~3，那是要避免的）
	assert.equal(estimateTokens("一二三四五六七八九十"), 10);
	// 纯 ASCII 40 字符 → 约 10
	assert.equal(estimateTokens("a".repeat(40)), 10);
	// 空串也至少 1，避免显示 0K
	assert.equal(estimateTokens(""), 1);
});

test("formatTokenCount：千位转 K", () => {
	assert.equal(formatTokenCount(1), "1");
	assert.equal(formatTokenCount(999), "999");
	assert.equal(formatTokenCount(1200), "1.2K");
	assert.equal(formatTokenCount(20357), "20K");
});

test("pruneEmpty 清空壳段但留有内容的段", () => {
	const segs: TurnSegment[] = [
		{ kind: "thinking", text: "  " },
		{ kind: "text", text: "正文" },
		{ kind: "tool", activities: [] },
		{ kind: "tool", activities: [call("x")] },
	];
	assert.deepEqual(
		pruneEmpty(segs).map((s) => s.kind),
		["text", "tool"],
	);
});

test("segmentsFromLegacy：老消息按旧渲染约定合成（思考→过程→正文）", () => {
	const segs = segmentsFromLegacy({ thinking: "想", activities: [call("x")], text: "正文" });
	assert.deepEqual(
		segs.map((s) => s.kind),
		["thinking", "tool", "text"],
	);
	// 缺字段不产生空段
	assert.deepEqual(segmentsFromLegacy({ text: "只有正文" }).map((s) => s.kind), ["text"]);
	assert.deepEqual(segmentsFromLegacy({}), []);
});

test("concatSegments：相邻同类归并，文本间补空行不黏连", () => {
	const a: TurnSegment[] = [{ kind: "text", text: "上一稿。" }];
	const b: TurnSegment[] = [{ kind: "text", text: "下一稿。" }];
	const merged = concatSegments(a, b);
	assert.equal(merged.length, 1);
	assert.equal(textOf(merged), "上一稿。\n\n下一稿。");

	// 工具段相接合成一组
	const t = concatSegments([{ kind: "tool", activities: [call("a")] }], [{ kind: "tool", activities: [call("b")] }]);
	assert.equal(t.length, 1);
	assert.equal(t[0].kind === "tool" && t[0].activities.length, 2);

	// 异类不归并，且整体时序 = a 在前 b 在后
	const x = concatSegments([{ kind: "thinking", text: "想" }], [{ kind: "text", text: "写" }]);
	assert.deepEqual(x.map((s) => s.kind), ["thinking", "text"]);
});

test("D10：分段不改写正文字符（含空白与标记原样）", () => {
	const raw = '  *他抬头*，"你来了。"\n\n  末尾空白  ';
	let segs: TurnSegment[] = [];
	for (const ch of raw) segs = appendDelta(segs, "text", ch);
	assert.equal(textOf(segs), raw);
});

test("稿件流（draft=true）替换末尾正文段——多稿重交不叠加", () => {
	let segs: TurnSegment[] = [];
	segs = appendDelta(segs, "thinking", "读题");
	// 第一稿：首块 reset + 分片
	segs = appendDelta(segs, "text", "初稿", true, true);
	segs = appendDelta(segs, "text", "后半", true);
	assert.equal(textOf(segs), "初稿后半", "同稿分片并入当前稿段");

	// 重交：首块 reset 清掉旧稿，分片续上——初稿不得残留
	segs = appendDelta(segs, "text", "终稿", true, true);
	segs = appendDelta(segs, "text", "全文", true);
	assert.equal(textOf(segs), "终稿全文", "重交 = 替换不是叠加（8/05 屏上双份正文的病根）");
	assert.equal(segs.length, 2, "思考段保留，正文段只有一个");

	// 重交后格式尾巴（非 draft）照常追加
	segs = appendDelta(segs, "text", "<catsay>点评</catsay>");
	assert.equal(textOf(segs), "终稿全文<catsay>点评</catsay>");
});

test("稿件流替换语义不动非末尾正文（已定稿的前文）", () => {
	let segs: TurnSegment[] = [];
	segs = appendDelta(segs, "text", "第一轮定稿");
	segs = appendActivity(segs, call("draft_write"));
	segs = appendDelta(segs, "text", "第二轮新稿", true, true);
	assert.equal(textOf(segs), "第一轮定稿第二轮新稿", "只替换末尾段，前文不动");
});

test("extractThinkingPreview：流式态取最新已落行，剥离标记且不抖动", () => {
	assert.equal(
		extractThinkingPreview("**一、检查人物**\n1. 核对青梧旧伞的来历\n正在写半截", 40, true),
		"核对青梧旧伞的来历",
	);
	assert.equal(extractThinkingPreview("## 定稿核查\n- 检查账本与时间线", 40, false), "检查账本与时间线");
	assert.equal(extractThinkingPreview("   \n  "), "");
});

test("groupTimelineSegments：跳过纯空白正文不误切过程组，并完整保留交错正文", () => {
	const segs: TurnSegment[] = [
		{ kind: "thinking", text: "构思开局" },
		{ kind: "text", text: "   \n\n  " },
		{ kind: "tool", activities: [call("read"), done("read")] },
		{ kind: "text", text: "我先查完设定，下面开始写。" },
		{ kind: "tool", activities: [call("write"), done("write")] },
		{ kind: "text", text: "第一章已落盘。" },
	];
	const groups = groupTimelineSegments(segs);
	assert.deepEqual(
		groups.map((g) => g.kind),
		["process", "text", "process", "text"],
	);
	assert.equal(groups[0]?.kind === "process" && groups[0].segs.length, 2);
});

test("summarizeProcessGroup：动静双态语义标题与起止耗时计算", () => {
	const segs: TurnSegment[] = [
		{ kind: "thinking", text: "先查听雨轩规矩", startedAt: 1000, endedAt: 3000 },
		{
			kind: "tool",
			startedAt: 3000,
			endedAt: 6200,
			activities: [
				{ kind: "tool_start", name: "read", detail: "查阅 lore/card/001-听雨轩.md" },
				{ kind: "tool_end", name: "read", detail: "已读完" },
				{ kind: "tool_start", name: "write", detail: "写入 story/001-雨夜盘查.md" },
				{ kind: "tool_end", name: "write", detail: "已写入" },
			],
		},
	];
	const liveSum = summarizeProcessGroup(segs, true, false);
	assert.equal(liveSum.title, "撰写落盘中");
	assert.equal(liveSum.detail, "写入 story/001-雨夜盘查.md");

	const doneSum = summarizeProcessGroup(segs, false, false);
	assert.equal(doneSum.title, "查阅资料与写入文件");
	assert.equal(doneSum.thinks, 1);
	assert.equal(doneSum.calls, 2);
	assert.equal(doneSum.durationSec, 5);
});

test("pairToolActivities：并行 tool_start/tool_end 合并为单行，成功不泄原始 JSON/Frontmatter，报错保留原因", () => {
	const paired = pairToolActivities([
		{ kind: "tool_start", name: "skill_read", detail: "查阅技能「rp-scene-analysis」" },
		{ kind: "tool_start", name: "read", detail: "查阅 lore/card/030-状态栏.md" },
		{
			kind: "tool_end",
			name: "skill_read",
			detail: '【skill·rp-scene-analysis】 {"name":"rp-scene-analysis","content":"# 演前心理推演"}',
		},
		{
			kind: "tool_end",
			name: "read",
			detail: "--- uid: 35 title: 状态栏 constant: true ---",
		},
		{ kind: "tool_start", name: "read", detail: "查阅 lore/card/missing.md" },
		{ kind: "tool_end", name: "read", detail: '{"error":"文件不存在"}', isError: true },
		{ kind: "note", name: "stage", detail: "记账完成" },
	]);
	assert.equal(paired.length, 4);
	assert.deepEqual(paired[0], {
		kind: "call",
		name: "skill_read",
		detail: "查阅技能「rp-scene-analysis」",
		status: "done",
	});
	assert.deepEqual(paired[1], {
		kind: "call",
		name: "read",
		detail: "查阅 lore/card/030-状态栏.md",
		status: "done",
	});
	assert.deepEqual(paired[2], {
		kind: "call",
		name: "read",
		detail: "查阅 lore/card/missing.md",
		status: "error",
		errorDetail: "文件不存在",
	});
	assert.deepEqual(paired[3], { kind: "note", detail: "记账完成", name: "stage" });
});

test("splitRoleplayTimeline：筹备期交错平铺 → draft=true 出现即切入正文轨；历史章与旧消息兼容", () => {
	// 1. 流式筹备期（尚无 draft=true）
	const prepping: TurnSegment[] = [
		{ kind: "text", text: "步骤一/二：理解角色言行与场面落点。" },
		{ kind: "tool", activities: [call("skill_read"), done("skill_read")] },
	];
	const livePrep = splitRoleplayTimeline(prepping, { live: true });
	assert.equal(livePrep.hasProse, false);
	assert.equal(livePrep.prepSegs.length, 2);
	assert.equal(livePrep.proseSegs.length, 0);

	// 2. stage_perform 流出 draft=true 正式正文后，幕后备忘与正文严格分轨
	const performing: TurnSegment[] = [
		...prepping,
		{ kind: "text", text: "烛火微晃，冷鹰抬眸看向案前。", draft: true },
	];
	const liveProse = splitRoleplayTimeline(performing, { live: true });
	assert.equal(liveProse.hasProse, true);
	assert.equal(liveProse.prepSegs.length, 2);
	assert.equal(liveProse.proseSegs.length, 1);
	assert.equal(liveProse.proseSegs[0]?.text, "烛火微晃，冷鹰抬眸看向案前。");

	// 3. StoryPane 历史章 prepOnly 仅保留幕后筹备（含非 draft 备忘），剔除正文段
	const prepOnly = splitRoleplayTimeline(performing, { live: false, prepOnly: true });
	assert.equal(prepOnly.prepSegs.length, 2);
	assert.equal(prepOnly.proseSegs.length, 0);

	// 4. 旧历史无 draft 标记的扮演消息向下兼容：text 归正文，非 text 归过程
	const legacy: TurnSegment[] = [
		{ kind: "thinking", text: "旧思考" },
		{ kind: "text", text: "旧正文" },
	];
	const legacySplit = splitRoleplayTimeline(legacy, { live: false });
	assert.equal(legacySplit.hasProse, true);
	assert.equal(legacySplit.prepSegs.length, 1);
	assert.equal(legacySplit.proseSegs[0]?.text, "旧正文");
});
