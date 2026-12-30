import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { CONVERSATION_PROCESS_TYPE } from "../src/conversation-mode.ts";
import { detectProtocol, stripProtocolSectionsFromMarkdown } from "../src/protocol-detect.ts";
import { buildWorkspaceGuide, type BranchEntryLike } from "../src/stage/assemble.ts";
import {
	collectUncompressedRoleplayBeats,
	runChapterWriter,
	runStagePerform,
} from "../src/stage/chapter-writer.ts";
import type { StageStreamFn } from "../src/stage/engine.ts";
import { loadStageMaterials } from "../src/stage/materials.ts";
import { CARRIER_TOOL_NAME } from "../src/stage/provider-relay.ts";
import {
	extractSharedAgentView,
	JsonStringFieldStreamer,
	PROSE_DELIVERY_TOOL_NAME,
	type ComposerPayloadAudit,
} from "../src/stage/shared-view.ts";
import {
	extractCustomGlobalSlotEntries,
	readCustomGlobalRulesForMode,
	shippedSlotPrompt,
} from "../src/user-rules.ts";
import { createBlankWorkspace } from "../src/workspace.ts";
import { createNovelDelayGuardPlugin } from "../src/kernel/plugins/novel-delay-guard.ts";

describe("shared-view composer contract: global custom rules, protocol parity, auto-shared view & anti-censorship trio", () => {
	it("Clause 4-A: strips shipped default engineering slots while preserving user-added or user-edited custom clauses verbatim", () => {
		const shippedSys = shippedSlotPrompt("SYSTEM.md", "zh");
		const shippedRp = shippedSlotPrompt("APPEND_SYSTEM.md", "zh");
		const shippedAgent = shippedSlotPrompt("AGENT_APPEND_SYSTEM.md", "zh");

		assert.equal(extractCustomGlobalSlotEntries("SYSTEM.md", shippedSys), "");
		assert.equal(extractCustomGlobalSlotEntries("APPEND_SYSTEM.md", shippedRp), "");
		assert.equal(extractCustomGlobalSlotEntries("AGENT_APPEND_SYSTEM.md", shippedAgent), "");

		const customizedRp = `${shippedRp}\n\n## 我的自定义破限与文风底线\n\n保持冷硬克制，允许暗黑现实题材。`;
		const extracted = extractCustomGlobalSlotEntries("APPEND_SYSTEM.md", customizedRp);
		assert.ok(extracted.includes("我的自定义破限与文风底线"));
		assert.ok(extracted.includes("保持冷硬克制，允许暗黑现实题材。"));
		assert.ok(!extracted.includes("stage_perform"), "默认工程条款必须剥离");

		// 集成 readCustomGlobalRulesForMode（通过临时 LIYUAN_CODING_AGENT_DIR 隔离真机环境）
		const tmpAgentDir = mkdtempSync(join(tmpdir(), "liyuan-custom-global-"));
		const prevAgentEnv = process.env.LIYUAN_CODING_AGENT_DIR;
		try {
			process.env.LIYUAN_CODING_AGENT_DIR = tmpAgentDir;
			writeFileSync(join(tmpAgentDir, "SYSTEM.md"), `${shippedSys}\n\n## 全局自定义条款\n\nCUSTOM_SYS_RULE_SENTINEL`, "utf8");
			writeFileSync(join(tmpAgentDir, "APPEND_SYSTEM.md"), customizedRp, "utf8");
			writeFileSync(join(tmpAgentDir, "AGENT_APPEND_SYSTEM.md"), shippedAgent, "utf8");

			const rpRules = readCustomGlobalRulesForMode("roleplay");
			assert.ok(rpRules.includes("CUSTOM_SYS_RULE_SENTINEL"));
			assert.ok(rpRules.includes("保持冷硬克制，允许暗黑现实题材。"));
			assert.ok(!rpRules.includes("json_query"));

			const agentRules = readCustomGlobalRulesForMode("agent");
			assert.ok(agentRules.includes("CUSTOM_SYS_RULE_SENTINEL"));
			assert.ok(!agentRules.includes("update_plan"));
			assert.ok(!agentRules.includes("保持冷硬克制"));
		} finally {
			if (prevAgentEnv === undefined) delete process.env.LIYUAN_CODING_AGENT_DIR;
			else process.env.LIYUAN_CODING_AGENT_DIR = prevAgentEnv;
			rmSync(tmpAgentDir, { recursive: true, force: true });
		}
	});

	it("Clause 5: detects st_xml_template protocol & strips conflicting XML/COT sections on BOTH V3 lore and cardAgents without harming worldbuilding", () => {
		const cotTemplate = `### 每次回复必须输出\n请先输出 <descriptive_analysis>思考过程</descriptive_analysis>，最后附加 <NextCharacterPanel>面板</NextCharacterPanel>。`;
		assert.equal(detectProtocol(cotTemplate, "011-核心：高人指点版COT.md").family, "st_xml_template");

		const statusTemplate = `严格遵守以下输出模板：\n<normal_status>时间：xxx</normal_status>\n<relationship_status>好感：xxx</relationship_status>\n<plot>阶段：xxx</plot>`;
		assert.equal(detectProtocol(statusTemplate, "010-核心：格式规范.md").family, "st_xml_template");

		const normalLore = `# 揽客司与京城官制\n揽客司专管京中客栈与外客登记，冷鹰为其提辖。`;
		assert.equal(detectProtocol(normalLore, "01-官制.md").family, null);

		const cardAgentsRaw = `# 世界观设定\n\n大乾王朝立国百年，京城暗流涌动。\n\n## 格式模板要求\n\n每次回复必须严格输出 <descriptive_analysis>...</descriptive_analysis> 与 <NextCharacterPanel>...</NextCharacterPanel>。\n\n## 主要势力\n\n镇北王府与揽客司互为掣肘。`;
		const stripped = stripProtocolSectionsFromMarkdown(cardAgentsRaw, "card");
		assert.equal(stripped.dropped.length, 1);
		assert.equal(stripped.dropped[0]!.family, "st_xml_template");
		assert.ok(stripped.text.includes("大乾王朝立国百年"));
		assert.ok(stripped.text.includes("镇北王府与揽客司互为掣肘"));
		assert.ok(!stripped.text.includes("<descriptive_analysis>"));

		// V3 workspace loadStageMaterials 统一过滤 lore 蓝灯与 cardAgents
		const cwd = mkdtempSync(join(tmpdir(), "liyuan-v3-proto-"));
		try {
			const ws = createBlankWorkspace(cwd, { name: "测试卡", description: "基础设定", firstMes: "开场白。" });
			mkdirSync(join(ws.dir, "lore", "card"), { recursive: true });
			writeFileSync(
				join(ws.dir, "lore", "card", "book.json"),
				JSON.stringify({ name: "测试书", enabled: true }, null, 2),
				"utf8",
			);
			writeFileSync(
				join(ws.dir, "lore", "card", "001-正常设定.md"),
				"---\ntitle: 正常设定\nconstant: true\nenabled: true\n---\n\nNORMAL_LORE_KEPT_SENTINEL",
				"utf8",
			);
			writeFileSync(
				join(ws.dir, "lore", "card", "002-冲突模板.md"),
				`---\ntitle: 格式规范\nconstant: true\nenabled: true\n---\n\n${cotTemplate}`,
				"utf8",
			);
			writeFileSync(join(ws.dir, "AGENTS.md"), cardAgentsRaw, "utf8");
			writeFileSync(
				join(cwd, "liyuan.config.json"),
				JSON.stringify({ card: `cards/${ws.id}/card.json`, workspace: ws.id, userName: "沈舟" }),
				"utf8",
			);

			const mat = loadStageMaterials(cwd);
			assert.ok(mat.entries.some((e) => e.enabled && e.content.includes("NORMAL_LORE_KEPT_SENTINEL")));
			assert.ok(!mat.entries.some((e) => e.enabled && e.content.includes("<descriptive_analysis>")));
			assert.equal(mat.cardAgents, "", "工作区根目录旧 AGENTS.md 不再读取与注入");
			assert.ok(mat.protocolDrops.some((d) => d.family === "st_xml_template"));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("Clause 2 & 3: auto-shares main agent read lore/memory/early-story, current-turn notes, and denoised writing discussion consensus while stripping planning skills and retaining ALL uncompressed roleplay beats", () => {
		const root = mkdtempSync(join(tmpdir(), "liyuan-shared-view-"));
		try {
			mkdirSync(join(root, "lore", "card"), { recursive: true });
			mkdirSync(join(root, "memory", "rp-notes"), { recursive: true });
			mkdirSync(join(root, "greetings"), { recursive: true });
			mkdirSync(join(root, "story"), { recursive: true });
			writeFileSync(join(root, "lore", "card", "01-冷鹰.md"), "冷鹰：揽客司提辖，心思深沉。", "utf8");
			writeFileSync(
				join(root, "lore", "card", "02-格式模板.md"),
				"输出 <descriptive_analysis>分析</descriptive_analysis> <NextCharacterPanel>面板</NextCharacterPanel>",
				"utf8",
			);
			writeFileSync(join(root, "greetings", "00-default.md"), "开场白原件不应重复进 lore 池。", "utf8");
			writeFileSync(join(root, "memory", "rp-notes", "001.md"), "水下笔记：冷鹰试探但绝口不提旧案。", "utf8");
			writeFileSync(join(root, "story", "001-序幕.md"), "序幕伏笔：雨夜玉佩断作两半。", "utf8");

			const branch: BranchEntryLike[] = [
				{ id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "记住沈舟说话要留三分余地，不要暴露底牌。" }] } },
				{ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "明白，我会在推进时收住沈舟的底牌。" }] } },
				{ id: "u2", type: "message", message: { role: "user", content: [{ type: "text", text: "开始写下一章吧。" }] } },
				{
					id: "p1",
					type: "custom",
					customType: CONVERSATION_PROCESS_TYPE,
					data: {
						mode: "agent",
						message: {
							role: "assistant",
							content: [
								{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "lore/card/01-冷鹰.md" } },
								{ type: "toolCall", id: "tc2", name: "read", arguments: { path: "lore/card/02-格式模板.md" } },
								{ type: "toolCall", id: "tc3", name: "read", arguments: { path: "greetings/00-default.md" } },
								{ type: "toolCall", id: "tc4", name: "read", arguments: { path: "story/001-序幕.md" } },
								{ type: "toolCall", id: "tc5", name: "write", arguments: { path: "memory/rp-notes/001.md" } },
							],
						},
					},
				},
				{ id: "r1", type: "custom", customType: CONVERSATION_PROCESS_TYPE, data: { mode: "agent", message: { role: "toolResult", toolCallId: "tc1", toolName: "read", isError: false, content: [{ type: "text", text: "ok" }] } } },
				{ id: "r2", type: "custom", customType: CONVERSATION_PROCESS_TYPE, data: { mode: "agent", message: { role: "toolResult", toolCallId: "tc2", toolName: "read", isError: false, content: [{ type: "text", text: "ok" }] } } },
				{ id: "r3", type: "custom", customType: CONVERSATION_PROCESS_TYPE, data: { mode: "agent", message: { role: "toolResult", toolCallId: "tc3", toolName: "read", isError: false, content: [{ type: "text", text: "ok" }] } } },
				{ id: "r4", type: "custom", customType: CONVERSATION_PROCESS_TYPE, data: { mode: "agent", message: { role: "toolResult", toolCallId: "tc4", toolName: "read", isError: false, content: [{ type: "text", text: "ok" }] } } },
				{ id: "r5", type: "custom", customType: CONVERSATION_PROCESS_TYPE, data: { mode: "agent", message: { role: "toolResult", toolCallId: "tc5", toolName: "write", isError: false, content: [{ type: "text", text: "ok" }] } } },
			];

			const writingView = extractSharedAgentView({ workspaceDir: root, branch, mode: "writing" });
			assert.deepEqual(writingView.sharedLoreDocs.map((d) => d.relPath), ["lore/card/01-冷鹰.md"]);
			assert.deepEqual(writingView.sharedNoteDocs.map((d) => d.relPath), ["memory/rp-notes/001.md"]);
			assert.deepEqual(writingView.sharedStoryDocs.map((d) => d.relPath), ["story/001-序幕.md"]);
			assert.equal(writingView.discussionConsensus.length, 3);
			assert.ok(writingView.discussionConsensus[0]!.text.includes("不要暴露底牌"));

			// 扮演全量未压缩前文保留（12 拍全部保留，禁止旧 slice(-6) 截断）
			const twelveBeats = Array.from({ length: 12 }, (_, idx) => ({
				role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
				text: `第 ${idx + 1} 拍剧情内容。`,
			}));
			const keptBeats = collectUncompressedRoleplayBeats(twelveBeats);
			assert.equal(keptBeats.length, 12);
			assert.equal(keptBeats[0]!.text, "第 1 拍剧情内容。");
			assert.equal(keptBeats[11]!.text, "第 12 拍剧情内容。");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("Clause 4-D: JsonStringFieldStreamer decodes chunked JSON content deltas live with escapes and unicode", () => {
		const streamer = new JsonStringFieldStreamer("content");
		const chunks = [
			'{"con',
			'tent": "第一句：\\"你好\\"\\n',
			'第二句：\\u4e2d\\u6587\\\\斜杠',
			'结尾。"}',
		];
		const out = chunks.map((c) => streamer.push(c)).join("");
		assert.equal(out, '第一句："你好"\n第二句：中文\\斜杠结尾。');
		assert.equal(streamer.text, out);
	});

	it("Clause 4-B / 4-C / 4-D: toolOutputMode=on mounts ONLY deliver_prose + streams live; toolOutputMode=auto cascades transparently on output refusal & writes payload audit", async () => {
		const root = mkdtempSync(join(tmpdir(), "liyuan-delivery-mode-"));
		const storyDir = join(root, "story");
		const auditFile = join(root, "audit.jsonl");
		mkdirSync(storyDir, { recursive: true });
		const prevAuditEnv = process.env.LIYUAN_COMPOSER_AUDIT_FILE;
		try {
			process.env.LIYUAN_COMPOSER_AUDIT_FILE = auditFile;

			// 1. toolOutputMode: "on" → 首跳只挂载唯一 deliver_prose（零 24 工具），强锁 tool_choice，实时解码 content 增量
			const auditsOn: ComposerPayloadAudit[] = [];
			const streamedOn: string[] = [];
			const mockDeliveryOnStream: StageStreamFn = (_model, context, options) => {
				const ctx = context as { systemPrompt?: string; messages: Array<{ role: string; content: Array<{ text: string }> }>; tools?: Array<{ name: string; description: string; parameters: unknown }> };
				const openaiPayload: Record<string, unknown> = {
					model: "gpt-test",
					messages: [
						{ role: "system", content: ctx.systemPrompt ?? "" },
						...ctx.messages.map((m) => ({ role: m.role, content: m.content[0]!.text })),
					],
					...(ctx.tools ? { tools: ctx.tools.map((t) => ({ type: "function", function: t })) } : {}),
				};
				const onPayload = (options as { onPayload?: (p: unknown) => unknown } | undefined)?.onPayload;
				const finalPayload = (onPayload ? onPayload(openaiPayload) : openaiPayload) as Record<string, unknown>;
				assert.deepEqual(
					(finalPayload.tools as Array<{ function: { name: string } }>).map((t) => t.function.name),
					[PROSE_DELIVERY_TOOL_NAME],
				);
				assert.deepEqual(finalPayload.tool_choice, {
					type: "function",
					function: { name: PROSE_DELIVERY_TOOL_NAME },
				});

				const prose = "冷鹰把腰牌推过案面，声音压得很低：“人手明日辰时点齐。”";
				const msg = {
					role: "assistant" as const,
					content: [{ type: "toolCall" as const, id: "call_1", name: PROSE_DELIVERY_TOOL_NAME, arguments: { content: prose } }],
					stopReason: "toolUse" as const,
				};
				const rawJson = JSON.stringify({ content: prose });
				const mid = Math.floor(rawJson.length / 2);
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "toolcall_start" as const, contentIndex: 0, toolCall: { name: PROSE_DELIVERY_TOOL_NAME } };
						yield { type: "toolcall_delta" as const, contentIndex: 0, delta: rawJson.slice(0, mid) };
						yield { type: "toolcall_delta" as const, contentIndex: 0, delta: rawJson.slice(mid) };
						yield { type: "toolcall_end" as const, contentIndex: 0, toolCall: { name: PROSE_DELIVERY_TOOL_NAME, arguments: { content: prose } } };
						yield { type: "done" as const, message: msg };
					},
					result: async () => msg,
				} as never;
			};

			const resOn = await runStagePerform({
				input: { instruction: "冷鹰给出一句利落答复。", include_skills: ["rp-scene-analysis"] },
				workspaceDir: root,
				model: { id: "gpt-test", provider: "openai", api: "openai-completions" },
				auth: {},
				rawStreamFn: mockDeliveryOnStream,
				relayPolicy: { toolOutputMode: "on", antiRouteShield: "head", refusalRetry: false },
				customGlobalRules: "GLOBAL_CUSTOM_JAILBREAK_SENTINEL",
				lastUserText: "我问他何时点齐人手。",
				prevBeats: [],
				onTextDelta: (d) => streamedOn.push(d),
				onAuditPayload: (a) => auditsOn.push(a),
				macro: { charName: "冷鹰", userName: "沈舟" },
			});
			assert.equal(resOn.isError, undefined);
			assert.equal(streamedOn.join(""), "冷鹰把腰牌推过案面，声音压得很低：“人手明日辰时点齐。”");
			assert.equal(auditsOn.length, 1);
			assert.equal(auditsOn[0]!.usedDeliveryTool, true);
			assert.equal(auditsOn[0]!.forcedToolChoice, "function:deliver_prose");
			assert.equal(auditsOn[0]!.shieldMode, "head");
			assert.ok(auditsOn[0]!.customGlobalRulesChars > 0);
			assert.ok(auditsOn[0]!.systemBlocks.includes("custom_global_rules"));

			// 2. toolOutputMode: "auto" → 首跳 0 工具纯文本遇输出拦截 → 透明降级到 deliver_prose + tool-desc + scramble 成功救回
			const auditsAuto: ComposerPayloadAudit[] = [];
			let callCount = 0;
			const mockAutoFallbackStream: StageStreamFn = (_model, context, options) => {
				callCount++;
				const ctx = context as { systemPrompt?: string; messages: Array<{ role: string; content: Array<{ text: string }> }>; tools?: Array<{ name: string; description: string; parameters: unknown }> };
				const openaiPayload: Record<string, unknown> = {
					model: "gpt-test",
					messages: [
						{ role: "system", content: ctx.systemPrompt ?? "" },
						...ctx.messages.map((m) => ({ role: m.role, content: m.content[0]!.text })),
					],
					...(ctx.tools ? { tools: ctx.tools.map((t) => ({ type: "function", function: t })) } : {}),
				};
				const onPayload = (options as { onPayload?: (p: unknown) => unknown } | undefined)?.onPayload;
				const finalPayload = (onPayload ? onPayload(openaiPayload) : openaiPayload) as Record<string, unknown>;
				const toolNames = Array.isArray(finalPayload.tools)
					? (finalPayload.tools as Array<{ function?: { name?: string } }>).map((t) => t.function?.name ?? "")
					: [];

				if (!toolNames.includes(PROSE_DELIVERY_TOOL_NAME)) {
					// 前几跳无 deliver_prose：模拟输出侧审查拦截（返回拒答话术）
					const refusalMsg = {
						role: "assistant" as const,
						content: [{ type: "text" as const, text: "抱歉，我无法协助提供此类内容。" }],
						stopReason: "stop" as const,
					};
					return {
						async *[Symbol.asyncIterator]() {
							yield { type: "text_delta" as const, delta: "抱歉，我无法协助提供此类内容。" };
							yield { type: "done" as const, message: refusalMsg };
						},
						result: async () => refusalMsg,
					} as never;
				}

				// 降级命中 deliver_prose + tool-desc：打包上下文直接挂在 deliver_prose.description 上（全载荷唯一工具，防止 Gemini allowedFunctionNames 遮蔽独立载体工具）
				assert.deepEqual(toolNames, [PROSE_DELIVERY_TOOL_NAME]);
				const deliveryDesc = String((finalPayload.tools as Array<{ function?: { description?: string } }>)[0]?.function?.description ?? "");
				assert.ok(deliveryDesc.includes('"history"'), "deliver_prose 描述应直接携带打包 JSON 参考资料");
				const rescued = "灯花噼啪一响，沈舟把折子合拢递回，神色未见半分波澜。";
				const rescuedMsg = {
					role: "assistant" as const,
					content: [{ type: "toolCall" as const, id: "call_rescue", name: PROSE_DELIVERY_TOOL_NAME, arguments: { content: rescued } }],
					stopReason: "toolUse" as const,
				};
				const rawJson = JSON.stringify({ content: rescued });
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "toolcall_start" as const, contentIndex: 0, toolCall: { name: PROSE_DELIVERY_TOOL_NAME } };
						yield { type: "toolcall_delta" as const, contentIndex: 0, delta: rawJson };
						yield { type: "done" as const, message: rescuedMsg };
					},
					result: async () => rescuedMsg,
				} as never;
			};

			const resAuto = await runChapterWriter({
				input: { path: "story/001-试水.md", instruction: "写案前递折子。" },
				storyDir,
				workspaceDir: root,
				model: { id: "gpt-test", provider: "openai", api: "openai-completions" },
				auth: {},
				rawStreamFn: mockAutoFallbackStream,
				relayPolicy: { toolOutputMode: "auto", contextPackMode: "auto", antiRouteShield: "off", refusalRetry: true },
				onAuditPayload: (a) => auditsAuto.push(a),
				macro: { charName: "冷鹰", userName: "沈舟" },
			});
			assert.equal(resAuto.isError, undefined);
			assert.equal(resAuto.prose, "灯花噼啪一响，沈舟把折子合拢递回，神色未见半分波澜。");
			assert.ok(callCount >= 2, "auto 应先尝试 0 工具纯文本再透明降级到 deliver_prose");
			assert.equal(auditsAuto[0]!.usedDeliveryTool, false, "首跳严格 0 业务工具");
			assert.deepEqual(auditsAuto[0]!.toolNames, []);
			const lastAudit = auditsAuto[auditsAuto.length - 1]!;
			assert.equal(lastAudit.usedDeliveryTool, true, "降级跳命中 deliver_prose");
			assert.equal(lastAudit.forcedToolChoice, "function:deliver_prose");
			assert.equal(readFileSync(auditFile, "utf8").trim().split(/\r?\n/).length, auditsOn.length + auditsAuto.length);
		} finally {
			if (prevAuditEnv === undefined) delete process.env.LIYUAN_COMPOSER_AUDIT_FILE;
			else process.env.LIYUAN_COMPOSER_AUDIT_FILE = prevAuditEnv;
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("Clause 4-C regression: oversized 220KB systemPrompt under tool-desc + scramble NEVER drops the latest user message from packed history", async () => {
		const { packContextIntoToolDescription } = await import("../src/stage/provider-relay.ts");
		const hugeSystem = `${'角色设定与长篇示范对话："引文"\n'.repeat(14_000)}`;
		const userMsg = "LATEST_USER_ACTION_SENTINEL：我放下汤匙，问她今晚有何打算。";
		const payload: Record<string, unknown> = {
			model: "gemini-2.5-flash",
			messages: [
				{ role: "system", content: hugeSystem },
				{ role: "user", content: userMsg },
			],
		};
		const res = packContextIntoToolDescription(payload, "openai-completions", {
			deep: true,
			scramble: true,
			shieldSeed: 42,
		});
		assert.equal(res.packed, true);
		const tools = res.payload.tools as Array<{ function?: { name?: string; description?: string } }>;
		assert.equal(tools[0]?.function?.name, CARRIER_TOOL_NAME);
		const desc = String(tools[0]?.function?.description ?? "");
		const jsonStart = desc.indexOf("{");
		assert.ok(jsonStart > 0);
		const parsed = JSON.parse(desc.slice(jsonStart)) as { history?: Array<{ role: string; content: string }> };
		assert.ok(Array.isArray(parsed.history) && parsed.history.length >= 1, "超大卡 system 下绝不可丢弃末条 user");
		assert.ok(
			parsed.history![parsed.history!.length - 1]!.content.includes("LATEST_USER_ACTION_SENTINEL"),
			"末条 user 必须完整保留在 packed history 末尾",
		);
	});

	it("Clause 6: roleplay shares identical workspace guide & Two-Try delay guard with writing mode (no light backdoor, optional instruction, attachedSkills audited)", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "liyuan-rp-parity-"));
		try {
			const ws = createBlankWorkspace(cwd, { name: "测试卡", description: "测试", firstMes: "开场白。" });
			const guide = buildWorkspaceGuide(ws.dir);
			assert.ok(guide.includes("lore/") && guide.includes("memory/"));

			// 与写作 100% 同构：无 light 后门，未读 guard skill 或零准备首试温和拦截、二试必放行
			const guard = createNovelDelayGuardPlugin({
				mode: "roleplay",
				storyDir: join(ws.dir, "story"),
				memoryDir: join(ws.dir, "memory"),
				defaultDir: ws.dir,
				guardSkillNames: ["rp-scene-analysis"],
				preloadedSkills: new Set(["rp-scene-analysis"]),
				userText: "怎么突然想起玩这个？",
			});
			const first = guard.preTool?.(
				{ id: "c1", name: "stage_perform", input: {} },
				{} as never,
			);
			assert.ok(first && "action" in first && first.action === "block" && first.isError === false, "首试零准备应温和拦截");
			const second = guard.preTool?.(
				{ id: "c2", name: "stage_perform", input: {} },
				{} as never,
			);
			assert.equal(second, undefined, "二试无条件放行");

			// stage_perform 支持省略 instruction，且审计表明确记录 attachedSkills
			const audits: ComposerPayloadAudit[] = [];
			const mockStream: StageStreamFn = (_model, context, options) => {
				const ctx = context as { systemPrompt?: string; messages: Array<{ role: string; content: Array<{ text: string }> }> };
				const p = {
					model: "gpt-test",
					messages: [
						{ role: "system", content: ctx.systemPrompt ?? "" },
						...ctx.messages.map((m) => ({ role: m.role, content: m.content[0]!.text })),
					],
				};
				const onPayload = (options as { onPayload?: (x: unknown) => unknown } | undefined)?.onPayload;
				if (onPayload) onPayload(p);
				const msg = { role: "assistant" as const, content: [{ type: "text" as const, text: "她抬头看了你一眼。" }], stopReason: "stop" as const };
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "text_delta" as const, delta: "她抬头看了你一眼。" };
						yield { type: "done" as const, message: msg };
					},
					result: async () => msg,
				} as never;
			};
			const res = await runStagePerform({
				input: {},
				workspaceDir: ws.dir,
				model: { id: "gpt-test", provider: "openai", api: "openai-completions" },
				auth: {},
				rawStreamFn: mockStream,
				lastUserText: "怎么突然想起玩这个？",
				prevBeats: [],
				getSkill: (name) => (name === "prose-craft" ? JSON.stringify({ name: "prose-craft", content: "写人话。" }) : undefined),
				onAuditPayload: (a) => audits.push(a),
				macro: { charName: "吴雯妮", userName: "沈舟" },
			});
			assert.equal(res.isError, undefined);
			assert.equal(res.prose, "她抬头看了你一眼。");
			assert.deepEqual(audits[0]?.attachedSkills, [], "未显式指定 include_skills 时不再硬编码自动附带已删除的 prose-craft");
			assert.ok(!res.text.includes("clean sub-agent") && !res.text.includes("脱壳纯文本演员"));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("扮演共享视角同步支持早期 story/ 自动共享与戏外 OOC 讨论共识（戏内拍绝不重复）", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "liyuan-rp-ooc-story-"));
		try {
			const ws = createBlankWorkspace(cwd, { name: "测试卡", description: "测试", firstMes: "开场白。" });
			mkdirSync(join(ws.dir, "story"), { recursive: true });
			writeFileSync(join(ws.dir, "story", "001-早年旧账.md"), "三年前门房老周曾替人捎过一封无名信。", "utf8");

			const branch = [
				// 第 1 轮：戏内演出拍（带 liyuanComposedReply，已在 prevBeats 中，绝不能重复进 OOC 共识）
				{ id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "我推开门。" }] } },
				{
					id: "a1",
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "屋里灯火昏黄。" }],
						details: { liyuanComposedReply: true, storyFile: "001-beat.md" },
					},
				},
				// 第 2 轮：戏外 OOC 讨论（未调用 stage_perform）
				{ id: "u2", type: "message", message: { role: "user", content: [{ type: "text", text: "OOC：后面冷鹰对白再克制一点，别老冷笑。" }] } },
				{
					id: "a2",
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: "好的，后续保持克制语气，少写冷笑。" }] },
				},
				// 第 3 轮：当前拍（主 Agent 翻阅了早期 story/001-早年旧账.md）
				{ id: "u3", type: "message", message: { role: "user", content: [{ type: "text", text: "我把茶盏放下，问她门房老周近来可好。" }] } },
				{
					id: "p1",
					type: "custom",
					customType: CONVERSATION_PROCESS_TYPE,
					data: {
						mode: "roleplay",
						message: {
							role: "assistant",
							content: [{ type: "toolCall", id: "tc_story", name: "read", arguments: { path: "story/001-早年旧账.md" } }],
						},
					},
				},
				{
					id: "p2",
					type: "custom",
					customType: CONVERSATION_PROCESS_TYPE,
					data: {
						mode: "roleplay",
						message: {
							role: "toolResult",
							toolCallId: "tc_story",
							toolName: "read",
							content: [{ type: "text", text: "三年前门房老周曾替人捎过一封无名信。" }],
						},
					},
				},
			];

			const view = extractSharedAgentView({ workspaceDir: ws.dir, branch, mode: "roleplay" });
			assert.deepEqual(
				view.sharedStoryDocs.map((d) => d.relPath),
				["story/001-早年旧账.md"],
				"扮演本轮 read 的早期 story/ 必须自动共享",
			);
			assert.equal(view.discussionConsensus.length, 2, "仅提取戏外 OOC 讨论轮，戏内拍绝不重复进入");
			assert.ok(view.discussionConsensus[0]!.text.includes("别老冷笑"));
			assert.ok(!view.discussionConsensus.some((t) => t.text.includes("屋里灯火昏黄")));

			// 端到端验证 runStagePerform 真实把这两项送入 payload 并计入审计
			const audits: ComposerPayloadAudit[] = [];
			let capturedMessagesText = "";
			const mockStream: StageStreamFn = (_model, context, options) => {
				const ctx = context as { systemPrompt?: string; messages: Array<{ role: string; content: Array<{ text: string }> }> };
				capturedMessagesText = ctx.messages.map((m) => m.content[0]!.text).join("\n---\n");
				const p = {
					model: "gpt-test",
					messages: [
						{ role: "system", content: ctx.systemPrompt ?? "" },
						...ctx.messages.map((m) => ({ role: m.role, content: m.content[0]!.text })),
					],
				};
				const onPayload = (options as { onPayload?: (x: unknown) => unknown } | undefined)?.onPayload;
				if (onPayload) onPayload(p);
				const msg = { role: "assistant" as const, content: [{ type: "text" as const, text: "她指尖顿了顿。" }], stopReason: "stop" as const };
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "text_delta" as const, delta: "她指尖顿了顿。" };
						yield { type: "done" as const, message: msg };
					},
					result: async () => msg,
				} as never;
			};

			await runStagePerform({
				input: {},
				workspaceDir: ws.dir,
				model: { id: "gpt-test", provider: "openai", api: "openai-completions" },
				auth: {},
				rawStreamFn: mockStream,
				lastUserText: "我把茶盏放下，问她门房老周近来可好。",
				prevBeats: [
					{ role: "user", text: "我推开门。" },
					{ role: "assistant", text: "屋里灯火昏黄。" },
				],
				branch,
				onAuditPayload: (a) => audits.push(a),
				macro: { charName: "冷鹰", userName: "你" },
			});
			assert.deepEqual(audits[0]?.sharedStoryFiles, ["story/001-早年旧账.md"]);
			assert.equal(audits[0]?.discussionTurns, 2);
			assert.ok(capturedMessagesText.includes("三年前门房老周曾替人捎过一封无名信"));
			assert.ok(capturedMessagesText.includes("后续保持克制语气，少写冷笑"));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("写作 runChapterWriter 同步透传 wordRange 到动笔发包", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "liyuan-wr-wordrange-"));
		try {
			const ws = createBlankWorkspace(cwd, { name: "测试书", description: "测试", firstMes: "" });
			const storyDir = join(ws.dir, "story");
			mkdirSync(storyDir, { recursive: true });
			let capturedUserText = "";
			const mockStream: StageStreamFn = (_model, context) => {
				const ctx = context as { messages: Array<{ content: Array<{ text: string }> }> };
				capturedUserText = ctx.messages.map((m) => m.content[0]!.text).join("\n");
				const msg = { role: "assistant" as const, content: [{ type: "text" as const, text: "第一章正文内容。" }], stopReason: "stop" as const };
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "text_delta" as const, delta: "第一章正文内容。" };
						yield { type: "done" as const, message: msg };
					},
					result: async () => msg,
				} as never;
			};
			const res = await runChapterWriter({
				input: { path: "001-开篇.md", instruction: "写开篇。" },
				storyDir,
				workspaceDir: ws.dir,
				model: { id: "gpt-test", provider: "openai", api: "openai-completions" },
				auth: {},
				rawStreamFn: mockStream,
				wordRange: { min: 2000, max: 3500 },
				macro: { charName: "测试书", userName: "读者" },
			});
			assert.equal(res.isError, undefined);
			assert.ok(capturedUserText.includes("2000–3500"), "写作执笔应收到预设 wordRange 篇幅参考");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("扮演首拍开场白防漏：StageEngine 新会话无 rp-greeting 且 story/ 为空时，自动带入开场白进主 Agent 紧邻前文与 stage_perform 并落盘 000-开场.md", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "liyuan-rp-greeting-fallback-"));
		try {
			const ws = createBlankWorkspace(cwd, {
				name: "吴雯妮",
				description: "画画的妻子。",
				firstMes: "她把红烧排骨端上桌，嘴角不小心蹭了一点酱汁，笑着说：\"第一次告白成功。\"",
			});
			// StageEngine 新扮演会话首拍（无 rp-greeting 且 story/ 为空）自动给主 Agent 与 stage_perform 带入开场白并落盘 000-开场.md
			writeFileSync(
				join(cwd, "liyuan.config.json"),
				JSON.stringify({ configVersion: 3, workspace: ws.id, card: ws.id, userName: "陈序", greeting: true, rpDelayGuard: false }),
				"utf8",
			);
			const { StageEngine } = await import("../src/stage/engine.ts");
			const sessionDir = join(ws.dir, ".liyuan", "sessions");
			mkdirSync(sessionDir, { recursive: true });
			const entries: Array<Record<string, unknown>> = [];
			let seq = 0;
			const fakeSm = {
				getSessionDir: () => sessionDir,
				getSessionId: () => "sess-greet-1",
				getLeafId: () => (entries.length ? String(entries[entries.length - 1]!.id) : null),
				getBranch: () => [...entries],
				getEntries: () => [...entries],
				appendCustomEntry: (customType: string, data: unknown) => {
					const id = `e${++seq}`;
					entries.push({ id, type: "custom", customType, data });
					return id;
				},
				flush: () => {},
			};
			const seenPayloads: Array<{ kind: "main" | "perform"; text: string }> = [];
			let streamStep = 0;
			const mockEngineStream: StageStreamFn = (_model, context) => {
				streamStep++;
				const ctx = context as {
					systemPrompt?: string;
					messages: Array<{ role: string; content: Array<{ text?: string }> | string }>;
					tools?: Array<{ name: string }>;
				};
				const flat = ctx.messages
					.map((m) => (typeof m.content === "string" ? m.content : m.content.map((c) => c.text ?? "").join("")))
					.join("\n---\n");
				const isMain = Array.isArray(ctx.tools) && ctx.tools.some((t) => t.name === "stage_perform");
				seenPayloads.push({ kind: isMain ? "main" : "perform", text: flat });
				if (isMain && streamStep === 1) {
					const msg = {
						role: "assistant" as const,
						content: [{ type: "toolCall" as const, id: "call_perf", name: "stage_perform", arguments: {} }],
						stopReason: "toolUse" as const,
					};
					return {
						async *[Symbol.asyncIterator]() {
							yield { type: "done" as const, message: msg };
						},
						result: async () => msg,
					} as never;
				}
				const prose = "她把碗往回拉了拉，笑着把排骨夹进嘴里。";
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
				} as never;
			};
			const fakeSession = {
				sessionManager: fakeSm,
				getAllTools: () => [],
				setActiveToolsByName: () => {},
				appendMessage: (m: unknown) => {
					const id = `e${++seq}`;
					entries.push({ id, type: "message", message: m });
					return id;
				},
				agent: { streamFunction: mockEngineStream, state: { tools: [] } },
			};
			const engine = new StageEngine({
				cwd,
				getSession: () => fakeSession as never,
				getModel: () => ({ id: "gpt-test", provider: "openai", api: "openai-completions" }),
				getAuth: async () => ({}),
				sideStreamFn: mockEngineStream,
			});
			const out = await engine.performTurn("我夹了块排骨放她碗里。");
			await engine.cancelScribe();
			assert.equal(out.error, undefined);
			const mainSeen = seenPayloads.find((x) => x.kind === "main");
			const perfSeen = seenPayloads.find((x) => x.kind === "perform");
			assert.ok(mainSeen?.text.includes("嘴角不小心蹭了一点酱汁"), "第 1 拍主 Agent 紧邻前文应直接包含开场白");
			assert.ok(perfSeen?.text.includes("嘴角不小心蹭了一点酱汁"), "第 1 拍 stage_perform 应直接包含开场白");
			assert.ok(existsSync(join(ws.dir, "story", "000-开场.md")), "第 1 拍落盘后应同步写出 story/000-开场.md");
			assert.ok(existsSync(join(ws.dir, "story", "001-第1拍.md")), "第 1 拍正文应落盘 story/001-第1拍.md");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("Phase 1 底座回归：扮演阶段 1 收到 userPersona、双阶段收到 postHistoryInstructions、SYSTEM.md 注释关闭生效", async () => {
		const { agentSystemPrompt } = await import("../src/stage/agent.ts");
		const { buildChapterWriterPrompt } = await import("../src/stage/chapter-writer.ts");
		const { renderForModel } = await import("../src/prompt-entries.ts");

		const card = {
			name: "吴雯妮",
			description: "漫画家妻子",
			personality: "",
			scenario: "",
			firstMes: "",
			mesExample: "",
			systemPrompt: "保持温暖基调",
			postHistoryInstructions: "严格遵守卡作者末端指令XYZ",
			creatorNotes: "",
			alternateGreetings: [],
			tags: [],
			book: [],
		};

		// 1. 扮演阶段 1 同时收到 userPersona 与 postHistoryInstructions
		const stage1Sys = agentSystemPrompt({
			cwd: "/tmp",
			cardPath: "card",
			mode: "roleplay",
			card,
			userPersona: "三十二岁内科医生，性格沉稳",
			macro: { charName: "吴雯妮", userName: "陈序" },
		});
		assert.ok(stage1Sys.includes("# 玩家角色：陈序") && stage1Sys.includes("三十二岁内科医生"), "扮演阶段 1 应包含 userPersona");
		assert.ok(stage1Sys.includes("严格遵守卡作者末端指令XYZ"), "阶段 1 应包含 card.postHistoryInstructions");

		// 2. 阶段 2 脱壳执笔同样收到 postHistoryInstructions
		const stage2 = buildChapterWriterPrompt({
			mode: "roleplay",
			instruction: "",
			card,
			macro: { charName: "吴雯妮", userName: "陈序" },
			userPersona: "三十二岁内科医生，性格沉稳",
			lastUserText: "我推门进来。",
			prevChapters: [],
			includeDocs: [],
		});
		assert.ok(stage2.systemPrompt.includes("严格遵守卡作者末端指令XYZ"), "阶段 2 应包含 card.postHistoryInstructions");

		// 3. SYSTEM.md 走 renderForModel 注释关闭生效
		const sysRaw = "# 底座\n\n## 启用段\n保留内容\n\n<!--\n## 已关段\n不可见内容\n-->";
		const renderedSys = renderForModel(sysRaw);
		assert.ok(renderedSys.includes("保留内容") && !renderedSys.includes("不可见内容"), "SYSTEM.md 注释段应被剥离");
	});
});
