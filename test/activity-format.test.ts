import assert from "node:assert/strict";
import { test } from "node:test";

import {
	classifyToolActivity,
	formatToolStartDetail,
	looksLikeRawArgs,
	summarizeToolResultDetail,
	toolStartDetail,
} from "../src/activity-format.ts";

test("lorebook_write：标题+正文摘要成人话", () => {
	const d = formatToolStartDetail("lorebook_write", {
		comment: "文案",
		content: "世家侧近侍。外冷内谨，与主角有旧识未揭。",
	});
	assert.match(d, /写入设定「文案」/);
	assert.match(d, /世家侧近侍/);
	assert.ok(!d.includes("{"));
});

test("lorebook_search / lorebook_read / lorebook_list / skill_read / ask_director / panel_write", () => {
	assert.equal(formatToolStartDetail("lorebook_search", { query: "望月城" }), "检索设定：望月城");
	assert.equal(formatToolStartDetail("lorebook_read", { comment: "青梧人物志" }), "查阅设定「青梧人物志」");
	assert.equal(formatToolStartDetail("lorebook_list", {}), "浏览世界书目录");
	assert.equal(formatToolStartDetail("skill_read", { name: "preset-authoring" }), "查阅技能「preset-authoring」");
	assert.match(formatToolStartDetail("ask_director", { question: "今晚怎么试墨？" }), /试墨/);
	assert.match(formatToolStartDetail("panel_write", { name: "关系图", kind: "svg" }), /关系图/);
});

test("project_control / memory_* / draft_* / screenshot 全套人类可读摘要且不泄裸 JSON", () => {
	assert.equal(
		formatToolStartDetail("project_control", { action: "discover", query: "preset" }),
		"检索项目控制接口：preset",
	);
	assert.equal(
		formatToolStartDetail("project_control", { action: "call", method: "GET", path: "/api/rules" }),
		"控制请求：GET /api/rules",
	);
	assert.equal(formatToolStartDetail("memory_search", { query: "断伞来历" }), "回溯记忆：断伞来历");
	assert.equal(formatToolStartDetail("memory_read", { id: "mem-01" }), "查阅记忆「mem-01」");
	assert.equal(formatToolStartDetail("memory_write", { summary: "客栈后院暗道" }), "记录记忆：客栈后院暗道");
	assert.equal(formatToolStartDetail("memory_delete", { id: "mem-02" }), "删除记忆「mem-02」");
	assert.equal(formatToolStartDetail("draft_write", { content: "雨越下越大。" }), "起草本拍正文");
	assert.equal(formatToolStartDetail("draft_seal", {}), "封笔定稿");
	assert.equal(formatToolStartDetail("previous_draft_read", {}), "回看上一拍稿件");
	assert.equal(formatToolStartDetail("screenshot", { target: "story" }), "截取画面：story");

	for (const d of [
		formatToolStartDetail("project_control", { action: "call", method: "POST", path: "/api/config", body: { a: 1 } }),
		formatToolStartDetail("memory_search", { query: "火盆" }),
		formatToolStartDetail("draft_edit", { oldText: "旧", newText: "新" }),
	]) {
		assert.ok(!looksLikeRawArgs(d), `不应泄出裸 JSON：${d}`);
	}
});

test("world_state_update", () => {
	assert.match(formatToolStartDetail("world_state_update", { patch: { time: "戌时", location: "御书房" } }), /记账：time、location/);
});

test("不甩 JSON：toolStartDetail 对空对象返回空", () => {
	assert.equal(toolStartDetail("unknown_tool", { foo: 1, bar: 2 }), "");
	assert.equal(toolStartDetail("lorebook_search", {}), "检索世界书");
});

test("summarizeToolResultDetail：抽取首段文本并压缩空白与截断", () => {
	assert.equal(
		summarizeToolResultDetail({ content: [{ type: "text", text: "第一行  \n  第二行" }] }),
		"第一行 第二行",
	);
	const longText = "甲".repeat(320);
	const clipped = summarizeToolResultDetail({ content: [{ type: "text", text: longText }] }, 80);
	assert.equal(clipped.length, 81);
	assert.ok(clipped.endsWith("…"));
});

test("classifyToolActivity：稳定映射工具大类", () => {
	assert.equal(classifyToolActivity("read"), "read");
	assert.equal(classifyToolActivity("json_query"), "read");
	assert.equal(classifyToolActivity("lorebook_search"), "search");
	assert.equal(classifyToolActivity("memory_search"), "search");
	assert.equal(classifyToolActivity("write"), "write");
	assert.equal(classifyToolActivity("draft_seal"), "write");
	assert.equal(classifyToolActivity("edit"), "edit");
	assert.equal(classifyToolActivity("world_state_update"), "edit");
	assert.equal(classifyToolActivity("bash"), "commands");
	assert.equal(classifyToolActivity("project_control"), "control");
	assert.equal(classifyToolActivity("ask_director"), "questions");
	assert.equal(classifyToolActivity("show_image"), "media");
	assert.equal(classifyToolActivity("custom_plugin_tool"), "tools");
});

test("looksLikeRawArgs", () => {
	assert.equal(looksLikeRawArgs('{"query":"x"}'), true);
	assert.equal(looksLikeRawArgs("检索设定：望月城"), false);
});
