/**
 * 提示词调用链面板（纵向 3 节点骨架 + 右侧编辑器）：
 * 按真实 LLM 调用顺序从上到下排列 3 个板块：
 *   1. 启动前加载（全局 SYSTEM.md → 当前模式 APPEND_SYSTEM.md / AGENT_APPEND_SYSTEM.md）
 *   2. 幕后推演（主循环 skill_read 按需读取的分析文档，读写 /api/stage-skills）
 *   3. 动笔写正文（当前模式 RP_WRITER.md / AGENT_WRITER.md 可开关条目 + 默认身份声明只读预览）
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { apiDelete, apiGet, apiPost, apiPut, type RulesResponse, type RulesSaveResponse } from "../api.ts";
import { renderMarkdown } from "./ArtifactPanel.tsx";
import {
	IconChevronDown,
	IconChevronLeft,
	IconChevronRight,
	IconClose,
	IconPlus,
} from "./icons.tsx";
import { bumpWatchPanels, ConfirmButton, PanelStatus, Toggle, useAction, usePanelData } from "./kit.tsx";
import { getLocale, t } from "../i18n/index.ts";
import { detectRpUserCouplingMismatch } from "../prompt-coupling.ts";
import {
	appendEntry,
	deleteEntry,
	escapeEntryText,
	parsePromptEntries,
	renderSkillBodyForModel,
	setEntryContent,
	toggleEntry,
	type PromptEntry,
} from "../../../src/prompt-entries.ts";

const SKILL_ENTRY_OPTS = { maxLevel: 2 } as const;
const SKILL_WARN_CHARS = 5500;

export type PromptScope = "system" | "global" | "agent" | "rpWriter" | "agentWriter";
export type PipelineMode = "roleplay" | "agent";
type PipelineNodeId = "preload" | "reasoning" | "drafting";

export type PresetEditTarget =
	| { kind: "rule"; scope: PromptScope; mode: "entry" | "full" | "create"; entryName?: string }
	| { kind: "skill"; dir: string; scope: "global" | "card"; mode?: "entry" | "full" | "create"; entryName?: string }
	| { kind: "skill-create"; mode: PipelineMode }
	| { kind: "composer-builtin"; mode: PipelineMode };

interface PromptSlotMeta {
	scope: PromptScope;
	title: () => string;
	file: string;
	effect: "beat" | "restart";
	orderTag: () => string;
	hint: () => string;
}

interface StageSkillItem {
	dir: string;
	name: string;
	description: string;
	chars: number;
	enabledChars?: number;
	hasBuiltinDefault?: boolean;
	body: string;
	disabled: boolean;
	scope: "global" | "card";
	shadowed?: boolean;
	shadowedBy?: "global" | "card";
	mode?: "roleplay" | "agent" | "authoring";
	guard?: "new-story" | "rp-beat";
	referenceFiles?: string[];
}

interface StageSkillsResponse {
	defaultScope: "global" | "card";
	skills: StageSkillItem[];
}

interface PromptPresetSummary {
	id: string;
	name: string;
	mode: PipelineMode;
	updatedAt: string;
	skillCount: number;
	enabledSkillCount: number;
	enabledWriterCount: number;
	totalWriterCount: number;
}

interface PromptPresetsResponse {
	presets: PromptPresetSummary[];
}

/** 纯工程参考手册不混入「幕后推演」预设节点（仍在完整技能库管理） */
const ENGINEERING_GUIDE_NAMES = new Set(["liyuan-guide", "card-authoring"]);

const SYSTEM_SLOT: PromptSlotMeta = {
	scope: "system",
	title: () => t("梨园系统提示词"),
	file: "SYSTEM.md", // i18n-ignore
	effect: "restart",
	orderTag: () => t("先加载"),
	hint: () => t("扮演与写作模式共用的底层环境与工作区契约（SYSTEM.md），修改后重启梨园生效。"),
};

const ROLEPLAY_SLOT: PromptSlotMeta = {
	scope: "global",
	title: () => t("扮演模式系统提示词"),
	file: "APPEND_SYSTEM.md", // i18n-ignore
	effect: "beat",
	orderTag: () => t("后加载"),
	hint: () => t("扮演模式全局常驻系统提示词（APPEND_SYSTEM.md），对所有角色卡的扮演会话生效。"),
};

const AGENT_SLOT: PromptSlotMeta = {
	scope: "agent",
	title: () => t("写作模式系统提示词"),
	file: "AGENT_APPEND_SYSTEM.md", // i18n-ignore
	effect: "beat",
	orderTag: () => t("后加载"),
	hint: () => t("写作模式全局常驻系统提示词（AGENT_APPEND_SYSTEM.md），对所有写作模式项目生效。"),
};

const RP_WRITER_SLOT: PromptSlotMeta = {
	scope: "rpWriter",
	title: () => t("扮演动笔提示词"),
	file: "RP_WRITER.md", // i18n-ignore
	effect: "beat",
	orderTag: () => t("起笔前生效"),
	hint: () => t("扮演模式真正动笔写正文时直接附带的规则条目（如叙事人称、玩家控制、篇幅字数、输入转述、内心描写与去八股）；互斥组内开启一条时自动关闭同组其余。"),
};

const AGENT_WRITER_SLOT: PromptSlotMeta = {
	scope: "agentWriter",
	title: () => t("写作动笔提示词"),
	file: "AGENT_WRITER.md", // i18n-ignore
	effect: "beat",
	orderTag: () => t("起笔前生效"),
	hint: () => t("写作模式真正动笔写正文时直接附带的规则条目（如叙事人称、篇幅字数、内心描写与去八股）；互斥组内开启一条时自动关闭同组其余。"),
};

const ALL_SLOTS: PromptSlotMeta[] = [SYSTEM_SLOT, ROLEPLAY_SLOT, AGENT_SLOT, RP_WRITER_SLOT, AGENT_WRITER_SLOT];

function slotsForMode(mode: PipelineMode): PromptSlotMeta[] {
	return mode === "roleplay" ? [SYSTEM_SLOT, ROLEPLAY_SLOT] : [SYSTEM_SLOT, AGENT_SLOT];
}

function writerSlotForMode(mode: PipelineMode): PromptSlotMeta {
	return mode === "roleplay" ? RP_WRITER_SLOT : AGENT_WRITER_SLOT;
}

/** 互斥单选前缀：同一文件内开启某一组条目（如叙事人称、玩家控制、篇幅字数、输入转述、内心描写）时，自动关闭该组其余条目避免冲突 */
const MUTEX_GROUPS: ReadonlyArray<{ group: string; prefixes: readonly string[] }> = [
	{ group: "narrative-person", prefixes: ["叙事人称：", "叙事人称:", "Narrative Person:"] }, // i18n-ignore：条目分组前缀匹配
	{ group: "player-control", prefixes: ["玩家控制：", "玩家控制:", "Player Control:"] }, // i18n-ignore：条目分组前缀匹配
	{ group: "prose-length", prefixes: ["篇幅字数：", "篇幅字数:", "Prose Length:"] }, // i18n-ignore：条目分组前缀匹配
	{ group: "input-handling", prefixes: ["输入转述：", "输入转述:", "Input Handling:"] }, // i18n-ignore：条目分组前缀匹配
	{ group: "inner-thoughts", prefixes: ["内心描写：", "内心描写:", "Inner Thoughts:"] }, // i18n-ignore：条目分组前缀匹配
];

function mutexGroupOfTitle(title: string): string | null {
	const trimmed = title.trim();
	for (const { group, prefixes } of MUTEX_GROUPS) {
		for (const prefix of prefixes) {
			if (trimmed.startsWith(prefix)) return group;
		}
	}
	return null;
}

function builtinComposerIdentity(mode: PipelineMode): string {
	const en = getLocale() === "en";
	if (mode === "roleplay") {
		return en
			? "You are a fiction narrator performing this roleplay beat live. Write vivid, grounded story prose directly from the exact moment the player stopped. If the character card or its lore requests display blocks (such as a status panel, option card, or inner-thought block), output them naturally at the card's specified position and format alongside the prose; never output meta-analysis tags (such as `<descriptive_analysis>`), out-of-character commentary, outlines, tool notes, or wrapping code fences around the whole reply."
			: "你是正在执笔演出的职业小说叙事者，直接承接玩家最后一刻写出本拍生动剧情正文。若角色卡设定或常驻规则要求附带前端展示块（如状态栏、选项框、内心卡等），按卡内约定位置与格式自然输出；除此之外严禁输出戏外分析标签（如 `<descriptive_analysis>`）、过程旁白、任务汇报或包裹整条回复的外层代码块围栏。"; // i18n-ignore：引擎内置原文镜像
	}
	return en
		? "You are a fiction author currently drafting a story chapter. Write the complete chapter prose directly based on the provided setting, preceding chapters, discussion consensus, chapter notes, style references, and brief. Output story prose only — never output greetings, meta-commentary, outlines, tool notes, wrapping code fences, or closing summaries. Begin with the first line of the chapter and end with its final line."
		: "你是正在执笔撰写的职业小说作者。请根据提供的作品设定、前文正文、讨论共识、水下推演笔记、文风参考与本章要求，直接写出本章完整正文。严禁输出任何开场寒暄、提纲说明、任务汇报、外层代码块围栏或结尾总结——从正文第一句开始，到本章最后一句结束。"; // i18n-ignore：引擎内置原文镜像
}

let activePromptEditorDirty = false;
let promptEditorResetSeq = 0;
const promptEditorResetListeners = new Set<() => void>();

function bumpPromptEditorReset(): void {
	promptEditorResetSeq += 1;
	activePromptEditorDirty = false;
	for (const fn of promptEditorResetListeners) fn();
}

function usePromptEditorResetSeq(): number {
	const [seq, setSeq] = useState(promptEditorResetSeq);
	useEffect(() => {
		const onReset = () => setSeq(promptEditorResetSeq);
		promptEditorResetListeners.add(onReset);
		return () => {
			promptEditorResetListeners.delete(onReset);
		};
	}, []);
	return seq;
}

export function confirmDiscardPromptEditor(): boolean {
	if (!activePromptEditorDirty) return true;
	return window.confirm(t("当前编辑内容尚未保存，确定放弃修改并切换吗？"));
}

const confirmDiscardIfDirty = confirmDiscardPromptEditor;

function contentOfScope(rulesData: RulesResponse | null, scope: PromptScope): string {
	if (!rulesData) return "";
	if (scope === "system") return rulesData.system?.content ?? "";
	if (scope === "global") return rulesData.global?.content ?? "";
	if (scope === "agent") return rulesData.agent?.content ?? "";
	if (scope === "rpWriter") return rulesData.rpWriter?.content ?? "";
	return rulesData.agentWriter?.content ?? "";
}

function filterReasoningSkills(skills: StageSkillItem[], mode: PipelineMode): StageSkillItem[] {
	// 节点 2 只纳管带当前模式守卫的推演主文档（必定会被 guard 强制触发 skill_read）；
	// 不带 guard 的普通技能不混入节点 2，统一归左侧「管理全部技能」，避免用户加了却不被模型读取。
	const wantedGuard = mode === "roleplay" ? "rp-beat" : "new-story";
	return skills.filter((s) => {
		if (ENGINEERING_GUIDE_NAMES.has(s.name)) return false;
		if (s.guard !== wantedGuard) return false;
		if (mode === "roleplay") return s.mode !== "authoring" && s.mode !== "agent";
		return s.mode !== "roleplay";
	});
}

function guardLabel(guard?: "new-story" | "rp-beat"): string | null {
	if (guard === "rp-beat") return t("演前守卫");
	if (guard === "new-story") return t("新章守卫");
	return null;
}

export function PresetPanel({
	toast,
	activeMode = "roleplay",
	editorTarget,
	onChangeEditorTarget,
	onOpenSkillLibrary,
}: {
	toast: (level: "info" | "warning" | "error", text: string) => void;
	activeMode?: PipelineMode;
	editorTarget?: PresetEditTarget | null;
	onChangeEditorTarget?: (target: PresetEditTarget | null) => void;
	onOpenSkillLibrary?: () => void;
}) {
	const rules = usePanelData(() => apiGet<RulesResponse>("/api/rules"), { cacheKey: "/api/rules", watchAgent: true });
	const skillData = usePanelData(() => apiGet<StageSkillsResponse>("/api/stage-skills", { bypassCache: true }), {
		cacheKey: "/api/stage-skills",
		watchAgent: true,
	});
	const presetsData = usePanelData(
		() => apiGet<PromptPresetsResponse>("/api/prompt-presets", { bypassCache: true }),
		{ cacheKey: "/api/prompt-presets", watchAgent: true },
	);
	const { busy, run } = useAction(toast);

	const [viewMode, setViewMode] = useState<PipelineMode>(activeMode);
	useEffect(() => {
		setViewMode(activeMode);
	}, [activeMode]);
	const [presetMenuOpen, setPresetMenuOpen] = useState(false);
	const [saveModalOpen, setSaveModalOpen] = useState(false);
	const [saveName, setSaveName] = useState("");
	const presetMenuRef = useRef<HTMLDivElement | null>(null);
	const saveInputRef = useRef<HTMLInputElement | null>(null);
	const [openNodes, setOpenNodes] = useState<Record<PipelineNodeId, boolean>>({
		preload: true,
		reasoning: false,
		drafting: false,
	});
	const [openScopes, setOpenScopes] = useState<Record<PromptScope, boolean>>({
		system: false,
		global: false,
		agent: false,
		rpWriter: true,
		agentWriter: true,
	});
	const [openSkillKeys, setOpenSkillKeys] = useState<Record<string, boolean>>({});

	useEffect(() => {
		setPresetMenuOpen(false);
	}, [viewMode]);

	useEffect(() => {
		if (!presetMenuOpen) return;
		const onMouseDown = (ev: MouseEvent) => {
			if (presetMenuRef.current && !presetMenuRef.current.contains(ev.target as Node)) {
				setPresetMenuOpen(false);
			}
		};
		const onKeyDown = (ev: KeyboardEvent) => {
			if (ev.key === "Escape") {
				ev.preventDefault();
				ev.stopPropagation();
				setPresetMenuOpen(false);
			}
		};
		window.addEventListener("mousedown", onMouseDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("mousedown", onMouseDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [presetMenuOpen]);

	useEffect(() => {
		if (!saveModalOpen) return;
		const timer = window.setTimeout(() => saveInputRef.current?.focus(), 20);
		const onKeyDown = (ev: KeyboardEvent) => {
			if (ev.key === "Escape" && !busy) {
				ev.preventDefault();
				ev.stopPropagation();
				setSaveModalOpen(false);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.clearTimeout(timer);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [saveModalOpen, busy]);

	const toggleNode = (id: PipelineNodeId) => {
		setOpenNodes((prev) => ({ ...prev, [id]: !prev[id] }));
	};

	const openEditor = (next: PresetEditTarget | null) => {
		if (!onChangeEditorTarget) return;
		if (!confirmDiscardIfDirty()) return;
		onChangeEditorTarget(next);
	};

	const saveSlotRaw = async (scope: PromptScope, nextContent: string, okMsg: string) => {
		await apiPut<RulesSaveResponse>("/api/rules", { scope, content: nextContent });
		toast("info", okMsg);
		rules.reload();
		bumpWatchPanels();
	};

	const onResetSlot = (slot: PromptSlotMeta) => {
		if (!confirmDiscardIfDirty()) return;
		void run(async () => {
			await apiPut<RulesSaveResponse>("/api/rules", { scope: slot.scope, reset: true });
			toast(
				"info",
				slot.effect === "restart"
					? t("{title}已恢复默认——重启梨园后生效", { title: slot.title() })
					: t("{title}已恢复默认", { title: slot.title() }),
			);
			bumpPromptEditorReset();
			rules.reload();
			bumpWatchPanels();
			if (editorTarget?.kind === "rule" && editorTarget.scope === slot.scope && editorTarget.mode === "entry") {
				onChangeEditorTarget?.({ kind: "rule", scope: slot.scope, mode: "full" });
			}
		});
	};

	const onResetMode = () => {
		if (!confirmDiscardIfDirty()) return;
		setPresetMenuOpen(false);
		void run(async () => {
			const res = await apiPost<{ ok: boolean; systemChanged?: boolean }>("/api/prompt-presets/reset", {
				mode: viewMode,
			});
			const baseMsg =
				viewMode === "roleplay" ? t("扮演模式已初始化为默认") : t("写作模式已初始化为默认");
			toast("info", res.systemChanged ? t("{msg}（SYSTEM.md 有变动，重启梨园后生效）", { msg: baseMsg }) : baseMsg);
			bumpPromptEditorReset();
			rules.reload();
			skillData.reload();
			presetsData.reload();
			bumpWatchPanels();
			if (editorTarget?.kind === "rule" && editorTarget.mode === "entry") {
				onChangeEditorTarget?.({ kind: "rule", scope: editorTarget.scope, mode: "full" });
			} else if (editorTarget?.kind === "skill" && editorTarget.mode === "entry") {
				onChangeEditorTarget?.({ kind: "skill", dir: editorTarget.dir, scope: editorTarget.scope, mode: "full" });
			}
		});
	};

	const onApplyPreset = (preset: PromptPresetSummary) => {
		if (!confirmDiscardIfDirty()) return;
		if (!window.confirm(t("应用预设「{name}」？这将替换当前模式的三个板块配置（系统提示词、推演技能与执笔规则）。", { name: preset.name }))) {
			return;
		}
		setPresetMenuOpen(false);
		void run(async () => {
			const res = await apiPost<{ ok: boolean; systemChanged?: boolean }>("/api/prompt-presets/apply", {
				id: preset.id,
			});
			const baseMsg = t("已切换预设「{name}」", { name: preset.name });
			toast("info", res.systemChanged ? t("{msg}（SYSTEM.md 有变动，重启梨园后生效）", { msg: baseMsg }) : baseMsg);
			bumpPromptEditorReset();
			rules.reload();
			skillData.reload();
			presetsData.reload();
			bumpWatchPanels();
			if (editorTarget?.kind === "rule" && editorTarget.mode === "entry") {
				onChangeEditorTarget?.({ kind: "rule", scope: editorTarget.scope, mode: "full" });
			} else if (editorTarget?.kind === "skill" && editorTarget.mode === "entry") {
				onChangeEditorTarget?.({ kind: "skill", dir: editorTarget.dir, scope: editorTarget.scope, mode: "full" });
			}
		});
	};

	const onDeletePreset = (preset: PromptPresetSummary) => {
		void run(async () => {
			await apiDelete(`/api/prompt-presets?id=${encodeURIComponent(preset.id)}`);
			toast("info", t("已删除预设「{name}」", { name: preset.name }));
			presetsData.reload();
			bumpWatchPanels();
		});
	};

	const onSavePreset = () => {
		const trimmed = saveName.trim();
		if (!trimmed) {
			toast("warning", t("请填写预设名称"));
			return;
		}
		const willOverwrite = modePresets.some((p) => p.name.trim().toLowerCase() === trimmed.toLowerCase());
		if (willOverwrite && !window.confirm(t("已有同名预设「{name}」，确认覆盖保存吗？", { name: trimmed }))) {
			return;
		}
		void run(async () => {
			const res = await apiPost<{ ok: boolean; preset: PromptPresetSummary; overwritten?: boolean }>(
				"/api/prompt-presets",
				{ name: trimmed, mode: viewMode },
			);
			setSaveModalOpen(false);
			setSaveName("");
			toast(
				"info",
				res.overwritten
					? t("已更新预设「{name}」", { name: res.preset.name })
					: t("已保存预设「{name}」", { name: res.preset.name }),
			);
			presetsData.reload();
			bumpWatchPanels();
		});
	};

	const onToggleEntry = (slot: PromptSlotMeta, entry: PromptEntry, enabled: boolean) => {
		let next = contentOfScope(rules.data, slot.scope);
		if (enabled) {
			const group = mutexGroupOfTitle(entry.title);
			if (group) {
				for (const other of parsePromptEntries(next)) {
					if (other.name === entry.name || !other.enabled) continue;
					if (mutexGroupOfTitle(other.title) === group) {
						next = toggleEntry(next, other.name, false) ?? next;
					}
				}
			}
		}
		const toggled = toggleEntry(next, entry.name, enabled);
		if (toggled === null) return;
		void run(() =>
			saveSlotRaw(
				slot.scope,
				toggled,
				t("{title}：{state}", {
					title: entry.title || slot.title(),
					state: enabled ? t("已开启") : t("已关闭"),
				}),
			),
		);
	};

	const onToggleSkill = (skill: StageSkillItem, enabled: boolean) => {
		void run(async () => {
			// 同模式下带同一 guard（如 rp-beat）的两份互斥推演文档，开启一份时自动关闭其余同 guard 文档，避免双读打架
			if (enabled && skill.guard) {
				const conflicting = reasoningSkills.filter(
					(other) =>
						!(other.dir === skill.dir && other.scope === skill.scope) &&
						!other.disabled &&
						other.guard === skill.guard,
				);
				for (const other of conflicting) {
					await apiPost("/api/stage-skills", {
						dir: other.dir,
						scope: other.scope,
						name: other.name,
						description: other.description,
						body: other.body,
						disabled: true,
					});
				}
			}
			await apiPost("/api/stage-skills", {
				dir: skill.dir,
				scope: skill.scope,
				name: skill.name,
				description: skill.description,
				body: skill.body,
				disabled: !enabled,
			});
			toast(
				"info",
				t("{title}：{state}", {
					title: skill.name,
					state: enabled ? t("已开启") : t("已关闭"),
				}),
			);
			skillData.reload();
			bumpWatchPanels();
		});
	};

	const onToggleSkillEntry = (skill: StageSkillItem, entry: PromptEntry, enabled: boolean) => {
		const nextBody = toggleEntry(skill.body, entry.name, enabled, SKILL_ENTRY_OPTS);
		if (nextBody === null) return;
		void run(async () => {
			await apiPost("/api/stage-skills", {
				dir: skill.dir,
				scope: skill.scope,
				name: skill.name,
				description: skill.description,
				body: nextBody,
				disabled: skill.disabled,
			});
			toast(
				"info",
				t("{title}：{state}", {
					title: entry.title || skill.name,
					state: enabled ? t("已开启") : t("已关闭"),
				}),
			);
			skillData.reload();
			bumpWatchPanels();
		});
	};

	const onResetSkill = (skill: StageSkillItem) => {
		if (!confirmDiscardIfDirty()) return;
		void run(async () => {
			await apiPost("/api/stage-skills", {
				dir: skill.dir,
				scope: skill.scope,
				reset: true,
			});
			toast("info", t("{title}已恢复默认", { title: skill.name }));
			bumpPromptEditorReset();
			skillData.reload();
			bumpWatchPanels();
			if (
				editorTarget?.kind === "skill" &&
				editorTarget.dir === skill.dir &&
				editorTarget.scope === skill.scope &&
				editorTarget.mode === "entry"
			) {
				onChangeEditorTarget?.({ kind: "skill", dir: skill.dir, scope: skill.scope, mode: "full" });
			}
		});
	};

	const modeSlots = useMemo(() => slotsForMode(viewMode), [viewMode]);
	const writerSlot = useMemo(() => writerSlotForMode(viewMode), [viewMode]);
	const writerEntries = useMemo(
		() => parsePromptEntries(contentOfScope(rules.data, writerSlot.scope)),
		[rules.data, writerSlot.scope],
	);
	const writerEnabledCount = useMemo(() => writerEntries.filter((e) => e.enabled).length, [writerEntries]);
	const reasoningSkills = useMemo(
		() => filterReasoningSkills(skillData.data?.skills ?? [], viewMode),
		[skillData.data, viewMode],
	);
	const activeReasoningSkill = useMemo(
		() => reasoningSkills.find((s) => !s.disabled) ?? null,
		[reasoningSkills],
	);
	const activeReasoningEntryStats = useMemo(() => {
		if (!activeReasoningSkill) return null;
		const entries = parsePromptEntries(activeReasoningSkill.body, SKILL_ENTRY_OPTS);
		return {
			enabled: entries.filter((e) => e.enabled).length,
			total: entries.length,
		};
	}, [activeReasoningSkill]);
	const modePresets = useMemo(
		() => (presetsData.data?.presets ?? []).filter((p) => p.mode === viewMode),
		[presetsData.data, viewMode],
	);
	const rpUserCoupling = useMemo(() => {
		if (viewMode !== "roleplay") return null;
		return detectRpUserCouplingMismatch(reasoningSkills, writerEntries);
	}, [viewMode, reasoningSkills, writerEntries]);

	const renderCouplingNotice = (location: "reasoning" | "drafting") => {
		if (!rpUserCoupling) return null;
		const { kind, activeSkill, activeWriterEntry, suggestedWriterEntry, suggestedSkill } = rpUserCoupling;
		if (location === "reasoning") {
			const msg =
				kind === "skill-user-writer-off"
					? t("节点 2 已开启扮演 {{user}} 推演，但节点 3 当前为「{entry}」，推演出的 {{user}} 心理在正文会被拦住。", {
							entry: activeWriterEntry.title,
						})
					: t("节点 2 当前为不扮演 {{user}} 版，但节点 3 开启了「{entry}」，正文演 {{user}} 时会缺少演前推演。", {
							entry: activeWriterEntry.title,
						});
			return (
				<div className="pp-coupling-warn" role="status">
					<span className="pp-coupling-warn-text">{msg}</span>
					{suggestedWriterEntry && (
						<button
							type="button"
							className="act pp-coupling-warn-act"
							disabled={busy}
							onClick={() => onToggleEntry(writerSlot, suggestedWriterEntry, true)}
						>
							{t("同步节点 3 为「{entry}」", { entry: suggestedWriterEntry.title })}
						</button>
					)}
				</div>
			);
		}
		const msg =
			kind === "skill-user-writer-off"
				? t("节点 3 当前为「{entry}」，但节点 2 开启了扮演 {{user}} 版（{skill}），多推演的 {{user}} 心理会被正文规则拦住。", {
						entry: activeWriterEntry.title,
						skill: activeSkill.name,
					})
				: t("节点 3 已开启「{entry}」，但节点 2 仍是不扮演 {{user}} 版（{skill}），演前不会为 {{user}} 做心理推演。", {
						entry: activeWriterEntry.title,
						skill: activeSkill.name,
					});
		return (
			<div className="pp-coupling-warn" role="status">
				<span className="pp-coupling-warn-text">{msg}</span>
				{suggestedSkill && (
					<button
						type="button"
						className="act pp-coupling-warn-act"
						disabled={busy}
						onClick={() => onToggleSkill(suggestedSkill, true)}
					>
						{t("同步节点 2 为「{skill}」", { skill: suggestedSkill.name })}
					</button>
				)}
			</div>
		);
	};

	const activeNode: PipelineNodeId | null = useMemo(() => {
		if (!editorTarget) return null;
		if (editorTarget.kind === "rule") {
			if (editorTarget.scope === "global" || editorTarget.scope === "rpWriter") {
				if (viewMode !== "roleplay") return null;
			}
			if (editorTarget.scope === "agent" || editorTarget.scope === "agentWriter") {
				if (viewMode !== "agent") return null;
			}
			return editorTarget.scope === "rpWriter" || editorTarget.scope === "agentWriter" ? "drafting" : "preload";
		}
		if (editorTarget.kind === "skill-create") {
			return editorTarget.mode === viewMode ? "reasoning" : null;
		}
		if (editorTarget.kind === "skill") {
			return reasoningSkills.some((s) => s.dir === editorTarget.dir && s.scope === editorTarget.scope)
				? "reasoning"
				: null;
		}
		return editorTarget.mode === viewMode ? "drafting" : null;
	}, [editorTarget, viewMode, reasoningSkills]);

	const renderPreloadSlot = (slot: PromptSlotMeta) => {
		const raw = contentOfScope(rules.data, slot.scope);
		const entries = parsePromptEntries(raw);
		const enabledCount = entries.filter((e) => e.enabled).length;
		const totalCount = entries.length;
		const expanded = openScopes[slot.scope];
		const isFullActive =
			editorTarget?.kind === "rule" && editorTarget.scope === slot.scope && editorTarget.mode === "full";

		return (
			<div key={slot.scope} className={`global-prompt-group pp-doc-group ${expanded ? "open" : ""}`}>
				<div className="global-prompt-head">
					<button
						type="button"
						className="global-prompt-toggle"
						onClick={() => setOpenScopes((prev) => ({ ...prev, [slot.scope]: !prev[slot.scope] }))}
					>
						<span className="global-prompt-caret">
							{expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
						</span>
						<span className="global-prompt-meta">
							<span className="global-prompt-title-row">
								<span className="global-prompt-title">{slot.title()}</span>
								<span className="global-prompt-count">
									{totalCount > 0 ? `${enabledCount}/${totalCount}` : t("空")}
								</span>
							</span>
							<span className="pp-doc-file-line">
								<span className="global-prompt-file">{slot.file}</span>
								<span className="pp-mini-tag">{slot.orderTag()}</span>
							</span>
						</span>
					</button>
					<button
						type="button"
						className={`act ${isFullActive ? "primary" : ""}`}
						onClick={() => openEditor({ kind: "rule", scope: slot.scope, mode: "full" })}
					>
						{t("全文")}
					</button>
				</div>
				{expanded && (
					<div className="global-prompt-body">
						<div className="global-prompt-hint">{slot.hint()}</div>
						{totalCount === 0 ? (
							<div className="v3-np-empty">{t("暂无条目")}</div>
						) : (
							<div className="v3-np-rows">
								{entries.map((entry) => {
									const isActive =
										editorTarget?.kind === "rule" &&
										editorTarget.scope === slot.scope &&
										editorTarget.mode === "entry" &&
										(editorTarget.entryName ?? "") === entry.name;
									return (
										<div
											key={entry.name || "__lead__"}
											className={`v3-np-row ${!entry.enabled ? "off" : ""} ${isActive ? "active" : ""}`}
										>
											<button
												type="button"
												className="v3-np-row-main"
												onClick={() =>
													openEditor({
														kind: "rule",
														scope: slot.scope,
														mode: "entry",
														entryName: entry.name,
													})
												}
											>
												<span className="v3-np-row-name">{entry.title || t("（开头无标题段）")}</span>
											</button>
											<Toggle
												checked={entry.enabled}
												disabled={busy}
												onChange={(v) => onToggleEntry(slot, entry, v)}
											/>
										</div>
									);
								})}
							</div>
						)}
						<div className="v3-np-inline-acts" style={{ marginTop: 4 }}>
							<button
								type="button"
								className="act"
								onClick={() => openEditor({ kind: "rule", scope: slot.scope, mode: "create" })}
							>
								<IconPlus size={12} />
								<span>{t("添加条目")}</span>
							</button>
							<ConfirmButton
								className="act"
								disabled={busy}
								confirmText={t("确认恢复默认")}
								onConfirm={() => onResetSlot(slot)}
							>
								{t("恢复默认")}
							</ConfirmButton>
						</div>
					</div>
				)}
			</div>
		);
	};

	const renderReasoningBody = () => {
		const isCreateActive = editorTarget?.kind === "skill-create" && editorTarget.mode === viewMode;
		return (
			<div className="pp-node-body">
				<div className="global-prompt-hint">
					{t("仅显示当前模式带守卫的推演主文档（单选生效）；展开文档可像节点 1、3 一样增删或开关条目，模型 skill_read 时仅读取开启条目。")}
				</div>
				{renderCouplingNotice("reasoning")}
				{skillData.error && <div className="panel-error">{skillData.error}</div>}
				{reasoningSkills.length === 0 ? (
					<div className="pp-placeholder-slot">
						<div className="pp-placeholder-head">
							<span className="pp-placeholder-title">{t("暂无推演文档")}</span>
							<span className="pp-mini-tag">{t("空")}</span>
						</div>
						<p className="pp-placeholder-desc">
							{t("当前模式下没有带守卫的推演主文档，可点击下方按钮新建，或前往全部技能库为已有技能开启守卫。")}
						</p>
					</div>
				) : (
					<div className="global-prompt-list">
						{reasoningSkills.map((skill) => {
							const skillKey = `${skill.scope}:${skill.dir}`;
							const expanded =
								openSkillKeys[skillKey] !== undefined ? openSkillKeys[skillKey] : !skill.disabled;
							const entries = parsePromptEntries(skill.body, SKILL_ENTRY_OPTS);
							const enabledCount = entries.filter((e) => e.enabled).length;
							const totalCount = entries.length;
							const effectiveChars =
								typeof skill.enabledChars === "number"
									? skill.enabledChars
									: renderSkillBodyForModel(skill.body).length;
							const overBudget = effectiveChars > SKILL_WARN_CHARS;
							const gLabel = guardLabel(skill.guard);
							const isFullActive =
								editorTarget?.kind === "skill" &&
								editorTarget.dir === skill.dir &&
								editorTarget.scope === skill.scope &&
								(editorTarget.mode ?? "full") === "full";
							return (
								<div
									key={skillKey}
									className={`global-prompt-group pp-doc-group ${expanded ? "open" : ""} ${skill.disabled ? "off" : ""}`}
								>
									<div className="global-prompt-head">
										<button
											type="button"
											className="global-prompt-toggle"
											onClick={() =>
												setOpenSkillKeys((prev) => ({ ...prev, [skillKey]: !expanded }))
											}
										>
											<span className="global-prompt-caret">
												{expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
											</span>
											<span className="global-prompt-meta">
												<span className="global-prompt-title-row">
													<span className="global-prompt-title">{skill.name}</span>
													<span className="global-prompt-count">
														{totalCount > 0 ? `${enabledCount}/${totalCount}` : t("空")}
													</span>
												</span>
												<span className="pp-doc-file-line">
													<span className={`global-prompt-file ${overBudget ? "pp-char-warn" : ""}`}>
														{t("{n} 字", { n: effectiveChars.toLocaleString() })}
													</span>
													{gLabel && <span className="pp-mini-tag accent">{gLabel}</span>}
													{skill.scope === "card" && <span className="pp-mini-tag">{t("当前工作区")}</span>}
													{skill.shadowed && <span className="pp-mini-tag">{t("被覆盖")}</span>}
												</span>
											</span>
										</button>
										<div className="pp-doc-head-acts">
											<button
												type="button"
												className={`act ${isFullActive ? "primary" : ""}`}
												onClick={() =>
													openEditor({ kind: "skill", dir: skill.dir, scope: skill.scope, mode: "full" })
												}
											>
												{t("全文")}
											</button>
											<Toggle
												checked={!skill.disabled}
												disabled={busy}
												onChange={(v) => onToggleSkill(skill, v)}
											/>
										</div>
									</div>
									{expanded && (
										<div className="global-prompt-body">
											<div className="global-prompt-hint">
												{skill.description || t("（无触发说明）")}
											</div>
											{overBudget && (
												<div className="pp-skill-budget-warn">
													{t("当前生效字数：{n} 字（接近 6,000 字跨轮保留上限，超长范例建议拆至 references/）", {
														n: effectiveChars.toLocaleString(),
													})}
												</div>
											)}
											{totalCount === 0 ? (
												<div className="v3-np-empty">{t("暂无条目")}</div>
											) : (
												<div className="v3-np-rows">
													{entries.map((entry) => {
														const isActive =
															editorTarget?.kind === "skill" &&
															editorTarget.dir === skill.dir &&
															editorTarget.scope === skill.scope &&
															editorTarget.mode === "entry" &&
															(editorTarget.entryName ?? "") === entry.name;
														return (
															<div
																key={entry.name || "__lead__"}
																className={`v3-np-row ${!entry.enabled ? "off" : ""} ${isActive ? "active" : ""}`}
															>
																<button
																	type="button"
																	className="v3-np-row-main"
																	onClick={() =>
																		openEditor({
																			kind: "skill",
																			dir: skill.dir,
																			scope: skill.scope,
																			mode: "entry",
																			entryName: entry.name,
																		})
																	}
																>
																	<span className="v3-np-row-name">
																		{entry.title || t("（开头无标题段）")}
																	</span>
																</button>
																<Toggle
																	checked={entry.enabled}
																	disabled={busy}
																	onChange={(v) => onToggleSkillEntry(skill, entry, v)}
																/>
															</div>
														);
													})}
												</div>
											)}
											<div className="v3-np-inline-acts" style={{ marginTop: 4 }}>
												<button
													type="button"
													className="act"
													onClick={() =>
														openEditor({ kind: "skill", dir: skill.dir, scope: skill.scope, mode: "create" })
													}
												>
													<IconPlus size={12} />
													<span>{t("添加条目")}</span>
												</button>
												{skill.hasBuiltinDefault && (
													<ConfirmButton
														className="act"
														disabled={busy}
														confirmText={t("确认恢复默认")}
														onConfirm={() => onResetSkill(skill)}
													>
														{t("恢复默认")}
													</ConfirmButton>
												)}
											</div>
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}
				<div className="v3-np-inline-acts pp-node-foot">
					<button
						type="button"
						className={`act ${isCreateActive ? "primary" : ""}`}
						onClick={() => openEditor({ kind: "skill-create", mode: viewMode })}
					>
						<IconPlus size={12} />
						<span>{t("新建推演文档")}</span>
					</button>
					{onOpenSkillLibrary && (
						<button type="button" className="act" onClick={onOpenSkillLibrary}>
							{t("管理全部技能")}
						</button>
					)}
				</div>
			</div>
		);
	};

	const renderDraftingBody = () => {
		const isBuiltinActive = editorTarget?.kind === "composer-builtin" && editorTarget.mode === viewMode;
		return (
			<div className="pp-node-body">
				<div className="global-prompt-hint">
					{viewMode === "roleplay"
						? t("真正写本拍正文的那一次调用（stage_perform）。下面开启的条目会在起笔前直接送给模型，可随时开关、修改或新增。")
						: t("真正写本章正文的那一次调用（story_compose）。下面开启的条目会在起笔前直接送给模型，可随时开关、修改或新增。")}
				</div>
				{renderCouplingNotice("drafting")}
				<div className="global-prompt-list">{renderPreloadSlot(writerSlot)}</div>
				<button
					type="button"
					className={`pp-builtin-row ${isBuiltinActive ? "active" : ""}`}
					onClick={() => openEditor({ kind: "composer-builtin", mode: viewMode })}
				>
					<span className="pp-builtin-meta">
						<span className="pp-skill-title-row">
							<span className="pp-skill-name">{t("默认执笔身份")}</span>
							<span className="pp-mini-tag">{t("引擎内置")}</span>
						</span>
						<span className="pp-builtin-hint">{t("只读查看默认附带在顶部的基础身份声明")}</span>
					</span>
					<span className="global-prompt-caret">
						<IconChevronRight size={12} />
					</span>
				</button>
			</div>
		);
	};

	const nodes: Array<{
		id: PipelineNodeId;
		step: number;
		title: string;
		subtitle: string;
		badge: string;
		renderBody: () => React.ReactNode;
	}> = [
		{
			id: "preload",
			step: 1,
			title: t("启动前加载"),
			subtitle: t("调用前静态拼入 System Prompt"),
			badge: t("{n} 份文档", { n: modeSlots.length }),
			renderBody: () => (
				<div className="pp-node-body">
					<div className="global-prompt-list">{modeSlots.map(renderPreloadSlot)}</div>
				</div>
			),
		},
		{
			id: "reasoning",
			step: 2,
			title: t("幕后推演"),
			subtitle: t("主循环 skill_read 读文档写笔记"),
			badge: activeReasoningEntryStats
				? t("{on}/{total} 生效", {
						on: activeReasoningEntryStats.enabled,
						total: activeReasoningEntryStats.total,
					})
				: reasoningSkills.length > 0
					? t("已关闭")
					: t("空"),
			renderBody: renderReasoningBody,
		},
		{
			id: "drafting",
			step: 3,
			title: t("动笔写正文"),
			subtitle: t("直接写出正文 · 固定 1 次调用"),
			badge:
				writerEntries.length > 0
					? t("{on}/{total} 生效", { on: writerEnabledCount, total: writerEntries.length })
					: t("空"),
			renderBody: renderDraftingBody,
		},
	];

	const switchViewMode = (next: PipelineMode) => {
		if (next === viewMode) return;
		if (!confirmDiscardIfDirty()) return;
		onChangeEditorTarget?.(null);
		setPresetMenuOpen(false);
		setViewMode(next);
	};

	return (
		<div className="panel-body">
			<div className="pp-mode-bar" role="tablist" aria-label={t("调用流程模式")}>
				<button
					type="button"
					role="tab"
					aria-selected={viewMode === "roleplay"}
					className={`pp-mode-tab ${viewMode === "roleplay" ? "active" : ""}`}
					onClick={() => switchViewMode("roleplay")}
				>
					{t("扮演模式")}
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={viewMode === "agent"}
					className={`pp-mode-tab ${viewMode === "agent" ? "active" : ""}`}
					onClick={() => switchViewMode("agent")}
				>
					{t("写作模式")}
				</button>
			</div>

			<div className="pp-preset-bar-wrap" ref={presetMenuRef}>
				<div className="pp-preset-bar">
					<ConfirmButton
						className="pp-preset-btn"
						disabled={busy}
						confirmText={t("确认初始化")}
						onConfirm={onResetMode}
					>
						{t("初始化")}
					</ConfirmButton>
					<button
						type="button"
						className={`pp-preset-btn ${presetMenuOpen ? "open" : ""}`}
						disabled={busy}
						aria-expanded={presetMenuOpen}
						onClick={() => setPresetMenuOpen((v) => !v)}
					>
						<span>{t("预设")}</span>
						{modePresets.length > 0 && <span className="pp-preset-count">{modePresets.length}</span>}
						<IconChevronDown size={11} />
					</button>
					<button
						type="button"
						className="pp-preset-btn primary"
						disabled={busy}
						onClick={() => {
							if (!confirmDiscardIfDirty()) return;
							setPresetMenuOpen(false);
							setSaveName("");
							setSaveModalOpen(true);
						}}
					>
						{t("保存")}
					</button>
				</div>

				{presetMenuOpen && (
					<div className="pp-preset-popover" role="menu">
						{modePresets.length === 0 ? (
							<div className="pp-preset-empty">
								{t("暂无已保存预设，点击右侧「保存」可将当前三板块存为预设")}
							</div>
						) : (
							<div className="pp-preset-list">
								{modePresets.map((preset) => (
									<div key={preset.id} className="pp-preset-item">
										<button
											type="button"
											className="pp-preset-item-main"
											disabled={busy}
											onClick={() => onApplyPreset(preset)}
										>
											<span className="pp-preset-item-name">{preset.name}</span>
											<span className="pp-preset-item-meta">
												{t("{on}/{total} 执笔 · {skills} 推演", {
													on: preset.enabledWriterCount,
													total: preset.totalWriterCount,
													skills: preset.enabledSkillCount,
												})}
											</span>
										</button>
										<ConfirmButton
											className="pp-preset-item-del"
											disabled={busy}
											confirmText={t("确认删除")}
											onConfirm={() => onDeletePreset(preset)}
										>
											{t("删除")}
										</ConfirmButton>
									</div>
								))}
							</div>
						)}
					</div>
				)}
			</div>

			{saveModalOpen &&
				createPortal(
					<div
						className="pp-modal-backdrop"
						role="presentation"
						onMouseDown={(ev) => {
							if (ev.target === ev.currentTarget && !busy) setSaveModalOpen(false);
						}}
					>
						<div className="pp-modal" role="dialog" aria-modal="true" aria-labelledby="pp-save-preset-title">
							<div className="pp-modal-head">
								<h3 id="pp-save-preset-title" className="pp-modal-title">
									{viewMode === "roleplay" ? t("保存为扮演预设") : t("保存为写作预设")}
								</h3>
								<button
									type="button"
									className="icon-btn"
									disabled={busy}
									aria-label={t("关闭")}
									onClick={() => setSaveModalOpen(false)}
								>
									<IconClose size={14} />
								</button>
							</div>
							<p className="pp-modal-desc">
								{t("将当前模式的三板块（启动前加载、幕后推演与动笔规则）保存为独立预设；同名将直接更新原预设。")}
							</p>
							<form
								onSubmit={(ev) => {
									ev.preventDefault();
									onSavePreset();
								}}
							>
								<input
									ref={saveInputRef}
									type="text"
									className="pp-modal-input"
									maxLength={60}
									value={saveName}
									placeholder={t("输入自定义预设名（如：默认黑箱 / 允许扮演玩家）")}
									onChange={(ev) => setSaveName(ev.target.value)}
								/>
								{modePresets.length > 0 && (
									<div className="pp-modal-existing">
										<span className="pp-modal-existing-label">{t("覆盖已有预设：")}</span>
										<div className="pp-modal-chips">
											{modePresets.map((p) => (
												<button
													key={p.id}
													type="button"
													className={`pp-modal-chip ${saveName.trim() === p.name ? "active" : ""}`}
													onClick={() => setSaveName(p.name)}
												>
													{p.name}
												</button>
											))}
										</div>
									</div>
								)}
								<div className="pp-modal-foot">
									<button
										type="button"
										className="act"
										disabled={busy}
										onClick={() => setSaveModalOpen(false)}
									>
										{t("取消")}
									</button>
									<button
										type="submit"
										className="act primary"
										disabled={busy || !saveName.trim()}
									>
										{t("保存预设")}
									</button>
								</div>
							</form>
						</div>
					</div>,
					document.body,
				)}

			<PanelStatus loading={rules.loading} error={rules.error} hasData={Boolean(rules.data)} />

			<ol className="pp-pipeline" aria-label={t("提示词调用链")}>
				{nodes.map((node, idx) => {
					const expanded = openNodes[node.id];
					const isNodeActive = activeNode === node.id;
					const isLast = idx === nodes.length - 1;
					return (
						<li
							key={node.id}
							className={`pp-step ${expanded ? "open" : ""} ${isNodeActive ? "active" : ""} ${isLast ? "last" : ""}`}
						>
							<div className="pp-rail" aria-hidden="true">
								<span className="pp-step-num">{node.step}</span>
								{!isLast && <span className="pp-rail-line" />}
							</div>
							<div className="pp-node-card">
								<button
									type="button"
									className="pp-node-head"
									aria-expanded={expanded}
									onClick={() => toggleNode(node.id)}
								>
									<span className="pp-node-head-meta">
										<span className="pp-node-title-row">
											<span className="pp-node-title">{node.title}</span>
											<span
												className={`pp-node-badge ${
													(node.id === "drafting" && writerEnabledCount === 0) ||
													(node.id === "reasoning" && !activeReasoningSkill)
														? "muted"
														: ""
												}`}
											>
												{node.badge}
											</span>
											{rpUserCoupling && (node.id === "reasoning" || node.id === "drafting") && (
												<span className="pp-node-badge warn">{t("未对齐")}</span>
											)}
										</span>
										<span className="pp-node-sub">{node.subtitle}</span>
									</span>
									<span className="global-prompt-caret">
										{expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
									</span>
								</button>
								{expanded && node.renderBody()}
							</div>
						</li>
					);
				})}
			</ol>
		</div>
	);
}

// ---------------- 右栏 420px 编辑器（支持节点 1 规则 / 节点 2 推演文档 / 节点 3 内置壳预览） ----------------

function RuleEditorPane({
	target,
	onChangeTarget,
	onClose,
	toast,
}: {
	target: Extract<PresetEditTarget, { kind: "rule" }>;
	onChangeTarget: (target: PresetEditTarget | null) => void;
	onClose: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const rules = usePanelData(() => apiGet<RulesResponse>("/api/rules"), { cacheKey: "/api/rules", watchAgent: true });
	const { busy, run } = useAction(toast);

	const slot = ALL_SLOTS.find((s) => s.scope === target.scope) ?? SYSTEM_SLOT;
	const rawFile = contentOfScope(rules.data, slot.scope);
	const entries = useMemo(() => parsePromptEntries(rawFile), [rawFile]);

	const entry = useMemo(() => {
		if (target.mode !== "entry") return null;
		const wanted = target.entryName ?? "";
		return entries.find((e) => e.name === wanted) ?? null;
	}, [target.mode, target.entryName, entries]);

	const sourceContent = useMemo(() => {
		if (target.mode === "create") return "";
		if (target.mode === "full") return rawFile;
		if (entry) return entry.content;
		if (!target.entryName && entries.length === 0) return rawFile;
		return "";
	}, [target.mode, target.entryName, rawFile, entry, entries.length]);

	const [viewMode, setViewMode] = useState<"preview" | "raw">(target.mode === "create" ? "raw" : "preview");
	const [draft, setDraft] = useState(sourceContent);
	const [dirty, setDirty] = useState(false);
	const [newName, setNewName] = useState("");
	const [createError, setCreateError] = useState<string | null>(null);

	useEffect(() => {
		activePromptEditorDirty = dirty;
		return () => {
			activePromptEditorDirty = false;
		};
	}, [dirty]);

	const safeClose = useCallback(() => {
		if (dirty && !window.confirm(t("当前编辑内容尚未保存，确定放弃修改并关闭吗？"))) return;
		onClose();
	}, [dirty, onClose]);

	const resetSeq = usePromptEditorResetSeq();
	const targetKey = `rule::${target.scope}::${target.mode}::${target.entryName ?? ""}`;
	const lastTargetKey = useRef(targetKey);
	const lastResetSeq = useRef(resetSeq);
	const lastSource = useRef(sourceContent);

	useEffect(() => {
		if (targetKey !== lastTargetKey.current || resetSeq !== lastResetSeq.current) {
			lastTargetKey.current = targetKey;
			lastResetSeq.current = resetSeq;
			lastSource.current = sourceContent;
			setDraft(sourceContent);
			setDirty(false);
			setNewName("");
			setCreateError(null);
			if (target.mode === "create") setViewMode("raw");
			return;
		}
		if (!dirty && sourceContent !== lastSource.current) {
			setDraft(sourceContent);
		}
		lastSource.current = sourceContent;
	}, [targetKey, resetSeq, sourceContent, dirty, target.mode]);

	const saveRawFile = useCallback(
		async (nextFileText: string) => {
			const r = await apiPut<RulesSaveResponse>("/api/rules", { scope: slot.scope, content: nextFileText });
			if (slot.effect === "restart") {
				toast("info", t("SYSTEM.md 已保存（{n} 字）——重启梨园后生效", { n: r.chars.toLocaleString() }));
			} else {
				toast("info", t("已保存（{n} 字），下一拍生效", { n: r.chars.toLocaleString() }));
			}
			rules.reload();
			bumpWatchPanels();
		},
		[slot.scope, slot.effect, toast, rules],
	);

	const handleSave = useCallback(() => {
		void run(async () => {
			if (target.mode === "full") {
				await saveRawFile(draft);
				setDirty(false);
				return;
			}
			if (target.mode === "create") {
				const clean = newName.trim();
				if (!clean) {
					setCreateError(t("请填写条目标题"));
					return;
				}
				const next = appendEntry(rawFile, clean, escapeEntryText(draft));
				if (next === null) {
					setCreateError(t("已存在同名条目"));
					return;
				}
				setCreateError(null);
				await saveRawFile(next);
				setDirty(false);
				onChangeTarget({ kind: "rule", scope: slot.scope, mode: "entry", entryName: clean });
				return;
			}
			if (entry) {
				const next = setEntryContent(rawFile, entry.name, escapeEntryText(draft));
				if (next !== null) {
					await saveRawFile(next);
					setDirty(false);
				}
			} else if (target.mode === "entry") {
				setDirty(false);
				toast("warning", t("该条目已不存在，请重新选择"));
			}
		});
	}, [run, target.mode, draft, newName, rawFile, entry, saveRawFile, onChangeTarget, slot.scope, toast]);

	const heading =
		target.mode === "create"
			? t("新建条目")
			: target.mode === "full"
				? slot.file
				: entry?.title || target.entryName || slot.title();

	return (
		<aside
			tabIndex={-1}
			className="rc-lore-picker conn-editor-sub preset-editor-sub"
			onKeyDown={(e) => {
				if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
					e.preventDefault();
					handleSave();
				} else if (e.key === "Escape") {
					e.preventDefault();
					e.stopPropagation();
					safeClose();
				}
			}}
		>
			<div className="v3-np-sub-head">
				<button type="button" className="icon-btn subpane-mobile-back" onClick={safeClose} aria-label={t("返回")}>
					<IconChevronLeft size={16} />
				</button>
				<div className="v3-np-sub-title">
					<strong>{heading}</strong>
					<span>
						{`${slot.scope === "rpWriter" || slot.scope === "agentWriter" ? t("3. 动笔写正文") : t("1. 启动前加载")} · ${slot.title()}`}
					</span>
				</div>
				<button type="button" className="icon-btn" onClick={safeClose} aria-label={t("关闭")}>
					<IconClose size={15} />
				</button>
			</div>

			<div className="v3-np-sub-toolbar">
				{target.mode !== "create" && (
					<div className="preset-tabs preset-sub-tabs">
						<button
							type="button"
							className={`preset-tab ${viewMode === "preview" ? "active" : ""}`}
							onClick={() => setViewMode("preview")}
						>
							{t("观看模式")}
						</button>
						<button
							type="button"
							className={`preset-tab ${viewMode === "raw" ? "active" : ""}`}
							onClick={() => setViewMode("raw")}
						>
							{t("Markdown 原文")}
						</button>
					</div>
				)}
				<div className="v3-np-inline-acts">
					{target.mode === "entry" && entry && (
						<ConfirmButton
							className="act danger"
							disabled={busy}
							confirmText={t("确认删除")}
							onConfirm={() =>
								void run(async () => {
									const next = deleteEntry(rawFile, entry.name);
									if (next !== null) {
										await saveRawFile(next);
										setDirty(false);
										onClose();
									}
								})
							}
						>
							{t("删除")}
						</ConfirmButton>
					)}
					<button
						type="button"
						className="act primary"
						disabled={busy || (!dirty && target.mode !== "create")}
						onClick={handleSave}
					>
						{dirty ? `${t("保存")} *` : t("保存")}
					</button>
				</div>
			</div>

			<div className="v3-np-sub-body">
				{target.mode === "create" && (
					<div className="v3-np-ctrl-row">
						<div className="v3-np-ctrl-label">{t("条目标题")}</div>
						<input
							type="text"
							className="panel-search"
							placeholder={t("输入小节标题")}
							value={newName}
							onChange={(e) => {
								setNewName(e.target.value);
								setDirty(true);
							}}
						/>
						{createError && <div className="panel-error">{createError}</div>}
					</div>
				)}
				{viewMode === "preview" && target.mode !== "create" ? (
					<div className="preset-sub-readme">{renderMarkdown(draft || t("*（暂无内容）*"))}</div>
				) : (
					<textarea
						className="preset-sub-textarea"
						value={draft}
						placeholder={t("输入提示词内容（支持 Markdown）…")}
						onChange={(e) => {
							setDraft(e.target.value);
							setDirty(true);
						}}
					/>
				)}
			</div>
		</aside>
	);
}

function SkillNodeEditorPane({
	target,
	onChangeTarget,
	onClose,
	toast,
}: {
	target: Extract<PresetEditTarget, { kind: "skill" | "skill-create" }>;
	onChangeTarget: (target: PresetEditTarget | null) => void;
	onClose: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const skillData = usePanelData(() => apiGet<StageSkillsResponse>("/api/stage-skills", { bypassCache: true }), {
		cacheKey: "/api/stage-skills",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);

	const isCreateDoc = target.kind === "skill-create";
	const skillEditMode: "entry" | "full" | "create" =
		target.kind === "skill" ? (target.mode ?? "full") : "full";
	const isEntryEdit = target.kind === "skill" && skillEditMode === "entry";
	const isEntryCreate = target.kind === "skill" && skillEditMode === "create";
	const currentSkill = useMemo(() => {
		if (target.kind !== "skill") return null;
		return (skillData.data?.skills ?? []).find((s) => s.dir === target.dir && s.scope === target.scope) ?? null;
	}, [target, skillData.data]);

	const entries = useMemo(
		() => (currentSkill ? parsePromptEntries(currentSkill.body, SKILL_ENTRY_OPTS) : []),
		[currentSkill],
	);
	const currentEntry = useMemo(() => {
		if (!isEntryEdit || target.kind !== "skill") return null;
		const wanted = target.entryName ?? "";
		return entries.find((e) => e.name === wanted) ?? null;
	}, [isEntryEdit, target, entries]);

	const defaultGuard: "" | "rp-beat" | "new-story" =
		target.kind === "skill-create" ? (target.mode === "roleplay" ? "rp-beat" : "new-story") : currentSkill?.guard ?? "";

	const [viewMode, setViewMode] = useState<"preview" | "raw">(isCreateDoc || isEntryCreate ? "raw" : "preview");
	const [name, setName] = useState(currentSkill?.name ?? "");
	const [description, setDescription] = useState(currentSkill?.description ?? "");
	const [guard, setGuard] = useState<"" | "rp-beat" | "new-story">(defaultGuard);
	const [body, setBody] = useState(
		isEntryCreate ? "" : isEntryEdit ? (currentEntry?.content ?? "") : (currentSkill?.body ?? ""),
	);
	const [newEntryName, setNewEntryName] = useState("");
	const [dirty, setDirty] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);

	useEffect(() => {
		activePromptEditorDirty = dirty;
		return () => {
			activePromptEditorDirty = false;
		};
	}, [dirty]);

	const resetSeq = usePromptEditorResetSeq();
	const targetKey =
		target.kind === "skill"
			? `skill::${target.scope}::${target.dir}::${skillEditMode}::${target.entryName ?? ""}`
			: `skill-create::${target.mode}`;
	const lastTargetKey = useRef(targetKey);
	const lastResetSeq = useRef(resetSeq);
	const sourceBody = isEntryCreate ? "" : isEntryEdit ? (currentEntry?.content ?? "") : (currentSkill?.body ?? "");
	const skillStamp = currentSkill
		? `${currentSkill.name}\0${currentSkill.description}\0${currentSkill.guard ?? ""}\0${sourceBody}`
		: "";
	const lastSkillStamp = useRef(skillStamp);

	useEffect(() => {
		if (targetKey !== lastTargetKey.current || resetSeq !== lastResetSeq.current) {
			lastTargetKey.current = targetKey;
			lastResetSeq.current = resetSeq;
			lastSkillStamp.current = skillStamp;
			setName(currentSkill?.name ?? "");
			setDescription(currentSkill?.description ?? "");
			setGuard(
				target.kind === "skill-create"
					? target.mode === "roleplay"
						? "rp-beat"
						: "new-story"
					: (currentSkill?.guard ?? ""),
			);
			setBody(sourceBody);
			setNewEntryName("");
			setDirty(false);
			setFormError(null);
			setViewMode(target.kind === "skill-create" || isEntryCreate ? "raw" : "preview");
			return;
		}
		if (!dirty && currentSkill && skillStamp !== lastSkillStamp.current) {
			setName(currentSkill.name);
			setDescription(currentSkill.description);
			setGuard(currentSkill.guard ?? "");
			setBody(sourceBody);
		}
		lastSkillStamp.current = skillStamp;
	}, [targetKey, resetSeq, target, currentSkill, skillStamp, sourceBody, dirty, isEntryCreate]);

	const safeClose = useCallback(() => {
		if (dirty && !window.confirm(t("当前编辑内容尚未保存，确定放弃修改并关闭吗？"))) return;
		onClose();
	}, [dirty, onClose]);

	const handleSave = useCallback(() => {
		void run(async () => {
			if (isEntryCreate && target.kind === "skill" && currentSkill) {
				const cleanTitle = newEntryName.trim();
				if (!cleanTitle) {
					setFormError(t("请填写条目标题"));
					return;
				}
				const nextBody = appendEntry(
					currentSkill.body,
					cleanTitle,
					escapeEntryText(body, SKILL_ENTRY_OPTS),
					SKILL_ENTRY_OPTS,
				);
				if (nextBody === null) {
					setFormError(t("已存在同名条目"));
					return;
				}
				setFormError(null);
				await apiPost("/api/stage-skills", {
					dir: currentSkill.dir,
					scope: currentSkill.scope,
					name: currentSkill.name,
					description: currentSkill.description,
					body: nextBody,
					disabled: currentSkill.disabled,
				});
				toast("info", t("已保存，下一拍装载即生效"));
				setDirty(false);
				skillData.reload();
				bumpWatchPanels();
				onChangeTarget({
					kind: "skill",
					dir: currentSkill.dir,
					scope: currentSkill.scope,
					mode: "entry",
					entryName: cleanTitle,
				});
				return;
			}
			if (isEntryEdit && target.kind === "skill" && currentSkill) {
				if (!currentEntry) {
					setDirty(false);
					toast("warning", t("该条目已不存在，请重新选择"));
					return;
				}
				const nextBody = setEntryContent(
					currentSkill.body,
					currentEntry.name,
					escapeEntryText(body, SKILL_ENTRY_OPTS),
					SKILL_ENTRY_OPTS,
				);
				if (nextBody !== null) {
					await apiPost("/api/stage-skills", {
						dir: currentSkill.dir,
						scope: currentSkill.scope,
						name: currentSkill.name,
						description: currentSkill.description,
						body: nextBody,
						disabled: currentSkill.disabled,
					});
					toast("info", t("已保存，下一拍装载即生效"));
					setDirty(false);
					skillData.reload();
					bumpWatchPanels();
				}
				return;
			}
			const cleanName = name.trim();
			const cleanDesc = description.trim();
			if (!cleanName) {
				setFormError(t("请填写文档名称"));
				return;
			}
			if (!cleanDesc) {
				setFormError(t("请填写触发简介（模型靠它决定何时读取）"));
				return;
			}
			setFormError(null);
			const saveScope: "global" | "card" = target.kind === "skill" ? target.scope : "global";
			const saveMode: "roleplay" | "authoring" | undefined =
				target.kind === "skill-create"
					? target.mode === "roleplay"
						? "roleplay"
						: "authoring"
					: undefined;
			const r = await apiPost<{ ok: boolean; dir: string }>("/api/stage-skills", {
				...(target.kind === "skill" ? { dir: target.dir } : {}),
				scope: saveScope,
				name: cleanName,
				description: cleanDesc,
				body,
				...(saveMode ? { mode: saveMode } : {}),
				guard: guard || null,
			});
			// 新建带守卫（rp-beat/new-story）的节点 2 文档默认启用，须自动关闭同 guard 其他已开启文档保持互斥单选
			if (target.kind === "skill-create" && (guard === "rp-beat" || guard === "new-story")) {
				const sameGuardActive = (skillData.data?.skills ?? []).filter(
					(s) =>
						s.guard === guard &&
						!s.disabled &&
						!s.shadowed &&
						!(s.scope === saveScope && s.dir === r.dir),
				);
				for (const other of sameGuardActive) {
					await apiPost("/api/stage-skills", {
						dir: other.dir,
						scope: other.scope,
						name: other.name,
						description: other.description,
						body: other.body,
						disabled: true,
					});
				}
			}
			toast("info", t("已保存，下一拍装载即生效"));
			setDirty(false);
			skillData.reload();
			bumpWatchPanels();
			if (target.kind === "skill-create") {
				onChangeTarget({ kind: "skill", dir: r.dir, scope: saveScope, mode: "full" });
			}
		});
	}, [
		run,
		isEntryCreate,
		isEntryEdit,
		currentSkill,
		currentEntry,
		newEntryName,
		name,
		description,
		body,
		guard,
		target,
		toast,
		skillData,
		onChangeTarget,
	]);

	const heading = isCreateDoc
		? t("新建推演文档")
		: isEntryCreate
			? t("新建条目")
			: isEntryEdit
				? currentEntry?.title || (target.kind === "skill" ? target.entryName : "") || currentSkill?.name || ""
				: currentSkill?.name || (target.kind === "skill" ? target.dir : "");

	const previewEffectiveChars = useMemo(() => {
		if (isEntryEdit || isEntryCreate) {
			if (!currentSkill) return body.length;
			const simulated = isEntryCreate
				? `${currentSkill.body}\n\n## ${newEntryName.trim() || "new"}\n${body}`
				: currentEntry
					? (setEntryContent(
							currentSkill.body,
							currentEntry.name,
							escapeEntryText(body, SKILL_ENTRY_OPTS),
							SKILL_ENTRY_OPTS,
						) ?? currentSkill.body)
					: currentSkill.body;
			return renderSkillBodyForModel(simulated).length;
		}
		return renderSkillBodyForModel(body).length;
	}, [isEntryEdit, isEntryCreate, currentSkill, currentEntry, newEntryName, body]);

	const overBudget = previewEffectiveChars > SKILL_WARN_CHARS;
	const showTabs = !isCreateDoc && !isEntryCreate;

	return (
		<aside
			tabIndex={-1}
			className="rc-lore-picker conn-editor-sub preset-editor-sub"
			onKeyDown={(e) => {
				if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
					e.preventDefault();
					handleSave();
				} else if (e.key === "Escape") {
					e.preventDefault();
					e.stopPropagation();
					safeClose();
				}
			}}
		>
			<div className="v3-np-sub-head">
				<button type="button" className="icon-btn subpane-mobile-back" onClick={safeClose} aria-label={t("返回")}>
					<IconChevronLeft size={16} />
				</button>
				<div className="v3-np-sub-title">
					<strong>{heading}</strong>
					<span>
						{t("2. 幕后推演")}
						{isEntryEdit || isEntryCreate
							? ` · ${currentSkill?.name || (target.kind === "skill" ? target.dir : "")}`
							: !isCreateDoc && target.kind === "skill"
								? ` · skills/${target.dir}/SKILL.md`
								: ""}
					</span>
				</div>
				<button type="button" className="icon-btn" onClick={safeClose} aria-label={t("关闭")}>
					<IconClose size={15} />
				</button>
			</div>

			<div className="v3-np-sub-toolbar">
				{showTabs && (
					<div className="preset-tabs preset-sub-tabs">
						<button
							type="button"
							className={`preset-tab ${viewMode === "preview" ? "active" : ""}`}
							onClick={() => setViewMode("preview")}
						>
							{t("观看模式")}
						</button>
						<button
							type="button"
							className={`preset-tab ${viewMode === "raw" ? "active" : ""}`}
							onClick={() => setViewMode("raw")}
						>
							{t("Markdown 原文")}
						</button>
					</div>
				)}
				<div className="v3-np-inline-acts">
					{isEntryEdit && currentSkill && currentEntry && (
						<ConfirmButton
							className="act danger"
							disabled={busy}
							confirmText={t("确认删除")}
							onConfirm={() =>
								void run(async () => {
									const nextBody = deleteEntry(currentSkill.body, currentEntry.name, SKILL_ENTRY_OPTS);
									if (nextBody !== null) {
										await apiPost("/api/stage-skills", {
											dir: currentSkill.dir,
											scope: currentSkill.scope,
											name: currentSkill.name,
											description: currentSkill.description,
											body: nextBody,
											disabled: currentSkill.disabled,
										});
										toast("info", t("已删除「{name}」", { name: currentEntry.title || currentEntry.name }));
										setDirty(false);
										skillData.reload();
										bumpWatchPanels();
										onClose();
									}
								})
							}
						>
							{t("删除")}
						</ConfirmButton>
					)}
					{!isCreateDoc && !isEntryEdit && !isEntryCreate && currentSkill && (
						<ConfirmButton
							className="act danger"
							disabled={busy}
							confirmText={t("确认删除")}
							onConfirm={() =>
								void run(async () => {
									await apiDelete(
										`/api/stage-skills?dir=${encodeURIComponent(currentSkill.dir)}&scope=${currentSkill.scope}`,
									);
									toast("info", t("已删除「{name}」", { name: currentSkill.name }));
									setDirty(false);
									skillData.reload();
									bumpWatchPanels();
									onClose();
								})
							}
						>
							{t("删除")}
						</ConfirmButton>
					)}
					<button
						type="button"
						className="act primary"
						disabled={busy || (!dirty && !isCreateDoc && !isEntryCreate)}
						onClick={handleSave}
					>
						{dirty ? `${t("保存")} *` : t("保存")}
					</button>
				</div>
			</div>

			<div className="v3-np-sub-body">
				{formError && <div className="panel-error">{formError}</div>}

				{isEntryCreate && (
					<div className="v3-np-ctrl-row">
						<div className="v3-np-ctrl-label">{t("条目标题")}</div>
						<input
							type="text"
							className="panel-search"
							placeholder={t("输入小节标题")}
							value={newEntryName}
							onChange={(e) => {
								setNewEntryName(e.target.value);
								setDirty(true);
							}}
						/>
					</div>
				)}

				{!isEntryEdit && !isEntryCreate && (isCreateDoc || viewMode === "raw") && (
					<div className="pp-skill-meta-form">
						<div className="v3-np-ctrl-row">
							<div className="v3-np-ctrl-label">{t("文档名称（name）")}</div>
							<input
								type="text"
								className="panel-search"
								placeholder={t("例如：rp-scene-analysis")}
								value={name}
								onChange={(e) => {
									setName(e.target.value);
									setDirty(true);
								}}
							/>
						</div>
						<div className="v3-np-ctrl-row">
							<div className="v3-np-ctrl-label">{t("触发简介（description）")}</div>
							<textarea
								className="pp-desc-textarea"
								rows={2}
								placeholder={t("写清什么场景下触发 skill_read（模型靠这一行判断何时来读）")}
								value={description}
								onChange={(e) => {
									setDescription(e.target.value);
									setDirty(true);
								}}
							/>
						</div>
						<div className="pp-guard-row">
							<span className="v3-np-ctrl-label">{t("推演守卫")}</span>
							<div className="pp-guard-pills">
								{(
									[
										{ v: "", label: t("无") },
										{ v: "rp-beat", label: t("演前守卫") },
										{ v: "new-story", label: t("新章守卫") },
									] as const
								).map((opt) => (
									<button
										key={opt.v || "none"}
										type="button"
										className={`pp-guard-pill ${guard === opt.v ? "active" : ""}`}
										onClick={() => {
											setGuard(opt.v);
											setDirty(true);
										}}
									>
										{opt.label}
									</button>
								))}
							</div>
						</div>
					</div>
				)}

				<div className="pp-char-bar">
					<span>
						{!isEntryEdit && !isEntryCreate && previewEffectiveChars !== body.length
							? t("生效 {enabled} 字 / 全文 {total} 字", {
									enabled: previewEffectiveChars.toLocaleString(),
									total: body.length.toLocaleString(),
								})
							: t("生效字数：{n} 字", { n: previewEffectiveChars.toLocaleString() })}
					</span>
					{overBudget && (
						<span className="pp-char-warn">{t("接近 6,000 字跨轮截断红线，超长示范建议拆到 references/")}</span>
					)}
				</div>

				{!isEntryEdit && !isEntryCreate && currentSkill?.referenceFiles && currentSkill.referenceFiles.length > 0 && (
					<div className="pp-ref-files">
						<span className="pp-ref-label">{t("附属参考文件")}</span>
						{currentSkill.referenceFiles.map((rf) => (
							<span key={rf} className="pp-mini-tag">
								{rf}
							</span>
						))}
					</div>
				)}

				{viewMode === "preview" && showTabs ? (
					<div className="preset-sub-readme">{renderMarkdown(body || t("*（暂无内容）*"))}</div>
				) : (
					<textarea
						className="preset-sub-textarea"
						value={body}
						placeholder={
							isEntryEdit || isEntryCreate
								? t("输入提示词内容（支持 Markdown）…")
								: t("输入推演文档正文（支持 Markdown）…")
						}
						onChange={(e) => {
							setBody(e.target.value);
							setDirty(true);
						}}
					/>
				)}
			</div>
		</aside>
	);
}

function ComposerBuiltinPreviewPane({
	mode,
	onClose,
}: {
	mode: PipelineMode;
	onClose: () => void;
}) {
	const text = builtinComposerIdentity(mode);
	return (
		<aside
			tabIndex={-1}
			className="rc-lore-picker conn-editor-sub preset-editor-sub"
			onKeyDown={(e) => {
				if (e.key === "Escape") onClose();
			}}
		>
			<div className="v3-np-sub-head">
				<button type="button" className="icon-btn subpane-mobile-back" onClick={onClose} aria-label={t("返回")}>
					<IconChevronLeft size={16} />
				</button>
				<div className="v3-np-sub-title">
					<strong>{t("默认执笔身份")}</strong>
					<span>
						{t("3. 动笔写正文")} · {mode === "roleplay" ? t("扮演模式") : t("写作模式")}
					</span>
				</div>
				<button type="button" className="icon-btn" onClick={onClose} aria-label={t("关闭")}>
					<IconClose size={15} />
				</button>
			</div>

			<div className="v3-np-sub-body">
				<div className="pp-readonly-banner">
					{t("默认由引擎固定附带在动笔请求顶部（src/stage/chapter-writer.ts），暂为只读预览。")}
				</div>
				<div className="preset-sub-readme">{renderMarkdown(text)}</div>
			</div>
		</aside>
	);
}

export function PresetEditorPane({
	target,
	onChangeTarget,
	onClose,
	toast,
}: {
	target: PresetEditTarget;
	onChangeTarget: (target: PresetEditTarget | null) => void;
	onClose: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	if (target.kind === "rule") {
		return <RuleEditorPane target={target} onChangeTarget={onChangeTarget} onClose={onClose} toast={toast} />;
	}
	if (target.kind === "skill" || target.kind === "skill-create") {
		return <SkillNodeEditorPane target={target} onChangeTarget={onChangeTarget} onClose={onClose} toast={toast} />;
	}
	return <ComposerBuiltinPreviewPane mode={target.mode} onClose={onClose} />;
}
