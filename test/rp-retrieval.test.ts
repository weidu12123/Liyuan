import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySearch as searchTool } from "../src/tools/memory.ts";
import { memoryListChunks, memoryReadChunk, memorySearchReport, onNarrativeTurnEnd, updateMemoryConfig, updateStoreConfig } from "../src/memory/service.ts";
import { modelVisibleSkillFiles, readStageSkill, scanSkillFiles } from "../src/stage/materials.ts";
import { saveStageSkill } from "../src/stage/skill-store.ts";

const ctx = { surface: "stage" as const, language: "中文" };
function sandbox(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-retrieval-v3-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("会话记忆：检索和精确读取同守分支、会话隔离，停用单独报告", async (t) => {
	const cwd = sandbox(t), scope = { sessionId: "s", card: "card.json" };
	updateMemoryConfig(cwd, { enabled: true, embedMode: "local" });
	updateStoreConfig(cwd, "narrative", { enabled: true, everyNTurns: 1 });
	await onNarrativeTurnEnd(cwd, scope, "她在东门交出了玉佩，并与旧友约好秋天再见。", { nodeId: "old", branchIds: new Set(["u", "old"]) });
	const chunks = memoryListChunks(cwd, scope, "narrative");
	assert.equal(chunks.length, 1);
	const ref = `session:narrative:${chunks[0].id}`;
	assert.equal(memoryReadChunk(cwd, scope, ref, new Set(["u"])), undefined);
	assert.equal(memoryReadChunk(cwd, scope, ref, new Set()), undefined);
	assert.equal(memoryReadChunk(cwd, { ...scope, sessionId: "other" }, ref, new Set(["u", "old"])), undefined);
	assert.equal(memoryReadChunk(cwd, scope, ref, new Set(["u", "old"]))?.text, chunks[0].text);
	const found = await memorySearchReport(cwd, scope, "东门 玉佩", new Set(["u", "old"]));
	assert.ok(found.hits.some((h) => h.ref === ref));
	assert.equal((await memorySearchReport(cwd, scope, "东门 玉佩", new Set(["u"]))).hits.length, 0);
	updateMemoryConfig(cwd, { enabled: false });
	assert.ok((await memorySearchReport(cwd, scope, "玉佩", new Set(["old"]))).sources.every((s) => s.status === "disabled"));
	assert.throws(() => memoryReadChunk(cwd, scope, ref, new Set(["old"])), /停用/);
});

test("记忆工具：失败、停用、真正无命中有不同结果；引用读取不做模糊替代", async (t) => {
	const disabled = await searchTool.run({ query: "玉佩" }, { searchMemory: async () => ({ hits: [], sources: [{ scope: "session", status: "disabled" }] }) }, ctx);
	assert.equal(JSON.parse(disabled.text).sources[0].status, "disabled");
	const missing = await searchTool.run({ query: "玉佩" }, { searchMemory: async () => ({ hits: [], sources: [{ scope: "session", status: "ok" }] }) }, ctx);
	assert.equal(JSON.parse(missing.text).sources[0].status, "ok");
	const failed = await searchTool.run({ query: "玉佩" }, { searchMemory: async () => { throw new Error("索引不可读"); } }, ctx);
	assert.equal(failed.isError, true);
});

test("卡级技能：覆盖全局、停用可遮盖、引用按需读取，编辑与读取同目录", (t) => {
	const cwd = sandbox(t), cardDir = join(cwd, "cards", "测试卡");
	mkdirSync(cardDir, { recursive: true }); writeFileSync(join(cardDir, "角色.json"), JSON.stringify({ data: { name: "测试卡" } }));
	writeFileSync(join(cwd, "liyuan.config.json"), JSON.stringify({ card: "cards/测试卡" }));
	const skill = (root: string, body: string, disabled = false) => {
		const dir = join(root, "method"); mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "SKILL.md"), `---\nname: method\ndescription: 写作参考\n${disabled ? "disable-model-invocation: true\n" : ""}---\n${body}`);
		return dir;
	};
	skill(join(cwd, "skills"), "全局正文");
	const dir = skill(join(cardDir, "技能"), "卡级正文", true);
	assert.equal(scanSkillFiles(cwd)[0].scope, "card");
	assert.equal(scanSkillFiles(cwd, true).length, 2, "管理面仍可看到被覆盖的全局来源");
	assert.equal(modelVisibleSkillFiles(cwd).length, 0);
	assert.equal(readStageSkill(cwd, "method"), undefined);
	skill(join(cardDir, "技能"), "卡级正文");
	mkdirSync(join(dir, "references")); writeFileSync(join(dir, "references", "scene.md"), "精确\n\t引用");
	assert.equal(JSON.parse(readStageSkill(cwd, "method", "references/scene.md")!).content, "精确\n\t引用");
	writeFileSync(join(cardDir, "outside.md"), "包外文本");
	assert.throws(() => readStageSkill(cwd, "method", "../../outside.md"));
	symlinkSync(cardDir, join(dir, "escape"), "junction");
	assert.throws(() => readStageSkill(cwd, "method", "escape/outside.md"), /超出/);
	saveStageSkill(cwd, { dir: "method", name: "method", description: "写作参考", body: "编辑后的卡级正文" });
	assert.equal(JSON.parse(readStageSkill(cwd, "method")!).content, "编辑后的卡级正文");
	assert.ok(readFileSync(join(cwd, "skills", "method", "SKILL.md"), "utf8").includes("全局正文"));
	saveStageSkill(cwd, { dir: "method", scope: "global", name: "method", description: "写作参考", body: "编辑后的全局正文" });
	assert.equal(JSON.parse(readStageSkill(cwd, "method")!).content, "编辑后的卡级正文");
	assert.ok(readFileSync(join(cwd, "skills", "method", "SKILL.md"), "utf8").includes("编辑后的全局正文"));
});
