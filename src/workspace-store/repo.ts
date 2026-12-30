/**
 * 工作区唯一模式中立版本快照仓（`<ws>/.liyuan/repo/`）。
 *
 * 设计目标（docs/PLAN-V3-UNIFIED-WORKSPACE-STORE.md）：
 * - 取代并存套娃的 `WorkspaceHistory`（`.liyuan/history/`）与 `StoryHistory`（`.liyuan/history/story/`）。
 * - 底层纯内容寻址对象仓（`objects/<sha256>`）+ 只增时间线日志（`commits.jsonl`）+ 哈希缓存（`stat-cache.json`）。
 * - 模式中立：扮演（`roleplay`）、写作（`agent`）、`@助手`（`btw`）、世界线跳转（`worldline`）与用户手改（`user`）
 *   平等写入同一本账，彻底消除双写重叠。
 * - 作用域正交：列表、行级 Diff、恢复全部按 `RepoScope`（`"all" | "story" | "card" | { paths }`）精确隔离，
 *   回滚卡源码（`"card"`）100% 不碰 `story/`，回滚正文（`"story"`）100% 不碰卡源码。
 * - 有界存储：满 `GC_TRIGGER_COMMITS`（140）自动裁剪到 `DEFAULT_KEEP_COMMITS`（100）并回收孤儿对象。
 */

import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve } from "node:path";

import { insidePath } from "../paths.ts";
import { lineDiff, type Checkpoint, type DiffLine } from "../stage/story-history.ts";
import {
	WS_META_DIR,
	WS_REPO_DIR,
	WS_STATE_DIR,
	WS_STATE_FILE,
	WS_STORY_DIR,
} from "../workspace-types.ts";

const OBJECTS_SUBDIR = "objects";
const COMMITS_FILE = "commits.jsonl";
const STAT_CACHE_FILE = "stat-cache.json";

export const DEFAULT_KEEP_COMMITS = 100;
export const GC_TRIGGER_COMMITS = 140;
export const USER_COALESCE_WINDOW_MS = 30_000;
const MAX_TEXT_DIFF_BYTES = 512 * 1024;

const BINARY_EXTS = new Set([
	".png",
	".jpg",
	".jpeg",
	".webp",
	".gif",
	".bmp",
	".ico",
	".avif",
	".mp3",
	".wav",
	".ogg",
	".m4a",
	".flac",
	".mp4",
	".webm",
	".pdf",
	".zip",
	".7z",
	".gz",
	".tar",
	".woff",
	".woff2",
	".ttf",
	".otf",
	".exe",
	".dll",
]);

export type RepoActor = "roleplay" | "agent" | "btw" | "user" | "worldline" | "system";

export type RepoScope = "all" | "story" | "card" | { paths: string[] };

export type RepoManifest = Record<string, string>;

export interface RepoChangeSet {
	added: string[];
	modified: string[];
	renamed: Array<[string, string]>;
	removed: string[];
}

export interface RepoCommit {
	id: string;
	ts: number;
	actor: RepoActor;
	message: string;
	turnId?: string;
	sessionId?: string;
	aborted?: boolean;
	restoredFrom?: string;
	restoredScope?: string;
	/** 提交当时 `.liyuan/state/state.json` 的内容哈希（存于 `objects/`），供可选联动恢复 */
	stateSha?: string;
	files: RepoManifest;
	changed: RepoChangeSet;
}

export interface RepoFileDiff {
	kind: "added" | "modified" | "renamed" | "removed";
	name: string;
	from?: string;
	hunks: DiffLine[];
	binary?: boolean;
	sizeBefore?: number;
	sizeAfter?: number;
}

export interface RepoCommitOptions {
	actor: RepoActor;
	message: string;
	turnId?: string;
	sessionId?: string;
	aborted?: boolean;
	restoredFrom?: string;
	restoredScope?: string;
	force?: boolean;
	/** 默认 true：记录 `.liyuan/state/state.json` 快照指针 */
	includeState?: boolean;
	/**
	 * 同文件短时用户手改合并窗口（毫秒）。
	 * 仅在 `actor === "user"` 且未传 `force`/`restoredFrom` 时生效；默认 30_000ms，传 0 关闭。
	 */
	coalesceWindowMs?: number;
	/** 自定义时间戳（单测用） */
	now?: number;
}

export interface RepoRestoreOptions {
	scope?: RepoScope;
	actor?: RepoActor;
	message?: string;
	/** 是否同时读出目标提交的 state.json 内容供宿主回写 */
	includeState?: boolean;
	/** 可选回调：在落新恢复提交之前把目标 state.json 写回磁盘 */
	onRestoreState?: (stateJson: Buffer) => void;
}

export interface RepoRestoreResult {
	commit: RepoCommit;
	restoredState?: Buffer;
}

export interface RepoGcResult {
	commitsBefore: number;
	commitsAfter: number;
	objectsRemoved: number;
}

interface StatCacheEntry {
	mtimeMs: number;
	size: number;
	sha: string;
}

const sha256Buf = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function atomicWriteFile(absPath: string, content: string | Buffer): void {
	mkdirSync(dirname(absPath), { recursive: true });
	const tmp = `${absPath}.${randomUUID()}.tmp`;
	writeFileSync(tmp, content);
	try {
		renameSync(tmp, absPath);
	} catch {
		try {
			writeFileSync(absPath, content);
		} finally {
			try {
				unlinkSync(tmp);
			} catch {
				/* ignore */
			}
		}
	}
}

export function normalizeRepoRelPath(raw: string): string {
	return raw.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
}

export function isStoryRepoPath(relPath: string): boolean {
	const norm = normalizeRepoRelPath(relPath);
	return norm === WS_STORY_DIR || norm.startsWith(`${WS_STORY_DIR}/`);
}

export function matchesRepoScope(relPath: string, scope: RepoScope): boolean {
	if (scope === "all") return true;
	const norm = normalizeRepoRelPath(relPath);
	if (scope === "story") return isStoryRepoPath(norm);
	if (scope === "card") return !isStoryRepoPath(norm);
	for (const rawTarget of scope.paths) {
		const target = normalizeRepoRelPath(rawTarget);
		if (!target) continue;
		if (norm === target || norm.startsWith(`${target}/`)) return true;
	}
	return false;
}

export function describeRepoScope(scope: RepoScope): string {
	if (typeof scope === "string") return scope;
	return `paths:${scope.paths.map(normalizeRepoRelPath).filter(Boolean).join(",")}`;
}

export function filterRepoManifest(manifest: RepoManifest, scope: RepoScope): RepoManifest {
	if (scope === "all") return { ...manifest };
	const out: RepoManifest = {};
	for (const [k, v] of Object.entries(manifest)) {
		if (matchesRepoScope(k, scope)) out[k] = v;
	}
	return out;
}

export function filterRepoChangeSet(changed: RepoChangeSet, scope: RepoScope): RepoChangeSet {
	if (scope === "all") {
		return {
			added: [...changed.added],
			modified: [...changed.modified],
			renamed: changed.renamed.map(([a, b]) => [a, b]),
			removed: [...changed.removed],
		};
	}
	const added = changed.added.filter((p) => matchesRepoScope(p, scope));
	const modified = changed.modified.filter((p) => matchesRepoScope(p, scope));
	const removed = changed.removed.filter((p) => matchesRepoScope(p, scope));
	const renamed: Array<[string, string]> = [];
	for (const [from, to] of changed.renamed) {
		const fromIn = matchesRepoScope(from, scope);
		const toIn = matchesRepoScope(to, scope);
		if (fromIn && toIn) renamed.push([from, to]);
		else if (toIn) added.push(to);
		else if (fromIn) removed.push(from);
	}
	added.sort(cmpStr);
	modified.sort(cmpStr);
	removed.sort(cmpStr);
	renamed.sort((a, b) => cmpStr(a[1], b[1]));
	return { added, modified, renamed, removed };
}

export function hasRepoChanges(c: RepoChangeSet): boolean {
	return c.added.length > 0 || c.modified.length > 0 || c.renamed.length > 0 || c.removed.length > 0;
}

export function diffRepoManifests(prev: RepoManifest, next: RepoManifest): RepoChangeSet {
	const addedRaw: string[] = [];
	const removedRaw: string[] = [];
	const modified: string[] = [];

	for (const [k, h] of Object.entries(next)) {
		if (!(k in prev)) addedRaw.push(k);
		else if (prev[k] !== h) modified.push(k);
	}
	for (const k of Object.keys(prev)) {
		if (!(k in next)) removedRaw.push(k);
	}

	const byHash = new Map<string, string[]>();
	for (const r of removedRaw) {
		const h = prev[r]!;
		const list = byHash.get(h);
		if (list) list.push(r);
		else byHash.set(h, [r]);
	}

	const renamed: Array<[string, string]> = [];
	const added: string[] = [];
	for (const a of addedRaw) {
		const h = next[a]!;
		const candidates = byHash.get(h);
		if (candidates?.length) {
			renamed.push([candidates.shift()!, a]);
		} else {
			added.push(a);
		}
	}
	const removed: string[] = [];
	for (const left of byHash.values()) removed.push(...left);

	added.sort(cmpStr);
	modified.sort(cmpStr);
	removed.sort(cmpStr);
	renamed.sort((a, b) => cmpStr(a[1], b[1]));
	return { added, modified, renamed, removed };
}

function isBinaryContent(relPath: string, buf: Buffer): boolean {
	if (BINARY_EXTS.has(extname(relPath).toLowerCase())) return true;
	if (buf.length > MAX_TEXT_DIFF_BYTES) return true;
	const probeLen = Math.min(buf.length, 8192);
	for (let i = 0; i < probeLen; i++) {
		if (buf[i] === 0) return true;
	}
	return false;
}

/** 递归收集工作区可见文件（排除 `.liyuan/`、软链与 `*.tmp` 临时文件） */
function collectVisibleFiles(workspaceDir: string, relPrefix = ""): string[] {
	const absDir = relPrefix ? join(workspaceDir, relPrefix) : workspaceDir;
	if (!existsSync(absDir)) return [];
	const out: string[] = [];
	let entries: Array<{ name: string; isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }>;
	try {
		entries = readdirSync(absDir, { withFileTypes: true, encoding: "utf8" });
	} catch {
		return [];
	}
	for (const ent of entries) {
		if (!relPrefix && ent.name === WS_META_DIR) continue;
		if (ent.name.endsWith(".tmp")) continue;
		if (ent.isSymbolicLink()) continue;
		const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
		if (ent.isDirectory()) {
			out.push(...collectVisibleFiles(workspaceDir, rel));
		} else if (ent.isFile()) {
			out.push(rel);
		}
	}
	return out.sort(cmpStr);
}

/** 提取单文件改动路径（仅当此次改动严格只修改了 1 个已有文件时返回该路径） */
function singleModifiedFileOf(c: RepoChangeSet): string | null {
	if (c.added.length === 0 && c.removed.length === 0 && c.renamed.length === 0 && c.modified.length === 1) {
		return c.modified[0]!;
	}
	return null;
}

export class WorkspaceRepo {
	readonly workspaceDir: string;
	readonly root: string;
	readonly objectsDir: string;
	readonly logPath: string;
	readonly statCachePath: string;

	constructor(workspaceDir: string) {
		this.workspaceDir = workspaceDir;
		this.root = join(workspaceDir, WS_META_DIR, WS_REPO_DIR);
		this.objectsDir = join(this.root, OBJECTS_SUBDIR);
		this.logPath = join(this.root, COMMITS_FILE);
		this.statCachePath = join(this.root, STAT_CACHE_FILE);
	}

	private objectPath(sha: string): string {
		return join(this.objectsDir, sha);
	}

	private writeBlob(buf: Buffer): string {
		const sha = sha256Buf(buf);
		const p = this.objectPath(sha);
		if (!existsSync(p)) {
			atomicWriteFile(p, buf);
		}
		return sha;
	}

	readBlob(sha: string): Buffer | null {
		if (!/^[a-f0-9]{64}$/.test(sha)) return null;
		const p = this.objectPath(sha);
		if (!existsSync(p)) return null;
		return readFileSync(p);
	}

	private loadStatCache(): Record<string, StatCacheEntry> {
		if (!existsSync(this.statCachePath)) return {};
		try {
			const raw = JSON.parse(readFileSync(this.statCachePath, "utf8")) as unknown;
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
			return raw as Record<string, StatCacheEntry>;
		} catch {
			return {};
		}
	}

	private saveStatCache(cache: Record<string, StatCacheEntry>): void {
		try {
			atomicWriteFile(this.statCachePath, JSON.stringify(cache));
		} catch {
			/* 缓存写失败不影响正确性 */
		}
	}

	private snapshotStateSha(): string | undefined {
		const stateAbs = join(this.workspaceDir, WS_META_DIR, WS_STATE_DIR, WS_STATE_FILE);
		if (!existsSync(stateAbs)) return undefined;
		try {
			const st = lstatSync(stateAbs);
			if (!st.isFile() || st.isSymbolicLink()) return undefined;
			return this.writeBlob(readFileSync(stateAbs));
		} catch {
			return undefined;
		}
	}

	/** 扫描并把全部可见文件写入对象仓（带 Git 式 racy-clean mtime+size 哈希缓存） */
	snapshotVisibleFiles(): RepoManifest {
		const prevCache = this.loadStatCache();
		const nextCache: Record<string, StatCacheEntry> = {};
		const manifest: RepoManifest = {};
		const nowMs = Date.now();
		let cacheDirty = false;

		for (const rel of collectVisibleFiles(this.workspaceDir)) {
			const abs = join(this.workspaceDir, rel);
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(abs);
			} catch {
				continue;
			}
			const mtimeMs = Math.trunc(st.mtimeMs);
			const size = st.size;
			const cached = prevCache[rel];
			// 距今不足 1.5s 的文件存在同毫秒等字节覆写（racy-clean）可能，强制重算哈希确保不漏检
			const isRacyClean = nowMs - mtimeMs < 1500;
			if (
				!isRacyClean &&
				cached &&
				cached.mtimeMs === mtimeMs &&
				cached.size === size &&
				existsSync(this.objectPath(cached.sha))
			) {
				manifest[rel] = cached.sha;
				nextCache[rel] = cached;
				continue;
			}
			const buf = readFileSync(abs);
			const sha = this.writeBlob(buf);
			manifest[rel] = sha;
			nextCache[rel] = { mtimeMs, size, sha };
			cacheDirty = true;
		}

		if (!cacheDirty && Object.keys(prevCache).length !== Object.keys(nextCache).length) {
			cacheDirty = true;
		}
		if (cacheDirty) this.saveStatCache(nextCache);
		return manifest;
	}

	/** 读取全量提交（按时间正序） */
	list(filter?: { scope?: RepoScope; limit?: number }): RepoCommit[] {
		if (!existsSync(this.logPath)) return [];
		const all: RepoCommit[] = [];
		for (const line of readFileSync(this.logPath, "utf8").split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			try {
				const c = JSON.parse(trimmed) as RepoCommit;
				if (c && typeof c.id === "string" && c.files && typeof c.files === "object" && c.changed) {
					all.push(c);
				}
			} catch {
				/* 损坏尾部行跳过，不拖垮整仓 */
			}
		}
		const scope = filter?.scope ?? "all";
		const scoped = scope === "all" ? all : all.filter((c) => hasRepoChanges(filterRepoChangeSet(c.changed, scope)));
		if (filter?.limit && filter.limit > 0 && scoped.length > filter.limit) {
			return scoped.slice(scoped.length - filter.limit);
		}
		return scoped;
	}

	get(id: string): RepoCommit | undefined {
		return this.list().find((c) => c.id === id);
	}

	latest(scope: RepoScope = "all"): RepoCommit | undefined {
		const items = this.list({ scope });
		return items.length > 0 ? items[items.length - 1] : undefined;
	}

	byTurn(turnId: string): RepoCommit | undefined {
		const all = this.list();
		for (let i = all.length - 1; i >= 0; i--) {
			if (all[i]!.turnId === turnId) return all[i];
		}
		return undefined;
	}

	/** 若尚未有任何提交且磁盘存在可见文件，自动落一条初始基线提交，确保首次修改即可回退 */
	ensureBaseline(message = "初始化工作区基线"): RepoCommit | null {
		if (this.list().length > 0) return null;
		const files = collectVisibleFiles(this.workspaceDir);
		if (files.length === 0) return null;
		return this.commit({ actor: "system", message, force: true });
	}

	/** 提交一次工作区快照；无可见文件变动时返回 null（force=true 除外） */
	commit(opts: RepoCommitOptions): RepoCommit | null {
		const all = this.list();
		const prev = all.length > 0 ? all[all.length - 1] : undefined;
		const nextFiles = this.snapshotVisibleFiles();
		const changed = diffRepoManifests(prev?.files ?? {}, nextFiles);
		if (!opts.force && !hasRepoChanges(changed)) return null;

		const now = opts.now ?? Date.now();
		const stateSha = opts.includeState === false ? undefined : this.snapshotStateSha();

		// 30 秒内同一文件的连续用户手改自动合并到最新一条（始终保留 all[len-2] 改前基线）
		const coalesceMs = opts.coalesceWindowMs ?? (opts.actor === "user" ? USER_COALESCE_WINDOW_MS : 0);
		if (
			coalesceMs > 0 &&
			opts.actor === "user" &&
			!opts.force &&
			!opts.restoredFrom &&
			all.length >= 2 &&
			prev &&
			prev.actor === "user" &&
			!prev.restoredFrom &&
			now - prev.ts <= coalesceMs
		) {
			const prevSingle = singleModifiedFileOf(prev.changed);
			const curSingle = singleModifiedFileOf(changed);
			if (prevSingle && curSingle && prevSingle === curSingle) {
				const base = all[all.length - 2]!;
				if (nextFiles[curSingle] !== base.files[curSingle]) {
					const mergedChanged = diffRepoManifests(base.files, nextFiles);
					const updated: RepoCommit = {
						...prev,
						ts: now,
						message: opts.message || prev.message,
						...(stateSha ? { stateSha } : {}),
						files: nextFiles,
						changed: mergedChanged,
					};
					all[all.length - 1] = updated;
					atomicWriteFile(this.logPath, `${all.map((c) => JSON.stringify(c)).join("\n")}\n`);
					return updated;
				}
			}
		}

		const commit: RepoCommit = {
			id: `c-${now.toString(36)}-${createHash("sha256").update(`${now}:${Math.random()}`).digest("hex").slice(0, 6)}`,
			ts: now,
			actor: opts.actor,
			message: opts.message,
			...(opts.turnId ? { turnId: opts.turnId } : {}),
			...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
			...(opts.aborted ? { aborted: true } : {}),
			...(opts.restoredFrom ? { restoredFrom: opts.restoredFrom } : {}),
			...(opts.restoredScope ? { restoredScope: opts.restoredScope } : {}),
			...(stateSha ? { stateSha } : {}),
			files: nextFiles,
			changed,
		};

		mkdirSync(this.root, { recursive: true });
		appendFileSync(this.logPath, `${JSON.stringify(commit)}\n`, "utf8");

		if (all.length + 1 >= GC_TRIGGER_COMMITS) {
			try {
				this.gc({ keepCommits: DEFAULT_KEEP_COMMITS });
			} catch {
				/* GC 失败不影响提交成功 */
			}
		}
		return commit;
	}

	/** 计算某提交相对其前驱在指定 scope 内的逐文件 Diff（二进制文件安全降级） */
	diff(commitId: string, scope: RepoScope = "all"): RepoFileDiff[] {
		const all = this.list();
		const idx = all.findIndex((c) => c.id === commitId);
		if (idx < 0) throw new Error(`找不到检查点：${commitId}`);
		const cur = all[idx]!;
		const prevFiles = idx > 0 ? filterRepoManifest(all[idx - 1]!.files, scope) : {};
		const curFiles = filterRepoManifest(cur.files, scope);
		const delta = diffRepoManifests(prevFiles, curFiles);

		const out: RepoFileDiff[] = [];
		const read = (sha: string | undefined): Buffer => (sha ? this.readBlob(sha) ?? Buffer.alloc(0) : Buffer.alloc(0));

		for (const name of delta.added) {
			const buf = read(curFiles[name]);
			if (isBinaryContent(name, buf)) {
				out.push({ kind: "added", name, hunks: [], binary: true, sizeBefore: 0, sizeAfter: buf.length });
			} else {
				out.push({ kind: "added", name, hunks: lineDiff("", buf.toString("utf8")) });
			}
		}
		for (const name of delta.modified) {
			const before = read(prevFiles[name]);
			const after = read(curFiles[name]);
			if (isBinaryContent(name, before) || isBinaryContent(name, after)) {
				out.push({
					kind: "modified",
					name,
					hunks: [],
					binary: true,
					sizeBefore: before.length,
					sizeAfter: after.length,
				});
			} else {
				out.push({ kind: "modified", name, hunks: lineDiff(before.toString("utf8"), after.toString("utf8")) });
			}
		}
		for (const [from, to] of delta.renamed) {
			out.push({ kind: "renamed", name: to, from, hunks: [] });
		}
		for (const name of delta.removed) {
			const before = read(prevFiles[name]);
			if (isBinaryContent(name, before)) {
				out.push({ kind: "removed", name, hunks: [], binary: true, sizeBefore: before.length, sizeAfter: 0 });
			} else {
				out.push({ kind: "removed", name, hunks: lineDiff(before.toString("utf8"), "") });
			}
		}
		return out;
	}

	/**
	 * 按作用域精确恢复到指定检查点：
	 * - 严格只触碰落在 `scope` 内的文件（`scope:"card"` 绝不删 `story/`，`scope:"story"` 绝不碰卡源码）；
	 * - 写盘前先全量校验所需对象存在，杜绝写一半失败破坏现场；
	 * - 恢复动作本身强制落一条新提交，任何恢复均可再撤销。
	 */
	restore(commitId: string, opts?: RepoRestoreOptions): RepoRestoreResult {
		const scope: RepoScope = opts?.scope ?? "all";
		const target = this.get(commitId);
		if (!target) throw new Error(`找不到检查点：${commitId}`);

		const wsRootAbs = resolve(this.workspaceDir);
		const assertSafeRel = (rel: string): string => {
			const norm = rel.replace(/\\/g, "/");
			if (
				!norm ||
				norm.startsWith("/") ||
				/^[a-zA-Z]:/.test(norm) ||
				norm.includes("\0")
			) {
				throw new Error(`检查点包含非法路径：${rel}`);
			}
			const segs = norm.split("/");
			if (segs.some((s) => !s || s === "." || s === "..")) {
				throw new Error(`检查点包含路径穿越段：${rel}`);
			}
			if (segs[0]!.toLowerCase() === WS_META_DIR.toLowerCase()) {
				throw new Error(`检查点禁止覆盖内部目录：${rel}`);
			}
			const abs = resolve(wsRootAbs, norm);
			if (!insidePath(wsRootAbs, abs)) {
				throw new Error(`检查点目标越界：${rel}`);
			}
			return abs;
		};

		const targetScoped = filterRepoManifest(target.files, scope);
		const payloads = new Map<string, { abs: string; buf: Buffer }>();
		for (const [rel, sha] of Object.entries(targetScoped)) {
			const abs = assertSafeRel(rel);
			const buf = this.readBlob(sha);
			if (!buf) throw new Error(`快照对象缺失：${rel} (${sha.slice(0, 8)})`);
			payloads.set(rel, { abs, buf });
		}

		let restoredState: Buffer | undefined;
		if (opts?.includeState && target.stateSha) {
			const stateBuf = this.readBlob(target.stateSha);
			if (stateBuf) restoredState = stateBuf;
		}

		// 只删除属于 scope 且不在目标清单中的当前文件，并顺手清理由此变空的子目录
		const currentFiles = collectVisibleFiles(this.workspaceDir).filter((rel) => matchesRepoScope(rel, scope));
		const touchedDirs = new Set<string>();
		for (const rel of currentFiles) {
			if (!(rel in targetScoped)) {
				const abs = assertSafeRel(rel);
				rmSync(abs, { force: true });
				touchedDirs.add(dirname(abs));
			}
		}
		const wsRootNorm = this.workspaceDir.replace(/[\\/]+$/, "");
		const storyRootNorm = join(this.workspaceDir, WS_STORY_DIR).replace(/[\\/]+$/, "");
		for (const startDir of touchedDirs) {
			let cur = startDir.replace(/[\\/]+$/, "");
			while (cur.length > wsRootNorm.length && cur.startsWith(wsRootNorm) && cur !== storyRootNorm) {
				try {
					if (readdirSync(cur).length > 0) break;
					rmSync(cur, { recursive: true, force: true });
				} catch {
					break;
				}
				cur = dirname(cur).replace(/[\\/]+$/, "");
			}
		}

		// 只写回属于 scope 的目标文件（内容一致时跳过写盘）
		for (const { abs, buf } of payloads.values()) {
			if (existsSync(abs)) {
				try {
					const existing = readFileSync(abs);
					if (existing.equals(buf)) continue;
				} catch {
					/* fall through and write */
				}
			}
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, buf);
		}

		if (restoredState && opts?.onRestoreState) {
			opts.onRestoreState(restoredState);
		}

		const scopeDesc = describeRepoScope(scope);
		const commit =
			this.commit({
				actor: opts?.actor ?? "user",
				message: opts?.message || `恢复到「${target.message}」`,
				restoredFrom: commitId,
				restoredScope: scopeDesc,
				force: true,
				coalesceWindowMs: 0,
			}) ?? target;

		return { commit, ...(restoredState ? { restoredState } : {}) };
	}

	/** 裁剪旧提交并回收孤儿对象，保证磁盘体积有界 */
	gc(opts?: { keepCommits?: number; pinnedIds?: ReadonlySet<string> }): RepoGcResult {
		const all = this.list();
		const keepCount = Math.max(1, opts?.keepCommits ?? DEFAULT_KEEP_COMMITS);
		const pinned = opts?.pinnedIds ?? new Set<string>();
		const cutoff = Math.max(0, all.length - keepCount);
		const kept = all.filter((c, idx) => idx >= cutoff || pinned.has(c.id));

		const liveHashes = new Set<string>();
		for (const c of kept) {
			for (const sha of Object.values(c.files)) liveHashes.add(sha);
			if (c.stateSha) liveHashes.add(c.stateSha);
		}

		if (kept.length !== all.length) {
			atomicWriteFile(this.logPath, kept.length ? `${kept.map((c) => JSON.stringify(c)).join("\n")}\n` : "");
		}

		let objectsRemoved = 0;
		if (existsSync(this.objectsDir)) {
			for (const ent of readdirSync(this.objectsDir, { withFileTypes: true })) {
				if (!ent.isFile()) continue;
				if (!liveHashes.has(ent.name)) {
					rmSync(join(this.objectsDir, ent.name), { force: true });
					objectsRemoved += 1;
				}
			}
		}

		return {
			commitsBefore: all.length,
			commitsAfter: kept.length,
			objectsRemoved,
		};
	}
}

const stripStoryPrefix = (rel: string): string => {
	const norm = normalizeRepoRelPath(rel);
	return norm.startsWith(`${WS_STORY_DIR}/`) ? norm.slice(WS_STORY_DIR.length + 1) : norm;
};

/**
 * 将 `WorkspaceRepo` 提交投影为经典 `Checkpoint` 形状（供阅读器 `StoryPane` 与 `STORY_CHECKPOINT_TYPE` 兼容消费）：
 * 仅提取 `story/` 前缀并剥离 `story/`，同时保留原 commitId、turnId、message、aborted 与 restoredFrom。
 */
export function repoCommitToStoryCheckpoint(commit: RepoCommit): Checkpoint {
	const storyFiles: Record<string, string> = {};
	for (const [rel, sha] of Object.entries(commit.files)) {
		if (isStoryRepoPath(rel)) storyFiles[stripStoryPrefix(rel)] = sha;
	}
	const filtered = filterRepoChangeSet(commit.changed, "story");
	const author: Checkpoint["author"] =
		commit.actor === "roleplay" || commit.actor === "worldline"
			? "roleplay"
			: commit.actor === "agent" || commit.actor === "btw"
				? "agent"
				: "user";
	return {
		id: commit.id,
		ts: commit.ts,
		author,
		...(commit.turnId ? { turnId: commit.turnId } : {}),
		message: commit.message,
		...(commit.aborted ? { aborted: true } : {}),
		...(commit.restoredFrom ? { restoredFrom: commit.restoredFrom } : {}),
		files: storyFiles,
		changed: {
			added: filtered.added.map(stripStoryPrefix),
			modified: filtered.modified.map(stripStoryPrefix),
			renamed: filtered.renamed.map(([a, b]) => [stripStoryPrefix(a), stripStoryPrefix(b)]),
			removed: filtered.removed.map(stripStoryPrefix),
		},
	};
}
