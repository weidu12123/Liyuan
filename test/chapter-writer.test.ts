import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	buildChapterWriterPrompt,
	cleanComposedProse,
	collectPrecedingChapters,
	isChapterNoteRelPath,
	parseWriterSkillSpec,
	readWriterIncludeFiles,
	resolveChapterTargetPath,
	runChapterWriter,
	runStagePerform,
	STAGE_PERFORM_TOOL_NAME,
	STORY_COMPOSE_TOOL_NAME,
	stripMechanicalBlocksForComposerHistory,
	stripNarrativeProtocolBlocks,
	unwrapSkillPayloadText,
} from "../src/stage/chapter-writer.ts";
import { createNovelDelayGuardPlugin } from "../src/kernel/plugins/novel-delay-guard.ts";
import { CARRIER_TOOL_NAME } from "../src/stage/provider-relay.ts";
import type { StageStreamFn } from "../src/stage/engine.ts";
import { applyConfigPatch } from "../server/rest.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";

describe("chapter-writer: path resolution, skill specs & prompt ordering", () => {
	it("resolves bare filename and story/-prefixed path while blocking escapes & subdirs", () => {
		const root = mkdtempSync(join(tmpdir(), "liyuan-cw-path-"));
		const storyDir = join(root, "story");
		mkdirSync(storyDir, { recursive: true });
		try {
			const r1 = resolveChapterTargetPath(storyDir, root, "003-灯下对质.md");
			assert.equal(r1.ok, true);
			if (r1.ok) {
				assert.equal(r1.target.filename, "003-灯下对质.md");
				assert.equal(r1.target.relToWorkspace, "story/003-灯下对质.md");
				assert.equal(r1.target.existed, false);
			}

			const r2 = resolveChapterTargetPath(storyDir, root, "story/003-灯下对质.md");
			assert.equal(r2.ok, true);
			if (r2.ok) assert.equal(r2.target.filename, "003-灯下对质.md");

			assert.equal(resolveChapterTargetPath(storyDir, root, "../memory/evil.md").ok, false);
			assert.equal(resolveChapterTargetPath(storyDir, root, "story/sub/003.md").ok, false);
			assert.equal(resolveChapterTargetPath(storyDir, root, "story/003.txt").ok, false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("parses skill specs with references paths and unwraps readStageSkill JSON payloads", () => {
		assert.deepEqual(parseWriterSkillSpec("prose-craft"), {
			name: "prose-craft",
			key: "prose-craft",
			isReference: false,
		});
		assert.deepEqual(parseWriterSkillSpec("my-style/references/dialogue.md"), {
			name: "my-style",
			file: "references/dialogue.md",
			key: "my-style/references/dialogue.md",
			isReference: true,
		});
		assert.deepEqual(parseWriterSkillSpec("my-style:references/action.md"), {
			name: "my-style",
			file: "references/action.md",
			key: "my-style/references/action.md",
			isReference: true,
		});
		assert.equal(isChapterNoteRelPath("memory/notes/003.md"), true);
		assert.equal(isChapterNoteRelPath("lore/card/001.md"), false);

		const jsonWrapped = JSON.stringify({ name: "prose-craft", content: "活人说话指南正文" });
		assert.equal(unwrapSkillPayloadText(jsonWrapped), "活人说话指南正文");
		assert.equal(unwrapSkillPayloadText("  纯文本指南  "), "纯文本指南");
	});

	it("collects preceding chapters lexicographically and guards include_files against workspace escape & .liyuan/", () => {
		const root = mkdtempSync(join(tmpdir(), "liyuan-cw-docs-"));
		const storyDir = join(root, "story");
		mkdirSync(storyDir, { recursive: true });
		mkdirSync(join(root, "memory", "notes"), { recursive: true });
		mkdirSync(join(root, ".liyuan"), { recursive: true });
		writeFileSync(join(storyDir, "001-开端.md"), "第一章正文。", "utf8");
		writeFileSync(join(storyDir, "002-转折.md"), "第二章正文。", "utf8");
		writeFileSync(join(storyDir, "004-后章.md"), "第四章不应带入。", "utf8");
		writeFileSync(join(root, "memory", "notes", "003.md"), "第三章反推笔记。", "utf8");
		writeFileSync(join(root, ".liyuan", "secret.json"), "{\"secret\":true}", "utf8");
		try {
			const prev = collectPrecedingChapters(storyDir, "003-对峙.md", 1);
			assert.equal(prev.length, 1);
			assert.equal(prev[0]!.label, "002-转折.md");

			const prev2 = collectPrecedingChapters(storyDir, "003-对峙.md", 2);
			assert.deepEqual(
				prev2.map((d) => d.label),
				["001-开端.md", "002-转折.md"],
			);

			const skip = new Set(prev.map((d) => d.absPath));
			const inc = readWriterIncludeFiles(
				root,
				["memory/notes/003.md", "story/002-转折.md", ".liyuan/secret.json", "../outside.md", "missing.md"],
				skip,
			);
			assert.equal(inc.loaded.length, 1);
			assert.equal(inc.loaded[0]!.relPath, "memory/notes/003.md");
			assert.equal(inc.skipped.length, 4);
			assert.ok(inc.skipped.some((s) => s.reason === "internal-meta-forbidden"));
			assert.ok(inc.skipped.some((s) => s.reason === "outside-workspace"));
			assert.ok(inc.skipped.some((s) => s.reason === "duplicate-or-already-included"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("places preceding chapters in real alternating assistant turns and orders final user prompt blocks strictly", () => {
		const { systemPrompt, messages, userPrompt } = buildChapterWriterPrompt({
			targetFilename: "003-灯下对质.md",
			instruction: "写陈司命与老僧在厢房喝茶试探，不掀底牌。",
			customGlobalRules: "保持冷峻写实基调。",
			cardAgents: "拒绝廉价 AI 腔。",
			card: {
				name: "陈司命",
				description: "大理寺少卿，行事克制。",
				personality: "",
				scenario: "",
				firstMes: "",
				mesExample: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				alternateGreetings: [],
				book: [],
			},
			macro: { charName: "陈司命", userName: "顾青" },
			prevChapters: [
				{ label: "001-初入.md", relPath: "001-初入.md", absPath: "/001", content: "第一章正文：长街起雾。" },
				{ label: "002-旧案.md", relPath: "002-旧案.md", absPath: "/002", content: "雨停在檐下。" },
			],
			includeDocs: [
				{ label: "lore/card/05-大慈恩寺.md", relPath: "lore/card/05-大慈恩寺.md", absPath: "/lore", content: "寺中知客院规矩森严。" },
				{ label: "memory/notes/003.md", relPath: "memory/notes/003.md", absPath: "/note", content: "封顶：只试探不翻脸。" },
			],
			styleDocs: [{ label: "memory/style/sample.md", relPath: "memory/style/sample.md", absPath: "/s", content: "【范文A】茶凉在盏底。" }],
			skillRefs: [{ label: "my-style/references/dialogue.md", content: "【范文B】谁也没先开口。" }],
			skills: [{ name: "prose-craft", content: "对白说人话，不背设定。" }],
		});
		// systemPrompt: static base only, no engineering manuals and craft skill moved right before drafting
		assert.ok(systemPrompt.includes("保持冷峻写实基调"));
		assert.ok(systemPrompt.includes("大理寺少卿"));
		assert.ok(!systemPrompt.includes("update_plan"));
		assert.ok(!systemPrompt.includes("json_query"));
		assert.ok(!systemPrompt.includes("bash"));
		assert.ok(!systemPrompt.includes("对白说人话，不背设定。"));

		// Strict user/assistant alternation: user(bg) -> assistant(ch1) -> user(bridge) -> assistant(ch2) -> user(notes+style+craft+brief)
		assert.deepEqual(
			messages.map((m) => m.role),
			["user", "assistant", "user", "assistant", "user"],
		);
		assert.ok(messages[0]!.text.includes("寺中知客院规矩森严。"));
		assert.equal(messages[1]!.text, "第一章正文：长街起雾。");
		assert.equal(messages[3]!.text, "雨停在檐下。");
		assert.equal(messages[4]!.text, userPrompt);

		// Final userPrompt strict ordering: notes < style samples < craft skill < brief
		const idxNote = userPrompt.indexOf("封顶：只试探不翻脸。");
		const idxStyleA = userPrompt.indexOf("【范文A】茶凉在盏底。");
		const idxStyleB = userPrompt.indexOf("【范文B】谁也没先开口。");
		const idxCraft = userPrompt.indexOf("对白说人话，不背设定。");
		const idxBrief = userPrompt.indexOf("写陈司命与老僧在厢房喝茶试探");
		assert.ok(idxNote > -1 && idxStyleA > idxNote && idxStyleB > idxStyleA, "style references should follow notes");
		assert.ok(idxCraft > idxStyleB, "prose-craft should sit immediately before drafting brief");
		assert.ok(idxBrief > idxCraft, "brief should close userPrompt");

		// Zero preceding chapters collapses to single user turn with lore before notes
		const single = buildChapterWriterPrompt({
			targetFilename: "001-开篇.md",
			instruction: "开篇直接进现场。",
			macro: { charName: "陈司命", userName: "顾青" },
			prevChapters: [],
			includeDocs: [
				{ label: "lore/card/05-大慈恩寺.md", relPath: "lore/card/05-大慈恩寺.md", absPath: "/lore", content: "寺中规矩。" },
				{ label: "memory/notes/001.md", relPath: "memory/notes/001.md", absPath: "/note", content: "首章笔记。" },
			],
		});
		assert.deepEqual(single.messages.map((m) => m.role), ["user"]);
		assert.ok(single.userPrompt.indexOf("寺中规矩。") < single.userPrompt.indexOf("首章笔记。"));
	});

	it("strips outer wrapping markdown fence cleanly", () => {
		assert.equal(cleanComposedProse("```markdown\n正文第一段。\n\n正文第二段。\n```"), "正文第一段。\n\n正文第二段。");
		assert.equal(cleanComposedProse("  纯正文不带围栏。  "), "纯正文不带围栏。");
	});
});

describe("chapter-writer: end-to-end execution, skill references, relay & writerModel config", () => {
	it("runs with zero tools, feeds style_files & skill references verbatim, and supports tool-desc packing", async () => {
		const root = mkdtempSync(join(tmpdir(), "liyuan-cw-run-"));
		const storyDir = join(root, "story");
		mkdirSync(storyDir, { recursive: true });
		mkdirSync(join(root, "memory", "notes"), { recursive: true });
		mkdirSync(join(root, "memory", "style"), { recursive: true });
		writeFileSync(join(storyDir, "001-雨夜.md"), "前章尾声：油灯将熄。", "utf8");
		writeFileSync(join(root, "memory", "notes", "002.md"), "推演：二人各藏半句话。", "utf8");
		writeFileSync(join(root, "memory", "style", "ref.md"), "参考原文：檐水滴在石阶上。", "utf8");

		const capturedCalls: Array<{ context: { systemPrompt?: string; messages: unknown[]; tools?: unknown[] }; payload?: Record<string, unknown> }> = [];
		const skillStore: Record<string, string> = {
			"prose-craft": JSON.stringify({ name: "prose-craft", content: "写人话不背设定。" }),
			"my-style/references/dialogue.md": JSON.stringify({ name: "my-style", file: "references/dialogue.md", content: "包内对白范文原文。" }),
		};

		const mockStreamFn: StageStreamFn = (_model, context, options) => {
			const fakeGooglePayload: Record<string, unknown> = {
				contents: (context.messages as Array<{ role: string; content: Array<{ text: string }> }>).map((m) => ({
					role: m.role === "assistant" ? "model" : "user",
					parts: [{ text: String(m.content[0]!.text) }],
				})),
				config: {
					systemInstruction: context.systemPrompt ?? "",
				},
			};
			const onPayload = (options as { onPayload?: (p: unknown) => unknown } | undefined)?.onPayload;
			const finalPayload = (onPayload ? onPayload(fakeGooglePayload) : fakeGooglePayload) as Record<string, unknown>;
			capturedCalls.push({
				context: context as { systemPrompt?: string; messages: unknown[]; tools?: unknown[] },
				payload: finalPayload,
			});

			const prose = "灯芯噼啪爆了一点火星，谁也没先开口。茶水凉在青瓷盏底，映着窗外刚落定的一层薄霜。";
			const msg = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: prose }],
				stopReason: "stop" as const,
			};
			return {
				async *[Symbol.asyncIterator]() {
					yield { type: "text_delta" as const, delta: prose };
					yield { type: "done" as const, message: msg };
				},
				result: async () => msg,
			};
		};

		try {
			// 1. Default mode: zero tools + verbatim style_files + skill reference + custom writerLabel
			const res1 = await runChapterWriter({
				input: {
					path: "story/002-灯下.md",
					instruction: "续写厢房对峙。",
					include_files: ["memory/notes/002.md"],
					style_files: ["memory/style/ref.md"],
					include_skills: ["my-style/references/dialogue.md", "prose-craft"],
				},
				storyDir,
				workspaceDir: root,
				model: { id: "gemini-2.5-pro", provider: "google-proxy", api: "google-generative-ai" },
				writerLabel: "pro-writer",
				auth: {},
				rawStreamFn: mockStreamFn,
				getSkill: (name, file) => skillStore[file ? `${name}/${file}` : name],
				macro: { charName: "角色", userName: "用户" },
			});
			assert.equal(res1.isError, undefined);
			assert.equal(res1.writtenPath, "story/002-灯下.md");
			assert.equal(res1.modelUsed, "google-proxy/pro-writer");
			assert.equal(capturedCalls[0]!.context.tools, undefined);
			const msgs0 = capturedCalls[0]!.context.messages as Array<{ role: string; content: Array<{ text: string }> }>;
			assert.deepEqual(
				msgs0.map((m) => m.role),
				["user", "assistant", "user"],
			);
			assert.equal(msgs0[1]!.content[0]!.text, "前章尾声：油灯将熄。");
			const userSent = String(msgs0[2]!.content[0]!.text);
			assert.ok(userSent.includes("参考原文：檐水滴在石阶上。"));
			assert.ok(userSent.includes("包内对白范文原文。"));
			assert.ok(userSent.includes("写人话不背设定。"));
			assert.equal(readFileSync(join(storyDir, "002-灯下.md"), "utf8").trim(), res1.prose);

			// 2. Anti-censorship tool-desc mode: relay packs clean prompt + assistant prev chapter into single carrier tool
			const res2 = await runChapterWriter({
				input: {
					path: "003-清晨.md",
					instruction: "写天亮后的收场。",
				},
				storyDir,
				workspaceDir: root,
				model: { id: "gemini-test", provider: "google-proxy", api: "google-generative-ai" },
				auth: {},
				rawStreamFn: mockStreamFn,
				relayPolicy: { contextPackMode: "tool-desc", antiRouteShield: "head" },
				macro: { charName: "角色", userName: "用户" },
			});
			assert.equal(res2.isError, undefined);
			const packedCfg = capturedCalls[1]!.payload?.config as {
				tools?: Array<{ functionDeclarations?: Array<{ name?: string; description?: string }> }>;
			};
			const decls = (packedCfg?.tools ?? []).flatMap((g) => g.functionDeclarations ?? []);
			assert.deepEqual(decls.map((d) => d.name), [CARRIER_TOOL_NAME]);
			assert.ok(String(decls[0]?.description ?? "").includes('"role":"assistant"'));
			assert.ok(String(decls[0]?.description ?? "").includes("灯芯噼啪爆了一点火星"));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("novel-delay-guard enforces Two-Try on story_compose just like write", () => {
		const root = mkdtempSync(join(tmpdir(), "liyuan-cw-guard-"));
		const storyDir = join(root, "story");
		mkdirSync(storyDir, { recursive: true });
		try {
			const plugin = createNovelDelayGuardPlugin({
				storyDir,
				memoryDir: join(root, "memory"),
				defaultDir: root,
				guardSkillNames: ["scene-character-analysis"],
				userText: "继续写下一章",
			});

			const first = plugin.preTool?.(
				{ id: "c1", name: STORY_COMPOSE_TOOL_NAME, input: { path: "001-首章.md", instruction: "写第一章" } },
				{} as never,
			);
			assert.ok(first && "action" in first && first.action === "block");
			assert.equal(first.isError, false);

			const second = plugin.preTool?.(
				{ id: "c2", name: STORY_COMPOSE_TOOL_NAME, input: { path: "001-首章.md", instruction: "写第一章" } },
				{} as never,
			);
			assert.equal(second, undefined);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("rest applyConfigPatch validates and clears writerModel and actorModel symmetrically with sideModel", () => {
		const set = applyConfigPatch(DEFAULT_CONFIG, {
			writerModel: { provider: "google-proxy", entry: "gemini-2.5-pro" },
			actorModel: { provider: "google-proxy", entry: "gemini-2.5-flash" },
		});
		assert.deepEqual(set.writerModel, { provider: "google-proxy", entry: "gemini-2.5-pro" });
		assert.deepEqual(set.actorModel, { provider: "google-proxy", entry: "gemini-2.5-flash" });

		const bad = applyConfigPatch(set, { writerModel: { provider: "", entry: "x" }, actorModel: { provider: "a", entry: "" } });
		assert.equal(bad.writerModel, undefined);
		assert.equal(bad.actorModel, undefined);

		const cleared = applyConfigPatch(set, { writerModel: null, actorModel: null });
		assert.equal(cleared.writerModel, undefined);
		assert.equal(cleared.actorModel, undefined);
	});

	it("runStagePerform shares unified clean composer architecture: strips mechanical blocks, shares constantLore in Cold Msg 1, attaches only explicit include_skills in Hot Tail, streams & preserves abort partial", async () => {
		const root = mkdtempSync(join(tmpdir(), "liyuan-rp-perform-"));
		mkdirSync(join(root, "lore", "card"), { recursive: true });
		mkdirSync(join(root, "memory", "rp-notes", "s1"), { recursive: true });
		mkdirSync(join(root, "memory", "style"), { recursive: true });
		try {
			writeFileSync(join(root, "lore", "card", "01-姬如雪.md"), "# 姬如雪\n镇北王嫡女，性子沉静。", "utf8");
			writeFileSync(join(root, "memory", "rp-notes", "s1", "current-beat.md"), "玩家试探她对军饷案的态度；她压住怒意不直说。", "utf8");
			writeFileSync(join(root, "memory", "style", "sample.md"), "范文：门闩轻磕一声，风卷着雪沫扑进来。", "utf8");

			// 清洗历史机械标签
			const dirtyHistory = "<descriptive_analysis>内部推演</descriptive_analysis>\n正文内容：灯影摇曳。\n<normal_status>hp:100</normal_status>";
			assert.equal(stripMechanicalBlocksForComposerHistory(dirtyHistory), "灯影摇曳。");

			const capturedCalls: Array<{ context: { systemPrompt?: string; messages?: unknown[]; tools?: unknown } }> = [];
			const mockStreamFn: StageStreamFn = (_model, context) => {
				capturedCalls.push({ context: context as { systemPrompt?: string; messages?: unknown[]; tools?: unknown } });
				const prose = "姬如雪把茶盏往案边挪开半寸，抬眼看你：“世子问起北疆粮草，倒是比兵部还急。”";
				const msg = {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: prose }],
					stopReason: "stop" as const,
					timestamp: Date.now(),
				};
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "text_delta", delta: prose };
						yield { type: "done", message: msg };
					},
					result: async () => msg,
				} as never;
			};

			const streamed: string[] = [];
			const res = await runStagePerform({
				input: {
					instruction: "姬如雪不正面接招，借茶盏反探一句。",
					include_files: ["lore/card/01-姬如雪.md", "memory/rp-notes/s1/current-beat.md"],
					style_files: ["memory/style/sample.md"],
					include_skills: ["my-craft"],
					beat_weight: "heavy",
				},
				workspaceDir: root,
				model: { id: "gemini-2.5-flash", provider: "google-proxy", api: "google-generative-ai" },
				actorLabel: "flash-actor",
				auth: {},
				rawStreamFn: mockStreamFn,
				card: { name: "姬如雪", description: "镇北王嫡女。", book: [] } as never,
				constantLore: [{ uid: 1, comment: "大块蓝灯", content: "CONSTANT_LORE_SHARED_WITH_MAIN", keys: [], enabled: true, constant: true } as never],
				lastUserText: "我把粮草折子推到她面前。",
				prevBeats: [
					{ role: "user", text: "我走进暖阁。" },
					{ role: "assistant", text: dirtyHistory },
				],
				getSkill: (name) =>
					name === "my-craft" ? JSON.stringify({ name: "my-craft", content: "MY_CRAFT_SENTINEL：写活人气口。" }) : undefined,
				onTextDelta: (d) => streamed.push(d),
				macro: { charName: "姬如雪", userName: "沈舟" },
			});

			assert.equal(res.isError, undefined);
			assert.equal(res.modelUsed, "google-proxy/flash-actor");
			assert.equal(capturedCalls[0]!.context.tools, undefined, "脱壳子代理默认零业务工具");
			const msgs = capturedCalls[0]!.context.messages as Array<{ role: string; content: Array<{ text: string }> }>;
			// Msg 1 含冷背景（与主 Agent 一致的蓝灯 + 精选 lore/）；中间轮含清洗后的前文；末条 user 含水下推演单 + 范文 + 显式指定的临笔技能 + 简令
			const firstMsg = msgs[0]!.content[0]!.text;
			const lastMsg = msgs[msgs.length - 1]!.content[0]!.text;
			assert.ok(firstMsg.includes("CONSTANT_LORE_SHARED_WITH_MAIN"), "生效蓝灯与主 Agent 一致进入冷背景 Msg 1");
			assert.ok(firstMsg.includes("镇北王嫡女，性子沉静"), "精选 lore/ 进入冷背景 Msg 1");
			assert.ok(!lastMsg.includes("镇北王嫡女，性子沉静"), "精选 lore/ 不挤占末尾热区");
			assert.ok(!JSON.stringify(msgs).includes("<descriptive_analysis>"), "前文机械标签已剥离");
			assert.ok(lastMsg.includes("本拍水下演前推演笔记"), "水下推演单在末尾热区");
			assert.ok(lastMsg.includes("门闩轻磕一声"), "参考范文在末尾热区");
			assert.ok(lastMsg.includes("MY_CRAFT_SENTINEL"), "显式指定的 include_skills 进入起笔前最后一步");
			assert.ok(lastMsg.indexOf("本拍水下演前推演笔记") < lastMsg.indexOf("MY_CRAFT_SENTINEL"));
			assert.ok(streamed.join("").includes("比兵部还急"));

			// 中止保留已流出残稿
			const abortCtl = new AbortController();
			const abortStreamFn: StageStreamFn = () => ({
				async *[Symbol.asyncIterator]() {
					yield { type: "text_delta", delta: "半截戏文已流出。" };
					abortCtl.abort();
					yield {
						type: "done",
						message: { role: "assistant", content: [{ type: "text", text: "半截戏文已流出。" }], stopReason: "aborted", timestamp: Date.now() },
					};
				},
				result: async () => ({ role: "assistant", content: [], stopReason: "aborted", timestamp: Date.now() }),
			}) as never;
			const abortedRes = await runStagePerform({
				input: { instruction: "继续。", beat_weight: "light" },
				workspaceDir: root,
				model: { id: "gemini-2.5-flash", provider: "google-proxy", api: "google-generative-ai" },
				auth: {},
				rawStreamFn: abortStreamFn,
				relayPolicy: { refusalRetry: false },
				lastUserText: "我点头。",
				macro: { charName: "姬如雪", userName: "沈舟" },
				signal: abortCtl.signal,
			});
			assert.equal(abortedRes.aborted, true);
			assert.equal(abortedRes.prose, "半截戏文已流出。");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("节点 3 writerRules 进入末尾热区起笔前最后一步并完成 {{user}}/{{char}} 宏替换", () => {
		const { userPrompt } = buildChapterWriterPrompt({
			mode: "roleplay",
			instruction: "",
			macro: { charName: "姬如雪", userName: "沈舟" },
			lastUserText: "我推门进去。",
			prevChapters: [],
			prevBeats: [],
			includeDocs: [
				{
					label: "memory/notes/beat-01.md",
					relPath: "memory/notes/beat-01.md",
					absPath: "/tmp/memory/notes/beat-01.md",
					content: "水下笔记：她不愿提前露底。",
				},
			],
			writerRules: "## 叙事人称：第二人称（你）\n\n称呼 {{user}} 用「你」，称呼 {{char}} 用名字或「她」。",
		});
		assert.ok(userPrompt.includes("【执笔规则】"), "节点 3 执笔规则写入末尾热区");
		assert.ok(userPrompt.includes("称呼 沈舟 用「你」，称呼 姬如雪 用名字或「她」"), "宏占位符已完成替换");
		assert.ok(
			userPrompt.indexOf("水下笔记：她不愿提前露底") < userPrompt.indexOf("【执笔规则】"),
			"执笔规则排在水下笔记之后、直接起笔之前",
		);
		assert.ok(
			userPrompt.indexOf("【执笔规则】") < userPrompt.indexOf("现在请直接承接玩家输入"),
			"执笔规则紧贴最终起笔指令之前",
		);
	});

	it("readWriterIncludeFiles：开场白 greetings/*.md 与 story/*.md 末尾残留 <tableEdit> 仅剥离协议标签而不整篇误杀，lore/ 协议仍整条过滤", () => {
		const root = mkdtempSync(join(tmpdir(), "liyuan-cw-proto-strip-"));
		mkdirSync(join(root, "greetings"), { recursive: true });
		mkdirSync(join(root, "lore"), { recursive: true });
		try {
			writeFileSync(
				join(root, "greetings", "00-default.md"),
				"星澜正蹲在垃圾桶后压低声音抱怨，雨点砸在铁皮棚顶上。\n\n<tableEdit>\ninsertRow(0, { name: '星澜' })\n</tableEdit>\n<tableEdit>",
				"utf8",
			);
			writeFileSync(
				join(root, "lore", "mvu-rules.md"),
				"每次回复末尾必须输出 <UpdateVariable><JSONPatch>[]</JSONPatch></UpdateVariable>",
				"utf8",
			);
			const res = readWriterIncludeFiles(root, ["greetings/00-default.md", "lore/mvu-rules.md"], new Set());
			assert.equal(res.loaded.length, 1, "greetings/00-default.md 不应因末尾 <tableEdit> 被整篇过滤");
			assert.equal(res.loaded[0]!.relPath, "greetings/00-default.md");
			assert.ok(res.loaded[0]!.content.includes("星澜正蹲在垃圾桶后"));
			assert.ok(!res.loaded[0]!.content.includes("tableEdit"));
			assert.ok(!res.loaded[0]!.content.includes("insertRow"));
			assert.deepEqual(res.skipped, [{ path: "lore/mvu-rules.md", reason: "protocol-entry-filtered" }]);
			assert.equal(stripNarrativeProtocolBlocks("正文。<UpdateVariable>x</UpdateVariable>\n</tableEdit>"), "正文。");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
