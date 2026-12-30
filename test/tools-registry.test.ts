import assert from "node:assert/strict";
import { test } from "node:test";

import { runUnifiedStageTool, unifiedStageTools, type UnifiedStageDeps } from "../src/tools/adapters/stage.ts";
import { intArg, strArg } from "../src/tools/registry.ts";

const stageDeps = (over: Partial<UnifiedStageDeps> = {}): UnifiedStageDeps => ({
	searchMemory: async () => [{ text: "北境骨誓：以骨为契的古俗。", meta: { title: "旧事" } }],
	...over,
});

// ---------------- 地基：注册表工具函数 ----------------

test("registry：strArg/intArg 吃住模型的脏参数", () => {
	assert.equal(strArg({ q: "  x  " }, "q"), "x");
	assert.equal(strArg({ q: 5 }, "q"), "", "非字符串按空串（模型偶尔传 number/null）");
	assert.equal(strArg({}, "q"), "");
	assert.equal(intArg({}, "n", 5, 1, 20), 5);
	assert.equal(intArg({ n: "7" }, "n", 5, 1, 20), 7, "字符串数字要收");
	assert.equal(intArg({ n: 7.9 }, "n", 5, 1, 20), 7, "截断而非四舍五入");
	assert.equal(intArg({ n: -3 }, "n", 5, 1, 20), 1);
	assert.equal(intArg({ n: Number.NaN }, "n", 5, 1, 20), 5);
});

// ---------------- 台上适配器 ----------------

test("stage 适配器：装配纯数据 schema（零 typebox），未知工具名回 null 让调用方回落", async () => {
	const [tool] = unifiedStageTools("中文");
	assert.equal(tool.name, "memory_search");
	assert.equal((tool.parameters as { type: string }).type, "object");
	assert.ok(tool.description.length > 20);
	// 裸 JSON Schema：不带 typebox 的 Kind symbol
	assert.equal(Object.getOwnPropertySymbols(tool.parameters).length, 0);

	// 不属统一层的工具名回落旧派发（world_state_get 仍在 stage/tools.ts）
	assert.equal(await runUnifiedStageTool(stageDeps(), "world_state_get", {}, "中文"), null);
	const hit = await runUnifiedStageTool(stageDeps(), "memory_search", { query: "骨誓" }, "中文");
	assert.match(String(hit?.text), /北境骨誓/);
});

test("D-T1 红线：src/tools/ 不得依赖 typebox（破了就失去离线单测能力）", async () => {
	const { readFileSync, readdirSync } = await import("node:fs");
	const { join } = await import("node:path");
	const roots = ["src/tools", "src/tools/adapters"];
	for (const root of roots) {
		for (const f of readdirSync(root).filter((n) => n.endsWith(".ts"))) {
			const src = readFileSync(join(root, f), "utf8");
			assert.doesNotMatch(src, /from\s+["']typebox/, `${root}/${f} 不得 import typebox`);
		}
	}
});

test("依赖缺失的工具不上清单（仅注册实际注入依赖的工具）", () => {
	const readOnly = unifiedStageTools("中文", stageDeps()).map((t) => t.name);
	assert.deepEqual(readOnly, ["memory_search"]);

	const full = unifiedStageTools(
		"中文",
		stageDeps({
			loadPanels: () => ({}),
			writePanel: () => ({ ok: true, created: true, reopened: false, activeCount: 1, overLimit: false }),
			closePanel: () => ({ ok: true }),
			loadWorldline: () => ({ saves: [] }) as never,
			storeSave: () => null,
		}),
	)
		.map((t) => t.name)
		.sort();
	assert.deepEqual(full, [
		"memory_search",
		"panel_close",
		"panel_read",
		"panel_write",
		"worldline_list",
		"worldline_store",
	]);
});

test("toggleDisabledLore：重复停用不产生重复项", async () => {
	const { toggleDisabledLore } = await import("../src/lorebook.ts");
	assert.deepEqual(toggleDisabledLore([], ["a"], false), ["a"]);
	assert.deepEqual(toggleDisabledLore(["a"], ["a"], false), ["a"]);
	assert.deepEqual(toggleDisabledLore(["a", "b"], ["a"], true), ["b"]);
	assert.deepEqual(toggleDisabledLore(undefined, ["x"], false), ["x"]);
	assert.deepEqual(toggleDisabledLore(["a"], ["不存在"], true), ["a"]);
});
