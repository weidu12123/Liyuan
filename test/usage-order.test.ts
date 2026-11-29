import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	ensureAssetUsage,
	loadUsageOrder,
	normalizeAssetSort,
	recordAssetUsage,
	removeAssetUsage,
	renameAssetUsage,
} from "../src/usage-order.ts";

test("usage-order：记录、更新、补记与删除五类资产使用顺序", () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-usage-order-"));
	try {
		assert.deepEqual(loadUsageOrder(dir), {
			cards: {},
			lorebooks: {},
			personas: {},
			btw: {},
			presets: {},
		});

		recordAssetUsage(dir, "cards", "cards/a/a.json", 1000);
		recordAssetUsage(dir, "cards", "cards/b/b.json", 2000);
		recordAssetUsage(dir, "lorebooks", ["assets/lorebooks/l1.json", "assets/lorebooks/l2.json"], 3000);

		const s1 = loadUsageOrder(dir);
		assert.equal(s1.cards["cards/a/a.json"], 1000);
		assert.equal(s1.cards["cards/b/b.json"], 2000);
		assert.ok(s1.lorebooks["assets/lorebooks/l1.json"] > s1.lorebooks["assets/lorebooks/l2.json"]);

		// ensureAssetUsage 不覆盖已有记录，仅补记缺失项
		ensureAssetUsage(dir, "cards", ["cards/a/a.json", "cards/c/c.json"], 5000);
		const s2 = loadUsageOrder(dir);
		assert.equal(s2.cards["cards/a/a.json"], 1000);
		assert.equal(s2.cards["cards/c/c.json"], 5000);

		// 再次使用 a 时时间更新到最新
		recordAssetUsage(dir, "cards", "cards/a/a.json", 9000);
		assert.equal(loadUsageOrder(dir).cards["cards/a/a.json"], 9000);

		// 删除清理与重命名迁移
		removeAssetUsage(dir, "cards", "cards/b/b.json");
		assert.equal(loadUsageOrder(dir).cards["cards/b/b.json"], undefined);
		recordAssetUsage(dir, "presets", "assets/presets/old.json", 7777);
		renameAssetUsage(dir, "presets", "assets/presets/old.json", "assets/presets/new.json");
		assert.equal(loadUsageOrder(dir).presets["assets/presets/old.json"], undefined);
		assert.equal(loadUsageOrder(dir).presets["assets/presets/new.json"], 7777);

		// 排序模式归一化
		assert.equal(normalizeAssetSort(undefined), "recent-used");
		assert.equal(normalizeAssetSort("unknown"), "recent-used");
		assert.equal(normalizeAssetSort("recent-modified"), "recent-modified");
		assert.equal(normalizeAssetSort("name"), "name");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
