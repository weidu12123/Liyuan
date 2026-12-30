import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { setUiLocale } from "../src/i18n/index.ts";
import {
	detectJsonCollections,
	getJsonNode,
	inspectJsonFile,
	overviewJsonFile,
	parseNodePath,
	searchJsonFile,
	sliceJsonFile,
} from "../src/json-explorer.ts";
import { buildNativeCodingKernelTools, PI_NATIVE_TOOL_NAMES } from "../src/kernel/native-tools.ts";
import { createJsonQueryKernelTool } from "../src/kernel/json-query-tool.ts";
import { NATIVE_TOOL_ACCESS, sandboxScope, sandboxVerdict } from "../src/sandbox.ts";
import { createBlankWorkspace } from "../src/workspace.ts";
import { handleApiRequest, type RestHost } from "../server/rest.ts";

function makeMinimalRestHost(cwd: string): RestHost {
	const stub = async () => {};
	return {
		cwd,
		isStreaming: () => false,
		currentModel: () => null,
		availableModels: () => [],
		setModel: async () => {},
		setThinking: () => {},
		setAuthKey: async () => {},
		removeAuth: async () => {},
		agentDir: () => join(cwd, ".agent"),
		providerSnapshot: () => null,
		refreshModels: stub,
		reloadSession: stub,
		softRefreshConfig: stub,
		settleCardPreview: () => true,
		settleScreenshot: () => true,
		runCardPreview: async () => ({ ok: true, id: "mock" }),
		switchToCard: async () => "switched" as const,
		switchWorkspace: async () => "switched" as const,
		promptCommand: stub,
		queueCommand: () => false,
		importPanels: async () => ({ imported: 0, names: [], errors: [] }),
		closePanel: stub,
		deleteSession: stub,
		deleteChat: stub,
		deleteWorkspace: stub,
		refreshSessionsBroadcast: stub,
		sessions: async () => [],
		listWorldlines: () => ({ currentLineId: "main", lines: [], saves: [] }),
		jumpWorldline: async () => {},
		renameWorldline: () => {},
		deleteWorldlineSave: () => {},
		currentSessionFile: () => undefined,
		currentChatId: () => undefined,
		currentChatDir: () => undefined,
		currentWorkspaceId: () => undefined,
		currentMode: () => "roleplay" as const,
		switchMode: async () => {},
		currentCardRef: () => undefined,
		stateSnapshot: () => ({}),
		panelsSnapshot: () => ({}),
		storyOutline: () => null,
		storyDiff: () => [],
		restoreStory: stub,
		deleteStoryChapter: stub,
		notify: () => {},
		updateRestart: () => {},
	} as unknown as RestHost;
}

test("parseNodePath：兼容点路径、数字下标、引号特殊键与 $ 前缀", () => {
	assert.deepEqual(parseNodePath(""), []);
	assert.deepEqual(parseNodePath("$"), []);
	assert.deepEqual(parseNodePath("$.data.character_book.entries[12].content"), [
		"data",
		"character_book",
		"entries",
		12,
		"content",
	]);
	assert.deepEqual(parseNodePath(`entries[0]["extra.key"]['a b']`), ["entries", 0, "extra.key", "a b"]);
});

test("JSONL 引擎：字节偏移索引、超大单行(>100KB)不崩溃、倒序分页、字段投影、解析后搜索与坏行容错", () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-json-exp-jsonl-"));
	try {
		const file = join(dir, "huge.jsonl");
		const bigAlt = "备选版本噪声。".repeat(3000); // ~21KB/项，6 项 > 120KB 单行！
		const lines = [
			JSON.stringify({ user_name: "沈青", character_name: "林清霜", version: 1 }),
			JSON.stringify({
				name: "林清霜",
				is_user: false,
				mes: "第一段：雪落青云峰。\n第二段：「玄冥阁旧印」藏于寒潭。",
				swipes: [bigAlt, bigAlt, bigAlt, bigAlt, bigAlt, bigAlt],
				swipe_id: 0,
			}),
			"{broken json line should not crash",
			JSON.stringify({
				name: "沈青",
				is_user: true,
				mes: "我记住寒潭坐标了。\n准备夜探。",
			}),
		];
		// 混用 CRLF 与多余空行、加 UTF-8 BOM
		const raw = `\uFEFF${lines.join("\r\n\r\n")}\r\n`;
		writeFileSync(file, raw, "utf8");

		const insp = inspectJsonFile(file);
		assert.equal(insp.format, "jsonl");
		assert.equal(insp.totalLines, 4);
		assert.ok(insp.fieldStats && insp.fieldStats.length > 0);
		const mesStat = insp.fieldStats.find((f) => f.name === "mes");
		const swipesStat = insp.fieldStats.find((f) => f.name === "swipes");
		assert.ok(mesStat && mesStat.isMultiline);
		assert.ok(swipesStat && swipesStat.isComplex && swipesStat.maxChars > 100_000);

		// 1. 字段投影跳过 120KB swipes + 倒序查看最新两条
		const rev = sliceJsonFile(file, {
			offset: 1,
			limit: 2,
			reverse: true,
			fields: ["name", "mes"],
		});
		assert.equal(rev.returned, 2);
		assert.equal(rev.items[0]!.line, 4);
		assert.equal((rev.items[0]!.value as Record<string, unknown>).name, "沈青");
		assert.equal(rev.items[1]!.line, 3);
		assert.ok(rev.items[1]!.parseError, "坏行应优雅返回 parseError 而不抛异常");

		// 2. 不传 fields 读超 120KB 单行时自动受预算保护折叠复杂字段而不失败
		const singleHuge = sliceJsonFile(file, { offset: 2, limit: 1, maxTotalChars: 4000 });
		assert.equal(singleHuge.returned, 1);
		assert.equal(singleHuge.items[0]!.line, 2);
		assert.ok(singleHuge.items[0]!.collapsedFields?.swipes);

		// 3. 解析后跨转义换行搜索（真实字符串含 \n，搜索跨行或双引号均可命中）
		const found = searchJsonFile(file, { query: "玄冥阁旧印", fields: ["mes"] });
		assert.equal(found.returned, 1);
		assert.equal(found.matches[0]!.line, 2);
		assert.equal(found.matches[0]!.field, "mes");
		assert.equal(found.matches[0]!.meta?.name, "林清霜");
		assert.match(found.matches[0]!.snippet, /玄冥阁旧印/);

		// 4. get 单节点支持 [line].path 写法与长文本字符分页
		const node1 = getJsonNode(file, { path: "[2].mes", charOffset: 0, charLimit: 10 });
		assert.equal(node1.type, "string");
		assert.equal(node1.line, 2);
		assert.equal(node1.hasMore, true);
		assert.equal(node1.nextCharOffset, 10);
		const node2 = getJsonNode(file, { line: 2, path: "mes", charOffset: 10, charLimit: 100 });
		assert.equal(node2.hasMore, false);
		assert.equal((node1.text ?? "") + (node2.text ?? ""), "第一段：雪落青云峰。\n第二段：「玄冥阁旧印」藏于寒潭。");

		// 5. 文件修改后缓存自动失效
		writeFileSync(file, `${raw}${JSON.stringify({ name: "长老", mes: "新增第五行" })}\n`, "utf8");
		assert.equal(inspectJsonFile(file).totalLines, 5);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("JSON 大文档引擎：顶层概览、大数组分块懒展开([0..49]/[50..99])与全树检索", () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-json-exp-doc-"));
	try {
		const file = join(dir, "worldbook.json");
		const entries = Array.from({ length: 120 }, (_, i) => ({
			uid: i,
			title: `设定条目-${i}`,
			content: i === 77 ? "暗星盟密室位于北麓石壁之后。" : `第 ${i} 条正文内容。\n第二行说明。`,
		}));
		writeFileSync(file, JSON.stringify({ name: "青云志", meta: { version: 3 }, entries }), "utf8");

		const insp = inspectJsonFile(file);
		assert.equal(insp.format, "json");
		assert.equal(insp.rootType, "object");
		assert.equal(insp.rootLength, 3);

		// 分块懒加载 [0..49] 与 [50..99]
		const chunk1 = getJsonNode(file, { path: "entries", childOffset: 0, childLimit: 50 });
		assert.equal(chunk1.type, "array");
		assert.equal(chunk1.totalChildren, 120);
		assert.equal(chunk1.children?.length, 50);
		assert.equal(chunk1.hasMore, true);
		assert.equal(chunk1.nextChildOffset, 50);

		const chunk2 = getJsonNode(file, { path: "entries", childOffset: 50, childLimit: 50 });
		assert.equal(chunk2.children?.length, 50);
		assert.equal(chunk2.children?.[0]!.path, "entries[50]");

		// 搜索定位到第 77 项
		const sr = searchJsonFile(file, { query: "暗星盟密室" });
		assert.equal(sr.returned, 1);
		assert.equal(sr.matches[0]!.path, "entries[77].content");

		// 直接按搜索结果路径取回完整内容
		const hitNode = getJsonNode(file, { path: sr.matches[0]!.path });
		assert.equal(hitNode.type, "string");
		assert.equal(hitNode.text, "暗星盟密室位于北麓石壁之后。");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("json_query 内核工具与沙箱：双模式装配、只读权限守恒、英文模式零汉字", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-json-exp-tool-"));
	try {
		const ws = createBlankWorkspace(cwd, { name: "工具测试" });
		mkdirSync(join(ws.dir, "memory"), { recursive: true });
		const stPath = join(ws.dir, "memory", "ST.jsonl");
		writeFileSync(
			stPath,
			`${JSON.stringify({ name: "Lyra", mes: "First line.\nSecret key: ASTROLABE" })}\n`,
			"utf8",
		);

		assert.equal(NATIVE_TOOL_ACCESS.json_query, "read");
		assert.equal(PI_NATIVE_TOOL_NAMES.has("json_query"), false, "不得将梨园自研工具名传给 pi setActiveToolsByName");

		// 统一工作区沙箱：双模式放行工作区内 memory/ST.jsonl，硬拒 .liyuan/ 内部文件，越界文件走 ask 授权
		const wsScope = sandboxScope(cwd, { card: `cards/${ws.id}`, workspace: ws.id }, ws.dir);
		assert.equal(sandboxVerdict("json_query", { path: stPath, action: "inspect" }, wsScope, { dirs: [], bashAllow: [] }).kind, "allow");
		assert.equal(
			sandboxVerdict("json_query", { path: join(ws.dir, ".liyuan", "workspace.json"), action: "inspect" }, wsScope, { dirs: [], bashAllow: [] }).kind,
			"deny",
		);
		assert.equal(
			sandboxVerdict("json_query", { path: join(cwd, "liyuan.config.json"), action: "inspect" }, wsScope, { dirs: [], bashAllow: [] }).kind,
			"ask",
		);

		// buildNativeCodingKernelTools 自动注入 json_query
		const defs = buildNativeCodingKernelTools({ cwd, defaultDir: ws.dir, allowedNames: ["read", "json_query"] });
		assert.ok(defs.some((d) => d.name === "json_query" && d.access === "read"));

		// 英文模式工具描述与全部回执零汉字
		setUiLocale("en");
		const enTool = createJsonQueryKernelTool({ cwd, defaultDir: ws.dir });
		assert.doesNotMatch(enTool.description, /[\u4e00-\u9fff]/);
		const rInsp = await enTool.execute("t1", { path: "memory/ST.jsonl", action: "inspect" });
		const rSlice = await enTool.execute("t2", { path: "memory/ST.jsonl", action: "slice", fields: ["name", "mes"] });
		const rSearch = await enTool.execute("t3", { path: "memory/ST.jsonl", action: "search", query: "ASTROLABE" });
		const rGet = await enTool.execute("t4", { path: "memory/ST.jsonl", action: "get", line: 1, nodePath: "mes" });
		for (const r of [rInsp, rSlice, rSearch, rGet]) {
			const txt = r.content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
			assert.equal(r.isError, undefined);
			assert.doesNotMatch(txt, /[\u4e00-\u9fff]/);
		}
		assert.match(rGet.content[0]!.type === "text" ? rGet.content[0]!.text : "", /ASTROLABE/);
	} finally {
		setUiLocale("zh");
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("HTTP GET /api/fs/json-query：突破 512KB 截断（>1MB JSONL 分页/检索/懒取）且拦截路径穿越", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-json-exp-http-"));
	const ws = createBlankWorkspace(cwd, { name: "大档接口" });
	mkdirSync(join(ws.dir, "memory"), { recursive: true });
	const bigFile = join(ws.dir, "memory", "ST.jsonl");
	const padding = "长段描写文字。".repeat(300); // ~2.1KB / 行
	const rows = Array.from({ length: 600 }, (_, i) =>
		JSON.stringify({
			seq: i + 1,
			name: i % 2 === 0 ? "林清霜" : "沈青",
			mes: i === 555 ? "第 556 条包含关键暗号【星槎归港】。" : `第 ${i + 1} 条：${padding}`,
		}),
	);
	writeFileSync(bigFile, `${rows.join("\n")}\n`, "utf8");

	const host = makeMinimalRestHost(cwd);
	const server = createServer((req, res) => {
		void handleApiRequest(req, res, host);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as { port: number };
	const base = `http://127.0.0.1:${port}`;
	try {
		const q = (extra: string) =>
			`${base}/api/fs/json-query?scope=workspace&workspace=${encodeURIComponent(ws.id)}&path=${encodeURIComponent("memory/ST.jsonl")}&${extra}`;

		const rInsp = await fetch(q("action=inspect"));
		assert.equal(rInsp.status, 200);
		const jInsp = (await rInsp.json()) as { ok: boolean; format: string; totalLines: number; sizeBytes: number };
		assert.equal(jInsp.ok, true);
		assert.equal(jInsp.format, "jsonl");
		assert.equal(jInsp.totalLines, 600);
		assert.ok(jInsp.sizeBytes > 1024 * 1024, "测试文件必须 > 1MB（超过旧 512KB 截断线）");

		// 翻到末尾第 590–600 条
		const rTail = await fetch(q("action=slice&offset=590&limit=20"));
		assert.equal(rTail.status, 200);
		const jTail = (await rTail.json()) as { returned: number; items: Array<{ line: number }> };
		assert.equal(jTail.returned, 11);
		assert.equal(jTail.items[jTail.items.length - 1]!.line, 600);

		// 搜中后段第 556 条暗号
		const rSearch = await fetch(q(`action=search&q=${encodeURIComponent("星槎归港")}`));
		assert.equal(rSearch.status, 200);
		const jSearch = (await rSearch.json()) as { returned: number; matches: Array<{ line: number; path: string }> };
		assert.equal(jSearch.returned, 1);
		assert.equal(jSearch.matches[0]!.line, 556);

		// 路径穿越被拒
		const rBad = await fetch(`${base}/api/fs/json-query?scope=workspace&workspace=${encodeURIComponent(ws.id)}&path=${encodeURIComponent("../liyuan.config.json")}&action=inspect`);
		assert.equal(rBad.status, 400);
	} finally {
		await new Promise<void>((r) => server.close(() => r()));
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("JSON 通用集合探测与文档概览：对象字典集合、数组集合、文档+嵌套集合与 object-map 条目级检索（零字段名特判）", () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-json-exp-col-"));
	try {
		// 1. 键值对象字典型（类似 { name, entries: { "0": {...}, "1": {...} } }）
		const mapFile = join(dir, "map-book.json");
		const mapRecords: Record<string, unknown> = {};
		for (let i = 0; i < 40; i++) {
			mapRecords[String(i)] = {
				id: i,
				label: `条目-${i}`,
				active: i % 2 === 0,
				keywords: ["苍岚", `词${i}`],
				body: i === 27 ? "太古剑碑藏于星渊底。\n第二段补充。" : `第 ${i} 条通用文本内容。\n详细说明。`,
			};
		}
		writeFileSync(mapFile, JSON.stringify({ title: "示例典籍", items: mapRecords }), "utf8");

		const inspMap = inspectJsonFile(mapFile);
		assert.equal(inspMap.defaultView, "collection");
		assert.equal(inspMap.collections?.length, 1);
		assert.equal(inspMap.collections?.[0]!.path, "items");
		assert.equal(inspMap.collections?.[0]!.kind, "object-map");
		assert.equal(inspMap.collections?.[0]!.count, 40);

		// object-map 分页切片 + 单条级搜索 recordPath 与 meta
		const sliced = sliceJsonFile(mapFile, { path: "items", offset: 25, limit: 5 });
		assert.equal(sliced.returned, 5);
		assert.equal(sliced.items[2]!.key, "27");
		assert.equal(sliced.items[2]!.path, `items["27"]`);

		const found = searchJsonFile(mapFile, { path: "items", query: "太古剑碑" });
		assert.equal(found.returned, 1);
		assert.equal(found.matches[0]!.recordPath, `items["27"]`);
		assert.equal(found.matches[0]!.meta?.label, "条目-27");

		// 2. 文档优先 + 深层嵌套集合（外层有 2 段以上长文，且不把异构子对象误判为集合）
		const docFile = join(dir, "doc-with-nested.json");
		writeFileSync(
			docFile,
			JSON.stringify({
				format: "v2",
				payload: {
					title: "听雨轩",
					tags: ["古风", "客栈", "治愈"],
					summary: "第一段长文介绍：".repeat(20),
					opening: "第二段长文开篇：\n细雨敲打青瓦。".repeat(12),
					nested: {
						records: [
							{ code: "A", text: "第一条嵌套设定正文" },
							{ code: "B", text: "第二条嵌套设定正文" },
							{ code: "C", text: "第三条嵌套设定正文" },
						],
					},
				},
				extra: { note: "异构附加节点" },
			}),
			"utf8",
		);

		const inspDoc = inspectJsonFile(docFile);
		assert.equal(inspDoc.defaultView, "document");
		assert.equal(inspDoc.collections?.length, 1);
		assert.equal(inspDoc.collections?.[0]!.path, "payload.nested.records");
		assert.equal(inspDoc.collections?.[0]!.kind, "array");

		const ov = overviewJsonFile(docFile, { maxValueChars: 500 });
		const tagsField = ov.fields.find((f) => f.path === "payload.tags");
		assert.deepEqual(tagsField?.tags, ["古风", "客栈", "治愈"]);
		assert.equal(ov.collections.length, 1);

		// 3. 纯异构小对象绝不误判为集合
		assert.deepEqual(detectJsonCollections({ meta: { a: 1 }, config: { b: 2 } }), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
