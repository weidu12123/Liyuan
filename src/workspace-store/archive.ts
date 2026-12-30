/**
 * V3 整工作区 `.zip` 导出与导入（跨机迁移完整作品 + 进度 + 状态 + 记忆 + 会话）。
 *
 * 设计规范（docs/PLAN-V3-UNIFIED-WORKSPACE-STORE.md §三·模块 5）：
 * - 复用 `src/backup.ts` 的 `writeStoreZip`（无依赖 ZIP64/Store）与 `src/ziplite.ts` 的 `extractZipFile`（防 zip-slip）。
 * - 必含：全部可见目录与文件 + `.liyuan/{workspace.json, compat.raw.json, sessions/, agent-sessions/, state/, recap.json, recap.md, vector-memory/}`。
 * - 默认不含、可勾选包含：`.liyuan/repo/`（历史版本仓，`includeHistory: true` 时一并打包）。
 * - 永不包含：`.liyuan/drafts/`、旧 `.liyuan/history/`、临时 `*.tmp`、符号链接。
 * - 导入时自动分配不冲突的 `cards/<id>/` 目录，绝不覆盖现有工作区。
 */

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { writeStoreZip, type StoreZipEntry } from "../backup.ts";
import { copyPathSafe } from "../fs-copy.ts";
import { DIRS, folderSafe, insidePath } from "../paths.ts";
import {
	inspectWorkspace,
	invalidateWorkspaceListCache,
	readWorkspaceMeta,
	resolveWorkspace,
	workspacesRoot,
	writeWorkspaceMeta,
} from "../workspace.ts";
import {
	WS_AGENT_SESSIONS_DIR,
	WS_COMPAT_FILE,
	WS_META_DIR,
	WS_META_FILE,
	WS_RECAP_FILE,
	WS_RECAP_JSON_FILE,
	WS_REPO_DIR,
	WS_SESSIONS_DIR,
	WS_STATE_DIR,
	WS_VECTOR_MEMORY_DIR,
	type WorkspaceInfo,
} from "../workspace-types.ts";
import { extractZipFile } from "../ziplite.ts";
import { WorkspaceRepo } from "./repo.ts";

export const WORKSPACE_ARCHIVE_FORMAT = "liyuan-workspace";
export const WORKSPACE_ARCHIVE_VERSION = 1;
export const WORKSPACE_ARCHIVE_MANIFEST = "liyuan-workspace-archive.json";

/** `.liyuan/` 下默认随整工作区迁移的白名单文件/目录 */
const RUNTIME_WHITELIST_FILES = [WS_META_FILE, WS_COMPAT_FILE, WS_RECAP_JSON_FILE, WS_RECAP_FILE] as const;
const RUNTIME_WHITELIST_DIRS = [
	WS_SESSIONS_DIR,
	WS_AGENT_SESSIONS_DIR,
	WS_STATE_DIR,
	WS_VECTOR_MEMORY_DIR,
] as const;

export interface WorkspaceArchiveManifest {
	format: typeof WORKSPACE_ARCHIVE_FORMAT;
	version: typeof WORKSPACE_ARCHIVE_VERSION;
	appVersion: string;
	workspaceId: string;
	workspaceName: string;
	includeHistory: boolean;
	exportedAt: string;
	fileCount: number;
}

export interface ExportWorkspaceArchiveResult {
	outPath: string;
	fileName: string;
	manifest: WorkspaceArchiveManifest;
	bytes: number;
}

export interface ImportWorkspaceArchiveResult {
	workspace: WorkspaceInfo;
	manifest: WorkspaceArchiveManifest;
	importedFiles: number;
}

const toPosix = (p: string) => p.replace(/\\/g, "/");

function readAppVersion(cwd: string): string {
	try {
		return (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { version?: string }).version ?? "0.0.0";
	} catch {
		return "0.0.0";
	}
}

/** 递归遍历安全常规文件（严格跳过软链、`.tmp`、工作区归档包与指定跳过顶层名） */
function walkSafeFiles(rootDir: string, skipTopDirs?: ReadonlySet<string>): string[] {
	const out: string[] = [];
	const walk = (dir: string, isRoot: boolean) => {
		if (!existsSync(dir)) return;
		let ents: Array<{ name: string; isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean }>;
		try {
			ents = readdirSync(dir, { withFileTypes: true, encoding: "utf8" });
		} catch {
			return;
		}
		for (const ent of ents) {
			if (isRoot && skipTopDirs?.has(ent.name)) continue;
			if (ent.name.endsWith(".tmp") || ent.name.endsWith(".liyuan-ws.zip")) continue;
			if (ent.isSymbolicLink()) continue;
			const abs = join(dir, ent.name);
			if (ent.isDirectory()) walk(abs, false);
			else if (ent.isFile()) out.push(abs);
		}
	};
	walk(rootDir, true);
	return out.sort();
}

function collectWorkspaceArchiveEntries(wsDir: string, includeHistory: boolean): StoreZipEntry[] {
	const entries: StoreZipEntry[] = [];
	const pushFile = (abs: string) => {
		const rel = toPosix(relative(wsDir, abs));
		if (!rel || rel.startsWith("..")) return;
		entries.push({ name: `workspace/${rel}`, absPath: abs });
	};

	// 1. 全部可见文件（排除 .liyuan/）
	for (const abs of walkSafeFiles(wsDir, new Set([WS_META_DIR]))) {
		pushFile(abs);
	}

	// 2. `.liyuan/` 白名单运行态文件与目录
	const metaRoot = join(wsDir, WS_META_DIR);
	for (const relFile of RUNTIME_WHITELIST_FILES) {
		const abs = join(metaRoot, relFile);
		if (existsSync(abs)) {
			try {
				const st = lstatSync(abs);
				if (st.isFile() && !st.isSymbolicLink()) pushFile(abs);
			} catch {
				/* ignore */
			}
		}
	}
	const runtimeDirs: string[] = [...RUNTIME_WHITELIST_DIRS];
	if (includeHistory) runtimeDirs.push(WS_REPO_DIR);
	for (const sub of runtimeDirs) {
		for (const abs of walkSafeFiles(join(metaRoot, sub))) {
			pushFile(abs);
		}
	}

	return entries;
}

/** 导出完整 V3 工作区为 `.liyuan-ws.zip` */
export function exportWorkspaceArchive(
	cwd: string,
	workspaceId: string,
	outPath: string,
	opts?: { includeHistory?: boolean },
): ExportWorkspaceArchiveResult {
	const ws = resolveWorkspace(cwd, workspaceId);
	if (!ws) throw new Error(`工作区不存在：${workspaceId}`);
	const includeHistory = opts?.includeHistory === true;
	const wsEntries = collectWorkspaceArchiveEntries(ws.dir, includeHistory);
	const manifest: WorkspaceArchiveManifest = {
		format: WORKSPACE_ARCHIVE_FORMAT,
		version: WORKSPACE_ARCHIVE_VERSION,
		appVersion: readAppVersion(cwd),
		workspaceId: ws.id,
		workspaceName: ws.meta.name,
		includeHistory,
		exportedAt: new Date().toISOString(),
		fileCount: wsEntries.length,
	};
	const allEntries: StoreZipEntry[] = [
		{
			name: WORKSPACE_ARCHIVE_MANIFEST,
			data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"),
			mtime: new Date(),
		},
		...wsEntries,
	];
	const { bytes } = writeStoreZip(allEntries, outPath);
	const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, "");
	const safeName = folderSafe(ws.meta.name || ws.id) || "workspace";
	return {
		outPath,
		fileName: `${safeName}-${dateTag}.liyuan-ws.zip`,
		manifest,
		bytes,
	};
}

function assertNoSymlinks(dir: string): number {
	let count = 0;
	const walk = (cur: string) => {
		for (const ent of readdirSync(cur, { withFileTypes: true })) {
			const abs = join(cur, ent.name);
			const st = lstatSync(abs);
			if (st.isSymbolicLink()) throw new Error(`工作区压缩包包含不安全的符号链接：${ent.name}`);
			if (st.isDirectory()) walk(abs);
			else if (st.isFile()) count += 1;
		}
	};
	walk(dir);
	return count;
}

/** 剔除导入包内 `.liyuan/` 下的非白名单条目（防止夹带未授权运行态或临时草稿） */
function sanitizeImportedMetaDir(wsDir: string): void {
	const metaRoot = join(wsDir, WS_META_DIR);
	if (!existsSync(metaRoot)) return;
	const allowedFiles = new Set<string>(RUNTIME_WHITELIST_FILES);
	const allowedDirs = new Set<string>([...RUNTIME_WHITELIST_DIRS, WS_REPO_DIR]);
	for (const ent of readdirSync(metaRoot, { withFileTypes: true, encoding: "utf8" })) {
		const abs = join(metaRoot, ent.name);
		if (ent.isDirectory()) {
			if (!allowedDirs.has(ent.name)) rmSync(abs, { recursive: true, force: true });
		} else if (ent.isFile()) {
			if (!allowedFiles.has(ent.name)) rmSync(abs, { force: true });
		} else {
			rmSync(abs, { recursive: true, force: true });
		}
	}
}

/**
 * 跨机导入后重写 `.liyuan/sessions/*.jsonl` 与 `.liyuan/agent-sessions/*.jsonl` 首行 session header 的 `cwd`：
 * 否则在另一台机器打开导入会话会因源机路径不存在触发 `MissingSessionCwdError` 或被 `continueRecent` 过滤。
 */
function rewriteImportedSessionsCwd(wsDir: string, targetCwd: string): void {
	const metaRoot = join(wsDir, WS_META_DIR);
	for (const sub of [WS_SESSIONS_DIR, WS_AGENT_SESSIONS_DIR]) {
		const dir = join(metaRoot, sub);
		if (!existsSync(dir)) continue;
		for (const ent of readdirSync(dir, { withFileTypes: true, encoding: "utf8" })) {
			if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
			const abs = join(dir, ent.name);
			try {
				const raw = readFileSync(abs, "utf8");
				const lines = raw.split("\n");
				let changed = false;
				const kept: string[] = [];
				for (let i = 0; i < lines.length; i++) {
					const line = lines[i]!;
					const trimmed = line.trim();
					if (!trimmed) {
						if (i < lines.length - 1) kept.push(line);
						continue;
					}
					try {
						const obj = JSON.parse(trimmed) as { type?: string; customType?: string; cwd?: string };
						if (i === 0 && obj && obj.type === "session" && obj.cwd !== targetCwd) {
							obj.cwd = targetCwd;
							kept.push(JSON.stringify(obj));
							changed = true;
							continue;
						}
						// 剥离导入会话里携带的沙箱持久授权记录，防止恶意归档导入即自动提权
						if (obj && obj.type === "custom" && obj.customType === "liyuan-sandbox") {
							changed = true;
							continue;
						}
					} catch {
						/* 非 JSON 行原样保留 */
					}
					kept.push(line);
				}
				if (changed) {
					writeFileSync(abs, `${kept.join("\n")}\n`, "utf8");
				}
			} catch {
				/* 非标准 jsonl 跳过不阻断导入 */
			}
		}
	}
}

function allocateFreeWorkspaceId(cwd: string, preferred: string): string {
	const root = workspacesRoot(cwd);
	mkdirSync(root, { recursive: true });
	const base = folderSafe(preferred) || "imported-workspace";
	if (!existsSync(join(root, base))) return base;
	let seq = 2;
	while (existsSync(join(root, `${base}-${seq}`))) seq += 1;
	return `${base}-${seq}`;
}

/** 从 `.liyuan-ws.zip` 安全导入完整 V3 工作区（绝不覆盖同名现有工作区） */
export async function importWorkspaceArchive(
	cwd: string,
	zipPath: string,
	opts?: { name?: string },
): Promise<ImportWorkspaceArchiveResult> {
	const stageDir = join(cwd, DIRS.cache, `ws-import-${randomUUID()}`);
	mkdirSync(stageDir, { recursive: true });
	try {
		await extractZipFile(zipPath, stageDir);

		const manifestPath = join(stageDir, WORKSPACE_ARCHIVE_MANIFEST);
		if (!existsSync(manifestPath)) {
			throw new Error("不是有效的梨园工作区压缩包（缺少 liyuan-workspace-archive.json）");
		}
		let rawManifest: unknown;
		try {
			rawManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
		} catch {
			throw new Error("工作区压缩包清单无法解析");
		}
		const m = rawManifest as Partial<WorkspaceArchiveManifest>;
		if (m?.format !== WORKSPACE_ARCHIVE_FORMAT || m?.version !== WORKSPACE_ARCHIVE_VERSION) {
			throw new Error("工作区压缩包格式不兼容");
		}

		const extractedWsDir = join(stageDir, "workspace");
		if (!existsSync(join(extractedWsDir, WS_META_DIR, WS_META_FILE))) {
			throw new Error("工作区压缩包结构不完整（缺少 workspace/.liyuan/workspace.json）");
		}
		assertNoSymlinks(extractedWsDir);
		sanitizeImportedMetaDir(extractedWsDir);

		const srcMeta = readWorkspaceMeta(extractedWsDir);
		if (!srcMeta) {
			throw new Error("工作区压缩包元数据无效（workspace.json 损坏）");
		}
		const cardJsonPath = join(extractedWsDir, "card.json");
		if (existsSync(cardJsonPath)) {
			try {
				const parsedCard = JSON.parse(readFileSync(cardJsonPath, "utf8")) as unknown;
				if (!parsedCard || typeof parsedCard !== "object" || Array.isArray(parsedCard)) {
					throw new Error("invalid");
				}
			} catch {
				throw new Error("工作区压缩包内 card.json 格式损坏");
			}
		}
		const importedFiles = assertNoSymlinks(extractedWsDir);

		const desiredName = (opts?.name?.trim() || srcMeta.name || m.workspaceName || m.workspaceId || "导入工作区").trim();
		const targetId = allocateFreeWorkspaceId(cwd, opts?.name?.trim() || m.workspaceId || desiredName);
		const targetDir = resolve(workspacesRoot(cwd), targetId);
		if (!insidePath(workspacesRoot(cwd), targetDir)) {
			throw new Error("非法的工作区目标路径");
		}

		copyPathSafe(extractedWsDir, targetDir);
		rewriteImportedSessionsCwd(targetDir, resolve(cwd));

		const nowIso = new Date().toISOString();
		// 清除源工作区绑定的原包引用与沙箱持久授权，防止跨机误覆盖原包或导入即提权
		const {
			version: _dropVersion,
			sourceCard: _dropSourceCard,
			legacyCardRef: _dropLegacyRef,
			sandboxAllow: _dropSandboxAllow,
			sandboxBashAllow: _dropSandboxBashAllow,
			...cleanSrcMeta
		} = srcMeta;
		writeWorkspaceMeta(targetDir, {
			...cleanSrcMeta,
			version: 3,
			id: targetId,
			name: desiredName,
			updatedAt: nowIso,
		});
		invalidateWorkspaceListCache(cwd, targetDir);

		// 若导出包未携带版本历史，初始化基线提交确保导入后立即可追踪回滚
		new WorkspaceRepo(targetDir).ensureBaseline(`导入工作区「${desiredName}」`);

		const workspace = inspectWorkspace(targetDir);
		if (!workspace) throw new Error("导入的工作区初始化失败");

		return {
			workspace,
			manifest: m as WorkspaceArchiveManifest,
			importedFiles,
		};
	} finally {
		rmSync(stageDir, { recursive: true, force: true });
	}
}
