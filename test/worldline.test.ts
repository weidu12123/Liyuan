import assert from "node:assert/strict";
import { test } from "node:test";

import {
	buildAncestryIndex,
	buildAutoWorldlineGraph,
	buildWorldlineView,
	defaultSaveName,
	extractSaves,
	findSave,
	formatAutoWorldlineText,
	planNewSave,
	RP_SAVE_TYPE,
	softDeleteSave,
	type AutoTreeEntry,
	type SaveOnTree,
	type TreeEntryLite,
} from "../src/worldline.ts";

const entry = (
	id: string,
	parentId: string | null,
	extra?: Partial<TreeEntryLite> & { save?: object },
): TreeEntryLite => {
	if (extra?.save) {
		return {
			id,
			parentId,
			type: "custom",
			customType: "rp-save",
			data: extra.save,
			timestamp: extra.timestamp,
		};
	}
	return { id, parentId, type: "message", ...extra };
};

test("首存：无前驱 → 主线", () => {
	const planned = planNewSave({
		name: "开场",
		prevOnBranch: null,
		branchEntryIds: new Set(["a"]),
		allSaves: [],
		ancestorsOf: () => new Set(),
		now: 1000,
	});
	assert.equal(planned.name, "开场");
	assert.equal(planned.worldlineName, "主线");
	assert.ok(planned.worldlineId);
	assert.equal(planned.parentSaveId, undefined);
});

test("同线延长：prev 后无分叉存档 → 继承 worldlineId", () => {
	const prev: SaveOnTree = {
		id: "s1",
		name: "进城",
		worldlineId: "wl-main",
		worldlineName: "主线",
		entryId: "e1",
		treeParentId: null,
		createdAt: 1,
	};
	const planned = planNewSave({
		name: "血战前夜",
		prevOnBranch: prev,
		branchEntryIds: new Set(["e1", "e2", "e3"]),
		allSaves: [prev],
		ancestorsOf: (id) => (id === "e1" ? new Set(["e1"]) : new Set(["e1", id])),
		now: 2000,
	});
	assert.equal(planned.worldlineId, "wl-main");
	assert.equal(planned.worldlineName, "主线");
	assert.equal(planned.parentSaveId, "s1");
	assert.equal(planned.forkFromSaveId, undefined);
});

test("分叉：prev 后另有不在当前分支的存档 → 新世界线", () => {
	const prev: SaveOnTree = {
		id: "s1",
		name: "进城",
		worldlineId: "wl-main",
		worldlineName: "主线",
		entryId: "e1",
		treeParentId: null,
		createdAt: 1,
	};
	const oldPath: SaveOnTree = {
		id: "s2",
		name: "血战",
		worldlineId: "wl-main",
		worldlineName: "主线",
		parentSaveId: "s1",
		entryId: "e-old",
		treeParentId: "e1",
		createdAt: 2,
	};
	// 当前分支：e1 → e-new（回档后新路），不含 e-old
	const planned = planNewSave({
		name: "议和",
		prevOnBranch: prev,
		branchEntryIds: new Set(["e1", "e-new"]),
		allSaves: [prev, oldPath],
		ancestorsOf: (id) => {
			if (id === "e1") return new Set(["e1"]);
			if (id === "e-old") return new Set(["e1", "e-old"]);
			if (id === "e-new") return new Set(["e1", "e-new"]);
			return new Set([id]);
		},
		now: 3000,
	});
	assert.notEqual(planned.worldlineId, "wl-main");
	assert.equal(planned.forkFromSaveId, "s1");
	assert.equal(planned.parentSaveId, "s1");
	assert.match(planned.worldlineName, /进城/);
	assert.match(planned.worldlineName, /线/);
});

test("分叉后第二次 store：prev 已是新线最近钉 → 继承新线", () => {
	const forkFirst: SaveOnTree = {
		id: "s3",
		name: "议和",
		worldlineId: "wl-b",
		worldlineName: "从「进城」分出 · 线2",
		parentSaveId: "s1",
		forkFromSaveId: "s1",
		entryId: "e-b1",
		treeParentId: "e1",
		createdAt: 3,
	};
	const oldPath: SaveOnTree = {
		id: "s2",
		name: "血战",
		worldlineId: "wl-main",
		worldlineName: "主线",
		entryId: "e-old",
		treeParentId: "e1",
		createdAt: 2,
	};
	const planned = planNewSave({
		name: "结盟",
		prevOnBranch: forkFirst,
		branchEntryIds: new Set(["e1", "e-b1", "e-b2"]),
		allSaves: [oldPath, forkFirst],
		ancestorsOf: (id) => {
			if (id === "e-old") return new Set(["e1", "e-old"]);
			if (id === "e-b1") return new Set(["e1", "e-b1"]);
			if (id === "e-b2") return new Set(["e1", "e-b1", "e-b2"]);
			return new Set([id]);
		},
		now: 4000,
	});
	// oldPath 不是 e-b1 的后继 → 无 divergent → 同 wl-b
	assert.equal(planned.worldlineId, "wl-b");
	assert.equal(planned.parentSaveId, "s3");
});

test("extractSaves + softDelete + findSave + view", () => {
	const entries: TreeEntryLite[] = [
		entry("m0", null),
		entry("e1", "m0", {
			save: {
				id: "s1",
				name: "开场",
				worldlineId: "w1",
				worldlineName: "主线",
				createdAt: 10,
			},
		}),
		entry("m1", "e1"),
		entry("e2", "m1", {
			save: {
				id: "s2",
				name: "进城",
				worldlineId: "w1",
				worldlineName: "主线",
				parentSaveId: "s1",
				createdAt: 20,
			},
		}),
	];
	let saves = extractSaves(entries);
	assert.equal(saves.length, 2);
	assert.equal(findSave(saves, "进城")?.id, "s2");
	assert.equal(findSave(saves, "s1")?.name, "开场");

	const meta = softDeleteSave({ deletedSaveIds: [], worldlineNames: {} }, "s1");
	saves = extractSaves(entries, meta);
	assert.equal(saves.length, 1);
	assert.equal(saves[0].id, "s2");

	const { branchIdsFromLeaf } = buildAncestryIndex(entries);
	const branch = branchIdsFromLeaf("e2");
	const view = buildWorldlineView(saves, meta, branch, "e2");
	assert.equal(view.lines.length, 1);
	assert.equal(view.currentSaveId, "s2");
});

test("defaultSaveName 非空", () => {
	assert.ok(defaultSaveName(Date.now()).startsWith("存档 "));
});

test("buildAutoWorldlineGraph：线性对话折叠 rp-state 并融合 rp-save 书签，回退后自动长出分叉", () => {
	const entries: AutoTreeEntry[] = [
		{ id: "g1", parentId: null, type: "custom_message", customType: "rp-greeting", text: "夜雨初歇，酒肆亮起红灯。", timestamp: "2026-12-01T10:00:00Z" },
		{ id: "u1", parentId: "g1", type: "message", role: "user", text: "推门进去要一壶热酒", timestamp: "2026-12-01T10:01:00Z" },
		{ id: "a1", parentId: "u1", type: "message", role: "assistant", text: "<think>内心独白</think>掌柜抬头瞥了你一眼，递过温好的花雕。", timestamp: "2026-12-01T10:01:10Z" },
		{ id: "st1", parentId: "a1", type: "custom", customType: "rp-state", timestamp: "2026-12-01T10:01:12Z" },
		{
			id: "sv1",
			parentId: "st1",
			type: "custom",
			customType: RP_SAVE_TYPE,
			data: { id: "save-1", name: "进酒肆", worldlineId: "w1", worldlineName: "主线", createdAt: 1000 },
			timestamp: "2026-12-01T10:01:15Z",
		},
		// 分支 A：继续问消息
		{ id: "u2a", parentId: "sv1", type: "message", role: "user", text: "打听城北镖局的下落", timestamp: "2026-12-01T10:02:00Z" },
		{ id: "a2a", parentId: "u2a", type: "message", role: "assistant", text: "掌柜压低声音说昨晚出事了。", timestamp: "2026-12-01T10:02:10Z" },
		// 分支 B：从 sv1 回退后走另一条路
		{ id: "u2b", parentId: "sv1", type: "message", role: "user", text: "什么也不问，默默喝酒", timestamp: "2026-12-01T10:03:00Z" },
		{ id: "a2b", parentId: "u2b", type: "message", role: "assistant", text: "窗外忽然掠过一道黑影。", timestamp: "2026-12-01T10:03:10Z" },
	];

	const graph = buildAutoWorldlineGraph(entries, { deletedSaveIds: [], worldlineNames: {} }, "a2b");
	assert.equal(graph.nodes.length, 4);
	assert.equal(graph.branchCount, 2);
	assert.equal(graph.currentNodeId, "u2b");

	const n1 = graph.nodes.find((n) => n.id === "u1")!;
	assert.equal(n1.jumpEntryId, "sv1");
	assert.equal(n1.bookmark?.name, "进酒肆");
	assert.ok(!n1.replyPreview.includes("内心独白"));
	assert.ok(n1.replyPreview.includes("掌柜抬头"));

	const n2a = graph.nodes.find((n) => n.id === "u2a")!;
	const n2b = graph.nodes.find((n) => n.id === "u2b")!;
	assert.equal(n2a.onCurrentBranch, false);
	assert.equal(n2b.onCurrentBranch, true);
	assert.equal(n2b.isCurrent, true);

	const txt = formatAutoWorldlineText(graph);
	assert.ok(txt.includes("4 个节点 · 2 条分支"));
	assert.ok(txt.includes("进酒肆"));
});

test("buildAutoWorldlineGraph：同一用户消息下多个 swipe 回复展开为并列 reply 子节点", () => {
	const entries: AutoTreeEntry[] = [
		{ id: "u1", parentId: null, type: "message", role: "user", text: "拔剑出鞘", timestamp: "2026-12-01T10:01:00Z" },
		{ id: "a1a", parentId: "u1", type: "message", role: "assistant", text: "对方冷笑迎战。", timestamp: "2026-12-01T10:01:10Z" },
		{ id: "a1b", parentId: "u1", type: "message", role: "assistant", text: "对方转身逃入暗巷。", timestamp: "2026-12-01T10:01:20Z" },
	];
	const graph = buildAutoWorldlineGraph(entries, { deletedSaveIds: [], worldlineNames: {} }, "a1b");
	assert.equal(graph.nodes.length, 3);
	assert.equal(graph.branchCount, 2);
	assert.equal(graph.currentNodeId, "a1b");
	assert.equal(graph.nodes.find((n) => n.id === "a1a")?.kind, "reply");
	assert.equal(graph.nodes.find((n) => n.id === "a1b")?.isCurrent, true);
});

test("buildAutoWorldlineGraph：报错/中止/空回复不生成节点，toolUse 中间步骤折叠进单一回合", () => {
	const entries: AutoTreeEntry[] = [
		{ id: "u1", parentId: null, type: "message", role: "user", text: "写第一章", timestamp: "2026-12-01T10:01:00Z" },
		// 报错重试旁支 1：stopReason=error
		{ id: "err1", parentId: "u1", type: "message", role: "assistant", text: "", stopReason: "error", isError: true, timestamp: "2026-12-01T10:01:02Z" },
		// 报错重试旁支 2：空正文
		{ id: "err2", parentId: "u1", type: "message", role: "assistant", text: "<think>只思考没正文</think>", stopReason: "stop", timestamp: "2026-12-01T10:01:05Z" },
		// 成功路径：toolUse → toolResult → 最终正文
		{ id: "tu1", parentId: "u1", type: "message", role: "assistant", text: "", stopReason: "toolUse", timestamp: "2026-12-01T10:01:10Z" },
		{ id: "tr1", parentId: "tu1", type: "message", role: "toolResult", text: "ok", timestamp: "2026-12-01T10:01:11Z" },
		{ id: "a1", parentId: "tr1", type: "message", role: "assistant", text: "第一章已写好，请查收。", stopReason: "stop", timestamp: "2026-12-01T10:01:20Z" },
		// 另一条彻底报错无正文的 user 分支
		{ id: "u2-dead", parentId: "a1", type: "message", role: "user", text: "继续写", timestamp: "2026-12-01T10:02:00Z" },
		{ id: "err3", parentId: "u2-dead", type: "message", role: "assistant", text: "502 Bad Gateway", stopReason: "error", isError: true, timestamp: "2026-12-01T10:02:02Z" },
	];

	const graph = buildAutoWorldlineGraph(entries, { deletedSaveIds: [], worldlineNames: {} }, "a1");
	assert.equal(graph.nodes.length, 1);
	assert.equal(graph.branchCount, 1);
	assert.equal(graph.nodes[0].id, "u1");
	assert.equal(graph.nodes[0].jumpEntryId, "a1");
	assert.equal(graph.nodes[0].replyPreview, "第一章已写好，请查收。");
	assert.equal(graph.nodes[0].isCurrent, true);
});

test("buildAutoWorldlineGraph：写作模式折叠 liyuan-story-checkpoint 与 rp-save 书签，jumpEntryId 对齐检查点尾端", () => {
	const entries: AutoTreeEntry[] = [
		{ id: "u1", parentId: null, type: "message", role: "user", text: "起草第一章大纲", timestamp: "2026-12-01T10:01:00Z" },
		{ id: "a1", parentId: "u1", type: "message", role: "assistant", text: "大纲已定稿。", stopReason: "stop", timestamp: "2026-12-01T10:01:10Z" },
		{ id: "u2", parentId: "a1", type: "message", role: "user", text: "按大纲写第一章", timestamp: "2026-12-01T10:02:00Z" },
		{ id: "tu2", parentId: "u2", type: "message", role: "assistant", text: "", stopReason: "toolUse", timestamp: "2026-12-01T10:02:05Z" },
		{ id: "tr2", parentId: "tu2", type: "message", role: "toolResult", text: "written story/001.md", timestamp: "2026-12-01T10:02:06Z" },
		{ id: "a2", parentId: "tr2", type: "message", role: "assistant", text: "已完成第一章写作。", stopReason: "stop", timestamp: "2026-12-01T10:02:15Z" },
		{ id: "cp2", parentId: "a2", type: "custom", customType: "liyuan-story-checkpoint", data: { id: "commit-2" }, timestamp: "2026-12-01T10:02:16Z" },
		{
			id: "sv2",
			parentId: "cp2",
			type: "custom",
			customType: RP_SAVE_TYPE,
			data: { id: "s2", name: "第一章定稿", worldlineId: "wl-main", worldlineName: "主线", createdAt: 200 },
			timestamp: "2026-12-01T10:02:17Z",
		},
		// 回退到第 1 轮（检查点之前）另起一条分支
		{ id: "u2b", parentId: "a1", type: "message", role: "user", text: "换一种悬疑开局写第一章", timestamp: "2026-12-01T10:03:00Z" },
		{ id: "a2b", parentId: "u2b", type: "message", role: "assistant", text: "已按悬疑开局重写。", stopReason: "stop", timestamp: "2026-12-01T10:03:15Z" },
	];

	const graph = buildAutoWorldlineGraph(entries, { deletedSaveIds: [], worldlineNames: {} }, "a2b");
	assert.equal(graph.nodes.length, 3);
	assert.equal(graph.branchCount, 2);
	const n1 = graph.nodes.find((n) => n.id === "u1")!;
	const n2 = graph.nodes.find((n) => n.id === "u2")!;
	const n2b = graph.nodes.find((n) => n.id === "u2b")!;
	assert.equal(n1.jumpEntryId, "a1");
	assert.equal(n2.jumpEntryId, "sv2");
	assert.equal(n2.bookmark?.name, "第一章定稿");
	assert.equal(n2.onCurrentBranch, false);
	assert.equal(n2b.onCurrentBranch, true);
	assert.equal(n2b.isCurrent, true);
});
