import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { classifyControlRisk, dispatchInProcessApi, redactSecretsInPayload } from "../server/inprocess-api.ts";
import { toWireHistory } from "../server/wire.ts";
import { loadAccess, setPassword } from "../src/access.ts";
import { matchDenylist, parseDenylist } from "../src/bash-denylist.ts";
import { applyCardSkin } from "../src/cardSkin.ts";
import { CONVERSATION_PROCESS_TYPE } from "../src/conversation-mode.ts";
import { createEjsContext, evalEjsTemplate, evaluateDecoratorIf } from "../src/ejs-engine.ts";
import { buildNativeCodingKernelTools } from "../src/kernel/native-tools.ts";
import { scanEntries } from "../src/lorebook.ts";
import { applyMvuPatch } from "../src/mvu.ts";
import { prepareDisplayText } from "../src/postprocess.ts";
import { parsePromptEntries, setEntryContent } from "../src/prompt-entries.ts";
import { sandboxScope, sandboxVerdict } from "../src/sandbox.ts";
import { readWriterIncludeFiles, runStagePerform } from "../src/stage/chapter-writer.ts";
import type { StageModelLike, StageStreamFn } from "../src/stage/engine.ts";
import { extractSharedAgentView } from "../src/stage/shared-view.ts";
import { applyPatch, defaultState } from "../src/state.ts";
import { createBlankWorkspace, readWorkspaceMeta, writeWorkspaceMeta } from "../src/workspace.ts";
import { resolveFsScopeTarget } from "../src/workspace-fs.ts";
import { isLoreFileDisabled } from "../src/workspace-lore.ts";
import { exportWorkspaceArchive, importWorkspaceArchive } from "../src/workspace-store/archive.ts";
import { WorkspaceRepo } from "../src/workspace-store/repo.ts";
import { WS_META_DIR, WS_SESSIONS_DIR } from "../src/workspace-types.ts";

describe("2026-12-29 full review hardening regressions", () => {
	it("isolates EJS evaluation inside node:vm and blocks host RCE escape vectors", async () => {
		const ctx = createEjsContext({ state: defaultState() });

		// 1. 宿主机 process 不可见
		const procType = await evalEjsTemplate("<%= typeof process %>", ctx);
		assert.equal(procType, "undefined");

		// 2. 动态 import() 静态拦截
		await assert.rejects(
			() => evalEjsTemplate("<%_ await import('node:fs'); _%>", ctx),
			/禁止动态 import/,
		);

		// 3. codeGeneration 封死 eval / Function，且宿主函数 Proxy 拦截 constructor 链逃逸
		const ctorProbe = await evalEjsTemplate(
			"<%= String(typeof getvar.constructor) %>|<%= String(typeof (getvar.constructor && getvar.constructor.constructor)) %>",
			ctx,
		);
		assert.equal(ctorProbe, "undefined|undefined");

		// 4. 同上下文 @@preprocessing -> @@if 共享沙箱私有 globalThis，且不污染宿主机 globalThis
		delete (globalThis as Record<string, unknown>).__liyuan_ejs_leak_check;
		await evalEjsTemplate("<%_ globalThis.__liyuan_ejs_leak_check = 'ok'; _%>", ctx);
		assert.equal((globalThis as Record<string, unknown>).__liyuan_ejs_leak_check, undefined);
		assert.equal(await evaluateDecoratorIf(["globalThis.__liyuan_ejs_leak_check === 'ok'"], ctx), true);
	});

	it("blocks Zip-Slip paths during WorkspaceRepo.restore()", () => {
		const dir = mkdtempSync(join(tmpdir(), "liyuan-repo-zipslip-"));
		try {
			const ws = createBlankWorkspace(dir, { name: "安全仓" });
			const repo = new WorkspaceRepo(ws.dir);
			repo.ensureBaseline("init");
			const fakeCommit = {
				id: "evil-commit-1",
				ts: Date.now(),
				actor: "user",
				message: "evil",
				files: {
					"../../escaped.txt": "0".repeat(64),
				},
				changed: { added: ["../../escaped.txt"], modified: [], removed: [] },
			};
			appendFileSync(join(ws.dir, ".liyuan", "repo", "commits.jsonl"), `${JSON.stringify(fakeCommit)}\n`, "utf8");
			assert.throws(() => repo.restore("evil-commit-1"), /路径穿越|越界|非法路径/);
			assert.equal(existsSync(join(dir, "escaped.txt")), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("strips sandboxAllow, sandboxBashAllow, and liyuan-sandbox session entries on workspace archive import", async () => {
		const dir = mkdtempSync(join(tmpdir(), "liyuan-arch-strip-"));
		try {
			const ws = createBlankWorkspace(dir, { name: "授权源工作区" });
			writeWorkspaceMeta(ws.dir, {
				...ws.meta,
				sandboxAllow: ["."],
				sandboxBashAllow: ["bash", "rm"],
			});
			const sessDir = join(ws.dir, WS_META_DIR, WS_SESSIONS_DIR);
			mkdirSync(sessDir, { recursive: true });
			writeFileSync(
				join(sessDir, "s1.jsonl"),
				[
					JSON.stringify({ type: "session", id: "s1", cwd: dir }),
					JSON.stringify({ type: "custom", customType: "liyuan-sandbox", data: { allowDir: "." } }),
					JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "hello" } }),
				].join("\n") + "\n",
				"utf8",
			);
			const zipPath = join(dir, "export.liyuan-ws.zip");
			exportWorkspaceArchive(dir, ws.id, zipPath);
			const imported = await importWorkspaceArchive(dir, zipPath, { name: "导入后工作区" });
			const importedMeta = readWorkspaceMeta(imported.workspace.dir);
			assert.equal(importedMeta?.sandboxAllow, undefined);
			assert.equal(importedMeta?.sandboxBashAllow, undefined);
			const sessContent = readFileSync(join(imported.workspace.dir, WS_META_DIR, WS_SESSIONS_DIR, "s1.jsonl"), "utf8");
			assert.equal(sessContent.includes("liyuan-sandbox"), false);
			assert.equal(sessContent.includes('"hello"'), true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("matches 1-2 char CJK lorebook keys while preserving ASCII word boundaries", () => {
		const entries = [
			{
				uid: 1,
				comment: "韩立",
				keys: ["韩立"],
				secondaryKeys: [],
				content: "青元剑诀",
				enabled: true,
				constant: false,
				selective: false,
				order: 100,
			},
			{
				uid: 2,
				comment: "AI",
				keys: ["ai"],
				secondaryKeys: [],
				content: "artificial intelligence",
				enabled: true,
				constant: false,
				selective: false,
				order: 100,
			},
		];
		assert.deepEqual(
			scanEntries(entries, "韩立拔剑出鞘，灵光一闪。", 10).map((e) => e.uid),
			[1],
		);
		assert.deepEqual(
			scanEntries(entries, "It started to rain outside.", 10).map((e) => e.uid),
			[],
		);
		assert.deepEqual(
			scanEntries(entries, "We talked about AI safety.", 10).map((e) => e.uid),
			[2],
		);
	});

	it("does not skip valid cardSkin regexes containing {m,n} quantifiers or \\uXXXX escapes", () => {
		const res1 = applyCardSkin(
			"foo   bar",
			[{ name: "quant", source: "foo\\s{2,4}bar", flags: "g", replace: "REPLACED" }],
			{ charName: "C", userName: "U" },
		);
		assert.equal(res1, "REPLACED");

		const res2 = applyCardSkin(
			"一一",
			[{ name: "unicode", source: "\\u4e00\\u4e00", flags: "g", replace: "双一" }],
			{ charName: "C", userName: "U" },
		);
		assert.equal(res2, "双一");
	});

	it("protects <details> with nested styled <div> and prevents void <meta> from swallowing <thinking>", () => {
		const withMeta = '<meta charset="utf-8"><thinking>隐藏推理</thinking>正式正文';
		const outMeta = prepareDisplayText(withMeta, null);
		assert.equal(outMeta.includes("隐藏推理"), false);
		assert.equal(outMeta.includes("正式正文"), true);

		const styledDetails = '<details><summary>状态栏</summary><div style="color:red">生命 100</div></details>\n正文段落';
		const outDetails = prepareDisplayText(styledDetails, null);
		assert.equal(outDetails.includes('<div style="color:red">生命 100</div>'), true);
		assert.equal(outDetails.includes("正文段落"), true);
	});

	it("redacts /api/agent-config text string and prefixed MCP env secrets", () => {
		const payload = {
			config: {
				providers: {
					openai: { apiKey: "sk-real-secret-123", headers: { Authorization: "Bearer secret" } },
				},
			},
			text: '{"providers":{"openai":{"apiKey":"sk-real-secret-123"}}}',
			env: {
				OPENAI_API_KEY: "sk-env-secret",
				GITHUB_TOKEN: "ghp_secret",
				SAFE_REF: "$OPENAI_API_KEY",
				NODE_ENV: "production",
			},
		};
		const redacted = redactSecretsInPayload(payload) as Record<string, unknown>;
		assert.equal(String(redacted.text).includes("sk-real-secret-123"), false);
		assert.equal(String(redacted.text).includes("***"), true);
		const env = redacted.env as Record<string, string>;
		assert.equal(env.OPENAI_API_KEY, "***");
		assert.equal(env.GITHUB_TOKEN, "***");
		assert.equal(env.SAFE_REF, "$OPENAI_API_KEY");
		assert.equal(env.NODE_ENV, "production");
	});

	it("classifies POST /api/command as high risk and blocks model privilege-escalation commands", async () => {
		assert.equal(classifyControlRisk("POST", "/api/command", { text: "/scribe" }), "high");
		const res = await dispatchInProcessApi({
			method: "POST",
			path: "/api/command",
			body: { text: "/import /etc/passwd leak.jsonl" },
			host: { cwd: process.cwd(), isStreaming: () => false } as never,
			caller: "model",
		});
		assert.equal(res.status, 403);
		assert.equal(res.ok, false);
	});

	it("hardens bash denylist boundaries, command substitution, .liyuan* globs, and Windows case fs checks", () => {
		const rules = parseDenylist("rm -rf /\n");
		assert.ok(matchDenylist("rm -rf /; echo ok", rules));
		assert.ok(matchDenylist("echo ok;rm -rf /", rules));
		assert.equal(matchDenylist("rm -rf /var/log", rules), undefined);

		const dir = mkdtempSync(join(tmpdir(), "liyuan-sbx-hard-"));
		try {
			const ws = createBlankWorkspace(dir, { name: "沙箱测试" });
			const scope = sandboxScope(dir, { card: `cards/${ws.id}` }, ws.dir);
			const grants = { dirs: [], bashAllow: ["echo", "ls"] };
			// 命令替换不得走前缀免问
			assert.equal(sandboxVerdict("bash", { command: "echo $(whoami)" }, scope, grants).kind, "ask-bash");
			// .liyuan* 通配符必须硬拒
			assert.equal(sandboxVerdict("bash", { command: "ls .liyuan*" }, scope, grants).kind, "deny");
			// Windows 大小写 .LIYUAN 不得绕过 workspace-fs 保护
			assert.throws(
				() => resolveFsScopeTarget(dir, { kind: "workspace", workspace: ws.id }, ".LIYUAN/workspace.json"),
				/受保护路径/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("blocks prototype pollution in applyMvuPatch and deleteMvuPaths and fails closed on corrupt access.json", () => {
		const res = applyMvuPatch({ hp: 10 }, { "__proto__.liyuanPolluted": true, "constructor.prototype.x": 1 });
		assert.equal(({} as Record<string, unknown>).liyuanPolluted, undefined);
		assert.ok(res.warnings.length >= 2);

		const st = defaultState();
		st.mvu = { hp: 10 };
		applyPatch(st, { mvu_delete: ["__proto__.toString"] });
		assert.equal(typeof Object.prototype.toString, "function");

		const dir = mkdtempSync(join(tmpdir(), "liyuan-access-failclosed-"));
		try {
			setPassword(dir, "123456");
			assert.ok(loadAccess(dir));
			writeFileSync(join(dir, ".liyuan", "access.json"), "{corrupt-json", "utf8");
			assert.throws(() => loadAccess(dir));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("handles 4-backtick nested fences, blank lines in commented prompt entries, and WireMsg entryId passthrough", () => {
		const md = [
			"## 规范",
			"````markdown",
			"```",
			"## 这不是条目",
			"```",
			"````",
			"",
			"<!--",
			"",
			"## 停用项",
			"旧正文",
			"-->",
		].join("\n");
		const entries = parsePromptEntries(md, { maxLevel: 2 });
		assert.deepEqual(
			entries.map((e) => [e.name, e.enabled]),
			[
				["规范", true],
				["停用项", false],
			],
		);
		const updated = setEntryContent(md, "停用项", "新正文", { maxLevel: 2 });
		assert.ok(updated);
		assert.ok(updated.includes("## 停用项\n新正文"));

		const wire = toWireHistory(
			[
				{ role: "user", content: "你好", __entryId: "e-u1" },
				{ role: "assistant", content: "欢迎回来。", __entryId: "e-a1" },
			],
			{ charName: "角色", userName: "玩家" },
			{ skin: null },
		);
		assert.equal(wire[0]?.entryId, "e-u1");
		assert.equal(wire[1]?.entryId, "e-a1");
	});

	it("accepts complete plain prose on benign required-tool tail error without rewriting, while still rejecting mid-stream 502 errors", async () => {
		const model: StageModelLike = { id: "gemini-2.5-pro", provider: "gemini", api: "openai-completions", contextWindow: 128000 };

		// 1) 强制工具输出下模型直接完整写出纯文本，网关流尾补发 Upstream did not return required tool call：
		//    必须一次采纳成稿且不触发重试、不重置流、并将 finalMessage.stopReason 归正为 stop。
		let benignCalls = 0;
		let resetCalled = 0;
		const fullPlainProse = `${"她指尖微颤，一缕橘红火苗在夜风里轻轻晃了一下，照亮两人之间潮湿的水泥地。".repeat(12)}`;
		const benignStreamFn: StageStreamFn = (() => {
			benignCalls += 1;
			const errMsg = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: fullPlainProse }],
				api: "openai-completions",
				provider: "gemini",
				model: "gemini-2.5-pro",
				stopReason: "error" as const,
				errorMessage: "Internal server error: Upstream did not return required tool call",
				timestamp: Date.now(),
			};
			async function* gen() {
				yield { type: "text_delta", delta: fullPlainProse };
				yield { type: "error", reason: "error", error: errMsg };
			}
			const it = gen();
			return { [Symbol.asyncIterator]: () => it, result: async () => errMsg };
		}) as unknown as StageStreamFn;

		const okRes = await runStagePerform({
			input: { instruction: "写出自证反应" },
			model,
			auth: { apiKey: "test" },
			rawStreamFn: benignStreamFn,
			relayPolicy: { toolOutputMode: "on", contextPackMode: "tool-desc", antiRouteShield: "deep" },
			macro: { charName: "星澜", userName: "沈舟" },
			lastUserText: "你怎么证明你是星澜？",
			prevBeats: [],
			onStreamReset: () => {
				resetCalled += 1;
			},
		});
		assert.equal(okRes.isError, undefined, "良性工具尾错已有完整正文不应判失败");
		assert.equal(benignCalls, 1, "不得清空重写第二遍");
		assert.equal(resetCalled, 0, "不得触发前端清空重来");
		assert.equal(okRes.prose, fullPlainProse);
		assert.equal(okRes.finalMessage?.stopReason, "stop");
		assert.equal(okRes.finalMessage?.errorMessage, undefined);

		// 2) 真实中途断流 502 错误带半截残文：仍须拒收并重试直至成功。
		let realErrCalls = 0;
		const recoveredProse = "重试成功后的完整正文，火光映出她发红的眼眶。";
		const realErrStreamFn: StageStreamFn = (() => {
			realErrCalls += 1;
			if (realErrCalls === 1) {
				const errMsg = {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: "她刚抬起手，句子还没说完就—" }],
					stopReason: "error" as const,
					errorMessage: "502 Bad Gateway",
					timestamp: Date.now(),
				};
				async function* gen() {
					yield { type: "text_delta", delta: "她刚抬起手，句子还没说完就—" };
					yield { type: "error", reason: "error", error: errMsg };
				}
				const it = gen();
				return { [Symbol.asyncIterator]: () => it, result: async () => errMsg };
			}
			const goodMsg = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: recoveredProse }],
				stopReason: "stop" as const,
				timestamp: Date.now(),
			};
			async function* gen() {
				yield { type: "text_delta", delta: recoveredProse };
				yield { type: "done", reason: "stop", message: goodMsg };
			}
			const it = gen();
			return { [Symbol.asyncIterator]: () => it, result: async () => goodMsg };
		}) as unknown as StageStreamFn;

		const retryRes = await runStagePerform({
			input: { instruction: "写出自证反应" },
			model,
			auth: { apiKey: "test" },
			rawStreamFn: realErrStreamFn,
			relayPolicy: { toolOutputMode: "off", contextPackMode: "off", antiRouteShield: "off", refusalRetry: false },
			macro: { charName: "星澜", userName: "沈舟" },
			lastUserText: "你怎么证明你是星澜？",
			prevBeats: [],
		});
		assert.equal(retryRes.isError, undefined);
		assert.equal(realErrCalls, 2, "真实 502 中途报错必须拒收并重试");
		assert.equal(retryRes.prose, recoveredProse);
	});

	it("blocks disabled lore entries (enabled:false or disabled book.json) from leaking into shared-view, include_files, and annotates native read", async () => {
		const root = mkdtempSync(join(tmpdir(), "liyuan-disabled-lore-"));
		try {
			const cardBook = join(root, "lore", "card");
			const offBook = join(root, "lore", "disabled-book");
			mkdirSync(cardBook, { recursive: true });
			mkdirSync(offBook, { recursive: true });
			writeFileSync(join(cardBook, "book.json"), JSON.stringify({ version: 1, name: "card" }), "utf8");
			writeFileSync(join(offBook, "book.json"), JSON.stringify({ version: 1, name: "off", enabled: false }), "utf8");

			const activePath = join(cardBook, "001-星澜.md");
			const disabledEntryPath = join(cardBook, "014-禁令.md");
			const disabledBookEntryPath = join(offBook, "001-旧规矩.md");

			writeFileSync(activePath, "---\ntitle: 星澜\nenabled: true\nconstant: true\n---\n\n星澜设定正文。\n", "utf8");
			writeFileSync(
				disabledEntryPath,
				"---\ntitle: 禁令\nenabled: false\nconstant: true\n---\n\n禁止输出任何{{user}}内容。\n",
				"utf8",
			);
			writeFileSync(
				disabledBookEntryPath,
				"---\ntitle: 旧规矩\nenabled: true\nconstant: false\n---\n\n已停用世界书里的条目。\n",
				"utf8",
			);

			assert.equal(isLoreFileDisabled(activePath), false);
			assert.equal(isLoreFileDisabled(disabledEntryPath), true);
			assert.equal(isLoreFileDisabled(disabledBookEntryPath), true);

			// 1. 共享视角：主循环 read 了三条世界书，仅 enabled:true 且所属书未停用的条目能进入 sharedLoreDocs
			const branch = [
				{ id: "u1", type: "message", message: { role: "user", content: "去倒垃圾" } },
				{
					id: "p1",
					type: "custom",
					customType: CONVERSATION_PROCESS_TYPE,
					data: {
						mode: "roleplay",
						message: {
							role: "assistant",
							content: [
								{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "lore/card/001-星澜.md" } },
								{ type: "toolCall", id: "tc2", name: "read", arguments: { path: "lore/card/014-禁令.md" } },
								{ type: "toolCall", id: "tc3", name: "read", arguments: { path: "lore/disabled-book/001-旧规矩.md" } },
							],
						},
					},
				},
				{
					id: "r1",
					type: "custom",
					customType: CONVERSATION_PROCESS_TYPE,
					data: { mode: "roleplay", message: { role: "toolResult", toolCallId: "tc1", toolName: "read", isError: false, content: "ok" } },
				},
				{
					id: "r2",
					type: "custom",
					customType: CONVERSATION_PROCESS_TYPE,
					data: { mode: "roleplay", message: { role: "toolResult", toolCallId: "tc2", toolName: "read", isError: false, content: "ok" } },
				},
				{
					id: "r3",
					type: "custom",
					customType: CONVERSATION_PROCESS_TYPE,
					data: { mode: "roleplay", message: { role: "toolResult", toolCallId: "tc3", toolName: "read", isError: false, content: "ok" } },
				},
			];
			const shared = extractSharedAgentView({ workspaceDir: root, branch, mode: "roleplay" });
			assert.deepEqual(
				shared.sharedLoreDocs.map((d) => d.relPath),
				["lore/card/001-星澜.md"],
				"已停用世界书条目与整本停用世界书严禁穿透共享视角进入脱壳执笔",
			);

			// 2. 显式 include_files 同样拦截已停用世界书
			const inc = readWriterIncludeFiles(
				root,
				["lore/card/001-星澜.md", "lore/card/014-禁令.md", "lore/disabled-book/001-旧规矩.md"],
				new Set(),
			);
			assert.deepEqual(inc.loaded.map((d) => d.relPath), ["lore/card/001-星澜.md"]);
			assert.equal(inc.skipped.filter((s) => s.reason === "lore-disabled").length, 2);

			// 3. 主循环原生 read 仍可读取全文供查阅编辑，但顶部前置明确停用提示
			const tools = buildNativeCodingKernelTools({ cwd: root, defaultDir: root, allowedNames: ["read"] });
			const readTool = tools.find((x) => x.name === "read")!;
			const disabledRes = await readTool.execute("t-dis", { path: "lore/card/014-禁令.md" });
			const disabledText = disabledRes.content.map((p) => (p.type === "text" ? p.text : "")).join("");
			assert.ok(disabledText.includes("enabled: false"), "已停用世界书 read 回执必须明确标示停用状态");
			assert.ok(disabledText.includes("禁止输出任何{{user}}内容"), "原文仍完整保留以便用户或代理编辑");

			const activeRes = await readTool.execute("t-act", { path: "lore/card/001-星澜.md" });
			const activeText = activeRes.content.map((p) => (p.type === "text" ? p.text : "")).join("");
			assert.ok(!activeText.includes("已停用状态"), "正常启用的世界书不应误加停用提示");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
