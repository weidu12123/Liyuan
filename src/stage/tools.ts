/**
 * 台上检索工具（PLAN-RP-HARNESS M3，R2 工作区 = 稿纸 + 世界）。
 *
 * 对标 Claude Code 的 Read/Grep：动笔前查资料，不靠脑补。
 * 世界书族（lorebook_*）与向量库族（memory_*）已迁入统一工具层
 * （`src/tools/`，PLAN-RP-TOOLING M-D1~M-D3）；本模块只剩 world_state_get
 * 与 skill_read，外加统一层的装配与派发入口。
 *
 * 模型输出正文即视为动笔，工具循环自然结束。
 *
 * 工具 schema 与执行分离：schema 是纯数据（引擎装配进 Context.tools），
 * 执行依赖注入（检索函数），因此本模块可离线单测。
 */

import { getUiLocale, t } from "../i18n/index.ts";
import { runUnifiedStageTool, unifiedStageTools } from "../tools/adapters/stage.ts";
import type { MemoryDeps, MemoryHitLike } from "../tools/memory.ts";
import type { CardDeps } from "../tools/card.ts";
import type { WorldlineDeps } from "../tools/worldline.ts";
import type { PanelDeps } from "../tools/panels.ts";
import type { PatchResult } from "../state.ts";
import type { WorldState } from "../types.ts";

/** @liyuan/ai Tool 的结构子集（parameters 用裸 JSON Schema，避免 src/ 依赖 typebox） */
export interface StageTool {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	mode?: "read" | "write";
}

/** 命中形（M-D1/M-D3 起由统一工具层定义，此处再导出保持既有引用不变） */
export type { MemoryHitLike };

/**
 * 台上工具执行依赖。
 */
export interface StageToolDeps extends MemoryDeps, CardDeps, WorldlineDeps, Partial<PanelDeps> {
	/** 世界状态账本（getState 必在；formatState 用于展示） */
	getState: () => WorldState;
	formatState: (s: WorldState) => string;
	/** 写入世界状态账本（双模式统一注入） */
	updateState?: (patch: Record<string, unknown>) => Promise<PatchResult> | PatchResult;
	/** skill 内容解析（名称制）：skills/ 文件优先，拆层 D/E 进口包兜底；未注入＝无 skill_read 工具 */
	getSkill?: (name: string, file?: string, start?: number, end?: number) => string | undefined;
}

const STR = { type: "string" } as const;

/**
 * 工具清单（纯数据）。language 用于把「用哪种语言查」写进描述。
 * deps 给出时按注入情况过滤统一层工具（依赖缺失的不上清单，见 adapters/stage.ts）。
 */
export function stageTools(language: string, deps?: StageToolDeps): StageTool[] {
	const en = getUiLocale() === "en";
	const tools: StageTool[] = [
		// 世界书族（M-D1/M-D2）与向量库族（M-D3）已迁入统一工具层：一份实现多面共用
		...unifiedStageTools(language, deps),
		{
			name: "world_state_get",
			mode: "read",
			description: en
				? "Read the current world-state ledger (time, location, character affinities and status, item ownership, flags, plot threads, and MVU tree). Call whenever unsure about established facts."
				: "读取当前世界状态账本（时间/地点/人物好感与状态/物品归属/标记/剧情线及 MVU 状态树）。拿不准既定事实时调用。", // i18n-ignore：模型工具描述
			parameters: { type: "object", properties: {}, required: [] },
		},
	];
	if (deps?.updateState) {
		tools.push({
			name: "world_state_update",
			mode: "write",
			description: en
				? "Update Liyuan's managed world-state ledger and MVU status tree (persisted to disk, session tree, and UI immediately). Call world_state_get first to inspect exact keys/paths before patching."
				: "修改梨园托管的世界状态账本与 MVU 状态树（立即落盘、写入会话树并刷新状态栏界面）。修改前建议先调用 world_state_get 查看准确键名与路径。", // i18n-ignore：模型工具描述
			parameters: {
				type: "object",
				properties: {
					time: { type: "string", description: en ? "Current in-story time" : "当前剧情时间" }, // i18n-ignore：模型工具参数
					location: { type: "string", description: en ? "Current scene location" : "当前场景地点" }, // i18n-ignore：模型工具参数
					characters: {
						type: "object",
						description: en
							? "Merge per-character fields { affinity?: number, status?: string, at?: string, notes?: string }; pass null to remove a character"
							: "按角色名合并 { affinity, status, at, notes }；传 null 删除该角色", // i18n-ignore：模型工具参数
					},
					inventory: {
						type: "array",
						items: STR,
						description: en ? "Complete inventory array (replaces whole list)" : "物品栏完整字符串数组（整体替换）", // i18n-ignore：模型工具参数
					},
					flags: {
						type: "object",
						description: en ? "Merge flag key-values; pass null to remove a key" : "标记键值合并；传 null 删除该键", // i18n-ignore：模型工具参数
					},
					plot_threads: {
						type: "array",
						items: STR,
						description: en ? "Complete plot threads array (replaces whole list)" : "剧情线完整字符串数组（整体替换）", // i18n-ignore：模型工具参数
					},
					roster: {
						type: "object",
						description: en
							? "Update/remove/merge roster entries ({ characters?, places?, items?, events?, merge? })"
							: "修正/删除/合并登场名录（characters/places/items/events/merge）", // i18n-ignore：模型工具参数
					},
					mvu_patch: {
						type: "object",
						description: en
							? 'Dot-path updates into state.mvu (e.g. { "任务栏.初入罗玛利亚.状态": "已完成" }); preserves [value, note] tuples automatically'
							: '对 state.mvu 状态树做点路径补丁（如 { "任务栏.初入罗玛利亚.状态": "已完成" }），自动保留 [值, 说明] 二元组注释', // i18n-ignore：模型工具参数
					},
					mvu_delete: {
						type: "array",
						items: STR,
						description: en ? 'Dot-paths to delete from state.mvu (e.g. ["任务栏.旧任务"])' : '从 state.mvu 按点路径删除键（如 ["任务栏.旧任务"]）', // i18n-ignore：模型工具参数
					},
					panel_vars: {
						type: "object",
						description: en
							? 'Dot-path updates for custom panel variables ({ "<panelName>": { "<path>": value } })'
							: '更新自建面板变量（{ "面板名": { "路径": 新值 } }）', // i18n-ignore：模型工具参数
					},
				},
				required: [],
			},
		});
	}
	return tools;
}

export function skillReadTool(
	_language: string,
	skills: Array<{ name: string; description: string; guard?: "new-story" | "rp-beat" }>,
): StageTool {
	const en = getUiLocale() === "en";
	const list = skills
		.map((s) => {
			const tag =
				s.guard === "new-story"
					? en
						? " [read before new chapter]"
						: " [新建章节前先读]"
					: s.guard === "rp-beat"
						? en
							? " [read before performing]"
							: " [演前先读]"
						: "";
			return en ? `- ${s.name}: ${s.description}${tag}` : `- ${s.name}：${s.description}${tag}`;
		})
		.join("\n");
	return {
		name: "skill_read",
		mode: "read",
		description: en
			? `Read the full guide of a skill by name. Whenever the current task matches a trigger below, call this tool to read the full skill BEFORE inspecting further, analyzing, or writing — do not skip it from memory or summary. Available:\n${list}`
			: `按名读取一个 skill 的完整指南。只要当前任务命中下方任一触发条件，在查档、分析或动笔前必须先调用本工具读完全文，不要凭记忆或简介概括跳过。可读清单：\n${list}`,
		parameters: {
			type: "object",
			properties: {
				name: {
					type: "string",
					enum: skills.map((s) => s.name),
					description: en ? "Name of the skill to read" : "要读取的 skill 名",
				},
				file: {
					type: "string",
					description: en
						? "Relative path to a reference file inside the skill pack; omit to read SKILL.md. Read-only text, never executed."
						: "包内引用文件的相对路径；省略读取 SKILL.md。只读取文本，不执行代码。",
				},
				start: { type: "integer", minimum: 0 },
				end: { type: "integer", minimum: 0 },
			},
			required: ["name"],
		},
	};
}

export interface ToolRunResult {
	/** 回给模型的 toolResult 文本 */
	text: string;
	/** 过程条短句（无则不出条） */
	activity?: string;
	details?: unknown;
	isError?: boolean;
}

/**
 * 执行一次工具调用。未知工具名/参数缺失都返回可读文本（不抛，不打断本拍）。
 * language 供统一工具层装配上下文（M-D1）；省略时按中文。
 */
export async function runStageTool(
	deps: StageToolDeps,
	name: string,
	args: Record<string, unknown>,
	language = "中文",
): Promise<ToolRunResult> {
	// 统一工具层优先（PLAN-RP-TOOLING M-D1/M-D3）：世界书族与向量库族由那一份实现作答
	const unified = await runUnifiedStageTool(deps, name, args, language);
	if (unified) return unified;

	if (name === "skill_read") {
		const en = getUiLocale() === "en";
		const skillName = typeof args.name === "string" ? args.name.trim() : "";
		let text: string | undefined;
		try { text = skillName ? deps.getSkill?.(skillName, typeof args.file === "string" ? args.file : undefined, args.start as number | undefined, args.end as number | undefined) : undefined; }
		catch (e) { return { text: e instanceof Error ? e.message : String(e), isError: true }; }
		if (!text) {
			return {
				text: en
					? `No skill named "${skillName}". Proceed based on your existing understanding.`
					: `没有名为「${skillName}」的 skill。按已有理解直接动笔即可。`,
				isError: true,
			};
		}
		return {
			text: en ? `[skill · ${skillName}]\n\n${text}` : `【skill·${skillName}】\n\n${text}`,
			activity: t("读 skill「{name}」", { name: skillName }),
		};
	}

	if (name === "world_state_get") {
		const s = deps.getState();
		return { text: `${deps.formatState(s)}\n\nRAW:\n${JSON.stringify(s)}`, activity: t("查账本") };
	}

	if (name === "world_state_update" && deps.updateState) {
		const en = getUiLocale() === "en";
		// 兼容模型把字段包在 { patch: {...} } 里或直接平铺在顶层两种调用习惯
		const rawArgs = args && typeof args === "object" ? args : {};
		const nested = rawArgs.patch && typeof rawArgs.patch === "object" && !Array.isArray(rawArgs.patch)
			? (rawArgs.patch as Record<string, unknown>)
			: null;
		const patch: Record<string, unknown> = nested ? { ...nested } : {};
		for (const [k, v] of Object.entries(rawArgs)) {
			if (k === "patch" && nested) continue;
			patch[k] = v;
		}
		if (Object.keys(patch).length === 0) {
			return {
				text: en
					? "No fields provided to update. Pass fields such as time, location, characters, inventory, flags, plot_threads, roster, mvu_patch, mvu_delete, or panel_vars."
					: "未提供任何要修改的字段。请传入 time、location、characters、inventory、flags、plot_threads、roster、mvu_patch、mvu_delete 或 panel_vars。", // i18n-ignore：模型回执
				isError: true,
			};
		}
		const r = await deps.updateState(patch);
		const lines: string[] = [];
		if (r.applied.length > 0) {
			lines.push(en ? `Updated world state:\n- ${r.applied.join("\n- ")}` : `已更新世界状态：\n- ${r.applied.join("\n- ")}`); // i18n-ignore：模型回执
		} else {
			lines.push(en ? "No world-state fields were applied." : "没有生效的世界状态改动。"); // i18n-ignore：模型回执
		}
		if (r.warnings.length > 0) {
			lines.push(en ? `Warnings:\n- ${r.warnings.join("\n- ")}` : `注意：\n- ${r.warnings.join("\n- ")}`); // i18n-ignore：模型回执
		}
		const actSummary = r.applied.slice(0, 2).join(en ? "; " : "；");
		return {
			text: lines.join("\n\n"),
			isError: r.applied.length === 0 && r.warnings.length > 0,
			activity: actSummary ? t("记账：{summary}", { summary: actSummary.slice(0, 60) }) : t("更新世界状态账本"),
		};
	}

	return {
		text: getUiLocale() === "en"
			? `Unknown tool ${name} — available this beat: memory_search / world_state_get.`
			: `未知工具 ${name}——本拍可用：memory_search / world_state_get。`,
		isError: true,
	};
}
