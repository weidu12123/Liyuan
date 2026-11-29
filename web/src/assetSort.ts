/**
 * 全局资产列表排序设定与统一排序器（角色卡、世界书、用户角色、助手、预设共用）。
 *
 * - 真源：后端 rp.config.json 的 `assetSort`（默认 "recent-used"）；
 * - 切换后全端所有列表即时同步重排并写回服务端。
 */

import { useEffect, useState } from "react";
import { apiGet, apiGetCacheClear, apiPut, type AssetSortMode, type RpConfigView } from "./api.ts";
import { bumpWatchPanels } from "./components/kit.tsx";

export type { AssetSortMode };

export function normalizeAssetSort(v: unknown): AssetSortMode {
	if (v === "recent-modified" || v === "name" || v === "recent-used") return v;
	return "recent-used";
}

let currentSort: AssetSortMode = "recent-used";
let loadedOnce = false;
let loadingPromise: Promise<void> | null = null;
const listeners = new Set<(m: AssetSortMode) => void>();

function broadcast(mode: AssetSortMode) {
	currentSort = mode;
	for (const fn of listeners) fn(mode);
}

async function ensureLoaded() {
	if (loadedOnce) return;
	if (!loadingPromise) {
		loadingPromise = apiGet<{ config: RpConfigView }>("/api/config")
			.then((r) => {
				loadedOnce = true;
				broadcast(normalizeAssetSort(r.config?.assetSort));
			})
			.catch(() => {
				/* 失败保持默认 recent-used */
			})
			.finally(() => {
				loadingPromise = null;
			});
	}
	await loadingPromise;
}

export async function setGlobalAssetSort(mode: AssetSortMode): Promise<void> {
	const normalized = normalizeAssetSort(mode);
	const prev = currentSort;
	loadedOnce = true;
	broadcast(normalized);
	try {
		await apiPut("/api/config", { assetSort: normalized });
		apiGetCacheClear("/api/config");
		bumpWatchPanels();
	} catch (err) {
		broadcast(prev);
		throw err;
	}
}

export function useAssetSort(): [AssetSortMode, (mode: AssetSortMode) => Promise<void>] {
	const [mode, setMode] = useState<AssetSortMode>(currentSort);
	useEffect(() => {
		const onChange = (next: AssetSortMode) => setMode(next);
		listeners.add(onChange);
		if (mode !== currentSort) setMode(currentSort);
		void ensureLoaded();
		return () => {
			listeners.delete(onChange);
		};
	}, []);
	return [mode, setGlobalAssetSort];
}

export interface SortableAssetMeta<T> {
	name: (item: T) => string;
	isActive?: (item: T) => boolean;
	isFav?: (item: T) => boolean;
	lastUsedAt?: (item: T) => number;
	mtimeMs?: (item: T) => number;
}

/**
 * 统一资产排序：
 * 1. 当前生效 / 已挂载项优先置顶；
 * 2. 收藏项次之（仅角色卡）；
 * 3. 按全局排序模式：
 *    - recent-used：按最后使用时间倒序（未使用过的按修改时间倒序，再按名称）；
 *    - recent-modified：按修改时间倒序，同值按名称；
 *    - name：按名称升序。
 */
export function sortAssetItems<T>(
	items: readonly T[],
	mode: AssetSortMode,
	meta: SortableAssetMeta<T>,
): T[] {
	return items
		.map((item, idx) => ({ item, idx }))
		.sort((a, b) => {
			if (meta.isActive) {
				const aa = meta.isActive(a.item) ? 1 : 0;
				const ba = meta.isActive(b.item) ? 1 : 0;
				if (aa !== ba) return ba - aa;
			}
			if (meta.isFav) {
				const af = meta.isFav(a.item) ? 1 : 0;
				const bf = meta.isFav(b.item) ? 1 : 0;
				if (af !== bf) return bf - af;
			}
			const aUsed = meta.lastUsedAt ? meta.lastUsedAt(a.item) || 0 : 0;
			const bUsed = meta.lastUsedAt ? meta.lastUsedAt(b.item) || 0 : 0;
			const aMtime = meta.mtimeMs ? meta.mtimeMs(a.item) || 0 : 0;
			const bMtime = meta.mtimeMs ? meta.mtimeMs(b.item) || 0 : 0;
			const aName = meta.name(a.item);
			const bName = meta.name(b.item);

			if (mode === "recent-used") {
				if (aUsed !== bUsed) return bUsed - aUsed;
				if (aMtime !== bMtime) return bMtime - aMtime;
				return aName.localeCompare(bName, "zh-CN") || a.idx - b.idx;
			}
			if (mode === "recent-modified") {
				if (aMtime !== bMtime) return bMtime - aMtime;
				if (aUsed !== bUsed) return bUsed - aUsed;
				return aName.localeCompare(bName, "zh-CN") || a.idx - b.idx;
			}
			return aName.localeCompare(bName, "zh-CN") || a.idx - b.idx;
		})
		.map((x) => x.item);
}
