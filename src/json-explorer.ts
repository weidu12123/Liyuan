/**
 * 通用大 JSON / JSONL（NDJSON）只读探查引擎（纯 Node 零外部依赖）。
 *
 * 设计原则：
 * - 单一引擎「一鱼两吃」：同时驱动三模式 Agent 只读工具 `json_query` 与前端分页浏览接口 `GET /api/fs/json-query`；
 * - 零特定业务/酒馆字段特判：所有字段统计、长文识别、大数组折叠均由通用数据结构特征自动推导；
 * - JSONL 采用流式字节偏移索引（Float64Array + Uint32Array + LRU 缓存），O(1) 定位任意行，永不将几十 MB 全量灌入堆；
 * - JSON 单文档按 mtime+size LRU 缓存，支持路径直取、字符串字符级分页与大数组/对象 `[0..49]` 分块懒展开。
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { extname } from "node:path";
import { isStPresetRaw } from "./preset-assemble.ts";

export type JsonFileFormat = "json" | "jsonl";
export type JsonValueType = "object" | "array" | "string" | "number" | "boolean" | "null";

export interface JsonFieldStat {
	name: string;
	types: JsonValueType[];
	presenceCount: number;
	sampleCount: number;
	avgChars: number;
	maxChars: number;
	isMultiline: boolean;
	isComplex: boolean;
}

export interface JsonNodeChildSummary {
	key: string | number;
	path: string;
	type: JsonValueType;
	/** 数组长度或对象键数 */
	length?: number;
	/** 字符串总字符数 */
	chars?: number;
	/** 标量原值（number / boolean / null）或短字符串预览 */
	value?: string | number | boolean | null;
	preview: string;
	isMultiline?: boolean;
	truncated?: boolean;
}

export interface JsonDetectedCollection {
	/** 相对文档根的路径；"" 表示根节点自身即集合 */
	path: string;
	/** 集合形态：数组或同构键值对象字典 */
	kind: "array" | "object-map";
	/** 记录条数 */
	count: number;
	/** 综合结构与文本权重（用于推选主记录集合） */
	score: number;
	/** 自动抽样推导的字段统计 */
	fieldStats: JsonFieldStat[];
	sampleCount: number;
}

export interface JsonOverviewField {
	path: string;
	key: string;
	/** 所属一级对象分组（根级字段省略） */
	group?: string;
	type: JsonValueType;
	value?: string | number | boolean | null;
	/** 简短标量数组（如标签列表），供前端直接渲染为胶囊 */
	tags?: string[];
	totalChars?: number;
	truncated?: boolean;
	isMultiline?: boolean;
	length?: number;
	preview?: string;
	/** 若对应已探测集合，给出集合路径供一键跳转 */
	collectionPath?: string;
}

export interface JsonOverviewResult {
	format: "json";
	rootType: JsonValueType;
	fields: JsonOverviewField[];
	collections: JsonDetectedCollection[];
}

export interface JsonInspectResult {
	format: JsonFileFormat;
	sizeBytes: number;
	/** JSONL 有效非空记录总数 */
	totalLines?: number;
	rootType: JsonValueType;
	/** JSON 数组长度或对象顶层键数；JSONL 时等于 totalLines */
	rootLength?: number;
	/** JSON 顶层键概览（最多前 100 项） */
	topKeys?: JsonNodeChildSummary[];
	topKeysTruncated?: boolean;
	/** JSONL（或 JSON 根对象数组）的抽样字段统计 */
	fieldStats?: JsonFieldStat[];
	sampleCount?: number;
	/** JSON 自动探测出的同构记录集合列表（按权重降序，零业务字段特判） */
	collections?: JsonDetectedCollection[];
	/** 按纯数据结构特征推荐的默认阅读形态 */
	defaultView?: "collection" | "document";
	/** 结构判定：是否为酒馆预设（prompts + prompt_order） */
	isStPreset?: boolean;
}

export interface JsonSliceItem {
	/** JSONL 1-based 行号（仅 format="jsonl"） */
	line?: number;
	/** JSON 数组/对象 0-based 索引或键名 */
	index?: number;
	key?: string;
	path: string;
	value: unknown;
	/** 发生长度截断的字段路径 → 原始总字符数 */
	truncatedFields?: Record<string, number>;
	/** 发生复杂值折叠的字段路径 → 概要说明 */
	collapsedFields?: Record<string, string>;
	parseError?: string;
}

export interface JsonSliceResult {
	format: JsonFileFormat;
	targetPath: string;
	total: number;
	offset: number;
	limit: number;
	reverse: boolean;
	returned: number;
	hasMore: boolean;
	nextOffset?: number;
	budgetStopped?: boolean;
	items: JsonSliceItem[];
}

export interface JsonSearchMatch {
	line?: number;
	path: string;
	/** 命中所在集合记录的条目路径（如 entries["77"] 或 prompts[12]），便于前端点击直达整条阅读 */
	recordPath?: string;
	field: string;
	snippet: string;
	/** 同条记录的前若干短标量元信息，便于辨认归属 */
	meta?: Record<string, string | number | boolean>;
}

export interface JsonSearchResult {
	format: JsonFileFormat;
	query: string;
	regex: boolean;
	caseSensitive: boolean;
	scanned: number;
	total: number;
	offset: number;
	limit: number;
	returned: number;
	hasMore: boolean;
	nextOffset?: number;
	matches: JsonSearchMatch[];
}

export interface JsonNodeResult {
	format: JsonFileFormat;
	line?: number;
	path: string;
	type: JsonValueType;
	/** string 类型时有效 */
	totalChars?: number;
	charOffset?: number;
	text?: string;
	/** array / object 类型时有效 */
	totalChildren?: number;
	childOffset?: number;
	childLimit?: number;
	children?: JsonNodeChildSummary[];
	/** 标量原值（number / boolean / null） */
	value?: number | boolean | null;
	hasMore?: boolean;
	nextCharOffset?: number;
	nextChildOffset?: number;
	parseError?: string;
}

export interface JsonSliceOptions {
	path?: string;
	offset?: number;
	limit?: number;
	reverse?: boolean;
	fields?: string[];
	maxValueChars?: number;
	maxTotalChars?: number;
	/** 是否默认折叠对象内数组/深层嵌套字段（默认 false；超总预算时自动启用兜底） */
	collapseComplex?: boolean;
}

export interface JsonSearchOptions {
	query: string;
	regex?: boolean;
	caseSensitive?: boolean;
	fields?: string[];
	path?: string;
	offset?: number;
	limit?: number;
	contextChars?: number;
}

export interface JsonGetOptions {
	line?: number;
	path?: string;
	fields?: string[];
	charOffset?: number;
	charLimit?: number;
	childOffset?: number;
	childLimit?: number;
	previewChars?: number;
}

const MAX_MONOLITH_JSON_BYTES = 64 * 1024 * 1024; // 64 MiB 单文档 JSON 解析上限
const SCAN_CHUNK_BYTES = 64 * 1024;
const JSONL_LRU_MAX = 8;
const JSON_DOC_LRU_MAX = 4;
const JSON_DOC_CACHE_TOTAL_BYTES = 64 * 1024 * 1024;
const IDENT_KEY_RE = /^[A-Za-z_$\u4e00-\u9fff][\w$\u4e00-\u9fff-]*$/;

interface JsonlLineIndex {
	absPath: string;
	mtimeMs: number;
	size: number;
	count: number;
	starts: Float64Array;
	lengths: Uint32Array;
}

interface JsonDocCacheEntry {
	absPath: string;
	mtimeMs: number;
	size: number;
	data: unknown;
}

const jsonlIndexCache = new Map<string, JsonlLineIndex>();
const jsonDocCache = new Map<string, JsonDocCacheEntry>();

/** 写回 JSON/JSONL 文件后主动失效缓存，避免同毫秒同字节改写读到旧快照 */
export function invalidateJsonExplorerCache(absPath?: string): void {
	if (!absPath) {
		jsonDocCache.clear();
		jsonlIndexCache.clear();
		return;
	}
	jsonDocCache.delete(absPath);
	jsonlIndexCache.delete(absPath);
}

function touchLru<K, V>(map: Map<K, V>, key: K, val: V, maxEntries: number): void {
	map.delete(key);
	map.set(key, val);
	while (map.size > maxEntries) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

export function jsonTypeOf(v: unknown): JsonValueType {
	if (v === null) return "null";
	if (Array.isArray(v)) return "array";
	const t = typeof v;
	if (t === "object") return "object";
	if (t === "string") return "string";
	if (t === "number") return "number";
	if (t === "boolean") return "boolean";
	return "null";
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function stripUtf8Bom(s: string): string {
	return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** 流式扫描构建 JSONL 行字节偏移索引（按 mtimeMs + size 自动缓存失效） */
function getJsonlIndex(absPath: string): JsonlLineIndex {
	const st = statSync(absPath);
	const cached = jsonlIndexCache.get(absPath);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
		touchLru(jsonlIndexCache, absPath, cached, JSONL_LRU_MAX);
		return cached;
	}

	const startsArr: number[] = [];
	const lengthsArr: number[] = [];
	const fd = openSync(absPath, "r");
	try {
		const buf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
		let filePos = 0;
		let lineStart = 0;
		let lineLen = 0;
		let hasNonWs = false;
		let lastNonCrByte = -1;

		const flushLine = () => {
			let effLen = lineLen;
			if (effLen > 0 && lastNonCrByte === 0x0d) {
				effLen -= 1;
			}
			if (hasNonWs && effLen > 0) {
				startsArr.push(lineStart);
				lengthsArr.push(effLen);
			}
		};

		while (true) {
			const bytesRead = readSync(fd, buf, 0, SCAN_CHUNK_BYTES, filePos);
			if (bytesRead <= 0) break;
			for (let i = 0; i < bytesRead; i++) {
				const b = buf[i]!;
				if (b === 0x0a) {
					flushLine();
					lineStart = filePos + i + 1;
					lineLen = 0;
					hasNonWs = false;
					lastNonCrByte = -1;
				} else {
					lineLen += 1;
					lastNonCrByte = b;
					if (!hasNonWs && b !== 0x20 && b !== 0x09 && b !== 0x0d) {
						hasNonWs = true;
					}
				}
			}
			filePos += bytesRead;
		}
		if (lineLen > 0) {
			flushLine();
		}
	} finally {
		closeSync(fd);
	}

	const index: JsonlLineIndex = {
		absPath,
		mtimeMs: st.mtimeMs,
		size: st.size,
		count: startsArr.length,
		starts: Float64Array.from(startsArr),
		lengths: Uint32Array.from(lengthsArr),
	};
	touchLru(jsonlIndexCache, absPath, index, JSONL_LRU_MAX);
	return index;
}

/** O(1) 读取单条 JSONL 原始文本（1-based 行号） */
function readJsonlRawLineFromFd(fd: number, index: JsonlLineIndex, line1Based: number): string {
	const idx = line1Based - 1;
	if (idx < 0 || idx >= index.count) {
		throw new Error(`行号超出范围：${line1Based}（共 ${index.count} 条）`);
	}
	const start = index.starts[idx]!;
	const len = index.lengths[idx]!;
	const buf = Buffer.allocUnsafe(len);
	let readTotal = 0;
	while (readTotal < len) {
		const n = readSync(fd, buf, readTotal, len - readTotal, start + readTotal);
		if (n <= 0) break;
		readTotal += n;
	}
	const raw = buf.subarray(0, readTotal).toString("utf8");
	return idx === 0 ? stripUtf8Bom(raw) : raw;
}

function parseJsonlLineSafe(raw: string): { ok: true; value: unknown } | { ok: false; error: string; preview: string } {
	try {
		return { ok: true, value: JSON.parse(raw) };
	} catch (err) {
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err),
			preview: raw.slice(0, 240),
		};
	}
}

/** 加载并缓存单文档 JSON */
function loadJsonDoc(absPath: string): { data: unknown; size: number } {
	const st = statSync(absPath);
	if (st.size > MAX_MONOLITH_JSON_BYTES) {
		throw new Error(
			`单文档 JSON 体积过大（${(st.size / (1024 * 1024)).toFixed(1)} MB，上限 ${Math.round(MAX_MONOLITH_JSON_BYTES / (1024 * 1024))} MB），建议使用 JSONL 按行存储`,
		);
	}
	const cached = jsonDocCache.get(absPath);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
		touchLru(jsonDocCache, absPath, cached, JSON_DOC_LRU_MAX);
		return { data: cached.data, size: st.size };
	}
	const raw = stripUtf8Bom(readFileSync(absPath, "utf8"));
	const data = JSON.parse(raw);
	let totalBytes = st.size;
	for (const e of jsonDocCache.values()) totalBytes += e.size;
	while (totalBytes > JSON_DOC_CACHE_TOTAL_BYTES && jsonDocCache.size > 0) {
		const oldest = jsonDocCache.keys().next().value;
		if (oldest === undefined) break;
		const oldEntry = jsonDocCache.get(oldest);
		jsonDocCache.delete(oldest);
		if (oldEntry) totalBytes -= oldEntry.size;
	}
	touchLru(jsonDocCache, absPath, { absPath, mtimeMs: st.mtimeMs, size: st.size, data }, JSON_DOC_LRU_MAX);
	return { data, size: st.size };
}

/** 自动识别文件是 JSON 还是 JSONL */
function detectJsonFileFormat(absPath: string): JsonFileFormat {
	if (!existsSync(absPath)) throw new Error(`文件不存在：${absPath}`);
	const st = statSync(absPath);
	if (!st.isFile()) throw new Error(`目标不是普通文件：${absPath}`);
	const ext = extname(absPath).toLowerCase();
	if (ext === ".jsonl" || ext === ".ndjson") return "jsonl";

	// 先尝试作为单文档 JSON；若超限或失败且前两行是独立合法 JSON，自动识别为 JSONL
	if (st.size <= MAX_MONOLITH_JSON_BYTES) {
		try {
			loadJsonDoc(absPath);
			return "json";
		} catch (jsonErr) {
			const idx = getJsonlIndex(absPath);
			if (idx.count >= 2) {
				const fd = openSync(absPath, "r");
				try {
					const r1 = parseJsonlLineSafe(readJsonlRawLineFromFd(fd, idx, 1));
					const r2 = parseJsonlLineSafe(readJsonlRawLineFromFd(fd, idx, 2));
					if (r1.ok && r2.ok) return "jsonl";
				} finally {
					closeSync(fd);
				}
			}
			throw new Error(`JSON 语法解析失败：${jsonErr instanceof Error ? jsonErr.message : String(jsonErr)}`);
		}
	}
	// 超大文件按 JSONL 探针检查首行
	const idx = getJsonlIndex(absPath);
	if (idx.count >= 1) {
		const fd = openSync(absPath, "r");
		try {
			const r1 = parseJsonlLineSafe(readJsonlRawLineFromFd(fd, idx, 1));
			if (r1.ok) return "jsonl";
		} finally {
			closeSync(fd);
		}
	}
	throw new Error(`单文档 JSON 体积超过上限（${(st.size / (1024 * 1024)).toFixed(1)} MB）且非合法 JSONL`);
}

// ---------------- 路径解析与节点访问 ----------------

export type PathToken = string | number;

export function formatPathSegment(parent: string, key: PathToken): string {
	if (typeof key === "number") return `${parent}[${key}]`;
	if (IDENT_KEY_RE.test(key)) return parent ? `${parent}.${key}` : key;
	return `${parent}[${JSON.stringify(key)}]`;
}

export function parseNodePath(raw?: string): PathToken[] {
	const s = (raw ?? "").trim();
	if (!s || s === "$") return [];
	let i = 0;
	if (s[0] === "$") {
		i = 1;
		if (s[i] === ".") i += 1;
	}
	const tokens: PathToken[] = [];
	while (i < s.length) {
		const ch = s[i]!;
		if (ch === ".") {
			i += 1;
			continue;
		}
		if (ch === "[") {
			i += 1;
			while (i < s.length && s[i] === " ") i += 1;
			if (i >= s.length) throw new Error(`路径括号未闭合：${raw}`);
			const q = s[i]!;
			if (q === '"' || q === "'") {
				i += 1;
				let key = "";
				while (i < s.length && s[i] !== q) {
					if (s[i] === "\\" && i + 1 < s.length) {
						const nxt = s[i + 1]!;
						key += nxt === "n" ? "\n" : nxt === "t" ? "\t" : nxt === "r" ? "\r" : nxt;
						i += 2;
					} else {
						key += s[i]!;
						i += 1;
					}
				}
				if (s[i] !== q) throw new Error(`路径引号未闭合：${raw}`);
				i += 1;
				while (i < s.length && s[i] === " ") i += 1;
				if (s[i] !== "]") throw new Error(`路径缺少右括号 ]：${raw}`);
				i += 1;
				tokens.push(key);
			} else {
				const end = s.indexOf("]", i);
				if (end < 0) throw new Error(`路径缺少右括号 ]：${raw}`);
				const inner = s.slice(i, end).trim();
				if (/^-?\d+$/.test(inner)) {
					tokens.push(Number.parseInt(inner, 10));
				} else if (inner) {
					tokens.push(inner);
				} else {
					throw new Error(`路径下标为空：${raw}`);
				}
				i = end + 1;
			}
		} else {
			let start = i;
			while (i < s.length && s[i] !== "." && s[i] !== "[") i += 1;
			const seg = s.slice(start, i).trim();
			if (seg) tokens.push(seg);
		}
	}
	return tokens;
}

function resolveNodeTokens(root: unknown, tokens: PathToken[]): { found: boolean; value: unknown } {
	let cur: unknown = root;
	for (const tok of tokens) {
		if (cur === null || cur === undefined) return { found: false, value: undefined };
		if (Array.isArray(cur)) {
			if (typeof tok === "number") {
				const idx = tok < 0 ? cur.length + tok : tok;
				if (idx < 0 || idx >= cur.length) return { found: false, value: undefined };
				cur = cur[idx];
			} else if (/^\d+$/.test(tok)) {
				const idx = Number.parseInt(tok, 10);
				if (idx < 0 || idx >= cur.length) return { found: false, value: undefined };
				cur = cur[idx];
			} else {
				return { found: false, value: undefined };
			}
		} else if (isPlainObject(cur)) {
			const k = String(tok);
			if (!(k in cur)) return { found: false, value: undefined };
			cur = cur[k];
		} else {
			return { found: false, value: undefined };
		}
	}
	return { found: true, value: cur };
}

// ---------------- 摘要与截断辅助 ----------------

function summarizeValuePreview(v: unknown, maxChars = 160): {
	type: JsonValueType;
	length?: number;
	chars?: number;
	value?: string | number | boolean | null;
	preview: string;
	isMultiline?: boolean;
	truncated?: boolean;
} {
	const type = jsonTypeOf(v);
	if (type === "null") return { type, value: null, preview: "null" };
	if (type === "boolean" || type === "number") {
		return { type, value: v as number | boolean, preview: String(v) };
	}
	if (type === "string") {
		const s = v as string;
		const isMultiline = s.includes("\n");
		const truncated = s.length > maxChars;
		const preview = truncated ? `${s.slice(0, maxChars)}…` : s;
		return {
			type,
			chars: s.length,
			...(truncated ? {} : { value: s }),
			preview,
			...(isMultiline ? { isMultiline: true } : {}),
			...(truncated ? { truncated: true } : {}),
		};
	}
	if (type === "array") {
		const arr = v as unknown[];
		return { type, length: arr.length, preview: `Array(${arr.length})` };
	}
	const keys = Object.keys(v as Record<string, unknown>);
	const head = keys.slice(0, 4).join(", ");
	const more = keys.length > 4 ? ", …" : "";
	return {
		type,
		length: keys.length,
		preview: keys.length ? `{ ${head}${more} } (${keys.length})` : "{}",
	};
}

function computeFieldStats(samples: unknown[]): JsonFieldStat[] {
	const map = new Map<
		string,
		{
			types: Set<JsonValueType>;
			presenceCount: number;
			totalChars: number;
			maxChars: number;
			isMultiline: boolean;
			isComplex: boolean;
		}
	>();
	let objSamples = 0;
	for (const s of samples) {
		if (!isPlainObject(s)) continue;
		objSamples += 1;
		for (const [k, v] of Object.entries(s)) {
			let st = map.get(k);
			if (!st) {
				st = {
					types: new Set(),
					presenceCount: 0,
					totalChars: 0,
					maxChars: 0,
					isMultiline: false,
					isComplex: false,
				};
				map.set(k, st);
			}
			const t = jsonTypeOf(v);
			st.types.add(t);
			st.presenceCount += 1;
			if (t === "string") {
				const str = v as string;
				st.totalChars += str.length;
				if (str.length > st.maxChars) st.maxChars = str.length;
				if (str.includes("\n")) st.isMultiline = true;
			} else if (t === "array" || t === "object") {
				st.isComplex = true;
				const approx = JSON.stringify(v).length;
				st.totalChars += approx;
				if (approx > st.maxChars) st.maxChars = approx;
			} else {
				const len = String(v).length;
				st.totalChars += len;
				if (len > st.maxChars) st.maxChars = len;
			}
		}
	}
	if (objSamples === 0) return [];
	const out: JsonFieldStat[] = [];
	for (const [name, st] of map.entries()) {
		out.push({
			name,
			types: [...st.types],
			presenceCount: st.presenceCount,
			sampleCount: objSamples,
			avgChars: Math.round(st.totalChars / Math.max(1, st.presenceCount)),
			maxChars: st.maxChars,
			isMultiline: st.isMultiline,
			isComplex: st.isComplex,
		});
	}
	// 通用排序：非复杂标量/文本优先，其次按出现频次降序，再按名称稳定排序
	out.sort((a, b) => {
		if (a.isComplex !== b.isComplex) return a.isComplex ? 1 : -1;
		if (b.presenceCount !== a.presenceCount) return b.presenceCount - a.presenceCount;
		return a.name.localeCompare(b.name);
	});
	return out;
}

function projectRecord(
	rawVal: unknown,
	opts: { fields?: string[]; maxValueChars: number; collapseComplex: boolean },
): {
	value: unknown;
	truncatedFields: Record<string, number>;
	collapsedFields: Record<string, string>;
} {
	const truncatedFields: Record<string, number> = {};
	const collapsedFields: Record<string, string> = {};

	const trimValue = (v: unknown, relPath: string, depth: number): unknown => {
		const t = jsonTypeOf(v);
		if (t === "string") {
			const s = v as string;
			if (s.length > opts.maxValueChars) {
				truncatedFields[relPath || "$"] = s.length;
				return `${s.slice(0, opts.maxValueChars)}…`;
			}
			return s;
		}
		if (t === "array") {
			const arr = v as unknown[];
			if (opts.collapseComplex || depth >= 2) {
				const desc = `Array(${arr.length})`;
				collapsedFields[relPath || "$"] = desc;
				return `[${desc}]`;
			}
			const maxArr = 20;
			const sliced = arr.slice(0, maxArr).map((item, idx) => trimValue(item, `${relPath}[${idx}]`, depth + 1));
			if (arr.length > maxArr) {
				collapsedFields[relPath || "$"] = `Array(${arr.length}, showing first ${maxArr})`;
			}
			return sliced;
		}
		if (t === "object") {
			const obj = v as Record<string, unknown>;
			const keys = Object.keys(obj);
			if (opts.collapseComplex && depth >= 1) {
				const desc = `Object(${keys.length} keys)`;
				collapsedFields[relPath || "$"] = desc;
				return `{${desc}}`;
			}
			if (depth >= 3) {
				const desc = `Object(${keys.length} keys)`;
				collapsedFields[relPath || "$"] = desc;
				return `{${desc}}`;
			}
			const next: Record<string, unknown> = {};
			for (const k of keys) {
				next[k] = trimValue(obj[k], formatPathSegment(relPath, k), depth + 1);
			}
			return next;
		}
		return v;
	};

	if (opts.fields && opts.fields.length > 0 && isPlainObject(rawVal)) {
		const out: Record<string, unknown> = {};
		for (const f of opts.fields) {
			const fieldKey = f.trim();
			if (!fieldKey) continue;
			if (fieldKey in rawVal) {
				out[fieldKey] = trimValue(rawVal[fieldKey], fieldKey, 1);
			} else {
				try {
					const tokens = parseNodePath(fieldKey);
					const res = resolveNodeTokens(rawVal, tokens);
					if (res.found) {
						out[fieldKey] = trimValue(res.value, fieldKey, 1);
					}
				} catch {
					/* 忽略非法投影路径 */
				}
			}
		}
		return { value: out, truncatedFields, collapsedFields };
	}

	if (isPlainObject(rawVal)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(rawVal)) {
			const t = jsonTypeOf(v);
			if (opts.collapseComplex && (t === "array" || t === "object")) {
				const desc = t === "array" ? `Array(${(v as unknown[]).length})` : `Object(${Object.keys(v as object).length} keys)`;
				collapsedFields[k] = desc;
				out[k] = t === "array" ? `[${desc}]` : `{${desc}}`;
			} else {
				out[k] = trimValue(v, k, 1);
			}
		}
		return { value: out, truncatedFields, collapsedFields };
	}

	return { value: trimValue(rawVal, "", 0), truncatedFields, collapsedFields };
}

function extractShortMeta(obj: unknown, excludeField?: string): Record<string, string | number | boolean> | undefined {
	if (!isPlainObject(obj)) return undefined;
	const meta: Record<string, string | number | boolean> = {};
	let count = 0;
	for (const [k, v] of Object.entries(obj)) {
		if (k === excludeField) continue;
		const t = jsonTypeOf(v);
		if (t === "boolean" || t === "number") {
			meta[k] = v as number | boolean;
			count += 1;
		} else if (t === "string") {
			const s = (v as string).trim();
			if (s && s.length <= 48 && !s.includes("\n")) {
				meta[k] = s;
				count += 1;
			}
		}
		if (count >= 3) break;
	}
	return count > 0 ? meta : undefined;
}

function sampleIndices(total: number, head = 20, tail = 10): number[] {
	const out: number[] = [];
	const headEnd = Math.min(head, total);
	for (let i = 0; i < headEnd; i++) out.push(i);
	const tailStart = Math.max(headEnd, total - tail);
	for (let i = tailStart; i < total; i++) out.push(i);
	return out;
}

function scoreCollection(count: number, fieldStats: JsonFieldStat[]): number {
	const avgRecordChars = fieldStats
		.filter((f) => !f.isComplex)
		.reduce((sum, f) => sum + Math.min(f.avgChars, 1500), 0);
	const hasProse = fieldStats.some((f) => f.isMultiline || f.maxChars >= 80);
	return Math.round(count * Math.max(12, avgRecordChars) * (hasProse ? 2 : 1));
}

function tryDetectCollectionNode(node: unknown, curPath: string): JsonDetectedCollection | null {
	if (Array.isArray(node)) {
		if (node.length < 2) return null;
		const idxs = sampleIndices(node.length);
		const samples = idxs.map((i) => node[i]);
		const objCount = samples.filter(isPlainObject).length;
		if (objCount / samples.length < 0.7) return null;
		const fieldStats = computeFieldStats(samples);
		if (fieldStats.length === 0) return null;
		return {
			path: curPath,
			kind: "array",
			count: node.length,
			score: scoreCollection(node.length, fieldStats),
			fieldStats,
			sampleCount: samples.length,
		};
	}

	if (isPlainObject(node)) {
		const keys = Object.keys(node);
		if (keys.length < 2) return null;
		const idxs = sampleIndices(keys.length);
		const samples = idxs.map((i) => node[keys[i]!]);
		const objCount = samples.filter(isPlainObject).length;
		if (objCount / samples.length < 0.7) return null;
		const fieldStats = computeFieldStats(samples);
		if (fieldStats.length === 0) return null;
		// 严格要求同构：共享字段至少在 2 条记录中共同出现，防止把 { meta: { a: 1 }, config: { b: 2 } } 这类异构子对象误判为集合
		const sharedFields = fieldStats.filter((f) => f.presenceCount >= 2 && f.presenceCount / objCount >= 0.5);
		const isHomogeneous =
			(keys.length >= 3 && sharedFields.length >= 1) || (keys.length === 2 && sharedFields.length >= 2);
		if (!isHomogeneous) return null;
		return {
			path: curPath,
			kind: "object-map",
			count: keys.length,
			score: scoreCollection(keys.length, fieldStats),
			fieldStats,
			sampleCount: samples.length,
		};
	}

	return null;
}

/** 纯结构自动探测 JSON 内全部同构记录集合（数组或键值字典，最多向下探测 3 层，零业务字段特判） */
export function detectJsonCollections(root: unknown): JsonDetectedCollection[] {
	const found: JsonDetectedCollection[] = [];
	const walk = (node: unknown, curPath: string, depth: number) => {
		const detected = tryDetectCollectionNode(node, curPath);
		if (detected) {
			found.push(detected);
			return;
		}
		if (depth >= 3) return;
		if (isPlainObject(node)) {
			const keys = Object.keys(node).slice(0, 60);
			for (const k of keys) {
				const v = node[k];
				if (v && typeof v === "object") {
					walk(v, formatPathSegment(curPath, k), depth + 1);
				}
			}
		}
	};
	walk(root, "", 0);
	found.sort((a, b) => b.score - a.score || b.count - a.count);
	return found.slice(0, 8);
}

function decideDefaultJsonView(root: unknown, collections: JsonDetectedCollection[]): "collection" | "document" {
	if (collections.length === 0) return "document";
	const primary = collections[0]!;
	if (primary.path === "") return "collection";
	const colPaths = new Set(collections.map((c) => c.path));
	let externalProseFields = 0;
	let externalProseChars = 0;

	const scanExternal = (node: unknown, curPath: string, depth: number) => {
		if (!isPlainObject(node) || depth > 2) return;
		for (const k of Object.keys(node).slice(0, 60)) {
			const childPath = formatPathSegment(curPath, k);
			if (colPaths.has(childPath)) continue;
			const v = node[k];
			if (typeof v === "string") {
				if (v.length >= 120 || (v.includes("\n") && v.length >= 50)) {
					externalProseFields += 1;
					externalProseChars += v.length;
				}
			} else if (isPlainObject(v) && depth < 2) {
				scanExternal(v, childPath, depth + 1);
			}
		}
	};
	scanExternal(root, "", 0);
	const isDeepCollection = primary.path.includes(".") || primary.path.includes("[");
	if (isDeepCollection && (externalProseFields >= 2 || externalProseChars >= 300)) {
		return "document";
	}
	if (externalProseFields >= 2 && externalProseChars >= 800 && primary.count < 10) {
		return "document";
	}
	return "collection";
}

function isShortScalarTagArray(v: unknown): v is Array<string | number | boolean> {
	if (!Array.isArray(v) || v.length === 0 || v.length > 40) return false;
	for (const item of v) {
		const tp = typeof item;
		if (tp === "string") {
			if (item.length > 64 || item.includes("\n")) return false;
		} else if (tp !== "number" && tp !== "boolean") {
			return false;
		}
	}
	return true;
}

/** 通用文档概览：将非集合属性与一级分组平铺为可读字段清单（长文保留自然段并支持按需展开） */
export function overviewJsonFile(absPath: string, opts: { maxValueChars?: number } = {}): JsonOverviewResult {
	const format = detectJsonFileFormat(absPath);
	if (format !== "json") {
		throw new Error("overview 仅支持单文档 JSON 文件");
	}
	const { data } = loadJsonDoc(absPath);
	const rootType = jsonTypeOf(data);
	const collections = detectJsonCollections(data);
	const colPathSet = new Set(collections.map((c) => c.path));
	const maxValueChars = Math.max(200, Math.min(32_000, Math.floor(opts.maxValueChars ?? 4000)));
	const fields: JsonOverviewField[] = [];

	const pushEntry = (key: string, path: string, v: unknown, group?: string) => {
		if (colPathSet.has(path)) {
			const s = summarizeValuePreview(v, 140);
			fields.push({
				path,
				key,
				...(group ? { group } : {}),
				type: s.type,
				length: s.length,
				preview: s.preview,
				collectionPath: path,
			});
			return;
		}
		const tp = jsonTypeOf(v);
		if (tp === "null" || tp === "boolean" || tp === "number") {
			fields.push({ path, key, ...(group ? { group } : {}), type: tp, value: v as number | boolean | null });
			return;
		}
		if (tp === "string") {
			const str = v as string;
			const truncated = str.length > maxValueChars;
			fields.push({
				path,
				key,
				...(group ? { group } : {}),
				type: "string",
				value: truncated ? `${str.slice(0, maxValueChars)}…` : str,
				totalChars: str.length,
				...(truncated ? { truncated: true } : {}),
				...(str.includes("\n") ? { isMultiline: true } : {}),
			});
			return;
		}
		if (tp === "array") {
			if (isShortScalarTagArray(v)) {
				fields.push({
					path,
					key,
					...(group ? { group } : {}),
					type: "array",
					length: v.length,
					tags: v.map((x) => String(x)),
				});
				return;
			}
			const s = summarizeValuePreview(v, 140);
			fields.push({
				path,
				key,
				...(group ? { group } : {}),
				type: "array",
				length: s.length,
				preview: s.preview,
			});
			return;
		}
		const s = summarizeValuePreview(v, 140);
		fields.push({
			path,
			key,
			...(group ? { group } : {}),
			type: "object",
			length: s.length,
			preview: s.preview,
		});
	};

	if (isPlainObject(data)) {
		const rootKeys = Object.keys(data).slice(0, 100);
		for (const k of rootKeys) {
			const v = data[k];
			const p = formatPathSegment("", k);
			if (colPathSet.has(p)) {
				pushEntry(k, p, v);
				continue;
			}
			// 根下非集合一级对象（1..60 键）自动展开为具名分组，便于直读如 data.description / meta.version
			if (isPlainObject(v)) {
				const subKeys = Object.keys(v);
				if (subKeys.length > 0 && subKeys.length <= 60) {
					for (const sk of subKeys) {
						pushEntry(sk, formatPathSegment(p, sk), v[sk], k);
					}
					continue;
				}
			}
			pushEntry(k, p, v);
		}
	}

	return {
		format: "json",
		rootType,
		fields,
		collections,
	};
}

// ---------------- 四大对外核心原语 ----------------

/** 1. 骨架窥探：极紧凑返回文件格式、体积、行数/顶层结构与抽样字段统计 */
export function inspectJsonFile(absPath: string): JsonInspectResult {
	const format = detectJsonFileFormat(absPath);
	const st = statSync(absPath);

	if (format === "jsonl") {
		const index = getJsonlIndex(absPath);
		const sampleLineNums: number[] = [];
		const headEnd = Math.min(20, index.count);
		for (let i = 1; i <= headEnd; i++) sampleLineNums.push(i);
		const tailStart = Math.max(headEnd + 1, index.count - 9);
		for (let i = tailStart; i <= index.count; i++) sampleLineNums.push(i);

		const samples: unknown[] = [];
		const fd = openSync(absPath, "r");
		try {
			for (const ln of sampleLineNums) {
				const parsed = parseJsonlLineSafe(readJsonlRawLineFromFd(fd, index, ln));
				if (parsed.ok) samples.push(parsed.value);
			}
		} finally {
			closeSync(fd);
		}
		const fieldStats = computeFieldStats(samples);
		return {
			format: "jsonl",
			sizeBytes: st.size,
			totalLines: index.count,
			rootType: "array",
			rootLength: index.count,
			fieldStats,
			sampleCount: samples.length,
		};
	}

	const { data } = loadJsonDoc(absPath);
	const rootType = jsonTypeOf(data);
	const collections = detectJsonCollections(data);
	const defaultView = decideDefaultJsonView(data, collections);
	if (rootType === "object") {
		const obj = data as Record<string, unknown>;
		const keys = Object.keys(obj);
		const limit = 100;
		const topKeys: JsonNodeChildSummary[] = keys.slice(0, limit).map((k) => {
			const s = summarizeValuePreview(obj[k], 160);
			return { key: k, path: formatPathSegment("", k), ...s };
		});
		return {
			format: "json",
			sizeBytes: st.size,
			rootType,
			rootLength: keys.length,
			topKeys,
			...(keys.length > limit ? { topKeysTruncated: true } : {}),
			...(collections.length > 0 ? { collections } : {}),
			defaultView,
			...(isStPresetRaw(obj) ? { isStPreset: true } : {}),
		};
	}
	if (rootType === "array") {
		const arr = data as unknown[];
		const samples = [...arr.slice(0, 20), ...arr.slice(Math.max(20, arr.length - 10))];
		const fieldStats = computeFieldStats(samples);
		return {
			format: "json",
			sizeBytes: st.size,
			rootType,
			rootLength: arr.length,
			...(fieldStats.length > 0 ? { fieldStats, sampleCount: samples.length } : {}),
			...(collections.length > 0 ? { collections } : {}),
			defaultView,
		};
	}
	return {
		format: "json",
		sizeBytes: st.size,
		rootType,
		defaultView: "document",
	};
}

/** 2. 分页切片与字段投影：JSONL 按 1-based 行号，JSON 数组/对象按 0-based 索引，支持倒序与总字符硬预算 */
export function sliceJsonFile(absPath: string, opts: JsonSliceOptions = {}): JsonSliceResult {
	const format = detectJsonFileFormat(absPath);
	const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 20)));
	const reverse = opts.reverse === true;
	const maxValueChars = Math.max(100, Math.min(50_000, Math.floor(opts.maxValueChars ?? 1200)));
	const maxTotalChars = Math.max(2000, Math.min(500_000, Math.floor(opts.maxTotalChars ?? 24_000)));
	const fields = opts.fields?.map((f) => f.trim()).filter(Boolean);
	const collapseComplex = opts.collapseComplex === true;

	if (format === "jsonl") {
		const index = getJsonlIndex(absPath);
		const total = index.count;
		const offset = Math.max(1, Math.floor(opts.offset ?? 1));
		if (total === 0 || offset > total) {
			return {
				format: "jsonl",
				targetPath: "",
				total,
				offset,
				limit,
				reverse,
				returned: 0,
				hasMore: false,
				items: [],
			};
		}

		const items: JsonSliceItem[] = [];
		let usedChars = 0;
		let budgetStopped = false;
		const fd = openSync(absPath, "r");
		try {
			const maxCount = Math.min(limit, total - offset + 1);
			for (let step = 0; step < maxCount; step++) {
				const seqOffset = offset + step;
				const lineNum = reverse ? total - seqOffset + 1 : seqOffset;
				const raw = readJsonlRawLineFromFd(fd, index, lineNum);
				const parsed = parseJsonlLineSafe(raw);
				let item: JsonSliceItem;
				if (!parsed.ok) {
					item = {
						line: lineNum,
						path: `[${lineNum}]`,
						value: parsed.preview,
						parseError: parsed.error,
					};
				} else {
					let proj = projectRecord(parsed.value, { fields, maxValueChars, collapseComplex });
					let estLen = JSON.stringify(proj.value).length;
					// 若单条本身超预算且尚未收进任何记录，自动折叠复杂大字段兜底（防止单行 50KB+ 卡死）
					if (items.length === 0 && estLen > maxTotalChars && !collapseComplex) {
						proj = projectRecord(parsed.value, {
							fields,
							maxValueChars: Math.min(maxValueChars, 800),
							collapseComplex: true,
						});
						estLen = JSON.stringify(proj.value).length;
					}
					if (items.length > 0 && usedChars + estLen > maxTotalChars) {
						budgetStopped = true;
						break;
					}
					usedChars += estLen;
					item = {
						line: lineNum,
						path: `[${lineNum}]`,
						value: proj.value,
						...(Object.keys(proj.truncatedFields).length > 0 ? { truncatedFields: proj.truncatedFields } : {}),
						...(Object.keys(proj.collapsedFields).length > 0 ? { collapsedFields: proj.collapsedFields } : {}),
					};
				}
				items.push(item);
			}
		} finally {
			closeSync(fd);
		}
		const nextOffset = offset + items.length;
		const hasMore = nextOffset <= total;
		return {
			format: "jsonl",
			targetPath: "",
			total,
			offset,
			limit,
			reverse,
			returned: items.length,
			hasMore,
			...(hasMore ? { nextOffset } : {}),
			...(budgetStopped ? { budgetStopped: true } : {}),
			items,
		};
	}

	// JSON 单文档切片
	const { data } = loadJsonDoc(absPath);
	const targetPath = (opts.path ?? "").trim();
	const tokens = parseNodePath(targetPath);
	const resolved = resolveNodeTokens(data, tokens);
	if (!resolved.found) throw new Error(`找不到节点路径：${targetPath}`);
	const target = resolved.value;
	const offset = Math.max(0, Math.floor(opts.offset ?? 0));

	if (Array.isArray(target)) {
		const total = target.length;
		const items: JsonSliceItem[] = [];
		let usedChars = 0;
		let budgetStopped = false;
		const maxCount = Math.min(limit, Math.max(0, total - offset));
		for (let step = 0; step < maxCount; step++) {
			const seq = offset + step;
			const realIdx = reverse ? total - 1 - seq : seq;
			let proj = projectRecord(target[realIdx], { fields, maxValueChars, collapseComplex });
			let estLen = JSON.stringify(proj.value).length;
			if (items.length === 0 && estLen > maxTotalChars && !collapseComplex) {
				proj = projectRecord(target[realIdx], {
					fields,
					maxValueChars: Math.min(maxValueChars, 800),
					collapseComplex: true,
				});
				estLen = JSON.stringify(proj.value).length;
			}
			if (items.length > 0 && usedChars + estLen > maxTotalChars) {
				budgetStopped = true;
				break;
			}
			usedChars += estLen;
			items.push({
				index: realIdx,
				path: formatPathSegment(targetPath, realIdx),
				value: proj.value,
				...(Object.keys(proj.truncatedFields).length > 0 ? { truncatedFields: proj.truncatedFields } : {}),
				...(Object.keys(proj.collapsedFields).length > 0 ? { collapsedFields: proj.collapsedFields } : {}),
			});
		}
		const nextOffset = offset + items.length;
		const hasMore = nextOffset < total;
		return {
			format: "json",
			targetPath,
			total,
			offset,
			limit,
			reverse,
			returned: items.length,
			hasMore,
			...(hasMore ? { nextOffset } : {}),
			...(budgetStopped ? { budgetStopped: true } : {}),
			items,
		};
	}

	if (isPlainObject(target)) {
		const keys = Object.keys(target);
		const total = keys.length;
		const items: JsonSliceItem[] = [];
		let usedChars = 0;
		let budgetStopped = false;
		const maxCount = Math.min(limit, Math.max(0, total - offset));
		for (let step = 0; step < maxCount; step++) {
			const seq = offset + step;
			const k = reverse ? keys[total - 1 - seq]! : keys[seq]!;
			let proj = projectRecord(target[k], { fields, maxValueChars, collapseComplex });
			let estLen = JSON.stringify(proj.value).length;
			if (items.length === 0 && estLen > maxTotalChars && !collapseComplex) {
				proj = projectRecord(target[k], {
					fields,
					maxValueChars: Math.min(maxValueChars, 800),
					collapseComplex: true,
				});
				estLen = JSON.stringify(proj.value).length;
			}
			if (items.length > 0 && usedChars + estLen > maxTotalChars) {
				budgetStopped = true;
				break;
			}
			usedChars += estLen;
			items.push({
				key: k,
				path: formatPathSegment(targetPath, k),
				value: proj.value,
				...(Object.keys(proj.truncatedFields).length > 0 ? { truncatedFields: proj.truncatedFields } : {}),
				...(Object.keys(proj.collapsedFields).length > 0 ? { collapsedFields: proj.collapsedFields } : {}),
			});
		}
		const nextOffset = offset + items.length;
		const hasMore = nextOffset < total;
		return {
			format: "json",
			targetPath,
			total,
			offset,
			limit,
			reverse,
			returned: items.length,
			hasMore,
			...(hasMore ? { nextOffset } : {}),
			...(budgetStopped ? { budgetStopped: true } : {}),
			items,
		};
	}

	throw new Error(`节点 ${targetPath || "$"} 不是数组或对象，请改用 action="get" 直接读取`);
}

function buildTextMatcher(query: string, regex: boolean, caseSensitive: boolean): (text: string) => { idx: number; len: number } | null {
	if (regex) {
		let re: RegExp;
		try {
			re = new RegExp(query, caseSensitive ? "" : "i");
		} catch (err) {
			throw new Error(`正则表达式无效：${err instanceof Error ? err.message : String(err)}`);
		}
		return (text: string) => {
			const m = re.exec(text);
			return m ? { idx: m.index, len: Math.max(1, m[0].length) } : null;
		};
	}
	const needle = caseSensitive ? query : query.toLowerCase();
	return (text: string) => {
		const hay = caseSensitive ? text : text.toLowerCase();
		const idx = hay.indexOf(needle);
		return idx >= 0 ? { idx, len: needle.length } : null;
	};
}

function makeSnippet(text: string, idx: number, len: number, contextChars: number): string {
	const half = Math.max(20, Math.floor(contextChars / 2));
	const start = Math.max(0, idx - half);
	const end = Math.min(text.length, idx + len + half);
	const body = text.slice(start, end).replace(/\r\n/g, "\n");
	return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

/** 3. 解析后结构化搜索：天然还原转义字符，支持限定字段与分页 */
export function searchJsonFile(absPath: string, opts: JsonSearchOptions): JsonSearchResult {
	const query = (opts.query ?? "").trim();
	if (!query) throw new Error("搜索关键词不能为空");
	const format = detectJsonFileFormat(absPath);
	const regex = opts.regex === true;
	const caseSensitive = opts.caseSensitive === true;
	const offset = Math.max(0, Math.floor(opts.offset ?? 0));
	const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 20)));
	const contextChars = Math.max(40, Math.min(600, Math.floor(opts.contextChars ?? 160)));
	const fieldFilter = opts.fields && opts.fields.length > 0 ? new Set(opts.fields.map((f) => f.trim()).filter(Boolean)) : null;
	const matcher = buildTextMatcher(query, regex, caseSensitive);

	const matches: JsonSearchMatch[] = [];
	let matchedSeen = 0;
	let hasMore = false;

	const collectInNode = (
		node: unknown,
		curPath: string,
		topField: string,
		lineNum: number | undefined,
		recordObj: unknown,
		recordPath?: string,
		inFilteredSubtree = false,
	): boolean => {
		if (typeof node === "string") {
			const hit = matcher(node);
			if (hit) {
				matchedSeen += 1;
				if (matchedSeen > offset) {
					if (matches.length < limit) {
						const meta = extractShortMeta(recordObj, topField);
						matches.push({
							...(lineNum !== undefined ? { line: lineNum } : {}),
							path: curPath || "$",
							...(recordPath ? { recordPath } : {}),
							field: topField || curPath || "$",
							snippet: makeSnippet(node, hit.idx, hit.len, contextChars),
							...(meta ? { meta } : {}),
						});
					} else {
						hasMore = true;
						return true; // 早停信号
					}
				}
			}
			return false;
		}
		if (typeof node === "number" || typeof node === "boolean") {
			const str = String(node);
			const hit = matcher(str);
			if (hit) {
				matchedSeen += 1;
				if (matchedSeen > offset) {
					if (matches.length < limit) {
						const meta = extractShortMeta(recordObj, topField);
						matches.push({
							...(lineNum !== undefined ? { line: lineNum } : {}),
							path: curPath || "$",
							...(recordPath ? { recordPath } : {}),
							field: topField || curPath || "$",
							snippet: str,
							...(meta ? { meta } : {}),
						});
					} else {
						hasMore = true;
						return true;
					}
				}
			}
			return false;
		}
		if (Array.isArray(node)) {
			for (let i = 0; i < node.length; i++) {
				const item = node[i];
				const itemPath = formatPathSegment(curPath, i);
				const nextRecord = isPlainObject(item) ? item : recordObj;
				const nextRecordPath = isPlainObject(item) ? itemPath : recordPath;
				if (collectInNode(item, itemPath, isPlainObject(item) ? "" : topField || `[${i}]`, lineNum, nextRecord, nextRecordPath, inFilteredSubtree)) {
					return true;
				}
			}
			return false;
		}
		if (isPlainObject(node)) {
			for (const [k, v] of Object.entries(node)) {
				const isContainer = Array.isArray(v) || isPlainObject(v);
				const matchedKey = fieldFilter ? fieldFilter.has(k) : false;
				// 指定 fields 时：只过滤未命中的叶字段，始终允许穿透容器（对象/数组）去搜嵌套记录里的同名字段
				if (fieldFilter && !inFilteredSubtree && !matchedKey && !isContainer) continue;
				const nextPath = formatPathSegment(curPath, k);
				if (
					collectInNode(
						v,
						nextPath,
						topField || k,
						lineNum,
						recordObj,
						recordPath,
						inFilteredSubtree || matchedKey,
					)
				) {
					return true;
				}
			}
		}
		return false;
	};

	if (format === "jsonl") {
		const index = getJsonlIndex(absPath);
		let scanned = 0;
		const fd = openSync(absPath, "r");
		try {
			for (let ln = 1; ln <= index.count; ln++) {
				scanned = ln;
				const parsed = parseJsonlLineSafe(readJsonlRawLineFromFd(fd, index, ln));
				if (!parsed.ok) continue;
				const stopped = collectInNode(parsed.value, "", "", ln, parsed.value);
				if (stopped) break;
			}
		} finally {
			closeSync(fd);
		}
		return {
			format: "jsonl",
			query,
			regex,
			caseSensitive,
			scanned,
			total: index.count,
			offset,
			limit,
			returned: matches.length,
			hasMore,
			...(hasMore ? { nextOffset: offset + matches.length } : {}),
			matches,
		};
	}

	const { data } = loadJsonDoc(absPath);
	const basePath = (opts.path ?? "").trim();
	const targetRes = resolveNodeTokens(data, parseNodePath(basePath));
	if (!targetRes.found) throw new Error(`找不到节点路径：${basePath}`);
	const target = targetRes.value;
	const total = Array.isArray(target) ? target.length : isPlainObject(target) ? Object.keys(target).length : 1;

	if (Array.isArray(target)) {
		let scanned = 0;
		for (let i = 0; i < target.length; i++) {
			scanned = i + 1;
			const itemPath = formatPathSegment(basePath, i);
			if (collectInNode(target[i], itemPath, "", undefined, target[i], itemPath)) break;
		}
		return {
			format: "json",
			query,
			regex,
			caseSensitive,
			scanned,
			total,
			offset,
			limit,
			returned: matches.length,
			hasMore,
			...(hasMore ? { nextOffset: offset + matches.length } : {}),
			matches,
		};
	}

	// 若目标对象本身是同构记录字典（如 entries: { "0": {...}, "1": {...} }），按单条记录遍历以提供准确的 recordPath 与 meta
	if (isPlainObject(target) && tryDetectCollectionNode(target, basePath)?.kind === "object-map") {
		const keys = Object.keys(target);
		let scanned = 0;
		for (let i = 0; i < keys.length; i++) {
			scanned = i + 1;
			const k = keys[i]!;
			const itemPath = formatPathSegment(basePath, k);
			if (collectInNode(target[k], itemPath, "", undefined, target[k], itemPath)) break;
		}
		return {
			format: "json",
			query,
			regex,
			caseSensitive,
			scanned,
			total,
			offset,
			limit,
			returned: matches.length,
			hasMore,
			...(hasMore ? { nextOffset: offset + matches.length } : {}),
			matches,
		};
	}

	collectInNode(target, basePath, "", undefined, target);
	return {
		format: "json",
		query,
		regex,
		caseSensitive,
		scanned: total,
		total,
		offset,
		limit,
		returned: matches.length,
		hasMore,
		...(hasMore ? { nextOffset: offset + matches.length } : {}),
		matches,
	};
}

/** 4. 按路径直取单个节点：支持超长字符串字符级分页与大数组/对象 `[childOffset..]` 懒分块 */
export function getJsonNode(absPath: string, opts: JsonGetOptions = {}): JsonNodeResult {
	const format = detectJsonFileFormat(absPath);
	const charOffset = Math.max(0, Math.floor(opts.charOffset ?? 0));
	const charLimit = Math.max(1, Math.min(100_000, Math.floor(opts.charLimit ?? 12_000)));
	const childOffset = Math.max(0, Math.floor(opts.childOffset ?? 0));
	const childLimit = Math.max(1, Math.min(200, Math.floor(opts.childLimit ?? 50)));
	const previewChars = Math.max(40, Math.min(8000, Math.floor(opts.previewChars ?? 240)));

	let lineNum = opts.line !== undefined ? Math.floor(opts.line) : undefined;
	let nodePath = (opts.path ?? "").trim();

	// 兼容 JSONL 单串写法如 "[42].mes"
	if (format === "jsonl" && lineNum === undefined && nodePath) {
		const m = /^\[(\d+)\](?:\.(.*)|(\[.*))?$/.exec(nodePath);
		if (m) {
			lineNum = Number.parseInt(m[1]!, 10);
			nodePath = (m[2] ?? m[3] ?? "").trim();
		}
	}

	let rootVal: unknown;
	if (format === "jsonl") {
		if (lineNum === undefined) {
			throw new Error("读取 JSONL 节点请指定 line（1-based 行号），或在 path 中使用 [行号].字段");
		}
		const index = getJsonlIndex(absPath);
		const fd = openSync(absPath, "r");
		let raw: string;
		try {
			raw = readJsonlRawLineFromFd(fd, index, lineNum);
		} finally {
			closeSync(fd);
		}
		const parsed = parseJsonlLineSafe(raw);
		if (!parsed.ok) {
			return {
				format: "jsonl",
				line: lineNum,
				path: nodePath,
				type: "string",
				totalChars: raw.length,
				charOffset,
				text: raw.slice(charOffset, charOffset + charLimit),
				hasMore: charOffset + charLimit < raw.length,
				...(charOffset + charLimit < raw.length ? { nextCharOffset: charOffset + charLimit } : {}),
				parseError: parsed.error,
			};
		}
		rootVal = parsed.value;
	} else {
		rootVal = loadJsonDoc(absPath).data;
	}

	const tokens = parseNodePath(nodePath);
	const resolved = resolveNodeTokens(rootVal, tokens);
	if (!resolved.found) {
		throw new Error(
			lineNum !== undefined
				? `第 ${lineNum} 行中找不到路径：${nodePath || "$"}`
				: `找不到节点路径：${nodePath || "$"}`,
		);
	}

	let target = resolved.value;
	if (opts.fields && opts.fields.length > 0 && isPlainObject(target)) {
		const picked: Record<string, unknown> = {};
		for (const f of opts.fields) {
			const k = f.trim();
			if (k && k in target) picked[k] = target[k];
		}
		target = picked;
	}

	const type = jsonTypeOf(target);
	if (type === "string") {
		const s = target as string;
		const slice = s.slice(charOffset, charOffset + charLimit);
		const hasMore = charOffset + slice.length < s.length;
		return {
			format,
			...(lineNum !== undefined ? { line: lineNum } : {}),
			path: nodePath,
			type,
			totalChars: s.length,
			charOffset,
			text: slice,
			hasMore,
			...(hasMore ? { nextCharOffset: charOffset + slice.length } : {}),
		};
	}

	if (type === "array") {
		const arr = target as unknown[];
		const slice = arr.slice(childOffset, childOffset + childLimit);
		const children: JsonNodeChildSummary[] = slice.map((item, i) => {
			const idx = childOffset + i;
			return {
				key: idx,
				path: formatPathSegment(nodePath, idx),
				...summarizeValuePreview(item, previewChars),
			};
		});
		const hasMore = childOffset + children.length < arr.length;
		return {
			format,
			...(lineNum !== undefined ? { line: lineNum } : {}),
			path: nodePath,
			type,
			totalChildren: arr.length,
			childOffset,
			childLimit,
			children,
			hasMore,
			...(hasMore ? { nextChildOffset: childOffset + children.length } : {}),
		};
	}

	if (type === "object") {
		const obj = target as Record<string, unknown>;
		const keys = Object.keys(obj);
		const slice = keys.slice(childOffset, childOffset + childLimit);
		const children: JsonNodeChildSummary[] = slice.map((k) => ({
			key: k,
			path: formatPathSegment(nodePath, k),
			...summarizeValuePreview(obj[k], previewChars),
		}));
		const hasMore = childOffset + children.length < keys.length;
		return {
			format,
			...(lineNum !== undefined ? { line: lineNum } : {}),
			path: nodePath,
			type,
			totalChildren: keys.length,
			childOffset,
			childLimit,
			children,
			hasMore,
			...(hasMore ? { nextChildOffset: childOffset + children.length } : {}),
		};
	}

	return {
		format,
		...(lineNum !== undefined ? { line: lineNum } : {}),
		path: nodePath,
		type,
		value: target as number | boolean | null,
		hasMore: false,
	};
}

/** 统一解析 HTTP query 参数并执行 JSON/JSONL 查询（供全 5 种 FsScope 路由共用） */
export function executeJsonQueryParams(absPath: string, query: URLSearchParams): Record<string, unknown> {
	const action = (query.get("action") ?? "inspect").trim().toLowerCase();
	const parseIntOpt = (name: string): number | undefined => {
		const raw = query.get(name);
		if (raw === null || raw.trim() === "") return undefined;
		const n = Number.parseInt(raw, 10);
		return Number.isFinite(n) ? n : undefined;
	};
	const parseFieldsOpt = (): string[] | undefined => {
		const raw = (query.get("fields") ?? "").trim();
		if (!raw) return undefined;
		const arr = raw.split(",").map((s) => s.trim()).filter(Boolean);
		return arr.length > 0 ? arr : undefined;
	};

	switch (action) {
		case "inspect":
			return { ok: true, action, ...inspectJsonFile(absPath) };
		case "overview":
			return {
				ok: true,
				action,
				...overviewJsonFile(absPath, {
					maxValueChars: parseIntOpt("maxValueChars") ?? 4000,
				}),
			};
		case "slice":
			return {
				ok: true,
				action,
				...sliceJsonFile(absPath, {
					path: query.get("nodePath") ?? query.get("node") ?? undefined,
					offset: parseIntOpt("offset"),
					limit: parseIntOpt("limit"),
					reverse: query.get("reverse") === "1" || query.get("reverse") === "true",
					fields: parseFieldsOpt(),
					maxValueChars: parseIntOpt("maxValueChars") ?? 8000,
					maxTotalChars: parseIntOpt("maxTotalChars") ?? 160_000,
					collapseComplex: query.get("collapseComplex") === "1" || query.get("collapseComplex") === "true",
				}),
			};
		case "search":
			return {
				ok: true,
				action,
				...searchJsonFile(absPath, {
					query: query.get("q") ?? query.get("query") ?? "",
					regex: query.get("regex") === "1" || query.get("regex") === "true",
					caseSensitive: query.get("caseSensitive") === "1" || query.get("caseSensitive") === "true",
					fields: parseFieldsOpt(),
					path: query.get("nodePath") ?? query.get("node") ?? undefined,
					offset: parseIntOpt("offset"),
					limit: parseIntOpt("limit"),
					contextChars: parseIntOpt("contextChars") ?? 200,
				}),
			};
		case "get":
			return {
				ok: true,
				action,
				...getJsonNode(absPath, {
					line: parseIntOpt("line"),
					path: query.get("nodePath") ?? query.get("node") ?? undefined,
					fields: parseFieldsOpt(),
					charOffset: parseIntOpt("charOffset"),
					charLimit: parseIntOpt("charLimit") ?? 32_000,
					childOffset: parseIntOpt("childOffset"),
					childLimit: parseIntOpt("childLimit") ?? 50,
					previewChars: parseIntOpt("previewChars") ?? 240,
				}),
			};
		default:
			throw new Error(`不支持的 JSON 查询动作：${action}`);
	}
}
