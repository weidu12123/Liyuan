/**
 * V3 角色卡 100% 无损双向编解码器与工作区直读投影（docs/PLAN-CARD-WORKSPACE-V3.md §2.3）。
 *
 * 职责：
 * 1. unpackCardBufferToDir / unpackCardFileToDir：把酒馆 V1/V2/V3 PNG 或 JSON 压缩包无损解压为工作区明文目录。
 * 2. packWorkspaceToCard：把工作区明文目录 + `.liyuan/compat.raw.json` 兜底舱无损重新打包为酒馆 PNG（同步 ccv3+chara）或 JSON。
 * 3. readWorkspaceCardData：供舞台引擎与预览层直读明文工作区（零 PNG 二进制解析），产出 CharacterCard / LorebookEntry[] / CardFrontSnapshot / AuthorScript[] / MVU initvar。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { AuthorScript } from "./authorScripts.ts";
import { coverSidecarOf, readCardRawBuffer, stripCardChunksFromPng, writeCardJsonToPng } from "./card.ts";
import { displayRules, promptRules, type CardFrontSnapshot, type DisplayRule } from "./cardfront.ts";
import { readJsonFile } from "./jsonio.ts";
import { seedMvuIfNeeded } from "./mvu.ts";
import { insidePath } from "./paths.ts";
import type { CharacterCard, LorebookEntry } from "./types.ts";
import {
	allocateIndexedFilename,
	listWorkspaceLoreBooks,
	loadWorkspaceLoreEntries,
	loreDocToRuntimeEntry,
	packLoreBookToRaw,
	parseRawLoreBook,
	readLoreBookDir,
	writeLoreBookDir,
} from "./workspace-lore.ts";
import {
	PROFILE_SLOT_FILES,
	WS_CARD_FILE,
	WS_COMPAT_FILE,
	WS_COVER_FILE,
	WS_GREETINGS_DIR,
	WS_GREETINGS_GROUP_DIR,
	WS_LORE_CARD_SUBDIR,
	WS_LORE_DIR,
	WS_META_DIR,
	WS_PROFILE_DIR,
	WS_SCRIPTS_DIR,
	WS_SCRIPTS_MANIFEST_FILE,
	WS_UI_DIR,
	WS_UI_RULES_FILE,
	type LoreBookMeta,
	type LoreEntryDoc,
	type ProfileSlotKey,
	type ScriptManifest,
	type ScriptManifestItem,
	type UiRuleRecord,
	type UiRulesManifest,
	type WorkspaceCardJson,
	type WorkspaceCompatRaw,
} from "./workspace-types.ts";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 最小有效 1x1 透明 PNG（用于无 cover.png 工作区强行导出 PNG 时兜底） */
const FALLBACK_1X1_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

const STANDARD_CARD_META_KEYS = new Set([
	"name",
	"nickname",
	"creator",
	"character_version",
	"tags",
	"creation_date",
	"modification_date",
	"creator_notes_multilingual",
	"source",
	"assets",
]);

const PROFILE_KEYS = new Set<string>(Object.keys(PROFILE_SLOT_FILES));

const KNOWN_DATA_KEYS = new Set([
	...STANDARD_CARD_META_KEYS,
	...PROFILE_KEYS,
	"first_mes",
	"alternate_greetings",
	"group_only_greetings",
	"character_book",
	"extensions",
]);

const KNOWN_EXTENSION_KEYS = new Set([
	"regex_scripts",
	"TavernHelper",
	"tavern_helper",
	"TavernHelper_scripts",
	"TavernHelper_characterScriptVariables",
	"depth_prompt",
	"talkativeness",
	"fav",
	"world",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
	return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function asStr(v: unknown): string {
	return typeof v === "string" ? v.replace(/\r\n/g, "\n") : "";
}

function stripFenceInfo(raw: string): { code: string; fence?: string } {
	const m = /^([ \t]*```[^\n]*\n)([\s\S]*?)(\n[ \t]*```[ \t]*)$/.exec(raw.replace(/\r\n/g, "\n"));
	if (!m) return { code: raw.replace(/\r\n/g, "\n") };
	return { code: m[2], fence: m[1].trim() };
}

function restoreFence(code: string, fence?: string): string {
	if (!fence) return code;
	return `${fence}\n${code}\n\`\`\``;
}

/* ---------------- TavernHelper 全 5 种形态无损拆解与还原 ---------------- */

interface ExtractedScriptsBundle {
	manifest: ScriptManifest;
	files: Array<{ file: string; content: string }>;
}

function normalizeTupleOrObject(ns: unknown): { obj: Record<string, unknown>; isTuple: boolean } | null {
	if (!ns || typeof ns !== "object") return null;
	if (Array.isArray(ns)) {
		const pairs = ns.filter((e): e is [string, unknown] => Array.isArray(e) && typeof e[0] === "string");
		if (pairs.length === 0) return null;
		return { obj: Object.fromEntries(pairs), isTuple: true };
	}
	return { obj: ns as Record<string, unknown>, isTuple: false };
}

function extractScriptsForUnpack(ext: Record<string, unknown>): ExtractedScriptsBundle | null {
	let namespace: ScriptManifest["namespace"];
	let containerShape: ScriptManifest["containerShape"];
	let nsObj: Record<string, unknown> | null = null;
	let rawList: unknown[] = [];
	let variables: Record<string, unknown> | undefined;
	let legacyVariablesKey = false;
	const namespaceExtra: Record<string, unknown> = {};

	for (const key of ["TavernHelper", "tavern_helper"] as const) {
		if (!(key in ext)) continue;
		const norm = normalizeTupleOrObject(ext[key]);
		if (!norm) continue;
		namespace = key;
		nsObj = norm.obj;
		if (norm.isTuple) {
			containerShape = "tuple-array";
		}
		if (Array.isArray(nsObj.scripts)) {
			rawList = nsObj.scripts;
			if (!containerShape) containerShape = "object-scripts";
		} else if (isRecord(nsObj.script)) {
			if (Array.isArray(nsObj.script.scripts)) {
				rawList = nsObj.script.scripts;
				if (!containerShape) containerShape = "object-script-scripts";
			} else if (Array.isArray(nsObj.script.scriptsRepository)) {
				rawList = nsObj.script.scriptsRepository;
				if (!containerShape) containerShape = "object-script-repo";
			}
		}
		if (isRecord(nsObj.variables)) {
			variables = structuredClone(nsObj.variables);
		}
		for (const [k, v] of Object.entries(nsObj)) {
			if (k === "scripts" || k === "variables") continue;
			if (k === "script" && (containerShape === "object-script-scripts" || containerShape === "object-script-repo")) {
				// 保留 script 对象里除 scripts/scriptsRepository 外的其他字段
				const rest: Record<string, unknown> = {};
				for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) {
					if (sk !== "scripts" && sk !== "scriptsRepository") rest[sk] = structuredClone(sv);
				}
				if (Object.keys(rest).length > 0) namespaceExtra.__scriptExtra = rest;
				continue;
			}
			namespaceExtra[k] = structuredClone(v);
		}
		break;
	}

	if (!namespace && Array.isArray(ext.TavernHelper_scripts)) {
		namespace = "TavernHelper_scripts";
		containerShape = "legacy-flat";
		rawList = ext.TavernHelper_scripts;
	}
	if (!variables && isRecord(ext.TavernHelper_characterScriptVariables)) {
		variables = structuredClone(ext.TavernHelper_characterScriptVariables);
		legacyVariablesKey = true;
	}

	if (!namespace && !variables) return null;

	const usedLower = new Set<string>();
	const items: ScriptManifestItem[] = [];
	const files: Array<{ file: string; content: string }> = [];
	let seq = 0;

	const knownScriptKeys = new Set(["id", "name", "type", "content", "enabled", "info", "data", "button", "buttons"]);

	const walkNode = (
		node: unknown,
		folderPath: Array<{ name: string; enabled?: boolean; rawExtra?: Record<string, unknown> }>,
	): void => {
		if (!isRecord(node)) return;
		if (node.type === "folder") {
			const folderExtra: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(node)) {
				if (k !== "type" && k !== "name" && k !== "enabled" && k !== "scripts" && k !== "value") {
					folderExtra[k] = structuredClone(v);
				}
			}
			const nextPath = [
				...folderPath,
				{
					name: typeof node.name === "string" ? node.name : "folder",
					...(typeof node.enabled === "boolean" ? { enabled: node.enabled } : {}),
					...(Object.keys(folderExtra).length > 0 ? { rawExtra: folderExtra } : {}),
				},
			];
			const children = Array.isArray(node.scripts)
				? node.scripts
				: Array.isArray(node.value)
					? node.value
					: [];
			for (const child of children) walkNode(child, nextPath);
			return;
		}

		const wrappedValueNode = node.type === "script" && isRecord(node.value);
		const s = wrappedValueNode ? (node.value as Record<string, unknown>) : node;
		if (typeof s.content !== "string") return;

		seq += 1;
		const id = typeof s.id === "string" && s.id.trim() ? s.id.trim() : `script-${seq}`;
		const name = typeof s.name === "string" && s.name.trim() ? s.name.trim() : id;
		const file = allocateIndexedFilename(seq, name, ".js", usedLower, "script");
		const { code, fence } = stripFenceInfo(s.content);

		let button: ScriptManifestItem["button"];
		if (isRecord(s.button) && Array.isArray(s.button.buttons)) {
			button = {
				enabled: s.button.enabled !== false,
				buttons: s.button.buttons
					.filter((b): b is Record<string, unknown> => isRecord(b) && typeof b.name === "string")
					.map((b) => ({ name: b.name as string, visible: b.visible !== false })),
			};
		} else if (Array.isArray(s.buttons)) {
			button = {
				enabled: true,
				buttons: s.buttons
					.filter((b): b is Record<string, unknown> => isRecord(b) && typeof b.name === "string")
					.map((b) => ({ name: b.name as string, visible: b.visible !== false })),
			};
		}

		const rawExtra: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(s)) {
			if (!knownScriptKeys.has(k)) rawExtra[k] = structuredClone(v);
		}
		if (Array.isArray(s.buttons) && !isRecord(s.button)) {
			rawExtra.__usedFlatButtons = true;
		}
		if (wrappedValueNode) {
			const wrapExtra: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(node)) {
				if (k !== "type" && k !== "value") wrapExtra[k] = structuredClone(v);
			}
			if (Object.keys(wrapExtra).length > 0) rawExtra.__wrapperExtra = wrapExtra;
		}

		items.push({
			id,
			name,
			file,
			enabled: s.enabled !== false,
			...(typeof s.type === "string" ? { type: s.type } : {}),
			...(typeof s.info === "string" ? { info: s.info } : {}),
			...(isRecord(s.data) ? { data: structuredClone(s.data) } : {}),
			...(button ? { button } : {}),
			...(folderPath.length > 0 ? { folderPath } : {}),
			...(fence ? { wrappedFence: fence } : {}),
			...(wrappedValueNode ? { wrappedValueNode: true } : {}),
			...(Object.keys(rawExtra).length > 0 ? { rawExtra } : {}),
		});
		files.push({ file, content: code });
	};

	for (const node of rawList) walkNode(node, []);

	return {
		manifest: {
			version: 1,
			...(namespace ? { namespace } : {}),
			...(containerShape ? { containerShape } : {}),
			...(Object.keys(namespaceExtra).length > 0 ? { namespaceExtra } : {}),
			...(variables ? { variables } : {}),
			...(legacyVariablesKey ? { legacyVariablesKey: true } : {}),
			scripts: items,
		},
		files,
	};
}

function packScriptsToExtensions(scriptsDir: string, extOut: Record<string, unknown>): void {
	const manifestPath = join(scriptsDir, WS_SCRIPTS_MANIFEST_FILE);
	let manifest: ScriptManifest | null = null;
	if (existsSync(manifestPath)) {
		try {
			manifest = readJsonFile(manifestPath) as ScriptManifest;
		} catch {
			manifest = null;
		}
	}

	// 支持用户直接往 scripts/ 下新放 .js 文件（哪怕未手改 manifest.json）
	const diskJsFiles = existsSync(scriptsDir)
		? readdirSync(scriptsDir, { withFileTypes: true })
				.filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".js") && !d.name.startsWith("."))
				.map((d) => d.name)
				.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		: [];

	if (!manifest && diskJsFiles.length === 0) return;

	const effective: ScriptManifest = manifest ?? {
		version: 1,
		namespace: "TavernHelper",
		containerShape: "object-scripts",
		scripts: [],
	};
	const knownFiles = new Set(effective.scripts.map((s) => s.file));
	const allItems: ScriptManifestItem[] = [...effective.scripts];
	for (const f of diskJsFiles) {
		if (knownFiles.has(f)) continue;
		const stem = f.replace(/\.js$/i, "");
		allItems.push({
			id: stem,
			name: stem,
			file: f,
			enabled: true,
			type: "script",
		});
	}

	// 把扁平 items 按 folderPath 重建原始脚本数组/树
	const rootList: unknown[] = [];
	const folderMap = new Map<string, Record<string, unknown>>();

	const ensureFolder = (
		folderPath: NonNullable<ScriptManifestItem["folderPath"]>,
	): unknown[] => {
		let parentArr = rootList;
		let keyAcc = "";
		for (const seg of folderPath) {
			keyAcc = keyAcc ? `${keyAcc}/${seg.name}` : seg.name;
			let folderNode = folderMap.get(keyAcc);
			if (!folderNode) {
				folderNode = {
					...(seg.rawExtra ? structuredClone(seg.rawExtra) : {}),
					type: "folder",
					name: seg.name,
					...(typeof seg.enabled === "boolean" ? { enabled: seg.enabled } : {}),
					scripts: [] as unknown[],
				};
				folderMap.set(keyAcc, folderNode);
				parentArr.push(folderNode);
			}
			parentArr = folderNode.scripts as unknown[];
		}
		return parentArr;
	};

	const scriptsRoot = resolve(scriptsDir);
	for (const item of allItems) {
		const abs = resolve(scriptsDir, item.file);
		if (!insidePath(scriptsRoot, abs) || !existsSync(abs)) continue;
		const rawCode = readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
		const content = restoreFence(rawCode, item.wrappedFence);
		const extra = item.rawExtra ? (structuredClone(item.rawExtra) as Record<string, unknown>) : {};
		const usedFlatButtons = extra.__usedFlatButtons === true;
		const wrapperExtra = isRecord(extra.__wrapperExtra) ? (extra.__wrapperExtra as Record<string, unknown>) : undefined;
		delete extra.__usedFlatButtons;
		delete extra.__wrapperExtra;

		const scriptObj: Record<string, unknown> = {
			...extra,
			id: item.id,
			name: item.name,
			...(item.type ? { type: item.type } : { type: "script" }),
			content,
			enabled: item.enabled,
			...(item.info !== undefined ? { info: item.info } : {}),
			...(item.data !== undefined ? { data: structuredClone(item.data) } : {}),
		};
		if (item.button) {
			if (usedFlatButtons) scriptObj.buttons = structuredClone(item.button.buttons);
			else scriptObj.button = structuredClone(item.button);
		}

		const finalNode = item.wrappedValueNode
			? { ...(wrapperExtra ? structuredClone(wrapperExtra) : {}), type: "script", value: scriptObj }
			: scriptObj;

		if (item.folderPath && item.folderPath.length > 0) {
			ensureFolder(item.folderPath).push(finalNode);
		} else {
			rootList.push(finalNode);
		}
	}

	const ns = effective.namespace ?? "TavernHelper";
	const shape = effective.containerShape ?? "object-scripts";

	if (ns === "TavernHelper_scripts" || shape === "legacy-flat") {
		if (rootList.length > 0) extOut.TavernHelper_scripts = rootList;
		if (effective.variables) extOut.TavernHelper_characterScriptVariables = structuredClone(effective.variables);
		return;
	}

	const nsExtra = effective.namespaceExtra ? (structuredClone(effective.namespaceExtra) as Record<string, unknown>) : {};
	const scriptObjExtra = isRecord(nsExtra.__scriptExtra) ? (nsExtra.__scriptExtra as Record<string, unknown>) : undefined;
	delete nsExtra.__scriptExtra;

	const builtNs: Record<string, unknown> = { ...nsExtra };
	if (shape === "object-script-scripts") {
		builtNs.script = { ...(scriptObjExtra ?? {}), scripts: rootList };
	} else if (shape === "object-script-repo") {
		builtNs.script = { ...(scriptObjExtra ?? {}), scriptsRepository: rootList };
	} else {
		builtNs.scripts = rootList;
	}
	if (effective.variables && !effective.legacyVariablesKey) {
		builtNs.variables = structuredClone(effective.variables);
	}
	if (effective.variables && effective.legacyVariablesKey) {
		extOut.TavernHelper_characterScriptVariables = structuredClone(effective.variables);
	}

	if (shape === "tuple-array") {
		extOut[ns] = Object.entries(builtNs);
	} else {
		extOut[ns] = builtNs;
	}
}

/* ---------------- 正则规则全 placement 无损拆解与还原 ---------------- */

const KNOWN_REGEX_KEYS = new Set([
	"id",
	"scriptName",
	"findRegex",
	"replaceString",
	"trimStrings",
	"placement",
	"disabled",
	"markdownOnly",
	"promptOnly",
	"runOnEdit",
	"substituteRegex",
	"minDepth",
	"maxDepth",
]);

function extractRegexesForUnpack(ext: Record<string, unknown>): {
	manifest: UiRulesManifest;
	templates: Array<{ file: string; content: string }>;
} | null {
	const rawList = Array.isArray(ext.regex_scripts) ? ext.regex_scripts : [];
	if (rawList.length === 0) return null;

	const usedLower = new Set<string>();
	const rules: UiRuleRecord[] = [];
	const templates: Array<{ file: string; content: string }> = [];

	rawList.forEach((item, idx) => {
		if (!isRecord(item)) return;
		const scriptName = typeof item.scriptName === "string" ? item.scriptName : `规则 ${idx + 1}`;
		const findRegex = typeof item.findRegex === "string" ? item.findRegex : "";
		const replaceString = typeof item.replaceString === "string" ? item.replaceString.replace(/\r\n/g, "\n") : "";
		const placement = Array.isArray(item.placement)
			? item.placement.map(Number).filter((n) => Number.isFinite(n))
			: [];
		const trimStrings = Array.isArray(item.trimStrings)
			? item.trimStrings.filter((s): s is string => typeof s === "string")
			: undefined;

		const rawExtra: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(item)) {
			if (!KNOWN_REGEX_KEYS.has(k)) rawExtra[k] = structuredClone(v);
		}

		// 含 HTML 标签、多行或较长的替换体拆成独立 .html 文件，便于文件浏览器与编辑器直改
		const shouldSplitFile =
			replaceString.length >= 80 || replaceString.includes("\n") || /<[a-z!/]/i.test(replaceString);

		let templateFile: string | undefined;
		if (shouldSplitFile) {
			templateFile = allocateIndexedFilename(idx + 1, scriptName, ".html", usedLower, "template");
			templates.push({ file: templateFile, content: replaceString });
		}

		rules.push({
			...(typeof item.id === "string" ? { id: item.id } : {}),
			scriptName,
			findRegex,
			...(templateFile ? { templateFile } : { replaceString }),
			...(trimStrings ? { trimStrings } : {}),
			placement,
			disabled: item.disabled === true,
			markdownOnly: item.markdownOnly === true,
			promptOnly: item.promptOnly === true,
			...(typeof item.runOnEdit === "boolean" ? { runOnEdit: item.runOnEdit } : {}),
			...(typeof item.substituteRegex === "number" ? { substituteRegex: item.substituteRegex } : {}),
			...(item.minDepth !== undefined ? { minDepth: item.minDepth as number | null } : {}),
			...(item.maxDepth !== undefined ? { maxDepth: item.maxDepth as number | null } : {}),
			...(Object.keys(rawExtra).length > 0 ? { rawExtra } : {}),
		});
	});

	return { manifest: { version: 1, rules }, templates };
}

/** 读取工作区 ui/rules.json + 对应 .html 模板，还原完整的 ST regex_scripts 原始数组 */
export function readWorkspaceRawRegexScripts(workspaceDir: string): Record<string, unknown>[] {
	const uiDir = join(workspaceDir, WS_UI_DIR);
	const rulesPath = join(uiDir, WS_UI_RULES_FILE);
	if (!existsSync(rulesPath)) return [];
	let manifest: UiRulesManifest;
	try {
		manifest = readJsonFile(rulesPath) as UiRulesManifest;
	} catch {
		return [];
	}
	if (!Array.isArray(manifest?.rules)) return [];

	const uiRoot = resolve(uiDir);
	return manifest.rules.map((r) => {
		let replaceString = typeof r.replaceString === "string" ? r.replaceString : "";
		if (r.templateFile) {
			const tplAbs = resolve(uiDir, r.templateFile);
			if (insidePath(uiRoot, tplAbs) && existsSync(tplAbs)) {
				replaceString = readFileSync(tplAbs, "utf8").replace(/\r\n/g, "\n");
			}
		}
		return {
			...(r.rawExtra ? (structuredClone(r.rawExtra) as Record<string, unknown>) : {}),
			...(r.id !== undefined ? { id: r.id } : {}),
			scriptName: r.scriptName,
			findRegex: r.findRegex,
			replaceString,
			...(r.trimStrings !== undefined ? { trimStrings: [...r.trimStrings] } : { trimStrings: [] }),
			placement: [...(r.placement ?? [])],
			disabled: r.disabled === true,
			markdownOnly: r.markdownOnly === true,
			promptOnly: r.promptOnly === true,
			...(r.runOnEdit !== undefined ? { runOnEdit: r.runOnEdit } : {}),
			...(r.substituteRegex !== undefined ? { substituteRegex: r.substituteRegex } : {}),
			...(r.minDepth !== undefined ? { minDepth: r.minDepth } : {}),
			...(r.maxDepth !== undefined ? { maxDepth: r.maxDepth } : {}),
		};
	});
}

/* ---------------- 解包：酒馆原包 Buffer/File → V3 明文工作区目录 ---------------- */

export interface UnpackCardOptions {
	/** 是否把卡内嵌世界书挂载展开到工作区 lore/card/（默认 true） */
	mountEmbeddedLore?: boolean;
	/** 若原卡是 JSON 且有侧挂封面路径，传入以拷贝为 cover.png */
	sidecarCoverPath?: string;
}

export interface UnpackCardResult {
	cardName: string;
	hasCover: boolean;
	embeddedLore: { meta: LoreBookMeta; docs: LoreEntryDoc[] } | null;
	mountedEmbeddedLore: boolean;
	greetingCount: number;
	regexCount: number;
	scriptCount: number;
}

export function unpackCardBufferToDir(
	buf: Buffer,
	targetDir: string,
	opts?: UnpackCardOptions,
): UnpackCardResult {
	const { isPng, raw } = readCardRawBuffer(buf);
	const hasDataNest = isRecord(raw.data);
	const data: Record<string, unknown> = hasDataNest ? (raw.data as Record<string, unknown>) : raw;
	const pick = (k: string): unknown => (k in data ? data[k] : raw[k]);

	const cardName = asStr(pick("name")).trim();
	if (!cardName) throw new Error("角色卡缺少 name 字段");

	mkdirSync(targetDir, { recursive: true });
	mkdirSync(join(targetDir, WS_META_DIR), { recursive: true });
	mkdirSync(join(targetDir, WS_PROFILE_DIR), { recursive: true });
	mkdirSync(join(targetDir, WS_GREETINGS_DIR), { recursive: true });

	// 1. 封面 cover.png（纯像素，剥离 card chunk）
	let hasCover = false;
	if (isPng) {
		writeFileSync(join(targetDir, WS_COVER_FILE), stripCardChunksFromPng(buf));
		hasCover = true;
	} else if (opts?.sidecarCoverPath && existsSync(opts.sidecarCoverPath)) {
		const sidecarBuf = readFileSync(opts.sidecarCoverPath);
		const isSidecarPng = sidecarBuf.length >= 8 && sidecarBuf.subarray(0, 8).equals(PNG_SIGNATURE);
		writeFileSync(
			join(targetDir, WS_COVER_FILE),
			isSidecarPng ? stripCardChunksFromPng(sidecarBuf) : sidecarBuf,
		);
		hasCover = true;
	}

	// 2. profile/*.md
	for (const [key, fileName] of Object.entries(PROFILE_SLOT_FILES) as Array<[ProfileSlotKey, string]>) {
		const rawVal = key === "creator_notes" ? (pick("creator_notes") ?? raw.creatorcomment) : pick(key);
		const text = asStr(rawVal);
		if (text.length > 0 || key === "description" || key === "personality" || key === "scenario") {
			writeFileSync(join(targetDir, WS_PROFILE_DIR, fileName), text, "utf8");
		}
	}

	// 3. greetings/*.md（00-default.md + 备选 + V3 群聊开场白）
	const firstMes = asStr(pick("first_mes"));
	writeFileSync(join(targetDir, WS_GREETINGS_DIR, "00-default.md"), firstMes, "utf8");
	const altList = Array.isArray(pick("alternate_greetings"))
		? (pick("alternate_greetings") as unknown[]).filter((x): x is string => typeof x === "string")
		: [];
	altList.forEach((g, i) => {
		const idx = String(i + 1).padStart(2, "0");
		writeFileSync(join(targetDir, WS_GREETINGS_DIR, `${idx}-alt.md`), asStr(g), "utf8");
	});
	const groupList = Array.isArray(pick("group_only_greetings"))
		? (pick("group_only_greetings") as unknown[]).filter((x): x is string => typeof x === "string")
		: [];
	if (groupList.length > 0) {
		const gDir = join(targetDir, WS_GREETINGS_DIR, WS_GREETINGS_GROUP_DIR);
		mkdirSync(gDir, { recursive: true });
		groupList.forEach((g, i) => {
			const idx = String(i + 1).padStart(2, "0");
			writeFileSync(join(gDir, `${idx}-group.md`), asStr(g), "utf8");
		});
	}

	// 4. 内嵌世界书 character_book
	const rawBook = pick("character_book");
	let embeddedLore: { meta: LoreBookMeta; docs: LoreEntryDoc[] } | null = null;
	if (isRecord(rawBook)) {
		const parsed = parseRawLoreBook(rawBook, `${cardName}·世界书`, "card-embedded", cardName);
		if (parsed.docs.length > 0 || Object.keys(rawBook).length > 0) {
			embeddedLore = parsed;
		}
	}
	const mountEmbeddedLore = opts?.mountEmbeddedLore !== false;
	if (embeddedLore && mountEmbeddedLore) {
		writeLoreBookDir(join(targetDir, WS_LORE_DIR, WS_LORE_CARD_SUBDIR), embeddedLore.meta, embeddedLore.docs);
	}

	// 5. extensions：拆解 regex_scripts → ui/、TavernHelper* → scripts/、其余入 card.json 与 compat.raw.json
	const ext = isRecord(data.extensions) ? (data.extensions as Record<string, unknown>) : {};
	const regexBundle = extractRegexesForUnpack(ext);
	if (regexBundle) {
		const uiDir = join(targetDir, WS_UI_DIR);
		mkdirSync(uiDir, { recursive: true });
		writeFileSync(join(uiDir, WS_UI_RULES_FILE), `${JSON.stringify(regexBundle.manifest, null, "\t")}\n`, "utf8");
		for (const tpl of regexBundle.templates) {
			writeFileSync(join(uiDir, tpl.file), tpl.content, "utf8");
		}
	}

	const scriptsBundle = extractScriptsForUnpack(ext);
	if (scriptsBundle) {
		const scriptsDir = join(targetDir, WS_SCRIPTS_DIR);
		mkdirSync(scriptsDir, { recursive: true });
		writeFileSync(
			join(scriptsDir, WS_SCRIPTS_MANIFEST_FILE),
			`${JSON.stringify(scriptsBundle.manifest, null, "\t")}\n`,
			"utf8",
		);
		for (const f of scriptsBundle.files) {
			writeFileSync(join(scriptsDir, f.file), f.content, "utf8");
		}
	}

	// 6. card.json（可见标准元信息）
	const cardJson: WorkspaceCardJson = { name: cardName };
	if (typeof pick("nickname") === "string" && (pick("nickname") as string)) cardJson.nickname = pick("nickname") as string;
	if (typeof pick("creator") === "string" && (pick("creator") as string)) cardJson.creator = pick("creator") as string;
	if (typeof pick("character_version") === "string" && (pick("character_version") as string)) {
		cardJson.character_version = pick("character_version") as string;
	}
	const tags = Array.isArray(pick("tags"))
		? (pick("tags") as unknown[]).filter((t): t is string => typeof t === "string")
		: [];
	if (tags.length > 0) cardJson.tags = tags;
	if (typeof raw.spec === "string") cardJson.spec = raw.spec;
	if (typeof raw.spec_version === "string") cardJson.spec_version = raw.spec_version;
	if (typeof pick("creation_date") === "number") cardJson.creation_date = pick("creation_date") as number;
	if (typeof pick("modification_date") === "number") cardJson.modification_date = pick("modification_date") as number;
	if (isRecord(pick("creator_notes_multilingual"))) {
		cardJson.creator_notes_multilingual = structuredClone(pick("creator_notes_multilingual")) as Record<string, string>;
	}
	if (Array.isArray(pick("source"))) {
		cardJson.source = (pick("source") as unknown[]).filter((s): s is string => typeof s === "string");
	}
	if (Array.isArray(pick("assets"))) {
		cardJson.assets = structuredClone(pick("assets")) as Array<Record<string, unknown>>;
	}
	if (isRecord(ext.depth_prompt)) {
		const dp = ext.depth_prompt;
		cardJson.depth_prompt = {
			prompt: asStr(dp.prompt),
			depth: typeof dp.depth === "number" ? dp.depth : 4,
			role: typeof dp.role === "string" ? dp.role : "system",
		};
	}
	if (typeof ext.talkativeness === "string" || typeof ext.talkativeness === "number") {
		cardJson.talkativeness = ext.talkativeness;
	}
	if (typeof ext.fav === "boolean") cardJson.fav = ext.fav;
	if (typeof ext.world === "string" && ext.world) cardJson.world = ext.world;

	writeFileSync(join(targetDir, WS_CARD_FILE), `${JSON.stringify(cardJson, null, "\t")}\n`, "utf8");

	// 7. .liyuan/compat.raw.json（100% 无损未知字段兜底舱）
	const layout: WorkspaceCompatRaw["layout"] = !hasDataNest
		? "v1-flat"
		: raw.spec === "chara_card_v3"
			? "v3-data"
			: "v2-data";

	const topExtra: Record<string, unknown> = {};
	const mirroredTopFields: string[] = [];
	const V1_MIRROR_CANDIDATES = new Set([
		"name",
		"description",
		"personality",
		"scenario",
		"first_mes",
		"mes_example",
		"creatorcomment",
		"tags",
	]);

	for (const [k, v] of Object.entries(raw)) {
		if (k === "spec" || k === "spec_version" || k === "data") continue;
		if (!hasDataNest && KNOWN_DATA_KEYS.has(k)) continue;
		if (hasDataNest && V1_MIRROR_CANDIDATES.has(k)) {
			mirroredTopFields.push(k);
			continue;
		}
		topExtra[k] = structuredClone(v);
	}

	const dataExtra: Record<string, unknown> = {};
	if (hasDataNest) {
		for (const [k, v] of Object.entries(data)) {
			if (!KNOWN_DATA_KEYS.has(k)) dataExtra[k] = structuredClone(v);
		}
	}

	const extensionsExtra: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(ext)) {
		if (!KNOWN_EXTENSION_KEYS.has(k)) extensionsExtra[k] = structuredClone(v);
	}

	const compat: WorkspaceCompatRaw = {
		version: 1,
		layout,
		...(typeof raw.spec === "string" ? { spec: raw.spec } : {}),
		...(typeof raw.spec_version === "string" ? { spec_version: raw.spec_version } : {}),
		...(Object.keys(topExtra).length > 0 ? { topExtra } : {}),
		...(Object.keys(dataExtra).length > 0 ? { dataExtra } : {}),
		...(Object.keys(extensionsExtra).length > 0 ? { extensionsExtra } : {}),
		...(mirroredTopFields.length > 0 ? { mirroredTopFields } : {}),
		sourceFormat: isPng ? "png" : "json",
	};
	writeFileSync(join(targetDir, WS_META_DIR, WS_COMPAT_FILE), `${JSON.stringify(compat, null, "\t")}\n`, "utf8");

	return {
		cardName,
		hasCover,
		embeddedLore,
		mountedEmbeddedLore: Boolean(embeddedLore && mountEmbeddedLore),
		greetingCount: 1 + altList.length,
		regexCount: regexBundle?.manifest.rules.length ?? 0,
		scriptCount: scriptsBundle?.manifest.scripts.length ?? 0,
	};
}

export function unpackCardFileToDir(
	cardFileAbs: string,
	targetDir: string,
	opts?: UnpackCardOptions,
): UnpackCardResult {
	const buf = readFileSync(cardFileAbs);
	const isJson = !buf.subarray(0, 8).equals(PNG_SIGNATURE);
	const sidecar = opts?.sidecarCoverPath ?? (isJson ? coverSidecarOf(cardFileAbs) : undefined);
	return unpackCardBufferToDir(buf, targetDir, { ...opts, sidecarCoverPath: sidecar });
}

/* ---------------- 打包：V3 明文工作区目录 → 酒馆无损 PNG / JSON ---------------- */

export interface PackWorkspaceOptions {
	format: "png" | "json";
	/** 世界书打包策略：card = 仅 lore/card/；all = 合并工作区全部 lore/*；none = 不嵌世界书（默认 card） */
	loreMode?: "card" | "all" | "none";
	/** 强制指定目标 spec（缺省沿用原包 spec，新工作区默认 chara_card_v3） */
	targetSpec?: "chara_card_v2" | "chara_card_v3";
	/** 覆盖导出用的封面 PNG buffer */
	coverPngOverride?: Buffer;
}

function readGreetingsFromDir(workspaceDir: string): {
	firstMes: string;
	alternateGreetings: string[];
	groupOnlyGreetings: string[];
} {
	const dir = join(workspaceDir, WS_GREETINGS_DIR);
	if (!existsSync(dir)) return { firstMes: "", alternateGreetings: [], groupOnlyGreetings: [] };
	const files = readdirSync(dir, { withFileTypes: true })
		.filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".md") && !d.name.startsWith("."))
		.map((d) => d.name)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

	const texts = files.map((f) => readFileSync(join(dir, f), "utf8").replace(/\r\n/g, "\n"));
	const firstMes = texts[0] ?? "";
	const alternateGreetings = texts.slice(1);

	const groupDir = join(dir, WS_GREETINGS_GROUP_DIR);
	let groupOnlyGreetings: string[] = [];
	if (existsSync(groupDir)) {
		const gFiles = readdirSync(groupDir, { withFileTypes: true })
			.filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".md") && !d.name.startsWith("."))
			.map((d) => d.name)
			.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		groupOnlyGreetings = gFiles.map((f) => readFileSync(join(groupDir, f), "utf8").replace(/\r\n/g, "\n"));
	}
	return { firstMes, alternateGreetings, groupOnlyGreetings };
}

function readProfileSlots(workspaceDir: string): Record<ProfileSlotKey, string> {
	const dir = join(workspaceDir, WS_PROFILE_DIR);
	const out = {} as Record<ProfileSlotKey, string>;
	for (const [key, fileName] of Object.entries(PROFILE_SLOT_FILES) as Array<[ProfileSlotKey, string]>) {
		const p = join(dir, fileName);
		out[key] = existsSync(p) ? readFileSync(p, "utf8").replace(/\r\n/g, "\n") : "";
	}
	return out;
}

function readCardMetaJson(workspaceDir: string): WorkspaceCardJson {
	const p = join(workspaceDir, WS_CARD_FILE);
	if (!existsSync(p)) return { name: "未命名角色" };
	try {
		const parsed = readJsonFile(p) as Partial<WorkspaceCardJson>;
		return {
			...parsed,
			name: typeof parsed?.name === "string" && parsed.name.trim() ? parsed.name.trim() : "未命名角色",
		};
	} catch {
		return { name: "未命名角色" };
	}
}

function readCompatRaw(workspaceDir: string): WorkspaceCompatRaw {
	const p = join(workspaceDir, WS_META_DIR, WS_COMPAT_FILE);
	if (!existsSync(p)) {
		return { version: 1, layout: "v3-data", spec: "chara_card_v3", spec_version: "3.0" };
	}
	try {
		return readJsonFile(p) as WorkspaceCompatRaw;
	} catch {
		return { version: 1, layout: "v3-data", spec: "chara_card_v3", spec_version: "3.0" };
	}
}

/** 将工作区编译为完整 ST CharaCard JSON 对象（无损合并 compat.raw.json） */
export function buildCardJsonFromWorkspace(
	workspaceDir: string,
	opts?: Pick<PackWorkspaceOptions, "loreMode" | "targetSpec">,
): Record<string, unknown> {
	const card = readCardMetaJson(workspaceDir);
	const compat = readCompatRaw(workspaceDir);
	const profile = readProfileSlots(workspaceDir);
	const greetings = readGreetingsFromDir(workspaceDir);

	// 组装 extensions
	const extensions: Record<string, unknown> = {
		...(compat.extensionsExtra ? (structuredClone(compat.extensionsExtra) as Record<string, unknown>) : {}),
	};
	if (card.depth_prompt) extensions.depth_prompt = structuredClone(card.depth_prompt);
	if (card.talkativeness !== undefined) extensions.talkativeness = card.talkativeness;
	if (card.fav !== undefined) extensions.fav = card.fav;
	if (card.world !== undefined) extensions.world = card.world;

	const rawRegexes = readWorkspaceRawRegexScripts(workspaceDir);
	if (rawRegexes.length > 0) extensions.regex_scripts = rawRegexes;
	packScriptsToExtensions(join(workspaceDir, WS_SCRIPTS_DIR), extensions);

	// 组装 character_book
	const loreMode = opts?.loreMode ?? "card";
	let characterBook: Record<string, unknown> | undefined;
	if (loreMode === "card") {
		const cardLoreDir = join(workspaceDir, WS_LORE_DIR, WS_LORE_CARD_SUBDIR);
		if (existsSync(cardLoreDir)) {
			const { meta, docs } = readLoreBookDir(cardLoreDir);
			characterBook = packLoreBookToRaw(meta, docs, "v2-card");
		}
	} else if (loreMode === "all") {
		const books = listWorkspaceLoreBooks(workspaceDir);
		if (books.length > 0) {
			const primary = books.find((b) => b.folder === WS_LORE_CARD_SUBDIR) ?? books[0];
			const mergedDocs: LoreEntryDoc[] = [];
			let nextUid = 1;
			const usedUids = new Set<string>();
			for (const b of books) {
				for (const d of b.docs) {
					let uid = d.uid;
					if (usedUids.has(String(uid))) {
						while (usedUids.has(String(nextUid))) nextUid += 1;
						uid = nextUid++;
					}
					usedUids.add(String(uid));
					mergedDocs.push({ ...d, uid });
				}
			}
			characterBook = packLoreBookToRaw(primary.meta, mergedDocs, "v2-card");
		}
	}

	const dataBody: Record<string, unknown> = {
		...(compat.dataExtra ? (structuredClone(compat.dataExtra) as Record<string, unknown>) : {}),
		name: card.name,
		description: profile.description,
		personality: profile.personality,
		scenario: profile.scenario,
		first_mes: greetings.firstMes,
		mes_example: profile.mes_example,
		creator_notes: profile.creator_notes,
		system_prompt: profile.system_prompt,
		post_history_instructions: profile.post_history_instructions,
		alternate_greetings: greetings.alternateGreetings,
		tags: card.tags ? [...card.tags] : [],
		creator: card.creator ?? "",
		character_version: card.character_version ?? "",
		...(card.nickname !== undefined ? { nickname: card.nickname } : {}),
		...(card.creation_date !== undefined ? { creation_date: card.creation_date } : {}),
		...(card.modification_date !== undefined ? { modification_date: card.modification_date } : {}),
		...(card.creator_notes_multilingual
			? { creator_notes_multilingual: structuredClone(card.creator_notes_multilingual) }
			: {}),
		...(card.source ? { source: [...card.source] } : {}),
		...(card.assets ? { assets: structuredClone(card.assets) } : {}),
		...(greetings.groupOnlyGreetings.length > 0 ? { group_only_greetings: greetings.groupOnlyGreetings } : {}),
		...(characterBook ? { character_book: characterBook } : {}),
		extensions,
	};

	// 若原始卡是 V1 顶层平铺且未强制升 V2/V3，则按 V1 还原
	if (compat.layout === "v1-flat" && !opts?.targetSpec) {
		return {
			...(compat.topExtra ? (structuredClone(compat.topExtra) as Record<string, unknown>) : {}),
			...dataBody,
		};
	}

	const spec = opts?.targetSpec ?? card.spec ?? compat.spec ?? "chara_card_v3";
	const spec_version =
		opts?.targetSpec === "chara_card_v2"
			? "2.0"
			: opts?.targetSpec === "chara_card_v3"
				? "3.0"
				: card.spec_version ?? compat.spec_version ?? (spec === "chara_card_v3" ? "3.0" : "2.0");

	const out: Record<string, unknown> = {
		...(compat.topExtra ? (structuredClone(compat.topExtra) as Record<string, unknown>) : {}),
		spec,
		spec_version,
		data: dataBody,
	};

	// 若原包在顶层也镜像了 V1 字段，保持一致回填
	if (compat.mirroredTopFields?.length) {
		for (const field of compat.mirroredTopFields) {
			if (field === "creatorcomment") out.creatorcomment = profile.creator_notes;
			else if (field in dataBody) out[field] = structuredClone(dataBody[field]);
		}
	}
	return out;
}

/** 打包工作区为可导出/入库的 PNG 或 JSON Buffer */
export function packWorkspaceToCard(
	workspaceDir: string,
	opts: PackWorkspaceOptions,
): { buffer: Buffer; json: Record<string, unknown>; ext: ".png" | ".json" } {
	const json = buildCardJsonFromWorkspace(workspaceDir, opts);
	if (opts.format === "json") {
		return {
			buffer: Buffer.from(`${JSON.stringify(json, null, "\t")}\n`, "utf8"),
			json,
			ext: ".json",
		};
	}

	let coverBuf: Buffer | undefined = opts.coverPngOverride;
	if (!coverBuf) {
		const coverPath = join(workspaceDir, WS_COVER_FILE);
		if (existsSync(coverPath)) {
			const b = readFileSync(coverPath);
			if (b.length >= 8 && b.subarray(0, 8).equals(PNG_SIGNATURE)) {
				coverBuf = b;
			}
		}
	}
	if (!coverBuf) coverBuf = FALLBACK_1X1_PNG;

	const syncBothChunks = json.spec === "chara_card_v3";
	const buffer = writeCardJsonToPng(coverBuf, json, { syncBothChunks });
	return { buffer, json, ext: ".png" };
}

/* ---------------- 直读投影：工作区明文目录 → 引擎/预览运行态数据 ---------------- */

export interface WorkspaceRuntimeCardData {
	card: CharacterCard;
	cardMeta: WorkspaceCardJson;
	loreEntries: LorebookEntry[];
	rawRegexScripts: Record<string, unknown>[];
	displayRules: DisplayRule[];
	promptRules: DisplayRule[];
	authorScripts: AuthorScript[];
	scriptVariables: Record<string, unknown>;
	greetings: string[];
	initVariables: Record<string, unknown>;
}

/** 直接从工作区 scripts/ 读取运行时 AuthorScript[] 与预置脚本变量 */
export function readWorkspaceAuthorScripts(workspaceDir: string): {
	scripts: AuthorScript[];
	variables: Record<string, unknown>;
} {
	const scriptsDir = join(workspaceDir, WS_SCRIPTS_DIR);
	const manifestPath = join(scriptsDir, WS_SCRIPTS_MANIFEST_FILE);
	let manifest: ScriptManifest | null = null;
	if (existsSync(manifestPath)) {
		try {
			manifest = readJsonFile(manifestPath) as ScriptManifest;
		} catch {
			manifest = null;
		}
	}
	const diskJsFiles = existsSync(scriptsDir)
		? readdirSync(scriptsDir, { withFileTypes: true })
				.filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".js") && !d.name.startsWith("."))
				.map((d) => d.name)
				.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		: [];

	const items: ScriptManifestItem[] = manifest ? [...manifest.scripts] : [];
	const listed = new Set(items.map((x) => x.file));
	for (const f of diskJsFiles) {
		if (listed.has(f)) continue;
		const stem = f.replace(/\.js$/i, "");
		items.push({ id: stem, name: stem, file: f, enabled: true });
	}

	const scripts: AuthorScript[] = [];
	const scriptsRoot = resolve(scriptsDir);
	for (const item of items) {
		if (item.enabled === false) continue;
		if (item.folderPath?.some((f) => f.enabled === false)) continue;
		const abs = resolve(scriptsDir, item.file);
		if (!insidePath(scriptsRoot, abs) || !existsSync(abs)) continue;
		const content = readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
		if (!content.trim()) continue;
		scripts.push({
			id: item.id,
			name: item.name,
			content,
			source: "card",
			...(item.info ? { info: item.info } : {}),
			...(item.data ? { data: structuredClone(item.data) } : {}),
			...(item.button ? { button: structuredClone(item.button) } : {}),
		});
	}
	return {
		scripts,
		variables: manifest?.variables ? structuredClone(manifest.variables) : {},
	};
}

/**
 * 舞台引擎与实时预览直读工作区明文目录（完全不碰 PNG 二进制）。
 */
export function readWorkspaceCardData(
	workspaceDir: string,
	userName = "用户",
): WorkspaceRuntimeCardData {
	const cardMeta = readCardMetaJson(workspaceDir);
	const profile = readProfileSlots(workspaceDir);
	const { firstMes, alternateGreetings } = readGreetingsFromDir(workspaceDir);
	const loreEntries = loadWorkspaceLoreEntries(workspaceDir);
	const cardBookDir = join(workspaceDir, WS_LORE_DIR, WS_LORE_CARD_SUBDIR);
	const cardBookEntries = existsSync(cardBookDir)
		? listWorkspaceLoreBooks(workspaceDir)
				.filter((b) => b.folder === WS_LORE_CARD_SUBDIR)
				.flatMap((b) => loadWorkspaceLoreEntriesForBook(b.docs, b.meta.name))
		: [];

	const card: CharacterCard = {
		name: cardMeta.name,
		description: profile.description,
		personality: profile.personality,
		scenario: profile.scenario,
		firstMes,
		mesExample: profile.mes_example,
		systemPrompt: profile.system_prompt,
		postHistoryInstructions: profile.post_history_instructions,
		creatorNotes: profile.creator_notes,
		alternateGreetings,
		tags: cardMeta.tags ? [...cardMeta.tags] : [],
		book: cardBookEntries,
	};

	const rawRegexScripts = readWorkspaceRawRegexScripts(workspaceDir);
	const disp = displayRules(rawRegexScripts).map((r) => ({ ...r, origin: "card" as const }));
	const prmpt = promptRules(rawRegexScripts).map((r) => ({ ...r, origin: "card" as const }));
	const { scripts: authorScripts, variables: scriptVariables } = readWorkspaceAuthorScripts(workspaceDir);

	// 严格遵循 findInitVar ?? findSchemaDefaults 优先级并执行 {{user}}/{{char}} 宏替换
	const seeded = seedMvuIfNeeded({}, loreEntries, userName, card.name, authorScripts);
	const initVariables = seeded.mvu ?? {};

	return {
		card,
		cardMeta,
		loreEntries,
		rawRegexScripts,
		displayRules: disp,
		promptRules: prmpt,
		authorScripts,
		scriptVariables,
		greetings: [firstMes, ...alternateGreetings],
		initVariables,
	};
}

function loadWorkspaceLoreEntriesForBook(docs: LoreEntryDoc[], bookName: string): LorebookEntry[] {
	return docs.map((d) => loreDocToRuntimeEntry(d, bookName));
}

/** 直接从工作区目录组装前端皮肤快照（与 buildCardFrontSnapshot 同构） */
export function buildWorkspaceFrontSnapshot(
	workspaceDir: string,
	opts: { enabled: boolean; userName: string },
): CardFrontSnapshot {
	const data = readWorkspaceCardData(workspaceDir, opts.userName);
	return {
		enabled: opts.enabled,
		hasSkin: data.displayRules.length > 0,
		rules: data.displayRules,
		charName: data.card.name,
		userName: opts.userName,
		scripts: [...data.authorScripts],
	};
}

/** 用于测试与导入的辅助：直接复制任意图片为 cover.png（若为 PNG 则剥离 card chunk） */
export function setWorkspaceCover(workspaceDir: string, imgBuf: Buffer): void {
	const isPng = imgBuf.length >= 8 && imgBuf.subarray(0, 8).equals(PNG_SIGNATURE);
	writeFileSync(join(workspaceDir, WS_COVER_FILE), isPng ? stripCardChunksFromPng(imgBuf) : imgBuf);
}
