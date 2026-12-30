/**
 * Agent 自建面板（PLAN-PHASE4 柱 2）：agent 按剧情需要现场发明的元信息面板
 * （地图、装备库、线索板……），kind 三档 markdown / svg / html。
 * D10 合规：面板是舞台美术/元信息层，绝不承载剧情正文。
 *
 * 持久化与 rp-state 同构：.rp-artifacts/<sessionId>.json 只是最新位置的缓存，
 * 真身是会话树里的 rp-panels 快照——随剧情分支走（rewind 后面板同步回退）。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { getUiLocale } from "./i18n/index.ts";
import { readJsonFile } from "./jsonio.ts";
import { formatMvuTree } from "./mvu.ts";
import { insidePath } from "./paths.ts";
import { WS_META_DIR, WS_PANELS_ARCHIVED_DIR, WS_PANELS_DIR, WS_PANELS_FILE, WS_PANELS_META_FILE, WS_STATE_DIR } from "./workspace-types.ts";

// 模板填充是纯函数、前端也要用，独立成模块（本文件带 node:fs，进不了浏览器 bundle）
export { fillPanelTemplate } from "./panelTemplate.ts";

function isSafePanelFileName(fileName: string): boolean {
	if (!fileName || typeof fileName !== "string") return false;
	if (fileName.includes("/") || fileName.includes("\\") || fileName.includes("\0") || fileName === "." || fileName === "..") {
		return false;
	}
	return true;
}

export type PanelKind = "markdown" | "svg" | "html";
const PANEL_KINDS: readonly PanelKind[] = ["markdown", "svg", "html"];

export interface RpPanel {
	/** 稳定名（页签标题，同名写入即更新） */
	name: string;
	kind: PanelKind;
	content: string;
	updatedAt: number;
	/** 已归档（panel_close）：不出现在前端页签；盘上保留，同名重写即重开 */
	archived?: boolean;
	/** V3 工作区内的相对文件路径（如 "panels/地图.svg"），便于前端一键跳转编辑源码 */
	file?: string;
}

/** name → panel；插入序即页签序（JSON 往返保序） */
export type PanelMap = Record<string, RpPanel>;

/** 软上限（2026-07-10 用户定调）：超过时工具返回值提醒 agent 收拾——是纪律不是门禁，不硬拦 */
export const PANEL_SOFT_LIMIT = 6;
/** 单面板内容上限（字符）：SVG 地图/HTML 面板绰绰有余，防失控巨帧 */
export const PANEL_MAX_CHARS = 120_000;

export function loadPanels(file: string): PanelMap {
	try {
		const raw = readJsonFile(file);
		return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as PanelMap) : {};
	} catch {
		return {};
	}
}

export function savePanels(file: string, panels: PanelMap): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(panels, null, 2), "utf8");
}

/** 未归档面板（页签展示序） */
export function activePanels(panels: PanelMap): RpPanel[] {
	return Object.values(panels).filter((p) => !p.archived);
}

type PanelWriteResult =
	| {
			ok: true;
			panels: PanelMap;
			/** created=新建；reopened=归档面板被同名重写唤回 */
			created: boolean;
			reopened: boolean;
			activeCount: number;
			/** 活跃面板超软上限：调用方把提醒并入工具返回文本 */
			overLimit: boolean;
	  }
	| { ok: false; error: string };

export function writePanel(
	panels: PanelMap,
	input: { name: string; kind: string; content: string },
): PanelWriteResult {
	const en = getUiLocale() === "en";
	const name = input.name.trim();
	if (!name) return { ok: false, error: en ? "Panel name cannot be empty" : "面板名不能为空" };
	if (!PANEL_KINDS.includes(input.kind as PanelKind)) {
		return {
			ok: false,
			error: en
				? `kind must be one of ${PANEL_KINDS.join(" / ")}, received "${input.kind}"`
				: `kind 必须是 ${PANEL_KINDS.join(" / ")} 之一，收到「${input.kind}」`,
		};
	}
	const content = input.content;
	if (!content.trim()) {
		return {
			ok: false,
			error: en ? "content cannot be empty (use panel_close to archive a panel)" : "content 不能为空（收起面板请用 panel_close）",
		};
	}
	if (content.length > PANEL_MAX_CHARS) {
		return {
			ok: false,
			error: en
				? `content is too large (${content.length} chars, limit ${PANEL_MAX_CHARS}); please trim it`
				: `content 过大（${content.length} 字符，上限 ${PANEL_MAX_CHARS}），请精简`,
		};
	}
	const prev = panels[name];
	const next: PanelMap = {
		...panels,
		[name]: { name, kind: input.kind as PanelKind, content, updatedAt: Date.now() },
	};
	const activeCount = activePanels(next).length;
	return {
		ok: true,
		panels: next,
		created: !prev,
		reopened: prev?.archived === true,
		activeCount,
		overLimit: activeCount > PANEL_SOFT_LIMIT,
	};
}

type PanelCloseResult = { ok: true; panels: PanelMap } | { ok: false; error: string };

export function closePanel(panels: PanelMap, rawName: string): PanelCloseResult {
	const en = getUiLocale() === "en";
	const name = rawName.trim();
	const prev = panels[name];
	if (!prev) {
		const known = activePanels(panels).map((p) => p.name);
		return {
			ok: false,
			error: en
				? `No panel named "${name}"${known.length ? ` (existing: ${known.join(", ")})` : ""}`
				: `没有名为「${name}」的面板${known.length ? `（现有：${known.join("、")}）` : ""}`,
		};
	}
	if (prev.archived) {
		return { ok: false, error: en ? `Panel "${name}" is already archived` : `面板「${name}」已是归档状态` };
	}
	return { ok: true, panels: { ...panels, [name]: { ...prev, archived: true, updatedAt: Date.now() } } };
}

/** 末端注入用的一行活跃面板速览；无活跃面板返回 null */
export function formatPanelIndex(panels: PanelMap): string | null {
	const active = activePanels(panels);
	if (active.length === 0) return null;
	return active.map((p) => `${p.name}(${p.kind})`).join(getUiLocale() === "en" ? ", " : "、");
}

/** 单面板注入正文上限（字符）；超长截断并提示 panel_read */
const PANEL_INJECT_MAX_PER = 8_000;
/** 全部活跃面板注入总上限 */
const PANEL_INJECT_MAX_TOTAL = 24_000;

/**
 * 末端注入用的活跃面板快照。
 *
 * **有数据的面板喂数据，没数据的照旧喂内容。** 面板拆成两层之后（外观在这儿、数据在
 * `WorldState.panelData`），注入侧要的是事实不是标签——实测 agent 写的 HTML 面板动辄
 * 四千字，每拍把整份标签原样喂给模型，它要的却只是里面那几十个字。markdown 面板没有
 * 这个问题（内容本身就是事实），故不带数据的面板逐字保持旧行为。
 *
 * 超长按面板/总量截断，完整内容仍可用 panel_read。
 */
export function formatPanelSnapshot(
	panels: PanelMap,
	opts?: { maxPerPanel?: number; maxTotal?: number; data?: Record<string, Record<string, unknown>>; v3Compact?: boolean },
): string | null {
	const maxPer = opts?.maxPerPanel ?? PANEL_INJECT_MAX_PER;
	const maxTotal = opts?.maxTotal ?? PANEL_INJECT_MAX_TOTAL;
	const active = activePanels(panels);
	if (active.length === 0) return null;

	const en = getUiLocale() === "en";
	const parts: string[] = [];
	let used = 0;
	for (const p of active) {
		const tree = opts?.data?.[p.name];
		const hasData = tree && typeof tree === "object" && Object.keys(tree).length > 0;
		if (opts?.v3Compact && !hasData && (p.kind === "html" || p.kind === "svg")) {
			const loc = p.file ? `\`${p.file}\`` : `\`panels/\``;
			const block = en
				? `### ${p.name} (${p.kind} template at ${loc}; inspect with \`read\` if needed)`
				: `### ${p.name}（${p.kind} 模板位于 ${loc}，如需查看源码可用 \`read\` 读取）`;
			if (used + block.length > maxTotal) break;
			parts.push(block);
			used += block.length;
			continue;
		}
		let body = hasData ? formatMvuTree(tree) : p.content;
		let clipped = false;
		const effectiveMaxPer = opts?.v3Compact && !hasData ? Math.min(maxPer, 1200) : maxPer;
		if (body.length > effectiveMaxPer) {
			body = en
				? `${body.slice(0, effectiveMaxPer)}\n…(truncated; ${p.file ? `read \`${p.file}\`` : "use panel_read"} for full content)`
				: `${body.slice(0, effectiveMaxPer)}\n…（已截断，完整内容${p.file ? `可读取 \`${p.file}\`` : "用 panel_read 查看"}）`;
			clipped = true;
		}
		const head = en
			? `### ${p.name} (${hasData ? "current data" : p.kind}${clipped ? ", truncated" : ""})`
			: `### ${p.name}（${hasData ? "当前数据" : p.kind}${clipped ? "，截断" : ""}）`;
		const block = `${head}\n${body}`;
		if (used + block.length > maxTotal) {
			parts.push(
				en
					? `### ${p.name} (${p.kind})\n…(injection budget reached; ${p.file ? `read \`${p.file}\`` : "use panel_read"} for full content)`
					: `### ${p.name}（${p.kind}）\n…（注入篇幅已满，${p.file ? `可读取 \`${p.file}\`` : "用 panel_read 查看全文"}）`,
			);
			break;
		}
		parts.push(block);
		used += block.length;
	}
	return parts.join("\n\n");
}

// ---------------- V3 工作区自定义面板明文文件层（<ws>/panels/*.{html,svg,md}） ----------------

interface PanelMetaEntry {
	name: string;
	fileName: string;
	kind: PanelKind;
	archived?: boolean;
	updatedAt: number;
}

interface PanelsMetaFile {
	version: 1;
	order: string[];
	entries: Record<string, PanelMetaEntry>;
}

const WINDOWS_RESERVED_STEM = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function panelExtOf(kind: PanelKind): string {
	if (kind === "html") return ".html";
	if (kind === "svg") return ".svg";
	return ".md";
}

function panelKindFromExt(ext: string): PanelKind | null {
	const lower = ext.toLowerCase();
	if (lower === ".html" || lower === ".htm") return "html";
	if (lower === ".svg") return "svg";
	if (lower === ".md" || lower === ".markdown") return "markdown";
	return null;
}

function safePanelStem(name: string, usedLowerStems: Set<string>): string {
	let stem = name
		.trim()
		.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
		.replace(/\s+/g, " ")
		.replace(/^[.\s]+|[.\s]+$/g, "")
		.slice(0, 64);
	if (!stem || WINDOWS_RESERVED_STEM.test(stem)) {
		stem = `panel_${stem || "item"}`;
	}
	let candidate = stem;
	let idx = 2;
	while (usedLowerStems.has(candidate.toLowerCase())) {
		candidate = `${stem}_${idx}`;
		idx += 1;
	}
	usedLowerStems.add(candidate.toLowerCase());
	return candidate;
}

function workspacePanelsDir(wsDir: string): string {
	return join(wsDir, WS_PANELS_DIR);
}

function workspacePanelsMetaPath(wsDir: string): string {
	return join(wsDir, WS_META_DIR, WS_STATE_DIR, WS_PANELS_META_FILE);
}

function workspacePanelsArchivedDir(wsDir: string): string {
	return join(wsDir, WS_META_DIR, WS_STATE_DIR, WS_PANELS_ARCHIVED_DIR);
}

function readPanelsMeta(wsDir: string): PanelsMetaFile {
	const p = workspacePanelsMetaPath(wsDir);
	if (!existsSync(p)) return { version: 1, order: [], entries: {} };
	try {
		const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<PanelsMetaFile>;
		return {
			version: 1,
			order: Array.isArray(raw.order) ? raw.order.filter((x): x is string => typeof x === "string") : [],
			entries: raw.entries && typeof raw.entries === "object" ? (raw.entries as Record<string, PanelMetaEntry>) : {},
		};
	} catch {
		return { version: 1, order: [], entries: {} };
	}
}

function writePanelsMeta(wsDir: string, meta: PanelsMetaFile): void {
	const p = workspacePanelsMetaPath(wsDir);
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
}

function removeFileSafe(abs: string): void {
	try {
		if (existsSync(abs)) unlinkSync(abs);
	} catch {
		/* ignore */
	}
}

/** 首次读取 V3 工作区 panels/ 若目录与 meta 均不存在且旧 panels.json 非空，则一次性无损懒迁移（保留旧文件不动） */
function migrateLegacyPanelsIfNeeded(wsDir: string, legacyPanelsFile?: string): void {
	const panelsDir = workspacePanelsDir(wsDir);
	const metaPath = workspacePanelsMetaPath(wsDir);
	if (existsSync(panelsDir) || existsSync(metaPath)) return;
	const candidates = [
		...(legacyPanelsFile ? [legacyPanelsFile] : []),
		join(wsDir, WS_META_DIR, WS_STATE_DIR, WS_PANELS_FILE),
	];
	let legacy: PanelMap | null = null;
	for (const file of candidates) {
		if (!file || !existsSync(file)) continue;
		const parsed = loadPanels(file);
		if (Object.keys(parsed).length > 0) {
			legacy = parsed;
			break;
		}
	}
	if (!legacy) return;
	const meta: PanelsMetaFile = { version: 1, order: [], entries: {} };
	const usedLowerStems = new Set<string>();
	for (const [key, item] of Object.entries(legacy)) {
		if (!item || typeof item.content !== "string") continue;
		const name = (item.name || key).trim();
		if (!name) continue;
		const kind: PanelKind = PANEL_KINDS.includes(item.kind) ? item.kind : "markdown";
		const stem = safePanelStem(name, usedLowerStems);
		const fileName = `${stem}${panelExtOf(kind)}`;
		const targetDir = item.archived ? workspacePanelsArchivedDir(wsDir) : panelsDir;
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(join(targetDir, fileName), item.content, "utf8");
		meta.order.push(name);
		meta.entries[name] = {
			name,
			fileName,
			kind,
			...(item.archived ? { archived: true } : {}),
			updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
		};
	}
	if (meta.order.length > 0) {
		writePanelsMeta(wsDir, meta);
	}
}

/** 从 V3 工作区 `<ws>/panels/` + `.liyuan/state/panels.meta.json` 读取全部面板（含用户/Agent 手建的新文件） */
export function loadWorkspacePanels(wsDir: string, opts?: { legacyPanelsFile?: string }): PanelMap {
	migrateLegacyPanelsIfNeeded(wsDir, opts?.legacyPanelsFile);
	const panelsDir = workspacePanelsDir(wsDir);
	const archivedDir = workspacePanelsArchivedDir(wsDir);
	const meta = readPanelsMeta(wsDir);
	const out: PanelMap = {};
	const claimedFilesLower = new Set<string>();

	const orderedNames = [
		...meta.order,
		...Object.keys(meta.entries).filter((k) => !meta.order.includes(k)),
	];

	for (const name of orderedNames) {
		const entry = meta.entries[name];
		if (!entry) continue;
		if (entry.archived) {
			const archAbs = join(archivedDir, entry.fileName);
			let content = "";
			let updatedAt = entry.updatedAt;
			if (existsSync(archAbs)) {
				try {
					content = readFileSync(archAbs, "utf8");
					updatedAt = Math.trunc(statSync(archAbs).mtimeMs) || updatedAt;
				} catch {
					/* ignore */
				}
			}
			out[name] = {
				name,
				kind: entry.kind,
				content,
				updatedAt,
				archived: true,
			};
			continue;
		}
		if (!isSafePanelFileName(entry.fileName)) continue;
		const activeAbs = resolve(panelsDir, entry.fileName);
		if (!insidePath(resolve(panelsDir), activeAbs) || !existsSync(activeAbs)) continue;
		try {
			const content = readFileSync(activeAbs, "utf8");
			const updatedAt = Math.trunc(statSync(activeAbs).mtimeMs) || entry.updatedAt;
			claimedFilesLower.add(entry.fileName.toLowerCase());
			out[name] = {
				name,
				kind: panelKindFromExt(extname(entry.fileName)) ?? entry.kind,
				content,
				updatedAt,
				file: `${WS_PANELS_DIR}/${entry.fileName}`,
			};
		} catch {
			/* ignore unreadable */
		}
	}

	// 收编用户或 Agent 直接在 <ws>/panels/ 下新建的 .html/.svg/.md 文件
	if (existsSync(panelsDir)) {
		let fileNames: string[] = [];
		try {
			fileNames = readdirSync(panelsDir, { withFileTypes: true })
				.filter((d) => d.isFile())
				.map((d) => d.name)
				.sort((a, b) => a.localeCompare(b));
		} catch {
			fileNames = [];
		}
		for (const fileName of fileNames) {
			if (claimedFilesLower.has(fileName.toLowerCase())) continue;
			const kind = panelKindFromExt(extname(fileName));
			if (!kind) continue;
			const abs = join(panelsDir, fileName);
			try {
				const content = readFileSync(abs, "utf8");
				const updatedAt = Math.trunc(statSync(abs).mtimeMs) || Date.now();
				const baseName = basename(fileName, extname(fileName));
				let displayName = baseName;
				let suffix = 2;
				while (out[displayName]) {
					displayName = `${baseName} (${suffix})`;
					suffix += 1;
				}
				out[displayName] = {
					name: displayName,
					kind,
					content,
					updatedAt,
					file: `${WS_PANELS_DIR}/${fileName}`,
				};
			} catch {
				/* ignore */
			}
		}
	}

	return out;
}

/** 写入或更新 V3 工作区自定义面板模板文件（自动处理安全文件名、换 kind 删旧后缀与归档重开） */
export function writeWorkspacePanel(
	wsDir: string,
	input: { name: string; kind: string; content: string },
	opts?: { legacyPanelsFile?: string },
): PanelWriteResult {
	const current = loadWorkspacePanels(wsDir, opts);
	const checked = writePanel(current, input);
	if (!checked.ok) return checked;

	const name = input.name.trim();
	const kind = input.kind as PanelKind;
	const panelsDir = workspacePanelsDir(wsDir);
	const archivedDir = workspacePanelsArchivedDir(wsDir);
	mkdirSync(panelsDir, { recursive: true });

	const meta = readPanelsMeta(wsDir);
	const prevMeta = meta.entries[name];
	const existingActiveFile = current[name]?.file ? basename(current[name]!.file!) : undefined;

	let stem: string;
	if (prevMeta?.fileName) {
		stem = basename(prevMeta.fileName, extname(prevMeta.fileName));
	} else if (existingActiveFile) {
		stem = basename(existingActiveFile, extname(existingActiveFile));
	} else {
		const usedLowerStems = new Set<string>();
		for (const e of Object.values(meta.entries)) {
			usedLowerStems.add(basename(e.fileName, extname(e.fileName)).toLowerCase());
		}
		if (existsSync(panelsDir)) {
			for (const f of readdirSync(panelsDir)) {
				usedLowerStems.add(basename(f, extname(f)).toLowerCase());
			}
		}
		stem = safePanelStem(name, usedLowerStems);
	}

	const nextFileName = `${stem}${panelExtOf(kind)}`;
	// 换 kind 导致扩展名变化或从归档重开时，清理旧文件防止双页签
	if (prevMeta?.fileName && isSafePanelFileName(prevMeta.fileName) && prevMeta.fileName.toLowerCase() !== nextFileName.toLowerCase()) {
		const oldActive = resolve(panelsDir, prevMeta.fileName);
		if (insidePath(resolve(panelsDir), oldActive)) removeFileSafe(oldActive);
		const oldArchived = resolve(archivedDir, prevMeta.fileName);
		if (insidePath(resolve(archivedDir), oldArchived)) removeFileSafe(oldArchived);
	}
	if (existingActiveFile && isSafePanelFileName(existingActiveFile) && existingActiveFile.toLowerCase() !== nextFileName.toLowerCase()) {
		const oldActive = resolve(panelsDir, existingActiveFile);
		if (insidePath(resolve(panelsDir), oldActive)) removeFileSafe(oldActive);
	}
	removeFileSafe(resolve(archivedDir, nextFileName));

	writeFileSync(join(panelsDir, nextFileName), input.content, "utf8");
	const now = Date.now();
	if (!meta.order.includes(name)) meta.order.push(name);
	meta.entries[name] = {
		name,
		fileName: nextFileName,
		kind,
		updatedAt: now,
	};
	writePanelsMeta(wsDir, meta);

	const nextPanels = loadWorkspacePanels(wsDir, opts);
	const activeCount = activePanels(nextPanels).length;
	return {
		ok: true,
		panels: nextPanels,
		created: checked.created,
		reopened: checked.reopened,
		activeCount,
		overLimit: activeCount > PANEL_SOFT_LIMIT,
	};
}

/** 归档（关闭）V3 工作区自定义面板：移出 panels/ 至 .liyuan/state/panels-archived/ 保持目录清爽 */
export function closeWorkspacePanel(
	wsDir: string,
	rawName: string,
	opts?: { legacyPanelsFile?: string },
): PanelCloseResult {
	const current = loadWorkspacePanels(wsDir, opts);
	const checked = closePanel(current, rawName);
	if (!checked.ok) return checked;

	const name = rawName.trim();
	const prev = current[name]!;
	const panelsDir = workspacePanelsDir(wsDir);
	const archivedDir = workspacePanelsArchivedDir(wsDir);
	const meta = readPanelsMeta(wsDir);
	const rawMetaFile = meta.entries[name]?.fileName;
	const fileName =
		(rawMetaFile && isSafePanelFileName(rawMetaFile) ? rawMetaFile : undefined) ??
		(prev.file ? basename(prev.file) : `${safePanelStem(name, new Set())}${panelExtOf(prev.kind)}`);

	const srcAbs = resolve(panelsDir, fileName);
	mkdirSync(archivedDir, { recursive: true });
	const dstAbs = resolve(archivedDir, fileName);
	if (!insidePath(resolve(panelsDir), srcAbs) || !insidePath(resolve(archivedDir), dstAbs)) {
		return { ok: false, error: `非法面板文件名：${fileName}` };
	}
	if (existsSync(srcAbs)) {
		copyFileSync(srcAbs, dstAbs);
		removeFileSafe(srcAbs);
	} else {
		writeFileSync(dstAbs, prev.content, "utf8");
	}
	if (!meta.order.includes(name)) meta.order.push(name);
	meta.entries[name] = {
		name,
		fileName,
		kind: prev.kind,
		archived: true,
		updatedAt: Date.now(),
	};
	writePanelsMeta(wsDir, meta);

	return { ok: true, panels: loadWorkspacePanels(wsDir, opts) };
}
