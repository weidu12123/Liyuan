/**
 * 工作区共享前情提要账本（`<ws>/.liyuan/recap.json` + 可读派生 `<ws>/.liyuan/recap.md`）。
 *
 * 设计目标（docs/PLAN-V3-UNIFIED-WORKSPACE-STORE.md §三·模块 3）：
 * - 根治扮演（`.liyuan/sessions/`）与写作（`.liyuan/agent-sessions/`）各自在私有 `.jsonl` 里写 `rp-summary`，
 *   而 `.liyuan/recap.md` 缺少 `coveredFiles` 导致跨模式切换时「前情提要 + 已压缩原文」双份送模的缺陷。
 * - 用 `coveredFiles: Record<fileName, sha256>` 锚定每个已压缩的 `story/*.md` 内容指纹：
 *   1. 若文件未改且仍在盘上 → 跳过原文，由 `summary` 承接；
 *   2. 若写作模式或用户手改了某篇已压缩章 → SHA 失配，该章自动重新浮出为「活章」，绝不丢改稿；
 *   3. 若世界线回退或删章 → 文件自然消失，不再产生过时覆盖。
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { activeSummary, type BranchEntryLike } from "../stage/assemble.ts";
import { collectBackfillStoryMap, storyFileOfEntry } from "../stage/story-beat.ts";
import { listStoryFiles, storyDirectory } from "../stage/story-history.ts";
import { isV3WorkspaceDir, workspacePaths } from "../workspace.ts";

export interface WorkspaceRecapRecord {
	version: 1;
	summary: string;
	/** 已被该摘要覆盖的 `story/*.md` 文件名 → 压缩当时的 UTF-8 内容 SHA256 */
	coveredFiles: Record<string, string>;
	coveredCount: number;
	coveredChars: number;
	updatedAt: number;
	updatedBy: "roleplay" | "agent" | "user" | "system";
}

export interface EffectiveWorkspaceRecap {
	summary?: string;
	/** 当前磁盘上内容仍与压缩时 SHA256 一致的已覆盖文件名集合 */
	coveredFiles: Set<string>;
	record: WorkspaceRecapRecord | null;
}

const sha256Utf8 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function atomicWriteUtf8(absPath: string, content: string): void {
	mkdirSync(dirname(absPath), { recursive: true });
	const tmp = `${absPath}.${randomUUID()}.tmp`;
	writeFileSync(tmp, content, "utf8");
	try {
		renameSync(tmp, absPath);
	} catch {
		try {
			writeFileSync(absPath, content, "utf8");
		} finally {
			try {
				unlinkSync(tmp);
			} catch {
				/* ignore */
			}
		}
	}
}

export function storyFileSha256(storyDir: string, fileName: string): string | null {
	const abs = join(storyDir, fileName);
	if (!existsSync(abs)) return null;
	try {
		return sha256Utf8(readFileSync(abs, "utf8"));
	} catch {
		return null;
	}
}

/** 批量为一组 `story/*.md` 文件名采集当前磁盘 SHA256 映射（仅收录存在的文件） */
export function snapshotStoryFileHashes(storyDir: string, fileNames: Iterable<string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of fileNames) {
		const sha = storyFileSha256(storyDir, name);
		if (sha) out[name] = sha;
	}
	return out;
}

export function readWorkspaceRecap(wsDir: string): WorkspaceRecapRecord | null {
	if (!isV3WorkspaceDir(wsDir)) return null;
	const paths = workspacePaths(wsDir);
	if (existsSync(paths.recapJsonFile)) {
		try {
			const raw = JSON.parse(readFileSync(paths.recapJsonFile, "utf8")) as Partial<WorkspaceRecapRecord>;
			if (raw && typeof raw.summary === "string" && raw.summary.trim()) {
				const coveredFiles: Record<string, string> = {};
				if (raw.coveredFiles && typeof raw.coveredFiles === "object" && !Array.isArray(raw.coveredFiles)) {
					for (const [k, v] of Object.entries(raw.coveredFiles)) {
						if (typeof k === "string" && typeof v === "string" && v) coveredFiles[k] = v;
					}
				}
				return {
					version: 1,
					summary: raw.summary.trim(),
					coveredFiles,
					coveredCount: typeof raw.coveredCount === "number" ? raw.coveredCount : Object.keys(coveredFiles).length,
					coveredChars: typeof raw.coveredChars === "number" ? raw.coveredChars : 0,
					updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
					updatedBy:
						raw.updatedBy === "roleplay" || raw.updatedBy === "agent" || raw.updatedBy === "user"
							? raw.updatedBy
							: "system",
				};
			}
		} catch {
			/* 损坏 JSON 回落读旧 recap.md */
		}
	}
	if (existsSync(paths.recapFile)) {
		try {
			const text = readFileSync(paths.recapFile, "utf8").trim();
			if (text) {
				return {
					version: 1,
					summary: text,
					coveredFiles: {},
					coveredCount: 0,
					coveredChars: 0,
					updatedAt: Date.now(),
					updatedBy: "system",
				};
			}
		} catch {
			/* ignore */
		}
	}
	return null;
}

export function writeWorkspaceRecap(wsDir: string, record: WorkspaceRecapRecord): void {
	if (!isV3WorkspaceDir(wsDir)) return;
	const summary = record.summary.trim();
	if (!summary) return;
	const normalized: WorkspaceRecapRecord = {
		version: 1,
		summary,
		coveredFiles: { ...record.coveredFiles },
		coveredCount: record.coveredCount,
		coveredChars: record.coveredChars,
		updatedAt: record.updatedAt || Date.now(),
		updatedBy: record.updatedBy,
	};
	const paths = workspacePaths(wsDir);
	atomicWriteUtf8(paths.recapJsonFile, `${JSON.stringify(normalized, null, 2)}\n`);
	atomicWriteUtf8(paths.recapFile, `${summary}\n`);
}

export function clearWorkspaceRecap(wsDir: string): void {
	if (!isV3WorkspaceDir(wsDir)) return;
	const paths = workspacePaths(wsDir);
	if (existsSync(paths.recapJsonFile)) rmSync(paths.recapJsonFile, { force: true });
	if (existsSync(paths.recapFile)) rmSync(paths.recapFile, { force: true });
}

/** 计算当前磁盘上内容仍与压缩当时完全一致的已覆盖文件名集合（手改过的章自动浮出） */
export function effectiveCoveredStoryFiles(
	storyDir: string,
	recap: WorkspaceRecapRecord | null,
): Set<string> {
	const out = new Set<string>();
	if (!recap) return out;
	for (const [name, expectedSha] of Object.entries(recap.coveredFiles)) {
		const curSha = storyFileSha256(storyDir, name);
		if (curSha && curSha === expectedSha) {
			out.add(name);
		}
	}
	return out;
}

function extractBranchCoveredStoryFiles(
	branch: BranchEntryLike[],
	cut: number,
	allEntries?: BranchEntryLike[],
): string[] {
	if (cut <= 0) return [];
	const backfillMap = collectBackfillStoryMap(allEntries ?? branch);
	const mapped = new Set<string>();
	const end = Math.min(cut, branch.length);
	for (let i = 0; i < end; i++) {
		const e = branch[i]!;
		const direct = storyFileOfEntry(e, backfillMap);
		const rawCustom =
			e.type === "custom"
				? (e as { data?: { storyFile?: string } }).data?.storyFile
				: undefined;
		const sf = direct ?? (typeof rawCustom === "string" ? rawCustom : undefined);
		if (typeof sf === "string" && sf.trim()) mapped.add(sf.trim());
	}
	return [...mapped];
}

/**
 * 解析当前工作区生效的共享前情与覆盖文件集：
 * - 若 `.liyuan/recap.json` 尚未建立但分支上有旧 `rp-summary`（带 `coveredFiles` 或通过 `rp-story-backfill` 映射），自动一次性升格落盘；
 * - 若 `story/` 下完全没有文件，不返回幽灵前情（除非纯无文件跨会话手动摘要，仅当 `coveredFiles` 为空时保留）。
 */
export function resolveEffectiveWorkspaceRecap(
	wsDir: string | null | undefined,
	branch?: BranchEntryLike[],
	allEntries?: BranchEntryLike[],
): EffectiveWorkspaceRecap {
	if (!wsDir || !isV3WorkspaceDir(wsDir)) {
		const sum = branch ? activeSummary(branch) : null;
		return {
			...(sum?.summary ? { summary: sum.summary } : {}),
			coveredFiles: new Set(sum?.coveredFiles ?? []),
			record: null,
		};
	}

	const paths = workspacePaths(wsDir);
	const storyDir = storyDirectory(wsDir);
	let record = readWorkspaceRecap(wsDir);

	// 一次性平滑升格：若尚无 recap.json 且分支上有旧 rp-summary，优先升格带 coveredFiles 的完整记录；
	// 存量扮演旧 rp-summary 若仅有 firstKeptEntryId，则按分支节点（含 rp-story-backfill）映射到已落盘的 storyFile，防双份送模
	if (!existsSync(paths.recapJsonFile) && branch) {
		const branchSum = activeSummary(branch);
		if (branchSum?.summary?.trim()) {
			let coveredNames: string[] = [...(branchSum.coveredFiles ?? [])];
			if (coveredNames.length === 0 && branchSum.cut > 0) {
				coveredNames = extractBranchCoveredStoryFiles(branch, branchSum.cut, allEntries);
			}
			const coveredHashes = snapshotStoryFileHashes(storyDir, coveredNames);
			record = {
				version: 1,
				summary: branchSum.summary.trim(),
				coveredFiles: coveredHashes,
				coveredCount: Object.keys(coveredHashes).length,
				coveredChars: 0,
				updatedAt: Date.now(),
				updatedBy: "system",
			};
			try {
				writeWorkspaceRecap(wsDir, record);
			} catch {
				/* 升格落盘失败不阻断读取 */
			}
		}
	}

	if (!record) return { coveredFiles: new Set(), record: null };

	const existingStoryNames = new Set(listStoryFiles(storyDir).map((f) => f.name));
	const trackedNames = Object.keys(record.coveredFiles);
	const hadTrackedFiles = trackedNames.length > 0;
	const covered = effectiveCoveredStoryFiles(storyDir, record);

	// 只要原本被摘要覆盖的任一章已从磁盘消失（例如回退/删章），摘要即含未来剧透必须失效；
	// 若全部已覆盖章均已被改写（covered.size === 0），旧摘要也已过期，避免“旧摘要 + 新正文”双份注入
	if (hadTrackedFiles) {
		const anyMissing = trackedNames.some((n) => !existingStoryNames.has(n));
		if (anyMissing || covered.size === 0 || existingStoryNames.size === 0) {
			return { coveredFiles: new Set(), record: null };
		}
	}

	return {
		summary: record.summary,
		coveredFiles: covered,
		record,
	};
}

/**
 * 在恢复历史版本或删章后校验共享前情是否包含已消失的未来章节（或全部已失效）；
 * 若失效则立刻清理 `.liyuan/recap.json` 与 `.liyuan/recap.md`，杜绝未来剧情剧透。
 */
export function invalidateWorkspaceRecapIfStale(wsDir: string): boolean {
	if (!isV3WorkspaceDir(wsDir)) return false;
	const existing = readWorkspaceRecap(wsDir);
	if (!existing) return false;
	const storyDir = storyDirectory(wsDir);
	const diskNames = new Set(listStoryFiles(storyDir).map((f) => f.name));
	const tracked = Object.keys(existing.coveredFiles);
	if (tracked.length === 0) {
		if (diskNames.size === 0) {
			clearWorkspaceRecap(wsDir);
			return true;
		}
		return false;
	}
	const anyMissing = tracked.some((n) => !diskNames.has(n));
	const covered = effectiveCoveredStoryFiles(storyDir, existing);
	const anyLiveRemaining = [...diskNames].some((n) => !covered.has(n));
	if (anyMissing || covered.size === 0 || !anyLiveRemaining) {
		clearWorkspaceRecap(wsDir);
		return true;
	}
	return false;
}

/**
 * 扮演显式分支跳转（世界线跳转 / rewind / back / drop）后对齐前情账本：
 * - 若目标分支有 `rp-summary` 锚点 → 写回 `recap.json`（仅保留目标分支盘上仍存在的 coveredFiles）；
 * - 若目标分支无 `rp-summary`，且当前 `recap.json` 原本覆盖了已被回退删掉的文件（或无跟踪文件的旧摘要）→ 清空防剧透。
 */
export function syncBranchRecapToWorkspace(
	wsDir: string,
	branch: BranchEntryLike[],
	allEntries?: BranchEntryLike[],
): void {
	if (!isV3WorkspaceDir(wsDir)) return;
	const storyDir = storyDirectory(wsDir);
	const branchSum = activeSummary(branch);
	if (branchSum?.summary?.trim()) {
		const coveredNames =
			(branchSum.coveredFiles?.length ?? 0) > 0
				? branchSum.coveredFiles!
				: extractBranchCoveredStoryFiles(branch, branchSum.cut, allEntries);
		const hashes = snapshotStoryFileHashes(storyDir, coveredNames);
		writeWorkspaceRecap(wsDir, {
			version: 1,
			summary: branchSum.summary.trim(),
			coveredFiles: hashes,
			coveredCount: Object.keys(hashes).length,
			coveredChars: 0,
			updatedAt: Date.now(),
			updatedBy: "roleplay",
		});
		return;
	}
	const existing = readWorkspaceRecap(wsDir);
	if (!existing) return;
	const tracked = Object.keys(existing.coveredFiles);
	if (tracked.length === 0) {
		clearWorkspaceRecap(wsDir);
		return;
	}
	// 检查是否有已覆盖文件被回退删除，或剩余全都在旧覆盖内
	const diskNames = new Set(listStoryFiles(storyDir).map((f) => f.name));
	const anyMissing = tracked.some((n) => !diskNames.has(n));
	const anyLiveRemaining = [...diskNames].some((n) => !(n in existing.coveredFiles));
	if (anyMissing || !anyLiveRemaining) {
		clearWorkspaceRecap(wsDir);
	}
}
