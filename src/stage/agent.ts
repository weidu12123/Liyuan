/**
 * agent 模式的轮（docs/PLAN-AGENT-CODING.md §六）：送模内容只有四条通道——system、项目状态块（与扮演同一份数据，
 * 多带稿子目录，不带正文）、讨论历史（agentHistory 回放）、本轮工具回执。在此声明为闭合集合；任何「在 X 时机再塞一段」
 * 都不在这里发生。
 *
 * system 的槽位与扮演同构，只换一格：SYSTEM.md（环境底座，roleplay 扩展垫在最前）→ 全局追加（扮演读 APPEND_SYSTEM.md，
 * agent 读 AGENT_APPEND_SYSTEM.md，二选一）→ 卡 APPEND_SYSTEM.md → 卡 AGENTS.md → 工作区事实。
 */
import { applyMacros } from "../card.ts";
import { buildAskToolDescription, buildAskToolParameters } from "../ask-choice.ts";
import { getUiLocale } from "../i18n/index.ts";
import { formatState } from "../state.ts";
import type { CharacterCard, LorebookEntry, MacroContext, WorldState } from "../types.ts";
import { shippedSlotPrompt, type UserRules } from "../user-rules.ts";
import { formatStoryIndex, type StoryFile } from "./story-history.ts";
import type { StageTool } from "./tools.ts";

/** 用户槽位空缺（删了或清空）时退回随包默认值——与 SYSTEM.md 缺席退随包骨架同一规则 */
const shippedAgentRules = (): string => shippedSlotPrompt("AGENT_APPEND_SYSTEM.md");
const shippedRoleplayRules = (): string => shippedSlotPrompt("APPEND_SYSTEM.md");

export function formatAgentCardProfile(card: CharacterCard, m: (s: string) => string, en: boolean): string {
	const parts: string[] = [];
	const push = (zh: string, enTitle: string, val?: string) => {
		const t = val ? m(val).trim() : "";
		if (t) parts.push(`${en ? `[${enTitle}]` : `【${zh}】`}\n${t}`);
	};
	push("角色卡设定", "Character Profile", card.description);
	push("性格设定", "Personality", card.personality);
	push("初始情境", "Scenario", card.scenario);
	push("对话示例", "Example Dialogue", card.mesExample);
	push("卡系统指令", "Card System Prompt", card.systemPrompt);
	push("卡作者末端指令", "Card Post-History Instructions", card.postHistoryInstructions);
	return parts.join("\n\n");
}

export function formatAgentConstantLore(
	entries: LorebookEntry[] | undefined,
	m: (s: string) => string,
	en: boolean,
	indexedEntries?: LorebookEntry[],
): string {
	const blocks: string[] = [];
	if (entries?.length) {
		const body = entries
			.map((e) => {
				const txt = m(e.content ?? "").trim();
				if (!txt) return "";
				const title = (e.comment || e.keys?.[0] || "").trim();
				return title ? `### ${title}\n${txt}` : txt;
			})
			.filter(Boolean)
			.join("\n\n");
		if (body) {
			blocks.push(`${en ? "[Constant Worldbook]" : "【常驻世界设定】"}\n${body}`);
		}
	}
	if (indexedEntries?.length) {
		const lines = indexedEntries.map((e) => {
			const title = (e.comment || e.keys?.[0] || `uid:${e.uid}`).trim();
			const chars = (e.content ?? "").trim().length;
			const pathPart = e.sourceFile ? ` — \`${e.sourceFile}\`` : "";
			return en ? `- ${title} (${chars} chars)${pathPart}` : `- ${title}（${chars} 字）${pathPart}`;
		});
		const head = en
			? "[On-Demand Constant Worldbook Index] (Deferred to keep context lean; call `read` on relevant files before drafting — files you read are shared automatically with the prose composer):"
			: "【按需查阅的常驻世界设定索引】（为避免超大蓝灯淹没上下文，以下蓝灯条目转为按需查阅；涉及时直接用 `read` 读取对应文件，读过的内容会自动共享给动笔通道）：";
		blocks.push(`${head}\n${lines.join("\n")}`);
	}
	return blocks.join("\n\n");
}

export function agentSystemPrompt(o: {
	cwd: string;
	cardPath: string;
	chatDir?: string | null;
	storyDir?: string;
	mode?: "agent" | "roleplay";
	standalone?: boolean;
	scratchDir?: string;
	userRules?: UserRules;
	chatMemoryIndex?: string;
	card?: CharacterCard;
	userPersona?: string;
	/** 当前生效的用户角色人设（写作模式作为主角设定注入；缺省时回退到非空 userPersona） */
	explicitPersona?: { name: string; persona: string };
	constantLore?: LorebookEntry[];
	/** 超出预算或处于 index 模式而降级为目录索引的蓝灯条目 */
	indexedConstantLore?: LorebookEntry[];
	workspaceGuide?: string;
	macro: MacroContext;
}): string {
	const en = getUiLocale() === "en";
	const m = (s: string) => applyMacros(s, o.macro);
	const isRoleplay = o.mode === "roleplay";
	const modeSlot = isRoleplay
		? (o.userRules?.global?.trim() || shippedRoleplayRules()).trim()
		: (o.userRules?.agent?.trim() || shippedAgentRules()).trim();
	const sections = [m(modeSlot)];
	if (!o.standalone) {
		if (o.card) {
			const profileText = formatAgentCardProfile(o.card, m, en);
			if (profileText) sections.push(profileText);
		}
		if (isRoleplay && o.macro.userName?.trim()) {
			const personaText = o.userPersona?.trim()
				? m(o.userPersona.trim())
				: en
					? `(${o.macro.userName}'s details unfold through the player's own input.)`
					: `（${o.macro.userName} 的具体细节由玩家在剧情中自行呈现）`;
			sections.push(
				`${en ? `# Player Character: ${o.macro.userName}` : `# 玩家角色：${o.macro.userName}`}\n${personaText}`,
			);
		} else if (!isRoleplay) {
			const writingPersonaText = (o.explicitPersona?.persona ?? o.userPersona ?? "").trim();
			if (writingPersonaText) {
				const protagonistName = (o.explicitPersona?.name || o.macro.userName || "").trim();
				const title = en
					? `# Protagonist Persona${protagonistName ? `: ${protagonistName}` : ""}`
					: `# 主角角色设定${protagonistName ? `：${protagonistName}` : ""}`;
				sections.push(`${title}\n${m(writingPersonaText)}`);
			}
		}
		const constLoreText = formatAgentConstantLore(o.constantLore, m, en, o.indexedConstantLore);
		if (constLoreText) sections.push(constLoreText);
		if (o.chatMemoryIndex?.trim()) sections.push(m(o.chatMemoryIndex.trim()));
	}
	if (!o.standalone) {
		if (o.workspaceGuide?.trim()) sections.push(o.workspaceGuide.trim());
	}
	const envLines = o.standalone
		? [
				en
					? "Session scope: Standalone Global Session (not bound to any specific card workspace)."
					: "当前会话作用域：无工作区独立会话（未绑定任何具体角色卡或剧情工作区）。",
				en ? `Liyuan data root (read-only for assets/, skills/, cards/): ${o.cwd}` : `梨园数据根目录（assets/、skills/、cards/ 默认只读查阅）：${o.cwd}`,
				...(o.scratchDir
					? [
							en
								? `Dedicated scratch workspace (default working directory for relative paths, free read/write): ${o.scratchDir}`
								: `专属自由草稿目录（默认相对路径落点，可直接读写）：${o.scratchDir}`,
						]
					: []),
				en
					? "To manage worldbooks, skills, models, or create/inspect workspaces, use `project_control`; native write/edit outside the scratch directory or `bash` commands require user approval."
					: "如需管理世界书、技能、模型，或新建/操作工作区，优先使用 `project_control` 工具；在草稿目录外使用原生 `write`/`edit` 或执行 `bash` 命令需经用户确认。",
			]
		: o.chatDir
			? [
					en ? `Current project asset directory (working directory): ${o.chatDir}` : `当前项目资产目录（工作目录）：${o.chatDir}`,
					...(o.storyDir ? [en ? `Manuscript directory: ${o.storyDir}` : `稿子目录：${o.storyDir}`] : []),
				]
			: [
					en ? `Working directory: ${o.cwd}` : `工作目录：${o.cwd}`,
					...(o.storyDir ? [en ? `Manuscript directory: ${o.storyDir}` : `稿子目录：${o.storyDir}`] : []),
				];
	sections.push(envLines.join("\n"));
	return sections.join("\n\n");
}

/** 项目状态块：前情（最早）→ 账本 → 名录 → 稿子目录（紧邻用户这轮的话）。全是数据块，语义在 AGENT_APPEND_SYSTEM.md 一次说清。 */
export function buildAgentStateBlock(o: {
	state: WorldState;
	rosterIndex?: string;
	summary?: string;
	residentSummary?: string;
	files: StoryFile[];
	storyDirName?: string;
}): string {
	const en = getUiLocale() === "en";
	const blocks: string[] = [];
	const past = [o.summary, o.residentSummary].filter(Boolean);
	if (past.length) {
		blocks.push(
			en
				? `[Recap] Continuity summary of earlier chapters (established fact):\n\n${past.join("\n\n")}`
				: `【前情提要】以下是更早剧情的接力摘要，是既定事实：\n\n${past.join("\n\n")}`,
		);
	}
	blocks.push(`${en ? "[World State]" : "【世界状态】"}\n${formatState(o.state)}`);
	if (o.rosterIndex) blocks.push(en ? `[Roster] ${o.rosterIndex}` : `【登场名录】${o.rosterIndex}`);
	blocks.push(formatStoryIndex(o.files, o.storyDirName));
	return blocks.join("\n\n");
}

/** 极薄任务清单单项（纯 UI 透传无状态机） */
export type PlanStepStatus = "pending" | "in_progress" | "done" | "skipped";

export interface PlanStepItem {
	title: string;
	status: PlanStepStatus;
}

/** 规范化模型传入的 update_plan 参数（最多 10 项，兼容 completed/cancelled 别名） */
export function normalizePlanSteps(input: unknown): PlanStepItem[] {
	const rec = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
	const rawList = Array.isArray(rec.steps) ? rec.steps : Array.isArray(rec.plan) ? rec.plan : [];
	const out: PlanStepItem[] = [];
	for (const raw of rawList) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const item = raw as Record<string, unknown>;
		const title = String(item.title ?? item.step ?? "").replace(/\s+/g, " ").trim();
		if (!title) continue;
		const rawStatus = String(item.status ?? "pending").trim().toLowerCase();
		let status: PlanStepStatus = "pending";
		if (rawStatus === "done" || rawStatus === "completed") status = "done";
		else if (rawStatus === "in_progress" || rawStatus === "in-progress" || rawStatus === "active") status = "in_progress";
		else if (rawStatus === "skipped" || rawStatus === "cancelled" || rawStatus === "canceled") status = "skipped";
		out.push({ title: title.slice(0, 80), status });
		if (out.length >= 10) break;
	}
	return out;
}

/** 讨论区的极薄任务清单工具（照 Codex plan_tool.rs：仅透传勾选卡，后端零状态机） */
export const AGENT_PLAN_TOOL: StageTool = {
	name: "update_plan",
	mode: "read",
	get description() {
		return getUiLocale() === "en"
			? "Update the compact live checklist shown in the discussion pane for multi-step or multi-goal tasks (3–8 short steps). Skip this tool for greetings, quick questions, or single-step edits. Always send the full ordered list, mark active step(s) as `in_progress`, and update statuses as you progress or adapt the plan; call it in parallel with your real tools to avoid extra turns."
			: "在多目标或多阶段复杂任务中更新讨论区实时进度勾选卡（3–8 条简短步骤）。寒暄、追问或单点小改禁止调用。每次传入完整有序列表，把当前步骤标为 `in_progress`，推进或中途调整时随时更新；建议与实际读写/查阅工具并行调用，不额外占轮次。";
	},
	get parameters() {
		const en = getUiLocale() === "en";
		return {
			type: "object",
			properties: {
				steps: {
					type: "array",
					description: en
						? "Full ordered list of 2–10 short steps (replaces previous checklist)"
						: "完整有序步骤列表（2–10 条，每次整体替换前一份）",
					items: {
						type: "object",
						properties: {
							title: {
								type: "string",
								description: en ? "Short imperative step title (2–16 words)" : "简短动宾步骤标题（4–24 字）",
							},
							status: {
								type: "string",
								enum: ["pending", "in_progress", "done", "skipped"],
								description: en ? "Current step status" : "当前步骤状态",
							},
						},
						required: ["title", "status"],
					},
				},
			},
			required: ["steps"],
		};
	},
};

/** 讨论区的 ask：支持 1–4 题与单/多选的结构化决策选择卡（兼容单题速写）。 */
export const AGENT_ASK_TOOL: StageTool = {
	name: "ask", mode: "read",
	get description() {
		return buildAskToolDescription("agent", getUiLocale() === "en");
	},
	get parameters() {
		return buildAskToolParameters(getUiLocale() === "en");
	},
};

/**
 * 截取用户此刻看到的稿子画面，回执里带图。只在有页面连接时上清单
 * （this.#deps.screenshot 注入与否由宿主决定）。file 缺省截整页稿子。
 */
export const AGENT_SCREENSHOT_TOOL: StageTool = {
	name: "screenshot", mode: "read",
	get description() {
		return getUiLocale() === "en"
			? "Capture a screenshot of the rendered story view (or the latest rendered chat message via `target='chat'`) currently shown on the user's screen (including card skin, diagrams, and layout); the image is attached in the tool result so you can inspect it directly."
			: "截取用户此刻屏幕上渲染出来的画面（默认正文区，传 `target='chat'` 可截正式聊天区最新一条渲染消息，含卡皮肤、图表与排版），回执里会附上这张图供你直接看图核对。";
	},
	get parameters() {
		return {
			type: "object",
			properties: {
				file: {
					type: "string",
					description: getUiLocale() === "en"
						? "Filename of a single chapter to capture (e.g. 001-First-Snow.md); omit to capture the full manuscript."
						: "只截这一章的文件名（如 001-初雪.md）；省略＝整页稿子",
				},
				target: {
					type: "string",
					enum: ["story", "chat"],
					description: getUiLocale() === "en"
						? "Target pane: 'story' (default) or 'chat' (latest rendered chat bubble with card UI)"
						: "截取目标：'story'（默认，正文区）或 'chat'（正式聊天区最新消息气泡与卡前端）",
				},
			},
		};
	},
};
