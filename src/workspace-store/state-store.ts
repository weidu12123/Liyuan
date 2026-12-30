/**
 * 工作区唯一实时世界状态存储（`<ws>/.liyuan/state/state.json`）。
 *
 * 设计目标（docs/PLAN-V3-UNIFIED-WORKSPACE-STORE.md §三·模块 2）：
 * - 根治双模式（`.liyuan/sessions/` 与 `.liyuan/agent-sessions/`）各自读自己会话树 `rp-state` 导致的跨模式互盲与互盖。
 * - V3 工作区下，`.liyuan/state/state.json` 是扮演、写作、`@助手`、场记、脚本与前端面板的唯一实时真相。
 * - 扮演会话树仍可写入 `rp-state` 作为历史分支锚点；**仅当发生显式分支导航**（世界线跳转、swipe、回退、换会话）时，
 *   通过 `syncBranchStateToWorkspace()` 将目标分支的 `rp-state` 写回 `state.json`，兼顾「双模式互通」与「世界 = f(分支)」。
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { stateFromBranch, type BranchEntryLike } from "../stage/assemble.ts";
import { applyPatch, defaultState, loadState, type PatchResult } from "../state.ts";
import type { WorldState } from "../types.ts";
import { isV3WorkspaceDir, workspacePaths } from "../workspace.ts";

function atomicWriteJson(absPath: string, data: unknown): void {
	mkdirSync(dirname(absPath), { recursive: true });
	const body = JSON.stringify(data, null, 2);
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

export function workspaceStateFile(wsDir: string): string {
	return workspacePaths(wsDir).stateFile;
}

export function hasWorkspaceStateFile(wsDir: string): boolean {
	return existsSync(workspaceStateFile(wsDir));
}

export function readWorkspaceState(wsDir: string): WorldState {
	return loadState(workspaceStateFile(wsDir));
}

export function writeWorkspaceState(wsDir: string, state: WorldState): void {
	atomicWriteJson(workspaceStateFile(wsDir), state);
}

export function resetWorkspaceState(wsDir: string): WorldState {
	const fresh = defaultState();
	writeWorkspaceState(wsDir, fresh);
	return fresh;
}

export function patchWorkspaceState(
	wsDir: string,
	patch: Record<string, unknown>,
	baseState?: WorldState,
): PatchResult {
	const base = baseState ?? readWorkspaceState(wsDir);
	const result = applyPatch(base, patch);
	writeWorkspaceState(wsDir, result.state);
	return result;
}

function branchHasStateEntry(branch: BranchEntryLike[]): boolean {
	return branch.some((e) => e.type === "custom" && e.customType === "rp-state");
}

/**
 * 读取当前有效世界状态：
 * - V3 工作区：优先以共享的 `.liyuan/state/state.json` 为实时唯一真相；
 *   若该文件尚未落盘（例如老数据刚迁入首次打开）且当前分支上有 `rp-state`，自动一次性回填到 `state.json`。
 * - 非 V3 老布局：保持原有 `stateFromBranch(branch)` 行为零改动。
 */
export function resolveEffectiveWorldState(
	wsDir: string | null | undefined,
	branch: BranchEntryLike[],
	fallbackStateFile?: string,
): WorldState {
	if (wsDir && isV3WorkspaceDir(wsDir)) {
		if (hasWorkspaceStateFile(wsDir)) {
			return readWorkspaceState(wsDir);
		}
		if (branchHasStateEntry(branch)) {
			const fromBranch = stateFromBranch(branch);
			try {
				writeWorkspaceState(wsDir, fromBranch);
			} catch {
				/* 懒回填失败不阻断读取 */
			}
			return fromBranch;
		}
		return defaultState();
	}
	if (branchHasStateEntry(branch)) {
		return stateFromBranch(branch);
	}
	return fallbackStateFile ? loadState(fallbackStateFile) : defaultState();
}

/**
 * 显式分支导航（世界线跳转、swipe、回退、切扮演会话）时，
 * 把目标扮演分支的 `rp-state` 锚点精确同步回 `.liyuan/state/state.json`。
 */
export function syncBranchStateToWorkspace(wsDir: string, branch: BranchEntryLike[]): WorldState {
	const state = branchHasStateEntry(branch) ? stateFromBranch(branch) : defaultState();
	if (isV3WorkspaceDir(wsDir)) {
		writeWorkspaceState(wsDir, state);
	}
	return state;
}
