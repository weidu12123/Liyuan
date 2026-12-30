/**
 * V3 世界书明文单条 .md 编解码与双形态（目录书 + 旧 ST JSON 书）统一读写（PLAN-CARD-WORKSPACE-V3 §2.3 & §3）。
 *
 * 约定：
 * - 每条世界书是一个独立 `.md` 文件：顶部 YAML Frontmatter 存元数据，正文即纯设定文本（原样保留，绝不重排 `[initvar]` / 宏 / EJS）。
 * - 完整覆盖 SillyTavern World Info 与 CharaCard V2/V3 全部 35+ 字段及条目级 `extensions`，确保打包回酒馆 100% 无损。
 * - 支持目录书（`<bookDir>/book.json` + `*.md`）与既有 ST `.json` 书透明互读，并支持按值复制到工作区或回存到共享库。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { readJsonFile } from "./jsonio.ts";
import { readDeclaration } from "./lorebook-declare.ts";
import { folderSafe, nameSafe } from "./paths.ts";
import type { LorebookEntry } from "./types.ts";
import { WS_LORE_DIR, type LoreBookMeta, type LoreEntryDoc } from "./workspace-types.ts";

export const LORE_BOOK_META_FILE = "book.json";

const POSITION_NAMES = [
	"before_char",
	"after_char",
	"an_top",
	"an_bottom",
	"at_depth",
	"em_top",
	"em_bottom",
	"outlet",
] as const;

const WIN_RESERVED = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/** 生成跨平台（含 Windows 保留字与路径长度限制）安全文件名主干 */
export function safeFileStem(raw: string, fallback = "item", maxLen = 56): string {
	let s = nameSafe(String(raw ?? ""))
		.replace(/[\x00-\x1f\r\n\t]+/g, " ")
		.replace(/\s+/g, " ")
		.replace(/[\s.]+$/g, "")
		.trim();
	if (!s) s = fallback;
	if (s.length > maxLen) {
		s = s.slice(0, maxLen).replace(/[\s.]+$/g, "").trim() || fallback;
	}
	if (WIN_RESERVED.test(s)) s = `_${s}`;
	return s;
}

/** 构造带稳定序号前缀且目录内不撞名的文件名（如 001-灵气境界.md） */
export function allocateIndexedFilename(
	index: number,
	title: string,
	ext: string,
	usedLower: Set<string>,
	fallback = "entry",
): string {
	const prefix = String(index).padStart(3, "0");
	const stem = safeFileStem(title, fallback, 50);
	let candidate = `${prefix}-${stem}${ext}`;
	let seq = 2;
	while (usedLower.has(candidate.toLowerCase())) {
		candidate = `${prefix}-${stem}-${seq}${ext}`;
		seq += 1;
	}
	usedLower.add(candidate.toLowerCase());
	return candidate;
}

function asStringArray(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
}

function normalizePositionValue(pos: unknown): string | number | undefined {
	if (typeof pos === "number" && Number.isFinite(pos)) {
		if (pos >= 0 && pos < POSITION_NAMES.length) return POSITION_NAMES[pos];
		return pos;
	}
	if (typeof pos === "string" && pos.trim()) {
		return pos.trim();
	}
	return undefined;
}

export function positionToNumber(pos: string | number | undefined): number | undefined {
	if (typeof pos === "number" && Number.isFinite(pos)) return pos;
	if (typeof pos !== "string") return undefined;
	const idx = (POSITION_NAMES as readonly string[]).indexOf(pos);
	return idx >= 0 ? idx : undefined;
}

function normalizeRoleValue(role: unknown): "system" | "user" | "assistant" | undefined {
	if (role === 0 || role === "system") return "system";
	if (role === 1 || role === "user") return "user";
	if (role === 2 || role === "assistant") return "assistant";
	return undefined;
}

function roleToNumber(role: "system" | "user" | "assistant" | undefined): number | undefined {
	if (role === "system") return 0;
	if (role === "user") return 1;
	if (role === "assistant") return 2;
	return undefined;
}

/** 已显式映射到 Frontmatter 顶层的条目键（其余键全部进入 raw_extra 保底无损） */
const MAPPED_ENTRY_KEYS = new Set([
	"uid",
	"id",
	"key",
	"keys",
	"keysecondary",
	"secondary_keys",
	"comment",
	"name",
	"content",
	"constant",
	"selective",
	"enabled",
	"disable",
	"order",
	"insertion_order",
	"position",
	"depth",
	"role",
	"outletName",
]);

/**
 * 将任意 ST World Info / CharaCard V2 / V3 原始条目对象无损转换为 LoreEntryDoc。
 * 保证 uid=0 合法、35+ 高级字段与条目级 extensions 全部收入 raw_extra。
 */
export function rawEntryToLoreDoc(
	raw: Record<string, unknown>,
	fallbackIndex: number,
	rawObjectKey?: string,
): LoreEntryDoc {
	const hasStKeys = Object.hasOwn(raw, "key") || Object.hasOwn(raw, "disable") || Object.hasOwn(raw, "order");
	const hasV2Keys = Object.hasOwn(raw, "keys") || Object.hasOwn(raw, "enabled") || Object.hasOwn(raw, "insertion_order");
	const dialect: "st" | "v2" = hasStKeys && !hasV2Keys ? "st" : "v2";

	const uid: number | string =
		typeof raw.uid === "number" || typeof raw.uid === "string"
			? raw.uid
			: typeof raw.id === "number" || typeof raw.id === "string"
				? raw.id
				: fallbackIndex;

	const keys = asStringArray(raw.keys).length ? asStringArray(raw.keys) : asStringArray(raw.key);
	const secondary_keys = asStringArray(raw.secondary_keys).length
		? asStringArray(raw.secondary_keys)
		: asStringArray(raw.keysecondary);
	const enabled = raw.enabled === false ? false : raw.disable === true ? false : true;
	const order =
		typeof raw.insertion_order === "number"
			? raw.insertion_order
			: typeof raw.order === "number"
				? raw.order
				: 100;
	const title =
		typeof raw.comment === "string" && raw.comment
			? raw.comment
			: typeof raw.name === "string" && raw.name
				? raw.name
				: "";
	const content = typeof raw.content === "string" ? raw.content.replace(/\r\n/g, "\n") : "";

	const ext =
		raw.extensions && typeof raw.extensions === "object" && !Array.isArray(raw.extensions)
			? (raw.extensions as Record<string, unknown>)
			: undefined;

	const rawPos = ext?.position !== undefined ? ext.position : raw.position;
	const position = normalizePositionValue(rawPos);
	const rawDepth = raw.depth !== undefined ? raw.depth : ext?.depth;
	const depth = typeof rawDepth === "number" && Number.isFinite(rawDepth) ? rawDepth : undefined;
	const rawRole = raw.role !== undefined ? raw.role : ext?.role;
	const role = normalizeRoleValue(rawRole);
	const outlet =
		typeof raw.outletName === "string" && raw.outletName
			? raw.outletName
			: typeof ext?.outlet_name === "string" && ext.outlet_name
				? ext.outlet_name
				: typeof ext?.outletName === "string" && ext.outletName
					? ext.outletName
					: undefined;

	// 收集所有未显式映射的键（包括 extensions、probability、sticky、cooldown、group*、selectiveLogic、case_sensitive 等）
	const rawExtra: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (MAPPED_ENTRY_KEYS.has(k)) continue;
		rawExtra[k] = structuredClone(v);
	}
	// 如果原始对象同时保留了 name 与 comment 且两者不同，或者 id 与 uid 差异，记录进 _origKeys 确保往返字节语义无损
	const origHints: Record<string, unknown> = {};
	if (typeof raw.name === "string" && typeof raw.comment === "string" && raw.name !== raw.comment) {
		origHints.name = raw.name;
	}
	if (Object.hasOwn(raw, "id") && !Object.hasOwn(raw, "uid")) origHints.idKey = "id";
	else if (Object.hasOwn(raw, "uid") && Object.hasOwn(raw, "id")) origHints.bothIdUid = true;
	if (typeof raw.position === "string" || typeof raw.position === "number") {
		origHints.topPosition = raw.position;
	}
	if (Object.keys(origHints).length > 0) {
		rawExtra.__orig = origHints;
	}

	return {
		uid,
		...(rawObjectKey !== undefined && rawObjectKey !== String(uid) ? { rawObjectKey } : {}),
		title,
		keys,
		secondary_keys,
		enabled,
		constant: raw.constant === true,
		selective: raw.selective === true,
		order,
		...(position !== undefined ? { position } : {}),
		...(depth !== undefined ? { depth } : {}),
		...(role !== undefined ? { role } : {}),
		...(outlet ? { outlet } : {}),
		...(Object.keys(rawExtra).length > 0 ? { raw_extra: rawExtra } : {}),
		dialect,
		content,
	};
}

/**
 * 将 LoreEntryDoc 无损还原回 ST World Info 或 CharaCard V2/V3 原始条目对象。
 */
export function loreDocToRawEntry(doc: LoreEntryDoc, targetFormat: "v2-card" | "st-worldinfo" = "v2-card"): Record<string, unknown> {
	const rawExtra = doc.raw_extra ? (structuredClone(doc.raw_extra) as Record<string, unknown>) : {};
	const origHints =
		rawExtra.__orig && typeof rawExtra.__orig === "object" && !Array.isArray(rawExtra.__orig)
			? (rawExtra.__orig as Record<string, unknown>)
			: undefined;
	delete rawExtra.__orig;

	const out: Record<string, unknown> = { ...rawExtra };
	const ext =
		out.extensions && typeof out.extensions === "object" && !Array.isArray(out.extensions)
			? { ...(out.extensions as Record<string, unknown>) }
			: {};

	const posNum = positionToNumber(doc.position);
	const roleNum = roleToNumber(doc.role);

	if (targetFormat === "st-worldinfo") {
		out.uid = doc.uid;
		out.key = [...doc.keys];
		out.keysecondary = [...doc.secondary_keys];
		out.comment = doc.title;
		out.content = doc.content;
		out.constant = doc.constant;
		out.selective = doc.selective;
		out.order = doc.order;
		out.disable = !doc.enabled;
		if (posNum !== undefined) out.position = posNum;
		else if (doc.position !== undefined) out.position = doc.position;
		if (doc.depth !== undefined) out.depth = doc.depth;
		if (roleNum !== undefined) out.role = roleNum;
		if (doc.outlet) out.outletName = doc.outlet;
		if (Object.keys(ext).length > 0) out.extensions = ext;
		return out;
	}

	// CharaCard V2/V3 character_book.entries 格式
	const useStDialect = doc.dialect === "st" && !origHints?.idKey;
	if (origHints?.bothIdUid) {
		out.id = doc.uid;
		out.uid = doc.uid;
	} else if (useStDialect) {
		out.uid = doc.uid;
	} else {
		out.id = doc.uid;
	}

	out.keys = [...doc.keys];
	out.secondary_keys = [...doc.secondary_keys];
	out.comment = doc.title;
	if (typeof origHints?.name === "string") out.name = origHints.name;
	else if (doc.title && !useStDialect) out.name = doc.title;
	out.content = doc.content;
	out.constant = doc.constant;
	out.selective = doc.selective;
	out.insertion_order = doc.order;
	out.enabled = doc.enabled;

	// V2 顶层 position 只能是 before_char / after_char；其余数字位置保存在 extensions.position（ST V3 规范）
	if (doc.position !== undefined) {
		if (doc.position === "before_char" || doc.position === "after_char") {
			out.position = doc.position;
		} else if (posNum !== undefined) {
			out.position = posNum === 1 ? "after_char" : "before_char";
			ext.position = posNum;
		} else {
			out.position = doc.position;
		}
	}
	if (doc.depth !== undefined) ext.depth = doc.depth;
	if (roleNum !== undefined) ext.role = roleNum;
	if (doc.outlet) ext.outlet_name = doc.outlet;
	out.extensions = ext;

	return out;
}

/** 序列化单条世界书为带 YAML Frontmatter 的可读 Markdown */
export function formatLoreMarkdown(doc: LoreEntryDoc): string {
	const fm: Record<string, unknown> = {
		uid: doc.uid,
		...(doc.rawObjectKey !== undefined && doc.rawObjectKey !== String(doc.uid)
			? { raw_object_key: doc.rawObjectKey }
			: {}),
		title: doc.title,
		keys: doc.keys,
		...(doc.secondary_keys.length > 0 ? { secondary_keys: doc.secondary_keys } : {}),
		enabled: doc.enabled,
		constant: doc.constant,
		...(doc.selective ? { selective: true } : {}),
		order: doc.order,
		...(doc.position !== undefined ? { position: doc.position } : {}),
		...(doc.depth !== undefined ? { depth: doc.depth } : {}),
		...(doc.role !== undefined ? { role: doc.role } : {}),
		...(doc.outlet ? { outlet: doc.outlet } : {}),
		...(doc.declare ? { declare: doc.declare } : {}),
		...(doc.dialect && doc.dialect !== "v2" ? { dialect: doc.dialect } : {}),
		...(doc.raw_extra && Object.keys(doc.raw_extra).length > 0 ? { raw_extra: doc.raw_extra } : {}),
	};
	const yamlText = stringifyYaml(fm, { lineWidth: 120 }).trimEnd();
	const body = doc.content.replace(/\r\n/g, "\n");
	return `---\n${yamlText}\n---\n\n${body}${body.endsWith("\n") || body === "" ? "" : "\n"}`;
}

/** 解析单条世界书 Markdown（无 Frontmatter 时以文件名作标题、默认启用） */
export function parseLoreMarkdown(text: string, fileName = "entry.md", fallbackUid = 0): LoreEntryDoc {
	const normalized = text.replace(/\r\n/g, "\n");
	const m = /^---\n([\s\S]*?)\n---(?:\n\n?|$)([\s\S]*)$/.exec(normalized);
	const defaultTitle = fileName.replace(/\.md$/i, "").replace(/^\d{1,4}[-_\s]+/, "") || fileName.replace(/\.md$/i, "");

	if (!m) {
		return {
			file: fileName,
			uid: fallbackUid,
			title: defaultTitle,
			keys: [],
			secondary_keys: [],
			enabled: true,
			constant: false,
			selective: false,
			order: 100,
			content: normalized.replace(/\n$/, ""),
		};
	}

	let fm: Record<string, unknown> = {};
	try {
		const parsed = parseYaml(m[1]);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			fm = parsed as Record<string, unknown>;
		}
	} catch {
		// Frontmatter 语法损坏时降级保留正文不崩溃
		return {
			file: fileName,
			uid: fallbackUid,
			title: defaultTitle,
			keys: [],
			secondary_keys: [],
			enabled: true,
			constant: false,
			selective: false,
			order: 100,
			content: normalized,
		};
	}

	const uid: number | string =
		typeof fm.uid === "number" || typeof fm.uid === "string" ? fm.uid : fallbackUid;
	const title = typeof fm.title === "string" ? fm.title : defaultTitle;
	const keys = asStringArray(fm.keys);
	const secondary_keys = asStringArray(fm.secondary_keys);
	const enabled = fm.enabled === false ? false : true;
	const constant = fm.constant === true;
	const selective = fm.selective === true;
	const order = typeof fm.order === "number" && Number.isFinite(fm.order) ? fm.order : 100;
	const position = normalizePositionValue(fm.position);
	const depth = typeof fm.depth === "number" && Number.isFinite(fm.depth) ? fm.depth : undefined;
	const role = normalizeRoleValue(fm.role);
	const outlet = typeof fm.outlet === "string" && fm.outlet ? fm.outlet : undefined;
	const rawObjectKey = typeof fm.raw_object_key === "string" ? fm.raw_object_key : undefined;
	const dialect = fm.dialect === "st" ? "st" : fm.dialect === "v2" ? "v2" : undefined;
	const declare =
		fm.declare && typeof fm.declare === "object" && !Array.isArray(fm.declare)
			? (fm.declare as LoreEntryDoc["declare"])
			: undefined;
	const raw_extra =
		fm.raw_extra && typeof fm.raw_extra === "object" && !Array.isArray(fm.raw_extra)
			? (fm.raw_extra as Record<string, unknown>)
			: undefined;

	// 去掉 formatLoreMarkdown 末尾额外补的单个尾换行（若正文原本以空行结尾则保留多余换行）
	let content = m[2];
	if (content.endsWith("\n") && !content.endsWith("\n\n")) {
		content = content.slice(0, -1);
	}

	return {
		file: fileName,
		uid,
		...(rawObjectKey !== undefined ? { rawObjectKey } : {}),
		title,
		keys,
		secondary_keys,
		enabled,
		constant,
		selective,
		order,
		...(position !== undefined ? { position } : {}),
		...(depth !== undefined ? { depth } : {}),
		...(role !== undefined ? { role } : {}),
		...(outlet ? { outlet } : {}),
		...(declare ? { declare } : {}),
		...(dialect ? { dialect } : {}),
		...(raw_extra ? { raw_extra } : {}),
		content,
	};
}

/** 将 LoreEntryDoc 投影为舞台引擎消费的 LorebookEntry */
export function loreDocToRuntimeEntry(doc: LoreEntryDoc, bookName?: string, bookFolder?: string): LorebookEntry {
	const posNum = positionToNumber(doc.position);
	const numericUid =
		typeof doc.uid === "number"
			? doc.uid
			: Number.isFinite(Number(doc.uid))
				? Number(doc.uid)
				: Number.parseInt(createHash("md5").update(String(doc.uid)).digest("hex").slice(0, 7), 16);
	const sourceFile =
		bookFolder && doc.file
			? bookFolder === "."
				? `${WS_LORE_DIR}/${doc.file}`
				: `${WS_LORE_DIR}/${bookFolder}/${doc.file}`
			: undefined;
	return {
		uid: numericUid,
		keys: [...doc.keys],
		secondaryKeys: [...doc.secondary_keys],
		comment: doc.title,
		content: doc.content,
		constant: doc.constant,
		enabled: doc.enabled,
		selective: doc.selective,
		order: doc.order,
		...(posNum !== undefined ? { position: posNum } : {}),
		...(doc.depth !== undefined ? { depth: doc.depth } : {}),
		...(doc.role !== undefined ? { role: doc.role } : {}),
		...(doc.outlet ? { outletName: doc.outlet } : {}),
		...(sourceFile ? { sourceFile } : {}),
		...(doc.declare ? { declare: doc.declare } : {}),
		...(bookName ? { sourceBook: bookName } : {}),
	} as LorebookEntry & { sourceBook?: string; declare?: LoreEntryDoc["declare"] };
}

/** 解析原始 character_book 或 ST 世界书 JSON 对象为 { meta, docs } */
export function parseRawLoreBook(
	rawBook: Record<string, unknown>,
	fallbackName: string,
	source?: LoreBookMeta["source"],
	sourceName?: string,
): { meta: LoreBookMeta; docs: LoreEntryDoc[] } {
	const rawEntries = rawBook.entries;
	const rawEntriesShape: "array" | "object" = Array.isArray(rawEntries) ? "array" : "object";

	const docs: LoreEntryDoc[] = [];
	if (Array.isArray(rawEntries)) {
		rawEntries.forEach((item, i) => {
			if (item && typeof item === "object" && !Array.isArray(item)) {
				docs.push(rawEntryToLoreDoc(item as Record<string, unknown>, i));
			}
		});
	} else if (rawEntries && typeof rawEntries === "object") {
		let idx = 0;
		for (const [k, item] of Object.entries(rawEntries as Record<string, unknown>)) {
			if (item && typeof item === "object" && !Array.isArray(item)) {
				docs.push(rawEntryToLoreDoc(item as Record<string, unknown>, idx, k));
				idx += 1;
			}
		}
	}

	const knownBookKeys = new Set([
		"name",
		"description",
		"scan_depth",
		"token_budget",
		"recursive_scanning",
		"extensions",
		"entries",
	]);
	const extra: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(rawBook)) {
		if (!knownBookKeys.has(k)) extra[k] = structuredClone(v);
	}

	const meta: LoreBookMeta = {
		version: 1,
		name: typeof rawBook.name === "string" && rawBook.name.trim() ? rawBook.name.trim() : fallbackName,
		...(typeof rawBook.description === "string" && rawBook.description ? { description: rawBook.description } : {}),
		...(typeof rawBook.scan_depth === "number" ? { scan_depth: rawBook.scan_depth } : {}),
		...(typeof rawBook.token_budget === "number" ? { token_budget: rawBook.token_budget } : {}),
		...(typeof rawBook.recursive_scanning === "boolean" ? { recursive_scanning: rawBook.recursive_scanning } : {}),
		...(source ? { source } : {}),
		...(sourceName ? { sourceName } : {}),
		rawEntriesShape,
		...(rawBook.extensions && typeof rawBook.extensions === "object" && !Array.isArray(rawBook.extensions)
			? { extensions: structuredClone(rawBook.extensions) as Record<string, unknown> }
			: {}),
		...(Object.keys(extra).length > 0 ? { extra } : {}),
	};
	return { meta, docs };
}

/** 将整本世界书写入标准目录（<bookDir>/book.json + 001-*.md） */
export function writeLoreBookDir(bookDir: string, meta: LoreBookMeta, docs: LoreEntryDoc[]): string[] {
	mkdirSync(bookDir, { recursive: true });
	writeFileSync(join(bookDir, LORE_BOOK_META_FILE), `${JSON.stringify(meta, null, "\t")}\n`, "utf8");
	const usedLower = new Set<string>();
	const writtenFiles: string[] = [];
	docs.forEach((doc, i) => {
		const fileName =
			doc.file && doc.file.toLowerCase().endsWith(".md") && !usedLower.has(doc.file.toLowerCase())
				? (usedLower.add(doc.file.toLowerCase()), doc.file)
				: allocateIndexedFilename(i + 1, doc.title || doc.keys[0] || `entry-${doc.uid}`, ".md", usedLower, "entry");
		writeFileSync(join(bookDir, fileName), formatLoreMarkdown({ ...doc, file: fileName }), "utf8");
		writtenFiles.push(fileName);
	});
	return writtenFiles;
}

/**
 * 判断工作区 `lore/<book>/<entry>.md` 是否处于停用状态：
 * - 所属世界书目录 `book.json` 显式 `enabled: false`；或
 * - 条目自身 frontmatter `enabled: false`。
 * 用于阻止已关闭的世界书条目经 `read` / 共享视角 / `include_files` 偷偷生效。
 */
export function isLoreFileDisabled(absPath: string, rawText?: string): boolean {
	try {
		const bookMetaPath = join(dirname(absPath), LORE_BOOK_META_FILE);
		if (existsSync(bookMetaPath)) {
			const meta = readJsonFile(bookMetaPath) as { enabled?: unknown } | null;
			if (meta && meta.enabled === false) return true;
		}
		const text = rawText !== undefined ? rawText : existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
		if (!text.trim()) return false;
		const parsed = parseLoreMarkdown(text, basename(absPath));
		return parsed.enabled === false;
	} catch {
		return false;
	}
}

/** 读取标准目录书（<bookDir>/book.json + *.md） */
export function readLoreBookDir(bookDir: string): { meta: LoreBookMeta; docs: LoreEntryDoc[] } {
	const fallbackName = basename(bookDir);
	let meta: LoreBookMeta = { version: 1, name: fallbackName };
	const metaPath = join(bookDir, LORE_BOOK_META_FILE);
	if (existsSync(metaPath)) {
		try {
			const parsed = readJsonFile(metaPath) as Partial<LoreBookMeta>;
			if (parsed && typeof parsed === "object") {
				meta = {
					version: 1,
					...parsed,
					name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : fallbackName,
				};
			}
		} catch {
			/* 使用默认元信息兜底 */
		}
	}

	const files = readdirSync(bookDir, { withFileTypes: true })
		.filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".md") && !d.name.startsWith("."))
		.map((d) => d.name)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

	const docs = files.map((file, idx) => parseLoreMarkdown(readFileSync(join(bookDir, file), "utf8"), file, idx));
	return { meta, docs };
}

/**
 * 透明读取任意形态的世界书（标准目录书 或 旧 ST .json 文件，自动合并旧 .判定.json 声明）。
 */
export function readAnyLoreBook(bookPathAbs: string): { meta: LoreBookMeta; docs: LoreEntryDoc[]; isDir: boolean } {
	const st = statSync(bookPathAbs);
	if (st.isDirectory()) {
		const r = readLoreBookDir(bookPathAbs);
		return { ...r, isDir: true };
	}
	const raw = readJsonFile(bookPathAbs) as Record<string, unknown>;
	const fallbackName = basename(bookPathAbs).replace(/\.json$/i, "");
	const { meta, docs } = parseRawLoreBook(raw, fallbackName);
	// 合并老版侧挂 .判定.json
	const declareData = readDeclaration(bookPathAbs);
	if (declareData?.entries?.length) {
		const byUid = new Map(declareData.entries.map((e) => [String(e.uid), e]));
		for (const d of docs) {
			const hit = byUid.get(String(d.uid));
			if (hit) {
				d.declare = {
					label: hit.label,
					family: hit.family,
					method: declareData.method,
					signals: hit.signals,
				};
			}
		}
	}
	return { meta, docs, isDir: false };
}

/** 将目录书重新打包为酒馆 character_book 或独立 ST 世界书 JSON 对象 */
export function packLoreBookToRaw(
	meta: LoreBookMeta,
	docs: LoreEntryDoc[],
	targetFormat: "v2-card" | "st-worldinfo" = "v2-card",
): Record<string, unknown> {
	const out: Record<string, unknown> = {
		...(meta.extra ? (structuredClone(meta.extra) as Record<string, unknown>) : {}),
		name: meta.name,
	};
	if (meta.description !== undefined) out.description = meta.description;
	if (meta.scan_depth !== undefined) out.scan_depth = meta.scan_depth;
	if (meta.token_budget !== undefined) out.token_budget = meta.token_budget;
	if (meta.recursive_scanning !== undefined) out.recursive_scanning = meta.recursive_scanning;
	if (meta.extensions) out.extensions = structuredClone(meta.extensions);

	const useObject = targetFormat === "st-worldinfo" || meta.rawEntriesShape === "object";
	if (useObject) {
		const entriesObj: Record<string, unknown> = {};
		docs.forEach((doc, i) => {
			const key = doc.rawObjectKey ?? String(doc.uid ?? i);
			entriesObj[key] = loreDocToRawEntry(doc, targetFormat);
		});
		out.entries = entriesObj;
	} else {
		out.entries = docs.map((doc) => loreDocToRawEntry(doc, targetFormat));
	}
	return out;
}

/** 读取工作区 lore/ 下的全部世界书（按子目录名排序，card 子目录优先） */
export function listWorkspaceLoreBooks(workspaceDir: string): Array<{
	folder: string;
	dir: string;
	meta: LoreBookMeta;
	docs: LoreEntryDoc[];
}> {
	const loreRoot = join(workspaceDir, WS_LORE_DIR);
	if (!existsSync(loreRoot)) return [];
	const subdirs = readdirSync(loreRoot, { withFileTypes: true })
		.filter((d) => d.isDirectory() && !d.name.startsWith("."))
		.map((d) => d.name)
		.sort((a, b) => {
			if (a === "card" && b !== "card") return -1;
			if (b === "card" && a !== "card") return 1;
			return a.localeCompare(b);
		});

	const books: Array<{ folder: string; dir: string; meta: LoreBookMeta; docs: LoreEntryDoc[] }> = [];
	for (const folder of subdirs) {
		const dirAbs = join(loreRoot, folder);
		const { meta, docs } = readLoreBookDir(dirAbs);
		books.push({ folder, dir: dirAbs, meta, docs });
	}
	// 兜底：若用户直接往 lore/ 根目录丢了散落 .md 文件，归为一个虚拟组 "root"
	const looseFiles = readdirSync(loreRoot, { withFileTypes: true })
		.filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".md") && !d.name.startsWith("."))
		.map((d) => d.name)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	if (looseFiles.length > 0) {
		books.push({
			folder: ".",
			dir: loreRoot,
			meta: { version: 1, name: "补充设定", source: "user" },
			docs: looseFiles.map((f, i) => parseLoreMarkdown(readFileSync(join(loreRoot, f), "utf8"), f, i)),
		});
	}
	return books;
}

/** 展平读取工作区全部世界书的运行时 LorebookEntry[] */
export function loadWorkspaceLoreEntries(workspaceDir: string): LorebookEntry[] {
	const out: LorebookEntry[] = [];
	for (const book of listWorkspaceLoreBooks(workspaceDir)) {
		for (const doc of book.docs) {
			out.push(loreDocToRuntimeEntry(doc, book.meta.name, book.folder));
		}
	}
	return out;
}

/** 在目标目录下找不冲突的书子目录名 */
export function freeLoreFolderName(parentDir: string, preferred: string): string {
	const base = folderSafe(safeFileStem(preferred, "lorebook", 48)) || "lorebook";
	let cand = base;
	let n = 2;
	while (existsSync(join(parentDir, cand))) {
		cand = `${base}-${n}`;
		n += 1;
	}
	return cand;
}

/** 归一化世界书条目正文，用于跨格式（card-embedded vs ST json）查重 */
function normalizeLoreBody(content: string): string {
	return content.replace(/\r\n/g, "\n").trim();
}

export interface DuplicateWorkspaceLoreMatch {
	folder: string;
	name: string;
	matched: number;
	total: number;
}

/**
 * 检查目标工作区 lore/ 下是否已经存在一份内容实质相同的世界书。
 * 判定标准：非空条目正文逐条集合重合度 >= 90% 且两书非空条目规模比 >= 85%（避免单条偶合误判）。
 */
export function findDuplicateWorkspaceLoreBook(
	workspaceDir: string,
	incomingDocs: LoreEntryDoc[],
): DuplicateWorkspaceLoreMatch | null {
	const incomingBodies = incomingDocs.map((d) => normalizeLoreBody(d.content)).filter(Boolean);
	if (incomingBodies.length === 0) return null;
	const existingBooks = listWorkspaceLoreBooks(workspaceDir);
	for (const book of existingBooks) {
		const existingBodies = new Set(book.docs.map((d) => normalizeLoreBody(d.content)).filter(Boolean));
		if (existingBodies.size === 0) continue;
		let matched = 0;
		for (const body of incomingBodies) {
			if (existingBodies.has(body)) matched += 1;
		}
		const overlap = matched / incomingBodies.length;
		const sizeRatio =
			Math.min(incomingBodies.length, existingBodies.size) / Math.max(incomingBodies.length, existingBodies.size);
		if (overlap >= 0.9 && sizeRatio >= 0.85) {
			return {
				folder: book.folder,
				name: book.meta.name,
				matched,
				total: incomingBodies.length,
			};
		}
	}
	return null;
}

/**
 * 将共享世界书库（目录书或 ST .json 书）按值复制到目标工作区的 lore/<书名>/ 下。
 * 绝不剪切，绝不共享引用，支持只复制选中的条目文件/uid，以及可选的同内容书查重跳过。
 */
export function copyLoreBookToWorkspace(
	sourceBookPathAbs: string,
	workspaceDir: string,
	opts?: { folderName?: string; entryFilter?: (doc: LoreEntryDoc) => boolean; skipIfDuplicate?: boolean },
): {
	folder: string;
	dir: string;
	entryCount: number;
	bookName: string;
	skippedDuplicate?: boolean;
	duplicateOf?: { folder: string; name: string };
} {
	const { meta, docs } = readAnyLoreBook(sourceBookPathAbs);
	const picked = opts?.entryFilter ? docs.filter(opts.entryFilter) : docs;
	const loreRoot = join(workspaceDir, WS_LORE_DIR);
	if (opts?.skipIfDuplicate) {
		const dup = findDuplicateWorkspaceLoreBook(workspaceDir, picked);
		if (dup) {
			return {
				folder: dup.folder,
				dir: join(loreRoot, dup.folder),
				entryCount: 0,
				bookName: meta.name,
				skippedDuplicate: true,
				duplicateOf: { folder: dup.folder, name: dup.name },
			};
		}
	}
	mkdirSync(loreRoot, { recursive: true });
	const folder = freeLoreFolderName(loreRoot, opts?.folderName || meta.name);
	const targetDir = join(loreRoot, folder);
	const copiedMeta: LoreBookMeta = {
		...meta,
		source: "library-copy",
		sourceName: meta.name,
	};
	writeLoreBookDir(targetDir, copiedMeta, picked);
	return { folder, dir: targetDir, entryCount: picked.length, bookName: meta.name };
}

/**
 * 将世界书（如卡自带书或工作区书）保存/自动收录一份到共享世界书库（assets/lorebooks/<书名>/）。
 * 默认不覆盖已有同名书（自动编号），显式 overwrite=true 时覆盖目标目录。
 */
export function saveLoreBookToLibrary(
	libraryLoreDirAbs: string,
	meta: LoreBookMeta,
	docs: LoreEntryDoc[],
	opts?: { folderName?: string; overwrite?: boolean },
): { folder: string; dir: string; entryCount: number } {
	mkdirSync(libraryLoreDirAbs, { recursive: true });
	const base = folderSafe(safeFileStem(opts?.folderName || meta.name, "lorebook", 48)) || "lorebook";
	const folder = opts?.overwrite ? base : freeLoreFolderName(libraryLoreDirAbs, base);
	const targetDir = join(libraryLoreDirAbs, folder);
	if (opts?.overwrite && existsSync(targetDir)) {
		rmSync(targetDir, { recursive: true, force: true });
	}
	writeLoreBookDir(targetDir, meta, docs);
	return { folder, dir: targetDir, entryCount: docs.length };
}
