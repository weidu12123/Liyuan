import assert from "node:assert/strict";
import { test } from "node:test";

import {
	applyDraftOps,
	DRAFT_DOC_TYPE,
	DRAFT_OP_TYPE,
	parseDraftOp,
} from "../src/draft.ts";

const user = (text: string) => ({ role: "user", content: text });
const asst = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const op = (oldStr: string, newStr: string) => ({
	role: "custom",
	customType: DRAFT_OP_TYPE,
	content: JSON.stringify({ old: oldStr, new: newStr }),
});
const doc = (text: string) => ({ role: "custom", customType: DRAFT_DOC_TYPE, content: text });

test("applyDraftOps：补丁应用到前方最近的含 old 消息，补丁条目从流中移除", () => {
	const msgs = [user("开始"), asst("他像是在掂量这两个字的分量。"), op("像是在掂量", "慢慢咂摸")];
	const { messages: out, applied } = applyDraftOps(msgs);
	assert.equal(applied, 1);
	assert.equal(out.length, 2, "补丁条目应被移除");
	assert.ok(JSON.stringify(out[1]).includes("慢慢咂摸"));
	assert.ok(!JSON.stringify(out[1]).includes("像是在掂量"));
});

test("applyDraftOps：多补丁按序生效；找不到 old 的补丁静默跳过；原数组不被改", () => {
	const msgs = [user("开始"), asst("第一句。第二句。"), op("第一句", "头一句"), op("不存在的", "X"), op("第二句", "次一句")];
	const before = JSON.stringify(msgs[1]);
	const { messages: out, applied } = applyDraftOps(msgs);
	assert.equal(applied, 2);
	const text = JSON.stringify(out[1]);
	assert.ok(text.includes("头一句") && text.includes("次一句"));
	assert.equal(JSON.stringify(msgs[1]), before, "非破坏：原消息不被改");
});

test("applyDraftOps：string content 形态与跨消息定位（改最近一条，而非更早的）", () => {
	const msgs = [
		user("开始"),
		{ role: "assistant", content: "同一句话出现。" },
		asst("同一句话出现。后写的这条。"),
		op("同一句话出现。", "被替换了。"),
	];
	const { messages: out } = applyDraftOps(msgs);
	assert.equal((out[1] as { content: string }).content, "同一句话出现。", "更早的消息不动");
	assert.ok(JSON.stringify(out[2]).includes("被替换了。后写的这条。"), "改的是最近一条");
});

test("parseDraftOp：合法 JSON 才认；old 必须非空", () => {
	assert.deepEqual(parseDraftOp(JSON.stringify({ old: "a", new: "b" })), { old: "a", new: "b" });
	assert.equal(parseDraftOp(JSON.stringify({ old: "", new: "b" })), null);
	assert.equal(parseDraftOp("not json"), null);
	assert.equal(parseDraftOp(42), null);
});

test("稿纸工件（v2）：补丁作用于 rp-draft", () => {
	const msgs = [
		user("开始"),
		{ role: "assistant", content: [{ type: "text", text: "台侧旁白：先落稿。" }] },
		doc("正文第一版。他像是很紧张。\n\n<state1>x</state1>"),
		op("像是很紧张", "手心沁着汗"),
	];
	const { messages: out } = applyDraftOps(msgs);
	const draftMsg = out.find((m) => (m as { customType?: string }).customType === DRAFT_DOC_TYPE);
	assert.ok(String((draftMsg as { content: string }).content).includes("手心沁着汗"), "补丁应作用于稿纸工件");
});

// ---------------- M2：append 补丁形态 ----------------

test("append 补丁：parseDraftOp 认 {append}；applyDraftOps 补到最近目标消息末尾", () => {
	assert.deepEqual(parseDraftOp(JSON.stringify({ append: "<state1>状态栏</state1>" })), {
		append: "<state1>状态栏</state1>",
	});
	assert.equal(parseDraftOp(JSON.stringify({ append: "   " })), null, "空白 append 不认");

	const appendOp = { role: "custom", customType: DRAFT_OP_TYPE, content: JSON.stringify({ append: "<state1>补上的状态栏</state1>" }) };
	const { messages, applied } = applyDraftOps([user("开演"), asst("正文一段。"), appendOp]);
	assert.equal(applied, 1);
	assert.equal(messages.length, 2, "补丁条目出流");
	const text = (messages[1].content as Array<{ text: string }>)[0].text;
	assert.ok(text.endsWith("<state1>补上的状态栏</state1>"));
	assert.ok(text.startsWith("正文一段。"), "原文保留在前");

	// string content 形态同样可追加
	const r2 = applyDraftOps([{ role: "assistant", content: "散文本。" }, appendOp]);
	assert.equal(r2.messages[0].content, "散文本。\n\n<state1>补上的状态栏</state1>");
});

test("applyDraftOps：新文本里的 $ 序列按字面代入（string 与 parts 两种形态）", () => {
	// 回归 8/27：`.replace(op.old, op.new)` 会把 op.new 里的 `$&`（命中文本）/`$``（前文）
	// 当替换模式展开——正文含代码片段时真会踩到。同族于 frameDoc 注入那刀。
	const payload = "$&-$`-$$";
	// string content 分支（assistant 直接给字符串）
	const a = applyDraftOps([user("开始"), { role: "assistant", content: "甲X乙" }, op("X", payload)]);
	assert.equal(a.applied, 1);
	assert.equal((a.messages[1] as { content: string }).content, `甲${payload}乙`);
	// parts 分支
	const b = applyDraftOps([user("开始"), asst("丙X丁"), op("X", payload)]);
	assert.equal(b.applied, 1);
	const parts = (b.messages[1] as { content: Array<{ text: string }> }).content;
	assert.equal(parts[0]!.text, `丙${payload}丁`);
});


