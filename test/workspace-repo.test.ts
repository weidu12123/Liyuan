import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { extractRoleplayBranchBeats, syncStoryFromRoleplayBranch } from "../src/stage/story-beat.ts";
import type { BranchEntryLike } from "../src/stage/assemble.ts";
import {
	DEFAULT_KEEP_COMMITS,
	GC_TRIGGER_COMMITS,
	WorkspaceRepo,
	filterRepoChangeSet,
	repoCommitToStoryCheckpoint,
} from "../src/workspace-store/repo.ts";

function makeWs(): string {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-repo-"));
	mkdirSync(join(dir, ".liyuan", "state"), { recursive: true });
	writeFileSync(join(dir, ".liyuan", "workspace.json"), JSON.stringify({ version: 3, id: "t", name: "测试", mode: "roleplay", createdAt: new Date().toISOString() }), "utf8");
	mkdirSync(join(dir, "ui"), { recursive: true });
	mkdirSync(join(dir, "lore", "card"), { recursive: true });
	mkdirSync(join(dir, "story"), { recursive: true });
	return dir;
}

test("WorkspaceRepo：scope='card' 回滚改卡绝不误删新增 story/*.md；scope='story' 回滚绝不碰卡源码", () => {
	const dir = makeWs();
	try {
		writeFileSync(join(dir, "ui", "01-status.html"), "<div>v1</div>", "utf8");
		writeFileSync(join(dir, "story", "000-开场.md"), "开场白", "utf8");
		const repo = new WorkspaceRepo(dir);
		const base = repo.ensureBaseline("初始基线");
		assert.ok(base);
		assert.equal(repo.commit({ actor: "user", message: "空提交" }), null);

		// 1. 写作 Agent 改皮肤（同时校验旧 repo 历史中 actor:"btw" 可无损兼容映射）
		writeFileSync(join(dir, "ui", "01-status.html"), "<div>v2-broken</div>", "utf8");
		const c1 = repo.commit({ actor: "agent", message: "写作改状态栏" });
		assert.ok(c1);
		assert.deepEqual(c1.changed.modified, ["ui/01-status.html"]);
		assert.equal(repoCommitToStoryCheckpoint({ ...c1, actor: "btw" }).author, "agent");

		// 2. 扮演新增两拍正文
		writeFileSync(join(dir, "story", "001-第1拍.md"), "第一拍正文", "utf8");
		const c2 = repo.commit({ actor: "roleplay", message: "第 1 拍" });
		assert.ok(c2);
		writeFileSync(join(dir, "story", "002-第2拍.md"), "第二拍正文", "utf8");
		const c3 = repo.commit({ actor: "roleplay", message: "第 2 拍" });
		assert.ok(c3);

		// 3. 回滚改卡到 base（scope: "card"）：必须只回滚 ui，绝不删 story/001 & 002！
		const rCard = repo.restore(base.id, { scope: "card", actor: "user" });
		assert.equal(rCard.commit.restoredFrom, base.id);
		assert.equal(rCard.commit.restoredScope, "card");
		assert.equal(readFileSync(join(dir, "ui", "01-status.html"), "utf8"), "<div>v1</div>");
		assert.equal(readFileSync(join(dir, "story", "001-第1拍.md"), "utf8"), "第一拍正文");
		assert.equal(readFileSync(join(dir, "story", "002-第2拍.md"), "utf8"), "第二拍正文");

		// 4. 再改一次 ui，然后按 scope: "story" 回滚到 c2（应删 002、留 001，绝不碰 ui）
		writeFileSync(join(dir, "ui", "01-status.html"), "<div>v3-good</div>", "utf8");
		repo.commit({ actor: "user", message: "修好状态栏", coalesceWindowMs: 0 });
		repo.restore(c2.id, { scope: "story", actor: "user" });
		assert.equal(readFileSync(join(dir, "ui", "01-status.html"), "utf8"), "<div>v3-good</div>");
		assert.equal(existsSync(join(dir, "story", "001-第1拍.md")), true);
		assert.equal(existsSync(join(dir, "story", "002-第2拍.md")), false);

		// 5. 单路径精确恢复
		repo.restore(c1.id, { scope: { paths: ["ui/01-status.html"] }, actor: "user" });
		assert.equal(readFileSync(join(dir, "ui", "01-status.html"), "utf8"), "<div>v2-broken</div>");
		assert.equal(existsSync(join(dir, "story", "001-第1拍.md")), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("WorkspaceRepo：用户 30 秒内同文件连续保存自动合并并保留改前基线，换文件或超时则分条记录", () => {
	const dir = makeWs();
	try {
		writeFileSync(join(dir, "ui", "a.html"), "line1\n", "utf8");
		writeFileSync(join(dir, "ui", "b.html"), "b0\n", "utf8");
		const repo = new WorkspaceRepo(dir);
		const t0 = 1_700_000_000_000;
		repo.commit({ actor: "system", message: "基线", force: true, now: t0 });

		writeFileSync(join(dir, "ui", "a.html"), "line1\nline2\n", "utf8");
		const u1 = repo.commit({ actor: "user", message: "手改 a.html #1", now: t0 + 1000 });
		assert.ok(u1);
		assert.equal(repo.list().length, 2);

		// 5 秒内再改同一文件 a.html → 合并到 u1
		writeFileSync(join(dir, "ui", "a.html"), "line1\nline2\nline3\n", "utf8");
		const u2 = repo.commit({ actor: "user", message: "手改 a.html #2", now: t0 + 6000 });
		assert.ok(u2);
		assert.equal(u2.id, u1.id);
		assert.equal(repo.list().length, 2);

		// Diff 相对基线包含 line2 和 line3 两行新增
		const diffs = repo.diff(u2.id, "card");
		assert.equal(diffs.length, 1);
		assert.equal(diffs[0]!.hunks.filter((h) => h.op === "+").length, 2);

		// 3 秒内改另一文件 b.html → 不合并，新开第 3 条
		writeFileSync(join(dir, "ui", "b.html"), "b1\n", "utf8");
		const u3 = repo.commit({ actor: "user", message: "手改 b.html", now: t0 + 9000 });
		assert.ok(u3);
		assert.notEqual(u3.id, u2.id);
		assert.equal(repo.list().length, 3);

		// 超过 30 秒再改 b.html → 新开第 4 条
		writeFileSync(join(dir, "ui", "b.html"), "b2\n", "utf8");
		const u4 = repo.commit({ actor: "user", message: "超时再改 b.html", now: t0 + 45_000 });
		assert.ok(u4);
		assert.equal(repo.list().length, 4);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("WorkspaceRepo：同轮混合改卡与改章零双写、按 scope 分离 Diff、二进制安全且联动 state.json 快照", () => {
	const dir = makeWs();
	try {
		const png1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
		const png2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x03, 0x04, 0x05]);
		writeFileSync(join(dir, "cover.png"), png1);
		writeFileSync(join(dir, "lore", "card", "001.md"), "旧设定", "utf8");
		writeFileSync(join(dir, "story", "001.md"), "旧正文", "utf8");
		writeFileSync(join(dir, ".liyuan", "state", "state.json"), JSON.stringify({ location: "茶馆" }), "utf8");

		const repo = new WorkspaceRepo(dir);
		const c0 = repo.ensureBaseline("基线")!;
		assert.ok(c0.stateSha);

		// Agent 同轮同时改设定、正文、封面图，并更新 state.json
		writeFileSync(join(dir, "cover.png"), png2);
		writeFileSync(join(dir, "lore", "card", "001.md"), "新设定", "utf8");
		writeFileSync(join(dir, "story", "001.md"), "新正文", "utf8");
		writeFileSync(join(dir, ".liyuan", "state", "state.json"), JSON.stringify({ location: "山门" }), "utf8");
		const c1 = repo.commit({ actor: "agent", turnId: "turn-42", message: "修改设定与第一章" })!;
		assert.equal(repo.list().length, 2);
		assert.equal(repo.byTurn("turn-42")?.id, c1.id);

		// 按 scope 分别取 Diff
		const storyDiff = repo.diff(c1.id, "story");
		assert.deepEqual(storyDiff.map((d) => d.name), ["story/001.md"]);

		const cardDiff = repo.diff(c1.id, "card");
		const coverDiff = cardDiff.find((d) => d.name === "cover.png");
		assert.ok(coverDiff);
		assert.equal(coverDiff.binary, true);
		assert.equal(coverDiff.sizeBefore, png1.length);
		assert.equal(coverDiff.sizeAfter, png2.length);
		assert.deepEqual(coverDiff.hunks, []);

		// 恢复并带回 state.json
		let restoredStateText = "";
		repo.restore(c0.id, {
			scope: "all",
			includeState: true,
			onRestoreState: (buf) => {
				restoredStateText = buf.toString("utf8");
				writeFileSync(join(dir, ".liyuan", "state", "state.json"), buf);
			},
		});
		assert.deepEqual(JSON.parse(restoredStateText), { location: "茶馆" });
		assert.equal(readFileSync(join(dir, "story", "001.md"), "utf8"), "旧正文");
		assert.equal(readFileSync(join(dir, "lore", "card", "001.md"), "utf8"), "旧设定");

		// 跨作用域重命名分类校验
		const cross = filterRepoChangeSet(
			{ added: [], modified: [], removed: [], renamed: [["lore/a.md", "story/009.md"]] },
			"story",
		);
		assert.deepEqual(cross.added, ["story/009.md"]);
		assert.deepEqual(cross.renamed, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("WorkspaceRepo：满 GC_TRIGGER_COMMITS 自动裁剪至 DEFAULT_KEEP_COMMITS 并回收孤儿对象", () => {
	const dir = makeWs();
	try {
		writeFileSync(join(dir, "cover.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x99]));
		const repo = new WorkspaceRepo(dir);
		const ids: string[] = [];
		for (let i = 0; i < GC_TRIGGER_COMMITS + 2; i++) {
			writeFileSync(join(dir, "story", "001.md"), `第 ${i} 版内容`, "utf8");
			const c = repo.commit({ actor: "roleplay", message: `拍 ${i}` });
			assert.ok(c);
			ids.push(c.id);
		}
		const afterAutoGc = repo.list();
		assert.equal(afterAutoGc.length, DEFAULT_KEEP_COMMITS + 2);
		assert.equal(existsSync(repo.statCachePath), true);

		// 手动 GC + 钉住一条早期提交
		const pinned = afterAutoGc[0]!.id;
		const gcRes = repo.gc({ keepCommits: 5, pinnedIds: new Set([pinned]) });
		assert.equal(gcRes.commitsAfter, 6);
		assert.ok(gcRes.objectsRemoved > 0);
		assert.ok(repo.get(pinned));

		// 对象仓里只剩下存活提交引用的对象（cover.png + 6 个 story 版本）
		const objCount = readdirSync(repo.objectsDir).length;
		assert.ok(objCount <= 10, `expected <= 10 live blobs, got ${objCount}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Review加固：WorkspaceRepo.restore 清理孤儿空子目录；/editreply 认领当拍 storyFile 绝不误覆写上一拍", () => {
	const dir = makeWs();
	try {
		// 1) restore 删除新增子目录中的文件后，自动清理变空的子目录
		writeFileSync(join(dir, "card.json"), JSON.stringify({ name: "测试" }), "utf8");
		const repo = new WorkspaceRepo(dir);
		const base = repo.ensureBaseline("初始")!;
		mkdirSync(join(dir, "lore", "temp-book"), { recursive: true });
		writeFileSync(join(dir, "lore", "temp-book", "01.md"), "临时设定", "utf8");
		repo.commit({ actor: "agent", message: "新增临时世界书" });
		assert.equal(existsSync(join(dir, "lore", "temp-book", "01.md")), true);

		repo.restore(base.id, { scope: "card" });
		assert.equal(existsSync(join(dir, "lore", "temp-book")), false, "恢复删除文件后变空的子目录应自动清理");

		// 2) /editreply：user(u2) 原 assistant(a2, storyFile=002-第2拍.md) 被切到旁支后追加 rp-edited-reply
		writeFileSync(join(dir, "story", "001-第1拍.md"), "> **玩家**：第一拍\n\n第一拍原正文", "utf8");
		writeFileSync(join(dir, "story", "002-第2拍.md"), "> **玩家**：第二拍\n\n第二拍原正文", "utf8");
		const u1: BranchEntryLike = { id: "u1", parentId: null, type: "message", message: { role: "user", content: "第一拍" } };
		const a1: BranchEntryLike = {
			id: "a1",
			parentId: "u1",
			type: "message",
			message: { role: "assistant", content: "第一拍原正文", details: { storyFile: "001-第1拍.md" } },
		};
		const u2: BranchEntryLike = { id: "u2", parentId: "a1", type: "message", message: { role: "user", content: "第二拍" } };
		const a2Old: BranchEntryLike = {
			id: "a2",
			parentId: "u2",
			type: "message",
			message: { role: "assistant", content: "第二拍原正文", details: { storyFile: "002-第2拍.md" } },
		};
		const edited: BranchEntryLike = {
			id: "e2",
			parentId: "u2",
			type: "custom_message",
			customType: "rp-edited-reply",
			content: "第二拍用户改写后的新正文",
		};
		const allEntries: BranchEntryLike[] = [u1, a1, u2, a2Old, edited];
		const currentBranch: BranchEntryLike[] = [u1, a1, u2, edited];

		const beats = extractRoleplayBranchBeats(currentBranch, allEntries);
		assert.equal(beats.length, 2);
		assert.equal(beats[0]!.fileName, "001-第1拍.md");
		assert.equal(beats[0]!.aiText, "第一拍原正文");
		assert.equal(beats[1]!.fileName, "002-第2拍.md");
		assert.equal(beats[1]!.aiText, "第二拍用户改写后的新正文");

		syncStoryFromRoleplayBranch(dir, allEntries, currentBranch, { userName: "玩家" });
		assert.ok(readFileSync(join(dir, "story", "001-第1拍.md"), "utf8").includes("第一拍原正文"), "上一拍绝不能被 /editreply 覆写");
		assert.equal(existsSync(join(dir, "story", "002-第2拍.md")), true, "当拍文件绝不能被当孤儿删除");
		assert.ok(readFileSync(join(dir, "story", "002-第2拍.md"), "utf8").includes("第二拍用户改写后的新正文"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
