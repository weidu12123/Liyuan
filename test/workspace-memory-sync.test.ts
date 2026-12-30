import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadMemoryConfig, saveMemoryConfig } from "../src/memory/config.ts";
import { memoryManualAdd, memorySearchReport, onNarrativeTurnEnd } from "../src/memory/service.ts";
import { syncWorkspaceVectorMemory } from "../src/workspace-store/memory-sync.ts";

function makeEnv(): { cwd: string; wsDir: string } {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-mem-sync-"));
	const wsDir = join(cwd, "cards", "demo-ws");
	mkdirSync(join(wsDir, ".liyuan", "state"), { recursive: true });
	mkdirSync(join(wsDir, "story"), { recursive: true });
	writeFileSync(
		join(wsDir, ".liyuan", "workspace.json"),
		JSON.stringify({ version: 3, id: "demo-ws", name: "测试作品", mode: "roleplay", createdAt: new Date().toISOString() }),
		"utf8",
	);
	const cfg = loadMemoryConfig(cwd);
	saveMemoryConfig(cwd, { ...cfg, enabled: true, embedMode: "local" });
	return { cwd, wsDir };
}

test("syncWorkspaceVectorMemory：跨扮演/写作/新会话 100% 共享检索，无 nodeId 互盲，不污染全局 turnCounters", async () => {
	const { cwd, wsDir } = makeEnv();
	try {
		writeFileSync(
			join(wsDir, "story", "001-古剑.md"),
			"> **林凡**：推开石门查看供桌。\n\n供桌中央横着一柄刻有「青莲」铭文的断剑，剑鞘缠着褪色的朱砂红绳。",
			"utf8",
		);
		const r1 = await syncWorkspaceVectorMemory(cwd, wsDir);
		assert.equal(r1.synced, true);
		assert.deepEqual(r1.addedFiles, ["001-古剑.md"]);
		assert.ok(r1.totalChunks >= 1);

		// 模拟扮演会话、写作会话、新会话各带完全不同的 branchIds 检索，全部必须命中！
		const rpScope = { sessionId: "rp-session-A", card: "cards/demo-ws", chatDir: wsDir };
		const agentScope = { sessionId: "agent-session-B", card: "cards/demo-ws", chatDir: wsDir };
		const freshScope = { sessionId: "fresh-session-C", card: "cards/demo-ws", chatDir: wsDir };

		const hitRp = await memorySearchReport(cwd, rpScope, "青莲断剑 朱砂红绳", new Set(["rp-node-1"]));
		const hitAgent = await memorySearchReport(cwd, agentScope, "青莲断剑 朱砂红绳", new Set(["agent-node-99"]));
		const hitFresh = await memorySearchReport(cwd, freshScope, "青莲断剑 朱砂红绳", new Set(["brand-new-node"]));

		assert.ok(hitRp.hits.some((h) => h.text.includes("青莲")), "扮演模式应命中");
		assert.ok(hitAgent.hits.some((h) => h.text.includes("青莲")), "写作模式必须命中（零互盲）");
		assert.ok(hitFresh.hits.some((h) => h.text.includes("青莲")), "新开会话必须命中（零互盲）");

		// 核实全局 .liyuan-memory/config.json 未写入任何 sessionId turnCounters 垃圾
		const cfgAfter = loadMemoryConfig(cwd);
		assert.deepEqual(cfgAfter.turnCounters ?? {}, {});
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("syncWorkspaceVectorMemory：改稿/swipe 增量替换旧向量，回退删章自动剔除幽灵记忆，且不伤 external 外部库", async () => {
	const { cwd, wsDir } = makeEnv();
	try {
		// 先往 external 外部库手动加一条资料，验证同步绝不误伤 external
		const scope = { sessionId: "s1", chatDir: wsDir };
		await memoryManualAdd(cwd, scope, "外部背景资料：玄天宗创派祖师姓苏，三百年前隐居北海孤岛。", { title: "宗门秘史" });

		// 写入第 1 章并同步
		writeFileSync(join(wsDir, "story", "001-客栈.md"), "客栈掌柜递来一枚生锈的玄铁令牌，低声说子时到后院会面。", "utf8");
		await syncWorkspaceVectorMemory(cwd, wsDir);

		// 修改第 1 章（模拟 swipe 或写作改稿）：把玄铁令牌改成白玉佩
		writeFileSync(join(wsDir, "story", "001-客栈.md"), "客栈掌柜递来一块温润的白玉佩，低声说卯时到渡口会面。", "utf8");
		const r2 = await syncWorkspaceVectorMemory(cwd, wsDir);
		assert.deepEqual(r2.updatedFiles, ["001-客栈.md"]);

		const searchOld = await memorySearchReport(cwd, scope, "玄铁令牌", new Set(["x"]));
		assert.ok(!searchOld.hits.some((h) => h.text.includes("玄铁令牌")), "改稿后旧版本文本必须被替换清除");
		const searchNew = await memorySearchReport(cwd, scope, "白玉佩 渡口", new Set(["x"]));
		assert.ok(searchNew.hits.some((h) => h.text.includes("白玉佩")), "改稿后新版本文本必须可召回");

		// 模拟世界线回退删除 001-客栈.md
		rmSync(join(wsDir, "story", "001-客栈.md"));
		const r3 = await syncWorkspaceVectorMemory(cwd, wsDir);
		assert.deepEqual(r3.removedFiles, ["001-客栈.md"]);
		assert.equal(r3.totalChunks, 0);

		const searchAfterRewind = await memorySearchReport(cwd, scope, "白玉佩 渡口", new Set(["x"]));
		assert.ok(!searchAfterRewind.hits.some((h) => h.text.includes("白玉佩")), "删章后废弃分支记忆必须清零");

		// external 库依然完好可搜
		const searchExt = await memorySearchReport(cwd, scope, "玄天宗 北海孤岛", new Set(["x"]));
		assert.ok(searchExt.hits.some((h) => h.text.includes("玄天宗")), "external 外部库必须完好保留");

		// 模拟旧 nodeId 遗留碎片在首次升格时被自动清理
		await onNarrativeTurnEnd(cwd, scope, "旧版遗留带 nodeId 的废弃剧情内容：神秘黑衣人抢走了乾坤袋。", { nodeId: "dead-old-node" });
		writeFileSync(join(wsDir, "story", "001-新章.md"), "清晨薄雾散去，书生背着竹箧踏上官道。", "utf8");
		rmSync(join(wsDir, ".liyuan", "vector-memory", "sync-index.json"), { force: true });
		const rUpgrade = await syncWorkspaceVectorMemory(cwd, wsDir);
		assert.equal(rUpgrade.synced, true);
		const afterUpgrade = await memorySearchReport(cwd, scope, "乾坤袋", new Set(["dead-old-node"]));
		assert.ok(!afterUpgrade.hits.some((h) => h.text.includes("乾坤袋")), "首次升格应清理旧 nodeId 遗留碎片");

		// 模拟 sync-index.json 损坏/删除时绝不翻倍重复追加相同分片
		const beforeCorrupt = await syncWorkspaceVectorMemory(cwd, wsDir);
		rmSync(join(wsDir, ".liyuan", "vector-memory", "sync-index.json"), { force: true });
		const afterCorrupt = await syncWorkspaceVectorMemory(cwd, wsDir);
		assert.equal(afterCorrupt.totalChunks, beforeCorrupt.totalChunks, "索引缺失重建时 chunk 总数绝不能翻倍");

		// 模拟切换 embedding 模型后自动全量重建并更新 index 元信息
		const idxBefore = JSON.parse(readFileSync(join(wsDir, ".liyuan", "vector-memory", "sync-index.json"), "utf8"));
		assert.equal(idxBefore.embedMode, "local");
		assert.equal(idxBefore.embedModel, "local-hash-v1");
		// 手动篡改 sync-index.json 的 embedModel 模拟换云端模型，再次同步应整库重建为当前模型
		writeFileSync(
			join(wsDir, ".liyuan", "vector-memory", "sync-index.json"),
			JSON.stringify({ ...idxBefore, embedModel: "old-cloud-model-v0" }),
			"utf8",
		);
		const afterModelSwitch = await syncWorkspaceVectorMemory(cwd, wsDir);
		assert.deepEqual(afterModelSwitch.addedFiles, ["001-新章.md"]);
		const idxAfter = JSON.parse(readFileSync(join(wsDir, ".liyuan", "vector-memory", "sync-index.json"), "utf8"));
		assert.equal(idxAfter.embedModel, "local-hash-v1");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
