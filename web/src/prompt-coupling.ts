/**
 * 扮演模式节点 2（演前心理推演技能）与节点 3（RP_WRITER.md 玩家控制条目）的联动错配检测。
 * 纯函数实现，供前端 PresetPanel 渲染轻提示与一键同步按钮，并便于单元测试直接覆盖中英文条目。
 */

import type { PromptEntry } from "../../src/prompt-entries.ts";

export interface CouplingSkillLike {
	dir: string;
	name: string;
	disabled: boolean;
	shadowed?: boolean;
	scope: "global" | "card";
}

export type RpUserCouplingKind = "skill-user-writer-off" | "skill-nonuser-writer-on";

export interface RpUserCouplingMismatch<TSkill extends CouplingSkillLike = CouplingSkillLike> {
	kind: RpUserCouplingKind;
	activeSkill: TSkill;
	activeWriterEntry: PromptEntry;
	/** 留在节点 2 时，可一键同步切换的节点 3 目标条目（可能已被用户删除而为空） */
	suggestedWriterEntry: PromptEntry | null;
	/** 留在节点 3 时，可一键同步切换的节点 2 目标推演技能（可能已被用户删除而为空） */
	suggestedSkill: TSkill | null;
}

const PLAYER_CONTROL_PREFIXES = ["玩家控制：", "玩家控制:", "Player Control:"] as const; // i18n-ignore：RP_WRITER 条目标题前缀匹配

export function isPlayerControlTitle(title: string): boolean {
	const trimmed = title.trim();
	return PLAYER_CONTROL_PREFIXES.some((p) => trimmed.startsWith(p));
}

export function isPlayUserAllowedTitle(title: string): boolean {
	const trimmed = title.trim();
	return (
		trimmed.includes("允许自然扮演") || // i18n-ignore：RP_WRITER 条目标题关键字匹配
		/play\s+\{\{user\}\}\s+naturally/i.test(trimmed) ||
		/play\s+player\s+naturally/i.test(trimmed)
	);
}

export function isPlayUserForbiddenTitle(title: string): boolean {
	const trimmed = title.trim();
	return trimmed.includes("严禁扮演") || /never\s+act/i.test(trimmed); // i18n-ignore：RP_WRITER 条目标题关键字匹配
}

/**
 * 检测扮演模式下节点 2（`rp-scene-analysis` / `rp-scene-analysis-user`）与节点 3（`玩家控制：...`）是否配置打架：
 * - 节点 2 开启 `rp-scene-analysis-user`（推演 `{{user}}` 心理），但节点 3 启用的是「严禁扮演」或「轻推衔接」（正文拦住 `{{user}}` 演出）；
 * - 节点 2 开启 `rp-scene-analysis`（不推演 `{{user}}`），但节点 3 启用了「允许自然扮演玩家」（正文需要演 `{{user}}` 却缺演前推演）。
 * 自定义技能名、关闭全部推演或关闭整个「玩家控制」组时不误报，返回 null。
 */
export function detectRpUserCouplingMismatch<TSkill extends CouplingSkillLike>(
	reasoningSkills: readonly TSkill[],
	writerEntries: readonly PromptEntry[],
): RpUserCouplingMismatch<TSkill> | null {
	const visibleSkills = reasoningSkills.filter((s) => !s.shadowed);
	const activeSkill = visibleSkills.find((s) => !s.disabled) ?? null;
	if (!activeSkill) return null;
	const isUserSkill = activeSkill.name === "rp-scene-analysis-user";
	const isNonUserSkill = activeSkill.name === "rp-scene-analysis";
	if (!isUserSkill && !isNonUserSkill) return null;

	const controlEntries = writerEntries.filter((e) => isPlayerControlTitle(e.title));
	const activeWriterEntry = controlEntries.find((e) => e.enabled) ?? null;
	if (!activeWriterEntry) return null;

	const writerPlaysUser = isPlayUserAllowedTitle(activeWriterEntry.title);

	if (isUserSkill && !writerPlaysUser) {
		const suggestedWriterEntry = controlEntries.find((e) => isPlayUserAllowedTitle(e.title)) ?? null;
		const suggestedSkill = visibleSkills.find((s) => s.name === "rp-scene-analysis") ?? null;
		return {
			kind: "skill-user-writer-off",
			activeSkill,
			activeWriterEntry,
			suggestedWriterEntry,
			suggestedSkill,
		};
	}

	if (isNonUserSkill && writerPlaysUser) {
		const suggestedWriterEntry =
			controlEntries.find((e) => isPlayUserForbiddenTitle(e.title)) ??
			controlEntries.find((e) => !isPlayUserAllowedTitle(e.title)) ??
			null;
		const suggestedSkill = visibleSkills.find((s) => s.name === "rp-scene-analysis-user") ?? null;
		return {
			kind: "skill-nonuser-writer-on",
			activeSkill,
			activeWriterEntry,
			suggestedWriterEntry,
			suggestedSkill,
		};
	}

	return null;
}
