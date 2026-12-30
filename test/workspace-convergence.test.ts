import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { chatDirOfSessionDir, chatModeOfSessionDir } from "../src/cardspace.ts";
import { CONVERSATION_PROCESS_TYPE } from "../src/conversation-mode.ts";
import { StageEngine, type StageModelLike, type StageStreamFn } from "../src/stage/engine.ts";
import {
	backfillRoleplayBranchToStory,
	extractRoleplayBranchBeats,
	findNoteFilesWrittenInUserTurn,
	findStoryFileForUserTurn,
	formatBeatMarkdown,
	nextStoryFileName,
	parseBeatMarkdown,
	rebuildHistoryFromStory,
	STORY_BACKFILL_TYPE,
	STORY_GREETING_FILE,
	syncStoryFromRoleplayBranch,
	writeStoryGreetingFile,
} from "../src/stage/story-beat.ts";
import { listStoryFiles, storyDirectory } from "../src/stage/story-history.ts";
import { defaultState } from "../src/state.ts";
import {
	createBlankWorkspace,
	ensureWorkspaceRuntimeDirs,
	readWorkspaceMeta,
	workspacePaths,
	workspaceSessionsDirForMode,
	writeWorkspaceMeta,
} from "../src/workspace.ts";
import { WorkspaceRepo } from "../src/workspace-store/repo.ts";
import type { BranchEntryLike } from "../src/stage/assemble.ts";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeStreamFn(replies: string[]): {
	streamFn: StageStreamFn;
	calls: Array<{ systemPrompt?: string; messages: unknown[] }>;
} {
	let idx = 0;
	const calls: Array<{ systemPrompt?: string; messages: unknown[] }> = [];
	const streamFn: StageStreamFn = (_model, context) => {
		calls.push({ systemPrompt: context.systemPrompt, messages: structuredClone(context.messages) });
		const text = replies[idx++] ?? "默认回复正文。";
		const msg = {
			role: "assistant" as const,
			api: "openai-completions",
			provider: "faux",
			model: "faux-rp",
			content: [{ type: "text" as const, text }],
			stopReason: "stop",
			timestamp: Date.now(),
		};
		return {
			async *[Symbol.asyncIterator]() {
				yield { type: "text_delta", delta: text };
				yield { type: "done", message: msg };
			},
			async result() {
				return msg;
			},
		};
	};
	return { streamFn, calls };
}

function makeMockSession(sessionDir: string) {
	const entries: Array<Record<string, unknown>> = [];
	let leafId: string | null = null;
	let seq = 0;
	const nextId = () => `e${++seq}`;
	const getBranch = () => {
		if (!leafId) return [];
		const byId = new Map(entries.map((e) => [String(e.id), e]));
		const out: Array<Record<string, unknown>> = [];
		let cur: Record<string, unknown> | undefined = byId.get(leafId);
		while (cur) {
			out.unshift(cur);
			cur = cur.parentId ? byId.get(String(cur.parentId)) : undefined;
		}
		return out;
	};
	const sessionManager = {
		getBranch,
		getEntries: () => [...entries],
		getLeafId: () => leafId,
		setLeaf: (id: string | null) => {
			leafId = id;
		},
		appendMessage: (message: unknown) => {
			const id = nextId();
			entries.push({ id, parentId: leafId, type: "message", message });
			leafId = id;
			return id;
		},
		appendCustomMessageEntry: (customType: string, content: string, display: boolean) => {
			const id = nextId();
			entries.push({ id, parentId: leafId, type: "custom_message", customType, content, display });
			leafId = id;
			return id;
		},
		appendCustomEntry: (customType: string, data?: unknown) => {
			const id = nextId();
			entries.push({ id, parentId: leafId, type: "custom", customType, data });
			leafId = id;
			return id;
		},
		getSessionId: () => "sess-convergence",
		getSessionDir: () => sessionDir,
		flush: () => {},
	};
	const session = {
		sessionManager,
		appendMessage: (message: unknown) => sessionManager.appendMessage(message),
		getAllTools: () => [],
		setActiveToolsByName: () => {},
	};
	return { session, sessionManager };
}

test("刀1：V3 工作区双会话轨道隔离与历史 mode:agent 会话一次性无损归位", () => {
	const cwd = makeTempDir("liyuan-conv-s1-");
	try {
		const ws = createBlankWorkspace(cwd, { name: "苍岚测试", mode: "roleplay", firstMes: "初雪落肩。" });
		const rpDir = workspaceSessionsDirForMode(ws.dir, "roleplay");
		const agDir = workspaceSessionsDirForMode(ws.dir, "agent");

		// 同一工作区两个轨道均反推到同一工作区根，但模式分别独立
		assert.equal(chatDirOfSessionDir(rpDir), ws.dir);
		assert.equal(chatDirOfSessionDir(agDir), ws.dir);
		assert.equal(chatModeOfSessionDir(rpDir), undefined);
		assert.equal(chatModeOfSessionDir(agDir), "agent");

		// 模拟旧 V3 mode:"agent" 工作区里原先落在 .liyuan/sessions/ 的历史写作会话
		const oldAgentWs = createBlankWorkspace(cwd, { name: "旧写作区", mode: "agent" });
		const p = workspacePaths(oldAgentWs.dir);
		// 重置迁移标记并把旧会话放进 sessions/
		const meta = readWorkspaceMeta(oldAgentWs.dir)!;
		writeWorkspaceMeta(oldAgentWs.dir, { ...meta, mode: "agent", agentSessionsMigrated: false });
		mkdirSync(p.sessionsDir, { recursive: true });
		writeFileSync(join(p.sessionsDir, "legacy-agent.jsonl"), '{"type":"session"}\n', "utf8");

		ensureWorkspaceRuntimeDirs(oldAgentWs.dir, "agent");
		assert.equal(existsSync(join(p.agentSessionsDir, "legacy-agent.jsonl")), true);
		assert.equal(existsSync(join(p.sessionsDir, "legacy-agent.jsonl")), false);
		assert.equal(readWorkspaceMeta(oldAgentWs.dir)?.agentSessionsMigrated, true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("刀2：玩家发言 Markdown 引文编解码（支持多行，不误拆普通小说诗句引用）", () => {
	const encoded = formatBeatMarkdown({
		userName: "林澈",
		userText: "推开茶馆木门。\n「掌柜的，来壶热茶。」",
		aiText: "炭盆噼啪作响，掌柜抬眼看来。",
	});
	assert.match(encoded, /^> \*\*林澈\*\*：推开茶馆木门。\n> 「掌柜的，来壶热茶。」\n\n炭盆噼啪作响/);

	const parsed = parseBeatMarkdown(encoded);
	assert.equal(parsed.userSpeaker, "林澈");
	assert.equal(parsed.userText, "推开茶馆木门。\n「掌柜的，来壶热茶。」");
	assert.equal(parsed.body, "炭盆噼啪作响，掌柜抬眼看来。");

	// 戏外 // 发言与空玩家输入不写引文头
	assert.equal(formatBeatMarkdown({ userName: "林澈", userText: "// 推进快一点", aiText: "纯正文" }), "纯正文");
	assert.equal(formatBeatMarkdown({ userName: "林澈", userText: "", aiText: "纯正文" }), "纯正文");

	// 普通小说里的诗句引用绝不被误判为玩家发言
	const poemChapter = "> 君不见黄河之水天上来\n\n长街落雪无声。";
	const parsedPoem = parseBeatMarkdown(poemChapter);
	assert.equal(parsedPoem.userText, undefined);
	assert.equal(parsedPoem.body, poemChapter);
});

test("刀2：V3 扮演落盘 story/*.md、swipe 原地复用、agent 改稿双向互通、回退不误删 agent 独立章", async () => {
	const cwd = makeTempDir("liyuan-conv-s2-");
	try {
		const ws = createBlankWorkspace(cwd, {
			name: "茶馆夜雪",
			mode: "roleplay",
			description: "江湖茶馆设定",
			firstMes: "雪夜孤灯，茶馆门扉半掩。",
		});
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ version: 3, configVersion: 3, workspace: ws.id, card: `cards/${ws.id}`, userName: "林澈" }),
			"utf8",
		);
		const sDir = storyDirectory(ws.dir);
		writeStoryGreetingFile(ws.dir, "雪夜孤灯，茶馆门扉半掩。");
		assert.equal(existsSync(join(sDir, STORY_GREETING_FILE)), true);

		const rpSessionDir = workspaceSessionsDirForMode(ws.dir, "roleplay");
		const { session, sessionManager } = makeMockSession(rpSessionDir);
		const model: StageModelLike = { id: "faux-rp", provider: "faux", api: "openai-completions", contextWindow: 64000 };
		const { streamFn: mainStreamFn, calls } = makeFakeStreamFn([
			"掌柜递上一盏热茶，低声道：客官可是从北边来？",
			"（变体二）掌柜擦拭着茶盏，目光扫过你的腰间长剑。",
			"风雪骤紧，窗外传来马蹄声。",
		]);
		const { streamFn: sideStreamFn } = makeFakeStreamFn(['{"patch":{}}', '{"patch":{}}', '{"patch":{}}']);

		const engine = new StageEngine({
			cwd,
			getSession: () => session as never,
			getModel: () => model,
			getAuth: async () => ({ apiKey: "test" }),
			sideStreamFn,
		});
		(session as unknown as { agent: { streamFunction: StageStreamFn } }).agent = { streamFunction: mainStreamFn };

		// 1) 第 1 拍扮演落盘为 001-第1拍.md（含玩家发言引文）
		const r1 = await engine.performTurn("我推门入内，拍去肩头残雪。");
		assert.equal(r1.aborted, false);
		const filesAfter1 = listStoryFiles(sDir).map((f) => f.name);
		assert.deepEqual(filesAfter1, ["000-开场.md", "001-第1拍.md"]);
		const beat1Disk = readFileSync(join(sDir, "001-第1拍.md"), "utf8");
		assert.match(beat1Disk, /> \*\*林澈\*\*：我推门入内，拍去肩头残雪。/);
		assert.match(beat1Disk, /掌柜递上一盏热茶/);

		// 2) swipe 重 roll（叶回退到同一 user 节点再 regenerate）原地覆写 001-第1拍.md，不产生 002 垃圾文件
		const user1 = sessionManager.getBranch().find((e) => e.type === "message" && (e.message as { role?: string })?.role === "user");
		assert.ok(user1?.id);
		sessionManager.setLeaf(String(user1!.id));
		const rSwipe = await engine.regenerate();
		assert.equal(rSwipe.aborted, false);
		assert.deepEqual(listStoryFiles(sDir).map((f) => f.name), ["000-开场.md", "001-第1拍.md"]);
		assert.match(readFileSync(join(sDir, "001-第1拍.md"), "utf8"), /变体二/);
		// 验证重 roll 送模上下文里既没喂回旧变体正文，也没在【正文】文件清单里暴露 001-第1拍.md
		const swipePromptDump = JSON.stringify(calls[1]!.messages);
		assert.equal(swipePromptDump.includes("掌柜递上一盏热茶"), false);
		assert.equal(swipePromptDump.includes("001-第1拍.md"), false);

		// 3) 模拟切到 agent 模式：直接编辑 001-第1拍.md 并新增一章独立小说 002-夜雨插曲.md
		writeFileSync(
			join(sDir, "001-第1拍.md"),
			formatBeatMarkdown({ userName: "林澈", userText: "我推门入内。", aiText: "（agent精修）掌柜压低声音，亮出一枚青铜令牌。" }),
			"utf8",
		);
		writeFileSync(join(sDir, "002-夜雨插曲.md"), "半个时辰后，一名黑衣信使在后巷留下了密信。", "utf8");

		// 4) 切回扮演模式演下一拍：送模上下文必须直接包含 agent 精修后的 001 与新增的 002，且新拍文件名顺接 003
		const r3 = await engine.performTurn("我起身走向后巷查探。");
		await engine.waitForScribe();
		assert.equal(r3.aborted, false);
		const thirdPromptDump = JSON.stringify(calls[2]!.messages);
		assert.equal(thirdPromptDump.includes("青铜令牌"), true);
		assert.equal(thirdPromptDump.includes("黑衣信使"), true);
		assert.deepEqual(listStoryFiles(sDir).map((f) => f.name), ["000-开场.md", "001-第1拍.md", "002-夜雨插曲.md", "003-第3拍.md"]);

		// 5) 扮演回退到第 1 拍：移除 003-第3拍.md，但绝对保护 agent 写的 002-夜雨插曲.md！
		const firstAssist = sessionManager.getBranch().find(
			(e) => e.type === "message" && (e.message as { role?: string; details?: { storyFile?: string } })?.details?.storyFile === "001-第1拍.md",
		);
		assert.ok(firstAssist?.id);
		sessionManager.setLeaf(String(firstAssist!.id));
		syncStoryFromRoleplayBranch(
			ws.dir,
			sessionManager.getEntries() as BranchEntryLike[],
			sessionManager.getBranch() as BranchEntryLike[],
			{ userName: "林澈", commitMessage: "回退测试" },
		);
		const afterRewind = listStoryFiles(sDir).map((f) => f.name);
		assert.equal(afterRewind.includes("003-第3拍.md"), false);
		assert.equal(afterRewind.includes("002-夜雨插曲.md"), true);
		assert.equal(nextStoryFileName(sDir), "003-第3拍.md");

		// 验证 coveredFiles 摘要过滤
		const rebuiltFiltered = rebuildHistoryFromStory(sDir, {
			coveredFiles: ["000-开场.md", "001-第1拍.md"],
			summary: "前情：茶馆初遇",
		});
		assert.equal(rebuiltFiltered.summary, "前情：茶馆初遇");
		assert.equal(rebuiltFiltered.history.some((m) => m.text.includes("雪夜孤灯")), false);
		assert.equal(rebuiltFiltered.history.some((m) => m.text.includes("黑衣信使")), true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("刀3：V3 工作区下 contextualSnapshot 返回正文目录索引且不整段倾倒正文", () => {
	const cwd = makeTempDir("liyuan-conv-s3-");
	try {
		const ws = createBlankWorkspace(cwd, { name: "上下文快照测试", mode: "roleplay", description: "测试设定" });
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ version: 3, configVersion: 3, workspace: ws.id, card: `cards/${ws.id}`, userName: "主角" }),
			"utf8",
		);
		const sDir = storyDirectory(ws.dir);
		writeFileSync(join(sDir, "001-第1拍.md"), "> **主角**：拔剑\n\n这句台前正文秘密内容绝不能被整段塞进快照上下文。", "utf8");

		const rpDir = workspaceSessionsDirForMode(ws.dir, "roleplay");
		const { session } = makeMockSession(rpDir);
		const { streamFn } = makeFakeStreamFn([]);
		const engine = new StageEngine({
			cwd,
			getSession: () => session as never,
			getModel: () => ({ id: "faux", provider: "faux" }),
			getAuth: async () => ({ apiKey: "test" }),
			screenshot: async () => null,
			sideStreamFn: streamFn,
		});

		const { systemPrompt, stageBlock } = engine.contextualSnapshot();
		assert.match(stageBlock, /001-第1拍\.md/);
		assert.equal(stageBlock.includes("秘密内容绝不能被整段塞进"), false);
		assert.match(systemPrompt, /上下文快照测试/);
		assert.match(systemPrompt, /测试设定/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("Review修复：存量 V3 扮演工作区无损回填 story/*.md 且不丢失历史上下文，带参重演自动清理失联旧拍", async () => {
	const cwd = makeTempDir("liyuan-conv-backfill-");
	try {
		const ws = createBlankWorkspace(cwd, {
			name: "存量老扮演区",
			mode: "roleplay",
			description: "测试设定",
			firstMes: "开场初见。",
		});
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ version: 3, configVersion: 3, workspace: ws.id, card: `cards/${ws.id}`, userName: "阿明" }),
			"utf8",
		);
		const sDir = storyDirectory(ws.dir);
		const rpDir = workspaceSessionsDirForMode(ws.dir, "roleplay");
		const { session, sessionManager } = makeMockSession(rpDir);

		// 构造升级前已有 2 拍历史（无 details.storyFile）但 story/ 为空的存量扮演会话
		sessionManager.appendCustomMessageEntry("rp-greeting", "开场初见。", true);
		const u1 = sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "我走进院子。" }] });
		const a1 = sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "院中老槐树下站着一名白衣女子。" }],
			details: { rpNotes: ["气氛清冷"] },
		});
		sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "拱手问好。" }] });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "她微微颔首，递来一枚玉佩。" }],
		});

		const bf = backfillRoleplayBranchToStory(
			ws.dir,
			sessionManager.getBranch() as BranchEntryLike[],
			sessionManager.getEntries() as BranchEntryLike[],
			{
				userName: "阿明",
				appendBackfillMap: (map) => sessionManager.appendCustomEntry(STORY_BACKFILL_TYPE, { map }),
			},
		);
		assert.equal(bf.backfilled, 3);
		assert.deepEqual(listStoryFiles(sDir).map((f) => f.name), ["000-开场.md", "001-第1拍.md", "002-第2拍.md"]);
		// 回填后能精准识别原 userId 对应的 storyFile 与 notes 元数据
		assert.equal(findStoryFileForUserTurn(sessionManager.getEntries() as BranchEntryLike[], u1), "001-第1拍.md");
		const beats = extractRoleplayBranchBeats(
			sessionManager.getBranch() as BranchEntryLike[],
			sessionManager.getEntries() as BranchEntryLike[],
		);
		const beat1 = beats.find((b) => b.entryId === a1);
		assert.equal(beat1?.fileName, "001-第1拍.md");
		assert.deepEqual(beat1?.notes, ["气氛清冷"]);

		// 二次调用幂等不覆盖
		const bf2 = backfillRoleplayBranchToStory(
			ws.dir,
			sessionManager.getBranch() as BranchEntryLike[],
			sessionManager.getEntries() as BranchEntryLike[],
			{ userName: "阿明" },
		);
		assert.equal(bf2.backfilled, 0);

		// 模拟 agent 写入独立章 003-旁白章.md，随后扮演带参重演（退到 a1，新发另一条 user 替代第 2 拍）
		writeFileSync(join(sDir, "003-旁白章.md"), "城外骤雨倾盆。", "utf8");
		const { streamFn: mainStreamFn, calls } = makeFakeStreamFn(["改写后的第二拍正文。"]);
		const { streamFn: sideStreamFn } = makeFakeStreamFn(['{"patch":{}}']);
		const engine = new StageEngine({
			cwd,
			getSession: () => session as never,
			getModel: () => ({ id: "faux-rp", provider: "faux", api: "openai-completions", contextWindow: 64000 }),
			getAuth: async () => ({ apiKey: "test" }),
			sideStreamFn,
		});
		(session as unknown as { agent: { streamFunction: StageStreamFn } }).agent = { streamFunction: mainStreamFn };

		// 先把叶回退到 a1（模拟带参 /reroll 从第 1 拍之后另起新 user 节点）
		sessionManager.setLeaf(a1);
		const r = await engine.performTurn("改为抱拳转身离去。");
		await engine.waitForScribe();
		assert.equal(r.aborted, false);
		// 原第 2 拍 002-第2拍.md 已不在当前分支，被定稿清理；agent 独立章 003-旁白章.md 完好保留；新拍顺接 004-第4拍.md
		const afterNames = listStoryFiles(sDir).map((f) => f.name);
		assert.equal(afterNames.includes("002-第2拍.md"), false);
		assert.equal(afterNames.includes("003-旁白章.md"), true);
		assert.equal(afterNames.includes("004-第4拍.md"), true);
		// 回填的前文内容已进入模型上下文
		assert.equal(JSON.stringify(calls[0]!.messages).includes("白衣女子"), true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("扮演重 roll 隔离：重 roll 期间暂隐旧变体 story 与本拍旧笔记、不暴露于【正文】清单；报错无损恢复、成功原地覆写且不伤前拍", async () => {
	const cwd = makeTempDir("liyuan-reroll-iso-");
	try {
		const ws = createBlankWorkspace(cwd, {
			name: "重roll隔离测试",
			mode: "roleplay",
			description: "江湖客栈",
			firstMes: "雨夜客栈，灯火昏黄。",
		});
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ version: 3, configVersion: 3, workspace: ws.id, card: `cards/${ws.id}`, userName: "林远" }),
			"utf8",
		);
		const sDir = storyDirectory(ws.dir);
		const notesDir = join(ws.dir, "memory", "notes");
		mkdirSync(notesDir, { recursive: true });
		writeStoryGreetingFile(ws.dir, "雨夜客栈，灯火昏黄。");
		writeFileSync(join(ws.dir, "memory", "outline.md"), "用户手写总纲，绝不可误删。", "utf8");

		const rpSessionDir = workspaceSessionsDirForMode(ws.dir, "roleplay");
		const { session, sessionManager } = makeMockSession(rpSessionDir);
		const model: StageModelLike = { id: "faux-rp", provider: "faux", api: "openai-completions", contextWindow: 64000 };

		// 构造两拍历史（第 1 拍写入 001-第1拍.md + 001-初遇.md；第 2 拍写入 002-第2拍.md + 002-试探.md）
		const u1 = sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "我推门进客栈。" }], timestamp: 1 });
		sessionManager.appendCustomEntry(CONVERSATION_PROCESS_TYPE, {
			requestId: u1,
			mode: "roleplay",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "w1", name: "write", arguments: { path: "memory/notes/001-初遇.md", content: "拍1笔记" } }],
			},
		});
		sessionManager.appendCustomEntry(CONVERSATION_PROCESS_TYPE, {
			requestId: u1,
			mode: "roleplay",
			message: { role: "toolResult", toolCallId: "w1", toolName: "write", isError: false, content: [{ type: "text", text: "ok" }] },
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "小二迎上前来擦桌子。" }],
			details: { storyFile: "001-第1拍.md" },
			timestamp: 2,
		});
		writeFileSync(join(sDir, "001-第1拍.md"), formatBeatMarkdown({ userName: "林远", userText: "我推门进客栈。", aiText: "小二迎上前来擦桌子。" }), "utf8");
		writeFileSync(join(notesDir, "001-初遇.md"), "拍1笔记", "utf8");

		const u2 = sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "我向掌柜打听山道消息。" }], timestamp: 3 });
		sessionManager.appendCustomEntry(CONVERSATION_PROCESS_TYPE, {
			requestId: u2,
			mode: "roleplay",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "w2", name: "write", arguments: { path: "memory/notes/002-试探.md", content: "拍2旧笔记" } }],
			},
		});
		sessionManager.appendCustomEntry(CONVERSATION_PROCESS_TYPE, {
			requestId: u2,
			mode: "roleplay",
			message: { role: "toolResult", toolCallId: "w2", toolName: "write", isError: false, content: [{ type: "text", text: "ok" }] },
		});
		const a2 = sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "（旧变体二）掌柜压低声音说山道已封。" }],
			details: { storyFile: "002-第2拍.md" },
			timestamp: 4,
		});
		writeFileSync(
			join(sDir, "002-第2拍.md"),
			formatBeatMarkdown({ userName: "林远", userText: "我向掌柜打听山道消息。", aiText: "（旧变体二）掌柜压低声音说山道已封。" }),
			"utf8",
		);
		writeFileSync(join(notesDir, "002-试探.md"), "拍2旧笔记", "utf8");

		// 先核对纯函数只提取 u2 写出的笔记，不误含 u1 笔记
		sessionManager.setLeaf(u2);
		const notesForU2 = findNoteFilesWrittenInUserTurn(
			sessionManager.getEntries() as BranchEntryLike[],
			u2,
			sessionManager.getBranch() as BranchEntryLike[],
			ws.dir,
		);
		assert.deepEqual(notesForU2, ["memory/notes/002-试探.md"]);

		// 1) 重 roll 第 2 拍但模拟模型报错无产出：流式调用瞬间应观测到 002 故事与 002 笔记均已暂隐，
		//    而 000/001、001 笔记与大纲完好；报错退出后 002 故事与 002 笔记必须自动无损还原回磁盘。
		let observedDuringFail: { story: string[]; note1: boolean; note2: boolean; outline: boolean; promptHasOld2: boolean; promptHasFile2: boolean } | null = null;
		const failStreamFn: StageStreamFn = ((_m: unknown, ctx: { messages?: unknown[] }) => {
			observedDuringFail = {
				story: listStoryFiles(sDir).map((f) => f.name),
				note1: existsSync(join(notesDir, "001-初遇.md")),
				note2: existsSync(join(notesDir, "002-试探.md")),
				outline: existsSync(join(ws.dir, "memory", "outline.md")),
				promptHasOld2: JSON.stringify(ctx.messages ?? []).includes("山道已封"),
				promptHasFile2: JSON.stringify(ctx.messages ?? []).includes("002-第2拍.md"),
			};
			async function* gen() {
				const errMsg = {
					role: "assistant" as const,
					content: [],
					api: "openai-completions",
					provider: "faux",
					model: "faux-rp",
					usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "error" as const,
					errorMessage: "400 invalid_request_error",
					timestamp: Date.now(),
				};
				yield { type: "error", reason: "error", error: errMsg };
			}
			const it = gen();
			return {
				[Symbol.asyncIterator]: () => it,
				result: async () => ({
					role: "assistant" as const,
					content: [],
					stopReason: "error" as const,
					errorMessage: "400 invalid_request_error",
					timestamp: Date.now(),
				}),
			};
		}) as unknown as StageStreamFn;

		const { streamFn: sideStreamFn } = makeFakeStreamFn(['{"patch":{}}']);
		const engine = new StageEngine({
			cwd,
			getSession: () => session as never,
			getModel: () => model,
			getAuth: async () => ({ apiKey: "test" }),
			sideStreamFn,
		});
		(session as unknown as {
			agent: { streamFunction: StageStreamFn };
			settingsManager?: { getRetrySettings: () => { enabled: boolean } };
		}).settingsManager = { getRetrySettings: () => ({ enabled: false }) };
		(session as unknown as { agent: { streamFunction: StageStreamFn } }).agent = { streamFunction: failStreamFn };

		const rFail = await engine.regenerate();
		assert.ok(rFail.error, "模拟上游错误应返回 error");
		assert.ok(observedDuringFail);
		assert.deepEqual(observedDuringFail!.story, ["000-开场.md", "001-第1拍.md"], "重 roll 期间磁盘不得暴露旧变体 002-第2拍.md");
		assert.equal(observedDuringFail!.note1, true, "前拍笔记 001-初遇.md 必须保留");
		assert.equal(observedDuringFail!.note2, false, "本拍旧笔记 002-试探.md 在重 roll 期间必须暂隐");
		assert.equal(observedDuringFail!.outline, true, "用户手写大纲绝不可受影响");
		assert.equal(observedDuringFail!.promptHasOld2, false, "提示词不得含旧变体正文");
		assert.equal(observedDuringFail!.promptHasFile2, false, "【正文】清单不得暴露 002-第2拍.md");

		// 报错无产出退出后，磁盘上的 002 故事与 002 笔记必须自动无损还原
		assert.equal(existsSync(join(sDir, "002-第2拍.md")), true, "失败后旧变体 story 必须无损还原");
		assert.match(readFileSync(join(sDir, "002-第2拍.md"), "utf8"), /山道已封/);
		assert.equal(existsSync(join(notesDir, "002-试探.md")), true, "失败后旧变体笔记必须无损还原");
		assert.equal(readFileSync(join(notesDir, "002-试探.md"), "utf8"), "拍2旧笔记");

		// 2) 再次重 roll 成功：仍精准原地覆写 002-第2拍.md，不生成 003 续写文件，且旧笔记不回流
		sessionManager.setLeaf(u2);
		assert.ok(a2);
		const { streamFn: okStreamFn, calls: okCalls } = makeFakeStreamFn(["（新变体二）掌柜抬眼一笑，递来一张手绘山路图。"]);
		(session as unknown as { agent: { streamFunction: StageStreamFn } }).agent = { streamFunction: okStreamFn };
		const rOk = await engine.regenerate();
		await engine.waitForScribe();
		assert.equal(rOk.aborted, false);
		assert.equal(rOk.error, undefined);
		assert.deepEqual(listStoryFiles(sDir).map((f) => f.name), ["000-开场.md", "001-第1拍.md", "002-第2拍.md"]);
		assert.match(readFileSync(join(sDir, "002-第2拍.md"), "utf8"), /手绘山路图/);
		assert.equal(existsSync(join(notesDir, "002-试探.md")), false, "重 roll 成功后不再恢复旧变体废弃笔记");
		assert.equal(existsSync(join(notesDir, "001-初遇.md")), true, "第 1 拍笔记始终完好保留");
		assert.equal(JSON.stringify(okCalls[0]!.messages).includes("山道已封"), false);
		assert.equal(JSON.stringify(okCalls[0]!.messages).includes("002-第2拍.md"), false);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("扮演 stage_perform 吐正文前中止：绝不把幕后备忘落盘为正式回复、透传 abortReason 且不误删重 roll 旧章", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-stage-perform-abort-"));
	try {
		const ws = createBlankWorkspace(cwd, {
			name: "中止防污染",
			firstMes: "雨夜客栈，灯火昏黄。",
			description: "测试角色卡",
		});
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ version: 3, configVersion: 3, workspace: ws.id, card: `cards/${ws.id}`, userName: "林远", rpDelayGuard: false }),
			"utf8",
		);
		const sDir = storyDirectory(ws.dir);
		const notesDir = join(ws.dir, "memory", "notes");
		mkdirSync(notesDir, { recursive: true });
		writeStoryGreetingFile(ws.dir, "雨夜客栈，灯火昏黄。");

		const rpSessionDir = workspaceSessionsDirForMode(ws.dir, "roleplay");
		const { session, sessionManager } = makeMockSession(rpSessionDir);
		const model: StageModelLike = { id: "faux-rp", provider: "faux", api: "openai-completions", contextWindow: 64000 };

		const u1 = sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "你怎么证明你是星澜？" }], timestamp: 1 });
		const a1 = sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "旧变体正文：她指尖燃起一缕橘红火苗。" }],
			details: { storyFile: "001-第1拍.md" },
			timestamp: 2,
		});
		writeFileSync(
			join(sDir, "001-第1拍.md"),
			formatBeatMarkdown({ userName: "林远", userText: "你怎么证明你是星澜？", aiText: "旧变体正文：她指尖燃起一缕橘红火苗。" }),
			"utf8",
		);
		new WorkspaceRepo(ws.dir).commit({ actor: "roleplay", message: "首拍落盘", turnId: u1 });
		const commitsBefore = new WorkspaceRepo(ws.dir).list().length;

		// 切回 u1 模拟右箭头 / 重 roll
		sessionManager.setLeaf(u1);
		assert.ok(a1);

		let engineRef: StageEngine | null = null;
		let callCount = 0;
		const abortingStreamFn: StageStreamFn = (() => {
			callCount += 1;
			if (callCount === 1) {
				// 第 1 跳（主循环）：输出幕后备忘 + 调用 stage_perform
				const msg = {
					role: "assistant" as const,
					content: [
						{ type: "text" as const, text: "幕后备忘：\n- 准备调用 stage_perform 开演，严禁把这段备忘落成正文。" },
						{ type: "toolCall" as const, id: "call_sp_1", name: "stage_perform", arguments: { instruction: "写出自证反应" } },
					],
					api: "openai-completions",
					provider: "faux",
					model: "faux-rp",
					stopReason: "toolUse" as const,
					timestamp: Date.now(),
				};
				async function* gen() {
					yield { type: "text_delta", delta: "幕后备忘：\n- 准备调用 stage_perform 开演，严禁把这段备忘落成正文。" };
					yield { type: "done", reason: "toolUse", message: msg };
				}
				const it = gen();
				return { [Symbol.asyncIterator]: () => it, result: async () => msg };
			}
			// 第 2 跳（stage_perform 子代理）：先吐一段 thinking，尚未吐正文即触发带来源的 stage.abort
			async function* genAbort() {
				yield { type: "thinking_delta", delta: "Planning Xinglan's desperate flame demonstration..." };
				engineRef?.abort("ws:client-abort(198.51.100.10)");
				await new Promise((r) => setTimeout(r, 5));
			}
			const it = genAbort();
			return {
				[Symbol.asyncIterator]: () => it,
				result: async () => ({
					role: "assistant" as const,
					content: [{ type: "thinking" as const, thinking: "Planning Xinglan's desperate flame demonstration..." }],
					stopReason: "aborted" as const,
					timestamp: Date.now(),
				}),
			};
		}) as unknown as StageStreamFn;

		const { streamFn: sideStreamFn } = makeFakeStreamFn(['{"patch":{}}']);
		const engine = new StageEngine({
			cwd,
			getSession: () => session as never,
			getModel: () => model,
			getAuth: async () => ({ apiKey: "test" }),
			sideStreamFn,
		});
		engineRef = engine;
		(session as unknown as {
			agent: { streamFunction: StageStreamFn };
			settingsManager?: { getRetrySettings: () => { enabled: boolean } };
		}).settingsManager = { getRetrySettings: () => ({ enabled: false }) };
		(session as unknown as { agent: { streamFunction: StageStreamFn } }).agent = { streamFunction: abortingStreamFn };

		const res = await engine.regenerate();
		assert.equal(res.aborted, true, "应标记为 aborted");
		assert.equal(res.entryId, undefined, "吐正文前中止不得把幕后备忘落盘为正式 assistant 消息");

		// 核对会话分支里没有新增任何 assistant 正式消息
		const assistantMsgs = sessionManager
			.getBranch()
			.filter((e) => e.type === "message" && (e.message as { role?: string } | undefined)?.role === "assistant");
		assert.equal(assistantMsgs.length, 0, "分支上不得出现冒充正文的幕后备忘回复");

		// 核对 stage_perform 的 toolResult 保留了精确 abortReason
		const spToolResult = sessionManager
			.getBranch()
			.map((e) => (e.type === "custom" && e.customType === CONVERSATION_PROCESS_TYPE ? (e.data as { message?: Record<string, unknown> })?.message : null))
			.find((m) => m && m.role === "toolResult" && m.toolName === "stage_perform");
		assert.ok(spToolResult, "应记录 stage_perform toolResult");
		assert.equal((spToolResult!.details as { abortReason?: string } | undefined)?.abortReason, "ws:client-abort(198.51.100.10)");

		// 核对旧变体 story/001-第1拍.md 无损还原，且 WorkspaceRepo 未产生误删旧章的提交
		assert.equal(existsSync(join(sDir, "001-第1拍.md")), true);
		assert.match(readFileSync(join(sDir, "001-第1拍.md"), "utf8"), /橘红火苗/);
		assert.equal(new WorkspaceRepo(ws.dir).list().length, commitsBefore, "重 roll 无产出中止不得拍出误删旧章的新快照");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
