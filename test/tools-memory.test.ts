/**
 * 向量语义检索工具（memory_search）单测。
 * V3 架构下项目明文笔记（memory/*.md）改由原生文件工具读写，memoryTools 仅保留 memory_search。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { memorySearch, memoryTools, type MemoryDeps } from "../src/tools/memory.ts";
import { toolsFor, type ToolContext } from "../src/tools/registry.ts";

const stageCtx: ToolContext = { surface: "stage", language: "中文" };
const extensionCtx: ToolContext = { surface: "extension", language: "中文" };

const deps = (over: Partial<MemoryDeps> = {}): MemoryDeps => ({
	searchMemory: async () => [],
	...over,
});

test("记忆工具仅保留 memory_search，两面共用一份实现", () => {
	assert.deepEqual(memoryTools.map((t) => t.name), ["memory_search"]);
	assert.deepEqual([...memorySearch.surfaces].sort(), ["extension", "stage"]);
	assert.deepEqual(toolsFor(memoryTools, "extension").map((t) => t.name), ["memory_search"]);
	assert.deepEqual(toolsFor(memoryTools, "stage").map((t) => t.name), ["memory_search"]);
});

test("跨 surface 一致性：同样的命中，正文逐字相同（差异只在无命中话术）", async () => {
	const d = deps({
		searchMemory: async () => [
			{ text: "青梧在黑渊封印了魔尊。", meta: { title: "旧事" } },
			{ text: "玉佩碎成两半。", meta: { source: "archive" } },
		],
	});
	const s = await memorySearch.run({ query: "青梧" }, d, stageCtx);
	const a = await memorySearch.run({ query: "青梧" }, d, extensionCtx);
	assert.equal(s.text, a.text);
	assert.equal(s.text, "1. 〔旧事〕\n青梧在黑渊封印了魔尊。\n\n2. 〔archive〕\n玉佩碎成两半。");
	assert.equal(s.activity, a.activity);
});

test("跨 surface 差异：台上禁臆造给出路，助手报诊断口径", async () => {
	const s = await memorySearch.run({ query: "无此事" }, deps(), stageCtx);
	const a = await memorySearch.run({ query: "无此事" }, deps(), extensionCtx);
	assert.match(s.text, /不要臆造/);
	assert.match(s.text, /模糊化处理/);
	assert.match(a.text, /未启用|尚未入库/);
	assert.doesNotMatch(a.text, /模糊化处理/);
});

test("容错契约：检索抛错/缺参都回可读文本，不抛", async () => {
	const boom = deps({
		searchMemory: async () => {
			throw new Error("向量索引损坏");
		},
	});
	const s = await memorySearch.run({ query: "x" }, boom, stageCtx);
	assert.match(s.text, /向量索引损坏/);
	assert.match(s.text, /继续写/);
	assert.match((await memorySearch.run({}, deps(), stageCtx)).text, /缺少 query/);
});

test("作用域不经模型：schema 不得出现 scope/sessionId/card 参数", () => {
	for (const spec of memoryTools) {
		for (const ctx of [stageCtx, extensionCtx]) {
			const props = (spec.parameters(ctx) as { properties?: Record<string, unknown> }).properties ?? {};
			for (const banned of ["scope", "sessionId", "session_id", "card"]) {
				assert.ok(!(banned in props), `${spec.name} 不得暴露 ${banned}`);
			}
		}
	}
	const searchProps = (memorySearch.parameters(stageCtx) as { properties: Record<string, unknown> }).properties;
	assert.deepEqual(Object.keys(searchProps), ["query"]);
});
