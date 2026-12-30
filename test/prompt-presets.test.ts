import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { seedBuiltinSkills, seedStageSystemPrompt } from "../src/paths.ts";
import {
	applyPromptPreset,
	deletePromptPreset,
	listPromptPresets,
	resetPromptModeToDefault,
	savePromptPreset,
} from "../src/prompt-presets.ts";
import { parsePromptEntries, toggleEntry } from "../src/prompt-entries.ts";
import { scanSkillFiles } from "../src/stage/materials.ts";
import { saveStageSkill } from "../src/stage/skill-store.ts";
import { readWriterRulesForMode } from "../src/user-rules.ts";
import { dispatchInProcessApi } from "../server/inprocess-api.ts";
import type { RestHost } from "../server/rest.ts";

const repoRoot = process.cwd();

function setupIsolatedEnv() {
	const root = mkdtempSync(join(tmpdir(), "liyuan-prompt-presets-"));
	const agentDir = join(root, "agent");
	const prevAgentDir = process.env.LIYUAN_CODING_AGENT_DIR;
	process.env.LIYUAN_CODING_AGENT_DIR = agentDir;
	seedStageSystemPrompt(repoRoot, agentDir);
	seedBuiltinSkills(root, repoRoot);
	return {
		root,
		agentDir,
		cleanup() {
			if (prevAgentDir === undefined) delete process.env.LIYUAN_CODING_AGENT_DIR;
			else process.env.LIYUAN_CODING_AGENT_DIR = prevAgentDir;
			rmSync(root, { recursive: true, force: true });
		},
	};
}

test("prompt-presets: 保存、同名覆盖、按模式隔离、切换应用与安全停用多余用户技能", () => {
	const env = setupIsolatedEnv();
	try {
		// 1. 初始保存一份扮演预设（默认态）
		const saved1 = savePromptPreset(env.root, { name: "默认黑箱", mode: "roleplay" });
		assert.equal(saved1.overwritten, false);
		assert.equal(saved1.preset.mode, "roleplay");
		assert.equal(saved1.preset.totalWriterCount, 21);
		assert.equal(saved1.preset.enabledWriterCount, 8);
		assert.equal(saved1.preset.skillCount, 2, "扮演全局推演技能应包含 rp-scene-analysis 与 rp-scene-analysis-user，不含工程手册");
		assert.equal(saved1.preset.enabledSkillCount, 1);

		// 2. 改写节点 3 执笔槽（切允许自然扮演玩家）+ 节点 2 切扮演 user 版 + 新建一个自定义扮演全局技能，保存为预设 2
		const rpWriterPath = join(env.agentDir, "RP_WRITER.md");
		let nextWriter = readFileSync(rpWriterPath, "utf8");
		nextWriter = toggleEntry(nextWriter, "玩家控制：严禁扮演与描写心理", false) ?? nextWriter;
		nextWriter = toggleEntry(nextWriter, "玩家控制：允许自然扮演玩家", true) ?? nextWriter;
		writeFileSync(rpWriterPath, nextWriter, "utf8");

		saveStageSkill(env.root, {
			dir: "rp-scene-analysis",
			scope: "global",
			name: "rp-scene-analysis",
			description: "默认版（测试关闭）",
			body: "测试正文",
			disabled: true,
		});
		saveStageSkill(env.root, {
			dir: "rp-scene-analysis-user",
			scope: "global",
			name: "rp-scene-analysis-user",
			description: "扮演user版（测试开启）",
			body: "测试user版正文",
			disabled: false,
		});
		saveStageSkill(env.root, {
			dir: "my-rp-extra",
			scope: "global",
			name: "my-rp-extra",
			description: "自定义扮演补充技能",
			body: "自定义内容",
			mode: "roleplay",
			references: { "references/sample.md": "范文原件内容" },
		});

		const saved2 = savePromptPreset(env.root, { name: "扮演玩家流", mode: "roleplay" });
		assert.equal(saved2.overwritten, false);
		assert.equal(saved2.preset.skillCount, 3);
		assert.equal(saved2.preset.enabledSkillCount, 2);

		// 同时保存一份写作模式预设验证模式隔离
		const savedAgent = savePromptPreset(env.root, { name: "写作预设1", mode: "agent" });
		assert.equal(listPromptPresets("roleplay").length, 2);
		assert.equal(listPromptPresets("agent").length, 1);
		assert.equal(listPromptPresets().length, 3);

		// 同名保存应覆盖更新，不产生重复条目
		const overwritten = savePromptPreset(env.root, { name: "扮演玩家流", mode: "roleplay" });
		assert.equal(overwritten.overwritten, true);
		assert.equal(overwritten.preset.id, saved2.preset.id);
		assert.equal(listPromptPresets("roleplay").length, 2);

		// 3. 切回「默认黑箱」：节点 3 恢复严禁扮演、节点 2 恢复 rp-scene-analysis 开 & user 版关，my-rp-extra 被安全停用但文件仍在！
		const applied1 = applyPromptPreset(env.root, saved1.preset.id);
		assert.equal(applied1.systemChanged, false, "SYSTEM.md 未变时不应误报 systemChanged");
		assert.deepEqual(applied1.disabledExtraSkills, ["my-rp-extra"]);
		const afterWriter1 = parsePromptEntries(readFileSync(rpWriterPath, "utf8"));
		assert.ok(afterWriter1.find((e) => e.name === "玩家控制：严禁扮演与描写心理")?.enabled);
		assert.ok(!afterWriter1.find((e) => e.name === "玩家控制：允许自然扮演玩家")?.enabled);
		const extraAfter1 = scanSkillFiles(env.root, false, "all").find((s) => s.dir === "my-rp-extra");
		assert.ok(extraAfter1 && extraAfter1.disableModelInvocation === true, "多余用户技能应停用而非删除");
		assert.ok(existsSync(join(env.root, "skills", "my-rp-extra", "references", "sample.md")), "附属参考文件完整保留");
		// 工程手册 liyuan-guide 绝不受影响
		const guide = scanSkillFiles(env.root, false, "all").find((s) => s.name === "liyuan-guide");
		assert.ok(guide && !guide.disableModelInvocation);

		// 4. 再切回「扮演玩家流」：my-rp-extra 与 references 完整恢复启用
		applyPromptPreset(env.root, saved2.preset.id);
		const extraAfter2 = scanSkillFiles(env.root, false, "all").find((s) => s.dir === "my-rp-extra");
		assert.ok(extraAfter2 && !extraAfter2.disableModelInvocation);
		assert.equal(
			readFileSync(join(env.root, "skills", "my-rp-extra", "references", "sample.md"), "utf8"),
			"范文原件内容",
		);

		// 5. 初始化扮演模式：全部三板块回到随仓默认，不影响写作预设也不删除 my-rp-extra
		writeFileSync(join(env.agentDir, "SYSTEM.md"), "自定义底座", "utf8");
		const resetRes = resetPromptModeToDefault(env.root, "roleplay");
		assert.equal(resetRes.systemChanged, true, "修改过 SYSTEM.md 后初始化应标记 systemChanged");
		assert.ok(resetRes.restoredSkills.includes("rp-scene-analysis"));
		assert.ok(resetRes.restoredSkills.includes("rp-scene-analysis-user"));
		assert.deepEqual(resetRes.disabledExtraSkills, ["my-rp-extra"]);
		const resetWriter = parsePromptEntries(readFileSync(rpWriterPath, "utf8"));
		assert.equal(resetWriter.length, 21);
		assert.equal(resetWriter.filter((e) => e.enabled).length, 8);

		// 6. 删除与路径穿越防线
		assert.equal(deletePromptPreset("../escape"), false);
		assert.equal(deletePromptPreset(savedAgent.preset.id), true);
		assert.equal(listPromptPresets("agent").length, 0);
	} finally {
		env.cleanup();
	}
});

test("prompt-presets 边界回归：不跨模式停用通用技能、精确清理旧 references/、防跨模式 id 覆写、清空节点 3 不复活默认版、REST 全链路零报错", async () => {
	const env = setupIsolatedEnv();
	try {
		// 1. 创建一个无 mode 通用全局技能，然后保存基线快照（不含后续新增的 extra 技能与 stale 参考）
		saveStageSkill(env.root, {
			dir: "universal-helper",
			scope: "global",
			name: "universal-helper",
			description: "跨模式通用工具技能",
			body: "# 通用助手\n扮演与写作均可使用。",
		});
		const baseSnap = savePromptPreset(env.root, { name: "干净扮演基线", mode: "roleplay" });

		// 保存基线后再新增一个空正文同模式技能，并往 rp-scene-analysis 塞入多余 references/stale.md
		const emptyRpDir = join(env.root, "skills", "empty-rp-extra");
		mkdirSync(emptyRpDir, { recursive: true });
		writeFileSync(
			join(emptyRpDir, "SKILL.md"),
			"---\nname: empty-rp-extra\ndescription: 空正文扮演技能\nmode: roleplay\n---\n",
			"utf8",
		);
		const staleRef = join(env.root, "skills", "rp-scene-analysis", "references", "stale.md");
		mkdirSync(join(env.root, "skills", "rp-scene-analysis", "references"), { recursive: true });
		writeFileSync(staleRef, "旧参考残留", "utf8");
		assert.ok(existsSync(staleRef));

		// 2. 跨模式 id 覆盖必须拒绝
		assert.throws(
			() => savePromptPreset(env.root, { name: "尝试跨模式覆写", mode: "agent", id: baseSnap.preset.id }),
			/跨模式/,
		);

		// 3. 切回基线快照：多余 references/stale.md 必须被清除，empty-rp-extra 必须安全停用不抛错，universal-helper 必须保持启用
		const applied = applyPromptPreset(env.root, baseSnap.preset.id);
		assert.equal(existsSync(staleRef), false, "切回旧快照应清理多余 references 文件");
		assert.ok(applied.disabledExtraSkills.includes("empty-rp-extra"), "空正文同模式技能应安全停用");
		const univAfter = scanSkillFiles(env.root, false, "all").find((s) => s.dir === "universal-helper");
		assert.ok(univAfter && !univAfter.disableModelInvocation, "无 mode 通用技能绝不能被单模式切换误停");

		// 4. 通过真实进程内 REST 总线验证 /api/rules 与 /api/prompt-presets*（覆盖 P0 query.get 与空槽不复活）
		const host: RestHost = {
			cwd: env.root,
			agentDir: () => env.agentDir,
			isStreaming: () => false,
			softRefreshConfig: async () => {},
			notify: () => {},
			listModels: () => ({ current: null, models: [] }),
			selectModel: async () => ({ current: null }),
			setThinking: () => ({ thinkingLevel: "off" }),
			listSessions: async () => [],
			deleteSession: async () => {},
			currentChatId: () => undefined,
			editStoryFile: async () => {},
			batchStoryFiles: async () => {},
			runCardPreview: async () => ({ ok: true, id: "p", html: "", width: 0, height: 0, errors: [] }),
			settleCardPreview: () => false,
			settleScreenshot: () => false,
		};

		// 清空 RP_WRITER.md 后再读取：必须保留空字符串，绝不静默复活 21 条默认规则
		const putEmpty = await dispatchInProcessApi({
			method: "PUT",
			path: "/api/rules",
			body: { scope: "rpWriter", content: "" },
			host,
		});
		assert.equal(putEmpty.status, 200);
		assert.equal(readWriterRulesForMode("roleplay"), "", "清空 RP_WRITER.md 后运行时必须生效为空");
		const getEmpty = await dispatchInProcessApi({ method: "GET", path: "/api/rules", host });
		assert.equal(getEmpty.status, 200);
		assert.equal((getEmpty.body as any).rpWriter.content, "", "GET /api/rules 必须返回清空后的空内容");

		// PUT /api/rules reset: true 恢复默认
		const resetRule = await dispatchInProcessApi({
			method: "PUT",
			path: "/api/rules",
			body: { scope: "rpWriter", reset: true },
			host,
		});
		assert.equal(resetRule.status, 200);
		assert.ok(readWriterRulesForMode("roleplay").length > 200);

		// GET /api/prompt-presets?mode=roleplay（曾因 url.searchParams.get 必炸）
		const listRes = await dispatchInProcessApi({
			method: "GET",
			path: "/api/prompt-presets?mode=roleplay",
			host,
		});
		assert.equal(listRes.status, 200);
		assert.equal((listRes.body as any).presets.length, 1);

		// POST /api/prompt-presets + POST /apply + POST /reset + DELETE /api/prompt-presets?id=...
		const postRes = await dispatchInProcessApi({
			method: "POST",
			path: "/api/prompt-presets",
			body: { name: "接口保存快照", mode: "agent" },
			host,
		});
		assert.equal(postRes.status, 200);
		const createdId = (postRes.body as any).preset.id as string;

		const applyRes = await dispatchInProcessApi({
			method: "POST",
			path: "/api/prompt-presets/apply",
			body: { id: createdId },
			host,
		});
		assert.equal(applyRes.status, 200);

		const resetModeRes = await dispatchInProcessApi({
			method: "POST",
			path: "/api/prompt-presets/reset",
			body: { mode: "agent" },
			host,
		});
		assert.equal(resetModeRes.status, 200);

		const delRes = await dispatchInProcessApi({
			method: "DELETE",
			path: `/api/prompt-presets?id=${encodeURIComponent(createdId)}`,
			host,
		});
		assert.equal(delRes.status, 200);
		assert.equal((delRes.body as any).ok, true);
	} finally {
		env.cleanup();
	}
});
