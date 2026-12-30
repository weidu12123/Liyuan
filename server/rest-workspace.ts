/**
 * V3 工作区、双库（角色卡原包库 & 共享世界书库）、统一文件作用域与直读预览 REST 路由模块
 * （docs/PLAN-CARD-WORKSPACE-V3.md §5.2）。
 *
 * 独立拆出以保持 `server/rest.ts` 清爽；由 `routeApiRequest` 入口优先分派。
 */

import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";

import { assetVault } from "../src/asset-vault.ts";
import { normalizeCommand } from "../src/bash-denylist.ts";
import { coverSidecarOf, normalizeCard, readCardRawBuffer } from "../src/card.ts";
import { declarationPathFor } from "../src/lorebook-declare.ts";
import { executeJsonQueryParams, invalidateJsonExplorerCache } from "../src/json-explorer.ts";
import { t } from "../src/i18n/index.ts";
import { DIRS, globalWorkspaceDir, insidePath, resolveConfigPath } from "../src/paths.ts";
import { compileStPresetPreview, isStPresetRaw } from "../src/preset-assemble.ts";
import { loadPresetDoc, patchPresetRaw, presetDocBlock } from "../src/preset-doc.ts";
import { DEFAULT_CONFIG, type RpConfig } from "../src/types.ts";
import {
	cloneWorkspace,
	createBlankWorkspace,
	deleteWorkspace,
	importCardArchive,
	libraryCardsRoot,
	libraryLorebooksRoot,
	listLibraryLoreBooks,
	listWorkspaces,
	packWorkspaceToLibrary,
	readWorkspaceMeta,
	renameWorkspace,
	resolveWorkspace,
	unpackArchiveToNewWorkspace,
	workspaceDirOf,
	writeWorkspaceMeta,
} from "../src/workspace.ts";
import { buildWorkspaceOverview, checkWorkspaceIntegrity } from "../src/workspace-check.ts";
import { packWorkspaceToCard, setWorkspaceCover } from "../src/workspace-codec.ts";
import {
	deleteFsEntry,
	mimeTypeOfFile,
	mkdirFsDir,
	modelRelPathOfFsTarget,
	openPathInOs,
	readFsFile,
	renameFsPath,
	resolveFsScopeTarget,
	scanFsScopeTree,
	uploadFsBuffer,
	writeFsFile,
	type FsScope,
} from "../src/workspace-fs.ts";
import {
	WorkspaceRepo,
	exportWorkspaceArchive,
	filterRepoChangeSet,
	hasRepoChanges,
	importWorkspaceArchive,
	writeWorkspaceState,
	type RepoScope,
} from "../src/workspace-store/index.ts";
import {
	copyLoreBookToWorkspace,
	formatLoreMarkdown,
	listWorkspaceLoreBooks,
	packLoreBookToRaw,
	parseLoreMarkdown,
	parseRawLoreBook,
	readAnyLoreBook,
	readLoreBookDir,
	saveLoreBookToLibrary,
} from "../src/workspace-lore.ts";
import { LIBRARY_CARDS_DIR, LIBRARY_LOREBOOKS_DIR, type LoreEntryDoc } from "../src/workspace-types.ts";
import type { CardPreviewReport } from "./card-preview.ts";
import { buildWorkspacePreview } from "./card-preview.ts";
import type { RestHost } from "./rest.ts";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(body));
}

export async function compileStPresetFile(
	absPath: string,
	relPath: string,
	opts: { blockId?: string } = {},
): Promise<Record<string, unknown>> {
	const rawText = readFileSync(absPath, "utf8");
	const rawBytes = Buffer.byteLength(rawText, "utf8");
	const raw = JSON.parse(rawText) as unknown;
	if (!isStPresetRaw(raw)) {
		throw new Error(t("该文件不是酒馆预设结构（缺少 prompts / prompt_order）"));
	}
	if (opts.blockId) {
		const doc = loadPresetDoc(raw, basename(relPath));
		const block = presetDocBlock(doc, opts.blockId);
		if (!block) throw new Error(t("未找到对应预设块"));
		return { ok: true, relPath, block };
	}
	const preview = await compileStPresetPreview(raw, { rawBytes });
	return { ok: true, relPath, ...preview };
}

export async function patchStPresetFileToggles(
	cwd: string,
	absPath: string,
	relPath: string,
	blocks: Array<{ id: string; enabled: boolean }>,
): Promise<Record<string, unknown>> {
	const rawText = readFileSync(absPath, "utf8");
	const raw = JSON.parse(rawText) as unknown;
	if (!isStPresetRaw(raw)) {
		throw new Error(t("该文件不是酒馆预设结构（缺少 prompts / prompt_order）"));
	}
	const validPatches = blocks
		.filter((b): b is { id: string; enabled: boolean } => Boolean(b) && typeof b.id === "string" && b.id.length > 0 && typeof b.enabled === "boolean")
		.map((b) => ({ id: b.id, enabled: b.enabled }));
	if (validPatches.length === 0) {
		throw new Error(t("缺少有效的开关修改项"));
	}
	try {
		assetVault(cwd).snapshot("preset-toggles");
	} catch {
		/* 非托管目录忽略快照 */
	}
	const doc = loadPresetDoc(raw, basename(relPath));
	const next = patchPresetRaw(doc, { blocks: validPatches });
	const serialized = rawText.includes("\n") ? `${JSON.stringify(next, null, 2)}\n` : JSON.stringify(next);
	writeFileSync(absPath, serialized, "utf8");
	invalidateJsonExplorerCache(absPath);
	const rawBytes = Buffer.byteLength(serialized, "utf8");
	const preview = await compileStPresetPreview(next, { rawBytes });
	return { ok: true, relPath, updated: validPatches.length, ...preview };
}

function readBodyBuffer(req: IncomingMessage, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
	return new Promise((resolveFn, rejectFn) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (c: Buffer) => {
			total += c.length;
			if (total > maxBytes) {
				rejectFn(new Error(t("请求体过大")));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => resolveFn(Buffer.concat(chunks)));
		req.on("error", rejectFn);
	});
}

async function readBodyText(req: IncomingMessage, maxBytes = 64 * 1024 * 1024): Promise<string> {
	return (await readBodyBuffer(req, maxBytes)).toString("utf8");
}

function readLocalConfig(cwd: string): Partial<RpConfig> {
	try {
		return JSON.parse(readFileSync(resolveConfigPath(cwd), "utf8")) as Partial<RpConfig>;
	} catch {
		return {};
	}
}

function resolveCurrentWorkspace(cwd: string, explicitId?: string | null) {
	const cfg = readLocalConfig(cwd);
	const ref = (explicitId ?? "").trim() || cfg.workspace || cfg.card || "";
	return resolveWorkspace(cwd, ref);
}

function parseV3FsScope(
	cwd: string,
	scopeKind: string,
	workspaceParam: string,
	libParam: string,
): FsScope | null {
	if (scopeKind === "workspace") {
		const ws = resolveCurrentWorkspace(cwd, workspaceParam);
		if (!ws) throw new Error(t("工作区不存在"));
		return { kind: "workspace", workspace: ws.id };
	}
	if (scopeKind === "library") {
		const lib =
			libParam === "cards" || libParam === "lorebooks" || libParam === "presets" || libParam === "skills"
				? libParam
				: "lorebooks";
		return { kind: "library", lib };
	}
	return null;
}

interface CachedCardArchive {
	name: string;
	creator?: string;
	characterVersion?: string;
	tags: string[];
	ext: ".png" | ".json";
	hasCover: boolean;
	hasEmbeddedLore: boolean;
	embeddedLoreCount: number;
	sizeBytes: number;
	modified: number;
}

const CARD_ARCHIVE_CACHE_VERSION = 2;
const cardArchiveCache = new Map<string, { sig: string; entry: CachedCardArchive | null }>();
const cardArchiveDiskLoaded = new Set<string>();

function cardArchiveCacheFile(cwd: string): string {
	return join(cwd, DIRS.cache, "card-archives.json");
}

function hydrateCardArchiveDiskCache(cwd: string, root: string): void {
	const rootKey = resolve(root);
	if (cardArchiveDiskLoaded.has(rootKey)) return;
	cardArchiveDiskLoaded.add(rootKey);
	const file = cardArchiveCacheFile(cwd);
	if (!existsSync(file)) return;
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as {
			version?: number;
			entries?: Record<string, { sig: string; entry: CachedCardArchive | null }>;
		};
		if (raw?.version !== CARD_ARCHIVE_CACHE_VERSION || !raw.entries || typeof raw.entries !== "object") return;
		for (const [fileName, rec] of Object.entries(raw.entries)) {
			if (!rec || typeof rec.sig !== "string") continue;
			cardArchiveCache.set(join(root, fileName), { sig: rec.sig, entry: rec.entry ?? null });
		}
	} catch {
		/* 磁盘缓存损坏时忽略，本次扫描会重建 */
	}
}

function persistCardArchiveDiskCache(cwd: string, root: string, liveFiles: Set<string>): void {
	try {
		const entries: Record<string, { sig: string; entry: CachedCardArchive | null }> = {};
		for (const fileName of liveFiles) {
			const rec = cardArchiveCache.get(join(root, fileName));
			if (rec) entries[fileName] = rec;
		}
		mkdirSync(join(cwd, DIRS.cache), { recursive: true });
		writeFileSync(
			cardArchiveCacheFile(cwd),
			JSON.stringify({ version: CARD_ARCHIVE_CACHE_VERSION, entries }),
			"utf8",
		);
	} catch {
		/* 持久化失败不影响读取结果 */
	}
}

function extractRawCardData(raw: Record<string, unknown>): Record<string, unknown> {
	return raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)
		? (raw.data as Record<string, unknown>)
		: raw;
}

/** 扫描 assets/cards/ 中的全部角色卡原包并关联对应工作区（磁盘持久化 + mtime+size 增量缓存 + O(N) 关联索引） */
export function listCardArchives(cwd: string) {
	const root = libraryCardsRoot(cwd);
	if (!existsSync(root)) return [];
	hydrateCardArchiveDiskCache(cwd, root);

	const allWs = listWorkspaces(cwd);
	const linkedMap = new Map<
		string,
		Array<{ id: string; name: string; mode: "roleplay" | "agent"; sessionCount: number; modified: number }>
	>();
	for (const w of allWs) {
		const src = w.meta.sourceCard;
		if (!src) continue;
		const list = linkedMap.get(src) ?? [];
		list.push({
			id: w.id,
			name: w.meta.name,
			mode: w.meta.lastMode ?? w.meta.mode,
			sessionCount: w.sessionCount,
			modified: w.modified,
		});
		linkedMap.set(src, list);
	}

	const out: Array<{
		path: string;
		fileName: string;
		name: string;
		creator?: string;
		characterVersion?: string;
		tags: string[];
		ext: ".png" | ".json";
		hasCover: boolean;
		hasEmbeddedLore: boolean;
		embeddedLoreCount: number;
		sizeBytes: number;
		modified: number;
		linkedWorkspaces: Array<{
			id: string;
			name: string;
			mode: "roleplay" | "agent";
			sessionCount: number;
			modified: number;
		}>;
	}> = [];

	const liveFiles = new Set<string>();
	let cacheDirty = false;
	for (const ent of readdirSync(root, { withFileTypes: true })) {
		if (!ent.isFile() || !/\.(png|json)$/i.test(ent.name)) continue;
		liveFiles.add(ent.name);
		const abs = join(root, ent.name);
		const rel = `${LIBRARY_CARDS_DIR}/${ent.name}`;
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(abs);
		} catch {
			continue;
		}
		const sidecarAbs = coverSidecarOf(abs);
		let sidecarSig = "0";
		try {
			if (existsSync(sidecarAbs)) sidecarSig = String(Math.trunc(statSync(sidecarAbs).mtimeMs));
		} catch {
			sidecarSig = "0";
		}
		const sig = `${Math.trunc(st.mtimeMs)}:${st.size}:${sidecarSig}`;
		let cached = cardArchiveCache.get(abs);
		if (!cached || cached.sig !== sig) {
			let entry: CachedCardArchive | null = null;
			try {
				const buf = readFileSync(abs);
				const { isPng, raw } = readCardRawBuffer(buf);
				const card = normalizeCard(raw);
				const data = extractRawCardData(raw);
				const creator = typeof data.creator === "string" && data.creator.trim() ? data.creator.trim() : undefined;
				const characterVersion =
					typeof data.character_version === "string" && data.character_version.trim()
						? data.character_version.trim()
						: undefined;
				entry = {
					name: card.name,
					...(creator ? { creator } : {}),
					...(characterVersion ? { characterVersion } : {}),
					tags: card.tags ?? [],
					ext: isPng ? ".png" : ".json",
					hasCover: isPng || sidecarSig !== "0",
					hasEmbeddedLore: card.book.length > 0,
					embeddedLoreCount: card.book.length,
					sizeBytes: st.size,
					modified: st.mtimeMs,
				};
			} catch {
				// 裸图侧挂封面 .png 或非角色卡 JSON：负命中也缓存，避免下次重读试错
				entry = null;
			}
			cached = { sig, entry };
			cardArchiveCache.set(abs, cached);
			cacheDirty = true;
		}
		if (!cached.entry) continue;
		out.push({
			path: rel,
			fileName: ent.name,
			...cached.entry,
			linkedWorkspaces: linkedMap.get(rel) ?? [],
		});
	}
	// 清理已从目录删除的陈旧内存缓存条目
	const rootPrefix = `${resolve(root)}${process.platform === "win32" ? "\\" : "/"}`;
	for (const absKey of [...cardArchiveCache.keys()]) {
		if (resolve(absKey).startsWith(rootPrefix) && !liveFiles.has(basename(absKey))) {
			cardArchiveCache.delete(absKey);
			cacheDirty = true;
		}
	}
	if (cacheDirty) persistCardArchiveDiskCache(cwd, root, liveFiles);
	return out.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
}

/** 读取单张角色卡原包的只读完整详情（用于 L3 预览，无需先解压工作区） */
export function readCardArchiveDetail(cwd: string, relPath: string) {
	const rel = relPath.trim();
	if (!rel) throw new Error(t("缺少卡路径"));
	const root = resolve(libraryCardsRoot(cwd));
	const abs = resolve(cwd, rel);
	const diff = relative(root, abs);
	if (!diff || diff.startsWith("..") || isAbsolute(diff) || !existsSync(abs)) {
		throw new Error(t("原包不存在或路径不合法"));
	}
	const st = statSync(abs);
	const buf = readFileSync(abs);
	const { isPng, raw } = readCardRawBuffer(buf);
	const card = normalizeCard(raw);
	const data = extractRawCardData(raw);
	const rawBook = data.character_book as Record<string, unknown> | undefined;
	const bookName =
		rawBook && typeof rawBook.name === "string" && rawBook.name.trim()
			? rawBook.name.trim()
			: t("{name}·世界书", { name: card.name });
	const sidecarExists = existsSync(coverSidecarOf(abs));
	const normRel = `${LIBRARY_CARDS_DIR}/${basename(abs)}`;
	const linkedWorkspaces = listWorkspaces(cwd)
		.filter((w) => w.meta.sourceCard === normRel)
		.map((w) => ({
			id: w.id,
			name: w.meta.name,
			mode: w.meta.lastMode ?? w.meta.mode,
			sessionCount: w.sessionCount,
			modified: w.modified,
		}))
		.sort((a, b) => b.modified - a.modified);

	return {
		path: normRel,
		fileName: basename(abs),
		name: card.name,
		creator: typeof data.creator === "string" ? data.creator.trim() : "",
		characterVersion: typeof data.character_version === "string" ? data.character_version.trim() : "",
		tags: card.tags ?? [],
		ext: (isPng ? ".png" : ".json") as ".png" | ".json",
		hasCover: isPng || sidecarExists,
		sizeBytes: st.size,
		modified: st.mtimeMs,
		description: card.description ?? "",
		personality: card.personality ?? "",
		scenario: card.scenario ?? "",
		firstMes: card.firstMes ?? "",
		alternateGreetingsCount: card.alternateGreetings?.length ?? 0,
		creatorNotes: typeof data.creator_notes === "string" ? data.creator_notes : "",
		embeddedLore: {
			name: bookName,
			count: card.book.length,
			entries: card.book.map((e, idx) => ({
				uid: e.uid ?? idx,
				title: e.comment || e.keys?.[0] || `#${idx + 1}`,
				keys: e.keys ?? [],
				enabled: e.enabled !== false,
				constant: e.constant === true,
				chars: (e.content ?? "").length,
			})),
		},
		linkedWorkspaces,
	};
}

function parseRepoScopeParam(raw: unknown): RepoScope {
	if (raw === "story" || raw === "card" || raw === "all") return raw;
	if (raw && typeof raw === "object" && Array.isArray((raw as { paths?: unknown }).paths)) {
		const paths = (raw as { paths: unknown[] }).paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
		if (paths.length > 0) return { paths };
	}
	return "all";
}

function commitWorkspaceUserEdit(
	host: RestHost,
	workspaceId: string,
	message: string,
	opts?: { coalesceWindowMs?: number; relPath?: string; touchesCard?: boolean; touchesStory?: boolean },
): void {
	try {
		const ws = resolveWorkspace(host.cwd, workspaceId);
		if (!ws) return;
		const repo = new WorkspaceRepo(ws.dir);
		const c = repo.commit({
			actor: "user",
			message,
			...(opts?.coalesceWindowMs !== undefined ? { coalesceWindowMs: opts.coalesceWindowMs } : {}),
		});
		if (c) {
			const norm = (opts?.relPath ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
			const touchesStory = opts?.touchesStory ?? (norm === "story" || norm.startsWith("story/") || hasRepoChanges(filterRepoChangeSet(c.changed, "story")));
			const touchesCard = opts?.touchesCard ?? (norm ? !(norm === "story" || norm.startsWith("story/")) : hasRepoChanges(filterRepoChangeSet(c.changed, "card")));
			host.notifyWorkspaceRepoChanged?.(ws.dir, { touchesStory, touchesCard });
		}
	} catch {
		/* 版本快照失败不阻断用户保存 */
	}
}

export async function handleWorkspaceRestRoute(
	req: IncomingMessage,
	res: ServerResponse,
	host: RestHost,
	route: string,
	query: URLSearchParams,
	refuseWhileStreaming: () => boolean,
): Promise<boolean> {
	// ---------------- 1. 统一 /api/fs/* 的 V3 workspace / library 作用域优先分派 ----------------
	if (route.includes(" /api/fs/")) {
		const isGetOrDelete = req.method === "GET" || req.method === "DELETE";
		const queryScope = (query.get("scope") ?? "").trim();

		if (isGetOrDelete && (queryScope === "workspace" || queryScope === "library")) {
			const scope = parseV3FsScope(
				host.cwd,
				queryScope,
				(query.get("workspace") ?? query.get("card") ?? "").trim(),
				(query.get("lib") ?? "").trim(),
			)!;
			if (route === "GET /api/fs/tree") {
				const tree = scanFsScopeTree(host.cwd, scope);
				const rootRelPath = modelRelPathOfFsTarget(host.cwd, scope, "");
				sendJson(res, 200, { ok: true, scope, rootRelPath, tree });
				return true;
			}
			if (route === "GET /api/fs/file") {
				const relPath = (query.get("path") ?? "").trim();
				const data = readFsFile(host.cwd, scope, relPath);
				sendJson(res, 200, { ok: true, ...data });
				return true;
			}
			if (route === "GET /api/fs/json-query") {
				const relPath = (query.get("path") ?? "").trim();
				if (!relPath) throw new Error(t("缺少文件路径"));
				const resolved = resolveFsScopeTarget(host.cwd, scope, relPath);
				if (!existsSync(resolved.targetAbs) || !statSync(resolved.targetAbs).isFile()) {
					sendJson(res, 404, { error: t("文件不存在") });
					return true;
				}
				const payload = executeJsonQueryParams(resolved.targetAbs, query);
				sendJson(res, 200, { ...payload, relPath: resolved.relPath });
				return true;
			}
			if (route === "GET /api/fs/preset-compile") {
				const relPath = (query.get("path") ?? "").trim();
				if (!relPath) throw new Error(t("缺少文件路径"));
				const resolved = resolveFsScopeTarget(host.cwd, scope, relPath);
				if (!existsSync(resolved.targetAbs) || !statSync(resolved.targetAbs).isFile()) {
					sendJson(res, 404, { error: t("文件不存在") });
					return true;
				}
				const blockId = (query.get("blockId") ?? "").trim() || undefined;
				const payload = await compileStPresetFile(resolved.targetAbs, resolved.relPath, { blockId });
				sendJson(res, 200, payload);
				return true;
			}
			if (route === "GET /api/fs/raw") {
				const relPath = (query.get("path") ?? "").trim();
				const resolved = resolveFsScopeTarget(host.cwd, scope, relPath);
				if (!existsSync(resolved.targetAbs) || !statSync(resolved.targetAbs).isFile()) {
					sendJson(res, 404, { error: t("文件不存在") });
					return true;
				}
				const total = statSync(resolved.targetAbs).size;
				const mime = mimeTypeOfFile(resolved.targetAbs);
				const rangeHeader = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
				if (rangeHeader && total > 0) {
					const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
					if (m) {
						let start = m[1] ? Number.parseInt(m[1], 10) : Math.max(0, total - Number.parseInt(m[2] || "0", 10));
						let end = m[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1;
						if (!m[1] && m[2]) {
							const suffix = Number.parseInt(m[2], 10);
							start = Math.max(0, total - suffix);
							end = total - 1;
						}
						if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
							res.writeHead(416, { "content-range": `bytes */${total}` });
							res.end();
							return true;
						}
						res.writeHead(206, {
							"content-type": mime,
							"accept-ranges": "bytes",
							"content-range": `bytes ${start}-${end}/${total}`,
							"content-length": String(end - start + 1),
							"cache-control": "no-cache",
						});
						const rs = createReadStream(resolved.targetAbs, { start, end });
						rs.on("error", () => { if (!res.writableEnded) res.end(); });
						res.on("close", () => { if (!rs.destroyed) rs.destroy(); });
						rs.pipe(res);
						return true;
					}
				}
				res.writeHead(200, {
					"content-type": mime,
					"accept-ranges": "bytes",
					"content-length": String(total),
					"cache-control": "no-cache",
				});
				const rs = createReadStream(resolved.targetAbs);
				rs.on("error", () => { if (!res.writableEnded) res.end(); });
				res.on("close", () => { if (!rs.destroyed) rs.destroy(); });
				rs.pipe(res);
				return true;
			}
			if (route === "DELETE /api/fs/entry") {
				const relPath = (query.get("path") ?? "").trim();
				if (scope.kind === "workspace") {
					const ws = resolveWorkspace(host.cwd, scope.workspace);
					if (ws) new WorkspaceRepo(ws.dir).ensureBaseline();
				}
				deleteFsEntry(host.cwd, scope, relPath);
				if (scope.kind === "workspace") {
					commitWorkspaceUserEdit(host, scope.workspace, t("删除 {path}", { path: relPath }), {
						coalesceWindowMs: 0,
						relPath,
					});
				}
				sendJson(res, 200, { ok: true, deleted: relPath });
				return true;
			}
		}

		if (!isGetOrDelete) {
			// 对 POST/PUT 读 body 并只在明确 scope=workspace|library 时接管，否则放回旧 rest.ts 处理
			// 注意：为了不重复消耗 req stream，只在 URL query 带 scope=workspace|library 或专属 V3 路径时拦截
			if (queryScope === "workspace" || queryScope === "library") {
				if (route === "POST /api/fs/upload") {
					const ct = String(req.headers["content-type"] ?? "").toLowerCase();
					const scope = parseV3FsScope(
						host.cwd,
						queryScope,
						(query.get("workspace") ?? query.get("card") ?? "").trim(),
						(query.get("lib") ?? "").trim(),
					)!;
					const createOnlyQuery = query.get("createOnly") === "1" || query.get("createOnly") === "true";
					if (ct.includes("application/json")) {
						const body = JSON.parse(await readBodyText(req)) as Record<string, unknown>;
						const dirRel = String(body.dir ?? body.dirPath ?? query.get("dir") ?? "").trim();
						const fileName = String(body.fileName ?? body.name ?? query.get("name") ?? "").trim();
						const dataBase64 = String(body.dataBase64 ?? body.base64 ?? "");
						const createOnly = createOnlyQuery || body.createOnly === true;
						if (scope.kind === "workspace") {
							const ws = resolveWorkspace(host.cwd, scope.workspace);
							if (ws) new WorkspaceRepo(ws.dir).ensureBaseline();
						}
						const saved = uploadFsBuffer(host.cwd, scope, dirRel, fileName, Buffer.from(dataBase64, "base64"), { createOnly });
						if (scope.kind === "workspace") {
							commitWorkspaceUserEdit(host, scope.workspace, t("上传 {name}", { name: fileName }), {
								coalesceWindowMs: 0,
								relPath: saved.relPath,
							});
						}
						sendJson(res, 200, { ok: true, ...saved });
						return true;
					}
					const dirRel = (query.get("dir") ?? "").trim();
					const fileName = (query.get("name") ?? "").trim() || "upload.bin";
					const buf = await readBodyBuffer(req);
					if (scope.kind === "workspace") {
						const ws = resolveWorkspace(host.cwd, scope.workspace);
						if (ws) new WorkspaceRepo(ws.dir).ensureBaseline();
					}
					const saved = uploadFsBuffer(host.cwd, scope, dirRel, fileName, buf, { createOnly: createOnlyQuery });
					if (scope.kind === "workspace") {
						commitWorkspaceUserEdit(host, scope.workspace, t("上传 {name}", { name: fileName }), {
							coalesceWindowMs: 0,
							relPath: saved.relPath,
						});
					}
					sendJson(res, 200, { ok: true, ...saved });
					return true;
				}
				const body = JSON.parse(await readBodyText(req)) as Record<string, unknown>;
				const scope = parseV3FsScope(
					host.cwd,
					queryScope,
					String(body.workspace ?? query.get("workspace") ?? body.card ?? "").trim(),
					String(body.lib ?? query.get("lib") ?? "").trim(),
				)!;
				if (route === "PUT /api/fs/preset-toggles") {
					const relPath = String(body.path ?? "").trim();
					if (!relPath) throw new Error(t("缺少文件路径"));
					const resolved = resolveFsScopeTarget(host.cwd, scope, relPath);
					if (!existsSync(resolved.targetAbs) || !statSync(resolved.targetAbs).isFile()) {
						sendJson(res, 404, { error: t("文件不存在") });
						return true;
					}
					if (scope.kind === "workspace") {
						const ws = resolveWorkspace(host.cwd, scope.workspace);
						if (ws) new WorkspaceRepo(ws.dir).ensureBaseline();
					}
					const blocks = Array.isArray(body.blocks)
						? (body.blocks as Array<{ id: string; enabled: boolean }>)
						: [];
					const payload = await patchStPresetFileToggles(host.cwd, resolved.targetAbs, resolved.relPath, blocks);
					if (scope.kind === "workspace") {
						commitWorkspaceUserEdit(host, scope.workspace, t("调整预设开关：{path}", { path: relPath }), { relPath });
					}
					sendJson(res, 200, payload);
					return true;
				}
				if (route === "PUT /api/fs/file") {
					const relPath = String(body.path ?? "").trim();
					const content = typeof body.content === "string" ? body.content : "";
					if (scope.kind === "workspace") {
						const ws = resolveWorkspace(host.cwd, scope.workspace);
						if (ws) new WorkspaceRepo(ws.dir).ensureBaseline();
					}
					const saved = writeFsFile(host.cwd, scope, relPath, content, {
						createOnly: body.createOnly === true,
					});
					if (scope.kind === "workspace") {
						commitWorkspaceUserEdit(
							host,
							scope.workspace,
							body.createOnly === true ? t("新建 {path}", { path: relPath }) : t("编辑 {path}", { path: relPath }),
							{ relPath },
						);
					}
					sendJson(res, 200, { ok: true, ...saved });
					return true;
				}
				if (route === "POST /api/fs/mkdir") {
					const relPath = String(body.path ?? "").trim();
					const created = mkdirFsDir(host.cwd, scope, relPath);
					sendJson(res, 200, { ok: true, ...created });
					return true;
				}
				if (route === "POST /api/fs/rename") {
					const from = String(body.fromPath ?? body.from ?? body.path ?? "").trim();
					const explicitTo = String(body.toPath ?? body.to ?? "").trim();
					const toName = String(body.toName ?? body.newName ?? "").trim();
					const toRel =
						explicitTo ||
						(from.includes("/") ? `${from.slice(0, from.lastIndexOf("/"))}/${toName}` : toName);
					if (scope.kind === "workspace") {
						const ws = resolveWorkspace(host.cwd, scope.workspace);
						if (ws) new WorkspaceRepo(ws.dir).ensureBaseline();
					}
					const renamed = renameFsPath(host.cwd, scope, from, toRel, {
						activeSessionFile: host.currentSessionFile?.(),
					});
					if (scope.kind === "workspace") {
						commitWorkspaceUserEdit(host, scope.workspace, t("重命名 {from} → {to}", { from, to: toRel }), {
							coalesceWindowMs: 0,
							relPath: toRel,
						});
					}
					sendJson(res, 200, { ok: true, ...renamed });
					return true;
				}
				if (route === "POST /api/fs/open-in-os") {
					const relPath = String(body.path ?? "").trim();
					const resolved = resolveFsScopeTarget(host.cwd, scope, relPath);
					const opened = openPathInOs(resolved.targetAbs);
					sendJson(res, 200, { ok: true, ...opened });
					return true;
				}
			}
		}
	}

	// ---------------- 2. 工作区生命周期 API ----------------
	switch (route) {
		case "GET /api/workspaces": {
			const current = resolveCurrentWorkspace(host.cwd);
			const list = listWorkspaces(host.cwd).map((w) => ({
				id: w.id,
				name: w.meta.name,
				cardName: w.card.name,
				mode: w.meta.mode,
				skinEnabled: w.meta.skinEnabled !== false,
				constantLoreMode: w.meta.constantLoreMode ?? "auto",
				tags: w.card.tags ?? [],
				hasCover: w.hasCover,
				sourceCard: w.meta.sourceCard ?? null,
				sessionCount: w.sessionCount,
				modified: w.modified,
				createdAt: w.meta.createdAt,
			}));
			sendJson(res, 200, {
				ok: true,
				currentWorkspaceId: current?.id ?? null,
				workspaces: list,
			});
			return true;
		}
		case "POST /api/workspaces": {
			if (refuseWhileStreaming()) return true;
			const body = JSON.parse(await readBodyText(req)) as {
				action?: "blank" | "from-archive" | "clone";
				name?: string;
				mode?: "roleplay" | "agent";
				description?: string;
				personality?: string;
				scenario?: string;
				firstMes?: string;
				archivePath?: string;
				mountEmbeddedLore?: boolean;
				sourceWorkspaceId?: string;
				includeSessionsAndState?: boolean;
				switch?: boolean;
			};
			const action = body.action ?? "blank";
			let ws;
			if (action === "from-archive") {
				if (!body.archivePath) throw new Error(t("缺少 archivePath"));
				const archiveAbs = resolve(host.cwd, body.archivePath);
				if (!insidePath(resolve(libraryCardsRoot(host.cwd)), archiveAbs)) {
					throw new Error(t("路径越界：原包必须位于角色卡库 assets/cards/ 内"));
				}
				ws = unpackArchiveToNewWorkspace(host.cwd, body.archivePath, {
					name: body.name,
					mode: body.mode,
					mountEmbeddedLore: body.mountEmbeddedLore,
				});
			} else if (action === "clone") {
				const srcId = body.sourceWorkspaceId || resolveCurrentWorkspace(host.cwd)?.id;
				if (!srcId) throw new Error(t("缺少 sourceWorkspaceId"));
				ws = cloneWorkspace(host.cwd, srcId, {
					name: body.name,
					mode: body.mode,
					includeSessionsAndState: body.includeSessionsAndState,
				});
			} else {
				ws = createBlankWorkspace(host.cwd, {
					name: body.name?.trim() || t("新角色卡"),
					mode: body.mode,
					description: body.description,
					personality: body.personality,
					scenario: body.scenario,
					firstMes: body.firstMes,
				});
			}
			if (body.switch && host.switchWorkspace) {
				await host.switchWorkspace(ws.id);
			}
			sendJson(res, 200, { ok: true, workspace: ws });
			return true;
		}
		case "POST /api/workspaces/switch": {
			if (refuseWhileStreaming()) return true;
			const body = JSON.parse(await readBodyText(req)) as {
				workspaceId?: string;
				switchSession?: boolean;
				sessionPath?: string;
			};
			const wsId = (body.workspaceId ?? "").trim();
			if (!wsId) throw new Error(t("缺少 workspaceId"));
			if (!host.switchWorkspace) throw new Error(t("当前宿主不支持切换工作区"));
			const result = await host.switchWorkspace(wsId, {
				switchSession: body.switchSession,
				sessionPath: body.sessionPath,
			});
			sendJson(res, 200, { ok: true, workspaceId: wsId, result });
			return true;
		}
		case "GET /api/workspaces/sessions": {
			const wsId = (query.get("workspaceId") ?? query.get("id") ?? "").trim();
			if (!wsId) throw new Error(t("缺少 workspaceId"));
			if (!host.listWorkspaceSessions) throw new Error(t("当前宿主不支持按工作区查询会话"));
			const rawLimit = Number(query.get("limit") ?? "20");
			const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, Math.round(rawLimit)) : 20;
			const sessions = await host.listWorkspaceSessions(wsId, limit);
			sendJson(res, 200, { ok: true, workspaceId: wsId, sessions });
			return true;
		}
		case "GET /api/global-sessions": {
			if (!host.listGlobalSessions) throw new Error(t("当前宿主不支持无工作区独立会话"));
			const sessions = await host.listGlobalSessions();
			sendJson(res, 200, {
				ok: true,
				active: host.isGlobalSessionActive?.() === true,
				scratchDir: globalWorkspaceDir(host.cwd),
				sessions,
			});
			return true;
		}
		case "POST /api/global-sessions": {
			if (refuseWhileStreaming()) return true;
			if (!host.createGlobalSession) throw new Error(t("当前宿主不支持无工作区独立会话"));
			const rawText = (await readBodyText(req)).trim();
			const body = rawText ? (JSON.parse(rawText) as { name?: string }) : {};
			const created = await host.createGlobalSession(
				typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : undefined,
			);
			sendJson(res, 200, { ok: true, ...created });
			return true;
		}
		case "POST /api/global-sessions/open": {
			if (refuseWhileStreaming()) return true;
			if (!host.openGlobalSession) throw new Error(t("当前宿主不支持无工作区独立会话"));
			const rawText = (await readBodyText(req)).trim();
			const body = rawText ? (JSON.parse(rawText) as { path?: string; id?: string; index?: number }) : {};
			const opened = await host.openGlobalSession({
				...(typeof body.path === "string" && body.path.trim() ? { path: body.path.trim() } : {}),
				...(typeof body.id === "string" && body.id.trim() ? { id: body.id.trim() } : {}),
				...(typeof body.index === "number" ? { index: body.index } : {}),
			});
			sendJson(res, 200, { ok: true, ...opened });
			return true;
		}
		case "POST /api/global-sessions/rename": {
			const body = JSON.parse(await readBodyText(req)) as { path?: string; name?: string };
			const p = (body.path ?? "").trim();
			const name = (body.name ?? "").trim();
			if (!p) throw new Error(t("缺少会话路径"));
			if (!name) throw new Error(t("名字不能为空"));
			if (!host.renameGlobalSession) throw new Error(t("当前宿主不支持无工作区独立会话"));
			await host.renameGlobalSession(p, name);
			sendJson(res, 200, { ok: true });
			return true;
		}
		case "DELETE /api/global-sessions": {
			if (refuseWhileStreaming()) return true;
			const p = (query.get("path") ?? "").trim();
			if (!p) throw new Error(t("缺少会话路径"));
			if (!host.deleteGlobalSession) throw new Error(t("当前宿主不支持无工作区独立会话"));
			await host.deleteGlobalSession(p);
			sendJson(res, 200, { ok: true });
			return true;
		}
		case "POST /api/workspaces/rename": {
			if (refuseWhileStreaming()) return true;
			const body = JSON.parse(await readBodyText(req)) as { workspaceId?: string; name?: string };
			const wsId = (body.workspaceId ?? "").trim() || resolveCurrentWorkspace(host.cwd)?.id || "";
			if (!wsId) throw new Error(t("缺少 workspaceId"));
			const updated = renameWorkspace(host.cwd, wsId, body.name ?? "");
			await host.softRefreshConfig({ syncPreset: false });
			sendJson(res, 200, { ok: true, workspace: updated });
			return true;
		}
		case "DELETE /api/workspaces": {
			if (refuseWhileStreaming()) return true;
			const wsId = (query.get("id") ?? "").trim();
			if (!wsId) throw new Error(t("缺少工作区 id"));
			const current = resolveCurrentWorkspace(host.cwd);
			const all = listWorkspaces(host.cwd);
			if (current?.id === wsId) {
				const fallback = all.find((w) => w.id !== wsId);
				if (!fallback) throw new Error(t("至少保留一个工作区"));
				if (host.switchWorkspace) await host.switchWorkspace(fallback.id);
			}
			const doomed = resolveWorkspace(host.cwd, wsId);
			if (doomed) {
				await host.cancelWorkspaceVectorSync?.(doomed.dir);
			}
			deleteWorkspace(host.cwd, wsId);
			sendJson(res, 200, { ok: true, deleted: wsId });
			return true;
		}
		case "POST /api/workspaces/pack": {
			const body = JSON.parse(await readBodyText(req)) as {
				workspaceId?: string;
				format?: "png" | "json";
				loreMode?: "card" | "all" | "none";
				targetSpec?: "chara_card_v2" | "chara_card_v3";
				saveToLibrary?: boolean;
				overwriteSource?: boolean;
				fileNameStem?: string;
				download?: boolean;
			};
			const ws = resolveCurrentWorkspace(host.cwd, body.workspaceId);
			if (!ws) throw new Error(t("工作区不存在"));
			const format = body.format === "json" ? "json" : "png";
			if (body.download) {
				const packed = packWorkspaceToCard(ws.dir, {
					format,
					loreMode: body.loreMode ?? "card",
					targetSpec: body.targetSpec,
				});
				const safeName = encodeURIComponent(`${ws.card.name || ws.meta.name}${packed.ext}`);
				res.writeHead(200, {
					"content-type": format === "png" ? "image/png" : "application/json; charset=utf-8",
					"content-disposition": `attachment; filename*=UTF-8''${safeName}`,
					"cache-control": "no-store",
				});
				res.end(packed.buffer);
				return true;
			}
			if (body.saveToLibrary === false) {
				const packed = packWorkspaceToCard(ws.dir, {
					format,
					loreMode: body.loreMode ?? "card",
					targetSpec: body.targetSpec,
				});
				const stem = (body.fileNameStem || ws.card.name || ws.meta.name || ws.id).trim();
				sendJson(res, 200, {
					ok: true,
					saved: false,
					format,
					fileName: `${stem}${packed.ext}`,
					bytes: packed.buffer.length,
				});
				return true;
			}
			const saved = packWorkspaceToLibrary(host.cwd, ws.id, {
				format,
				loreMode: body.loreMode ?? "card",
				targetSpec: body.targetSpec,
				overwriteSource: body.overwriteSource === true,
				fileNameStem: body.fileNameStem,
			});
			sendJson(res, 200, { ok: true, ...saved });
			return true;
		}
		case "POST /api/workspaces/cover": {
			const body = JSON.parse(await readBodyText(req)) as { workspaceId?: string; dataBase64?: string };
			const ws = resolveCurrentWorkspace(host.cwd, body.workspaceId);
			if (!ws) throw new Error(t("工作区不存在"));
			if (!body.dataBase64) throw new Error(t("缺少图片数据"));
			new WorkspaceRepo(ws.dir).ensureBaseline();
			setWorkspaceCover(ws.dir, Buffer.from(body.dataBase64, "base64"));
			commitWorkspaceUserEdit(host, ws.id, t("更新封面 cover.png"), { coalesceWindowMs: 0, touchesCard: true });
			sendJson(res, 200, { ok: true });
			return true;
		}
		case "GET /api/workspaces/history": {
			const ws = resolveCurrentWorkspace(host.cwd, query.get("workspaceId"));
			if (!ws) throw new Error(t("工作区不存在"));
			const scope = parseRepoScopeParam(query.get("scope") ?? "all");
			const rawLimit = Number.parseInt(query.get("limit") ?? "", 10);
			const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, rawLimit) : undefined;
			const allList = new WorkspaceRepo(ws.dir)
				.list({ scope })
				.reverse()
				.map((cp) => {
					const storyChanges = filterRepoChangeSet(cp.changed, "story");
					const cardChanges = filterRepoChangeSet(cp.changed, "card");
					return {
						id: cp.id,
						at: cp.ts,
						ts: cp.ts,
						actor: cp.actor,
						message: cp.message,
						...(cp.turnId ? { turnId: cp.turnId } : {}),
						...(cp.restoredFrom ? { restoredFrom: cp.restoredFrom } : {}),
						...(cp.restoredScope ? { restoredScope: cp.restoredScope } : {}),
						hasState: Boolean(cp.stateSha),
						hasStoryChanges: hasRepoChanges(storyChanges),
						hasCardChanges: hasRepoChanges(cardChanges),
						fileCount: Object.keys(cp.files ?? {}).length,
						changes: cp.changed,
						storyChanges,
						cardChanges,
					};
				});
			const list = limit !== undefined ? allList.slice(0, limit) : allList;
			sendJson(res, 200, { ok: true, workspaceId: ws.id, checkpoints: list });
			return true;
		}
		case "GET /api/workspaces/history/diff": {
			const ws = resolveCurrentWorkspace(host.cwd, query.get("workspaceId"));
			if (!ws) throw new Error(t("工作区不存在"));
			const id = (query.get("checkpoint") ?? query.get("id") ?? "").trim();
			if (!id) throw new Error(t("缺少 checkpointId"));
			const scope = parseRepoScopeParam(query.get("scope") ?? "all");
			const files = new WorkspaceRepo(ws.dir).diff(id, scope);
			sendJson(res, 200, { ok: true, workspaceId: ws.id, files });
			return true;
		}
		case "POST /api/workspaces/history/restore": {
			if (refuseWhileStreaming()) return true;
			const body = JSON.parse(await readBodyText(req)) as {
				workspaceId?: string;
				checkpointId?: string;
				scope?: "all" | "story" | "card" | { paths: string[] };
				includeState?: boolean;
			};
			const ws = resolveCurrentWorkspace(host.cwd, body.workspaceId);
			if (!ws) throw new Error(t("工作区不存在"));
			if (!body.checkpointId) throw new Error(t("缺少 checkpointId"));
			await host.cancelScribe?.();
			const scope = parseRepoScopeParam(body.scope ?? "all");
			const resRestore = new WorkspaceRepo(ws.dir).restore(body.checkpointId, {
				scope,
				actor: "user",
				includeState: body.includeState === true,
				onRestoreState: (buf) => {
					try {
						const parsed = JSON.parse(buf.toString("utf8"));
						writeWorkspaceState(ws.dir, parsed);
					} catch {
						/* ignore malformed state blob */
					}
				},
			});
			const activeWs = resolveCurrentWorkspace(host.cwd);
			if (body.includeState === true && activeWs && resolve(activeWs.dir) === resolve(ws.dir)) {
				host.syncDiskStateToRuntime?.();
			}
			const restoredScope: "story" | "card" | "all" =
				scope === "story" || scope === "card" || scope === "all" ? scope : "all";
			host.notifyWorkspaceRepoChanged?.(ws.dir, { restoredScope });
			await host.softRefreshConfig({ syncPreset: false });
			sendJson(res, 200, { ok: true, checkpoint: resRestore.commit });
			return true;
		}
		case "GET /api/workspaces/export": {
			const ws = resolveCurrentWorkspace(host.cwd, query.get("workspaceId"));
			if (!ws) throw new Error(t("工作区不存在"));
			const includeHistory = query.get("includeHistory") === "1" || query.get("includeHistory") === "true";
			const tmpDir = join(host.cwd, DIRS.cache, "ws-export");
			mkdirSync(tmpDir, { recursive: true });
			const tmpZip = join(tmpDir, `export-${randomUUID()}.zip`);
			const cleanup = () => {
				try { rmSync(tmpZip, { force: true }); } catch { /* ignore */ }
			};
			try {
				const out = exportWorkspaceArchive(host.cwd, ws.id, tmpZip, { includeHistory });
				const zipBytes = statSync(tmpZip).size;
				const encoded = encodeURIComponent(out.fileName);
				res.writeHead(200, {
					"content-type": "application/zip",
					"content-length": String(zipBytes),
					"content-disposition": `attachment; filename="workspace.liyuan-ws.zip"; filename*=UTF-8''${encoded}`,
					"cache-control": "no-store",
				});
				const stream = createReadStream(tmpZip);
				stream.on("error", () => {
					cleanup();
					if (!res.writableEnded) res.end();
				});
				res.once("close", cleanup);
				res.once("finish", cleanup);
				stream.pipe(res);
			} catch (err) {
				cleanup();
				throw err;
			}
			return true;
		}
		case "POST /api/workspaces/import": {
			if (refuseWhileStreaming()) return true;
			const ct = String(req.headers["content-type"] ?? "").toLowerCase();
			let zipBuf: Buffer;
			let customName = (query.get("name") ?? "").trim() || undefined;
			let shouldSwitch = query.get("switch") === "1" || query.get("switch") === "true";
			if (ct.includes("application/json")) {
				const body = JSON.parse(await readBodyText(req, 512 * 1024 * 1024)) as {
					dataBase64?: string;
					name?: string;
					switch?: boolean;
				};
				if (!body.dataBase64) throw new Error(t("缺少工作区压缩包数据"));
				zipBuf = Buffer.from(body.dataBase64, "base64");
				if (typeof body.name === "string" && body.name.trim()) customName = body.name.trim();
				if (body.switch === true) shouldSwitch = true;
			} else {
				zipBuf = await readBodyBuffer(req, 512 * 1024 * 1024);
			}
			if (!zipBuf.length) throw new Error(t("压缩包为空"));
			const tmpDir = join(host.cwd, DIRS.cache, "ws-import-upload");
			mkdirSync(tmpDir, { recursive: true });
			const tmpZip = join(tmpDir, `upload-${randomUUID()}.zip`);
			try {
				writeFileSync(tmpZip, zipBuf);
				const imported = await importWorkspaceArchive(host.cwd, tmpZip, { name: customName });
				if (shouldSwitch && host.switchWorkspace) {
					await host.switchWorkspace(imported.workspace.id, { switchSession: true });
				} else {
					await host.refreshSessionsBroadcast?.();
				}
				sendJson(res, 200, {
					ok: true,
					switched: Boolean(shouldSwitch && host.switchWorkspace),
					workspace: {
						id: imported.workspace.id,
						name: imported.workspace.meta.name,
						mode: imported.workspace.meta.lastMode ?? imported.workspace.meta.mode,
					},
					manifest: imported.manifest,
					importedFiles: imported.importedFiles,
				});
			} finally {
				rmSync(tmpZip, { force: true });
			}
			return true;
		}

		// ---------------- 3. 工作区直读概览 / 静态体检 / 预览 / 单条世界书结构化编辑 ----------------
		case "GET /api/workspace/overview": {
			const ws = resolveCurrentWorkspace(host.cwd, query.get("workspaceId"));
			if (!ws) throw new Error(t("工作区不存在"));
			sendJson(
				res,
				200,
				buildWorkspaceOverview(host.cwd, ws.dir, {
					section: query.get("section") ?? undefined,
					guide: query.get("guide") ?? undefined,
				}),
			);
			return true;
		}
		case "POST /api/workspace/check": {
			const body = JSON.parse((await readBodyText(req)) || "{}") as { workspaceId?: string };
			const ws = resolveCurrentWorkspace(host.cwd, body.workspaceId);
			if (!ws) throw new Error(t("工作区不存在"));
			sendJson(res, 200, checkWorkspaceIntegrity(ws.dir));
			return true;
		}
		case "POST /api/workspace/preview": {
			const body = JSON.parse((await readBodyText(req)) || "{}") as Record<string, unknown>;
			const ws = resolveCurrentWorkspace(host.cwd, typeof body.workspaceId === "string" ? body.workspaceId : undefined);
			if (!ws) throw new Error(t("工作区不存在"));
			const cfg = readLocalConfig(host.cwd);
			if (body.runInBrowser) {
				const report = await host.runCardPreview(body, ws.dir);
				sendJson(res, 200, { ok: true, report });
				return true;
			}
			const preview = buildWorkspacePreview(ws.dir, ws.meta.userName || cfg.userName || DEFAULT_CONFIG.userName);
			sendJson(res, 200, { ok: true, preview });
			return true;
		}
		case "POST /api/preview/report": {
			const report = JSON.parse(await readBodyText(req)) as CardPreviewReport;
			const ok = host.settleCardPreview(report);
			sendJson(res, 200, { ok });
			return true;
		}
		case "GET /api/workspace/lore/entry": {
			const scopeKind = (query.get("scope") ?? "workspace").trim();
			const scope = parseV3FsScope(
				host.cwd,
				scopeKind,
				(query.get("workspace") ?? "").trim(),
				(query.get("lib") ?? "lorebooks").trim(),
			);
			if (!scope) throw new Error(t("scope 须为 workspace 或 library"));
			const relPath = (query.get("path") ?? "").trim();
			const file = readFsFile(host.cwd, scope, relPath);
			const doc = parseLoreMarkdown(file.content, basename(relPath), 0);
			sendJson(res, 200, { ok: true, relPath: file.relPath, entry: doc, raw: file.content });
			return true;
		}
		case "PUT /api/workspace/lore/entry": {
			const body = JSON.parse(await readBodyText(req)) as {
				scope?: string;
				workspace?: string;
				lib?: string;
				path?: string;
				entry?: LoreEntryDoc;
			};
			const scope = parseV3FsScope(
				host.cwd,
				(body.scope ?? "workspace").trim(),
				(body.workspace ?? "").trim(),
				(body.lib ?? "lorebooks").trim(),
			);
			if (!scope) throw new Error(t("scope 须为 workspace 或 library"));
			const relPath = (body.path ?? "").trim();
			if (!relPath || !body.entry) throw new Error(t("缺少 path 或 entry"));
			if (scope.kind === "workspace") {
				const ws = resolveWorkspace(host.cwd, scope.workspace);
				if (ws) new WorkspaceRepo(ws.dir).ensureBaseline();
			}
			const text = formatLoreMarkdown(body.entry);
			const saved = writeFsFile(host.cwd, scope, relPath, text);
			if (scope.kind === "workspace") {
				commitWorkspaceUserEdit(host, scope.workspace, t("编辑 {path}", { path: relPath }), {
					relPath,
					touchesCard: true,
				});
			}
			sendJson(res, 200, { ok: true, ...saved, content: text });
			return true;
		}
		case "PUT /api/workspace/meta": {
			if (refuseWhileStreaming()) return true;
			const body = JSON.parse(await readBodyText(req)) as {
				workspaceId?: string;
				patch?: Record<string, unknown>;
			};
			const ws = resolveCurrentWorkspace(host.cwd, body.workspaceId);
			if (!ws) throw new Error(t("工作区不存在"));
			const p = body.patch ?? {};
			const nextMeta = { ...ws.meta, updatedAt: new Date().toISOString() };
			if (typeof p.name === "string" && p.name.trim()) nextMeta.name = p.name.trim();
			if (p.mode !== undefined) {
				if (p.mode !== "roleplay" && p.mode !== "agent") {
					throw new Error(t("mode 必须是 roleplay 或 agent"));
				}
				nextMeta.mode = p.mode;
				nextMeta.lastMode = p.mode;
			}
			if (p.greetingIndex !== undefined) {
				if (typeof p.greetingIndex !== "number" || !Number.isInteger(p.greetingIndex) || p.greetingIndex < 0) {
					throw new Error(t("greetingIndex 须为非负整数"));
				}
				nextMeta.greetingIndex = p.greetingIndex;
			}
			if (typeof p.greeting === "boolean") nextMeta.greeting = p.greeting;
			if (typeof p.skinEnabled === "boolean") nextMeta.skinEnabled = p.skinEnabled;
			if (p.constantLoreMode !== undefined) {
				if (p.constantLoreMode !== "auto" && p.constantLoreMode !== "inline" && p.constantLoreMode !== "index") {
					throw new Error(t("constantLoreMode 须为 auto、inline 或 index"));
				}
				nextMeta.constantLoreMode = p.constantLoreMode;
			}
			writeWorkspaceMeta(ws.dir, nextMeta);
			const activeWs = resolveCurrentWorkspace(host.cwd);
			if ((p.mode === "roleplay" || p.mode === "agent") && activeWs?.id === ws.id && host.switchConversationMode) {
				await host.switchConversationMode(p.mode);
			} else if (
				(p.greetingIndex !== undefined || typeof p.greeting === "boolean") &&
				activeWs?.id === ws.id &&
				host.syncWorkspaceGreeting
			) {
				await host.syncWorkspaceGreeting(ws.id);
			} else {
				await host.softRefreshConfig({ syncPreset: false });
			}
			sendJson(res, 200, { ok: true, meta: nextMeta });
			return true;
		}

		// ---------------- 4. 角色卡原包库（assets/cards/） ----------------
		case "GET /api/library/cards": {
			sendJson(res, 200, { ok: true, cards: listCardArchives(host.cwd) });
			return true;
		}
		case "GET /api/library/cards/detail": {
			const rel = (query.get("path") ?? "").trim();
			sendJson(res, 200, { ok: true, card: readCardArchiveDetail(host.cwd, rel) });
			return true;
		}
		case "POST /api/library/cards/import": {
			if (refuseWhileStreaming()) return true;
			const body = JSON.parse(await readBodyText(req)) as {
				fileName?: string;
				dataBase64?: string;
				createWorkspace?: boolean;
				mountEmbeddedLore?: boolean;
				mode?: "roleplay" | "agent";
				workspaceName?: string;
				switch?: boolean;
			};
			if (!body.dataBase64) throw new Error(t("缺少角色卡文件内容"));
			const buf = Buffer.from(body.dataBase64, "base64");
			const resImp = importCardArchive(host.cwd, buf, {
				fileName: body.fileName || "card.png",
				createWorkspace: body.createWorkspace !== false,
				mountEmbeddedLore: body.mountEmbeddedLore !== false,
				mode: body.mode,
				workspaceName: body.workspaceName,
			});
			if (body.switch && resImp.workspace && host.switchWorkspace) {
				await host.switchWorkspace(resImp.workspace.id);
			}
			sendJson(res, 200, { ok: true, ...resImp });
			return true;
		}
		case "DELETE /api/library/cards": {
			const rel = (query.get("path") ?? "").trim();
			if (!rel) throw new Error(t("缺少卡路径"));
			const root = resolve(libraryCardsRoot(host.cwd));
			const abs = resolve(host.cwd, rel);
			const diff = relative(root, abs);
			if (!diff || diff.startsWith("..") || isAbsolute(diff) || !existsSync(abs)) {
				throw new Error(t("原包不存在或路径不合法"));
			}
			const vault = assetVault(host.cwd);
			vault.trashAsset(abs);
			cardArchiveCache.delete(abs);
			if (extname(abs).toLowerCase() === ".json" && existsSync(coverSidecarOf(abs))) {
				try {
					vault.trashAsset(coverSidecarOf(abs));
				} catch {
					rmSync(coverSidecarOf(abs), { force: true });
				}
			}
			sendJson(res, 200, { ok: true, deleted: rel, trashed: true });
			return true;
		}

		// ---------------- 5. 共享世界书库（assets/lorebooks/）与按值复制 ----------------
		case "GET /api/library/lorebooks": {
			sendJson(res, 200, { ok: true, books: listLibraryLoreBooks(host.cwd) });
			return true;
		}
		case "GET /api/library/lorebooks/entries": {
			const rel = (query.get("path") ?? "").trim();
			if (!rel) throw new Error(t("缺少世界书路径"));
			const root = resolve(libraryLorebooksRoot(host.cwd));
			const abs = resolve(host.cwd, rel);
			const diff = relative(root, abs);
			if (!diff || diff.startsWith("..") || isAbsolute(diff) || !existsSync(abs)) {
				throw new Error(t("世界书不存在"));
			}
			const { meta, docs, isDir } = readAnyLoreBook(abs);
			sendJson(res, 200, { ok: true, relPath: rel, isDir, meta, entries: docs });
			return true;
		}
		case "GET /api/library/lorebooks/export": {
			const rel = (query.get("path") ?? "").trim();
			if (!rel) throw new Error(t("缺少世界书路径"));
			const root = resolve(libraryLorebooksRoot(host.cwd));
			const abs = resolve(host.cwd, rel);
			const diff = relative(root, abs);
			if (!diff || diff.startsWith("..") || isAbsolute(diff) || !existsSync(abs)) {
				throw new Error(t("世界书不存在"));
			}
			const st = statSync(abs);
			let fileName: string;
			let payload: Buffer;
			if (st.isDirectory()) {
				const { meta, docs } = readLoreBookDir(abs);
				const packed = packLoreBookToRaw(meta, docs, "st-worldinfo");
				const stem = (meta.name || basename(abs)).replace(/[\\/:*?"<>|]+/g, "_").trim() || "lorebook";
				fileName = `${stem}.json`;
				payload = Buffer.from(`${JSON.stringify(packed, null, 2)}\n`, "utf8");
			} else {
				fileName = basename(abs);
				payload = readFileSync(abs);
			}
			res.writeHead(200, {
				"content-type": "application/json; charset=utf-8",
				"content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
				"cache-control": "no-store",
			});
			res.end(payload);
			return true;
		}
		case "POST /api/library/lorebooks/convert-to-dir": {
			const body = JSON.parse(await readBodyText(req)) as { path?: string; keepSource?: boolean };
			const rel = (body.path ?? "").trim();
			if (!rel) throw new Error(t("缺少世界书路径"));
			const root = resolve(libraryLorebooksRoot(host.cwd));
			const abs = resolve(host.cwd, rel);
			const diff = relative(root, abs);
			if (!diff || diff.startsWith("..") || isAbsolute(diff) || !existsSync(abs)) {
				throw new Error(t("世界书不存在"));
			}
			if (statSync(abs).isDirectory()) {
				throw new Error(t("该世界书已经是明文目录格式"));
			}
			const { meta, docs } = readAnyLoreBook(abs);
			const preferredFolder = basename(abs, extname(abs));
			const saved = saveLoreBookToLibrary(
				root,
				{ ...meta, source: meta.source ?? "user" },
				docs,
				{ folderName: preferredFolder },
			);
			const trashedSource = body.keepSource !== true;
			if (trashedSource) {
				const vault = assetVault(host.cwd);
				vault.trashAsset(abs);
				const declAbs = declarationPathFor(abs);
				if (existsSync(declAbs)) {
					try {
						vault.trashAsset(declAbs);
					} catch {
						/* ignore */
					}
				}
			}
			sendJson(res, 200, {
				ok: true,
				folder: saved.folder,
				relPath: `${LIBRARY_LOREBOOKS_DIR}/${saved.folder}`,
				name: meta.name,
				entryCount: saved.entryCount,
				trashedSource,
			});
			return true;
		}
		case "POST /api/library/lorebooks/import": {
			const body = JSON.parse(await readBodyText(req)) as {
				name?: string;
				content?: string;
				dataBase64?: string;
			};
			const text = body.content ?? (body.dataBase64 ? Buffer.from(body.dataBase64, "base64").toString("utf8") : "");
			if (!text.trim()) throw new Error(t("世界书内容为空"));
			const raw = JSON.parse(text) as Record<string, unknown>;
			const bookName = (body.name ?? "").replace(/\.json$/i, "").trim() || (typeof raw.name === "string" ? raw.name : t("导入世界书"));
			const { meta, docs } = parseRawLoreBook(raw, bookName, "user");
			const saved = saveLoreBookToLibrary(libraryLorebooksRoot(host.cwd), meta, docs, { folderName: bookName });
			sendJson(res, 200, { ok: true, ...saved, name: meta.name });
			return true;
		}
		case "POST /api/library/lorebooks/copy-to-workspace": {
			const body = JSON.parse(await readBodyText(req)) as {
				bookPath?: string;
				workspaceId?: string;
				folderName?: string;
				selectedUids?: Array<number | string>;
				force?: boolean;
			};
			const ws = resolveCurrentWorkspace(host.cwd, body.workspaceId);
			if (!ws) throw new Error(t("工作区不存在"));
			const rel = (body.bookPath ?? "").trim();
			const root = resolve(libraryLorebooksRoot(host.cwd));
			const abs = resolve(host.cwd, rel);
			const diff = relative(root, abs);
			if (!diff || diff.startsWith("..") || isAbsolute(diff) || !existsSync(abs)) {
				throw new Error(t("世界书不存在"));
			}
			const uidSet = Array.isArray(body.selectedUids) && body.selectedUids.length > 0
				? new Set(body.selectedUids.map(String))
				: null;
			new WorkspaceRepo(ws.dir).ensureBaseline();
			const copied = copyLoreBookToWorkspace(abs, ws.dir, {
				folderName: body.folderName,
				...(uidSet ? { entryFilter: (d) => uidSet.has(String(d.uid)) } : {}),
				skipIfDuplicate: body.force !== true,
			});
			if (!copied.skippedDuplicate) {
				commitWorkspaceUserEdit(host, ws.id, t("拷入世界书「{name}」", { name: copied.bookName }), {
					coalesceWindowMs: 0,
					touchesCard: true,
				});
			}
			sendJson(res, 200, { ok: true, workspaceId: ws.id, ...copied });
			return true;
		}
		case "POST /api/workspace/lore/save-to-library": {
			const body = JSON.parse(await readBodyText(req)) as {
				workspaceId?: string;
				folder?: string;
				targetName?: string;
				overwrite?: boolean;
			};
			const ws = resolveCurrentWorkspace(host.cwd, body.workspaceId);
			if (!ws) throw new Error(t("工作区不存在"));
			const folder = (body.folder ?? "card").trim();
			const books = listWorkspaceLoreBooks(ws.dir);
			const hit = books.find((b) => b.folder === folder);
			if (!hit) throw new Error(t("工作区中找不到该世界书目录"));
			const saved = saveLoreBookToLibrary(
				libraryLorebooksRoot(host.cwd),
				{ ...hit.meta, name: body.targetName?.trim() || hit.meta.name, source: "user" },
				hit.docs,
				{ folderName: body.targetName?.trim() || hit.meta.name, overwrite: body.overwrite === true },
			);
			sendJson(res, 200, { ok: true, ...saved });
			return true;
		}
		case "DELETE /api/library/lorebooks": {
			const rel = (query.get("path") ?? "").trim();
			if (!rel) throw new Error(t("缺少世界书路径"));
			const root = resolve(libraryLorebooksRoot(host.cwd));
			const abs = resolve(host.cwd, rel);
			const diff = relative(root, abs);
			if (!diff || diff.startsWith("..") || isAbsolute(diff) || !existsSync(abs)) {
				throw new Error(t("世界书不存在"));
			}
			const vault = assetVault(host.cwd);
			const st = statSync(abs);
			if (st.isDirectory()) {
				// 将目录书内全部文件逐个移入素材回收站，最后清理空目录壳
				const walkTrash = (dir: string) => {
					for (const ent of readdirSync(dir, { withFileTypes: true })) {
						const p = join(dir, ent.name);
						if (ent.isDirectory()) walkTrash(p);
						else if (ent.isFile()) vault.trashAsset(p);
					}
				};
				walkTrash(abs);
				rmSync(abs, { recursive: true, force: true });
			} else {
				vault.trashAsset(abs);
				const declAbs = declarationPathFor(abs);
				if (existsSync(declAbs)) {
					try {
						vault.trashAsset(declAbs);
					} catch {
						/* ignore */
					}
				}
			}
			sendJson(res, 200, { ok: true, deleted: rel, trashed: true });
			return true;
		}
		case "GET /api/workspaces/sandbox-grants": {
			const wsParam = (query.get("workspace") ?? query.get("workspaceId") ?? "").trim();
			const ws = wsParam ? resolveWorkspace(host.cwd, wsParam) : resolveCurrentWorkspace(host.cwd);
			if (!ws) {
				sendJson(res, 200, { workspaceId: null, workspaceName: "", sandboxAllow: [], sandboxBashAllow: [] });
				return true;
			}
			const meta = readWorkspaceMeta(ws.dir);
			sendJson(res, 200, {
				workspaceId: ws.id,
				workspaceName: meta?.name ?? ws.id,
				sandboxAllow: meta?.sandboxAllow ?? [],
				sandboxBashAllow: meta?.sandboxBashAllow ?? [],
			});
			return true;
		}
		case "PUT /api/workspaces/sandbox-grants": {
			const parsed = JSON.parse(await readBodyText(req)) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Error(t("请求体必须是 JSON 对象"));
			}
			const body = parsed as Record<string, unknown>;
			const wsParam = String(
				body.workspaceId ?? body.workspace ?? query.get("workspace") ?? query.get("workspaceId") ?? "",
			).trim();
			const ws = wsParam ? resolveWorkspace(host.cwd, wsParam) : resolveCurrentWorkspace(host.cwd);
			if (!ws) throw new Error(t("工作区不存在"));
			const meta = readWorkspaceMeta(ws.dir);
			if (!meta) throw new Error(t("工作区元数据缺失"));
			const normAllow = (raw: string): string => {
				const s = raw.trim().replace(/\\/g, "/");
				if (!s || s.includes("\0")) return "";
				return s.length > 1 && !/^[a-zA-Z]:\/$/.test(s) ? s.replace(/\/+$/, "") : s;
			};
			const nextAllow = Array.isArray(body.sandboxAllow)
				? [...new Set(body.sandboxAllow.filter((x): x is string => typeof x === "string").map(normAllow).filter(Boolean))]
				: (meta.sandboxAllow ?? []);
			const nextBash = Array.isArray(body.sandboxBashAllow)
				? [...new Set(body.sandboxBashAllow.filter((x): x is string => typeof x === "string").map((s) => normalizeCommand(s)).filter(Boolean))]
				: (meta.sandboxBashAllow ?? []);
			const nextMeta = { ...meta };
			if (nextAllow.length > 0) nextMeta.sandboxAllow = nextAllow;
			else delete nextMeta.sandboxAllow;
			if (nextBash.length > 0) nextMeta.sandboxBashAllow = nextBash;
			else delete nextMeta.sandboxBashAllow;
			writeWorkspaceMeta(ws.dir, nextMeta);
			sendJson(res, 200, {
				ok: true,
				workspaceId: ws.id,
				workspaceName: nextMeta.name,
				sandboxAllow: nextAllow,
				sandboxBashAllow: nextBash,
			});
			return true;
		}
		default:
			return false;
	}
}

export { workspaceDirOf };
