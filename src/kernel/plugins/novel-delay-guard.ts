/**
 * 写作模式新建章节防偷懒守卫插件（Two-Try 二次放行模型）。
 *
 * 借鉴 diet103/skill-verification-guard 与 open-gsd/gsd-workflow-guard：
 * - 只盯「非独立工作区写作模式 + write 新建尚不存在的 story/*.md」；
 * - 既有章节 edit/覆盖重修、memory/lore/profile/preset 写入、用户显式要求跳过均无条件放行；
 * - 只检验客观行为事实（标记 `guard: new-story` 的技能是否已在当前有效视野内读取；或短指令下是否零查证零笔记零前置分析起手秒写），绝不评判文学内容质量；
 * - 严格执行 Two-Try：本轮首次命中返回温和软拦（isError: false）并立刻置位，第二次重试无条件放行，永不死锁。
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { CONVERSATION_PROCESS_TYPE, contextText, type ContextMessage } from "../../conversation-mode.ts";
import { getUiLocale } from "../../i18n/index.ts";
import { insidePath } from "../../paths.ts";
import { resolveChapterTargetPath, STAGE_PERFORM_TOOL_NAME, STORY_COMPOSE_TOOL_NAME } from "../../stage/chapter-writer.ts";
import { DISCUSSION_SUMMARY_TYPE } from "../../stage/discussion.ts";
import { SKILL_READ_TOOL_NOTE_MAX_LEN } from "../../stage/provider-relay.ts";
import type { KernelPlugin, KernelToolCall, KernelToolResult, PreToolDecision } from "../types.ts";

/** 用户显式要求直接动笔、跳过构思/分析的明确信号 */
const EXPLICIT_SKIP_RE =
	/(直接写|直接开写|直接动笔|直接演|不用分析|不必分析|无需分析|跳过构思|跳过分析|跳过推演|跳过笔记|别写笔记|不用写笔记|别分析|skip\s+(?:analysis|notes?|planning|prep)|write\s+directly|draft\s+directly|perform\s+directly)/i;

/** 视为已执行过实质事实查证的工具集合（单纯 ls 不算完成设定/前文核对） */
const GROUNDING_READ_TOOLS = new Set([
	"read",
	"grep",
	"find",
	"memory_search",
	"world_state_get",
	"json_query",
]);

export interface NovelDelayBranchMessage {
	role?: string;
	content?: unknown;
	stopReason?: string;
	details?: Record<string, unknown>;
	toolName?: string;
	toolCallId?: string;
	isError?: boolean;
	[key: string]: unknown;
}

export interface NovelDelayBranchEntry {
	id?: string;
	type?: string;
	customType?: string;
	data?: unknown;
	message?: NovelDelayBranchMessage;
}

/**
 * 从会话分支的「当前未压缩有效窗口」中提取已成功读取过的 skill 名称集合。
 * - 自动忽略最新一次讨论压缩（`liyuan-discussion-summary`）之前的早期读取；
 * - 若启用了 `tool-desc` 历史中转打包，仅把未被 6,000 字上限截断的技能视为仍在有效视野内。
 */
export function extractActiveLoadedSkillsFromBranch(
	branch: readonly NovelDelayBranchEntry[],
	opts?: { toolDescPackActive?: boolean; maxRetainedChars?: number },
): Set<string> {
	const loaded = new Set<string>();
	let startIdx = 0;
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e?.type === "custom" && e.customType === DISCUSSION_SUMMARY_TYPE) {
			const data = e.data as { firstKeptEntryId?: unknown } | undefined;
			if (typeof data?.firstKeptEntryId === "string") {
				const kept = branch.findIndex((x) => x.id === data.firstKeptEntryId);
				startIdx = kept >= 0 ? kept : i + 1;
			} else {
				startIdx = i + 1;
			}
			break;
		}
	}

	const maxLen = opts?.maxRetainedChars ?? SKILL_READ_TOOL_NOTE_MAX_LEN;
	const callNameById = new Map<string, string>();

	const inspectMessage = (msg: NovelDelayBranchMessage | undefined) => {
		if (!msg) return;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const b of msg.content as Array<{ type?: string; id?: string; name?: string; arguments?: Record<string, unknown> }>) {
				if (b?.type === "toolCall" && b.name === "skill_read" && typeof b.id === "string") {
					const skillName = typeof b.arguments?.name === "string" ? b.arguments.name.trim() : "";
					if (skillName) callNameById.set(b.id, skillName);
				}
			}
			return;
		}
		if (msg.role === "toolResult" && msg.toolName === "skill_read" && msg.isError !== true) {
			const txt = contextText(msg.content).trim();
			if (!txt) return;
			if (opts?.toolDescPackActive && txt.length > maxLen) return;
			let skillName = typeof msg.toolCallId === "string" ? callNameById.get(msg.toolCallId) : undefined;
			if (!skillName) {
				const headerMatch = txt.match(/^(?:【skill·([^】]+)】|\[skill\s*·\s*([^\]]+)\])\s*([\s\S]*)$/);
				const headerName = (headerMatch?.[1] ?? headerMatch?.[2] ?? "").trim();
				const jsonPart = (headerMatch ? headerMatch[3] : txt).trim();
				if (jsonPart.startsWith("{")) {
					try {
						const parsed = JSON.parse(jsonPart) as { name?: unknown };
						if (typeof parsed?.name === "string" && parsed.name.trim()) skillName = parsed.name.trim();
					} catch {
						// ignore invalid JSON
					}
				}
				if (!skillName && headerName) skillName = headerName;
			}
			if (skillName) loaded.add(skillName);
		}
	};

	for (let i = startIdx; i < branch.length; i++) {
		const e = branch[i];
		if (!e) continue;
		if (e.type === "message") {
			inspectMessage(e.message);
		} else if (e.type === "custom" && e.customType === CONVERSATION_PROCESS_TYPE) {
			const d = e.data as { mode?: unknown; message?: ContextMessage } | undefined;
			if ((d?.mode === "agent" || d?.mode === "roleplay") && d.message) inspectMessage(d.message);
		}
	}

	return loaded;
}

export interface NovelDelayGuardOptions {
	/** 守卫模式："writing" 盯新建 story/*.md（write / story_compose）；"roleplay" 盯 stage_perform */
	mode?: "writing" | "roleplay";
	/** 当前工作区 story/ 绝对路径 */
	storyDir: string;
	/** 当前工作区 memory/ 绝对路径（用于识别是否写过前置推演笔记） */
	memoryDir?: string;
	/** 相对路径解析基准目录（通常为工作区根目录） */
	defaultDir: string;
	/** 当前可见且带对应 guard 标记（new-story 或 rp-beat）的技能名列表 */
	guardSkillNames: readonly string[];
	/** 当前有效视野内已成功读过的技能名集合 */
	preloadedSkills?: ReadonlySet<string>;
	/** 本轮用户输入原文 */
	userText: string;
	/** 视为用户已自带完整细纲的去空白字符数阈值（默认 300） */
	detailedPromptThreshold?: number;
	/** 零准备检测时，讨论区已有实质前置分析的累计非空白字符阈值（默认 120） */
	minPrepTextChars?: number;
	/** 测试覆盖文件存在性检查（默认 fs.existsSync） */
	fileExists?: (absPath: string) => boolean;
}

function rawPathOf(input: Record<string, unknown>): string {
	if (typeof input.path === "string" && input.path.trim()) return input.path.trim();
	if (typeof input.file_path === "string" && input.file_path.trim()) return input.file_path.trim();
	return "";
}

export function createNovelDelayGuardPlugin(opts: NovelDelayGuardOptions): KernelPlugin {
	const storyRoot = resolve(opts.storyDir);
	const memoryRoot = opts.memoryDir ? resolve(opts.memoryDir) : undefined;
	const baseDir = resolve(opts.defaultDir);
	const guardSkillNames = [...new Set(opts.guardSkillNames.map((s) => s.trim()).filter(Boolean))];
	const loadedSkills = new Set<string>(opts.preloadedSkills ? [...opts.preloadedSkills] : []);
	const fileExists = opts.fileExists ?? existsSync;
	const detailedThreshold = Math.max(0, opts.detailedPromptThreshold ?? 300);
	const minPrepTextChars = Math.max(0, opts.minPrepTextChars ?? 120);

	const compactUserLen = opts.userText.replace(/\s+/g, "").length;
	const explicitSkip = EXPLICIT_SKIP_RE.test(opts.userText);
	const hasDetailedUserOutline = compactUserLen >= detailedThreshold;

	let nudgedSkillThisTurn = false;
	let nudgedNoteThisTurn = false;
	let didGroundReadThisTurn = false;
	let didWriteNoteThisTurn = false;
	let prepTextCharsThisTurn = 0;

	const guardMode = opts.mode ?? "writing";
	const isTargetComposeCall = (call: KernelToolCall): boolean => {
		if (guardMode === "roleplay") {
			// 与写作模式 100% 同构：无 beat_weight/light 逃逸后门，同样走 Two-Try 延时守卫
			return call.name === STAGE_PERFORM_TOOL_NAME;
		}
		const rawPath = rawPathOf(call.input);
		if (!rawPath) return false;
		if (call.name === STORY_COMPOSE_TOOL_NAME) {
			const resolved = resolveChapterTargetPath(storyRoot, baseDir, rawPath);
			return resolved.ok && !fileExists(resolved.target.absPath);
		}
		if (call.name !== "write") return false;
		const target = resolve(baseDir, rawPath);
		if (target === storyRoot || !insidePath(storyRoot, target)) return false;
		return !fileExists(target);
	};

	const isMemoryFileTouch = (call: KernelToolCall): boolean => {
		if (!memoryRoot || (call.name !== "write" && call.name !== "edit")) return false;
		const rawPath = rawPathOf(call.input);
		if (!rawPath) return false;
		const target = resolve(baseDir, rawPath);
		if (target === memoryRoot || !insidePath(memoryRoot, target)) return false;
		const low = target.replace(/\\/g, "/").toLowerCase();
		if (low.endsWith("/memory.md") || low.endsWith(".jsonl")) return false;
		return true;
	};

	return {
		name: "novel-delay-guard",

		onAssistantMessage(_msg, info) {
			const trimmed = info.text.replace(/\s+/g, "");
			if (trimmed.length > 0) prepTextCharsThisTurn += trimmed.length;
		},

		preTool(call: KernelToolCall): PreToolDecision | void {
			if (explicitSkip) return;
			if (!isTargetComposeCall(call)) return;

			const missingGuardSkills = guardSkillNames.filter((name) => !loadedSkills.has(name));
			const en = getUiLocale() === "en";
			const retryToolName =
				call.name === STAGE_PERFORM_TOOL_NAME
					? STAGE_PERFORM_TOOL_NAME
					: call.name === STORY_COMPOSE_TOOL_NAME
						? STORY_COMPOSE_TOOL_NAME
						: "write";

			// 门禁 1（独立 Two-Try）：先确保读取了推演守卫技能；若未读硬重试则二次放行，绝不死锁。
			// 注意：读完技能后不得消耗门禁 2，避免模型「只读技能不落笔记」直接偷懒跳过延时反推。
			if (missingGuardSkills.length > 0) {
				if (nudgedSkillThisTurn) return;
				nudgedSkillThisTurn = true;
				const names = missingGuardSkills.join(en ? ", " : "、");
				const reason =
					guardMode === "roleplay"
						? en
							? `Before invoking \`${STAGE_PERFORM_TOOL_NAME}\`, call \`skill_read\` to read ${names}, verify involved character profiles and prior beat facts, and write a pre-beat analysis note under \`memory/notes/\` first. Then invoke \`${STAGE_PERFORM_TOOL_NAME}\` on the next step.`
							: `调用 \`${STAGE_PERFORM_TOOL_NAME}\` 前，请先调用 \`skill_read\` 读取「${names}」，核对涉事人物设定与前文事实，并在 \`memory/notes/\` 落盘一份本拍水下推演笔记，完成后再调用 \`${STAGE_PERFORM_TOOL_NAME}\`。`
						: en
							? `Before creating a new chapter file, call \`skill_read\` to read ${names}, verify the involved character profiles and prior chapter ending, and write a chapter analysis note under \`memory/notes/\` first. Then invoke \`${retryToolName}\` on the next step.`
							: `新建章节前，请先调用 \`skill_read\` 读取「${names}」，核对涉事人物设定与上章尾段事实，并在 \`memory/notes/\` 落盘一份本章水下推演笔记，完成后再调用 \`${retryToolName}\`。`;
				return {
					action: "block",
					isError: false,
					reason,
				};
			}

			// 门禁 2（独立 Two-Try，写作与扮演 1:1 严格同构）：
			// 当存在 memory/ 目录且用户未提供 >=300 字详细细纲时，必须先落盘本轮推演笔记（不再被单次 read 或 120 字过程播报绕过）。
			const missingNoteOrPrep =
				!hasDetailedUserOutline && (memoryRoot ? !didWriteNoteThisTurn : !didGroundReadThisTurn && prepTextCharsThisTurn < minPrepTextChars);
			if (!missingNoteOrPrep || nudgedNoteThisTurn) return;

			nudgedNoteThisTurn = true;
			const reason =
				guardMode === "roleplay"
					? en
						? `You have not yet written a pre-beat analysis note under \`memory/notes/\` before calling \`${STAGE_PERFORM_TOOL_NAME}\`. Verify relevant character lore and prior facts, save a concise scene-and-character analysis note in \`memory/notes/\`, and then call \`${STAGE_PERFORM_TOOL_NAME}\`.`
						: `调用 \`${STAGE_PERFORM_TOOL_NAME}\` 前尚未在 \`memory/notes/\` 落盘本拍推演笔记。请先核对涉事人物设定与前文事实，按推演文档在 \`memory/notes/\` 写一份精简的水下分析笔记，再调用 \`${STAGE_PERFORM_TOOL_NAME}\`。`
					: en
						? `You have not yet written a chapter analysis note under \`memory/notes/\` before creating a new chapter file. Verify relevant character lore and prior context, save a concise chapter analysis note in \`memory/notes/\`, and then call \`${retryToolName}\`.`
						: `新建章节前尚未在 \`memory/notes/\` 落盘本章推演笔记。请先核对涉事人物设定与前文事实，按推演文档在 \`memory/notes/\` 写一份精简的水下分析笔记，再调用 \`${retryToolName}\`。`;

			return {
				action: "block",
				isError: false,
				reason,
			};
		},

		postTool(call: KernelToolCall, result: KernelToolResult) {
			if (result.isError) return;
			if (call.name === "skill_read") {
				const name = typeof call.input.name === "string" ? call.input.name.trim() : "";
				if (name) loadedSkills.add(name);
				return;
			}
			if (GROUNDING_READ_TOOLS.has(call.name)) {
				didGroundReadThisTurn = true;
				return;
			}
			if (isMemoryFileTouch(call)) {
				didWriteNoteThisTurn = true;
			}
		},
	};
}
