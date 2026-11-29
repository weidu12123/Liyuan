/**
 * 资产最近使用顺序账本（.liyuan-cache/usage-order.json）。
 *
 * 与 card-favs.json 同样独立于 rp.config.json 存放，避免记录使用时间触发会话重载；
 * 统一记录角色卡、世界书、用户角色、助手性格模板、预设五类资产的最后使用时间戳（epoch ms）。
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DIRS } from "./paths.ts";
import type { AssetSortMode } from "./types.ts";

export type AssetUsageCategory = "cards" | "lorebooks" | "personas" | "btw" | "presets";

export type UsageOrderStore = Record<AssetUsageCategory, Record<string, number>>;

const CATEGORIES: readonly AssetUsageCategory[] = ["cards", "lorebooks", "personas", "btw", "presets"];

export function usageOrderPath(cwd: string): string {
	return join(cwd, DIRS.cache, "usage-order.json");
}

export function normalizeAssetSort(v: unknown): AssetSortMode {
	if (v === "recent-modified" || v === "name" || v === "recent-used") return v;
	return "recent-used";
}

function emptyStore(): UsageOrderStore {
	return { cards: {}, lorebooks: {}, personas: {}, btw: {}, presets: {} };
}

export function loadUsageOrder(cwd: string): UsageOrderStore {
	const base = emptyStore();
	try {
		const raw = JSON.parse(readFileSync(usageOrderPath(cwd), "utf8")) as unknown;
		if (!raw || typeof raw !== "object") return base;
		const obj = raw as Record<string, unknown>;
		for (const cat of CATEGORIES) {
			const bucket = obj[cat];
			if (!bucket || typeof bucket !== "object") continue;
			for (const [k, v] of Object.entries(bucket as Record<string, unknown>)) {
				if (k && typeof v === "number" && Number.isFinite(v) && v > 0) {
					base[cat][k] = v;
				}
			}
		}
	} catch {
		/* 首次无文件或损坏时从空表开始 */
	}
	return base;
}

function saveUsageOrder(cwd: string, store: UsageOrderStore): void {
	mkdirSync(join(cwd, DIRS.cache), { recursive: true });
	writeFileSync(usageOrderPath(cwd), `${JSON.stringify(store, null, "\t")}\n`, "utf8");
}

/** 记录一个或多个资产项的最近使用时间；传入多个时保持靠前者时间戳微递增以稳定保序 */
export function recordAssetUsage(
	cwd: string,
	category: AssetUsageCategory,
	keys: string | string[],
	now = Date.now(),
): UsageOrderStore {
	const list = (Array.isArray(keys) ? keys : [keys]).map((k) => k.trim()).filter(Boolean);
	const store = loadUsageOrder(cwd);
	if (list.length === 0) return store;
	const bucket = store[category];
	for (let i = 0; i < list.length; i++) {
		const key = list[i];
		const ts = now + (list.length - 1 - i);
		bucket[key] = Math.max(ts, (bucket[key] ?? 0) === ts ? ts : ts);
	}
	saveUsageOrder(cwd, store);
	return store;
}

/** 仅当某资产尚无使用记录时补记初始时间戳（用于首次迁移当前已激活项，不覆盖已有记录） */
export function ensureAssetUsage(
	cwd: string,
	category: AssetUsageCategory,
	keys: string | string[],
	now = Date.now(),
): UsageOrderStore {
	const list = (Array.isArray(keys) ? keys : [keys]).map((k) => k.trim()).filter(Boolean);
	const store = loadUsageOrder(cwd);
	const bucket = store[category];
	const missing = list.filter((k) => !bucket[k]);
	if (missing.length === 0) return store;
	for (let i = 0; i < missing.length; i++) {
		bucket[missing[i]] = now + (missing.length - 1 - i);
	}
	saveUsageOrder(cwd, store);
	return store;
}

/** 删除资产时顺带清理其使用记录 */
export function removeAssetUsage(cwd: string, category: AssetUsageCategory, key: string): void {
	const trimmed = key.trim();
	if (!trimmed) return;
	const store = loadUsageOrder(cwd);
	if (!(trimmed in store[category])) return;
	delete store[category][trimmed];
	saveUsageOrder(cwd, store);
}

/** 重命名资产时迁移其最近使用时间戳，避免重命名后掉到底部 */
export function renameAssetUsage(cwd: string, category: AssetUsageCategory, oldKey: string, newKey: string): void {
	const from = oldKey.trim();
	const to = newKey.trim();
	if (!from || !to || from === to) return;
	const store = loadUsageOrder(cwd);
	const ts = store[category][from];
	if (!ts) return;
	store[category][to] = Math.max(ts, store[category][to] ?? 0);
	delete store[category][from];
	saveUsageOrder(cwd, store);
}
