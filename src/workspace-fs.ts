/**
 * 真实文件管理器后端原语（供 REST /api/fs/* 与 CLI / 单元测试共用）。
 *
 * 覆盖三类安全作用域：
 * - `card`：角色卡工作空间 `cards/<folder>/`（仅排除由项目树独立展示的 扮演对话/写作对话/对话 根容器）
 * - `chat`：子项目工作空间 `cards/<folder>/{扮演对话|写作对话|对话}/<chatId>/`（1:1 真实展示项目文件夹全部文件与目录，含 正文/、记忆/、会话/、助手/、历史/、世界状态.json、世界线.json、面板.json 等）
 * - `uploads`：全局资料库（聚合 `.liyuan-uploads/` 与 `.liyuan-media/`）
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, closeSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";

import {
	CARD_CONFIG_FILE,
	CARD_OVERLAY_FILE,
	CHAT_DOCS_MEMORY_DIR,
	CHAT_HISTORY_DIR,
	CHAT_MEMORY_DIR,
	CHAT_MEMORY_INDEX_FILE,
	CHAT_META_FILE,
	CHAT_PANELS_FILE,
	CHAT_SESSIONS_DIR,
	CHAT_STATE_FILE,
	CHAT_STORY_DIR,
	CHAT_SUMMARY_FILE,
	CHAT_WORLDLINE_FILE,
	DIRS,
	chatDirOf,
	dir,
	insidePath,
	isChatsRootDirName,
	resolveExistingChatDir,
} from "./paths.ts";
import {
	listChats,
	reconcileChatMemoryIndex,
	resolveCardSpace,
	type ChatInfo,
} from "./cardspace.ts";
import { resolveWorkspace } from "./workspace.ts";
import {
	LIBRARY_CARDS_DIR,
	LIBRARY_LOREBOOKS_DIR,
	WS_AGENTS_FILE,
	WS_APPEND_SYSTEM_FILE,
	WS_CARD_FILE,
	WS_COVER_FILE,
	WS_GREETINGS_DIR,
	WS_LORE_DIR,
	WS_MEMORY_DIR,
	WS_MEMORY_INDEX_FILE,
	WS_META_DIR,
	WS_PANELS_DIR,
	WS_PRESET_DIR,
	WS_PROFILE_DIR,
	WS_SCRIPTS_DIR,
	WS_SKILLS_DIR,
	WS_STORY_DIR,
	WS_UI_DIR,
} from "./workspace-types.ts";

export type FsFileCategory = "directory" | "markdown" | "text" | "image" | "video" | "audio" | "other";

export interface FsTreeNode {
	name: string;
	/** 相对当前 scope 根的正斜杠路径 */
	relPath: string;
	/** 相对梨园数据根的真实正斜杠路径（模型 read/ls 与用户复制相对路径统一使用此路径） */
	diskPath?: string;
	kind: "file" | "directory";
	category: FsFileCategory;
	sizeBytes?: number;
	mtimeMs: number;
	/** 是否为常驻热注入核心文档（如 AGENTS.md / APPEND_SYSTEM.md / MEMORY.md / 前情提要.md） */
	hotInject?: boolean;
	/** 是否为受保护的核心文件/目录（不可删除或重命名） */
	protected?: boolean;
	children?: FsTreeNode[];
}

export type FsScope =
	| { kind: "workspace"; workspace: string }
	| { kind: "library"; lib: "cards" | "lorebooks" | "presets" | "skills" }
	| { kind: "card"; card: string }
	| { kind: "chat"; card: string; chatId: string }
	| { kind: "uploads" };

export interface QuickSessionMeta {
	path: string;
	fileName: string;
	name?: string;
	firstMessage?: string;
	modified: number;
	sizeBytes: number;
}

export interface ExplorerChatEntry {
	id: string;
	name: string;
	mode: "rp" | "agent";
	modified: number;
	createdAt: string;
	sessionCount: number;
	sessions: QuickSessionMeta[];
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".ico", ".avif"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".m4v"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".opus", ".aac", ".flac"]);
const MARKDOWN_EXTS = new Set([".md", ".markdown"]);
const TEXT_EXTS = new Set([
	".txt",
	".json",
	".jsonl",
	".yaml",
	".yml",
	".toml",
	".srt",
	".vtt",
	".csv",
	".tsv",
	".xml",
	".html",
	".htm",
	".css",
	".js",
	".mjs",
	".cjs",
	".ts",
	".tsx",
	".jsx",
	".py",
	".sh",
	".ps1",
	".bat",
	".ini",
	".cfg",
	".log",
	".ejs",
]);

export const UPLOADS_ROOT_UPLOADS = "uploads";
export const UPLOADS_ROOT_MEDIA = "media";

const HOT_INJECT_CHAT_PATHS = new Set([
	CHAT_SUMMARY_FILE,
	`${CHAT_DOCS_MEMORY_DIR}/${CHAT_MEMORY_INDEX_FILE}`,
]);

const CHAT_ROOT_PRIORITY = new Map<string, number>([
	[CHAT_STORY_DIR, 0],
	[CHAT_DOCS_MEMORY_DIR, 1],
	[CHAT_SUMMARY_FILE, 2],
	["APPEND_SYSTEM.md", 3],
]);

const WORKSPACE_ROOT_PRIORITY = new Map<string, number>([
	[WS_COVER_FILE, 0],
	[WS_CARD_FILE, 1],
	[WS_AGENTS_FILE, 2],
	[WS_APPEND_SYSTEM_FILE, 3],
	[WS_PRESET_DIR, 4],
	[WS_PROFILE_DIR, 5],
	[WS_GREETINGS_DIR, 6],
	[WS_LORE_DIR, 7],
	[WS_PANELS_DIR, 8],
	[WS_UI_DIR, 9],
	[WS_SCRIPTS_DIR, 10],
	[WS_MEMORY_DIR, 11],
	[WS_STORY_DIR, 12],
	[WS_SKILLS_DIR, 13],
]);

const HOT_INJECT_WORKSPACE_PATHS = new Set([
	`${WS_MEMORY_DIR}/${WS_MEMORY_INDEX_FILE}`,
]);

const PROTECTED_WORKSPACE_ROOT_FILES = new Set([WS_CARD_FILE]);

const CARD_ROOT_PRIORITY = new Map<string, number>([
	["AGENTS.md", 0],
	["APPEND_SYSTEM.md", 1],
	["补充设定集.json", 2],
	["创作", 3],
	["技能", 4],
]);

const MAX_READ_BYTES = 512 * 1024;
const MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".avif": "image/avif",
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".mkv": "video/x-matroska",
	".m4v": "video/mp4",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".ogg": "audio/ogg",
	".opus": "audio/opus",
	".aac": "audio/aac",
	".flac": "audio/flac",
	".pdf": "application/pdf",
	".json": "application/json; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".html": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
};

export function classifyFsCategory(fileName: string): Exclude<FsFileCategory, "directory"> {
	const ext = extname(fileName).toLowerCase();
	if (MARKDOWN_EXTS.has(ext)) return "markdown";
	if (IMAGE_EXTS.has(ext)) return "image";
	if (VIDEO_EXTS.has(ext)) return "video";
	if (AUDIO_EXTS.has(ext)) return "audio";
	if (TEXT_EXTS.has(ext)) return "text";
	return "other";
}

export function mimeTypeOfFile(fileName: string): string {
	return MIME_BY_EXT[extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

function normalizeRelPath(raw: string): string {
	return raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
}

function assertValidSegments(rel: string): string[] {
	if (!rel) return [];
	const segs = rel.split("/").filter(Boolean);
	for (const seg of segs) {
		if (seg === "." || seg === ".." || seg.includes("\0") || /[<>:"|?*]/.test(seg)) {
			throw new Error(`非法路径段：${seg}`);
		}
	}
	return segs;
}

/** 校验目标（或其最近已存在祖先目录）的真实物理路径仍在 rootAbs 内，防止工作区内软链穿透 */
function insideRealPath(rootAbs: string, targetAbs: string): boolean {
	try {
		const rootReal = existsSync(rootAbs) ? realpathSync(rootAbs) : resolve(rootAbs);
		let probe = resolve(targetAbs);
		while (!existsSync(probe)) {
			const parent = dirname(probe);
			if (parent === probe) break;
			probe = parent;
		}
		const targetReal = existsSync(probe) ? realpathSync(probe) : probe;
		return insidePath(rootReal, targetReal);
	} catch {
		return false;
	}
}

export function isHiddenInFsScope(scope: FsScope, relPath: string): boolean {
	const norm = normalizeRelPath(relPath);
	if (!norm) return false;
	const segs = norm.split("/").filter(Boolean);
	if (segs.some((s) => s === "." || s === "..")) return true;
	if (scope.kind === "workspace") {
		// 大小写不敏感拦截 .liyuan/，防止 Windows NTFS 经 .LIYUAN/ 绕过
		if (segs[0]?.toLowerCase() === WS_META_DIR.toLowerCase()) return true;
		return false;
	}
	if (scope.kind === "library") {
		if (segs[0]?.startsWith(".")) return true;
		return false;
	}
	if (scope.kind === "card") {
		// 对话根容器在左栏角色卡树前两行单独展开，此处跳过避免重复嵌套
		if (isChatsRootDirName(segs[0]!)) return true;
		return false;
	}
	return false;
}

const PROTECTED_CHAT_ROOT_DIRS = new Set([CHAT_SESSIONS_DIR, CHAT_HISTORY_DIR, CHAT_MEMORY_DIR]);
const PROTECTED_CHAT_ROOT_FILES = new Set([
	CHAT_META_FILE,
	CHAT_STATE_FILE,
	CHAT_PANELS_FILE,
	CHAT_WORLDLINE_FILE,
	CHAT_SUMMARY_FILE,
	"APPEND_SYSTEM.md",
]);
const PROTECTED_CARD_ROOT_FILES = new Set([
	CARD_CONFIG_FILE,
	CARD_OVERLAY_FILE,
	"AGENTS.md",
	"APPEND_SYSTEM.md",
]);

function protectedReason(
	cwd: string,
	scope: FsScope,
	relPath: string,
	activeSessionFile?: string,
): string | null {
	const norm = normalizeRelPath(relPath);
	if (!norm) return "不允许删除或重命名根目录";
	const segs = norm.split("/").filter(Boolean);
	if (scope.kind === "uploads") {
		if (norm === UPLOADS_ROOT_UPLOADS || norm === UPLOADS_ROOT_MEDIA) {
			return "顶层资料目录不允许删除或重命名";
		}
		return null;
	}
	if (scope.kind === "workspace") {
		const seg0Lower = (segs[0] ?? "").toLowerCase();
		if (seg0Lower === WS_META_DIR.toLowerCase()) return "内部运行态目录不可直接删除或重命名";
		if (segs.length === 1 && [...PROTECTED_WORKSPACE_ROOT_FILES].some((f) => f.toLowerCase() === seg0Lower)) {
			return `工作区核心元信息文件不可删除或重命名：${segs[0]}`;
		}
		return null;
	}
	if (scope.kind === "library") {
		return null;
	}

	const cardRef = scope.card.startsWith("cards/") ? scope.card : `cards/${scope.card}`;
	const space = resolveCardSpace(cwd, cardRef);
	if (scope.kind === "card") {
		if (segs.length === 1) {
			if (space && basename(space.cardFile) === segs[0]) {
				return "角色卡本体文件不可直接删除或重命名";
			}
			if (PROTECTED_CARD_ROOT_FILES.has(segs[0]!)) {
				return `角色卡核心文件不可删除或重命名：${segs[0]}`;
			}
		}
		return null;
	}
	if (segs[0] === CHAT_SESSIONS_DIR) {
		return "会话目录与会话记录请通过左侧会话列表管理，不可直接删除或重命名";
	}
	if (segs.length === 1 && PROTECTED_CHAT_ROOT_DIRS.has(segs[0]!)) {
		return `内部数据目录不可删除或重命名：${segs[0]}`;
	}
	if (segs.length === 1 && PROTECTED_CHAT_ROOT_FILES.has(segs[0]!)) {
		return `项目核心文件不可删除或重命名：${segs[0]}`;
	}
	if (norm === `${CHAT_DOCS_MEMORY_DIR}/${CHAT_MEMORY_INDEX_FILE}`) {
		return "项目记忆总索引不可删除或重命名";
	}
	if (activeSessionFile && space) {
		const targetAbs = resolve(chatDirOf(space.dir, scope.chatId), norm);
		if (resolve(activeSessionFile).toLowerCase() === targetAbs.toLowerCase()) {
			return "当前正在使用的会话文件不可删除或重命名";
		}
	}
	return null;
}

/** 计算给定 scope + relPath 相对梨园数据根的正斜杠真实磁盘路径（供模型 read/ls 与用户复制路径使用） */
export function modelRelPathOfFsTarget(cwd: string, scope: FsScope, relPath = ""): string {
	const resolved = resolveFsScopeTarget(cwd, scope, relPath);
	return relative(resolve(cwd), resolved.targetAbs).replace(/\\/g, "/");
}

/**
 * 解析 scope 根绝对路径与具体目标绝对路径（保证绝不越界或触碰内部托管路径）。
 */
export function resolveFsScopeTarget(
	cwd: string,
	scope: FsScope,
	relPath = "",
	opts?: { requireExistingChat?: boolean },
): { rootAbs: string; targetAbs: string; relPath: string } {
	const norm = normalizeRelPath(relPath);
	const segs = assertValidSegments(norm);

	if (scope.kind === "uploads") {
		const uploadsAbs = resolve(dir(cwd, "uploads"));
		const mediaAbs = resolve(dir(cwd, "media"));
		if (segs.length === 0) {
			return { rootAbs: uploadsAbs, targetAbs: uploadsAbs, relPath: "" };
		}
		const bucket = segs[0]!;
		const rest = segs.slice(1).join("/");
		if (bucket === UPLOADS_ROOT_UPLOADS) {
			const targetAbs = rest ? resolve(uploadsAbs, rest) : uploadsAbs;
			if (!insidePath(uploadsAbs, targetAbs)) throw new Error(`路径越界：${relPath}`);
			return { rootAbs: uploadsAbs, targetAbs, relPath: norm };
		}
		if (bucket === UPLOADS_ROOT_MEDIA) {
			const targetAbs = rest ? resolve(mediaAbs, rest) : mediaAbs;
			if (!insidePath(mediaAbs, targetAbs)) throw new Error(`路径越界：${relPath}`);
			return { rootAbs: mediaAbs, targetAbs, relPath: norm };
		}
		// 兼容不带 bucket 前缀时默认落入 uploads
		const targetAbs = resolve(uploadsAbs, norm);
		if (!insidePath(uploadsAbs, targetAbs)) throw new Error(`路径越界：${relPath}`);
		return { rootAbs: uploadsAbs, targetAbs, relPath: `${UPLOADS_ROOT_UPLOADS}/${norm}` };
	}

	if (scope.kind === "workspace") {
		const ws = resolveWorkspace(cwd, scope.workspace);
		if (!ws) throw new Error(`工作区不存在：${scope.workspace}`);
		if (norm && isHiddenInFsScope(scope, norm)) {
			throw new Error(`受保护路径不可直接操作：${norm}`);
		}
		const rootAbs = resolve(ws.dir);
		const targetAbs = norm ? resolve(rootAbs, norm) : rootAbs;
		if (!insidePath(rootAbs, targetAbs) || !insideRealPath(rootAbs, targetAbs)) throw new Error(`路径越界：${relPath}`);
		return { rootAbs, targetAbs, relPath: norm };
	}

	if (scope.kind === "library") {
		const relLib =
			scope.lib === "cards"
				? LIBRARY_CARDS_DIR
				: scope.lib === "lorebooks"
					? LIBRARY_LOREBOOKS_DIR
					: scope.lib === "skills"
						? "skills"
						: "assets/presets";
		if (norm && isHiddenInFsScope(scope, norm)) {
			throw new Error(`受保护路径不可直接操作：${norm}`);
		}
		const rootAbs = resolve(cwd, relLib);
		mkdirSync(rootAbs, { recursive: true });
		const targetAbs = norm ? resolve(rootAbs, norm) : rootAbs;
		if (!insidePath(rootAbs, targetAbs) || !insideRealPath(rootAbs, targetAbs)) throw new Error(`路径越界：${relPath}`);
		return { rootAbs, targetAbs, relPath: norm };
	}

	const cardRef = scope.card.startsWith("cards/") ? scope.card : `cards/${scope.card}`;
	const space = resolveCardSpace(cwd, cardRef);
	if (!space) throw new Error(`角色卡不存在：${scope.card}`);

	if (scope.kind === "card") {
		if (norm && isHiddenInFsScope(scope, norm)) {
			throw new Error(`受保护路径不可直接操作：${norm}`);
		}
		const rootAbs = resolve(space.dir);
		const targetAbs = norm ? resolve(rootAbs, norm) : rootAbs;
		if (!insidePath(rootAbs, targetAbs)) throw new Error(`路径越界：${relPath}`);
		return { rootAbs, targetAbs, relPath: norm };
	}

	const chatId = scope.chatId.trim();
	if (!chatId || /[/\\]/.test(chatId) || chatId.includes("..")) {
		throw new Error(`chatId 不合法：${scope.chatId}`);
	}
	if (norm && isHiddenInFsScope(scope, norm)) {
		throw new Error(`受保护路径不可直接操作：${norm}`);
	}
	if (opts?.requireExistingChat && !resolveExistingChatDir(space.dir, chatId)) {
		throw new Error(`子项目不存在：${chatId}`);
	}
	const rootAbs = resolve(chatDirOf(space.dir, chatId));
	const targetAbs = norm ? resolve(rootAbs, norm) : rootAbs;
	if (!insidePath(rootAbs, targetAbs)) throw new Error(`路径越界：${relPath}`);
	return { rootAbs, targetAbs, relPath: norm };
}

function scanDirRecursive(
	cwdAbs: string,
	absDir: string,
	relPrefix: string,
	scope: FsScope,
	depth: number,
	maxDepth: number,
	cardMainFileName?: string,
): FsTreeNode[] {
	if (depth > maxDepth || !existsSync(absDir)) return [];
	let entries: Array<{ name: string; isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }>;
	try {
		entries = readdirSync(absDir, { withFileTypes: true, encoding: "utf8" });
	} catch {
		return [];
	}

	const nodes: FsTreeNode[] = [];
	for (const entry of entries) {
		const name = String(entry.name);
		if (entry.isSymbolicLink()) continue;
		if (name.endsWith(".tmp") || name.includes(".tmp-")) continue;
		if (scope.kind === "uploads" && name.startsWith(".")) continue;
		const relPath = relPrefix ? `${relPrefix}/${name}` : name;
		if (isHiddenInFsScope(scope, relPath)) continue;

		const full = join(absDir, name);
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(full);
		} catch {
			continue;
		}
		const diskPath = relative(cwdAbs, full).replace(/\\/g, "/");

		if (entry.isDirectory()) {
			const isProtectedDir =
				scope.kind === "chat" && depth === 0 && PROTECTED_CHAT_ROOT_DIRS.has(name);
			const children = scanDirRecursive(cwdAbs, full, relPath, scope, depth + 1, maxDepth, cardMainFileName);
			nodes.push({
				name,
				relPath,
				diskPath,
				kind: "directory",
				category: "directory",
				mtimeMs: st.mtimeMs,
				...(isProtectedDir ? { protected: true } : {}),
				children,
			});
		} else if (entry.isFile()) {
			const hotInject =
				scope.kind === "workspace"
					? HOT_INJECT_WORKSPACE_PATHS.has(relPath)
					: scope.kind === "chat"
						? HOT_INJECT_CHAT_PATHS.has(relPath)
						: false;
			const isProtectedFile =
				(scope.kind === "workspace" && depth === 0 && PROTECTED_WORKSPACE_ROOT_FILES.has(name)) ||
				(scope.kind !== "workspace" && hotInject) ||
				(scope.kind === "card" &&
					depth === 0 &&
					(PROTECTED_CARD_ROOT_FILES.has(name) || (cardMainFileName !== undefined && name === cardMainFileName))) ||
				(scope.kind === "chat" &&
					((depth === 0 && PROTECTED_CHAT_ROOT_FILES.has(name)) ||
						relPath.startsWith(`${CHAT_SESSIONS_DIR}/`)));
			nodes.push({
				name,
				relPath,
				diskPath,
				kind: "file",
				category: classifyFsCategory(name),
				sizeBytes: st.size,
				mtimeMs: st.mtimeMs,
				...(hotInject ? { hotInject: true } : {}),
				...(isProtectedFile ? { protected: true } : {}),
			});
		}
	}

	nodes.sort((a, b) => {
		if (depth === 0 && (scope.kind === "workspace" || scope.kind === "chat" || scope.kind === "card")) {
			const map =
				scope.kind === "workspace"
					? WORKSPACE_ROOT_PRIORITY
					: scope.kind === "chat"
						? CHAT_ROOT_PRIORITY
						: CARD_ROOT_PRIORITY;
			const pa = map.get(a.name) ?? 100;
			const pb = map.get(b.name) ?? 100;
			if (pa !== pb) return pa - pb;
		}
		if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
		return a.name.localeCompare(b.name, "zh-CN", { numeric: true });
	});

	return nodes;
}

/** 扫描指定作用域的真实磁盘目录树 */
export function scanFsScopeTree(cwd: string, scope: FsScope, maxDepth = 8): FsTreeNode[] {
	const cwdAbs = resolve(cwd);
	if (scope.kind === "uploads") {
		const uploadsAbs = resolve(dir(cwd, "uploads"));
		const mediaAbs = resolve(dir(cwd, "media"));
		mkdirSync(uploadsAbs, { recursive: true });
		mkdirSync(mediaAbs, { recursive: true });
		const upStat = statSync(uploadsAbs);
		const medStat = statSync(mediaAbs);
		return [
			{
				name: UPLOADS_ROOT_UPLOADS,
				relPath: UPLOADS_ROOT_UPLOADS,
				diskPath: DIRS.uploads,
				kind: "directory",
				category: "directory",
				mtimeMs: upStat.mtimeMs,
				protected: true,
				children: scanDirRecursive(cwdAbs, uploadsAbs, UPLOADS_ROOT_UPLOADS, scope, 1, maxDepth),
			},
			{
				name: UPLOADS_ROOT_MEDIA,
				relPath: UPLOADS_ROOT_MEDIA,
				diskPath: DIRS.media,
				kind: "directory",
				category: "directory",
				mtimeMs: medStat.mtimeMs,
				protected: true,
				children: scanDirRecursive(cwdAbs, mediaAbs, UPLOADS_ROOT_MEDIA, scope, 1, maxDepth),
			},
		];
	}

	const { rootAbs } = resolveFsScopeTarget(cwd, scope, "");
	if (!existsSync(rootAbs)) return [];
	if (scope.kind === "chat") {
		reconcileChatMemoryIndex(rootAbs);
	}
	let cardMainFileName: string | undefined;
	if (scope.kind === "card") {
		const cardRef = scope.card.startsWith("cards/") ? scope.card : `cards/${scope.card}`;
		const space = resolveCardSpace(cwd, cardRef);
		cardMainFileName = space ? basename(space.cardFile) : undefined;
	}
	return scanDirRecursive(cwdAbs, rootAbs, "", scope, 0, maxDepth, cardMainFileName);
}

/** 读取文本文件（超 512KB 安全截断） */
export function readFsFile(
	cwd: string,
	scope: FsScope,
	relPath: string,
): { relPath: string; content: string; sizeBytes: number; truncated: boolean } {
	const resolved = resolveFsScopeTarget(cwd, scope, relPath);
	if (!resolved.relPath) throw new Error("缺少文件路径");
	if (!existsSync(resolved.targetAbs)) {
		return { relPath: resolved.relPath, content: "", sizeBytes: 0, truncated: false };
	}
	const st = statSync(resolved.targetAbs);
	if (!st.isFile()) throw new Error(`目标不是文件：${resolved.relPath}`);
	const buf = readFileSync(resolved.targetAbs);
	if (buf.byteLength > MAX_READ_BYTES) {
		return {
			relPath: resolved.relPath,
			content: buf.subarray(0, MAX_READ_BYTES).toString("utf8"),
			sizeBytes: buf.byteLength,
			truncated: true,
		};
	}
	return {
		relPath: resolved.relPath,
		content: buf.toString("utf8"),
		sizeBytes: buf.byteLength,
		truncated: false,
	};
}

function atomicWriteBuffer(filePath: string, data: Buffer): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
	writeFileSync(tmp, data);
	try {
		renameSync(tmp, filePath);
	} catch {
		try {
			writeFileSync(filePath, data);
		} finally {
			try {
				rmSync(tmp, { force: true });
			} catch {
				/* ignore */
			}
		}
	}
}

/** 写入或新建文本文件（createOnly=true 时若文件已存在则拒绝，避免新建同名清空原文件） */
export function writeFsFile(
	cwd: string,
	scope: FsScope,
	relPath: string,
	content: string,
	opts?: { createOnly?: boolean },
): { relPath: string; sizeBytes: number } {
	const resolved = resolveFsScopeTarget(cwd, scope, relPath, { requireExistingChat: true });
	if (!resolved.relPath) throw new Error("缺少文件路径");
	if (scope.kind === "uploads" && (resolved.relPath === UPLOADS_ROOT_UPLOADS || resolved.relPath === UPLOADS_ROOT_MEDIA)) {
		throw new Error("不能覆写根目录");
	}
	if (existsSync(resolved.targetAbs)) {
		const st = statSync(resolved.targetAbs);
		if (st.isDirectory()) throw new Error(`目标路径是文件夹：${resolved.relPath}`);
		if (opts?.createOnly) throw new Error(`文件已存在，未覆盖：${resolved.relPath}`);
	}
	const buf = Buffer.from(content, "utf8");
	atomicWriteBuffer(resolved.targetAbs, buf);
	// 仅新增/修改 记忆/ 下的子文档时补录索引；直接编辑 MEMORY.md 本身时不强行回填刚删掉的条目
	if (
		scope.kind === "chat" &&
		resolved.relPath.startsWith(`${CHAT_DOCS_MEMORY_DIR}/`) &&
		resolved.relPath.toLowerCase() !== `${CHAT_DOCS_MEMORY_DIR}/${CHAT_MEMORY_INDEX_FILE}`.toLowerCase()
	) {
		reconcileChatMemoryIndex(resolved.rootAbs);
	}
	return { relPath: resolved.relPath, sizeBytes: buf.byteLength };
}

/** 新建文件夹（支持多级） */
export function mkdirFsDir(cwd: string, scope: FsScope, relPath: string): { relPath: string } {
	const resolved = resolveFsScopeTarget(cwd, scope, relPath, { requireExistingChat: true });
	if (!resolved.relPath) throw new Error("缺少文件夹路径");
	mkdirSync(resolved.targetAbs, { recursive: true });
	return { relPath: resolved.relPath };
}

/** 重命名或同域移动文件/文件夹 */
export function renameFsPath(
	cwd: string,
	scope: FsScope,
	fromRel: string,
	toRel: string,
	opts?: { activeSessionFile?: string },
): { fromPath: string; toPath: string } {
	const from = resolveFsScopeTarget(cwd, scope, fromRel, { requireExistingChat: true });
	const to = resolveFsScopeTarget(cwd, scope, toRel, { requireExistingChat: true });
	if (!from.relPath || !to.relPath) throw new Error("路径不能为空");
	const deniedFrom = protectedReason(cwd, scope, from.relPath, opts?.activeSessionFile);
	if (deniedFrom) throw new Error(deniedFrom);
	const deniedTo = protectedReason(cwd, scope, to.relPath, opts?.activeSessionFile);
	if (deniedTo) throw new Error(deniedTo);
	if (!existsSync(from.targetAbs)) throw new Error(`源文件不存在：${from.relPath}`);
	if (existsSync(to.targetAbs) && from.targetAbs.toLowerCase() !== to.targetAbs.toLowerCase()) {
		throw new Error(`目标已存在：${to.relPath}`);
	}
	mkdirSync(dirname(to.targetAbs), { recursive: true });
	renameSync(from.targetAbs, to.targetAbs);
	if (scope.kind === "chat" && (from.relPath.startsWith(`${CHAT_DOCS_MEMORY_DIR}/`) || to.relPath.startsWith(`${CHAT_DOCS_MEMORY_DIR}/`))) {
		reconcileChatMemoryIndex(from.rootAbs, { pruneMissing: true });
	}
	return { fromPath: from.relPath, toPath: to.relPath };
}

/** 上传二进制文件到指定目录（createOnly=true 时若目标已存在则拒绝，避免静默覆盖） */
export function uploadFsBuffer(
	cwd: string,
	scope: FsScope,
	targetDirRel: string,
	rawFileName: string,
	data: Buffer,
	opts?: { createOnly?: boolean },
): { relPath: string; sizeBytes: number } {
	const safeName = basename(rawFileName.replace(/\\/g, "/"))
		.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
		.trim();
	if (!safeName || safeName.startsWith(".")) throw new Error(`文件名不合法：${rawFileName}`);
	const dirNorm = normalizeRelPath(targetDirRel);
	let combined = dirNorm ? `${dirNorm}/${safeName}` : safeName;
	if (scope.kind === "uploads" && !combined.startsWith(`${UPLOADS_ROOT_UPLOADS}/`) && !combined.startsWith(`${UPLOADS_ROOT_MEDIA}/`)) {
		combined = `${UPLOADS_ROOT_UPLOADS}/${combined}`;
	}
	const resolved = resolveFsScopeTarget(cwd, scope, combined, { requireExistingChat: true });
	if (existsSync(resolved.targetAbs)) {
		const st = statSync(resolved.targetAbs);
		if (st.isDirectory()) throw new Error(`目标路径是文件夹：${resolved.relPath}`);
		if (opts?.createOnly) throw new Error(`文件已存在，未覆盖：${resolved.relPath}`);
	}
	atomicWriteBuffer(resolved.targetAbs, data);
	return { relPath: resolved.relPath, sizeBytes: data.byteLength };
}

/** 删除文件或文件夹 */
export function deleteFsEntry(
	cwd: string,
	scope: FsScope,
	relPath: string,
	opts?: { activeSessionFile?: string },
): { relPath: string } {
	const resolved = resolveFsScopeTarget(cwd, scope, relPath, { requireExistingChat: true });
	const denied = protectedReason(cwd, scope, resolved.relPath, opts?.activeSessionFile);
	if (denied) throw new Error(denied);
	if (!existsSync(resolved.targetAbs)) return { relPath: resolved.relPath };
	rmSync(resolved.targetAbs, { recursive: true, force: true });
	if (scope.kind === "chat" && resolved.relPath.startsWith(`${CHAT_DOCS_MEMORY_DIR}/`)) {
		reconcileChatMemoryIndex(resolved.rootAbs, { pruneMissing: true });
	}
	return { relPath: resolved.relPath };
}

/** 在系统文件管理器中打开或定位文件/文件夹 */
export function openPathInOs(targetAbs: string): { path: string; revealedFile: boolean } {
	const abs = resolve(targetAbs);
	if (!existsSync(abs)) throw new Error(`目标不存在：${abs}`);
	const st = statSync(abs);
	const isFile = st.isFile();
	if (process.platform === "win32") {
		// Windows explorer.exe 对带空格路径的 `/select,"..."` 需要原样传参，否则整段加引号会打不开目标文件
		const safeAbs = abs.replace(/"/g, "");
		const args = isFile ? [`/select,"${safeAbs}"`] : [abs];
		const child = spawn("explorer.exe", args, {
			detached: true,
			stdio: "ignore",
			windowsVerbatimArguments: isFile,
		});
		child.on("error", () => {});
		child.unref();
	} else if (process.platform === "darwin") {
		const args = isFile ? ["-R", abs] : [abs];
		const child = spawn("open", args, { detached: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
	} else {
		// 无头 Linux / Docker 容器通常既无图形会话也无 xdg-open，提前给出明确提示避免子进程 ENOENT 崩溃
		if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
			throw new Error("当前运行环境（无图形桌面 / Docker 容器）不支持打开系统文件管理器");
		}
		const probe = spawnSync("which", ["xdg-open"], { stdio: "ignore" });
		if (probe.status !== 0) {
			throw new Error("当前系统未安装 xdg-open，无法打开系统文件管理器");
		}
		const dirToOpen = isFile ? dirname(abs) : abs;
		const child = spawn("xdg-open", [dirToOpen], { detached: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
	}
	return { path: abs, revealedFile: isFile };
}

/** 快速读取会话文件头尾（最多首 8KB + 尾 8KB）以拿名称与首句预览，避免全量解析大 jsonl */
export function readQuickSessionMeta(absPath: string): QuickSessionMeta | null {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(absPath);
		if (!st.isFile()) return null;
	} catch {
		return null;
	}
	let name: string | undefined;
	let firstMessage: string | undefined;
	let fd: number | undefined;
	try {
		fd = openSync(absPath, "r");
		const headLen = Math.min(st.size, 12 * 1024);
		const headBuf = Buffer.alloc(headLen);
		readSync(fd, headBuf, 0, headLen, 0);
		const headLines = headBuf.toString("utf8").split(/\r?\n/);

		let tailLines: string[] = [];
		if (st.size > headLen) {
			const tailLen = Math.min(st.size - headLen, 12 * 1024);
			const tailBuf = Buffer.alloc(tailLen);
			readSync(fd, tailBuf, 0, tailLen, st.size - tailLen);
			tailLines = tailBuf.toString("utf8").split(/\r?\n/);
		}

		for (const line of headLines) {
			if (!line.trim()) continue;
			try {
				const e = JSON.parse(line) as { type?: string; name?: string; message?: { role?: string; content?: unknown } };
				if (e.type === "session_info" && typeof e.name === "string" && e.name.trim()) {
					name = e.name.trim();
				}
				if (!firstMessage && e.type === "message" && e.message?.role === "user") {
					const content = e.message.content;
					const text =
						typeof content === "string"
							? content
							: Array.isArray(content)
								? content
										.filter((p): p is { type: string; text?: string } => Boolean(p && typeof p === "object" && (p as { type?: string }).type === "text"))
										.map((p) => p.text ?? "")
										.join(" ")
								: "";
					const cleaned = text.replace(/\s+/g, " ").trim();
					if (cleaned) firstMessage = cleaned.slice(0, 80);
				}
			} catch {
				/* 半行忽略 */
			}
		}

		// 从尾块找最新的 session_info 重命名
		for (let i = tailLines.length - 1; i >= 0; i--) {
			const line = tailLines[i]!;
			if (!line.includes('"session_info"')) continue;
			try {
				const e = JSON.parse(line) as { type?: string; name?: string };
				if (e.type === "session_info" && typeof e.name === "string" && e.name.trim()) {
					name = e.name.trim();
					break;
				}
			} catch {
				/* 半行忽略 */
			}
		}
	} catch {
		/* 读取失败时以文件名兜底 */
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}

	return {
		path: absPath,
		fileName: basename(absPath),
		...(name ? { name } : {}),
		...(firstMessage ? { firstMessage } : {}),
		modified: st.mtimeMs,
		sizeBytes: st.size,
	};
}

/** 按扮演对话 / 写作对话分组列出某张卡的全部项目与会话摘要 */
export function listCardChatsByMode(cardDir: string): { rpChats: ExplorerChatEntry[]; agentChats: ExplorerChatEntry[] } {
	const chats: ChatInfo[] = listChats(cardDir);
	const rpChats: ExplorerChatEntry[] = [];
	const agentChats: ExplorerChatEntry[] = [];

	for (const c of chats) {
		const sessions: QuickSessionMeta[] = [];
		if (existsSync(c.sessionsDir)) {
			try {
				const files = readdirSync(c.sessionsDir)
					.filter((f) => f.endsWith(".jsonl"))
					.sort()
					.reverse();
				for (const f of files) {
					const meta = readQuickSessionMeta(join(c.sessionsDir, f));
					if (meta) sessions.push(meta);
				}
			} catch {
				/* ignore */
			}
		}
		const mode: "rp" | "agent" = c.meta.mode === "agent" ? "agent" : "rp";
		const entry: ExplorerChatEntry = {
			id: c.id,
			name: c.meta.name || c.id,
			mode,
			modified: c.modified,
			createdAt: c.meta.createdAt,
			sessionCount: sessions.length,
			sessions,
		};
		if (mode === "agent") agentChats.push(entry);
		else rpChats.push(entry);
	}

	return { rpChats, agentChats };
}
