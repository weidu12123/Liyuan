import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
	applyEntryThinkingMap,
	enableProfile,
	findModelEntry,
	type LiyuanAgentConfig,
	mergeModelEntries,
	modelEntryKey,
	modelsForRuntime,
	normalizeAgentConfig,
	saveAgentConfig,
	seedProviderFromRuntime,
	loadAgentConfig,
	saveProfile,
	syncAgentConfigToRuntime,
} from "../src/agent-config.ts";

function makeTmpDir(): string {
	const d = mkdtempSync(join(tmpdir(), "agent-cfg-"));
	return d;
}

function writeConfig(cwd: string, config: LiyuanAgentConfig): void {
	writeFileSync(join(cwd, "liyuan.agent.json"), JSON.stringify(config, null, "\t"), "utf8");
}

test("mergeModelEntries：保留旧条目的 compat 等额外字段", () => {
	const old = [
		{ id: "deepseek/deepseek-v4-flash", reasoning: true, compat: { supportsDeveloperRole: false, thinkingFormat: "deepseek" } },
	];
	const incoming = [
		{ id: "deepseek/deepseek-v4-flash", reasoning: true, contextWindow: 1000000 },
	];
	const merged = mergeModelEntries(old, incoming);
	assert.equal(merged.length, 1);
	assert.equal(merged[0].id, "deepseek/deepseek-v4-flash");
	assert.equal(merged[0].contextWindow, 1000000); // 新值生效
	assert.deepEqual(merged[0].compat, { supportsDeveloperRole: false, thinkingFormat: "deepseek" }); // 旧值保留
});

test("mergeModelEntries：incoming 的显式值覆盖旧值", () => {
	const old = [{ id: "m1", contextWindow: 8000, compat: { foo: true } }];
	const incoming = [{ id: "m1", contextWindow: 128000, compat: { foo: false } }];
	const merged = mergeModelEntries(old, incoming);
	assert.equal(merged[0].contextWindow, 128000);
	assert.deepEqual(merged[0].compat, { foo: false });
});

test("seedProviderFromRuntime：传入的额外字段不丢失", () => {
	const provider = seedProviderFromRuntime({
		provider: "deepseek",
		baseUrl: "https://api.deepseek.com/v1",
		api: "openai-completions",
		models: [
			{
				id: "deepseek/deepseek-v4-flash",
				reasoning: true,
				contextWindow: 1000000,
				maxTokens: 384000,
				compat: { supportsDeveloperRole: false, thinkingFormat: "deepseek" },
				cost: { input: 0.14, output: 0.28 },
				thinkingLevelMap: { off: null, max: "max" },
			} as any,
		],
	});
	const m = provider.models![0];
	assert.equal(m.id, "deepseek/deepseek-v4-flash");
	assert.deepEqual(m.compat, { supportsDeveloperRole: false, thinkingFormat: "deepseek" });
	assert.deepEqual(m.cost, { input: 0.14, output: 0.28 });
	assert.deepEqual(m.thinkingLevelMap, { off: null, max: "max" });
});

test("enableProfile：磁盘上的 model compat 在启用 profile 后保留", () => {
	const cwd = makeTmpDir();
	try {
		// 磁盘上已有含 compat 的配置
		writeConfig(cwd, {
			version: 1,
			defaultProvider: "deepseek",
			defaultModel: "deepseek/deepseek-v4-flash",
			providers: {
				deepseek: {
					baseUrl: "https://api.deepseek.com/v1",
					api: "openai-completions",
					apiKey: "sk-test",
					models: [{ id: "deepseek/deepseek-v4-flash", reasoning: true, compat: { supportsDeveloperRole: false } }],
				},
			},
		});
		// 仓库里的 profile 没有 compat（保存时还没加）
		saveProfile(cwd, "deepseek", "deepseek", {
			version: 1,
			defaultProvider: "deepseek",
			defaultModel: "deepseek/deepseek-v4-flash",
			providers: {
				deepseek: {
					baseUrl: "https://api.deepseek.com/v1",
					api: "openai-completions",
					apiKey: "sk-test",
					models: [{ id: "deepseek/deepseek-v4-flash", reasoning: true }],
				},
			},
		});
		// 用一个 dummy agentDir（enableProfile 不需要真实 agentDir，syncAgentConfigToRuntime 只写文件）
		const agentDir = join(cwd, ".liyuan", "agent");
		mkdirSync(agentDir, { recursive: true });
		enableProfile(cwd, agentDir, "deepseek");
		// 重读磁盘上的 liyuan.agent.json
		const after = loadAgentConfig(cwd).config;
		const m = after.providers.deepseek?.models?.[0];
		assert.ok(m, "model entry should exist");
		assert.deepEqual(m.compat, { supportsDeveloperRole: false }, "compat should survive enableProfile");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("normalizeAgentConfig：model 上的 compat 原样保留", () => {
	const raw = {
		version: 1,
		providers: {
			test: {
				baseUrl: "https://example.com",
				models: [
					{ id: "m1", compat: { supportsDeveloperRole: false, maxTokensField: "max_tokens" } },
				],
			},
		},
	};
	const cfg = normalizeAgentConfig(raw);
	assert.deepEqual(cfg.providers.test.models![0].compat, { supportsDeveloperRole: false, maxTokensField: "max_tokens" });
});

test("saveAgentConfig → loadAgentConfig 往返保留 model compat", () => {
	const cwd = makeTmpDir();
	try {
		const config: LiyuanAgentConfig = {
			version: 1,
			defaultProvider: "ds",
			providers: {
				ds: {
					baseUrl: "https://api.deepseek.com/v1",
					apiKey: "sk-test",
					models: [{ id: "m1", compat: { supportsDeveloperRole: false }, thinkingLevelMap: { off: null } }],
				},
			},
		};
		saveAgentConfig(cwd, config);
		const loaded = loadAgentConfig(cwd).config;
		assert.deepEqual(loaded.providers.ds.models![0].compat, { supportsDeveloperRole: false });
		assert.deepEqual(loaded.providers.ds.models![0].thinkingLevelMap, { off: null });
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

/* ---------- 同一个模型多条条目（各带各的思考档） ---------- */

test("条目身份：label 优先，没起名回落 id", () => {
	assert.equal(modelEntryKey({ id: "flash" }), "flash");
	assert.equal(modelEntryKey({ id: "flash", label: "flash off" }), "flash off");
	// 空白 label 不算起过名
	assert.equal(modelEntryKey({ id: "flash", label: "   " }), "flash");
});

test("normalizeAgentConfig：同 id 的多条条目一条都不丢，label 各自保留", () => {
	const cfg = normalizeAgentConfig({
		version: 1,
		providers: {
			myproxy: {
				models: [
					{ id: "flash", label: "flash high", thinkingLevel: "high" },
					{ id: "flash", label: "flash off", thinkingLevel: "off" },
					{ id: "pro", thinkingLevel: "high" },
				],
			},
		},
	});
	const list = cfg.providers.myproxy.models!;
	assert.equal(list.length, 3, "三条条目全在——同 id 不许被并掉");
	assert.deepEqual(list.map((m) => modelEntryKey(m)), ["flash high", "flash off", "pro"]);
	assert.equal(findModelEntry(list, "flash off")!.thinkingLevel, "off");
	assert.equal(findModelEntry(list, "flash high")!.thinkingLevel, "high");
	assert.equal(findModelEntry(list, "不存在"), undefined);
});

test("normalizeModelEntry：空 label 不留键（免得配置里一堆没用的空字段）", () => {
	const cfg = normalizeAgentConfig({
		version: 1,
		providers: { p: { models: [{ id: "m", label: "  " }] } },
	});
	assert.ok(!("label" in cfg.providers.p.models![0]), "空 label 应当被删掉");
});

test("mergeModelEntries：按条目配对，不把 high 那条的字段灌进 off 那条", () => {
	const old = [
		{ id: "flash", label: "flash high", thinkingLevel: "high", compat: { a: 1 } },
		{ id: "flash", label: "flash off", thinkingLevel: "off", compat: { b: 2 } },
	];
	const incoming = [
		{ id: "flash", label: "flash high", thinkingLevel: "high" },
		{ id: "flash", label: "flash off", thinkingLevel: "off" },
	];
	const merged = mergeModelEntries(old, incoming);
	assert.equal(merged.length, 2);
	assert.deepEqual(merged[0].compat, { a: 1 });
	assert.deepEqual(merged[1].compat, { b: 2 }, "off 那条拿回的必须是它自己的 compat");
});

test("modelsForRuntime：按 id 收成一条，取第一条", () => {
	const out = modelsForRuntime([
		{ id: "flash", label: "flash high", thinkingLevel: "high" },
		{ id: "flash", label: "flash off", thinkingLevel: "off" },
		{ id: "pro", thinkingLevel: "high" },
	]);
	assert.deepEqual(out.map((m) => m.id), ["flash", "pro"]);
	assert.equal(out[0].thinkingLevel, "high", "取第一条");
	// thinkingLevel 这个键必须还在：运行时靠它的**存在**把模型标成 reasoning
	//（packages/coding-agent/src/core/model-registry.ts:664-668 的梨园补丁），删了等于关死思考
	assert.ok("thinkingLevel" in out[0]);
});

test("syncAgentConfigToRuntime：写进 models.json 的清单已按 id 收敛，配置本身不动", () => {
	const cwd = makeTmpDir();
	try {
		const agentDir = join(cwd, ".liyuan", "agent");
		mkdirSync(agentDir, { recursive: true });
		const config: LiyuanAgentConfig = {
			version: 1,
			defaultProvider: "myproxy",
			defaultModel: "flash",
			defaultModelEntry: "flash off",
			providers: {
				myproxy: {
					baseUrl: "https://example.com",
					api: "openai-completions",
					apiKey: "sk-test",
					models: [
						{ id: "flash", label: "flash high", thinkingLevel: "high" },
						{ id: "flash", label: "flash off", thinkingLevel: "off" },
					],
				},
			},
		};
		syncAgentConfigToRuntime(cwd, agentDir, config);
		const runtime = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")) as {
			providers: Record<string, { models: Array<{ id: string }> }>;
		};
		assert.equal(runtime.providers.myproxy.models.length, 1, "运行时清单里一个 id 只能有一条");
		// 梨园自己那份配置仍是两条
		saveAgentConfig(cwd, config);
		assert.equal(loadAgentConfig(cwd).config.providers.myproxy.models!.length, 2);
		assert.equal(loadAgentConfig(cwd).config.defaultModelEntry, "flash off", "剧情模型指向哪条条目要存得住");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("同 id 多条条目：modelsForRuntime 与 applyEntryThinkingMap 保留后一条的 thinkingLevelMap 与思考标记", () => {
	const models = [
		{ id: "qwen3.8-27b" },
		{ id: "qwen3.8-27b", label: "qwen3.8-27b-nothinking", thinkingLevel: "off", thinkingLevelMap: { off: "none" }, reasoning: true },
	];
	const runtimeModels = modelsForRuntime(models);
	assert.equal(runtimeModels.length, 1);
	assert.deepEqual(runtimeModels[0]!.thinkingLevelMap, { off: "none" });
	assert.equal(runtimeModels[0]!.thinkingLevel, "off");
	assert.equal(runtimeModels[0]!.reasoning, true);

	const entry = findModelEntry(models, "qwen3.8-27b-nothinking")!;
	const bareBase = { id: "qwen3.8-27b", reasoning: false } as {
		id: string;
		reasoning?: boolean;
		thinkingLevelMap?: Record<string, unknown>;
	};
	const patched = applyEntryThinkingMap(bareBase, entry);
	assert.deepEqual(patched.thinkingLevelMap, { off: "none" });
	assert.equal(patched.reasoning, true);
	assert.equal(bareBase.thinkingLevelMap, undefined);
});

test("modelsForRuntime：未显式配置 input 的模型默认补齐 ['text', 'image']，显式配置的原样保留", () => {
	const runtimeModels = modelsForRuntime([
		{ id: "gpt-5.4" },
		{ id: "text-only-model", input: ["text"] },
	]);
	assert.deepEqual(runtimeModels[0]!.input, ["text", "image"]);
	assert.deepEqual(runtimeModels[1]!.input, ["text"]);
});

test("mergeModelEntries：表单清空 contextWindow/maxTokens 时不复活旧值，但保留 thinkingLevel/compat/cost/thinkingLevelMap", () => {
	const old = [
		{
			id: "m1",
			contextWindow: 128000,
			maxTokens: 8192,
			thinkingLevel: "high",
			compat: { supportsDeveloperRole: false },
			cost: { input: 0.1, output: 0.2 },
			thinkingLevelMap: { off: "none" },
		},
	];
	const incoming = [{ id: "m1" }];
	const merged = mergeModelEntries(old, incoming);
	assert.equal(merged.length, 1);
	assert.equal(merged[0]!.contextWindow, undefined, "清空的 contextWindow 不得被复活");
	assert.equal(merged[0]!.maxTokens, undefined, "清空的 maxTokens 不得被复活");
	assert.equal(merged[0]!.thinkingLevel, "high", "未显式修改的 thinkingLevel 应保留");
	assert.deepEqual(merged[0]!.compat, { supportsDeveloperRole: false });
	assert.deepEqual(merged[0]!.cost, { input: 0.1, output: 0.2 });
	assert.deepEqual(merged[0]!.thinkingLevelMap, { off: "none" });
});


