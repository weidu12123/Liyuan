/**
 * 写作模式「脱壳执笔」子调用（Sub-writer）。
 *
 * 设计目标：
 * - 主 Agent（编剧）负责查设定、读前章、走延时反推、写 `memory/notes/`，最后点名素材调用 `story_compose`；
 * - 真正动笔写整章正文的那一次 LLM 调用彻底剥离：
 *   1. 24 个 Coding/造卡/管理类工具 schema（默认 `tools = undefined`，零工具；仅防审查 `tool-desc` 打包时由中转注入唯一载体工具）；
 *   2. `SYSTEM.md` / `AGENT_APPEND_SYSTEM.md` 等工程协作手册与目录树；
 *   3. 前几跳的 `toolCall` / `toolResult` / `update_plan` 流水账；
 *   4. 把整章正文转义挤进 `write` 工具 JSON 参数的负担；
 * - 上下文排布遵循「静态背景打底 → 前文与水下笔记 → 临笔参考范文原件与表达基本功 → 本章指令直接起笔」，
 *   保证参考原文与显式点名的写字技能原字直喂在动笔前最后一步，不经编剧二手转述；
 * - 支持独立执笔模型（`config.writerModel`，不配默认跟随主模型），完整复用 `createKernelRelayTransport`
 *   保留防路由混淆、`tool-desc` 打包、拒答级联恢复、采样参数与 `BLOCK_NONE`。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { applyMacros } from "../card.ts";
import { getUiLocale, t } from "../i18n/index.ts";
import { nextStreamEventWithTimeout } from "../kernel/loop.ts";
import { createKernelRelayTransport } from "../kernel/relay.ts";
import { insidePath } from "../paths.ts";
import { detectProtocol } from "../protocol-detect.ts";
import { formatState } from "../state.ts";
import type { CharacterCard, LorebookEntry, MacroContext, RelayPolicyConfig, RpConfig, WorldState } from "../types.ts";
import type { UserRules } from "../user-rules.ts";
import { isLoreFileDisabled, parseLoreMarkdown } from "../workspace-lore.ts";
import { formatAgentCardProfile, formatAgentConstantLore } from "./agent.ts";
import type { BranchEntryLike } from "./assemble.ts";
import type { AssistantMsgLike, StageModelLike, StageStreamEvent, StageStreamFn } from "./engine.ts";
import { detectPayloadProtocol } from "./provider-relay.ts";
import {
	extractSharedAgentView,
	isNoteRelPath,
	isPlanningOnlySkill,
	JsonStringFieldStreamer,
	PROSE_DELIVERY_TOOL_DEF,
	PROSE_DELIVERY_TOOL_NAME,
	type ComposerPayloadAudit,
	type DiscussionTurnLite,
} from "./shared-view.ts";
import { chapterTitle, listStoryFiles } from "./story-history.ts";
import type { StageTool } from "./tools.ts";

export { PROSE_DELIVERY_TOOL_DEF, PROSE_DELIVERY_TOOL_NAME, type ComposerPayloadAudit } from "./shared-view.ts";

export const STORY_COMPOSE_TOOL_NAME = "story_compose";
export const STAGE_PERFORM_TOOL_NAME = "stage_perform";

const WRITER_FIRST_EVENT_TIMEOUT_MS = 180_000;
const WRITER_STREAM_IDLE_TIMEOUT_MS = 120_000;
const WRITER_MAX_RETRIES = 2;
const DEFAULT_PREV_CHAPTERS = 2;
const MAX_PREV_CHAPTERS = 6;
const DEFAULT_MAX_STORY_WINDOW_CHARS = 120_000;
const DEFAULT_MAX_INCLUDE_FILE_CHARS = 18_000;
const DEFAULT_MAX_INCLUDE_TOTAL_CHARS = 48_000;
const DEFAULT_MAX_STYLE_FILE_CHARS = 24_000;
const DEFAULT_MAX_STYLE_TOTAL_CHARS = 60_000;
const PROGRESS_BEAT_MS = 3_000;
const PROGRESS_BEAT_CHARS = 500;

export const STORY_COMPOSE_TOOL: StageTool = {
	name: STORY_COMPOSE_TOOL_NAME,
	mode: "write",
	get description() {
		return getUiLocale() === "en"
			? "Invoke the shared-view clean prose sub-call to draft a full chapter directly and save it to `story/` (strips 24 engineering tools and default workflow manuals while automatically sharing your full grounded view: card setting, world state, preceding chapters, cleaned discussion consensus, files you read under `lore/`/`memory/`/`story/`, your `memory/notes/` analysis note, plus active Node 3 drafting rules from `AGENT_WRITER.md` such as narrative person, prose length, inner thoughts, and anti-cliche). Keep `instruction` concise (1–3 lines of scene focus/pacing without overriding active drafting rules unless the user explicitly requested an exception); only use `include_files` for unread workspace files, `style_files` for verbatim style excerpts, and `include_skills` for optional craft/reference paths."
			: "调用共享视角的脱壳执笔通道撰写整章并直接落盘到 `story/`（剥离 24 个工程工具与默认工程手册，自动共享你的完整视野：卡设定、世界状态、前文、去噪后的讨论共识、你刚 `read` 过的 `lore/`/`memory/`/`story/` 资料、本轮落盘的 `memory/notes/` 推演笔记，以及节点 3 `AGENT_WRITER.md` 中已启用的动笔规则如叙事人称、篇幅字数、内心描写与去八股）。`instruction` 只需 1–3 行简明场景焦点，切勿重抄笔记或擅自覆盖用户已设定的全局动笔规则（除非用户当轮明确要求例外）；`include_files` 仅补充未读文件，参考原文填 `style_files`，局部微调仍用 `edit`。";
	},
	get parameters() {
		const en = getUiLocale() === "en";
		return {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: en
						? 'Target chapter path under `story/`, must end with `.md` (e.g. "story/003-Title.md" or "003-Title.md").'
						: '目标章节路径，限定 `story/` 下的 `.md` 文件（如 "story/003-灯下对质.md" 或 "003-灯下对质.md"）。',
				},
				instruction: {
					type: "string",
					description: en
						? "Concise 1–3 line brief for this chapter (POV, scene focus, target length); do not repeat your notes or lore already read."
						: "1–3 行简明执笔焦点（视角、起止重点、节奏与字数）；引擎已自动共享你读过的设定与推演笔记，切勿重抄。",
				},
				include_files: {
					type: "array",
					items: { type: "string" },
					description: en
						? 'Optional extra workspace-relative files not yet read in this turn (files you already read/wrote under lore/ and memory/notes/ are shared automatically).'
						: '可选：补充你本轮尚未读过的额外工作区文件（本轮已 read 的 lore/memory 与已落盘的 memory/notes/ 会自动共享，无需重复列举）。',
				},
				style_files: {
					type: "array",
					items: { type: "string" },
					description: en
						? 'Optional workspace-relative verbatim prose/style reference files placed directly before drafting (e.g. ["memory/style/sample.md"]).'
						: '可选：工作区内参考范文原件相对路径列表（如 ["memory/style/sample.md"]），原字直喂在动笔前最后一步。',
				},
				include_skills: {
					type: "array",
					items: { type: "string" },
					description: en
						? 'Optional extra craft/style reference paths (e.g. "my-style/references/dialogue.md"). Never pass plotting skills.'
						: '可选：额外指定的临笔参考文件路径（如 "my-style/references/dialogue.md"），勿传谋局类技能。',
				},
				prev_chapters: {
					type: "integer",
					minimum: 0,
					maximum: MAX_PREV_CHAPTERS,
					description: en
						? "Number of immediately preceding chapters from `story/` to include verbatim (default 2; 0 to omit)."
						: "自动附带排在目标章之前的最近 N 章完整正文（默认 2，范围 0–6；设 0 则不附带）。",
				},
			},
			required: ["path", "instruction"],
		};
	},
};

export const STAGE_PERFORM_TOOL: StageTool = {
	name: STAGE_PERFORM_TOOL_NAME,
	mode: "write",
	get description() {
		return getUiLocale() === "en"
			? "Invoke the shared-view clean prose channel (identical to `story_compose`) to stream this beat's prose directly to the player and archive it under `story/` (strips 24 engineering tools and default workflow manuals while automatically sharing your full grounded view: card settings, world state, full uncompressed preceding beats, player input, files you read under `lore/`/`memory/`, your current-turn note under `memory/notes/`, plus active Node 3 drafting rules from `RP_WRITER.md` such as narrative person, player control, prose length, input handling, inner thoughts, and anti-cliche). `instruction` is optional (1–3 concise focus lines only if needed — never copy notes, invent filler excuses, inject format specs, or override active global drafting rules unless the player explicitly asked this turn). Concludes the turn immediately on success."
			: "调用共享视角的脱壳执笔通道（与 `story_compose` 完全同构），直接流式输出本拍正文并同步归档 `story/`（剥离 24 个工程工具与默认工程手册，自动共享你的完整视野：卡设定、世界状态、完整未压缩前文、玩家原话、你刚 `read` 过的 `lore/`/`memory/` 资料、本轮落盘的 `memory/notes/` 推演笔记，以及节点 3 `RP_WRITER.md` 中已启用的动笔规则如叙事人称、玩家控制、篇幅字数、输入转述、内心描写与去八股）。`instruction` 为可选（确需补充焦点时最多 1–3 行，切勿重抄笔记、瞎编借口、塞格式规范或擅自覆盖用户已设定的全局动笔规则）。调用成功后本拍即刻收束。";
	},
	get parameters() {
		const en = getUiLocale() === "en";
		return {
			type: "object",
			properties: {
				instruction: {
					type: "string",
					description: en
						? "Optional 1–3 line focus note (omit when your note and player input are already clear; never copy notes or format specs)."
						: "可选：1–3 行简明焦点（笔记与玩家原话已清楚时可省略；切勿重抄笔记或塞格式模板）。",
				},
				include_files: {
					type: "array",
					items: { type: "string" },
					description: en
						? 'Optional extra workspace-relative files not yet read in this turn (already-read `lore/`/`memory/` and current-turn `memory/notes/` are shared automatically).'
						: '可选：补充本轮尚未读过的额外工作区文件（本轮已 read 的 `lore/`/`memory/` 与已落盘的 `memory/notes/` 会自动共享，无需重复列举）。',
				},
				style_files: {
					type: "array",
					items: { type: "string" },
					description: en
						? 'Optional workspace-relative verbatim prose/style reference files placed directly before drafting (e.g. ["memory/style/sample.md"]).'
						: '可选：工作区内参考范文原件相对路径列表（如 ["memory/style/sample.md"]），原字直喂在动笔前最后一步。',
				},
				include_skills: {
					type: "array",
					items: { type: "string" },
					description: en
						? 'Optional extra craft/style reference paths (e.g. "my-style/references/dialogue.md"). Never pass plotting skills.'
						: '可选：额外指定的临笔参考文件路径（如 "my-style/references/dialogue.md"），勿传谋局类技能。',
				},
			},
			required: [],
		};
	},
};

export interface ResolvedChapterTarget {
	absPath: string;
	filename: string;
	relToWorkspace: string;
	existed: boolean;
}

/**
 * 解析并校界章节写入路径：
 * - 允许传 `"003-章名.md"`（自动归入 `storyDir`）或 `"story/003-章名.md"`；
 * - 强制要求 `.md` 后缀且严格落在 `storyDir` 内部（不允许目录穿越或子目录嵌套，与 `StoryHistory` 扁平清单一致）。
 */
export function resolveChapterTargetPath(
	storyDir: string,
	defaultDir: string,
	rawPath: string,
): { ok: true; target: ResolvedChapterTarget } | { ok: false; error: string } {
	const en = getUiLocale() === "en";
	const cleaned = rawPath.trim().replace(/\\/g, "/");
	if (!cleaned) {
		return { ok: false, error: en ? "Missing target chapter path." : "缺少目标章节路径。" };
	}
	const storyRoot = resolve(storyDir);
	const baseRoot = resolve(defaultDir);
	const hasDirSep = cleaned.includes("/");
	const absPath = hasDirSep ? resolve(baseRoot, cleaned) : resolve(storyRoot, cleaned);
	if (absPath === storyRoot || !insidePath(storyRoot, absPath)) {
		return {
			ok: false,
			error: en
				? `Target path "${rawPath}" must be inside the story/ directory.`
				: `目标路径「${rawPath}」必须位于 story/ 目录内。`,
		};
	}
	const relToStory = relative(storyRoot, absPath).replace(/\\/g, "/");
	if (relToStory.includes("/")) {
		return {
			ok: false,
			error: en
				? `Chapter files must sit directly inside story/ without subdirectories ("${rawPath}").`
				: `章节文件须直接放在 story/ 根目录，不能嵌套子目录（「${rawPath}」）。`,
		};
	}
	const filename = basename(absPath);
	if (!filename.toLowerCase().endsWith(".md") || filename.startsWith(".")) {
		return {
			ok: false,
			error: en
				? `Chapter filename must be a non-hidden .md file ("${filename}").`
				: `章节文件名必须是常规 .md 文件（「${filename}」）。`,
		};
	}
	const relToWorkspace = relative(baseRoot, absPath).replace(/\\/g, "/");
	return {
		ok: true,
		target: {
			absPath,
			filename,
			relToWorkspace,
			existed: existsSync(absPath),
		},
	};
}

export interface LoadedWriterDoc {
	label: string;
	relPath: string;
	absPath: string;
	content: string;
	truncated?: boolean;
}

export interface ParsedSkillRefSpec {
	name: string;
	file?: string;
	key: string;
	isReference: boolean;
}

/**
 * 解析 `include_skills` 单条规格：
 * - `"my-style"` → `{ name: "my-style", isReference: false }`
 * - `"my-style/references/dialogue.md"` 或 `"my-style:references/dialogue.md"` → `{ name: "my-style", file: "references/dialogue.md", isReference: true }`
 */
export function parseWriterSkillSpec(raw: string): ParsedSkillRefSpec | null {
	const cleaned = raw.trim().replace(/\\/g, "/");
	if (!cleaned) return null;
	const colonIdx = cleaned.indexOf(":");
	const slashIdx = cleaned.indexOf("/");
	let sepIdx = -1;
	if (colonIdx > 0 && (slashIdx < 0 || colonIdx < slashIdx)) sepIdx = colonIdx;
	else if (slashIdx > 0) sepIdx = slashIdx;

	if (sepIdx > 0) {
		const name = cleaned.slice(0, sepIdx).trim();
		const file = cleaned.slice(sepIdx + 1).replace(/^\/+/, "").trim();
		if (!name) return null;
		if (!file || file.toLowerCase() === "skill.md") {
			return { name, key: name, isReference: false };
		}
		return { name, file, key: `${name}/${file}`, isReference: true };
	}
	return { name: cleaned, key: cleaned, isReference: false };
}

/** 判断相对路径是否属于水下推演笔记目录（`memory/notes/...` 或 `memory/rp-notes/...`） */
export function isChapterNoteRelPath(relPath: string): boolean {
	const norm = relPath.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
	return norm.startsWith("memory/notes/") || norm.startsWith("memory/rp-notes/");
}

/** 清洗前文/开场白里残留的旧卡机械分析或 YAML 状态块（仅子代理内存视角清洗，不改磁盘文件） */
export function stripMechanicalBlocksForComposerHistory(text: string): string {
	const out = text
		.replace(/<descriptive_analysis>[\s\S]*?<\/descriptive_analysis>/gi, "")
		.replace(/<NextCharacterPanel>[\s\S]*?<\/NextCharacterPanel>/gi, "")
		.replace(/<normal_status>[\s\S]*?<\/normal_status>/gi, "")
		.replace(/<special_status>[\s\S]*?<\/special_status>/gi, "")
		.replace(/<relationship_status>[\s\S]*?<\/relationship_status>/gi, "")
		.replace(/<\/?plot>/gi, "")
		.replace(/^正文内容[：:]\s*/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return out;
}

/** 双模式共用的倒序尾窗裁剪器：优先保留紧邻最新正文，仅在超出统一字符预算时从更早处前略 */
function clipTrailingStoryWindow<T>(
	items: readonly T[],
	getText: (item: T) => string,
	build: (item: T, text: string, truncated: boolean) => T,
	maxTotalChars: number,
	minBudget = 1_000,
): T[] {
	if (items.length === 0) return [];
	const rev: T[] = [];
	let remaining = Math.max(minBudget, maxTotalChars);
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i]!;
		if (remaining <= 0) break;
		const raw = getText(item).trim();
		if (!raw) continue;
		let text = raw;
		let truncated = false;
		if (text.length > remaining) {
			text = `……（前略）……\n\n${text.slice(text.length - remaining).trimStart()}`;
			truncated = true;
		}
		remaining -= text.length;
		rev.push(build(item, text, truncated));
	}
	return rev.reverse();
}

/** 收集 `story/` 中按字典序排在目标文件之前的最近 `count` 章正文 */
export function collectPrecedingChapters(
	storyDir: string,
	targetFilename: string,
	count = DEFAULT_PREV_CHAPTERS,
	maxTotalChars = DEFAULT_MAX_STORY_WINDOW_CHARS,
): LoadedWriterDoc[] {
	const n = Math.max(0, Math.min(MAX_PREV_CHAPTERS, Math.floor(count)));
	if (n === 0 || !existsSync(storyDir)) return [];
	const all = listStoryFiles(storyDir).filter((f) => f.name < targetFilename);
	if (all.length === 0) return [];
	const picked = all.slice(-n);
	const rawDocs: LoadedWriterDoc[] = [];
	for (const f of picked) {
		const absPath = resolve(storyDir, f.name);
		let text = "";
		try {
			text = readFileSync(absPath, "utf8").trim();
		} catch {
			continue;
		}
		if (!text) continue;
		rawDocs.push({ label: f.name, relPath: f.name, absPath, content: text });
	}
	return clipTrailingStoryWindow(
		rawDocs,
		(d) => d.content,
		(d, content, truncated) => ({ ...d, content, ...(truncated ? { truncated: true } : {}) }),
		maxTotalChars,
		1_000,
	);
}

/** 读取编剧点名的工作区内参考文件（禁止越界、禁止读 `.liyuan/` 内部元数据） */
export function readWriterIncludeFiles(
	workspaceDir: string,
	rawPaths: readonly string[],
	skipAbsPaths: ReadonlySet<string>,
	opts?: { maxPerFileChars?: number; maxTotalChars?: number },
): { loaded: LoadedWriterDoc[]; skipped: Array<{ path: string; reason: string }> } {
	const root = resolve(workspaceDir);
	const metaRoot = resolve(root, ".liyuan");
	const maxPerFile = opts?.maxPerFileChars ?? DEFAULT_MAX_INCLUDE_FILE_CHARS;
	const maxTotal = opts?.maxTotalChars ?? DEFAULT_MAX_INCLUDE_TOTAL_CHARS;
	const seen = new Set<string>(skipAbsPaths);
	const loaded: LoadedWriterDoc[] = [];
	const skipped: Array<{ path: string; reason: string }> = [];
	let totalChars = 0;

	for (const raw of rawPaths) {
		const cleaned = typeof raw === "string" ? raw.trim() : "";
		if (!cleaned) continue;
		const absPath = resolve(root, cleaned);
		if (!insidePath(root, absPath) || absPath === root) {
			skipped.push({ path: cleaned, reason: "outside-workspace" });
			continue;
		}
		if (absPath === metaRoot || insidePath(metaRoot, absPath)) {
			skipped.push({ path: cleaned, reason: "internal-meta-forbidden" });
			continue;
		}
		if (seen.has(absPath)) {
			skipped.push({ path: cleaned, reason: "duplicate-or-already-included" });
			continue;
		}
		if (!existsSync(absPath)) {
			skipped.push({ path: cleaned, reason: "not-found" });
			continue;
		}
		let st;
		try {
			st = statSync(absPath);
		} catch {
			skipped.push({ path: cleaned, reason: "stat-failed" });
			continue;
		}
		if (!st.isFile()) {
			skipped.push({ path: cleaned, reason: "not-a-file" });
			continue;
		}
		const remaining = maxTotal - totalChars;
		if (remaining <= 200) {
			skipped.push({ path: cleaned, reason: "budget-exhausted" });
			continue;
		}
		let content = "";
		try {
			const buf = readFileSync(absPath);
			// 拒绝明显二进制文件（包含 NUL 字节）
			if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) {
				skipped.push({ path: cleaned, reason: "binary-file" });
				continue;
			}
			content = buf.toString("utf8").trim();
		} catch {
			skipped.push({ path: cleaned, reason: "read-failed" });
			continue;
		}
		if (!content) {
			skipped.push({ path: cleaned, reason: "empty" });
			continue;
		}
		const relPath = relative(root, absPath).replace(/\\/g, "/");
		const lowRel = relPath.toLowerCase();
		if (lowRel.startsWith("lore/") && lowRel.endsWith(".md")) {
			if (isLoreFileDisabled(absPath, content)) {
				skipped.push({ path: cleaned, reason: "lore-disabled" });
				continue;
			}
			content = parseLoreMarkdown(content, relPath).content.trim();
			if (!content) {
				skipped.push({ path: cleaned, reason: "empty" });
				continue;
			}
		}
		// 双端同源协议过滤：
		// - lore/ 等设定条目若命中冲突外部插件/酒馆 XML 协议，整条跳过避免指令冲突；
		// - greetings/ 与 story/ 属于叙事正文（社区开场白常在末尾附带 <tableEdit> / <UpdateVariable> 初始化残渣），
		//   仅剥离协议标签块并保留干净正文，避免整篇开场白被误杀。
		if (detectProtocol(content, basename(relPath)).family !== null) {
			if (lowRel.startsWith("greetings/") || lowRel.startsWith("story/")) {
				content = stripNarrativeProtocolBlocks(content);
				if (!content) {
					skipped.push({ path: cleaned, reason: "protocol-entry-filtered" });
					continue;
				}
			} else {
				skipped.push({ path: cleaned, reason: "protocol-entry-filtered" });
				continue;
			}
		}
		const cap = Math.min(maxPerFile, remaining);
		let truncated = false;
		if (content.length > cap) {
			content = `${content.slice(0, cap).trimEnd()}\n\n……（后略）`;
			truncated = true;
		}
		seen.add(absPath);
		totalChars += content.length;
		loaded.push({
			label: relPath,
			relPath,
			absPath,
			content,
			...(truncated ? { truncated: true } : {}),
		});
	}
	return { loaded, skipped };
}

const NARRATIVE_PROTOCOL_PAIRED_TAG_RE =
	/<\s*(tableEdit|UpdateVariable|JSONPatch|status_current_variables|NextCharacterPanel|descriptive_analysis)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const NARRATIVE_PROTOCOL_STRAY_TAG_RE =
	/<\s*\/?\s*(tableEdit|UpdateVariable|JSONPatch|status_current_variables|NextCharacterPanel|descriptive_analysis)\b[^>]*>/gi;

/** 剥离叙事正文（如社区卡开场白 greetings/*.md）末尾残留的外部插件协议标签块，保留干净剧情正文 */
export function stripNarrativeProtocolBlocks(raw: string): string {
	return raw
		.replace(NARRATIVE_PROTOCOL_PAIRED_TAG_RE, "")
		.replace(NARRATIVE_PROTOCOL_STRAY_TAG_RE, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** 从 `readStageSkill` 返回的 JSON 封包中解出纯正文（兼容纯文本返回值） */
export function unwrapSkillPayloadText(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("{")) return trimmed;
	try {
		const parsed = JSON.parse(trimmed) as { content?: unknown };
		if (typeof parsed?.content === "string" && parsed.content.trim()) {
			return parsed.content.trim();
		}
	} catch {
		// 非 JSON 原样返回
	}
	return trimmed;
}

/** 温和清理模型偶发包在整篇正文外层的单一代码块围栏 */
export function cleanComposedProse(raw: string): string {
	let text = raw.replace(/\r\n/g, "\n").trim();
	if (!text) return "";
	const fenceMatch = text.match(/^```(?:markdown|md|text|txt)?\s*\n([\s\S]*?)\n```$/i);
	if (fenceMatch && typeof fenceMatch[1] === "string") {
		text = fenceMatch[1].trim();
	}
	return text;
}

export interface BuildChapterWriterPromptOptions {
	/** 子代理模式："writing"（默认，写完整章）或 "roleplay"（承接玩家本拍演正文），共享同一套冷热排布 */
	mode?: "writing" | "roleplay";
	targetFilename?: string;
	instruction: string;
	card?: CharacterCard;
	/** 已过统一协议过滤与用户开关的常驻世界书（与主 Agent 100% 同源，零两张皮） */
	constantLore?: LorebookEntry[];
	userRules?: UserRules;
	/** 用户在全局 SYSTEM/APPEND_SYSTEM/AGENT_APPEND_SYSTEM 中手写或改写的非默认条款（保活用户全局规则） */
	customGlobalRules?: string;
	/** 节点 3（动笔写正文）当前模式下已启用的执笔规则（来自 RP_WRITER.md / AGENT_WRITER.md，置于末尾热区） */
	writerRules?: string;
	macro: MacroContext;
	userPersona?: string;
	/** 写作模式下仅当本工作区显式绑定了用户角色时透传（与主循环完全同源，未绑定则为空） */
	explicitPersona?: { name: string; persona: string };
	state?: WorldState;
	panelIndex?: string;
	rosterIndex?: string;
	summary?: string;
	wordRange?: { min?: number; max?: number };
	directorNote?: string;
	/** 扮演模式本拍玩家原话 */
	lastUserText?: string;
	/** 写作模式前 N 章（`story/`）；扮演模式可传 `prevBeats` 完整未压缩前文 */
	prevChapters: readonly LoadedWriterDoc[];
	prevBeats?: ReadonlyArray<{ role: "user" | "assistant"; text: string }>;
	/** 写作模式主 Agent 本轮额外翻阅过的早期伏笔章（自动共享） */
	sharedStoryDocs?: readonly LoadedWriterDoc[];
	/** 写作模式讨论区去噪后的真实人话对话共识（自动共享） */
	discussionConsensus?: readonly DiscussionTurnLite[];
	/** 工作区内参考文件（自动按 `memory/notes/` 与 `memory/rp-notes/` 拆分为「涉事设定」与「水下推演笔记」） */
	includeDocs: readonly LoadedWriterDoc[];
	/** 显式参考范文原件（`style_files`） */
	styleDocs?: readonly LoadedWriterDoc[];
	/** 写字类技能的 `SKILL.md`（放在动笔前最后一步） */
	skills?: ReadonlyArray<{ name: string; content: string }>;
	/** 从技能包 `references/*` 精确点名的参考范文原件（与 `styleDocs` 一并置于临笔参考槽） */
	skillRefs?: ReadonlyArray<{ label: string; content: string }>;
}

export interface ChapterWriterTurnMessage {
	role: "user" | "assistant";
	text: string;
}

/**
 * 装配双模式共用的「共享主 Agent 视角 · 脱壳执笔」提示词与冷热消息流：
 * - 零 24 个工程工具、零梨园默认工程手册、零目录地图、零 `ls`/`find`/`grep`/`update_plan` 过程噪音；
 * - 规则与卡设定双端 100% 一致：用户全局手写非默认条款 + 统一协议过滤后的卡档案/常驻设定；
 * - **冷背景（Msg 1 `user`）**：前情提要 / 当前世界状态 / 活跃面板 / 登场名录 / 卡常驻世界书 / 主 Agent 已查证的设定与早期伏笔章 / 写作讨论共识；
 * - **中间交替轮**：完整未压缩前文（扮演全量未压缩前拍、写作连贯前章）；
 * - **末尾热区（末条 `user`）**：[玩家本拍输入] → 自动共享与点名的水下推演笔记 → 临笔参考范文原件 → 显式指定临笔文档 → 简明交代，直接起笔。
 */
export function buildChapterWriterPrompt(opts: BuildChapterWriterPromptOptions): {
	systemPrompt: string;
	systemBlocks: string[];
	messages: ChapterWriterTurnMessage[];
	/** 末尾 user 消息正文（便于日志/单测检查临笔区块顺序） */
	userPrompt: string;
} {
	const en = getUiLocale() === "en";
	const isRoleplay = opts.mode === "roleplay";
	const m = (s: string) => applyMacros(s, opts.macro);

	const sysSections: string[] = [];
	const systemBlocks: string[] = [];
	const pushSys = (label: string, text: string) => {
		const trimmed = text.trim();
		if (!trimmed) return;
		systemBlocks.push(label);
		sysSections.push(trimmed);
	};

	pushSys(
		"composer_identity",
		isRoleplay
			? en
				? "You are a fiction narrator performing this roleplay beat live. Continue directly from the exact moment the player stopped. Never output meta-analysis tags (such as `<descriptive_analysis>`), out-of-character commentary, outlines, tool notes, or wrapping code fences; if the active character card or constant lore explicitly requests card frontend blocks (such as status panels or option boxes), include them cleanly in the card's expected format and position, keeping all story prose and dialogue natural and grounded."
				: "你是正在执笔演出的职业小说叙事者，直接承接玩家最后一刻写出本拍剧情正文。严禁输出戏外分析标签（如 `<descriptive_analysis>`）、过程旁白、任务汇报或外层代码块围栏；若当前角色卡设定或常驻世界书明确要求附带状态栏、选项框等卡面展示块，按原卡约定位置与格式自然附带，其余保持自然流畅的纯净剧情正文与对白。"
			: en
				? "You are a fiction author currently drafting a story chapter. Write the complete chapter prose directly based on the provided setting, preceding chapters, discussion consensus, chapter notes, style references, and brief. Output story prose only — never output greetings, meta-commentary, outlines, tool notes, wrapping code fences, or closing summaries. Begin with the first line of the chapter and end with its final line."
				: "你是正在执笔撰写的职业小说作者。请根据提供的作品设定、前文正文、讨论共识、水下推演笔记、文风参考与本章要求，直接写出本章完整正文。严禁输出任何开场寒暄、提纲说明、任务汇报、外层代码块围栏或结尾总结——从正文第一句开始，到本章最后一句结束。",
	);

	// 规则槽位：仅透传用户全局手写非默认条款（不再叠加工作区根目录 APPEND_SYSTEM/AGENTS）
	if (opts.customGlobalRules?.trim()) pushSys("custom_global_rules", m(opts.customGlobalRules));

	// 角色卡档案（与主 Agent 同源）
	if (opts.card) {
		const profileText = formatAgentCardProfile(opts.card, m, en);
		if (profileText) pushSys("card_profile", profileText);
		else if (opts.card.name?.trim()) {
			pushSys("card_name", en ? `# Current Work: ${opts.card.name}` : `# 当前作品：${opts.card.name}`);
		}
	}
	if (isRoleplay && opts.macro.userName?.trim()) {
		const personaText = opts.userPersona?.trim()
			? m(opts.userPersona.trim())
			: en
				? `(${opts.macro.userName}'s details unfold through the player's own input.)`
				: `（${opts.macro.userName} 的具体细节由玩家在剧情中自行呈现）`;
		pushSys(
			"player_persona",
			`${en ? `# Player Character: ${opts.macro.userName}` : `# 玩家角色：${opts.macro.userName}`}\n${personaText}`,
		);
	} else if (!isRoleplay) {
		const writingPersonaText = (opts.explicitPersona?.persona ?? opts.userPersona ?? "").trim();
		if (writingPersonaText) {
			const protagonistName = (opts.explicitPersona?.name || opts.macro.userName || "").trim();
			const title = en
				? `# Protagonist Persona${protagonistName ? `: ${protagonistName}` : ""}`
				: `# 主角角色设定${protagonistName ? `：${protagonistName}` : ""}`;
			pushSys("player_persona", `${title}\n${m(writingPersonaText)}`);
		}
	}

	const bgBlocks: string[] = [];
	// 与主 Agent 同源的常驻世界书（置于冷背景区，既零两张皮又不稀释末尾热区）
	const constLoreText = formatAgentConstantLore(opts.constantLore, m, en);
	if (constLoreText) bgBlocks.push(constLoreText);
	if (opts.summary?.trim()) {
		bgBlocks.push(en ? `[Recap]\n${opts.summary.trim()}` : `【前情提要】\n${opts.summary.trim()}`);
	}
	if (opts.state) {
		const formattedState = formatState(opts.state).trim();
		if (formattedState) {
			bgBlocks.push(en ? `[Current World State]\n${formattedState}` : `【当前世界状态】\n${formattedState}`);
		}
	}
	if (opts.panelIndex?.trim()) {
		bgBlocks.push(en ? `[Active Panels]\n${opts.panelIndex.trim()}` : `【活跃面板】\n${opts.panelIndex.trim()}`);
	}
	if (opts.rosterIndex?.trim()) {
		bgBlocks.push(en ? `[Roster]\n${opts.rosterIndex.trim()}` : `【登场名录】\n${opts.rosterIndex.trim()}`);
	}

	const loreDocs: LoadedWriterDoc[] = [];
	const noteDocs: LoadedWriterDoc[] = [];
	for (const doc of opts.includeDocs) {
		if (isChapterNoteRelPath(doc.relPath) || isNoteRelPath(doc.relPath)) noteDocs.push(doc);
		else loreDocs.push(doc);
	}

	if (loreDocs.length > 0) {
		const loreBody = loreDocs.map((doc) => `### ${doc.label}\n\n${m(doc.content)}`).join("\n\n---\n\n");
		bgBlocks.push(
			en
				? `[Relevant Lore & Grounded Notes]\n\n${loreBody}`
				: `【涉事设定与已查证资料】\n\n${loreBody}`,
		);
	}

	if (opts.sharedStoryDocs && opts.sharedStoryDocs.length > 0) {
		const earlyBody = opts.sharedStoryDocs.map((doc) => `### ${doc.label}\n\n${doc.content}`).join("\n\n---\n\n");
		bgBlocks.push(
			en
				? `[Earlier Story Chapters Referenced]\n\n${earlyBody}`
				: `【本轮查阅的早期相关章节】\n\n${earlyBody}`,
		);
	}

	if (opts.discussionConsensus && opts.discussionConsensus.length > 0) {
		const discBody = opts.discussionConsensus
			.map((turn) => {
				const speaker =
					turn.role === "user"
						? isRoleplay
							? en
								? "Player (OOC)"
								: "玩家（戏外）"
							: en
								? "User"
								: "用户"
						: isRoleplay
							? en
								? "Assistant (OOC)"
								: "助手（戏外）"
							: en
								? "Editor"
								: "编剧";
				return `- **${speaker}**：${turn.text}`;
			})
			.join("\n");
		bgBlocks.push(
			isRoleplay
				? en
					? `[Out-of-Character Discussion Consensus]\nFollow all preferences, setting adjustments, and pacing agreements established in recent OOC discussion:\n\n${discBody}`
					: `【戏外讨论共识】\n以下为此前戏外沟通中已确认的偏好、设定调整与走向约定（已去噪，仅作执行依据，绝不把戏外对话写进戏内台词）：\n\n${discBody}`
				: en
					? `[Discussion Consensus with User]\nFollow all preferences, plot agreements, and revision requests established in discussion:\n\n${discBody}`
					: `【与用户的讨论共识】\n以下为讨论区已确认的创作要求、细节约定与偏好（已去除工程过程）：\n\n${discBody}`,
		);
	}

	const tailBlocks: string[] = [];
	if (isRoleplay && opts.lastUserText?.trim()) {
		tailBlocks.push(
			en
				? `[Player's Latest Input (${opts.macro.userName || "Player"})]\n${opts.lastUserText.trim()}`
				: `【玩家本拍输入（${opts.macro.userName || "玩家"}）】\n${opts.lastUserText.trim()}`,
		);
	}
	if (opts.directorNote?.trim()) {
		tailBlocks.push(
			en
				? `[Player Director Note]\n${opts.directorNote.trim()}`
				: `【玩家导演备注】\n${opts.directorNote.trim()}`,
		);
	}
	if (opts.wordRange && (opts.wordRange.min || opts.wordRange.max)) {
		const wr = opts.wordRange;
		const rangeText = wr.min && wr.max ? `${wr.min}–${wr.max}` : wr.min ? `${wr.min}+` : `≤${wr.max}`;
		tailBlocks.push(
			en
				? `[Target Length] Aim for roughly ${rangeText} characters.`
				: `【篇幅参考】大致控制在 ${rangeText} 字左右，情节到位即收。`,
		);
	}

	if (noteDocs.length > 0) {
		const notesBody = noteDocs.map((doc) => `### ${doc.label}\n\n${doc.content}`).join("\n\n---\n\n");
		tailBlocks.push(
			isRoleplay
				? en
					? `[Pre-Beat Underwater Staging Notes — Surface Performance Only]\nUse these notes as beneath-the-surface staging guidance. Dramatize only observable action, dialogue, and POV-consistent details on the page; never copy psychological labels, meta-analysis wording, or facts unknown to present characters directly into the prose.\n\n${notesBody}`
					: `【本拍水下演前推演笔记（幕后草图，只演水面）】\n以下笔记仅作幕后发力点与因果边界参考：正文只呈现可见动作、对白与现场细节，严禁把心理标签、分析措辞或超出角色认知墙的称呼/真相直接照抄进正文。\n\n${notesBody}`
				: en
					? `[Underwater Staging Notes — Surface Performance Only]\nUse these notes as beneath-the-surface staging guidance. Dramatize only observable action, dialogue, and POV-consistent details on the page; never copy psychological labels, meta-analysis wording, or facts unknown to present characters directly into the prose.\n\n${notesBody}`
					: `【水下推演笔记（幕后草图，只演水面）】\n以下笔记仅作幕后发力点与因果边界参考：正文只呈现可见动作、对白与现场细节，严禁把心理标签、分析措辞或超出角色认知墙的称呼/真相直接照抄进正文。\n\n${notesBody}`,
		);
	}

	const styleSamples: Array<{ label: string; content: string }> = [
		...(opts.styleDocs ?? []).map((d) => ({ label: d.label, content: d.content })),
		...(opts.skillRefs ?? []),
	];
	if (styleSamples.length > 0) {
		const sampleBody = styleSamples.map((s) => `### ${s.label}\n\n${s.content}`).join("\n\n---\n\n");
		tailBlocks.push(
			en
				? `[Prose & Style Reference Excerpts]\nAbsorb the natural cadence, dialogue rhythm, sensory restraint, and narrative texture of these excerpts right before writing. Never copy their plot, characters, or world elements.\n\n${sampleBody}`
				: `【文风与表达参考原文】\n临笔前请先吸收以下原文的自然语感、对白气口、句式节奏与描写质感，仅借写法与气韵，严禁照搬其中剧情、人物或设定。\n\n${sampleBody}`,
		);
	}

	if (opts.skills && opts.skills.length > 0) {
		const craftBody = opts.skills
			.map((s) => `### ${s.name}\n\n${s.content.trim()}`)
			.join("\n\n---\n\n");
		if (craftBody) {
			tailBlocks.push(
				en
					? `[Pre-Drafting Prose & Dialogue Craft]\n\n${craftBody}`
					: `【临笔表达与动作基本功】\n\n${craftBody}`,
			);
		}
	}

	if (opts.writerRules?.trim()) {
		const renderedWriterRules = m(opts.writerRules.trim()).trim();
		if (renderedWriterRules) {
			tailBlocks.push(
				en
					? `[Drafting Rules]\n\n${renderedWriterRules}`
					: `【执笔规则】\n\n${renderedWriterRules}`,
			);
		}
	}

	if (isRoleplay) {
		const trimmedBrief = opts.instruction.trim();
		const briefLines = en
			? trimmedBrief
				? [`[Beat Focus]`, trimmedBrief, `Write the story prose for this beat directly now.`]
				: [`Write the story prose for this beat directly now, continuing cleanly from the player's latest input.`]
			: trimmedBrief
				? [`【本拍焦点】`, trimmedBrief, `现在请直接承接玩家输入，写出本拍纯净剧情正文。`]
				: [`现在请直接承接玩家输入，写出本拍纯净剧情正文。`];
		tailBlocks.push(briefLines.join("\n\n"));
	} else {
		const targetFile = opts.targetFilename ?? "chapter.md";
		const title = chapterTitle(targetFile);
		const briefLines = en
			? [
					`[Chapter Writing Brief]`,
					`Target chapter: ${title} (${targetFile})`,
					opts.instruction.trim(),
					`Write the full chapter prose directly now.`,
				]
			: [
					`【本章写作要求】`,
					`目标章节：${title}（${targetFile}）`,
					opts.instruction.trim(),
					`现在请直接开始写本章完整正文。`,
				];
		tailBlocks.push(briefLines.join("\n\n"));
	}

	const messages: ChapterWriterTurnMessage[] = [];
	const cleanedBeats = (opts.prevBeats ?? [])
		.map((b) => ({
			role: b.role,
			text: b.role === "assistant" ? stripMechanicalBlocksForComposerHistory(b.text) : b.text.trim(),
		}))
		.filter((b) => b.text.length > 0);

	if (isRoleplay && cleanedBeats.length > 0) {
		const leadPrompt = en
			? "Background setting and current live state for the ongoing story:"
			: "以下为当前故事的背景设定与实时状态，请承接后续前文展开本拍：";
		const openUser = bgBlocks.length > 0 ? `${bgBlocks.join("\n\n")}\n\n${leadPrompt}` : leadPrompt;
		if (cleanedBeats[0]!.role === "user") {
			messages.push({ role: "user", text: `${openUser}\n\n${cleanedBeats[0]!.text}` });
			for (let i = 1; i < cleanedBeats.length; i++) {
				const b = cleanedBeats[i]!;
				const prev = messages[messages.length - 1];
				if (prev && prev.role === b.role) prev.text = `${prev.text}\n\n${b.text}`;
				else messages.push({ role: b.role, text: b.text });
			}
		} else {
			messages.push({ role: "user", text: openUser });
			for (const b of cleanedBeats) {
				const prev = messages[messages.length - 1];
				if (prev && prev.role === b.role) prev.text = `${prev.text}\n\n${b.text}`;
				else messages.push({ role: b.role, text: b.text });
			}
		}
		const finalUser = tailBlocks.join("\n\n");
		const tailPrev = messages[messages.length - 1];
		if (tailPrev && tailPrev.role === "user") tailPrev.text = `${tailPrev.text}\n\n${finalUser}`;
		else messages.push({ role: "user", text: finalUser });
		return {
			systemPrompt: sysSections.join("\n\n"),
			systemBlocks,
			messages,
			userPrompt: finalUser,
		};
	}

	if (opts.prevChapters.length > 0) {
		const firstPrevTitle = chapterTitle(opts.prevChapters[0]!.label);
		const leadPrompt = en
			? `Continue the story cleanly from the established setting, starting with "${firstPrevTitle}".`
			: `请承接以上设定与背景，先写《${firstPrevTitle}》。`;
		const openUser = bgBlocks.length > 0 ? `${bgBlocks.join("\n\n")}\n\n${leadPrompt}` : leadPrompt;
		messages.push({ role: "user", text: openUser });

		for (let i = 0; i < opts.prevChapters.length; i++) {
			const prev = opts.prevChapters[i]!;
			messages.push({ role: "assistant", text: stripMechanicalBlocksForComposerHistory(prev.content) || prev.content });
			if (i < opts.prevChapters.length - 1) {
				const nextTitle = chapterTitle(opts.prevChapters[i + 1]!.label);
				messages.push({
					role: "user",
					text: en ? `Continue with the next chapter: "${nextTitle}".` : `请接着写下一章：《${nextTitle}》。`,
				});
			}
		}

		const finalUser = tailBlocks.join("\n\n");
		messages.push({ role: "user", text: finalUser });
		return {
			systemPrompt: sysSections.join("\n\n"),
			systemBlocks,
			messages,
			userPrompt: finalUser,
		};
	}

	const singleUser = [...bgBlocks, ...tailBlocks].join("\n\n");
	messages.push({ role: "user", text: singleUser });
	return {
		systemPrompt: sysSections.join("\n\n"),
		systemBlocks,
		messages,
		userPrompt: singleUser,
	};
}

export interface RunChapterWriterOptions {
	input: Record<string, unknown>;
	storyDir: string;
	workspaceDir: string;
	model: StageModelLike;
	/** 若走独立执笔模型条目，传入其展示标签供过程条与回执标明 */
	writerLabel?: string;
	auth: { apiKey?: string; headers?: Record<string, string | null> };
	thinkingLevel?: string;
	rawStreamFn: StageStreamFn;
	relayPolicy?: RelayPolicyConfig;
	/** 同轮共享的防路由混淆种子（与主 Agent 保持一致） */
	turnShieldSeed?: number;
	samplers?: RpConfig["samplers"];
	card?: CharacterCard;
	/** 与主 Agent 100% 同源的生效蓝灯世界书（已经过统一协议过滤） */
	constantLore?: LorebookEntry[];
	userRules?: UserRules;
	/** 用户在全局 SYSTEM/AGENT_APPEND_SYSTEM 中手加或改写的非默认条款 */
	customGlobalRules?: string;
	/** 节点 3（动笔写正文）写作模式执笔规则（来自 AGENT_WRITER.md） */
	writerRules?: string;
	macro: MacroContext;
	/** 写作模式当前生效的用户角色设定（缺省时回退到非空 userPersona） */
	userPersona?: string;
	explicitPersona?: { name: string; persona: string };
	state?: WorldState;
	rosterIndex?: string;
	summary?: string;
	wordRange?: { min?: number; max?: number };
	/** 当前会话分支（供共享视角投影器自动提取主 Agent 刚读的设定、刚写的笔记与讨论共识） */
	branch?: ReadonlyArray<BranchEntryLike>;
	/** 本轮用户原始发言（供 tool-desc 打包切分） */
	lastUserText?: string;
	/** 支持读取技能 `SKILL.md` 及包内 `references/*.md`（与 `readStageSkill` 同构） */
	getSkill?: (name: string, file?: string) => string | undefined;
	onActivity?: (detail: string) => void;
	/** 拦截/降级恢复专项回调（便于调用方落盘日志与会话详情，未提供时回退到 onActivity + console.warn） */
	onRecoveryActivity?: (detail: string) => void;
	/** 真实发包审计回调（可同时通过 LIYUAN_COMPOSER_AUDIT_FILE 环境变量落盘 JSONL） */
	onAuditPayload?: (audit: ComposerPayloadAudit) => void;
	signal?: AbortSignal;
	/** 仅测试覆盖：流超时配置 */
	timeouts?: { firstEventMs?: number; streamIdleMs?: number };
}

export interface RunChapterWriterResult {
	text: string;
	isError?: boolean;
	writtenPath?: string;
	chars?: number;
	bytes?: number;
	prose?: string;
	modelUsed?: string;
}

function cleanHeaders(headers?: Record<string, string | null>): Record<string, string> | undefined {
	if (!headers) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers)) {
		if (typeof v === "string") out[k] = v;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function extractTextFromAssistantMsg(msg: AssistantMsgLike | null | undefined): string {
	if (!msg || !Array.isArray(msg.content)) return "";
	return msg.content
		.filter((b) => b && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text ?? "")
		.join("");
}

/** 从 assistant 消息提取正文：优先取极简专用交稿工具 `deliver_prose({ content })` 参数，再退回纯文本块 */
function extractProseFromAssistantMsg(msg: AssistantMsgLike | null | undefined): string {
	if (!msg || !Array.isArray(msg.content)) return "";
	for (const b of msg.content) {
		if (!b || b.type !== "toolCall") continue;
		const tc = b as { name?: unknown; arguments?: Record<string, unknown> };
		if (tc.name === PROSE_DELIVERY_TOOL_NAME && tc.arguments && typeof tc.arguments.content === "string") {
			const c = tc.arguments.content;
			if (c.trim()) return c;
		}
	}
	return extractTextFromAssistantMsg(msg);
}

function extractThinkingFromAssistantMsg(msg: AssistantMsgLike | null | undefined): string {
	if (!msg || !Array.isArray(msg.content)) return "";
	return msg.content
		.filter((b) => b && b.type === "thinking" && typeof b.thinking === "string")
		.map((b) => b.thinking ?? "")
		.join("");
}

function formatSignalAbortReason(signal?: AbortSignal): string {
	if (!signal?.aborted) return "";
	const r = (signal as { reason?: unknown }).reason;
	if (typeof r === "string") return r.trim();
	if (r instanceof Error) {
		const msg = r.message?.trim();
		if (msg && msg !== "This operation was aborted") return msg;
		return r.name || "";
	}
	return "";
}

function summarizeToolCallsForDiag(msg: AssistantMsgLike | null | undefined): string {
	if (!msg || !Array.isArray(msg.content)) return "";
	const items: string[] = [];
	for (const b of msg.content) {
		if (!b || b.type !== "toolCall") continue;
		const tc = b as { name?: unknown; arguments?: Record<string, unknown> };
		const name = typeof tc.name === "string" ? tc.name : "?";
		const argKeys =
			tc.arguments && typeof tc.arguments === "object" && !Array.isArray(tc.arguments)
				? Object.keys(tc.arguments).join(",")
				: "";
		items.push(argKeys ? `${name}(${argKeys})` : name);
	}
	return items.join(";");
}

/**
 * 某些 OpenAI 兼容转发网关在强制 tool_choice 下，若模型绕开 deliver_prose 直接以纯文本完整写完正文，
 * 会在流尾补发“未返回必需工具调用”报错并把 stopReason 标成 error。
 * 对脱壳执笔而言，纯文本正文已完整可用，不应因此丢弃成稿并重复写第二遍；真实断流/502/审查报错仍严格拒收。
 */
function isBenignRequiredToolError(errMsg: unknown): boolean {
	if (typeof errMsg !== "string" || !errMsg) return false;
	return /did not (?:return|call|produce|invoke)[\w\s-]*required tool|required tool[\w\s-]*not (?:called|returned|found)|expected a tool call|must call a tool|tool_choice.*not (?:honored|satisfied|followed)/i.test(
		errMsg,
	);
}

function resolveComposerStreamToolName(ev: StageStreamEvent): string {
	if (ev.toolCall && typeof ev.toolCall.name === "string" && ev.toolCall.name) {
		return ev.toolCall.name;
	}
	const idx = typeof ev.contentIndex === "number" ? ev.contentIndex : 0;
	const partialContent = (ev.partial as { content?: Array<{ type?: string; name?: string }> } | undefined)?.content;
	if (Array.isArray(partialContent) && partialContent[idx] && typeof partialContent[idx]!.name === "string") {
		return partialContent[idx]!.name!;
	}
	return "";
}

function inspectOutboundComposerPayload(
	payload: unknown,
	meta: {
		mode: "writing" | "roleplay";
		model: StageModelLike;
		relayPolicy?: RelayPolicyConfig;
		overlay: {
			overrideShieldMode?: string;
			overrideContextPackMode?: string;
			forcedToolChoice?: { kind: string; name?: string };
		};
		systemBlocks: string[];
		sharedLoreFiles: string[];
		sharedNoteFiles: string[];
		sharedStoryFiles: string[];
		attachedSkills: string[];
		discussionTurns: number;
		prevStoryCount: number;
		customGlobalRulesChars: number;
		writerRulesChars?: number;
	},
): ComposerPayloadAudit {
	const p = (payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>;
	const protocol = detectPayloadProtocol(p, meta.model);
	const toolNames: string[] = [];
	let forcedToolChoice: string | undefined;
	let systemChars = 0;
	let messageCount = 0;
	const messageRoles: string[] = [];
	let totalMessageChars = 0;

	const textLen = (v: unknown): number => {
		if (typeof v === "string") return v.length;
		if (Array.isArray(v)) {
			return v.reduce((n, item) => {
				if (typeof item === "string") return n + item.length;
				if (item && typeof item === "object") {
					const o = item as Record<string, unknown>;
					if (typeof o.text === "string") return n + o.text.length;
					if (typeof o.content === "string") return n + o.content.length;
				}
				return n;
			}, 0);
		}
		if (v && typeof v === "object") {
			const o = v as Record<string, unknown>;
			if (typeof o.text === "string") return o.text.length;
			if (Array.isArray(o.parts)) return textLen(o.parts);
		}
		return 0;
	};

	if (protocol === "google") {
		const cfg = (p.config && typeof p.config === "object" ? p.config : {}) as Record<string, unknown>;
		systemChars = textLen(cfg.systemInstruction);
		if (Array.isArray(cfg.tools)) {
			for (const grp of cfg.tools as Array<{ functionDeclarations?: Array<{ name?: unknown }> }>) {
				for (const fd of grp?.functionDeclarations ?? []) {
					if (typeof fd?.name === "string") toolNames.push(fd.name);
				}
			}
		}
		const fcc = (cfg.toolConfig as { functionCallingConfig?: { mode?: string; allowedFunctionNames?: string[] } } | undefined)
			?.functionCallingConfig;
		if (fcc?.mode) {
			forcedToolChoice = fcc.allowedFunctionNames?.length
				? `${fcc.mode}:${fcc.allowedFunctionNames.join(",")}`
				: fcc.mode;
		}
		if (Array.isArray(p.contents)) {
			messageCount = p.contents.length;
			for (const item of p.contents as Array<{ role?: unknown; parts?: unknown }>) {
				messageRoles.push(String(item?.role ?? "unknown"));
				totalMessageChars += textLen(item?.parts);
			}
		}
	} else {
		if (Array.isArray(p.tools)) {
			for (const tObj of p.tools as Array<{ name?: unknown; function?: { name?: unknown } }>) {
				const n = typeof tObj?.name === "string" ? tObj.name : typeof tObj?.function?.name === "string" ? tObj.function.name : "";
				if (n) toolNames.push(n);
			}
		}
		if (typeof p.tool_choice === "string") {
			forcedToolChoice = p.tool_choice;
		} else if (p.tool_choice && typeof p.tool_choice === "object") {
			const tc = p.tool_choice as { type?: string; name?: string; function?: { name?: string } };
			forcedToolChoice = tc.function?.name
				? `${tc.type ?? "function"}:${tc.function.name}`
				: tc.name
					? `${tc.type ?? "tool"}:${tc.name}`
					: tc.type;
		}
		if (protocol === "anthropic") {
			systemChars = textLen(p.system);
			if (Array.isArray(p.messages)) {
				messageCount = p.messages.length;
				for (const m of p.messages as Array<{ role?: unknown; content?: unknown }>) {
					messageRoles.push(String(m?.role ?? "unknown"));
					totalMessageChars += textLen(m?.content);
				}
			}
		} else if (protocol === "openai-responses") {
			systemChars = textLen(p.instructions);
			if (Array.isArray(p.input)) {
				messageCount = p.input.length;
				for (const m of p.input as Array<{ role?: unknown; content?: unknown }>) {
					const role = String(m?.role ?? "unknown");
					messageRoles.push(role);
					const len = textLen(m?.content);
					if (role === "system" || role === "developer") systemChars += len;
					else totalMessageChars += len;
				}
			}
		} else {
			if (Array.isArray(p.messages)) {
				messageCount = p.messages.length;
				for (const m of p.messages as Array<{ role?: unknown; content?: unknown }>) {
					const role = String(m?.role ?? "unknown");
					messageRoles.push(role);
					const len = textLen(m?.content);
					if (role === "system" || role === "developer") systemChars += len;
					else totalMessageChars += len;
				}
			}
		}
	}

	const usedDeliveryTool = toolNames.includes(PROSE_DELIVERY_TOOL_NAME);
	const shieldMode = meta.overlay.overrideShieldMode ?? meta.relayPolicy?.antiRouteShield ?? "off";
	const contextPackMode = meta.overlay.overrideContextPackMode ?? meta.relayPolicy?.contextPackMode ?? "auto";
	const toolOutputMode = meta.relayPolicy?.toolOutputMode ?? "auto";

	return {
		mode: meta.mode,
		model: `${meta.model.provider ? `${meta.model.provider}/` : ""}${meta.model.id}`,
		protocol,
		toolNames,
		...(forcedToolChoice ? { forcedToolChoice } : {}),
		shieldMode,
		contextPackMode,
		toolOutputMode,
		usedDeliveryTool,
		systemBlocks: [...meta.systemBlocks],
		systemChars,
		messageCount,
		messageRoles,
		totalMessageChars,
		sharedLoreFiles: [...meta.sharedLoreFiles],
		sharedNoteFiles: [...meta.sharedNoteFiles],
		sharedStoryFiles: [...meta.sharedStoryFiles],
		attachedSkills: [...meta.attachedSkills],
		discussionTurns: meta.discussionTurns,
		prevStoryCount: meta.prevStoryCount,
		customGlobalRulesChars: meta.customGlobalRulesChars,
		...(meta.writerRulesChars !== undefined ? { writerRulesChars: meta.writerRulesChars } : {}),
	};
}

/** 写作与扮演共用的素材加载器：自动合并共享主 Agent 视角 + 显式 include_files / style_files / include_skills（过滤谋局类技能，不偷塞硬编码写字技能） */
function loadComposerInputs(opts: {
	input: Record<string, unknown>;
	mode: "writing" | "roleplay";
	workspaceDir?: string;
	branch?: ReadonlyArray<BranchEntryLike>;
	skipAbs: Set<string>;
	getSkill?: (name: string, file?: string) => string | undefined;
}): {
	includeDocs: LoadedWriterDoc[];
	sharedLoreFiles: string[];
	sharedNoteFiles: string[];
	sharedStoryDocs: LoadedWriterDoc[];
	discussionConsensus: Array<{ role: "user" | "assistant"; text: string }>;
	styleDocs: LoadedWriterDoc[];
	skippedDocs: Array<{ path: string; reason: string }>;
	loadedSkills: Array<{ name: string; content: string }>;
	loadedSkillRefs: Array<{ label: string; content: string }>;
	missingSkills: string[];
} {
	const rawIncludeFiles = Array.isArray(opts.input.include_files)
		? opts.input.include_files.filter((x): x is string => typeof x === "string")
		: [];
	const inc = opts.workspaceDir
		? readWriterIncludeFiles(opts.workspaceDir, rawIncludeFiles, opts.skipAbs)
		: { loaded: [] as LoadedWriterDoc[], skipped: [] as Array<{ path: string; reason: string }> };
	for (const d of inc.loaded) opts.skipAbs.add(d.absPath);

	// 共享主 Agent 视角自动投影：自动合并本轮/近期 read 进视野的有效 lore/memory/story 与本轮落盘笔记（显式 include_files 仅作并集补充）
	const sharedView =
		opts.workspaceDir && opts.branch && opts.branch.length > 0
			? extractSharedAgentView({
					workspaceDir: opts.workspaceDir,
					branch: opts.branch,
					mode: opts.mode,
					skipAbs: opts.skipAbs,
				})
			: {
					sharedLoreDocs: [],
					sharedNoteDocs: [],
					sharedStoryDocs: [],
					discussionConsensus: [],
				};

	const autoLoreDocs: LoadedWriterDoc[] = sharedView.sharedLoreDocs.map((d) => ({
		label: d.label,
		relPath: d.relPath,
		absPath: d.absPath,
		content: d.content,
	}));
	const autoNoteDocs: LoadedWriterDoc[] = sharedView.sharedNoteDocs.map((d) => ({
		label: d.label,
		relPath: d.relPath,
		absPath: d.absPath,
		content: d.content,
	}));
	const autoStoryDocs: LoadedWriterDoc[] = sharedView.sharedStoryDocs.map((d) => ({
		label: d.label,
		relPath: d.relPath,
		absPath: d.absPath,
		content: d.content,
	}));
	for (const d of [...autoLoreDocs, ...autoNoteDocs, ...autoStoryDocs]) {
		opts.skipAbs.add(d.absPath);
	}

	const includeDocs: LoadedWriterDoc[] = [...inc.loaded, ...autoLoreDocs, ...autoNoteDocs];
	const sharedLoreFiles = [
		...inc.loaded.filter((d) => !isNoteRelPath(d.relPath) && !isChapterNoteRelPath(d.relPath)).map((d) => d.relPath),
		...autoLoreDocs.map((d) => d.relPath),
	];
	const sharedNoteFiles = [
		...inc.loaded.filter((d) => isNoteRelPath(d.relPath) || isChapterNoteRelPath(d.relPath)).map((d) => d.relPath),
		...autoNoteDocs.map((d) => d.relPath),
	];

	const rawStyleFiles = Array.isArray(opts.input.style_files)
		? opts.input.style_files.filter((x): x is string => typeof x === "string")
		: [];
	const sty = opts.workspaceDir
		? readWriterIncludeFiles(opts.workspaceDir, rawStyleFiles, opts.skipAbs, {
				maxPerFileChars: DEFAULT_MAX_STYLE_FILE_CHARS,
				maxTotalChars: DEFAULT_MAX_STYLE_TOTAL_CHARS,
			})
		: { loaded: [] as LoadedWriterDoc[], skipped: [] as Array<{ path: string; reason: string }> };

	const rawIncludeSkills = Array.isArray(opts.input.include_skills)
		? opts.input.include_skills.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
		: [];
	const loadedSkills: Array<{ name: string; content: string }> = [];
	const loadedSkillRefs: Array<{ label: string; content: string }> = [];
	const missingSkills: string[] = [];
	const seenSkillKey = new Set<string>();
	for (const rawSpec of rawIncludeSkills) {
		const spec = parseWriterSkillSpec(rawSpec);
		if (!spec || seenSkillKey.has(spec.key)) continue;
		// 严格剥离谋局类技能原文（如 scene-character-analysis / rp-scene-analysis），绝不污染动笔纯净度
		if (!spec.isReference && isPlanningOnlySkill(spec.name)) continue;
		seenSkillKey.add(spec.key);
		let rawBody: string | undefined;
		try {
			rawBody = opts.getSkill?.(spec.name, spec.file);
		} catch {
			rawBody = undefined;
		}
		const body = rawBody ? unwrapSkillPayloadText(rawBody) : "";
		if (!body) {
			missingSkills.push(spec.key);
			continue;
		}
		if (spec.isReference) loadedSkillRefs.push({ label: spec.key, content: body });
		else loadedSkills.push({ name: spec.name, content: body });
	}

	return {
		includeDocs,
		sharedLoreFiles,
		sharedNoteFiles,
		sharedStoryDocs: autoStoryDocs,
		discussionConsensus: sharedView.discussionConsensus,
		styleDocs: sty.loaded,
		skippedDocs: [...inc.skipped, ...sty.skipped],
		loadedSkills,
		loadedSkillRefs,
		missingSkills,
	};
}

/** 写作与扮演 100% 共用的脱壳纯净子代理流式执行循环（统一中转、防审查三件套、deliver_prose 流式解包、审计、超时、重试与中止保留） */
async function executeCleanComposerStream(opts: {
	mode: "writing" | "roleplay";
	systemPrompt: string;
	systemBlocks: string[];
	turns: readonly ChapterWriterTurnMessage[];
	model: StageModelLike;
	auth: { apiKey?: string; headers?: Record<string, string | null> };
	thinkingLevel?: string;
	rawStreamFn: StageStreamFn;
	relayPolicy?: RelayPolicyConfig;
	turnShieldSeed?: number;
	currentTurnUserText: string;
	samplers?: RpConfig["samplers"];
	auditMeta: {
		sharedLoreFiles: string[];
		sharedNoteFiles: string[];
		sharedStoryFiles: string[];
		attachedSkills: string[];
		discussionTurns: number;
		prevStoryCount: number;
		customGlobalRulesChars: number;
		writerRulesChars?: number;
	};
	onAuditPayload?: (audit: ComposerPayloadAudit) => void;
	onActivity?: (detail: string) => void;
	onRecoveryActivity?: (detail: string) => void;
	onTextDelta?: (delta: string) => void;
	onThinkingDelta?: (delta: string) => void;
	onStreamReset?: () => void;
	progressLabelFile?: string;
	signal?: AbortSignal;
	timeouts?: { firstEventMs?: number; streamIdleMs?: number };
}): Promise<{
	prose: string;
	thinking: string;
	finalMessage: AssistantMsgLike | null;
	aborted?: boolean;
	abortReason?: string;
	error?: string;
}> {
	const en = getUiLocale() === "en";
	const relay = createKernelRelayTransport({
		rawStreamFn: opts.rawStreamFn,
		model: opts.model,
		policy: opts.relayPolicy,
		isAgentTurn: true,
		deliveryToolDef: PROSE_DELIVERY_TOOL_DEF as unknown as {
			name: string;
			description: string;
			parameters: Record<string, unknown>;
		},
		...(opts.turnShieldSeed !== undefined ? { turnShieldSeed: opts.turnShieldSeed } : {}),
		samplers: opts.samplers,
		currentTurnUserText: opts.currentTurnUserText,
		onRecoveryActivity: (detail) => {
			if (opts.onRecoveryActivity) {
				opts.onRecoveryActivity(detail);
			} else {
				const tag = `${opts.model.provider ? `${opts.model.provider}/` : ""}${opts.model.id}`;
				console.warn(`[stage-relay:composer] ${tag} ${detail}`);
				opts.onActivity?.(detail);
			}
		},
	});

	const firstEventMs = opts.timeouts?.firstEventMs ?? WRITER_FIRST_EVENT_TIMEOUT_MS;
	const streamIdleMs = opts.timeouts?.streamIdleMs ?? WRITER_STREAM_IDLE_TIMEOUT_MS;
	const baseHeaders = cleanHeaders(opts.auth.headers);
	const diagModelTag = `${opts.model.provider ? `${opts.model.provider}/` : ""}${opts.model.id}`;

	let rawProse = "";
	let rawThinking = "";
	let finalOutMsg: AssistantMsgLike | null = null;
	let lastError = "";

	for (let attempt = 0; attempt <= WRITER_MAX_RETRIES; attempt++) {
		const attemptStartedAt = Date.now();
		if (opts.signal?.aborted) {
			const abortReason = formatSignalAbortReason(opts.signal);
			console.warn(
				`[stage-composer:${opts.mode}] aborted model=${diagModelTag} attempt=${attempt + 1}/${WRITER_MAX_RETRIES + 1} phase=pre_attempt elapsedMs=0 reason=${abortReason || "unspecified"}`,
			);
			return {
				prose: "",
				thinking: "",
				finalMessage: null,
				aborted: true,
				...(abortReason ? { abortReason } : {}),
			};
		}

		const attemptController = new AbortController();
		const onAbort = () => attemptController.abort();
		opts.signal?.addEventListener("abort", onAbort, { once: true });

		let partialText = "";
		let partialDeliveryText = "";
		let partialThinking = "";
		let finalMsg: AssistantMsgLike | null = null;
		let sawContent = false;
		let emittedTextDelta = false;
		let activeDeliveryTool = false;
		let deliveryStreamer = new JsonStringFieldStreamer("content");
		let lastBeatAt = Date.now();
		let lastBeatChars = 0;
		let timedOut = false;

		const emitProgressBeat = (charCount: number) => {
			if (!opts.progressLabelFile) return;
			const now = Date.now();
			if (charCount - lastBeatChars >= PROGRESS_BEAT_CHARS || now - lastBeatAt >= PROGRESS_BEAT_MS) {
				lastBeatAt = now;
				lastBeatChars = charCount;
				opts.onActivity?.(
					t("执笔撰写「{file}」 · 已写 {chars} 字…", {
						file: opts.progressLabelFile,
						chars: charCount,
					}),
				);
			}
		};

		try {
			const nowTs = Date.now();
			const wireMessages = opts.turns.map((turn, idx) =>
				turn.role === "assistant"
					? {
							role: "assistant" as const,
							content: [{ type: "text" as const, text: turn.text }],
							api: typeof opts.model.api === "string" ? opts.model.api : "openai-completions",
							provider: opts.model.provider ?? "history",
							model: opts.model.id,
							stopReason: "stop" as const,
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							timestamp: nowTs - (opts.turns.length - idx) * 1000,
						}
					: {
							role: "user" as const,
							content: [{ type: "text" as const, text: turn.text }],
							timestamp: nowTs - (opts.turns.length - idx) * 1000,
						},
			);
			const stream = await relay.streamFn(
				opts.model,
				{
					systemPrompt: opts.systemPrompt,
					messages: wireMessages,
					// 默认彻底零业务工具！若启用 tool-desc 仅注入唯一静态载体工具；若触发 toolOutputMode 仅注入唯一极简 deliver_prose 工具
				},
				{
					...(opts.auth.apiKey ? { apiKey: opts.auth.apiKey } : {}),
					...(baseHeaders ? { headers: baseHeaders } : {}),
					...(opts.thinkingLevel && opts.thinkingLevel !== "off" ? { reasoning: opts.thinkingLevel } : {}),
					signal: attemptController.signal,
					transformHeaders: async (requestHeaders?: Record<string, string>) => {
						const next = { ...(requestHeaders ?? {}) };
						relay.onProviderHeaders(next);
						return next;
					},
					onPayload: (payload: unknown) => {
						const replaced = relay.onProviderPayload(payload);
						const finalPayload = replaced !== undefined ? replaced : payload;
						const auditFile = process.env.LIYUAN_COMPOSER_AUDIT_FILE?.trim();
						if (opts.onAuditPayload || auditFile) {
							try {
								const audit = inspectOutboundComposerPayload(finalPayload, {
									mode: opts.mode,
									model: opts.model,
									relayPolicy: opts.relayPolicy,
									overlay: relay.getAttemptOverlay(),
									systemBlocks: opts.systemBlocks,
									...opts.auditMeta,
								});
								opts.onAuditPayload?.(audit);
								if (auditFile) {
									mkdirSync(dirname(auditFile), { recursive: true });
									appendFileSync(
										auditFile,
										`${JSON.stringify({ timestamp: new Date().toISOString(), ...audit })}\n`,
										"utf8",
									);
								}
							} catch {
								/* 审计日志失败不影响主流程 */
							}
						}
						return finalPayload;
					},
				},
			);

			const iterator = (stream as AsyncIterable<StageStreamEvent>)[Symbol.asyncIterator]();
			while (true) {
				if (opts.signal?.aborted) break;
				const waitMs = sawContent ? streamIdleMs : firstEventMs;
				const step = await nextStreamEventWithTimeout(iterator, waitMs, opts.signal);
				if (step.kind === "aborted") {
					try {
						void iterator.return?.()?.catch?.(() => {});
					} catch {
						// ignore
					}
					break;
				}
				if (step.kind === "timeout") {
					timedOut = true;
					attemptController.abort();
					try {
						void iterator.return?.()?.catch?.(() => {});
					} catch {
						// ignore
					}
					break;
				}
				if (step.result.done) break;
				const ev = step.result.value;
				if (ev.type === "text_delta" && ev.delta) {
					sawContent = true;
					emittedTextDelta = true;
					partialText += ev.delta;
					opts.onTextDelta?.(ev.delta);
					emitProgressBeat(partialText.length);
				} else if (ev.type === "toolcall_start") {
					const name = resolveComposerStreamToolName(ev);
					if (!name || name === PROSE_DELIVERY_TOOL_NAME) {
						activeDeliveryTool = true;
						sawContent = true;
						deliveryStreamer = new JsonStringFieldStreamer("content");
					}
				} else if (ev.type === "toolcall_delta" && typeof ev.delta === "string" && ev.delta) {
					const name = resolveComposerStreamToolName(ev);
					if (activeDeliveryTool || !name || name === PROSE_DELIVERY_TOOL_NAME) {
						activeDeliveryTool = true;
						sawContent = true;
						const decoded = deliveryStreamer.push(ev.delta);
						if (decoded) {
							emittedTextDelta = true;
							partialDeliveryText += decoded;
							opts.onTextDelta?.(decoded);
							emitProgressBeat(partialDeliveryText.length);
						}
					}
				} else if (ev.type === "toolcall_end") {
					const tc = ev.toolCall as { name?: string; arguments?: Record<string, unknown> } | undefined;
					if (tc?.name === PROSE_DELIVERY_TOOL_NAME && typeof tc.arguments?.content === "string") {
						const fullArg = tc.arguments.content;
						if (fullArg.length > partialDeliveryText.length) {
							if (fullArg.startsWith(partialDeliveryText)) {
								const tail = fullArg.slice(partialDeliveryText.length);
								if (tail) opts.onTextDelta?.(tail);
							} else if (!emittedTextDelta) {
								opts.onTextDelta?.(fullArg);
							}
							partialDeliveryText = fullArg;
							emittedTextDelta = true;
							sawContent = true;
						}
					}
				} else if (ev.type === "thinking_delta" && ev.delta) {
					sawContent = true;
					partialThinking += ev.delta;
					opts.onThinkingDelta?.(ev.delta);
				} else if (ev.type === "done" && ev.message) {
					finalMsg = ev.message;
				} else if (ev.type === "error" && ev.error) {
					finalMsg = ev.error;
				}
			}

			if (opts.signal?.aborted) {
				const abortReason = formatSignalAbortReason(opts.signal);
				const abortedText = partialDeliveryText || partialText || extractProseFromAssistantMsg(finalMsg);
				const abortedThinking = partialThinking || extractThinkingFromAssistantMsg(finalMsg);
				console.warn(
					`[stage-composer:${opts.mode}] aborted model=${diagModelTag} attempt=${attempt + 1}/${WRITER_MAX_RETRIES + 1} phase=stream elapsedMs=${Date.now() - attemptStartedAt} reason=${abortReason || "unspecified"} partialText=${partialText.length} partialDelivery=${partialDeliveryText.length} partialThinking=${partialThinking.length} finalStop=${finalMsg?.stopReason ?? "none"}`,
				);
				return {
					prose: cleanComposedProse(abortedText),
					thinking: abortedThinking,
					finalMessage: finalMsg,
					aborted: true,
					...(abortReason ? { abortReason } : {}),
				};
			}

			const streamErrored = finalMsg?.stopReason === "error";
			const benignRequiredToolErr = streamErrored && isBenignRequiredToolError(finalMsg?.errorMessage);
			const fullText = extractProseFromAssistantMsg(finalMsg) || partialDeliveryText || partialText;
			const fullThinking = extractThinkingFromAssistantMsg(finalMsg) || partialThinking;
			const cleaned = cleanComposedProse(fullText);
			if ((!streamErrored || benignRequiredToolErr) && cleaned && (!timedOut || cleaned.length >= 200)) {
				if (benignRequiredToolErr) {
					console.warn(
						`[stage-composer:${opts.mode}] accepted_plain_prose_despite_required_tool_err model=${diagModelTag} attempt=${attempt + 1}/${WRITER_MAX_RETRIES + 1} elapsedMs=${Date.now() - attemptStartedAt} chars=${cleaned.length}`,
					);
				}
				if (!emittedTextDelta && opts.onTextDelta) {
					opts.onTextDelta(cleaned);
				}
				rawProse = cleaned;
				rawThinking = fullThinking;
				finalOutMsg =
					benignRequiredToolErr && finalMsg
						? { ...finalMsg, stopReason: "stop", errorMessage: undefined }
						: finalMsg;
				break;
			}
			lastError = timedOut
				? en
					? `Stream idle timeout (${Math.round((sawContent ? streamIdleMs : firstEventMs) / 1000)}s)`
					: `子代理流式等待超时（${Math.round((sawContent ? streamIdleMs : firstEventMs) / 1000)}s）`
				: finalMsg?.errorMessage ||
					(streamErrored
						? en
							? "Composer stream terminated with error"
							: "子代理流式输出中途出错"
						: en
							? "Composer returned empty prose"
							: "子代理模型返回空正文");
			console.warn(
				`[stage-composer:${opts.mode}] attempt_failed model=${diagModelTag} attempt=${attempt + 1}/${WRITER_MAX_RETRIES + 1} elapsedMs=${Date.now() - attemptStartedAt} timedOut=${timedOut} stop=${finalMsg?.stopReason ?? "none"} rawStop=${String((finalMsg as { rawStopReason?: unknown } | null)?.rawStopReason ?? "")} text=${partialText.length} delivery=${partialDeliveryText.length} thinking=${fullThinking.length} tools=[${summarizeToolCallsForDiag(finalMsg)}] err=${lastError.replace(/\s+/g, " ").slice(0, 220)}`,
			);
		} catch (err) {
			if (opts.signal?.aborted) {
				const abortReason = formatSignalAbortReason(opts.signal);
				const abortedText = partialDeliveryText || partialText || extractProseFromAssistantMsg(finalMsg);
				const abortedThinking = partialThinking || extractThinkingFromAssistantMsg(finalMsg);
				console.warn(
					`[stage-composer:${opts.mode}] aborted model=${diagModelTag} attempt=${attempt + 1}/${WRITER_MAX_RETRIES + 1} phase=catch elapsedMs=${Date.now() - attemptStartedAt} reason=${abortReason || "unspecified"} partialText=${partialText.length} partialDelivery=${partialDeliveryText.length} partialThinking=${partialThinking.length} err=${(err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 160)}`,
				);
				return {
					prose: cleanComposedProse(abortedText),
					thinking: abortedThinking,
					finalMessage: finalMsg,
					aborted: true,
					...(abortReason ? { abortReason } : {}),
				};
			}
			lastError = err instanceof Error ? err.message : String(err);
			console.warn(
				`[stage-composer:${opts.mode}] attempt_threw model=${diagModelTag} attempt=${attempt + 1}/${WRITER_MAX_RETRIES + 1} elapsedMs=${Date.now() - attemptStartedAt} err=${lastError.replace(/\s+/g, " ").slice(0, 220)}`,
			);
		} finally {
			opts.signal?.removeEventListener("abort", onAbort);
		}

		if (attempt < WRITER_MAX_RETRIES) {
			if (emittedTextDelta) opts.onStreamReset?.();
			opts.onActivity?.(
				t("执笔重试 {attempt}/{max}：{err}", {
					attempt: attempt + 1,
					max: WRITER_MAX_RETRIES,
					err: lastError.slice(0, 80),
				}),
			);
			const delayMs = 1500 * (attempt + 1);
			await new Promise<void>((resolve) => {
				if (opts.signal?.aborted) {
					resolve();
					return;
				}
				const onRetryAbort = () => {
					clearTimeout(timer);
					resolve();
				};
				const timer = setTimeout(() => {
					opts.signal?.removeEventListener("abort", onRetryAbort);
					resolve();
				}, delayMs);
				opts.signal?.addEventListener("abort", onRetryAbort, { once: true });
			});
			if (opts.signal?.aborted) {
				const abortReason = formatSignalAbortReason(opts.signal);
				console.warn(
					`[stage-composer:${opts.mode}] aborted model=${diagModelTag} attempt=${attempt + 1}/${WRITER_MAX_RETRIES + 1} phase=retry_sleep elapsedMs=${Date.now() - attemptStartedAt} reason=${abortReason || "unspecified"} finalStop=${finalMsg?.stopReason ?? "none"}`,
				);
				return {
					prose: "",
					thinking: "",
					finalMessage: finalMsg,
					aborted: true,
					...(abortReason ? { abortReason } : {}),
				};
			}
		}
	}

	return {
		prose: rawProse,
		thinking: rawThinking,
		finalMessage: finalOutMsg,
		...(rawProse ? {} : { error: lastError }),
	};
}

/**
 * 执行一次脱壳执笔子调用并直接落盘 `story/*.md`（写作模式）。
 */
export async function runChapterWriter(opts: RunChapterWriterOptions): Promise<RunChapterWriterResult> {
	const en = getUiLocale() === "en";
	const rawPath = typeof opts.input.path === "string" ? opts.input.path : "";
	const instruction = typeof opts.input.instruction === "string" ? opts.input.instruction.trim() : "";
	if (!instruction) {
		return {
			text: en ? "story_compose requires a non-empty `instruction` describing what to write." : "story_compose 需要非空的 `instruction` 说明本章写作要求。",
			isError: true,
		};
	}

	const resolved = resolveChapterTargetPath(opts.storyDir, opts.workspaceDir, rawPath);
	if (!resolved.ok) {
		return { text: resolved.error, isError: true };
	}
	const { target } = resolved;

	const rawPrevCount =
		typeof opts.input.prev_chapters === "number" && Number.isFinite(opts.input.prev_chapters)
			? opts.input.prev_chapters
			: DEFAULT_PREV_CHAPTERS;
	const prevChapters = collectPrecedingChapters(opts.storyDir, target.filename, rawPrevCount);
	const skipAbs = new Set<string>([target.absPath, ...prevChapters.map((d) => d.absPath)]);
	for (const e of opts.constantLore ?? []) {
		if (e.sourceFile) skipAbs.add(resolve(opts.workspaceDir, e.sourceFile));
	}

	const {
		includeDocs,
		sharedLoreFiles,
		sharedNoteFiles,
		sharedStoryDocs,
		discussionConsensus,
		styleDocs,
		skippedDocs,
		loadedSkills,
		loadedSkillRefs,
		missingSkills,
	} = loadComposerInputs({
		input: opts.input,
		mode: "writing",
		workspaceDir: opts.workspaceDir,
		branch: opts.branch,
		skipAbs,
		getSkill: opts.getSkill,
	});

	const { systemPrompt, systemBlocks, messages: writerTurns } = buildChapterWriterPrompt({
		mode: "writing",
		targetFilename: target.filename,
		instruction,
		card: opts.card,
		constantLore: opts.constantLore,
		userRules: opts.userRules,
		customGlobalRules: opts.customGlobalRules,
		writerRules: opts.writerRules,
		macro: opts.macro,
		...(opts.userPersona ? { userPersona: opts.userPersona } : {}),
		...(opts.explicitPersona ? { explicitPersona: opts.explicitPersona } : {}),
		state: opts.state,
		rosterIndex: opts.rosterIndex,
		summary: opts.summary,
		wordRange: opts.wordRange,
		prevChapters,
		sharedStoryDocs,
		discussionConsensus,
		includeDocs,
		styleDocs,
		skills: loadedSkills,
		skillRefs: loadedSkillRefs,
	});

	const modelTag = opts.writerLabel
		? `${opts.model.provider ? `${opts.model.provider}/` : ""}${opts.writerLabel}`
		: `${opts.model.provider ? `${opts.model.provider}/` : ""}${opts.model.id}`;
	const totalRefCount = includeDocs.length + sharedStoryDocs.length + styleDocs.length + loadedSkillRefs.length;

	opts.onActivity?.(
		opts.writerLabel
			? t("脱壳执笔「{file}」（模型 {model} · 前章 {prev} · 参考 {docs}）…", {
					file: target.filename,
					model: modelTag,
					prev: prevChapters.length,
					docs: totalRefCount,
				})
			: t("脱壳执笔「{file}」（参考前章 {prev} 篇 · 资料 {docs} 份）…", {
					file: target.filename,
					prev: prevChapters.length,
					docs: totalRefCount,
				}),
	);

	const exec = await executeCleanComposerStream({
		mode: "writing",
		systemPrompt,
		systemBlocks,
		turns: writerTurns,
		model: opts.model,
		auth: opts.auth,
		thinkingLevel: opts.thinkingLevel,
		rawStreamFn: opts.rawStreamFn,
		relayPolicy: opts.relayPolicy,
		turnShieldSeed: opts.turnShieldSeed,
		currentTurnUserText: opts.lastUserText ?? instruction,
		samplers: opts.samplers,
		auditMeta: {
			sharedLoreFiles,
			sharedNoteFiles,
			sharedStoryFiles: sharedStoryDocs.map((d) => d.relPath),
			attachedSkills: [...loadedSkills.map((s) => s.name), ...loadedSkillRefs.map((r) => r.label)],
			discussionTurns: discussionConsensus.length,
			prevStoryCount: prevChapters.length,
			customGlobalRulesChars: opts.customGlobalRules?.trim().length ?? 0,
			writerRulesChars: opts.writerRules?.trim().length ?? 0,
		},
		onAuditPayload: opts.onAuditPayload,
		onActivity: opts.onActivity,
		onRecoveryActivity: opts.onRecoveryActivity,
		progressLabelFile: target.filename,
		signal: opts.signal,
		timeouts: opts.timeouts,
	});

	if (exec.aborted) {
		return { text: en ? "Chapter composition aborted by user." : "用户已中止本章执笔。", isError: true };
	}

	const rawProse = exec.prose;
	const lastError = exec.error ?? "";

	if (!rawProse) {
		return {
			text: en
				? `Clean chapter writer failed for "${target.relToWorkspace}": ${lastError}. If this appears to be an upstream plain-text output refusal, you may fall back to writing the chapter via the native \`write\` tool.`
				: `脱壳执笔写入「${target.relToWorkspace}」失败：${lastError}。若判断为上游对纯文本输出流触发审核拦截，可改用原生 \`write\` 工具直接写入 \`story/\` 兜底。`,
			isError: true,
		};
	}

	try {
		mkdirSync(dirname(target.absPath), { recursive: true });
		writeFileSync(target.absPath, `${rawProse}\n`, "utf8");
	} catch (err) {
		return {
			text: en
				? `Failed to save composed chapter to "${target.relToWorkspace}": ${err instanceof Error ? err.message : String(err)}`
				: `保存执笔成稿到「${target.relToWorkspace}」失败：${err instanceof Error ? err.message : String(err)}`,
			isError: true,
		};
	}

	const chars = rawProse.length;
	const bytes = Buffer.byteLength(`${rawProse}\n`, "utf8");
	const headPreview = rawProse.slice(0, 260);
	const tailPreview = rawProse.length > 520 ? rawProse.slice(-260) : "";

	opts.onActivity?.(
		t("执笔完成「{file}」 · {chars} 字已落盘", {
			file: target.filename,
			chars,
		}),
	);

	const metaLines: string[] = [
		en
			? `Composed and saved ${target.relToWorkspace} (${chars} chars, ${bytes} UTF-8 bytes${target.existed ? ", overwritten" : ", created"}; model: ${modelTag}).`
			: `已通过纯净执笔通道撰写并落盘 ${target.relToWorkspace}（${chars} 字，${bytes} UTF-8 字节，${target.existed ? "已覆盖" : "新建"}；执笔模型：${modelTag}）。`,
	];
	if (prevChapters.length > 0) {
		metaLines.push(
			en
				? `Preceding chapters fed: ${prevChapters.map((d) => d.label).join(", ")}`
				: `自动带入前章：${prevChapters.map((d) => d.label).join("、")}`,
		);
	}
	if (includeDocs.length > 0) {
		metaLines.push(
			en
				? `Reference/note files fed: ${includeDocs.map((d) => d.relPath).join(", ")}`
				: `载入笔记与设定：${includeDocs.map((d) => d.relPath).join("、")}`,
		);
	}
	if (styleDocs.length > 0 || loadedSkillRefs.length > 0) {
		const styleNames = [...styleDocs.map((d) => d.relPath), ...loadedSkillRefs.map((r) => r.label)];
		metaLines.push(
			en
				? `Style references fed verbatim: ${styleNames.join(", ")}`
				: `临笔参考原文：${styleNames.join("、")}`,
		);
	}
	if (loadedSkills.length > 0) {
		metaLines.push(
			en
				? `Craft skills attached: ${loadedSkills.map((s) => s.name).join(", ")}`
				: `临笔技法技能：${loadedSkills.map((s) => s.name).join("、")}`,
		);
	}
	if (skippedDocs.length > 0) {
		metaLines.push(
			en
				? `Skipped files: ${skippedDocs.map((s) => `${s.path} (${s.reason})`).join(", ")}`
				: `已跳过文件：${skippedDocs.map((s) => `${s.path}（${s.reason}）`).join("、")}`,
		);
	}
	if (missingSkills.length > 0) {
		metaLines.push(
			en
				? `Unresolved include_skills: ${missingSkills.join(", ")}`
				: `未找到的技能/参考项：${missingSkills.join("、")}`,
		);
	}
	metaLines.push("");
	metaLines.push(en ? "--- Opening excerpt ---" : "—— 开头节选 ——");
	metaLines.push(headPreview);
	if (tailPreview) {
		metaLines.push("");
		metaLines.push(en ? "--- Closing excerpt ---" : "—— 结尾节选 ——");
		metaLines.push(tailPreview);
	}

	return {
		text: metaLines.join("\n"),
		writtenPath: target.relToWorkspace,
		chars,
		bytes,
		prose: rawProse,
		modelUsed: modelTag,
	};
}

export interface RunStagePerformOptions {
	input: Record<string, unknown>;
	workspaceDir?: string;
	model: StageModelLike;
	actorLabel?: string;
	auth: { apiKey?: string; headers?: Record<string, string | null> };
	thinkingLevel?: string;
	rawStreamFn: StageStreamFn;
	relayPolicy?: RelayPolicyConfig;
	/** 同轮共享的防路由混淆种子（与主 Agent 保持一致） */
	turnShieldSeed?: number;
	samplers?: RpConfig["samplers"];
	card?: CharacterCard;
	/** 与主 Agent 100% 同源的生效蓝灯世界书（已经过统一协议过滤） */
	constantLore?: LorebookEntry[];
	userRules?: UserRules;
	/** 用户在全局 SYSTEM/APPEND_SYSTEM 中手加或改写的非默认条款 */
	customGlobalRules?: string;
	/** 节点 3（动笔写正文）扮演模式执笔规则（来自 RP_WRITER.md） */
	writerRules?: string;
	macro: MacroContext;
	userPersona?: string;
	/** 写作模式下仅当本工作区显式绑定了用户角色时透传（与主循环完全同源，未绑定则为空） */
	explicitPersona?: { name: string; persona: string };
	state?: WorldState;
	panelIndex?: string;
	rosterIndex?: string;
	summary?: string;
	wordRange?: { min?: number; max?: number };
	directorNote?: string;
	lastUserText: string;
	/** 全部未压缩剧情前文（绝不写死 6 拍截断，仅在超 120K 极端上限时从最老处兜底） */
	prevBeats: ReadonlyArray<{ role: "user" | "assistant"; text: string }>;
	/** 当前会话分支（供共享视角投影器自动提取主 Agent 刚读的设定与刚写的演前笔记） */
	branch?: ReadonlyArray<BranchEntryLike>;
	/** 重 roll 期间额外禁止共享视角回流的绝对路径（如正在被替换的旧变体 story 文件与旧笔记） */
	excludeAbsFiles?: ReadonlySet<string>;
	getSkill?: (name: string, file?: string) => string | undefined;
	onTextDelta?: (delta: string) => void;
	onThinkingDelta?: (delta: string) => void;
	onStreamReset?: () => void;
	onActivity?: (detail: string) => void;
	/** 拦截/降级恢复专项回调（便于调用方落盘日志与会话详情，未提供时回退到 onActivity + console.warn） */
	onRecoveryActivity?: (detail: string) => void;
	/** 真实发包审计回调（可同时通过 LIYUAN_COMPOSER_AUDIT_FILE 环境变量落盘 JSONL） */
	onAuditPayload?: (audit: ComposerPayloadAudit) => void;
	signal?: AbortSignal;
	timeouts?: { firstEventMs?: number; streamIdleMs?: number };
}

export interface RunStagePerformResult {
	text: string;
	isError?: boolean;
	aborted?: boolean;
	abortReason?: string;
	prose?: string;
	thinking?: string;
	finalMessage?: AssistantMsgLike | null;
	modelUsed?: string;
}

/**
 * 保留全部未压缩扮演前文（遵循既有 recap/压缩窗口，禁止私自写死 slice(-6) 硬截断）；
 * 仅在极端超长（>120,000 字）未压缩分支时从最旧处按安全上限兜底裁剪。
 */
export function collectUncompressedRoleplayBeats(
	beats: ReadonlyArray<{ role: "user" | "assistant"; text: string }> | undefined,
	maxChars = DEFAULT_MAX_STORY_WINDOW_CHARS,
): Array<{ role: "user" | "assistant"; text: string }> {
	if (!Array.isArray(beats) || beats.length === 0) return [];
	return clipTrailingStoryWindow(
		beats,
		(b) => b.text,
		(b, text) => ({ role: b.role, text }),
		maxChars,
		4_000,
	);
}

/**
 * 执行一次扮演脱壳纯文本子调用（与 `runChapterWriter` 共用 100% 同一套共享视角脱壳内核，实时流式推送到主对话区）。
 */
export async function runStagePerform(opts: RunStagePerformOptions): Promise<RunStagePerformResult> {
	const en = getUiLocale() === "en";
	const instruction = typeof opts.input.instruction === "string" ? opts.input.instruction.trim() : "";

	const skipAbs = new Set<string>();
	if (opts.excludeAbsFiles) {
		for (const p of opts.excludeAbsFiles) skipAbs.add(resolve(p));
	}
	if (opts.workspaceDir) {
		for (const e of opts.constantLore ?? []) {
			if (e.sourceFile) skipAbs.add(resolve(opts.workspaceDir, e.sourceFile));
		}
	}
	const {
		includeDocs,
		sharedLoreFiles,
		sharedNoteFiles,
		sharedStoryDocs,
		discussionConsensus,
		styleDocs,
		skippedDocs,
		loadedSkills,
		loadedSkillRefs,
		missingSkills,
	} = loadComposerInputs({
		input: opts.input,
		mode: "roleplay",
		workspaceDir: opts.workspaceDir,
		branch: opts.branch,
		skipAbs,
		getSkill: opts.getSkill,
	});

	const uncompressedBeats = collectUncompressedRoleplayBeats(opts.prevBeats);
	const { systemPrompt, systemBlocks, messages: actorTurns } = buildChapterWriterPrompt({
		mode: "roleplay",
		instruction,
		card: opts.card,
		constantLore: opts.constantLore,
		userRules: opts.userRules,
		customGlobalRules: opts.customGlobalRules,
		writerRules: opts.writerRules,
		macro: opts.macro,
		userPersona: opts.userPersona,
		state: opts.state,
		panelIndex: opts.panelIndex,
		rosterIndex: opts.rosterIndex,
		summary: opts.summary,
		wordRange: opts.wordRange,
		directorNote: opts.directorNote,
		lastUserText: opts.lastUserText,
		prevChapters: [],
		prevBeats: uncompressedBeats,
		sharedStoryDocs,
		discussionConsensus,
		includeDocs,
		styleDocs,
		skills: loadedSkills,
		skillRefs: loadedSkillRefs,
	});

	const modelTag = opts.actorLabel
		? `${opts.model.provider ? `${opts.model.provider}/` : ""}${opts.actorLabel}`
		: `${opts.model.provider ? `${opts.model.provider}/` : ""}${opts.model.id}`;
	const totalRefCount = includeDocs.length + sharedStoryDocs.length + styleDocs.length + loadedSkillRefs.length + loadedSkills.length;

	opts.onActivity?.(
		opts.actorLabel
			? t("台前脱壳演出（模型 {model} · 参考 {docs} 份）…", { model: modelTag, docs: totalRefCount })
			: t("台前脱壳演出（参考 {docs} 份）…", { docs: totalRefCount }),
	);

	const exec = await executeCleanComposerStream({
		mode: "roleplay",
		systemPrompt,
		systemBlocks,
		turns: actorTurns,
		model: opts.model,
		auth: opts.auth,
		thinkingLevel: opts.thinkingLevel,
		rawStreamFn: opts.rawStreamFn,
		relayPolicy: opts.relayPolicy,
		turnShieldSeed: opts.turnShieldSeed,
		currentTurnUserText: opts.lastUserText,
		samplers: opts.samplers,
		auditMeta: {
			sharedLoreFiles,
			sharedNoteFiles,
			sharedStoryFiles: sharedStoryDocs.map((d) => d.relPath),
			attachedSkills: [...loadedSkills.map((s) => s.name), ...loadedSkillRefs.map((r) => r.label)],
			discussionTurns: discussionConsensus.length,
			prevStoryCount: uncompressedBeats.length,
			customGlobalRulesChars: opts.customGlobalRules?.trim().length ?? 0,
			writerRulesChars: opts.writerRules?.trim().length ?? 0,
		},
		onAuditPayload: opts.onAuditPayload,
		onActivity: opts.onActivity,
		onRecoveryActivity: opts.onRecoveryActivity,
		onTextDelta: opts.onTextDelta,
		onThinkingDelta: opts.onThinkingDelta,
		onStreamReset: opts.onStreamReset,
		signal: opts.signal,
		timeouts: opts.timeouts,
	});

	if (exec.aborted) {
		return {
			text: en ? "Stage performance aborted by user." : "用户已中止本拍演出。",
			isError: true,
			aborted: true,
			...(exec.abortReason ? { abortReason: exec.abortReason } : {}),
			...(exec.prose ? { prose: exec.prose } : {}),
			...(exec.thinking ? { thinking: exec.thinking } : {}),
			finalMessage: exec.finalMessage,
			modelUsed: modelTag,
		};
	}

	if (!exec.prose) {
		return {
			text: en
				? `Clean stage performer failed: ${exec.error ?? "empty prose"}.`
				: `脱壳纯文本演出失败：${exec.error ?? "返回空正文"}。`,
			isError: true,
			modelUsed: modelTag,
		};
	}

	const headPreview = exec.prose.slice(0, 220);
	const tailPreview = exec.prose.length > 440 ? exec.prose.slice(-220) : "";
	const receiptLines: string[] = [
		en
			? `Performed beat via clean prose channel (${exec.prose.length} chars; model: ${modelTag}).`
			: `已通过纯净执笔通道完成本拍演出（${exec.prose.length} 字；模型：${modelTag}）。`,
	];
	if (includeDocs.length > 0) {
		receiptLines.push(
			en
				? `Lore/notes fed: ${includeDocs.map((d) => d.relPath).join(", ")}`
				: `载入设定与笔记：${includeDocs.map((d) => d.relPath).join("、")}`,
		);
	}
	if (skippedDocs.length > 0) {
		receiptLines.push(
			en
				? `Skipped files: ${skippedDocs.map((s) => `${s.path} (${s.reason})`).join(", ")}`
				: `已跳过文件：${skippedDocs.map((s) => `${s.path}（${s.reason}）`).join("、")}`,
		);
	}
	if (missingSkills.length > 0) {
		receiptLines.push(
			en
				? `Unresolved include_skills: ${missingSkills.join(", ")}`
				: `未找到的技能/参考项：${missingSkills.join("、")}`,
		);
	}
	receiptLines.push("", en ? "--- Excerpt ---" : "—— 正文节选 ——", headPreview);
	if (tailPreview) receiptLines.push("…", tailPreview);

	return {
		text: receiptLines.join("\n"),
		prose: exec.prose,
		...(exec.thinking ? { thinking: exec.thinking } : {}),
		finalMessage: exec.finalMessage,
		modelUsed: modelTag,
	};
}
