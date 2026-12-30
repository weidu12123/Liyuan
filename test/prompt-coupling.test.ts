import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parsePromptEntries, toggleEntry } from "../src/prompt-entries.ts";
import { detectRpUserCouplingMismatch, type CouplingSkillLike } from "../web/src/prompt-coupling.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const rpWriterZh = readFileSync(join(repoRoot, "assets", "RP_WRITER.md"), "utf8");
const rpWriterEn = readFileSync(join(repoRoot, "assets", "RP_WRITER.en.md"), "utf8");

function makeSkills(activeName: string | null): CouplingSkillLike[] {
	return [
		{ dir: "rp-scene-analysis", name: "rp-scene-analysis", scope: "global", disabled: activeName !== "rp-scene-analysis" },
		{
			dir: "rp-scene-analysis-user",
			name: "rp-scene-analysis-user",
			scope: "global",
			disabled: activeName !== "rp-scene-analysis-user",
		},
	];
}

function enableOnlyPlayerControl(raw: string, targetName: string): ReturnType<typeof parsePromptEntries> {
	let next = raw;
	for (const e of parsePromptEntries(raw)) {
		if (e.title.startsWith("玩家控制：") || e.title.startsWith("Player Control:")) {
			next = toggleEntry(next, e.name, e.name === targetName) ?? next;
		}
	}
	return parsePromptEntries(next);
}

test("扮演联动检测（中文）：默认不扮演版 + 严禁扮演玩家对齐无告警；开启扮演 user 版时检出错配并给出双向同步目标", () => {
	const defaultEntries = parsePromptEntries(rpWriterZh);
	assert.equal(detectRpUserCouplingMismatch(makeSkills("rp-scene-analysis"), defaultEntries), null);

	// 节点 2 开扮演 user 版 + 节点 3 严禁扮演 → 错配
	const m1 = detectRpUserCouplingMismatch(makeSkills("rp-scene-analysis-user"), defaultEntries);
	assert.ok(m1);
	assert.equal(m1.kind, "skill-user-writer-off");
	assert.equal(m1.activeWriterEntry.name, "玩家控制：严禁扮演与描写心理");
	assert.equal(m1.suggestedWriterEntry?.name, "玩家控制：允许自然扮演玩家");
	assert.equal(m1.suggestedSkill?.name, "rp-scene-analysis");

	// 节点 2 开扮演 user 版 + 节点 3 轻推衔接 → 同样错配（轻推不写台词与心理）
	const lightEntries = enableOnlyPlayerControl(rpWriterZh, "玩家控制：允许轻推衔接（不代做决定）");
	const m2 = detectRpUserCouplingMismatch(makeSkills("rp-scene-analysis-user"), lightEntries);
	assert.ok(m2);
	assert.equal(m2.kind, "skill-user-writer-off");
	assert.equal(m2.suggestedWriterEntry?.name, "玩家控制：允许自然扮演玩家");

	// 双方都切到允许扮演玩家 → 对齐无告警
	const allowEntries = enableOnlyPlayerControl(rpWriterZh, "玩家控制：允许自然扮演玩家");
	assert.equal(detectRpUserCouplingMismatch(makeSkills("rp-scene-analysis-user"), allowEntries), null);

	// 节点 2 不扮演版 + 节点 3 允许自然扮演玩家 → 反向错配
	const m3 = detectRpUserCouplingMismatch(makeSkills("rp-scene-analysis"), allowEntries);
	assert.ok(m3);
	assert.equal(m3.kind, "skill-nonuser-writer-on");
	assert.equal(m3.suggestedWriterEntry?.name, "玩家控制：严禁扮演与描写心理");
	assert.equal(m3.suggestedSkill?.name, "rp-scene-analysis-user");
});

test("扮演联动检测（英文）：RP_WRITER.en.md 双向错配与对齐检测正确", () => {
	const defaultEntries = parsePromptEntries(rpWriterEn);
	assert.equal(detectRpUserCouplingMismatch(makeSkills("rp-scene-analysis"), defaultEntries), null);

	const m1 = detectRpUserCouplingMismatch(makeSkills("rp-scene-analysis-user"), defaultEntries);
	assert.ok(m1);
	assert.equal(m1.kind, "skill-user-writer-off");
	assert.equal(m1.suggestedWriterEntry?.name, "Player Control: Play {{user}} Naturally");

	const allowEntries = enableOnlyPlayerControl(rpWriterEn, "Player Control: Play {{user}} Naturally");
	assert.equal(detectRpUserCouplingMismatch(makeSkills("rp-scene-analysis-user"), allowEntries), null);

	const m2 = detectRpUserCouplingMismatch(makeSkills("rp-scene-analysis"), allowEntries);
	assert.ok(m2);
	assert.equal(m2.kind, "skill-nonuser-writer-on");
	assert.equal(m2.suggestedWriterEntry?.name, "Player Control: Never Act or Write Thoughts");
	assert.equal(m2.suggestedSkill?.name, "rp-scene-analysis-user");
});

test("扮演联动检测边界：自定义技能名、关闭全部推演或关闭整个玩家控制组时不误报", () => {
	const defaultEntries = parsePromptEntries(rpWriterZh);
	assert.equal(detectRpUserCouplingMismatch(makeSkills(null), defaultEntries), null);
	assert.equal(
		detectRpUserCouplingMismatch(
			[{ dir: "my-custom-rp", name: "my-custom-rp", scope: "global", disabled: false }],
			defaultEntries,
		),
		null,
	);

	// 全部玩家控制条目均关闭 → 不误报
	const noControlEntries = enableOnlyPlayerControl(rpWriterZh, "__none__");
	assert.equal(detectRpUserCouplingMismatch(makeSkills("rp-scene-analysis-user"), noControlEntries), null);

	// 对向技能已被用户删除 → 仍能报提示，但 suggestedSkill 为 null 不崩溃
	const onlyUserSkill: CouplingSkillLike[] = [
		{ dir: "rp-scene-analysis-user", name: "rp-scene-analysis-user", scope: "global", disabled: false },
	];
	const m = detectRpUserCouplingMismatch(onlyUserSkill, defaultEntries);
	assert.ok(m);
	assert.equal(m.suggestedSkill, null);
	assert.equal(m.suggestedWriterEntry?.name, "玩家控制：允许自然扮演玩家");
});
