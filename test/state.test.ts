import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { applyPatch, canonicalizeCharacterKeys, defaultState, formatState, loadState, saveState } from "../src/state.ts";

test("补丁：时间地点替换、角色合并、好感钳制", () => {
	let s = defaultState();
	let r = applyPatch(s, { time: "黄昏", location: "林间小屋", characters: { Alice: { affinity: 150, status: "警惕" } } });
	assert.equal(r.warnings.length, 0);
	s = r.state;
	assert.equal(s.time, "黄昏");
	assert.equal(s.characters["Alice"].affinity, 100, "好感应钳制到 100");

	r = applyPatch(s, { characters: { Alice: { status: "放松" } } });
	s = r.state;
	assert.equal(s.characters["Alice"].affinity, 100, "部分更新应保留旧字段");
	assert.equal(s.characters["Alice"].status, "放松");
});

test("补丁：null 删除角色与 flag", () => {
	let s = defaultState();
	s = applyPatch(s, { characters: { Bob: { affinity: 5 } }, flags: { 天气: "暴雨" } }).state;
	s = applyPatch(s, { characters: { Bob: null }, flags: { 天气: null } }).state;
	assert.equal(Object.keys(s.characters).length, 0);
	assert.equal(Object.keys(s.flags).length, 0);
});

test("补丁：数组整体替换、未知键告警", () => {
	let s = defaultState();
	s = applyPatch(s, { inventory: ["猎刀", "草药"] }).state;
	const r = applyPatch(s, { inventory: ["草药"], hp: 100 });
	assert.deepEqual(r.state.inventory, ["草药"]);
	assert.equal(r.warnings.length, 1);
	assert.ok(r.warnings[0].includes("hp"));
});

test("持久化 roundtrip 与缺失文件回退", () => {
	const dir = mkdtempSync(join(tmpdir(), "rp-state-"));
	try {
		const file = join(dir, "deep", "s.json");
		assert.deepEqual(loadState(file), defaultState(), "缺失文件应回退默认");
		const s = applyPatch(defaultState(), { time: "午夜", plot_threads: ["寻找失踪的商队"] }).state;
		saveState(file, s);
		assert.deepEqual(loadState(file), s);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("角色键归一化：大小写/空白变体归到已知名", () => {
	const patch = {
		time: "清晨",
		characters: {
			"alice ": { affinity: 20 },
			ALICE: { status: "警觉" },
			新角色: { affinity: 5 },
		},
	};
	const out = canonicalizeCharacterKeys(patch, ["Alice", "旅人"]);
	const chars = out.characters as Record<string, { affinity?: number; status?: string }>;
	assert.deepEqual(Object.keys(chars).sort(), ["Alice", "新角色"], "变体应合并到规范名，未知名保留");
	assert.equal(chars["Alice"].affinity, 20, "撞名浅合并应保留先写字段");
	assert.equal(chars["Alice"].status, "警觉");
	assert.equal((out as { time?: string }).time, "清晨", "非 characters 字段原样透传");
});

test("角色键归一化：无 characters 时原样返回", () => {
	const patch = { time: "午夜" };
	assert.deepEqual(canonicalizeCharacterKeys(patch, ["Alice"]), patch);
});

test("注入格式化", () => {
	const s = applyPatch(defaultState(), {
		time: "清晨",
		characters: { Alice: { affinity: 30, status: "守夜后疲惫" } },
		inventory: ["药茶"],
	}).state;
	const text = formatState(s);
	assert.ok(text.includes("清晨"));
	assert.ok(text.includes("Alice"));
	assert.ok(text.includes("药茶"));
	assert.ok(formatState(defaultState()).includes("尚无记录"));
});

test("inventory/plot_threads：非字符串元素不静默丢弃——warnings 说明期望形态", () => {
	// 实弹里模型传 [{name,数量}] 被 filter 掉后仍回报「成功」，只能反复试错（M-B S5）
	const r = applyPatch(defaultState(), { inventory: [{ name: "补气丹", 数量: 1 }, "草药"] } as never);
	assert.deepEqual(r.state.inventory, ["草药"], "字符串元素照常保留");
	assert.equal(r.warnings.length, 1);
	assert.match(r.warnings[0], /1 项不是字符串已丢弃/);
	assert.match(r.warnings[0], /补气丹/, "回显被丢的原值");
	assert.match(r.warnings[0], /字符串数组/, "说明期望形态");
});

test("inventory：全字符串数组不产生警告（不误报）", () => {
	const r = applyPatch(defaultState(), { inventory: ["猎刀", "草药"] });
	assert.deepEqual(r.warnings, []);
});

test("panelData 随账本往返不丢（applyPatch / 存盘读回）", () => {
	const s0 = { ...defaultState(), panelData: { 队伍: { 体力: 8, 补给: { 干粮: 3 } } } };

	// applyPatch 只改它认识的字段，面板数据整份带过去（structuredClone，与 mvu 同理）
	const r = applyPatch(s0, { location: "北岭" });
	assert.equal(r.warnings.length, 0);
	assert.deepEqual(r.state.panelData, { 队伍: { 体力: 8, 补给: { 干粮: 3 } } });
	// 深拷贝：改新的不影响旧的
	r.state.panelData!.队伍.体力 = 1;
	assert.equal(s0.panelData.队伍.体力, 8);

	// 存盘读回
	const dir = mkdtempSync(join(tmpdir(), "liyuan-paneldata-"));
	try {
		const f = join(dir, "state.json");
		saveState(f, s0);
		assert.deepEqual(loadState(f).panelData, s0.panelData);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// 用户/前端直接 patch 这个字段不被接受（它由 panel_write 声明、由场记推进）
	const rejected = applyPatch(defaultState(), { panelData: { 队伍: { 体力: 1 } } });
	assert.ok(rejected.warnings.some((w) => w.includes("未知字段")));
	assert.equal(rejected.state.panelData, undefined);
});

test("Issue #18：applyPatch 支持 mvu_patch / mvu_delete / mvu / panel_vars 且保留 MVU 二元组说明", () => {
	const s0 = {
		...defaultState(),
		mvu: {
			任务栏: {
				初入罗玛利亚: {
					伪装名: ["进城补给", "对外伪装名称"],
					状态: ["进行中", "进行中/已完成/已失败"],
				},
				临时委托: { 状态: "待接取" },
			},
			好感: { 蒂娅: [45, "0~100"] },
		},
	};

	const r1 = applyPatch(s0, {
		mvu_patch: {
			"任务栏.初入罗玛利亚.状态": "已完成",
			"好感.蒂娅": 60,
		},
		mvu_delete: ["任务栏.临时委托", "任务栏.不存在的键"],
		panel_vars: { 冒险笔记: { "冒险者等级": "白银级" } },
	});
	assert.deepEqual((r1.state.mvu as any).任务栏.初入罗玛利亚.状态, ["已完成", "进行中/已完成/已失败"]);
	assert.deepEqual((r1.state.mvu as any).好感.蒂娅, [60, "0~100"]);
	assert.equal("临时委托" in (r1.state.mvu as any).任务栏, false);
	assert.equal(r1.state.panelData?.冒险笔记?.冒险者等级, "白银级");
	assert.ok(r1.applied.some((a) => a.includes("mvu.任务栏.初入罗玛利亚.状态")));
	assert.ok(r1.warnings.some((w) => w.includes("不存在的键")));

	// 整树 mvu 写回（兼容 EJS 模板变量同步）
	const r2 = applyPatch(defaultState(), { mvu: { 金币: 500 } });
	assert.deepEqual(r2.state.mvu, { 金币: 500 });
	assert.equal(r2.warnings.length, 0);
});
