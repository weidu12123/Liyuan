/**
 * 工作区级向量记忆增量同步器（`<ws>/.liyuan/vector-memory/sync-index.json`）。
 *
 * 设计目标（docs/PLAN-V3-UNIFIED-WORKSPACE-STORE.md §三·模块 4）：
 * - 彻底脱钩会话树 `nodeId` 与全局 `.liyuan-memory/config.json` 的 `turnCounters`；
 * - 严格以工作区唯一正文真相 `story/*.md` 的文件名 + 内容 SHA256 为准：
 *   1. 新增章 → 切块（600 字）并 embedding 写入 `narrative` 库（`source: "story"`，不带 `nodeId`）；
 *   2. 修改章（`swipe` / 写作改稿 / 用户手改）→ 删旧分片、重建新分片；
 *   3. 删除章（世界线回退 / 删章 / 新建扮演清稿）→ 自动剔除对应分片，彻底消灭废弃分支幽灵召回；
 * - 扮演、写作、`@助手` 与同一工作区新开的任意会话 100% 共享同一份语义索引，零互盲。
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { loadMemoryConfig } from "../memory/config.ts";
import { embedMany, type EmbedContext } from "../memory/embed.ts";
import { loadChunks, saveChunks, splitTextChunks } from "../memory/store.ts";
import type { MemoryChunk, MemoryScope } from "../memory/types.ts";
import { chapterTitle, listStoryFiles, storyDirectory } from "../stage/story-history.ts";
import { isV3WorkspaceDir, workspacePaths } from "../workspace.ts";

const SYNC_INDEX_FILE = "sync-index.json";
const STORY_CHUNK_MAX_LEN = 600;

export interface VectorSyncFileRecord {
	sha256: string;
	chunkIds: string[];
	syncedAt: number;
}

export interface VectorSyncIndex {
	version: 1;
	embedMode?: string;
	embedModel?: string;
	files: Record<string, VectorSyncFileRecord>;
}

export interface VectorSyncResult {
	synced: boolean;
	reason?: string;
	addedFiles: string[];
	updatedFiles: string[];
	removedFiles: string[];
	totalChunks: number;
}

const sha256Utf8 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function atomicWriteJson(absPath: string, data: unknown): void {
	mkdirSync(dirname(absPath), { recursive: true });
	const body = `${JSON.stringify(data, null, 2)}\n`;
	const tmp = `${absPath}.${randomUUID()}.tmp`;
	writeFileSync(tmp, body, "utf8");
	try {
		renameSync(tmp, absPath);
	} catch {
		try {
			writeFileSync(absPath, body, "utf8");
		} finally {
			try {
				unlinkSync(tmp);
			} catch {
				/* ignore */
			}
		}
	}
}

export function workspaceVectorScope(wsDir: string): MemoryScope {
	return { sessionId: "_workspace", chatDir: wsDir };
}

export function vectorSyncIndexPath(wsDir: string): string {
	return join(workspacePaths(wsDir).vectorMemoryDir, SYNC_INDEX_FILE);
}

export function readVectorSyncIndex(wsDir: string): VectorSyncIndex | null {
	const p = vectorSyncIndexPath(wsDir);
	if (!existsSync(p)) return null;
	try {
		const raw = JSON.parse(readFileSync(p, "utf8")) as Partial<VectorSyncIndex>;
		if (raw && raw.files && typeof raw.files === "object" && !Array.isArray(raw.files)) {
			return {
				version: 1,
				...(typeof raw.embedMode === "string" ? { embedMode: raw.embedMode } : {}),
				...(typeof raw.embedModel === "string" ? { embedModel: raw.embedModel } : {}),
				files: raw.files as Record<string, VectorSyncFileRecord>,
			};
		}
	} catch {
		/* 坏索引视为需要重建 */
	}
	return null;
}

/** 手动 /api/memory/reembed 后同步刷新 sync-index.json 的嵌入模型元信息，避免下次检索重复计费全量重算 */
export function updateVectorSyncIndexEmbedMeta(wsDir: string, embedMode: string, embedModel: string): void {
	if (!isV3WorkspaceDir(wsDir)) return;
	const existing = readVectorSyncIndex(wsDir);
	if (!existing) return;
	if (existing.embedMode === embedMode && existing.embedModel === embedModel) return;
	atomicWriteJson(vectorSyncIndexPath(wsDir), {
		...existing,
		embedMode,
		embedModel,
	});
}

const vectorSyncLocks = new Map<string, Promise<unknown>>();

/**
 * 将 `<ws>/story/*.md` 现状增量同步到 `<ws>/.liyuan/vector-memory/stores/narrative/chunks.jsonl`。
 * 绝不触碰 `external`（用户手动导入的外部向量库）与全局 `turnCounters`。
 * 按解析后的 wsDir 串行化，防止并发触发导致重复云端 embedding 或相互覆盖 sync-index.json / chunks.jsonl。
 */
export async function syncWorkspaceVectorMemory(
	cwd: string,
	wsDir: string,
	opts?: { force?: boolean; embedCtxOverride?: EmbedContext },
): Promise<VectorSyncResult> {
	const lockKey = resolve(wsDir).toLowerCase();
	const prev = vectorSyncLocks.get(lockKey) ?? Promise.resolve();
	const run = prev.catch(() => undefined).then(() => syncWorkspaceVectorMemoryUnlocked(cwd, wsDir, opts));
	vectorSyncLocks.set(lockKey, run);
	try {
		return await run;
	} finally {
		if (vectorSyncLocks.get(lockKey) === run) vectorSyncLocks.delete(lockKey);
	}
}

async function syncWorkspaceVectorMemoryUnlocked(
	cwd: string,
	wsDir: string,
	opts?: { force?: boolean; embedCtxOverride?: EmbedContext },
): Promise<VectorSyncResult> {
	if (!isV3WorkspaceDir(wsDir)) {
		return { synced: false, reason: "not-v3", addedFiles: [], updatedFiles: [], removedFiles: [], totalChunks: 0 };
	}
	const cfg = loadMemoryConfig(cwd);
	if (!cfg.enabled) {
		return { synced: false, reason: "disabled", addedFiles: [], updatedFiles: [], removedFiles: [], totalChunks: 0 };
	}
	const narrativeStore = cfg.stores.find((s) => s.id === "narrative");
	if (!narrativeStore?.enabled) {
		return { synced: false, reason: "narrative-disabled", addedFiles: [], updatedFiles: [], removedFiles: [], totalChunks: 0 };
	}

	const scope = workspaceVectorScope(wsDir);
	const embedCtx: EmbedContext = opts?.embedCtxOverride ?? { mode: cfg.embedMode, cloud: cfg.cloudEmbed };
	const embedMode = embedCtx.mode;
	const embedModel = embedMode === "cloud" ? embedCtx.cloud.model : "local-hash-v1";
	const storyDir = storyDirectory(wsDir);
	const diskFiles = listStoryFiles(storyDir);

	const diskMap = new Map<string, { text: string; sha256: string }>();
	for (const f of diskFiles) {
		try {
			const text = readFileSync(join(storyDir, f.name), "utf8").trim();
			diskMap.set(f.name, { text, sha256: sha256Utf8(text) });
		} catch {
			/* ignore unreadable */
		}
	}

	const rawPrevIndex = opts?.force ? null : readVectorSyncIndex(wsDir);
	// 切换 embedding 模式或模型（如 local ↔ cloud / 更换云端模型）时维度与向量空间变化，必须全量重建
	const modelChanged =
		rawPrevIndex !== null &&
		((rawPrevIndex.embedMode && rawPrevIndex.embedMode !== embedMode) ||
			(rawPrevIndex.embedModel && rawPrevIndex.embedModel !== embedModel));
	const prevIndex = modelChanged ? null : rawPrevIndex;
	let chunks: MemoryChunk[] = loadChunks(cwd, scope, "narrative");
	const nextIndex: VectorSyncIndex = {
		version: 1,
		embedMode,
		embedModel,
		files: prevIndex ? { ...prevIndex.files } : {},
	};

	let dirty = Boolean(modelChanged);
	// 首次升格且 story/ 尚空时，绝不误清空从 v1.7.2 迁过来的旧 narrative 向量记忆
	if (!prevIndex && diskMap.size === 0 && !opts?.force && !modelChanged && chunks.length > 0) {
		return {
			synced: false,
			reason: "preserve-legacy-empty-story",
			addedFiles: [],
			updatedFiles: [],
			removedFiles: [],
			totalChunks: chunks.length,
		};
	}
	// 首次升格、force、切模型、或 sync-index.json 缺失/损坏时一律清空旧 narrative 分片从当前 story/*.md 干净重建（防双倍重复与旧 nodeId 碎片）
	if (!prevIndex) {
		const hadExisting = chunks.length > 0;
		if (hadExisting || opts?.force || modelChanged) {
			chunks = [];
			nextIndex.files = {};
			dirty = true;
		}
	} else {
		// 即使已有索引，若磁盘上混入了非 story 碎片（或缺失 embedMode 字段待补齐），自动清理与刷新
		const withoutForeign = chunks.filter((c) => c.meta.source === "story" && !c.meta.nodeId);
		if (withoutForeign.length !== chunks.length) {
			chunks = withoutForeign;
			dirty = true;
		}
		if (rawPrevIndex && (!rawPrevIndex.embedMode || !rawPrevIndex.embedModel)) {
			// 检查存量分片是否与当前 embedding 模型匹配，不匹配则整库重建
			const mismatch = chunks.some(
				(c) =>
					(c.meta.embedMode && c.meta.embedMode !== embedMode) ||
					(c.meta.embedModel && c.meta.embedModel !== embedModel),
			);
			if (mismatch) {
				chunks = [];
				nextIndex.files = {};
			}
			dirty = true;
		}
	}

	const removedFiles: string[] = [];
	const removeIds = new Set<string>();
	for (const trackedName of Object.keys(nextIndex.files)) {
		if (!diskMap.has(trackedName)) {
			for (const id of nextIndex.files[trackedName]!.chunkIds) removeIds.add(id);
			delete nextIndex.files[trackedName];
			removedFiles.push(trackedName);
			dirty = true;
		}
	}

	const addedFiles: string[] = [];
	const updatedFiles: string[] = [];
	const pendingEmbed: Array<{ fileName: string; sha256: string; title: string; parts: string[] }> = [];

	for (const [fileName, info] of diskMap.entries()) {
		const prev = nextIndex.files[fileName];
		const allPresent =
			prev &&
			prev.sha256 === info.sha256 &&
			prev.chunkIds.every((id) => chunks.some((c) => c.id === id));
		if (allPresent) continue;

		if (prev) {
			for (const id of prev.chunkIds) removeIds.add(id);
			updatedFiles.push(fileName);
		} else {
			addedFiles.push(fileName);
		}
		const parts = splitTextChunks(info.text, STORY_CHUNK_MAX_LEN)
			.map((p) => p.trim())
			.filter((p) => p.length >= 8);
		pendingEmbed.push({
			fileName,
			sha256: info.sha256,
			title: chapterTitle(fileName),
			parts,
		});
		dirty = true;
	}

	if (!dirty && existsSync(vectorSyncIndexPath(wsDir))) {
		return {
			synced: true,
			addedFiles: [],
			updatedFiles: [],
			removedFiles: [],
			totalChunks: chunks.length,
		};
	}

	if (removeIds.size > 0) {
		chunks = chunks.filter((c) => !removeIds.has(c.id));
	}

	// 汇总所有需要 embedding 的分片一次性批处理
	const flatTexts: string[] = [];
	const flatOwners: Array<{ fileName: string; sha256: string; title: string }> = [];
	for (const item of pendingEmbed) {
		if (item.parts.length === 0) {
			nextIndex.files[item.fileName] = { sha256: item.sha256, chunkIds: [], syncedAt: Date.now() };
			continue;
		}
		for (const part of item.parts) {
			flatTexts.push(part.slice(0, 4000));
			flatOwners.push({ fileName: item.fileName, sha256: item.sha256, title: item.title });
		}
	}

	const nowIso = new Date().toISOString();
	const nowMs = Date.now();
	if (flatTexts.length > 0) {
		const vectors = await embedMany(flatTexts, embedCtx);
		if (!Array.isArray(vectors) || vectors.length !== flatTexts.length) {
			throw new Error(`向量接口返回数量不匹配：期望 ${flatTexts.length}，实际 ${Array.isArray(vectors) ? vectors.length : 0}`);
		}
		const idsByFile = new Map<string, string[]>();
		for (let i = 0; i < flatTexts.length; i++) {
			const owner = flatOwners[i]!;
			const id = randomBytes(8).toString("hex");
			chunks.push({
				id,
				text: flatTexts[i]!,
				embedding: vectors[i]!,
				meta: {
					source: "story",
					fileName: owner.fileName,
					title: owner.title,
					sha256: owner.sha256,
					embedMode,
					embedModel,
					updatedAt: nowIso,
				},
				createdAt: nowIso,
			});
			const list = idsByFile.get(owner.fileName);
			if (list) list.push(id);
			else idsByFile.set(owner.fileName, [id]);
		}
		for (const item of pendingEmbed) {
			if (item.parts.length > 0) {
				nextIndex.files[item.fileName] = {
					sha256: item.sha256,
					chunkIds: idsByFile.get(item.fileName) ?? [],
					syncedAt: nowMs,
				};
			}
		}
	}

	// 严格守住 maxChunks 上限并同步清理被裁剪的 chunkIds
	if (chunks.length > narrativeStore.maxChunks) {
		const dropCount = chunks.length - narrativeStore.maxChunks;
		const droppedIds = new Set(chunks.slice(0, dropCount).map((c) => c.id));
		chunks = chunks.slice(dropCount);
		for (const rec of Object.values(nextIndex.files)) {
			rec.chunkIds = rec.chunkIds.filter((id) => !droppedIds.has(id));
		}
	}

	// 异步 embedding 期间工作区可能已被删除：落盘前再次校验，严禁 mkdirSync 复活已删目录
	if (!existsSync(wsDir) || !isV3WorkspaceDir(wsDir)) {
		return {
			synced: false,
			reason: "workspace-removed",
			addedFiles: [],
			updatedFiles: [],
			removedFiles: [],
			totalChunks: 0,
		};
	}

	saveChunks(cwd, scope, "narrative", chunks);
	atomicWriteJson(vectorSyncIndexPath(wsDir), nextIndex);

	return {
		synced: true,
		addedFiles,
		updatedFiles,
		removedFiles,
		totalChunks: chunks.length,
	};
}
