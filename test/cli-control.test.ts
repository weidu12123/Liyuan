import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";

import { createCliFrontend, parseCliArgs } from "../server/cli-frontend.ts";
import { tryHandleCliCommand } from "../server/cli-commands.ts";
import {
	classifyControlRisk,
	discoverControlCatalog,
	dispatchInProcessApi,
	redactSecretsInPayload,
	requiresDeferredInModelTurn,
} from "../server/inprocess-api.ts";
import type { RestHost } from "../server/rest.ts";
import { sandboxScope, sandboxVerdict } from "../src/sandbox.ts";
import { runProjectControlTool } from "../src/tools/project-control.ts";
import { createBlankWorkspace } from "../src/workspace.ts";

const PRODUCT_ROOT = resolve(process.cwd());

describe("CLI 参数解析与无竞态前端（server/cli-frontend.ts）", () => {
	it("完整解析启动参数，-p / --api / --json 自动开启 cliMode", () => {
		const a = parseCliArgs(["--workspace", "demo", "-m", "write", "--model", "deepseek/deepseek-chat", "--new", "-y", "--json"]);
		assert.equal(a.cliMode, true);
		assert.equal(a.workspace, "demo");
		assert.equal(a.mode, "agent");
		assert.equal(a.model, "deepseek/deepseek-chat");
		assert.equal(a.newSession, true);
		assert.equal(a.yes, true);
		assert.equal(a.json, true);

		const b = parseCliArgs(["-p", "/status"]);
		assert.equal(b.cliMode, true);
		assert.equal(b.prompt, "/status");

		const c = parseCliArgs(["--api", "post", "/api/workspaces", '{"kind":"blank","name":"t"}', "--non-interactive"]);
		assert.equal(c.cliMode, true);
		assert.deepEqual(c.api, { method: "POST", path: "/api/workspaces", bodyRaw: '{"kind":"blank","name":"t"}' });
		assert.equal(c.nonInteractive, true);
	});

	it("管道多行提前 EOF 时，cli.ask 消费预读队列而非误判停止", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		const chunks: string[] = [];
		output.on("data", (c) => chunks.push(c.toString("utf8")));

		const fe = createCliFrontend({ input, output, isTTY: false });
		input.end("第一行指令\n1\n");
		// 等 readline 消费完输入流并触发 close
		await new Promise((r) => setTimeout(r, 30));

		const first = await fe.readLine();
		assert.equal(first, "第一行指令");
		const picked = await fe.ask("是否允许越界读取？", ["允许本次", "拒绝"], undefined, { source: "stage" });
		assert.equal(picked, "允许本次");
		fe.close();
	});

	it("--yes 自动批准，--non-interactive 拒绝且不挂起", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		const outYes: string[] = [];
		output.on("data", (c) => outYes.push(c.toString("utf8")));

		const feYes = createCliFrontend({ input, output, isTTY: false, yes: true, json: true });
		const ansYes = await feYes.ask("允许高风险操作？", ["允许本次", "本会话允许"]);
		assert.equal(ansYes, "允许本次");
		const parsedYes = JSON.parse(outYes.join("").trim());
		assert.equal(parsedYes.type, "choice");
		assert.equal(parsedYes.auto, true);
		feYes.close();

		const input2 = new PassThrough();
		const output2 = new PassThrough();
		const feNi = createCliFrontend({ input: input2, output: output2, isTTY: false, nonInteractive: true });
		const ansNi = await feNi.ask("允许高风险操作？", ["允许本次"]);
		assert.equal(ansNi, undefined);
		feNi.close();
	});
});

describe("进程内控制总线（server/inprocess-api.ts）", () => {
	it("风险分级与容器切换轮末交接判定准确", () => {
		assert.equal(classifyControlRisk("GET", "/api/workspaces"), "read");
		assert.equal(classifyControlRisk("PUT", "/api/workspace/meta"), "write");
		assert.equal(classifyControlRisk("DELETE", "/api/workspaces?workspace=a"), "high");
		assert.equal(classifyControlRisk("POST", "/api/auth"), "high");
		assert.equal(classifyControlRisk("PUT", "/api/config", { turboMode: true }), "high");
		assert.equal(classifyControlRisk("PUT", "/api/config", { compactEveryNTurns: 20 }), "write");

		assert.equal(requiresDeferredInModelTurn("POST", "/api/workspaces/switch"), true);
		assert.equal(requiresDeferredInModelTurn("POST", "/api/mode"), true);
		assert.equal(requiresDeferredInModelTurn("PUT", "/api/workspace/meta"), false);
	});

	it("响应体凭据脱敏：掩码明文 API Key / Authorization，保留 $ENV 变量名", () => {
		const redacted = redactSecretsInPayload({
			providers: {
				deepseek: { apiKey: "sk-real-secret-1234", baseUrl: "https://api.deepseek.com" },
				envProv: { apiKey: "$DEEPSEEK_API_KEY" },
			},
			relayPolicy: {
				customHeaders: { Authorization: "Bearer secret-tok", "X-Custom": "safe" },
			},
		}) as Record<string, unknown>;
		const provs = redacted.providers as Record<string, { apiKey: string }>;
		assert.equal(provs.deepseek.apiKey, "***");
		assert.equal(provs.envProv.apiKey, "$DEEPSEEK_API_KEY");
		const headers = (redacted.relayPolicy as { customHeaders: Record<string, string> }).customHeaders;
		assert.equal(headers.Authorization, "***");
		assert.equal(headers["X-Custom"], "safe");
	});

	it("内部模型在流式回合中调用容器切换类端点自动进入轮末交接队列（202 deferred），不撞 409", async () => {
		const queued: Array<{ label: string; run: () => Promise<string | void> }> = [];
		let switchedMode: string | null = null;
		const stubHost = {
			cwd: PRODUCT_ROOT,
			isStreaming: () => true,
			switchConversationMode: async (m: "roleplay" | "agent") => {
				switchedMode = m;
			},
		} as unknown as RestHost;

		const res = await dispatchInProcessApi({
			method: "POST",
			path: "/api/mode",
			body: { mode: "agent" },
			host: stubHost,
			extra: {
				enqueueDeferredAction: (label, run) => queued.push({ label, run }),
			},
			caller: "model",
		});
		assert.equal(res.status, 202);
		assert.equal(res.ok, true);
		assert.equal(res.deferred, true);
		assert.equal(switchedMode, null);
		assert.equal(queued.length, 1);

		// 模拟轮末交接执行
		await queued[0]!.run();
		assert.equal(switchedMode, "agent");
	});

	it("discoverControlCatalog 支持分组与关键词检索，runProjectControlTool 正确分发", async () => {
		const workspaceEndpoints = discoverControlCatalog(undefined, "workspace");
		assert.ok(workspaceEndpoints.length >= 10);
		const authEndpoints = discoverControlCatalog("API key");
		assert.ok(authEndpoints.some((e) => e.path === "/api/auth" && e.params?.includes('"key"')));

		const r1 = await runProjectControlTool(
			{
				discover: (q, g) => discoverControlCatalog(q, g),
				call: async () => ({ ok: true, status: 200, body: { hello: "world" } }),
			},
			{ action: "discover", group: "workspace" },
			"stage",
		);
		assert.equal(r1.isError, undefined);
		assert.ok(r1.text.includes("/api/workspaces"));

		const r2 = await runProjectControlTool(
			{
				discover: () => [],
				call: async ({ method, path }) => ({ ok: true, status: 200, body: { method, path } }),
			},
			{ action: "call", method: "GET", path: "/api/status" },
			"stage",
		);
		assert.equal(r2.isError, false);
		assert.ok(r2.text.includes("/api/status"));
	});
});

describe("沙箱根相对路径补齐（src/sandbox.ts）与写作模式命令守卫（server/cli-commands.ts）", () => {
	it("liyuan.agent.json / .liyuan-mcp.json 相对路径准确锚定到项目根而非当前工作区", () => {
		const tmp = mkdtempSync(join(tmpdir(), "liyuan-sandbox-root-"));
		try {
			const ws = createBlankWorkspace(tmp, { name: "沙箱测试", mode: "agent" });
			const scope = sandboxScope(tmp, { card: `cards/${ws.id}`, workspace: ws.id } as never, ws.dir);
			const emptyGrants = { dirs: [], bashAllow: [] };
			const v1 = sandboxVerdict("read", { path: "liyuan.agent.json" }, scope, emptyGrants);
			const v2 = sandboxVerdict("read", { path: ".liyuan-mcp.json" }, scope, emptyGrants);
			assert.equal(v1.kind, "ask");
			assert.equal(resolve(v1.target), resolve(tmp, "liyuan.agent.json"));
			assert.equal(v2.kind, "ask");
			assert.equal(resolve(v2.target), resolve(tmp, ".liyuan-mcp.json"));
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("写作模式下拦截扮演专属命令（/reroll /swipe 等）并放行 /line 世界线查看", async () => {
		const notices: Array<{ level: string; text: string }> = [];
		const outputs: string[] = [];
		const stubHost = {
			cwd: PRODUCT_ROOT,
			isStreaming: () => false,
			worldlineView: () => ({
				lines: [],
				currentSaveId: null,
				leafEntryId: null,
				graph: { nodes: [], currentNodeId: null, branchCount: 0, leafEntryId: null },
			}),
		} as unknown as RestHost;
		for (const cmd of ["/reroll", "/swipe next", "/greeting 1", "/editreply hi", "/branch", "/rp"]) {
			const handled = await tryHandleCliCommand(cmd, {
				cwd: PRODUCT_ROOT,
				mode: "agent",
				isStreaming: () => false,
				host: stubHost,
				extra: {},
				notify: (level, text) => notices.push({ level, text }),
			});
			assert.equal(handled, true, `${cmd} 应被写作模式守卫拦截`);
		}
		assert.equal(notices.length, 6);
		assert.ok(notices.every((n) => n.level === "warning" && n.text.includes("仅扮演模式可用")));

		const lineHandled = await tryHandleCliCommand("/line", {
			cwd: PRODUCT_ROOT,
			mode: "agent",
			isStreaming: () => false,
			host: stubHost,
			extra: {},
			notify: (level, text) => {
				if (level === "info") outputs.push(text);
			},
		});
		assert.equal(lineHandled, true, "/line 在写作模式下应可用");
		assert.ok(outputs.some((o) => o.includes("[line]") && o.includes("当前会话世界线")));
	});
});

describe("隔离真机 --cli 端到端测试（不碰线上数据与 7620 端口）", () => {
	it("验证 --help、--api --json、REPL 全套控制命令、-p 单轮执行与失败非零退出码", () => {
		const dataDir = mkdtempSync(join(tmpdir(), "liyuan-cli-e2e-data-"));
		const agentDir = mkdtempSync(join(tmpdir(), "liyuan-cli-e2e-agent-"));
		const env = {
			...process.env,
			LIYUAN_PRODUCT_ROOT: PRODUCT_ROOT,
			LIYUAN_CODING_AGENT_DIR: agentDir,
			PI_CODING_AGENT_DIR: agentDir,
		};
		const runCli = (args: string[], stdinText?: string) =>
			spawnSync(process.execPath, [join(PRODUCT_ROOT, "server", "main.ts"), ...args], {
				cwd: dataDir,
				env,
				encoding: "utf8",
				input: stdinText,
				timeout: 30_000,
			});

		try {
			// 1. --help 零冷启退出 0
			const rHelp = runCli(["--help"]);
			assert.equal(rHelp.status, 0, rHelp.stderr);
			assert.ok(rHelp.stdout.includes("--workspace"));
			assert.ok(rHelp.stdout.includes("--api"));

			// 2. --api POST 创建空白 V3 写作工作区（--json 纯净 NDJSON）
			const rCreate = runCli([
				"--api",
				"POST",
				"/api/workspaces",
				JSON.stringify({ action: "blank", name: "CLI端到端验证", mode: "agent" }),
				"--json",
			]);
			assert.equal(rCreate.status, 0, `stderr=${rCreate.stderr}\nstdout=${rCreate.stdout}`);
			const createLines = rCreate.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
			const createEvt = createLines.find((e) => e.type === "api_result");
			assert.ok(createEvt?.ok, `createEvt=${JSON.stringify(createEvt)}`);
			const wsId = createEvt.body.workspace.id as string;
			assert.ok(wsId && existsSync(join(dataDir, "cards", wsId, ".liyuan", "workspace.json")));

			// 3. 管道 REPL 多命令连跑：切工作区/模式/守卫/状态/沙箱/访问密码/共享库/帮助
			const replScript = [
				"/workspace list",
				`/workspace switch ${wsId}`,
				"/mode agent",
				"/line",
				"/reroll",
				'/api PUT /api/state {"patch":{"time":"嘉宁十六年秋","location":"西山破庙"}}',
				"/state",
				"/api GET /api/fs/tree?scope=library&lib=presets",
				"/sandbox list",
				"/access set cli-pass-123",
				"/access status",
				"/access clear",
				"/access status",
				"/config get language",
				"/rules list",
				"/status",
				"/help",
				"/exit",
			].join("\n") + "\n";

			const rRepl = runCli(["--cli"], replScript);
			assert.equal(rRepl.status, 0, `stderr=${rRepl.stderr}\nstdout=${rRepl.stdout}`);
			assert.ok(!rRepl.stdout.includes("restored is not defined"), "绝不应再出现 session_tree restored 扩展报错");
			assert.ok(rRepl.stdout.includes("CLI端到端验证"), "工作区列表/切换应有可见输出");
			assert.ok(rRepl.stdout.includes("[line]"), "写作模式下 /line 应正常输出当前会话世界线");
			assert.ok(rRepl.stdout.includes("仅扮演模式可用"), "写作模式下 /reroll 应有明确守卫回显");
			assert.ok(rRepl.stdout.includes("嘉宁十六年秋") && rRepl.stdout.includes("西山破庙"), "/state 应直读 V3 权威世界状态");
			assert.ok(rRepl.stdout.includes("assets/presets"), "/api/fs/tree?scope=library&lib=presets 应返回全局预设物理目录");
			assert.ok(rRepl.stdout.includes("Web 访问密码：已开启"), "访问密码开启应有回显");
			assert.ok(rRepl.stdout.includes("已关闭并清除 Web 访问密码"), "访问密码清除应有回显");
			assert.ok(rRepl.stdout.includes("Web 访问密码：未开启"), "访问密码清除后状态应为未开启");
			assert.ok(rRepl.stdout.includes("[rules]"), "/rules list 应有可见输出");
			assert.ok(rRepl.stdout.includes("[help]"), "/help 应正常输出命令清单");

			// 4. -p 单轮非交互 + --workspace + --mode + --json
			const rSingle = runCli(["--workspace", wsId, "--mode", "roleplay", "-p", "/status", "--json"]);
			assert.equal(rSingle.status, 0, `stderr=${rSingle.stderr}\nstdout=${rSingle.stdout}`);
			const singleEvents = rSingle.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
			const statusEvt = singleEvents.find((e) => e.type === "status");
			assert.equal(statusEvt?.data?.mode, "roleplay");
			assert.equal(statusEvt?.data?.workspace?.id, wsId);

			// 5. 指定不存在的工作区应返回非零退出码
			const rBad = runCli(["--workspace", "no-such-ws-xyz", "--api", "GET", "/api/status", "--json"]);
			assert.equal(rBad.status, 1);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
			rmSync(agentDir, { recursive: true, force: true });
		}
	});
});
