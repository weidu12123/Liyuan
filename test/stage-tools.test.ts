import assert from "node:assert/strict";
import { test } from "node:test";

import { runStageTool, stageTools, type StageToolDeps } from "../src/stage/tools.ts";
import { applyPatch, defaultState, formatState } from "../src/state.ts";
import type { WorldState } from "../src/types.ts";

const makeDeps = (over: Partial<StageToolDeps> = {}): StageToolDeps => ({
	searchMemory: async () => [],
	getState: () => defaultState(),
	formatState,
	...over,
});

test("工具清单：基础读侧工具为 memory_search 与 world_state_get；schema 合法", () => {
	const tools = stageTools("中文", makeDeps());
	assert.deepEqual(
		tools.map((t) => t.name).sort(),
		["memory_search", "world_state_get"],
	);
	for (const t of tools) {
		assert.ok(t.description.length > 20, `${t.name} 要有像样的描述`);
		assert.equal((t.parameters as { type: string }).type, "object");
	}
	const enTools = stageTools("English", makeDeps());
	assert.ok(!enTools.some((t) => t.description.includes("English")));
	assert.ok(enTools.some((t) => t.description.includes("原文")));
});

test("memory_search：命中带来源标签；无命中禁止臆造", async () => {
	const hit = await runStageTool(
		makeDeps({
			searchMemory: async () => [
				{ text: "第三日，她在溪桥头还了怀表。", meta: { title: "第 12 轮" } },
				{ text: "怀表是师父的遗物。", meta: { fileName: "设定稿.md" } },
			],
		}),
		"memory_search",
		{ query: "怀表" },
	);
	assert.ok(hit.text.includes("〔第 12 轮〕"));
	assert.ok(hit.text.includes("〔设定稿.md〕"));
	assert.ok(hit.activity?.includes("2 条"));

	const miss = await runStageTool(makeDeps(), "memory_search", { query: "陈年旧事" });
	assert.ok(miss.text.includes("不要臆造"), "无命中必须挡住臆造");
	assert.ok(miss.text.includes("模糊化处理"), "给出可用的叙事出路");
});

test("world_state_get：给人读的格式 + RAW JSON（模型两种都能用）", async () => {
	const state: WorldState = {
		...defaultState(),
		time: "戌时",
		location: "溪桥",
		characters: { 云澜: { affinity: 6, status: "手臂有伤", notes: "" } },
		inventory: ["黄铜怀表（云澜持有）"],
	};
	const r = await runStageTool(makeDeps({ getState: () => state }), "world_state_get", {});
	assert.ok(r.text.includes("时间：戌时"));
	assert.ok(r.text.includes("云澜：好感 6"));
	const raw = JSON.parse(r.text.slice(r.text.indexOf("RAW:\n") + 5));
	assert.equal(raw.location, "溪桥");
	assert.deepEqual(raw.inventory, ["黄铜怀表（云澜持有）"]);
	assert.equal(r.activity, "查账本");
});

test("工具容错：检索抛错/缺参/未知工具都返回可读文本，不抛不中断本拍", async () => {
	const memBoom = await runStageTool(
		makeDeps({
			searchMemory: async () => {
				throw new Error("向量库离线");
			},
		}),
		"memory_search",
		{ query: "任意" },
	);
	assert.ok(memBoom.text.includes("向量库离线"));
	assert.ok(memBoom.text.includes("继续写"), "失败也要告诉模型怎么往下走");

	assert.ok((await runStageTool(makeDeps(), "memory_search", { query: "   " })).text.includes("缺少 query"));

	const unknown = await runStageTool(makeDeps(), "world_state_update", { patch: {} });
	assert.ok(unknown.text.includes("未知工具"), "写入类工具名要被明确拒绝");
	assert.ok(unknown.text.includes("memory_search"), "并告知可用清单");
});

test("Issue #18：注入 updateState 后暴露 world_state_update，支持顶层与 patch 包装修改标准字段及 mvu_patch", async () => {
	let state: WorldState = {
		...defaultState(),
		time: "午后",
		mvu: { 任务栏: { 初入罗玛利亚: { 状态: ["进行中", "任务状态"] } } },
	};
	const deps = makeDeps({
		getState: () => state,
		updateState: (patch) => {
			const r = applyPatch(state, patch);
			state = r.state;
			return r;
		},
	});
	const tools = stageTools("中文", deps);
	assert.ok(tools.some((x) => x.name === "world_state_update"), "注入 updateState 后应出现 world_state_update");

	// 直接传顶层 mvu_patch + location
	const r1 = await runStageTool(deps, "world_state_update", {
		location: "冒险者公会",
		mvu_patch: { "任务栏.初入罗玛利亚.状态": "已完成" },
	});
	assert.equal(r1.isError, false);
	assert.equal(state.location, "冒险者公会");
	assert.deepEqual((state.mvu as any).任务栏.初入罗玛利亚.状态, ["已完成", "任务状态"]);

	// 兼容模型把字段包在 patch 里
	const r2 = await runStageTool(deps, "world_state_update", {
		patch: { time: "傍晚" },
	});
	assert.equal(r2.isError, false);
	assert.equal(state.time, "傍晚");
});
