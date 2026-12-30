import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CONVERSATION_PROCESS_TYPE } from "../src/conversation-mode.ts";
import { setUiLocale } from "../src/i18n/index.ts";
import { createWorkspaceResourceStamp } from "../src/kernel/native-tools.ts";
import {
	createNovelDelayGuardPlugin,
	extractActiveLoadedSkillsFromBranch,
} from "../src/kernel/plugins/novel-delay-guard.ts";
import { createRepeatGuardPlugin, ReadFingerprintCache } from "../src/kernel/plugins/repeat-guard.ts";
import type { KernelToolCall, StepState } from "../src/kernel/types.ts";
import { DISCUSSION_SUMMARY_TYPE } from "../src/stage/discussion.ts";
import { readStageSkill, scanSkillFiles } from "../src/stage/materials.ts";
import { seedBuiltinSkills } from "../src/paths.ts";
import { packContextIntoToolDescription, SKILL_READ_TOOL_NOTE_MAX_LEN } from "../src/stage/provider-relay.ts";
import { skillReadTool } from "../src/stage/tools.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import { applyConfigPatch } from "../server/rest.ts";

function dummyState(userText = "继续写下一章"): StepState {
	return {
		turnId: "t1",
		stepIndex: 1,
		totalSteps: 1,
		userText,
		allToolNames: ["read", "write", "edit", "skill_read"],
		activeToolNames: ["read", "write", "edit", "skill_read"],
		consecutiveReadSteps: 0,
		prevTurnAborted: false,
		stepNotices: [],
		exchanges: [],
	};
}

test("materials: 解析 skill frontmatter guard: new-story 并透传到 skill_read 描述（中英双语）", () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-skill-guard-"));
	try {
		mkdirSync(join(dir, "skills", "scene-check"), { recursive: true });
		mkdirSync(join(dir, "skills", "normal-tip"), { recursive: true });
		writeFileSync(
			join(dir, "skills", "scene-check", "SKILL.md"),
			`---\nname: scene-check\ndescription: 新建章节或对手戏时触发\nguard: new-story\n---\n正文内容`,
			"utf8",
		);
		writeFileSync(
			join(dir, "skills", "normal-tip", "SKILL.md"),
			`---\nname: normal-tip\ndescription: 普通参考\nguard: invalid-value\n---\n普通正文`,
			"utf8",
		);
		const scanned = scanSkillFiles(dir, false, "agent", { standalone: true });
		const guarded = scanned.find((s) => s.name === "scene-check");
		const normal = scanned.find((s) => s.name === "normal-tip");
		assert.equal(guarded?.guard, "new-story");
		assert.equal(normal?.guard, undefined);

		setUiLocale("zh");
		const zhTool = skillReadTool("中文", scanned);
		assert.match(zhTool.description, /scene-check：新建章节或对手戏时触发 \[新建章节前先读\]/);
		assert.doesNotMatch(zhTool.description, /normal-tip.*新建章节前先读/);

		setUiLocale("en");
		const enTool = skillReadTool("English", [
			{ name: "scene-check", description: "Use before new chapters", guard: "new-story" },
		]);
		assert.match(enTool.description, /scene-check: Use before new chapters \[read before new chapter\]/);
		assert.doesNotMatch(enTool.description, /[\u4e00-\u9fff]/);
	} finally {
		setUiLocale("zh");
		rmSync(dir, { recursive: true, force: true });
	}
});

test("novel-delay-guard: Two-Try 首次软拦未读守卫 skill，二次放行不死锁，且读完后直接放行", () => {
	const wsDir = join(tmpdir(), "ws-novel-guard-1");
	const storyDir = join(wsDir, "story");
	const memoryDir = join(wsDir, "memory");
	const existing = new Set([join(storyDir, "001-开场.md")]);

	const plugin = createNovelDelayGuardPlugin({
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: ["scene-character-analysis"],
		userText: "继续写下一章",
		fileExists: (p) => existing.has(p),
	});
	const st = dummyState("继续写下一章");

	// 1. 既有章节 edit 与 write 覆盖、以及写 memory/ 笔记一律无条件放行
	assert.equal(plugin.preTool?.({ id: "c1", name: "edit", input: { path: "story/001-开场.md" }, access: "write" }, st), undefined);
	assert.equal(plugin.preTool?.({ id: "c2", name: "write", input: { path: "story/001-开场.md" }, access: "write" }, st), undefined);
	assert.equal(plugin.preTool?.({ id: "c3", name: "write", input: { path: "memory/notes/002-夜宴.md" }, access: "write" }, st), undefined);

	// 2. 未读守卫 skill 直接新建 story/002.md → 首次软拦（isError: false）
	const firstBlock = plugin.preTool?.({ id: "c4", name: "write", input: { path: "story/002-夜宴.md" }, access: "write" }, st);
	assert.ok(firstBlock && typeof firstBlock === "object" && "action" in firstBlock);
	assert.equal(firstBlock.action, "block");
	assert.equal(firstBlock.isError, false);
	assert.match(firstBlock.reason ?? "", /scene-character-analysis/);

	// 3. Two-Try：本轮再次尝试写新章 → 无条件放行，绝不死锁
	assert.equal(plugin.preTool?.({ id: "c5", name: "write", input: { path: "story/002-夜宴.md" }, access: "write" }, st), undefined);

	// 4. 若先调用 skill_read + 仅 read 资料（未落 memory/ 笔记）→ 门禁 2 仍软拦一次提醒写笔记；落笔记后直接放行
	const plugin2 = createNovelDelayGuardPlugin({
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: ["scene-character-analysis"],
		userText: "继续写下一章",
		fileExists: (p) => existing.has(p),
	});
	plugin2.postTool?.(
		{ id: "r1", name: "skill_read", input: { name: "scene-character-analysis" }, access: "read" },
		{ content: [{ type: "text", text: "{\"name\":\"scene-character-analysis\"}" }] },
		st,
	);
	plugin2.postTool?.(
		{ id: "r2", name: "read", input: { path: "story/001-开场.md" }, access: "read" },
		{ content: [{ type: "text", text: "上章结尾" }] },
		st,
	);
	plugin2.onAssistantMessage?.({} as never, { text: "我先按要求规划一下，顺手读完技能再直接把这一章写完落盘。".repeat(6) });
	const noteBlock = plugin2.preTool?.({ id: "w0", name: "write", input: { path: "story/002-夜宴.md" }, access: "write" }, st);
	assert.ok(noteBlock && "action" in noteBlock && noteBlock.action === "block" && noteBlock.isError === false);
	assert.match(noteBlock.reason ?? "", /memory\/notes\//);
	assert.doesNotMatch(noteBlock.reason ?? "", /再次调用.*直接放行/);

	// 落盘推演笔记后直接放行
	const plugin3 = createNovelDelayGuardPlugin({
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: ["scene-character-analysis"],
		userText: "继续写下一章",
		fileExists: (p) => existing.has(p),
	});
	plugin3.postTool?.(
		{ id: "r1", name: "skill_read", input: { name: "scene-character-analysis" }, access: "read" },
		{ content: [{ type: "text", text: "{\"name\":\"scene-character-analysis\"}" }] },
		st,
	);
	plugin3.postTool?.(
		{ id: "wn1", name: "write", input: { path: "memory/notes/002-夜宴.md" }, access: "write" },
		{ content: [{ type: "text", text: "ok" }] },
		st,
	);
	assert.equal(plugin3.preTool?.({ id: "w1", name: "write", input: { path: "story/002-夜宴.md" }, access: "write" }, st), undefined);

	// 5. 防偷懒双门禁：未读技能首拦 → 模型只补读技能但不写笔记再次 story_compose → 门禁 2 仍再拦一次 → 写笔记后放行（或再硬顶也放行防死锁）
	const pluginTwoGate = createNovelDelayGuardPlugin({
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: ["scene-character-analysis"],
		userText: "女性第一人称写初遇",
		fileExists: (p) => existing.has(p),
	});
	const g1 = pluginTwoGate.preTool?.({ id: "tg1", name: "story_compose", input: { path: "story/002-初遇.md", instruction: "写" }, access: "write" }, st);
	assert.ok(g1 && "action" in g1 && g1.action === "block");
	assert.match(g1.reason ?? "", /scene-character-analysis/);
	assert.doesNotMatch(g1.reason ?? "", /再次调用.*直接放行/);
	// 模型补读了技能但偷懒没写笔记
	pluginTwoGate.postTool?.(
		{ id: "tg-sk", name: "skill_read", input: { name: "scene-character-analysis" }, access: "read" },
		{ content: [{ type: "text", text: "{\"name\":\"scene-character-analysis\"}" }] },
		st,
	);
	const g2 = pluginTwoGate.preTool?.({ id: "tg2", name: "story_compose", input: { path: "story/002-初遇.md", instruction: "写" }, access: "write" }, st);
	assert.ok(g2 && "action" in g2 && g2.action === "block", "补读技能但未写笔记时，门禁 2 必须独立拦截一次");
	assert.match(g2.reason ?? "", /memory\/notes\//);
	// 第三次硬顶必放行，绝不死锁
	assert.equal(
		pluginTwoGate.preTool?.({ id: "tg3", name: "story_compose", input: { path: "story/002-初遇.md", instruction: "写" }, access: "write" }, st),
		undefined,
		"门禁 2 二次必放行防死锁",
	);
});

test("novel-delay-guard: 无守卫 skill 时拦零准备裸写，但长细纲与显式跳过词直接放行（含英文无中文校验）", () => {
	const wsDir = join(tmpdir(), "ws-novel-guard-2");
	const storyDir = join(wsDir, "story");
	const memoryDir = join(wsDir, "memory");
	const st = dummyState("继续写");

	// 短指令 + 零读取 + 零笔记 + 零前置分析 → 拦一次
	const p1 = createNovelDelayGuardPlugin({
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: [],
		userText: "继续写",
		fileExists: () => false,
	});
	const b1 = p1.preTool?.({ id: "w1", name: "write", input: { path: "story/002.md" }, access: "write" }, st);
	assert.ok(b1 && "action" in b1 && b1.action === "block" && b1.isError === false);

	// 英文模式下回执零中文
	setUiLocale("en");
	try {
		const pEn = createNovelDelayGuardPlugin({
			storyDir,
			memoryDir,
			defaultDir: wsDir,
			guardSkillNames: ["scene-analysis"],
			userText: "continue",
			fileExists: () => false,
		});
		const bEn = pEn.preTool?.({ id: "w2", name: "write", input: { path: "story/002.md" }, access: "write" }, st);
		assert.ok(bEn && "action" in bEn && bEn.action === "block");
		assert.doesNotMatch(bEn.reason ?? "", /[\u4e00-\u9fff]/);
	} finally {
		setUiLocale("zh");
	}

	// 用户自带 >= 300 字详细细纲 → 直接放行（方式 1）
	const longOutline = "第一场主角推门进听雨轩见青梧正在煮茶，".repeat(25);
	const pLong = createNovelDelayGuardPlugin({
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: [],
		userText: longOutline,
		fileExists: () => false,
	});
	assert.equal(pLong.preTool?.({ id: "w3", name: "write", input: { path: "story/002.md" }, access: "write" }, st), undefined);

	// 显式跳过指令 → 直接放行（即便有 guardSkillNames）
	const pSkip = createNovelDelayGuardPlugin({
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: ["scene-character-analysis"],
		userText: "跳过分析直接写下一章",
		fileExists: () => false,
	});
	assert.equal(pSkip.preTool?.({ id: "w4", name: "write", input: { path: "story/002.md" }, access: "write" }, st), undefined);
});

test("extractActiveLoadedSkillsFromBranch: 尊重讨论压缩边界与 tool-desc 截断上限", () => {
	const shortSkill = `【skill·skill-old】\n\n${JSON.stringify({ name: "skill-old", file: "SKILL.md", content: "old" })}`;
	const liveSkill = `[skill · skill-live]\n\n${JSON.stringify({ name: "skill-live", file: "SKILL.md", content: "live".repeat(100) })}`;
	const hugeSkill = `【skill·skill-huge】\n\n${JSON.stringify({ name: "skill-huge", file: "SKILL.md", content: "x".repeat(SKILL_READ_TOOL_NOTE_MAX_LEN + 500) })}`;

	const branch = [
		{
			id: "e1",
			type: "custom",
			customType: CONVERSATION_PROCESS_TYPE,
			data: {
				mode: "agent",
				message: { role: "toolResult", toolName: "skill_read", toolCallId: "tc1", content: [{ type: "text", text: shortSkill }], isError: false },
			},
		},
		{
			id: "e2",
			type: "custom",
			customType: DISCUSSION_SUMMARY_TYPE,
			data: { summary: "compacted", firstKeptEntryId: "e3" },
		},
		{
			id: "e3",
			type: "custom",
			customType: CONVERSATION_PROCESS_TYPE,
			data: {
				mode: "agent",
				message: { role: "toolResult", toolName: "skill_read", toolCallId: "tc2", content: [{ type: "text", text: liveSkill }], isError: false },
			},
		},
		{
			id: "e4",
			type: "custom",
			customType: CONVERSATION_PROCESS_TYPE,
			data: {
				mode: "agent",
				message: { role: "toolResult", toolName: "skill_read", toolCallId: "tc3", content: [{ type: "text", text: hugeSkill }], isError: false },
			},
		},
	];

	const normal = extractActiveLoadedSkillsFromBranch(branch, { toolDescPackActive: false });
	assert.equal(normal.has("skill-old"), false);
	assert.equal(normal.has("skill-live"), true);
	assert.equal(normal.has("skill-huge"), true);

	const packed = extractActiveLoadedSkillsFromBranch(branch, { toolDescPackActive: true });
	assert.equal(packed.has("skill-old"), false);
	assert.equal(packed.has("skill-live"), true);
	assert.equal(packed.has("skill-huge"), false);
});

test("repeat-guard + extraStamp: skill_read 同轮防重复读，跨轮允许重新加载", () => {
	const cache = new ReadFingerprintCache(2);
	const st = dummyState();
	const call: KernelToolCall = { id: "s1", name: "skill_read", input: { name: "scene-check" }, access: "read" };

	// Turn 1
	cache.beginTurn();
	const p1 = createRepeatGuardPlugin({
		readCache: cache,
		getResourceStamp: createWorkspaceResourceStamp({
			cwd: tmpdir(),
			extraStamp: (c) => (c.name === "skill_read" ? "turn:turn-1" : undefined),
		}),
	});
	assert.equal(p1.preTool?.(call, st), undefined);
	p1.postTool?.(call, { content: [{ type: "text", text: "ok" }] }, st);
	// 同轮再读同一 skill → 拦截
	const dupSameTurn = p1.preTool?.(call, st);
	assert.ok(dupSameTurn && "action" in dupSameTurn && dupSameTurn.action === "block");

	// Turn 2（turnId 变化）→ 允许重新读取，不再跨轮误拦
	cache.beginTurn();
	const p2 = createRepeatGuardPlugin({
		readCache: cache,
		getResourceStamp: createWorkspaceResourceStamp({
			cwd: tmpdir(),
			extraStamp: (c) => (c.name === "skill_read" ? "turn:turn-2" : undefined),
		}),
	});
	assert.equal(p2.preTool?.(call, st), undefined);
});

test("provider-relay: tool-desc 打包在四套协议下均保留最近一次 skill_read 至 6000 字，普通历史 read 仍截 800 字", () => {
	const marker = "END_OF_SKILL_GUIDE_MARKER";
	const skillJson = `【skill·scene-character-analysis】\n\n${JSON.stringify({
		name: "scene-character-analysis",
		file: "SKILL.md",
		content: "规则细节。".repeat(520) + marker, // ~2600 chars (> 800, < 6000)
	})}`;
	const readTail = "ORDINARY_READ_TAIL_SHOULD_CLIP";
	const ordinaryRead = "普通文件内容。".repeat(250) + readTail; // ~1750 chars (> 800)

	// 1. openai-completions
	const oaiPayload = {
		messages: [
			{ role: "system", content: "系统提示".repeat(200) },
			{ role: "user", content: "写第一章" },
			{
				role: "assistant",
				content: "",
				tool_calls: [
					{ id: "tc_skill", type: "function", function: { name: "skill_read", arguments: "{\"name\":\"scene-character-analysis\"}" } },
					{ id: "tc_read", type: "function", function: { name: "read", arguments: "{\"path\":\"a.md\"}" } },
				],
			},
			{ role: "tool", tool_call_id: "tc_skill", name: "skill_read", content: skillJson },
			{ role: "tool", tool_call_id: "tc_read", name: "read", content: ordinaryRead },
			{ role: "assistant", content: "第一章已写完。" },
			{ role: "user", content: "继续写第二章" },
		],
		tools: [],
	};
	const oaiPacked = packContextIntoToolDescription(oaiPayload, "openai-completions", { currentTurnUserText: "继续写第二章" });
	assert.equal(oaiPacked.packed, true);
	const oaiDesc = JSON.stringify((oaiPacked.payload as { tools?: unknown }).tools);
	assert.ok(oaiDesc.includes(marker), "openai-completions 应保留完整 skill_read");
	assert.ok(!oaiDesc.includes(readTail), "openai-completions 普通历史 read 仍应截断");

	// 2. anthropic
	const antPayload = {
		system: "系统提示".repeat(200),
		messages: [
			{ role: "user", content: "写第一章" },
			{
				role: "assistant",
				content: [
					{ type: "tool_use", id: "tu_skill", name: "skill_read", input: { name: "scene-character-analysis" } },
					{ type: "tool_use", id: "tu_read", name: "read", input: { path: "a.md" } },
				],
			},
			{
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "tu_skill", content: skillJson },
					{ type: "tool_result", tool_use_id: "tu_read", content: ordinaryRead },
				],
			},
			{ role: "assistant", content: "第一章已写完。" },
			{ role: "user", content: "继续写第二章" },
		],
		tools: [],
	};
	const antPacked = packContextIntoToolDescription(antPayload, "anthropic", { currentTurnUserText: "继续写第二章" });
	assert.equal(antPacked.packed, true);
	const antDesc = JSON.stringify((antPacked.payload as { tools?: unknown }).tools);
	assert.ok(antDesc.includes(marker), "anthropic 应保留完整 skill_read");
	assert.ok(!antDesc.includes(readTail), "anthropic 普通历史 read 仍应截断");

	// 3. google
	const gglPayload = {
		config: { systemInstruction: "系统提示".repeat(200), tools: [] },
		contents: [
			{ role: "user", parts: [{ text: "写第一章" }] },
			{
				role: "model",
				parts: [
					{ functionCall: { name: "skill_read", args: { name: "scene-character-analysis" } } },
					{ functionCall: { name: "read", args: { path: "a.md" } } },
				],
			},
			{
				role: "user",
				parts: [
					{ functionResponse: { name: "skill_read", response: skillJson } },
					{ functionResponse: { name: "read", response: ordinaryRead } },
				],
			},
			{ role: "model", parts: [{ text: "第一章已写完。" }] },
			{ role: "user", parts: [{ text: "继续写第二章" }] },
		],
	};
	const gglPacked = packContextIntoToolDescription(gglPayload, "google", { currentTurnUserText: "继续写第二章" });
	assert.equal(gglPacked.packed, true);
	const gglDesc = JSON.stringify((gglPacked.payload as { config?: { tools?: unknown } }).config?.tools);
	assert.ok(gglDesc.includes(marker), "google 应保留完整 skill_read");
	assert.ok(!gglDesc.includes(readTail), "google 普通历史 read 仍应截断");

	// 4. openai-responses
	const respPayload = {
		instructions: "系统提示".repeat(200),
		input: [
			{ role: "user", content: "写第一章" },
			{ type: "function_call", call_id: "fc_skill", name: "skill_read", arguments: "{\"name\":\"scene-character-analysis\"}" },
			{ type: "function_call", call_id: "fc_read", name: "read", arguments: "{\"path\":\"a.md\"}" },
			{ type: "function_call_output", call_id: "fc_skill", output: skillJson },
			{ type: "function_call_output", call_id: "fc_read", output: ordinaryRead },
			{ role: "assistant", content: "第一章已写完。" },
			{ role: "user", content: "继续写第二章" },
		],
		tools: [],
	};
	const respPacked = packContextIntoToolDescription(respPayload, "openai-responses", { currentTurnUserText: "继续写第二章" });
	assert.equal(respPacked.packed, true);
	const respDesc = JSON.stringify((respPacked.payload as { tools?: unknown }).tools);
	assert.ok(respDesc.includes(marker), "openai-responses 应保留完整 skill_read");
	assert.ok(!respDesc.includes(readTail), "openai-responses 普通历史 read 仍应截断");
});

test("rest applyConfigPatch: 支持 novelDelayGuard 布尔配置项读写", () => {
	const off = applyConfigPatch(DEFAULT_CONFIG, { novelDelayGuard: false });
	assert.equal(off.novelDelayGuard, false);
	const on = applyConfigPatch(off, { novelDelayGuard: true });
	assert.equal(on.novelDelayGuard, true);
});

test("builtin writing skills: 包含带 guard: new-story 的 scene-character-analysis，长度低于 6000 字且附属参考可读", () => {
	const root = mkdtempSync(join(tmpdir(), "liyuan-builtin-sca-"));
	try {
		const wsDir = join(root, "cards", "demo");
		mkdirSync(join(wsDir, ".liyuan"), { recursive: true });
		mkdirSync(join(wsDir, "profile"), { recursive: true });
		writeFileSync(join(wsDir, "profile", "description.md"), "测试角色卡", "utf8");
		writeFileSync(join(wsDir, "card.json"), JSON.stringify({ name: "demo", spec: "chara_card_v2" }), "utf8");
		writeFileSync(join(wsDir, ".liyuan", "workspace.json"), JSON.stringify({ id: "demo", name: "demo" }), "utf8");
		writeFileSync(join(root, "liyuan.config.json"), JSON.stringify({ card: "demo" }), "utf8");

		seedBuiltinSkills(root, process.cwd());

		const agentSkills = scanSkillFiles(root, false, "agent");
		const sca = agentSkills.find((s) => s.name === "scene-character-analysis");
		assert.ok(sca, "应扫描到内置 scene-character-analysis 技能");
		assert.equal(sca.guard, "new-story");

		const rawMain = readStageSkill(root, "scene-character-analysis", "SKILL.md", 0, undefined, "agent");
		assert.ok(rawMain, "应能通过 readStageSkill 读取 SKILL.md");
		const wrappedMain = `【skill·scene-character-analysis】\n\n${rawMain}`;
		assert.ok(
			wrappedMain.length < SKILL_READ_TOOL_NOTE_MAX_LEN,
			`SKILL.md 包装后长度(${wrappedMain.length})应严格低于 ${SKILL_READ_TOOL_NOTE_MAX_LEN}，避免跨轮 tool-desc 截断`,
		);
		assert.ok(rawMain.includes("宝钗借扇机带双敲") && rawMain.includes("白象似的群山") && rawMain.includes("世界书"));

		const rawRef = readStageSkill(root, "scene-character-analysis", "references/more-examples.md", 0, undefined, "agent");
		assert.ok(rawRef && rawRef.includes("汪处厚") && rawRef.includes("黑道家族") && rawRef.includes("倾城之恋"));
		assert.equal(agentSkills.find((s) => s.name === "outline-and-beats"), undefined, "旧大纲技能已清理");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("unified novel-delay-guard (mode=roleplay): 与写作 100% 同构（无 light 后门、Two-Try、显式跳过放行、写 memory/notes/ 解锁、跨拍识别 roleplay skill_read）", () => {
	const wsDir = join(tmpdir(), "liyuan-ndg-rp");
	const storyDir = join(wsDir, "story");
	const memoryDir = join(wsDir, "memory");
	const st = dummyState();

	// 1. 用户显式要求「直接演/跳过分析」时直接放行（与写作模式同构）
	const pSkip = createNovelDelayGuardPlugin({
		mode: "roleplay",
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: ["rp-scene-analysis"],
		userText: "不用分析，直接演，我端起茶喝了一口。",
	});
	assert.equal(
		pSkip.preTool?.({ id: "rp-s1", name: "stage_perform", input: {}, access: "write" }, st),
		undefined,
	);

	// 2. 未读技能未落笔记（即便短输入）：首次 stage_perform 温和拦截，二次尝试必放行（Two-Try 防死锁）
	const pHeavy = createNovelDelayGuardPlugin({
		mode: "roleplay",
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: ["rp-scene-analysis"],
		userText: "我亮出兵符走进正堂，直视在座三位宗老。",
	});
	const b1 = pHeavy.preTool?.({ id: "rp-h1", name: "stage_perform", input: {}, access: "write" }, st);
	assert.ok(b1 && "action" in b1 && b1.action === "block");
	assert.equal(b1.isError, false);
	assert.match(b1.reason ?? "", /rp-scene-analysis/);
	const b2 = pHeavy.preTool?.({ id: "rp-h2", name: "stage_perform", input: {}, access: "write" }, st);
	assert.equal(b2, undefined, "Two-Try 二次必放行");

	// 3. 跨拍记忆：上拍 roleplay 过程已读过 rp-scene-analysis，本拍只需落 memory/rp-notes/ 笔记即可放行
	const rpBranch = [
		{
			id: "r1",
			type: "custom",
			customType: CONVERSATION_PROCESS_TYPE,
			data: {
				mode: "roleplay",
				message: {
					role: "toolResult",
					toolName: "skill_read",
					toolCallId: "tc-rp-1",
					content: [{ type: "text", text: `【skill·rp-scene-analysis】\n\n${JSON.stringify({ name: "rp-scene-analysis", content: "guide" })}` }],
					isError: false,
				},
			},
		},
	];
	const preloaded = extractActiveLoadedSkillsFromBranch(rpBranch, { toolDescPackActive: false });
	assert.equal(preloaded.has("rp-scene-analysis"), true, "extractActiveLoadedSkillsFromBranch 必须识别 roleplay 模式的已读技能");

	const pReady = createNovelDelayGuardPlugin({
		mode: "roleplay",
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: ["rp-scene-analysis"],
		preloadedSkills: preloaded,
		userText: "我把密信拍在桌上质问王主事。",
	});
	// 落完演前推演笔记后直接放行 stage_perform（无需重读 rp-scene-analysis）
	pReady.postTool?.(
		{ id: "w-note", name: "write", input: { path: "memory/rp-notes/s1/current-beat.md" }, access: "write" },
		{ content: [{ type: "text", text: "ok" }] },
		st,
	);
	assert.equal(
		pReady.preTool?.({ id: "rp-ok", name: "stage_perform", input: { instruction: "开演", beat_weight: "heavy" }, access: "write" }, st),
		undefined,
	);

	// 4. 扮演模式收紧：技能已预读且仅 read 过设定文件但尚未落 memory/ 笔记，首次 stage_perform 仍软拦一次，二次必放行
	const pReadOnly = createNovelDelayGuardPlugin({
		mode: "roleplay",
		storyDir,
		memoryDir,
		defaultDir: wsDir,
		guardSkillNames: ["rp-scene-analysis"],
		preloadedSkills: preloaded,
		userText: "我推门进去问她茶怎么提前倒好了。",
	});
	pReadOnly.postTool?.(
		{ id: "r-lore", name: "read", input: { path: "lore/qingwu.md" }, access: "read" },
		{ content: [{ type: "text", text: "青梧设定" }] },
		st,
	);
	const bReadOnly1 = pReadOnly.preTool?.({ id: "rp-ro-1", name: "stage_perform", input: {}, access: "write" }, st);
	assert.ok(bReadOnly1 && "action" in bReadOnly1 && bReadOnly1.action === "block" && bReadOnly1.isError === false);
	const bReadOnly2 = pReadOnly.preTool?.({ id: "rp-ro-2", name: "stage_perform", input: {}, access: "write" }, st);
	assert.equal(bReadOnly2, undefined, "Two-Try 二次必放行");
});
