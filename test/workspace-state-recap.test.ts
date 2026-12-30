import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SUMMARY_ENTRY_TYPE, type BranchEntryLike } from "../src/stage/assemble.ts";
import { planCompaction } from "../src/stage/compact.ts";
import { rebuildHistoryFromStory } from "../src/stage/story-beat.ts";
import { defaultState } from "../src/state.ts";
import type { WorldState } from "../src/types.ts";
import {
	clearWorkspaceRecap,
	effectiveCoveredStoryFiles,
	invalidateWorkspaceRecapIfStale,
	readWorkspaceRecap,
	resolveEffectiveWorkspaceRecap,
	snapshotStoryFileHashes,
	syncBranchRecapToWorkspace,
	writeWorkspaceRecap,
} from "../src/workspace-store/recap.ts";
import {
	patchWorkspaceState,
	readWorkspaceState,
	resolveEffectiveWorldState,
	syncBranchStateToWorkspace,
	writeWorkspaceState,
} from "../src/workspace-store/state-store.ts";

function makeV3Ws(): string {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-state-recap-"));
	mkdirSync(join(dir, ".liyuan", "state"), { recursive: true });
	mkdirSync(join(dir, "story"), { recursive: true });
	writeFileSync(
		join(dir, ".liyuan", "workspace.json"),
		JSON.stringify({ version: 3, id: "ws-sr", name: "状态前情测试", mode: "roleplay", createdAt: new Date().toISOString() }),
		"utf8",
	);
	return dir;
}

test("WorkspaceStateStore：扮演与写作跨模式 100% 共享实时状态，不互盲不互盖；显式世界线回退精准还原分支状态", () => {
	const dir = makeV3Ws();
	try {
		const rpStateA: WorldState = {
			...defaultState(),
			time: "初冬夜",
			location: "山脚茶馆",
			mvu: { hp: 60, spirit: 100 },
			panelData: { 地图: { room: "一楼大厅" } },
		};
		writeWorkspaceState(dir, rpStateA);
		const rpBranchA: BranchEntryLike[] = [
			{ id: "rp-1", type: "custom", customType: "rp-state", data: rpStateA },
		];

		// 切到写作模式（.liyuan/agent-sessions/ 新会话分支上没有任何 rp-state）
		const emptyAgentBranch: BranchEntryLike[] = [];
		const seenByAgent = resolveEffectiveWorldState(dir, emptyAgentBranch);
		assert.equal(seenByAgent.location, "山脚茶馆");
		assert.deepEqual(seenByAgent.mvu, { hp: 60, spirit: 100 });
		assert.deepEqual(seenByAgent.panelData, { 地图: { room: "一楼大厅" } });

		// 写作模式或 @助手 更新状态（不碰扮演树）
		patchWorkspaceState(dir, { location: "青云山门", mvu_patch: { hp: 45 } });

		// 切回扮演模式（扮演树末端旧锚点仍为山脚茶馆/60，但日常读取必须以共享 state.json 为准，绝不回滚丢失写作更新）
		const seenByRp = resolveEffectiveWorldState(dir, rpBranchA);
		assert.equal(seenByRp.location, "青云山门");
		assert.deepEqual(seenByRp.mvu, { hp: 45, spirit: 100 });

		// 用户显式执行扮演世界线回退到节点 A → 精确把分支 A 的状态还原回 state.json
		syncBranchStateToWorkspace(dir, rpBranchA);
		const afterJump = readWorkspaceState(dir);
		assert.equal(afterJump.location, "山脚茶馆");
		assert.deepEqual(afterJump.mvu, { hp: 60, spirit: 100 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("WorkspaceRecap：写作压缩 story/*.md 后切扮演零双份送模；手改已压缩章自动浮出；回退清空未来剧透", () => {
	const dir = makeV3Ws();
	const storyDir = join(dir, "story");
	try {
		for (let i = 0; i < 8; i++) {
			const name = `00${i}-第${i}章.md`;
			writeFileSync(join(storyDir, name), `第${i}章独有正文内容：${"细节".repeat(180)}`, "utf8");
		}

		// 1. 写作模式按文件规划压缩（保留最后 3 章 005~007，压缩 000~004）
		const agentBranch: BranchEntryLike[] = [{ id: "ag-1", type: "message", message: { role: "user", content: "续写" } }];
		const plan = planCompaction(agentBranch, {
			everyNTurns: 1,
			keepRecentBeats: 3,
			minChars: 500,
			userName: "玩家",
			charName: "师姐",
			storyDir,
		});
		assert.ok(plan);
		assert.deepEqual(plan.coveredFiles, [
			"000-第0章.md",
			"001-第1章.md",
			"002-第2章.md",
			"003-第3章.md",
			"004-第4章.md",
		]);

		writeWorkspaceRecap(dir, {
			version: 1,
			summary: "前五章总结：师姐与玩家在茶馆结伴上山。",
			coveredFiles: snapshotStoryFileHashes(storyDir, plan.coveredFiles!),
			coveredCount: 5,
			coveredChars: plan.conversationText.length,
			updatedAt: Date.now(),
			updatedBy: "agent",
		});
		assert.equal(readFileSync(join(dir, ".liyuan", "recap.md"), "utf8").trim(), "前五章总结：师姐与玩家在茶馆结伴上山。");

		// 2. 切回扮演模式（扮演树里完全没有 rp-summary）：验证零双份注入！
		const rpBranchNoSum: BranchEntryLike[] = [];
		const eff = resolveEffectiveWorkspaceRecap(dir, rpBranchNoSum);
		assert.equal(eff.summary, "前五章总结：师姐与玩家在茶馆结伴上山。");
		assert.equal(eff.coveredFiles.size, 5);

		const rebuilt = rebuildHistoryFromStory(storyDir, {
			coveredFiles: [...eff.coveredFiles],
			summary: eff.summary,
			pendingUserText: "继续出发",
		});
		assert.equal(rebuilt.summary, "前五章总结：师姐与玩家在茶馆结伴上山。");
		const joined = rebuilt.history.map((m) => m.text).join("\n");
		assert.ok(!joined.includes("第0章独有正文内容"), "已压缩的第 0 章绝不重复送模");
		assert.ok(!joined.includes("第4章独有正文内容"), "已压缩的第 4 章绝不重复送模");
		assert.ok(joined.includes("第5章独有正文内容"), "未压缩的第 5 章应保留在上下文中");
		assert.ok(joined.includes("第7章独有正文内容"), "未压缩的第 7 章应保留在上下文中");

		// 3. 用户手改已压缩过的 002-第2章.md → SHA 变化 → 自动浮出为活章
		writeFileSync(join(storyDir, "002-第2章.md"), "第2章被作者重写后的关键反转：长老其实是卧底！" + "细节".repeat(180), "utf8");
		const coveredAfterEdit = effectiveCoveredStoryFiles(storyDir, readWorkspaceRecap(dir));
		assert.equal(coveredAfterEdit.has("002-第2章.md"), false);
		assert.equal(coveredAfterEdit.has("001-第1章.md"), true);

		const rebuiltAfterEdit = rebuildHistoryFromStory(storyDir, {
			coveredFiles: [...coveredAfterEdit],
			summary: eff.summary,
		});
		assert.ok(
			rebuiltAfterEdit.history.some((m) => m.text.includes("长老其实是卧底")),
			"修改后的旧章必须自动重新浮出进入送模历史",
		);

		// 4. 扮演世界线回退删除 004~007 且目标分支无 rp-summary → 清空陈旧剧透摘要
		for (let i = 4; i < 8; i++) rmSync(join(storyDir, `00${i}-第${i}章.md`), { force: true });
		syncBranchRecapToWorkspace(dir, rpBranchNoSum);
		assert.equal(readWorkspaceRecap(dir), null);
		assert.equal(existsSync(join(dir, ".liyuan", "recap.json")), false);

		// 5. 老分支有 rp-summary 时可自动无损升格到 recap.json
		const legacyBranch: BranchEntryLike[] = [
			{
				id: "s-1",
				type: "custom",
				customType: SUMMARY_ENTRY_TYPE,
				data: { summary: "老分支摘要", coversThroughId: "u-2", turns: 2, chars: 1200, coveredFiles: ["000-第0章.md", "001-第1章.md"] },
			},
		];
		const upgraded = resolveEffectiveWorkspaceRecap(dir, legacyBranch);
		assert.equal(upgraded.summary, "老分支摘要");
		assert.equal(upgraded.coveredFiles.has("000-第0章.md"), true);
		assert.equal(existsSync(join(dir, ".liyuan", "recap.json")), true);
		clearWorkspaceRecap(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("planCompaction 文件模式：支持 everyNTurns=0 时的 contextPressure 被动吃紧触发并自动退让保留章数", () => {
	const dir = makeV3Ws();
	const storyDir = join(dir, "story");
	try {
		for (let i = 0; i < 4; i++) {
			writeFileSync(join(storyDir, `00${i}-章.md`), `第${i}章内容：` + "正文段落".repeat(200), "utf8");
		}
		const branch: BranchEntryLike[] = [{ id: "u-1", type: "message", message: { role: "user", content: "继续" } }];
		const plan = planCompaction(branch, {
			everyNTurns: 0,
			keepRecentBeats: 6,
			userName: "玩家",
			charName: "角色",
			storyDir,
			requireCadence: true,
			contextPressure: { usedTokens: 120_000, contextWindow: 128_000 },
		});
		assert.ok(plan, "上下文吃紧时即便 everyNTurns=0 且章数 <= keepRecentBeats 也应压掉最早章防死锁");
		assert.deepEqual(plan.coveredFiles, ["000-章.md"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("WorkspaceRecap Review加固：回退删部分已覆盖章立刻防剧透失效、全改写不双份送模、存量无 coveredFiles 分支按 cut 自动映射", () => {
	const dir = makeV3Ws();
	const storyDir = join(dir, "story");
	try {
		writeFileSync(join(storyDir, "001-第1拍.md"), "第一章正文", "utf8");
		writeFileSync(join(storyDir, "002-第2拍.md"), "第二章正文", "utf8");
		writeFileSync(join(storyDir, "003-第3拍.md"), "第三章正文", "utf8");
		writeWorkspaceRecap(dir, {
			version: 1,
			summary: "覆盖第1和第2章（含第2章关键反派揭露）",
			coveredFiles: snapshotStoryFileHashes(storyDir, ["001-第1拍.md", "002-第2拍.md"]),
			coveredCount: 2,
			coveredChars: 100,
			updatedAt: Date.now(),
			updatedBy: "agent",
		});

		// 1) 回退删掉 002 与 003，盘上还剩 001（storyDir 不空）→ 必须立刻失效防第 2 章剧透
		rmSync(join(storyDir, "002-第2拍.md"));
		rmSync(join(storyDir, "003-第3拍.md"));
		const effAfterPartialRewind = resolveEffectiveWorkspaceRecap(dir);
		assert.equal(effAfterPartialRewind.summary, undefined, "部分已覆盖章消失时绝不能继续注入含未来剧透的摘要");
		assert.equal(invalidateWorkspaceRecapIfStale(dir), true);
		assert.equal(readWorkspaceRecap(dir), null);

		// 2) 全部已覆盖章均被手改后，旧摘要失效防双份送模
		writeFileSync(join(storyDir, "002-第2拍.md"), "第二章正文", "utf8");
		writeWorkspaceRecap(dir, {
			version: 1,
			summary: "仅覆盖第1章",
			coveredFiles: snapshotStoryFileHashes(storyDir, ["001-第1拍.md"]),
			coveredCount: 1,
			coveredChars: 50,
			updatedAt: Date.now(),
			updatedBy: "roleplay",
		});
		writeFileSync(join(storyDir, "001-第1拍.md"), "完全重写后的第一章", "utf8");
		assert.equal(resolveEffectiveWorkspaceRecap(dir).summary, undefined, "全部已覆盖章都已改写时旧摘要必须自动失效");
		clearWorkspaceRecap(dir);

		// 3) 存量扮演旧 rp-summary（无 coveredFiles，只有 cut 位置）自动按 branch assistant storyFile 映射覆盖集
		const legacyNoCoveredBranch: BranchEntryLike[] = [
			{ id: "u1", type: "message", message: { role: "user", content: "hi" } },
			{ id: "a1", type: "message", message: { role: "assistant", content: "hello", details: { storyFile: "001-第1拍.md" } } },
			{ id: "s1", type: "custom", customType: SUMMARY_ENTRY_TYPE, data: { summary: "存量旧摘要", coversThroughId: "a1", turns: 1, chars: 50 } },
			{ id: "u2", type: "message", message: { role: "user", content: "next" } },
			{ id: "a2", type: "message", message: { role: "assistant", content: "next reply", details: { storyFile: "002-第2拍.md" } } },
		];
		const upgraded = resolveEffectiveWorkspaceRecap(dir, legacyNoCoveredBranch);
		assert.equal(upgraded.summary, "存量旧摘要");
		assert.equal(upgraded.coveredFiles.has("001-第1拍.md"), true, "存量 rp-summary 应按 cut 映射出已覆盖的 001-第1拍.md");
		assert.equal(upgraded.coveredFiles.has("002-第2拍.md"), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
