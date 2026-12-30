import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { discoverControlCatalog } from "../server/inprocess-api.ts";
import { compileStPresetFile, patchStPresetFileToggles } from "../server/rest-workspace.ts";
import { inspectJsonFile } from "../src/json-explorer.ts";
import { createJsonQueryKernelTool } from "../src/kernel/json-query-tool.ts";
import {
	assemble,
	assembleRpPreset,
	assembleStPreset,
	compileStPresetPreview,
	isStPresetRaw,
	rpEntries,
	stEntries,
	type RpPreset,
} from "../src/preset-assemble.ts";

/** 一份最小酒馆预设：覆盖 marker 归位、开关权威源、跨块变量、深度注入、缺失定义 */
const stPreset: Record<string, unknown> = {
	prompts: [
		{ identifier: "vars", name: "变量组", role: "system", content: "{{setvar::风格::白描}}{{setvar::关掉的::不该出现}}" },
		{ identifier: "note", name: "纯注释", role: "system", content: "{{// 这块只有注释}}" },
		{ identifier: "style", name: "文风", role: "system", content: "文风：{{getvar::风格}}；主角 {{char}}。" },
		{ identifier: "worldInfoBefore", name: "World Info (before)", marker: true },
		{ identifier: "charDescription", name: "Char Description", marker: true },
		{ identifier: "scenario", name: "Scenario", marker: true },
		{ identifier: "chatHistory", name: "Chat History", marker: true },
		{ identifier: "tail", name: "末端块", role: "system", content: "末端：保持节奏。" },
		{ identifier: "echo", name: "复述", role: "user", content: "用户刚说：{{lastusermessage}}" },
		{
			identifier: "deepA",
			name: "深注A",
			role: "system",
			content: "深度提醒 A",
			injection_position: 1,
			injection_depth: 4,
			injection_order: 100,
		},
		{
			identifier: "deepB",
			name: "深注B",
			role: "system",
			content: "深度提醒 B",
			injection_position: 1,
			injection_depth: 1,
			injection_order: 100,
		},
		// prompts[].enabled=true 但 order 里关着：权威源是 order
		{ identifier: "offBlock", name: "被关块", role: "system", enabled: true, content: "{{setvar::关掉的::泄漏了}}关闭块正文" },
		// 压根不在 order 里：不参与
		{ identifier: "orphan", name: "游离块", role: "system", content: "游离正文" },
	],
	prompt_order: [
		{ character_id: 999, order: [{ identifier: "style", enabled: true }] },
		{
			character_id: 100001,
			order: [
				{ identifier: "vars", enabled: true },
				{ identifier: "note", enabled: true },
				{ identifier: "offBlock", enabled: false },
				{ identifier: "worldInfoBefore", enabled: true },
				{ identifier: "charDescription", enabled: true },
				{ identifier: "scenario", enabled: true },
				{ identifier: "style", enabled: true },
				{ identifier: "deepA", enabled: true },
				{ identifier: "deepB", enabled: true },
				{ identifier: "chatHistory", enabled: true },
				{ identifier: "tail", enabled: true },
				{ identifier: "echo", enabled: true },
				{ identifier: "ghost", enabled: true },
			],
		},
	],
};

const run = () =>
	assembleStPreset(stPreset, {
		charName: "青云",
		userName: "旅人",
		userText: "我推门进去。",
		materials: {
			worldInfoBefore: "【世界书·前】宗门林立。",
			charDescription: "【角色卡】青云，剑修。",
			// scenario 故意不给料
		},
	});

test("装配：marker 归位——材料按预设作者的位置入列，chatHistory 只切前后", () => {
	const r = run();
	const beforeIds = r.before.map((p) => p.id);
	const afterIds = r.after.map((p) => p.id);

	assert.deepEqual(beforeIds, ["worldInfoBefore", "charDescription", "style"]);
	assert.deepEqual(afterIds, ["tail", "echo"]);

	const wi = r.before.find((p) => p.id === "worldInfoBefore");
	assert.equal(wi?.source, "marker");
	assert.equal(wi?.text, "【世界书·前】宗门林立。");
	assert.ok(!r.before.some((p) => p.id === "chatHistory"), "chatHistory 只标位置，不产生片段");
});

test("装配：marker 无料不入列，但记进报告与 markers", () => {
	const r = run();
	assert.ok(!r.before.some((p) => p.id === "scenario"), "没给料的槽位不产出空片段");
	assert.deepEqual(
		r.markers.map((m) => [m.id, m.filled]),
		[
			["worldInfoBefore", true],
			["charDescription", true],
			["scenario", false],
			["chatHistory", true],
		],
	);
	assert.equal(r.report.find((i) => i.identifier === "scenario")?.action, "marker 无料");
});

test("装配：权威开关是 prompt_order，关闭块不求值（setvar 副作用不发生）", () => {
	const r = run();
	assert.ok(!r.report.some((i) => i.identifier === "orphan"), "不在 order 里的块根本不参与");
	assert.equal(r.report.find((i) => i.identifier === "offBlock")?.action, "关闭");
	assert.equal(r.vars.get("关掉的"), "不该出现", "关闭块的 setvar 不许覆盖启用块设的值");
});

test("装配：setvar 块自己零字被丢，值由后面的 getvar 在别处吐出来", () => {
	const r = run();
	assert.equal(r.report.find((i) => i.identifier === "vars")?.action, "零字");
	assert.equal(r.report.find((i) => i.identifier === "note")?.action, "零字");
	assert.equal(r.before.find((p) => p.id === "style")?.text, "文风：白描；主角 青云。");
});

test("装配：深度注入单列不入前后段，按 depth 再 order 稳定排序", () => {
	const r = run();
	assert.deepEqual(
		r.depth.map((p) => [p.id, p.depth]),
		[
			["deepB", 1],
			["deepA", 4],
		],
	);
	assert.ok(!r.before.some((p) => p.id === "deepA"), "深度注入不占相对定位");
	assert.ok(!r.after.some((p) => p.id === "deepA"));
});

test("装配：role 保真、缺失定义记账、lastusermessage 破口点名", () => {
	const r = run();
	assert.equal(r.after.find((p) => p.id === "echo")?.role, "user");
	assert.equal(r.report.find((i) => i.identifier === "ghost")?.action, "缺失定义");
	assert.deepEqual(r.usesLastUserMessage, ["echo"]);
	assert.equal(r.after.find((p) => p.id === "echo")?.text, "用户刚说：我推门进去。");
});

test("装配：无 prompt_order 时退回 prompts 原序", () => {
	const r = assembleStPreset({
		prompts: [
			{ identifier: "a", name: "A", role: "system", content: "甲" },
			{ identifier: "b", name: "B", role: "system", content: "乙", enabled: false },
		],
	});
	assert.deepEqual(r.before.map((p) => p.id), ["a"]);
	assert.equal(r.report.find((i) => i.identifier === "b")?.action, "关闭");
});

test("旧梨园格式：channel 二分补合成 chatHistory，marker 归位不可用", () => {
	const preset: RpPreset = {
		name: "旧格式",
		samplers: {},
		blocks: [
			{ id: "s1", name: "系统块", channel: "system", role: "system", content: "{{setvar::k::V}}系统正文", enabled: true },
			{ id: "s2", name: "关块", channel: "system", role: "system", content: "不该出现", enabled: false },
			{ id: "p1", name: "末端块", channel: "postHistory", role: "system", content: "末端 {{getvar::k}}", enabled: true },
			{ id: "p2", name: "深注", channel: "postHistory", role: "user", content: "深度", enabled: true, depth: 2 },
		],
	};
	const entries = rpEntries(preset);
	assert.ok(entries.some((e) => e.identifier === "chatHistory" && e.marker), "补一个合成 chatHistory 标位置");

	const r = assembleRpPreset(preset);
	assert.deepEqual(r.before.map((p) => p.id), ["s1"]);
	assert.deepEqual(r.after.map((p) => p.id), ["p1"]);
	assert.equal(r.after[0]?.text, "末端 V", "跨块变量表照样贯通");
	assert.deepEqual(r.depth.map((p) => [p.id, p.depth]), [["p2", 2]]);
	assert.ok(!r.markers.some((m) => m.id === "charDescription"), "旧格式没有真 marker 可归位");
});

test("旧梨园格式：全 system 通道也补末尾 chatHistory，after 为空", () => {
	const r = assembleRpPreset({
		name: "全前",
		samplers: {},
		blocks: [{ id: "s1", name: "块", channel: "system", role: "system", content: "正文", enabled: true }],
	});
	assert.deepEqual(r.before.map((p) => p.id), ["s1"]);
	assert.deepEqual(r.after, []);
});

test("装配：清单外宏原样保留并上报，不静默删作者的字", () => {
	const r = assemble(
		stEntries({
			prompts: [{ identifier: "a", name: "A", role: "system", content: "前{{noSuchMacro::x}}后" }],
		}),
	);
	assert.equal(r.before[0]?.text, "前{{noSuchMacro::x}}后");
	assert.deepEqual(r.unsupported, ["nosuchmacro"]);
});

test("compileStPresetPreview：含 EJS + 宏双向同步、末尾 assistant 预填剥离与附带正则摘要", async () => {
	const raw = {
		temperature: 1.1,
		top_p: 0.95,
		min_p: 0.05,
		prompts: [
			{ identifier: "init", name: "初始化", role: "system", content: "{{setvar::tone::清冷}}" },
			{ identifier: "main", name: "核心规则", role: "system", content: "基调：<%- getvar('tone') %>；角色 {{char}}。" },
			{ identifier: "off", name: "未启用模块", role: "system", content: "不应出现的内容" },
			{ identifier: "chatHistory", name: "Chat History", marker: true },
			{ identifier: "tail", name: "末端提醒", role: "system", content: "保持叙事节制。" },
			{ identifier: "prefill", name: "预填", role: "assistant", content: "好的，我明白了：" },
		],
		prompt_order: [
			{
				character_id: 100001,
				order: [
					{ identifier: "init", enabled: true },
					{ identifier: "main", enabled: true },
					{ identifier: "off", enabled: false },
					{ identifier: "chatHistory", enabled: true },
					{ identifier: "tail", enabled: true },
					{ identifier: "prefill", enabled: true },
				],
			},
		],
		extensions: {
			regex_scripts: [
				{
					id: "rx1",
					scriptName: "隐藏草稿",
					disabled: false,
					placement: [2],
					markdownOnly: true,
					promptOnly: false,
					findRegex: "<draft>[\\s\\S]*?</draft>",
					replaceString: "",
				},
			],
		},
	};
	assert.equal(isStPresetRaw(raw), true);
	const preview = await compileStPresetPreview(raw);
	assert.equal(preview.before.length, 1);
	assert.equal(preview.before[0]?.text, "基调：清冷；角色 {{char}}。");
	assert.equal(preview.after.length, 1);
	assert.equal(preview.after[0]?.id, "tail");
	assert.equal(preview.prefill.length, 1);
	assert.equal(preview.prefill[0]?.id, "prefill");
	assert.ok(preview.compiledText.includes("基调：清冷；角色 {{char}}。"));
	assert.ok(!preview.compiledText.includes("不应出现的内容"));
	assert.ok(!preview.compiledText.includes("好的，我明白了："), "末尾连续 assistant 预填应从编译净稿剥离");
	assert.equal(preview.samplers.temperature, 1.1);
	assert.equal(preview.samplers.min_p, 0.05);
	assert.equal(preview.regexScripts.length, 1);
	assert.equal(preview.regexScripts[0]?.name, "隐藏草稿");
	assert.equal(preview.stats.activeBlocks, 3);
	assert.equal(preview.stats.disabledBlocks, 1);
	assert.equal(preview.stats.emptyBlocks, 1);
});

test("单一事实源闭环：拨开关无损写回 prompt_order → 编译预览与 json_query(compile_preset) 同步生效", async () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-preset-compile-loop-"));
	try {
		const fp = join(dir, "sample.json");
		const original = {
			temperature: 0.9,
			customExtKeep: { version: 42 },
			prompts: [
				{ identifier: "a", name: "常驻块", role: "system", content: "常驻规则甲" },
				{ identifier: "b", name: "可选模块", role: "system", content: "可选风格乙" },
				{ identifier: "chatHistory", name: "Chat History", marker: true },
			],
			prompt_order: [
				{
					character_id: 100001,
					order: [
						{ identifier: "a", enabled: true },
						{ identifier: "b", enabled: false },
						{ identifier: "chatHistory", enabled: true },
					],
				},
			],
		};
		writeFileSync(fp, `${JSON.stringify(original, null, 2)}\n`, "utf8");

		// 1. inspect 自动识别酒馆预设
		const inspected = inspectJsonFile(fp);
		assert.equal(inspected.isStPreset, true);

		// 2. json_query(compile_preset) 初始不含关闭块 b
		const tool = createJsonQueryKernelTool({ cwd: dir });
		const r1 = await tool.execute("t1", { path: "sample.json", action: "compile_preset" });
		const text1 = r1.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		assert.ok(text1.includes("常驻规则甲"));
		assert.ok(!text1.includes("可选风格乙"));

		// 3. 拨开 b 开关，无损写回原 JSON
		const patched = await patchStPresetFileToggles(dir, fp, "sample.json", [{ id: "b", enabled: true }]);
		assert.equal(patched.ok, true);
		const diskJson = JSON.parse(readFileSync(fp, "utf8")) as Record<string, unknown>;
		assert.deepEqual(diskJson.customExtKeep, { version: 42 }, "未点名第三方字段必须原样保留");

		// 4. 再次调 compileStPresetFile 与 json_query(compile_preset) 立刻读到新开启的模块 b
		const recompiled = await compileStPresetFile(fp, "sample.json");
		assert.ok(String(recompiled.compiledText).includes("可选风格乙"));
		const r2 = await tool.execute("t2", { path: "sample.json", action: "compile_preset" });
		const text2 = r2.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		assert.ok(text2.includes("可选风格乙"), "json_query(compile_preset) 应直接反映刚拨好的开关");

		// 5. 按需读单块原文接口
		const single = await compileStPresetFile(fp, "sample.json", { blockId: "b" });
		assert.equal((single.block as { content?: string })?.content, "可选风格乙");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("json_query(compile_preset) 支持 includeDetails 展开开关目录与正则明细，且保留默认精简输出", async () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-preset-details-"));
	try {
		const fp = join(dir, "with-regex.json");
		writeFileSync(
			fp,
			JSON.stringify({
				temperature: 1.0,
				prompts: [
					{ identifier: "on1", name: "开启主规则", role: "system", content: "保持精炼叙述" },
					{ identifier: "off1", name: "已关备选块", role: "system", content: "绝不该进净稿" },
					{ identifier: "chatHistory", name: "Chat History", marker: true },
				],
				prompt_order: [
					{
						character_id: 100001,
						order: [
							{ identifier: "on1", enabled: true },
							{ identifier: "off1", enabled: false },
							{ identifier: "chatHistory", enabled: true },
						],
					},
				],
				extensions: {
					regex_scripts: [
						{
							id: "rx-1",
							scriptName: "去除思维标签",
							disabled: false,
							placement: [2],
							markdownOnly: true,
							promptOnly: false,
							findRegex: "/<think>[\\s\\S]*?<\\/think>/g",
							replaceString: "",
						},
					],
				},
			}),
			"utf8",
		);
		const tool = createJsonQueryKernelTool({ cwd: dir });

		// 默认精简模式：含净稿、正则名与作用域、提示 includeDetails，不倾倒完整开关清单与正则正文
		const rCompact = await tool.execute("d1", { path: "with-regex.json", action: "compile_preset" });
		const tCompact = rCompact.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		assert.ok(tCompact.includes("保持精炼叙述"));
		assert.ok(!tCompact.includes("绝不该进净稿"));
		assert.ok(tCompact.includes("去除思维标签"));
		assert.ok(tCompact.includes("includeDetails=true"));
		assert.ok(!tCompact.includes("[OFF] off1"));

		// includeDetails=true：附带完整开关目录（含关闭块 ID）与正则明细
		const rFull = await tool.execute("d2", { path: "with-regex.json", action: "compile_preset", includeDetails: true });
		const tFull = rFull.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		assert.ok(tFull.includes("[ON] on1"));
		assert.ok(tFull.includes("[OFF] off1"));
		assert.ok(tFull.includes("去除思维标签"));
		assert.ok(tFull.includes("<think>"));
		assert.ok(!tFull.includes("绝不该进净稿"), "即使 includeDetails=true 也不应把关闭块正文混入编译净稿");

		// charLimit=0 + includeDetails=true：仅返回开关目录与正则明细，不重复倾倒正文
		const rDetailsOnly = await tool.execute("d3", {
			path: "with-regex.json",
			action: "compile_preset",
			includeDetails: true,
			charLimit: 0,
		});
		const tDetailsOnly = rDetailsOnly.content.map((c) => ("text" in c ? c.text : "")).join("\n");
		assert.ok(tDetailsOnly.includes("[OFF] off1") && tDetailsOnly.includes("去除思维标签"));
		assert.ok(!tDetailsOnly.includes("保持精炼叙述"), "charLimit=0 应跳过正文，避免重复占上下文");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("提示词与控制面目录一致路由酒馆预设到 compile_preset，并保留原件检索与开关接口", () => {
	const sysZh = readFileSync(join(process.cwd(), "assets", "SYSTEM.md"), "utf8");
	const sysEn = readFileSync(join(process.cwd(), "assets", "SYSTEM.en.md"), "utf8");
	assert.ok(sysZh.includes('json_query(action="compile_preset")') && sysZh.includes("inspect"));
	assert.ok(sysEn.includes('json_query(action="compile_preset")') && sysEn.includes("inspect"));

	const compileApi = discoverControlCatalog("preset-compile", "fs");
	const toggleApi = discoverControlCatalog("preset-toggles", "fs");
	assert.equal(compileApi.length, 1);
	assert.equal(compileApi[0]?.method, "GET");
	assert.equal(toggleApi.length, 1);
	assert.equal(toggleApi[0]?.method, "PUT");
});
