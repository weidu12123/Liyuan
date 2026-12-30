import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

import { SessionManager } from "@liyuan/agent-runtime";
import { parseCliArgs } from "../server/cli-frontend.ts";
import { classifyControlRisk, discoverControlCatalog, requiresDeferredInModelTurn } from "../server/inprocess-api.ts";
import { chatDirOfSessionDir, chatModeOfSessionDir, isGlobalSessionDir } from "../src/cardspace.ts";
import { ensureGlobalRuntimeDirs, globalSessionsDir, globalWorkspaceDir, resolveConfigPath } from "../src/paths.ts";
import {
	createSandboxGate,
	filterSandboxResultText,
	sandboxGrantsFromBranch,
	sandboxScope,
	sandboxVerdict,
	SANDBOX_GRANT_TYPE,
} from "../src/sandbox.ts";
import { StageEngine, type StageStreamFn } from "../src/stage/engine.ts";
import { loadStageMaterials } from "../src/stage/materials.ts";
import { createBlankWorkspace } from "../src/workspace.ts";

const PRODUCT_ROOT = resolve(process.cwd());

function mkTmp(prefix = "liyuan-global-sess-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("无工作区独立会话：目录、全局配置与沙箱边界", () => {
	it("路径判定：识别 .liyuan-global/sessions 为 agent 且不归属任何工作区", () => {
		const dir = mkTmp();
		try {
			const gSess = globalSessionsDir(dir);
			assert.equal(isGlobalSessionDir(gSess), true);
			assert.equal(chatDirOfSessionDir(gSess), null);
			assert.equal(chatModeOfSessionDir(gSess), "agent");

			const ws = createBlankWorkspace(dir, { name: "测试卡" });
			assert.equal(isGlobalSessionDir(ws.paths.sessionsDir), false);
			assert.equal(isGlobalSessionDir(ws.paths.agentSessionsDir), false);
			assert.equal(chatDirOfSessionDir(ws.paths.agentSessionsDir), ws.dir);
			assert.equal(chatModeOfSessionDir(ws.paths.agentSessionsDir), "agent");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("0 工作区下 loadStageMaterials({ standalone: true }) 正常装载并继承全局配置与全局技能", () => {
		const dir = mkTmp();
		try {
			writeFileSync(
				resolveConfigPath(dir),
				JSON.stringify({ samplers: { temperature: 0.77, top_p: 0.91 } }, null, "\t"),
				"utf8",
			);

			// 放一个全局技能与一个按角色过滤的扮演技能
			mkdirSync(join(dir, "skills", "global-helper"), { recursive: true });
			writeFileSync(
				join(dir, "skills", "global-helper", "SKILL.md"),
				"---\nname: global-helper\ndescription: 全局通用技能\n---\n全局正文",
				"utf8",
			);
			mkdirSync(join(dir, "skills", "rp-only-helper"), { recursive: true });
			writeFileSync(
				join(dir, "skills", "rp-only-helper", "SKILL.md"),
				"---\nname: rp-only-helper\ndescription: 仅扮演技能\nmode: roleplay\n---\n扮演正文",
				"utf8",
			);
			mkdirSync(join(dir, "skills", "novel-guard-skill"), { recursive: true });
			writeFileSync(
				join(dir, "skills", "novel-guard-skill", "SKILL.md"),
				"---\nname: novel-guard-skill\ndescription: 小说写前推演\nmode: authoring\nguard: new-story\n---\n写前推演正文",
				"utf8",
			);

			// 即使完全没有 cards/ 与 config.card 也能零报错加载
			const m = loadStageMaterials(dir, { standalone: true });
			assert.equal(m.workspaceDir, undefined);
			assert.equal(m.config.samplers?.temperature, 0.77);
			const agentSkillNames = (m.skillFilesByRole?.agent ?? []).map((s) => s.name);
			assert.ok(agentSkillNames.includes("global-helper"), "应包含全局技能");
			assert.ok(!agentSkillNames.includes("rp-only-helper"), "独立写作会话不应混入 mode: roleplay 技能");
			assert.ok(!agentSkillNames.includes("novel-guard-skill"), "无工作区独立会话不应混入带 guard 的小说推演技能");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("独立会话沙箱：草稿区自由读写、全局库与 cards/ 只读、越界写弹选择卡、内部 .liyuan 与 sessions 硬拒", async () => {
		const dir = mkTmp();
		try {
			ensureGlobalRuntimeDirs(dir);
			const ws = createBlankWorkspace(dir, { name: "某工作区" });
			mkdirSync(join(dir, "assets", "presets"), { recursive: true });
			writeFileSync(join(dir, "assets", "presets", "sample.json"), "{}", "utf8");
			writeFileSync(join(globalSessionsDir(dir), "fake.jsonl"), "{}\n", "utf8");

			const scope = sandboxScope(dir, { card: "" }, undefined, { standalone: true });
			const emptyGrants = { dirs: [], bashAllow: [] };

			// 1. 相对路径默认落入草稿区 .liyuan-global/workspace，直接放行读写
			assert.equal(sandboxVerdict("write", { path: "draft.md" }, scope, emptyGrants).kind, "allow");
			assert.equal(sandboxVerdict("read", { path: "draft.md" }, scope, emptyGrants).kind, "allow");

			// 2. 全局库与 cards/ 默认只读放行
			assert.equal(sandboxVerdict("read", { path: "assets/presets/sample.json" }, scope, emptyGrants).kind, "allow");
			assert.equal(sandboxVerdict("read", { path: `cards/${ws.id}/profile/description.md` }, scope, emptyGrants).kind, "allow");
			assert.equal(sandboxVerdict("ls", { path: "cards" }, scope, emptyGrants).kind, "allow");

			// 3. 越出草稿区写盘走权限申请卡 ask
			const writePreset = sandboxVerdict("write", { path: "assets/presets/sample.json" }, scope, emptyGrants);
			assert.equal(writePreset.kind, "ask");
			const writeCard = sandboxVerdict("edit", { path: `cards/${ws.id}/profile/description.md` }, scope, emptyGrants);
			assert.equal(writeCard.kind, "ask");

			// 4. 内部受管目录一律硬拒 deny
			assert.equal(sandboxVerdict("read", { path: ".liyuan-global/sessions/fake.jsonl" }, scope, emptyGrants).kind, "deny");
			assert.equal(sandboxVerdict("write", { path: ".liyuan-global/sessions/fake.jsonl" }, scope, emptyGrants).kind, "deny");
			assert.equal(sandboxVerdict("write", { path: `cards/${ws.id}/.liyuan/workspace.json` }, scope, emptyGrants).kind, "deny");
			assert.equal(sandboxVerdict("read", { path: `cards/${ws.id}/.liyuan/workspace.json` }, scope, emptyGrants).kind, "deny");

			// 5. ls/find 过滤掉内部 .liyuan/
			const filteredLs = filterSandboxResultText(
				"ls",
				{ path: `cards/${ws.id}` },
				".liyuan/\nprofile/\nstory/\n",
				scope,
			);
			assert.ok(!filteredLs.includes(".liyuan/"));
			assert.ok(filteredLs.includes("profile/"));

			// 6. bash：内部目录硬拒；普通命令弹 ask-bash 并支持本会话前缀免问
			assert.equal(sandboxVerdict("bash", { command: "rm -rf .liyuan-global/sessions" }, scope, emptyGrants).kind, "deny");
			assert.equal(sandboxVerdict("bash", { command: "echo hi" }, scope, emptyGrants).kind, "ask-bash");

			const branchEntries: Array<{ type: string; customType?: string; data?: unknown }> = [];
			const gate = createSandboxGate({
				cwd: dir,
				config: { card: "" },
				standalone: true,
				sessionGrants: () => sandboxGrantsFromBranch(branchEntries as never),
				rememberSession: (grant) => branchEntries.push({ type: "custom", customType: SANDBOX_GRANT_TYPE, data: grant }),
				ask: async (_q, options) => options.find((o) => o.includes("本会话")),
				onStop: () => {},
			});
			const firstBash = await gate("bash", { command: "echo hello" });
			assert.equal(firstBash, undefined);
			// 第二次同类命令直接放行，无需再 ask
			let askedSecond = false;
			const gate2 = createSandboxGate({
				cwd: dir,
				config: { card: "" },
				standalone: true,
				sessionGrants: () => sandboxGrantsFromBranch(branchEntries as never),
				rememberSession: () => {},
				ask: async () => {
					askedSecond = true;
					return "拒绝";
				},
				onStop: () => {},
			});
			const secondBash = await gate2("bash", { command: "echo world" });
			assert.equal(secondBash, undefined);
			assert.equal(askedSecond, false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("无工作区独立会话：StageEngine 真实回合与工具隔离", () => {
	it("0 工作区下 StageEngine 能正常完成对话，系统提示词含独立会话说明与全局采样/规则，屏蔽单卡专属工具", async () => {
		const dir = mkTmp();
		const prevAgentDir = process.env.LIYUAN_CODING_AGENT_DIR;
		const agentDir = join(dir, "agent-dir");
		mkdirSync(agentDir, { recursive: true });
		process.env.LIYUAN_CODING_AGENT_DIR = agentDir;
		try {
			writeFileSync(join(agentDir, "AGENT_APPEND_SYSTEM.md"), "GLOBAL_AGENT_RULE_MARKER_OK\n", "utf8");
			writeFileSync(
				resolveConfigPath(dir),
				JSON.stringify({ samplers: { temperature: 0.66 } }, null, "\t"),
				"utf8",
			);

			const { sessionsDir } = ensureGlobalRuntimeDirs(dir);
			const sm = SessionManager.create(dir, sessionsDir);

			let seenSystemPrompt = "";
			let seenToolNames: string[] = [];
			let seenTemp: unknown;
			const fakeStreamFn: StageStreamFn = (_model, context, options) => {
				seenSystemPrompt = context.systemPrompt ?? "";
				const rawTools = (context as unknown as { tools?: Array<{ name: string }> }).tools ?? [];
				seenToolNames = rawTools.map((t) => t.name);
				const onPayload = options?.onPayload as ((p: unknown) => unknown) | undefined;
				const patched = onPayload?.({ model: "mock-model", messages: [] }) as Record<string, unknown> | undefined;
				seenTemp = patched?.temperature;
				const msg = {
					role: "assistant" as const,
					content: [{ type: "text", text: "收到，我已在独立会话中就绪。" }],
					stopReason: "stop",
					usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					timestamp: Date.now(),
				};
				return {
					async *[Symbol.asyncIterator]() {
						yield { type: "text_delta", delta: "收到，我已在独立会话中就绪。" };
						yield { type: "done", message: msg };
					},
					async result() {
						return msg;
					},
				};
			};

			const fakeSession = {
				sessionManager: sm,
				getAllTools: () => [
					{ name: "read" },
					{ name: "ls" },
					{ name: "find" },
					{ name: "grep" },
					{ name: "write" },
					{ name: "edit" },
					{ name: "bash" },
				],
				setActiveToolsByName: () => {},
				appendMessage: (m: unknown) => sm.appendMessage(m as never),
				agent: {
					streamFunction: fakeStreamFn,
					state: { tools: [] },
				},
			};

			const engine = new StageEngine({
				cwd: dir,
				getSession: () => fakeSession as never,
				getModel: () => ({ id: "mock-model", provider: "mock", contextWindow: 128000 }),
				getAuth: async () => ({ apiKey: "test-key" }),
				sideStreamFn: fakeStreamFn,
				projectControl: {
					discover: () => [],
					call: async () => ({ status: 200, ok: true, headers: {}, body: { ok: true } }),
					classifyRisk: () => "read",
				},
			});

			assert.equal(engine.mode, "agent");
			const outcome = await engine.performTurn("你好，检查一下环境");
			assert.equal(outcome.aborted, false);
			assert.equal(outcome.error, undefined);
			assert.equal(outcome.mode, "agent");
			assert.equal(outcome.checkpoint, undefined);

			assert.match(seenSystemPrompt, /GLOBAL_AGENT_RULE_MARKER_OK/);
			assert.match(seenSystemPrompt, /无工作区独立会话|Standalone Global Session/);
			assert.equal(seenTemp, 0.66);

			// 独立会话应包含全局控制与基础规划工具
			assert.ok(seenToolNames.includes("project_control"));
			assert.ok(seenToolNames.includes("update_plan"));
			assert.ok(seenToolNames.includes("json_query"));
			// 严禁泄漏单卡专属工具
			assert.ok(!seenToolNames.includes("world_state_update"));
			assert.ok(!seenToolNames.includes("panel_write"));
			assert.ok(!seenToolNames.includes("lorebook_write"));
			assert.ok(!seenToolNames.includes("card_edit"));
			assert.ok(!seenToolNames.includes("screenshot"));
			// 确认会话 JSONL 已落盘到 .liyuan-global/sessions
			const sessFile = sm.getSessionFile();
			assert.ok(sessFile && existsSync(sessFile));
			assert.ok(sessFile.startsWith(sessionsDir));
		} finally {
			if (prevAgentDir === undefined) delete process.env.LIYUAN_CODING_AGENT_DIR;
			else process.env.LIYUAN_CODING_AGENT_DIR = prevAgentDir;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("无工作区独立会话：CLI 参数、控制目录与子进程全链路闭环", () => {
	it("parseCliArgs 支持 --global / --no-workspace，CONTROL_API_CATALOG 已登记独立会话端点", () => {
		assert.equal(parseCliArgs(["--cli", "--global"]).global, true);
		assert.equal(parseCliArgs(["--no-workspace", "-p", "/status"]).global, true);
		assert.equal(classifyControlRisk("GET", "/api/global-sessions"), "read");
		assert.equal(classifyControlRisk("POST", "/api/global-sessions"), "high");
		assert.equal(classifyControlRisk("POST", "/api/global-sessions/open"), "high");
		assert.equal(classifyControlRisk("POST", "/api/global-sessions/rename"), "write");
		assert.equal(classifyControlRisk("DELETE", "/api/global-sessions?path=x"), "high");
		assert.equal(requiresDeferredInModelTurn("POST", "/api/global-sessions"), true);
		assert.equal(requiresDeferredInModelTurn("POST", "/api/global-sessions/open"), true);
		assert.ok(discoverControlCatalog("global-sessions").length >= 5);
		assert.ok(discoverControlCatalog("/api/workspaces/sessions").length >= 1);
	});

	it("真实 CLI 子进程：0 工作区冷启自动入独立会话 + --global CRUD + 工作区会话懒查询", () => {
		const dir = mkTmp("liyuan-cli-global-");
		const agentDir = mkTmp("liyuan-cli-agent-");
		try {
			const runCli = (args: string[]) => {
				const r = spawnSync(process.execPath, [join(PRODUCT_ROOT, "server", "main.ts"), ...args], {
					cwd: dir,
					env: {
						...process.env,
						LIYUAN_PRODUCT_ROOT: PRODUCT_ROOT,
						LIYUAN_CODING_AGENT_DIR: agentDir,
					},
					encoding: "utf8",
					timeout: 30_000,
				});
				assert.equal(r.status, 0, `CLI exited ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
				const lines = r.stdout
					.split(/\r?\n/)
					.map((l) => l.trim())
					.filter(Boolean)
					.map((l) => JSON.parse(l) as Record<string, unknown>);
				return lines;
			};

			// 1. 0 工作区冷启自动落入 global session
			const statusLines = runCli(["-p", "/status", "--json"]);
			const statusEv = statusLines.find((e) => e.type === "status");
			assert.ok(statusEv, `Expected status event, got: ${JSON.stringify(statusLines)}`);
			const statusData = statusEv.data as Record<string, unknown>;
			assert.equal(statusData.sessionScope, "global");
			assert.equal(statusData.workspace, null);
			assert.equal(statusData.mode, "agent");

			// 2. 新建带名独立会话（立即落盘）
			const createdLines = runCli(["--global", "--api", "POST", "/api/global-sessions", '{"name":"全局预设移植"}', "--json"]);
			const createdRes = createdLines.find((e) => e.type === "api_result");
			assert.equal(createdRes?.ok, true);
			const createdBody = createdRes?.body as { sessionId: string; path: string };
			assert.ok(createdBody.path && existsSync(createdBody.path));

			// 3. 列出并重命名该独立会话
			const listLines = runCli(["--global", "--api", "GET", "/api/global-sessions", "--json"]);
			const listBody = listLines.find((e) => e.type === "api_result")?.body as {
				active: boolean;
				sessions: Array<{ id: string; path: string; name?: string }>;
			};
			assert.equal(listBody.active, true);
			assert.ok(listBody.sessions.some((s) => s.name === "全局预设移植"));

			const renameLines = runCli([
				"--global",
				"--api",
				"POST",
				"/api/global-sessions/rename",
				JSON.stringify({ path: createdBody.path, name: "已改名独立会话" }),
				"--json",
			]);
			assert.equal(renameLines.find((e) => e.type === "api_result")?.ok, true);
			const rawJsonl = readFileSync(createdBody.path, "utf8");
			assert.match(rawJsonl, /已改名独立会话/);

			// 4. 新建一个工作区，确认 --global 仍强制进入独立会话，且 /api/workspaces/sessions 可懒查询该工作区会话
			const ws = createBlankWorkspace(dir, { name: "测试作品A", mode: "roleplay" });
			writeFileSync(
				resolveConfigPath(dir),
				JSON.stringify({ workspace: ws.id, card: `cards/${ws.id}`, configVersion: 3 }, null, "\t"),
				"utf8",
			);
			const globalWithWs = runCli(["--global", "-p", "/status", "--json"]);
			const globalStatus = globalWithWs.find((e) => e.type === "status")?.data as Record<string, unknown>;
			assert.equal(globalStatus.sessionScope, "global");
			assert.equal(globalStatus.workspace, null);

			const wsSessLines = runCli(["--global", "--api", "GET", `/api/workspaces/sessions?workspaceId=${encodeURIComponent(ws.id)}`, "--json"]);
			const wsSessBody = wsSessLines.find((e) => e.type === "api_result")?.body as {
				ok: boolean;
				workspaceId: string;
				sessions: unknown[];
			};
			assert.equal(wsSessBody.ok, true);
			assert.equal(wsSessBody.workspaceId, ws.id);
			assert.ok(Array.isArray(wsSessBody.sessions));

			// 5. 删除独立会话（即使当前正打开它也能安全切换并删除）
			const delLines = runCli([
				"--global",
				"--api",
				"DELETE",
				`/api/global-sessions?path=${encodeURIComponent(createdBody.path)}`,
				"--json",
			]);
			assert.equal(delLines.find((e) => e.type === "api_result")?.ok, true);
			assert.equal(existsSync(createdBody.path), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});
