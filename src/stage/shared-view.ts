/**
 * 共享主 Agent 视角投影器 + 极简工具交稿流式解码器 + 真实发包审计快照。
 *
 * 设计契约（docs/PLAN-SHARED-VIEW-COMPOSER.md）：
 * - 动笔那一跳（写作 `story_compose` / 扮演 `stage_perform`）必须共享主 Agent 的完整视角：
 *   1. 完整未压缩前文与状态（绝不私自硬截断成 6 条或 1 章）；
 *   2. 完整用户意图上下文（写作含去噪后的真实人话讨论共识，扮演含完整玩家原话与导演备注）；
 *   3. 主 Agent 本轮及近期 `read` 进视野的有效 `lore/` / `memory/` / 早期 `story/` 自动脱壳共享；
 *   4. 主 Agent 本轮落盘的 `memory/notes/` 或 `memory/rp-notes/` 推演笔记自动共享；
 * - 同时严格剥离工程外壳（24 个工程工具、默认工程手册、`ls`/`find`/`grep`/`update_plan`/报错重试/谋局技能原文）。
 *
 * 纯函数实现，零模块级可变状态，完整可单测。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, relative, resolve } from "node:path";
import { CONVERSATION_PROCESS_TYPE, contextText } from "../conversation-mode.ts";
import { insidePath } from "../paths.ts";
import { detectProtocol } from "../protocol-detect.ts";
import { isLoreFileDisabled, parseLoreMarkdown } from "../workspace-lore.ts";
import { WS_META_DIR } from "../workspace-types.ts";
import type { BranchEntryLike } from "./assemble.ts";
import { DISCUSSION_SUMMARY_TYPE } from "./discussion.ts";

/** 动笔通道专用极简交稿工具名（仅当 toolOutputMode=on 或 auto 遇输出侧审查降级时挂载，零 24 个工程工具） */
export const PROSE_DELIVERY_TOOL_NAME = "deliver_prose";

/** 极简交稿工具定义（单字段 <160 字符，用于绕过纯文本输出侧审查） */
export const PROSE_DELIVERY_TOOL_DEF = {
	name: PROSE_DELIVERY_TOOL_NAME,
	description: "Deliver the complete story prose in the `content` parameter.",
	parameters: {
		type: "object",
		properties: {
			content: {
				type: "string",
				description: "Complete story prose without commentary or code fences.",
			},
		},
		required: ["content"],
	},
} as const;

export interface SharedViewDoc {
	label: string;
	relPath: string;
	absPath: string;
	content: string;
	source: "auto-read" | "auto-note" | "auto-story" | "explicit";
}

export interface DiscussionTurnLite {
	role: "user" | "assistant";
	text: string;
}

export interface ExtractedSharedAgentView {
	/** 主 Agent 近期/本轮 read 进视野的有效设定与记忆文档（不含推演笔记、不含冲突 XML 协议文件） */
	sharedLoreDocs: SharedViewDoc[];
	/** 主 Agent 本轮写入/读取的推演笔记（memory/notes/ 或 memory/rp-notes/） */
	sharedNoteDocs: SharedViewDoc[];
	/** 写作模式主 Agent 本轮额外翻阅过的早期 story/*.md 伏笔章 */
	sharedStoryDocs: SharedViewDoc[];
	/** 写作模式未压缩讨论区里去噪后的用户/主 Agent 真实对话共识 */
	discussionConsensus: DiscussionTurnLite[];
}

export interface ComposerPayloadAudit {
	mode: "writing" | "roleplay";
	model: string;
	protocol: string;
	toolNames: string[];
	forcedToolChoice?: string;
	shieldMode: string;
	contextPackMode: string;
	toolOutputMode: string;
	usedDeliveryTool: boolean;
	systemBlocks: string[];
	systemChars: number;
	messageCount: number;
	messageRoles: string[];
	totalMessageChars: number;
	sharedLoreFiles: string[];
	sharedNoteFiles: string[];
	sharedStoryFiles: string[];
	attachedSkills: string[];
	discussionTurns: number;
	prevStoryCount: number;
	customGlobalRulesChars: number;
	/** 节点 3（动笔写正文）生效的执笔规则字符数 */
	writerRulesChars?: number;
}

const DEFAULT_MAX_SHARED_LORE_FILE_CHARS = 18_000;
const DEFAULT_MAX_SHARED_LORE_TOTAL_CHARS = 48_000;
const DEFAULT_MAX_SHARED_NOTE_CHARS = 16_000;
const DEFAULT_MAX_SHARED_STORY_CHARS = 24_000;
const DEFAULT_MAX_DISCUSSION_CHARS = 10_000;

/** 谋局/工程类技能名：供主 Agent 消化落笔记或处理工作区，绝不原件灌进动笔那一跳 */
const PLANNING_ONLY_SKILL_NAMES = new Set([
	"scene-character-analysis",
	"rp-scene-analysis",
	"rp-scene-analysis-user",
	"liyuan-guide",
	"card-authoring",
]);

export function isPlanningOnlySkill(name: string): boolean {
	return PLANNING_ONLY_SKILL_NAMES.has(name.trim().toLowerCase());
}

/** 判断相对路径是否属于水下推演笔记目录（`memory/notes/...` 或 `memory/rp-notes/...`） */
export function isNoteRelPath(relPath: string): boolean {
	const norm = relPath.trim().replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
	return norm.startsWith("memory/notes/") || norm.startsWith("memory/rp-notes/");
}

function isProtectedInternalRel(rel: string): boolean {
	const seg0 = rel.split("/")[0]?.toLowerCase() ?? "";
	return seg0 === WS_META_DIR.toLowerCase() || seg0 === "ui" || seg0 === "scripts" || seg0 === "preset";
}

function isIrrelevantAutoReadRel(rel: string): boolean {
	const low = rel.toLowerCase();
	if (low === "card.json" || low === "agents.md" || low === "append_system.md") return true;
	if (low.startsWith("greetings/")) return true;
	if (low.startsWith("panels/")) return true;
	if (low.startsWith("skills/")) return true;
	return false;
}

function resolveWorkspaceReadableFile(
	workspaceDir: string,
	rawPath: string,
): { absPath: string; relPath: string } | null {
	const cleaned = rawPath.trim().replace(/^@+/, "");
	if (!cleaned) return null;
	const wsRoot = resolve(workspaceDir);
	const absPath = resolve(wsRoot, cleaned);
	if (!insidePath(wsRoot, absPath) || absPath === wsRoot) return null;
	const relPath = relative(wsRoot, absPath).replace(/\\/g, "/");
	if (!relPath || relPath.startsWith("..") || isProtectedInternalRel(relPath)) return null;
	if (!existsSync(absPath)) return null;
	try {
		if (!statSync(absPath).isFile()) return null;
	} catch {
		return null;
	}
	return { absPath, relPath };
}

function readCleanWorkspaceDoc(
	absPath: string,
	relPath: string,
	maxChars: number,
): string | null {
	try {
		const rawFile = readFileSync(absPath, "utf8").trim();
		if (!rawFile) return null;
		const lowRel = relPath.toLowerCase();
		let body = rawFile;
		if (lowRel.startsWith("lore/") && lowRel.endsWith(".md")) {
			if (isLoreFileDisabled(absPath, rawFile)) return null;
			const parsed = parseLoreMarkdown(rawFile, relPath);
			body = parsed.content.trim();
			if (!body) return null;
		}
		// 与 chapter-writer 同口径：greetings/ 与 story/ 仅剥尾部 MVU/SP 协议块保留正文，lore/ 维持整条协议过滤
		if (lowRel.startsWith("story/") || lowRel.startsWith("greetings/")) {
			body = body
				.replace(/<tableEdit\b[^>]*>[\s\S]*?<\/tableEdit>/gi, "")
				.replace(/<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable>/gi, "")
				.trim();
			if (!body) return null;
		} else if (detectProtocol(body, basename(relPath)).family !== null) {
			return null;
		}
		return body.length > maxChars ? `${body.slice(0, maxChars)}\n……（后略）` : body;
	} catch {
		return null;
	}
}

function latestDiscussionSlice(branch: ReadonlyArray<BranchEntryLike>): ReadonlyArray<BranchEntryLike> {
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i] as { id?: string; type?: string; customType?: string; data?: { firstKeptEntryId?: string } };
		if (e?.type === "custom" && e.customType === DISCUSSION_SUMMARY_TYPE && typeof e.data?.firstKeptEntryId === "string") {
			const idx = branch.findIndex((x) => x.id === e.data!.firstKeptEntryId);
			return branch.slice(idx >= 0 ? idx : i + 1);
		}
	}
	return branch;
}

interface BranchProcessMsg {
	role?: string;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	details?: Record<string, unknown>;
}

/**
 * 从主 Agent 当前会话分支自动投影「共享视角」：
 * - 扫描未压缩分支中近期（尤其是本轮）成功 `read` 的 `lore/`、`memory/`、`profile/`、`story/` 路径；
 * - 扫描本轮 `write`/`edit` 落盘的 `memory/notes/` 或 `memory/rp-notes/` 推演笔记；
 * - 写作模式下同时抽取去噪后的真实人话讨论记录，确保用户聊过的要求和修改共识完整进入动笔那一跳。
 */
export function extractSharedAgentView(opts: {
	workspaceDir: string;
	branch: ReadonlyArray<BranchEntryLike>;
	mode: "writing" | "roleplay";
	/** 需跳过的绝对路径集合（如目标写作章、已自动附带的前章） */
	skipAbs?: ReadonlySet<string>;
	/** 限定自动提取的有效历史范围：仅取最近 N 个用户轮内读过的设定，默认本轮+前 2 轮 */
	maxLookbackUserTurns?: number;
}): ExtractedSharedAgentView {
	const live = latestDiscussionSlice(opts.branch);
	const skipAbs = opts.skipAbs ?? new Set<string>();
	const maxLookback = Math.max(1, opts.maxLookbackUserTurns ?? 3);

	// 定位最近 maxLookback 个真实用户轮起点，及当前最后一轮起点
	const userIndices: number[] = [];
	for (let i = 0; i < live.length; i++) {
		const e = live[i] as { type?: string; message?: BranchProcessMsg };
		if (e?.type === "message" && e.message?.role === "user") {
			userIndices.push(i);
		}
	}
	const currentTurnStart = userIndices.length > 0 ? userIndices[userIndices.length - 1]! : 0;
	const lookbackStart =
		userIndices.length >= maxLookback ? userIndices[userIndices.length - maxLookback]! : 0;

	// 建立 toolCallId → { name, path, isCurrentTurn } 映射
	const callById = new Map<string, { name: string; path: string; isCurrentTurn: boolean }>();
	const readOrder: Array<{ absPath: string; relPath: string; isCurrentTurn: boolean }> = [];
	const noteOrder: Array<{ absPath: string; relPath: string; isCurrentTurn: boolean; fromWrite: boolean }> = [];
	const storyOrder: Array<{ absPath: string; relPath: string }> = [];

	for (let i = lookbackStart; i < live.length; i++) {
		const e = live[i] as {
			type?: string;
			customType?: string;
			data?: { mode?: string; message?: BranchProcessMsg };
		};
		if (e?.type !== "custom" || e.customType !== CONVERSATION_PROCESS_TYPE) continue;
		const msg = e.data?.message;
		if (!msg) continue;
		const isCurrentTurn = i >= currentTurnStart;

		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const part of msg.content as Array<{ type?: string; id?: string; name?: string; arguments?: Record<string, unknown> }>) {
				if (part?.type !== "toolCall" || typeof part.id !== "string" || typeof part.name !== "string") continue;
				const rawPath =
					typeof part.arguments?.path === "string"
						? part.arguments.path
						: typeof part.arguments?.file_path === "string"
							? part.arguments.file_path
							: "";
				if (rawPath && (part.name === "read" || part.name === "write" || part.name === "edit")) {
					callById.set(part.id, { name: part.name, path: rawPath, isCurrentTurn });
				}
			}
		} else if (msg.role === "toolResult" && !msg.isError && typeof msg.toolCallId === "string") {
			const info = callById.get(msg.toolCallId);
			if (!info) continue;
			const resolved = resolveWorkspaceReadableFile(opts.workspaceDir, info.path);
			if (!resolved || skipAbs.has(resolved.absPath)) continue;
			const lowRel = resolved.relPath.toLowerCase();
			const isCurrentMemoryNoteWrite =
				info.isCurrentTurn &&
				(info.name === "write" || info.name === "edit") &&
				lowRel.startsWith("memory/") &&
				lowRel !== "memory/memory.md" &&
				!lowRel.endsWith(".jsonl");

			if (isNoteRelPath(resolved.relPath) || isCurrentMemoryNoteWrite) {
				if (info.isCurrentTurn) {
					noteOrder.push({
						absPath: resolved.absPath,
						relPath: resolved.relPath,
						isCurrentTurn: true,
						fromWrite: info.name === "write" || info.name === "edit",
					});
				}
				continue;
			}
			if (info.name !== "read") continue;
			if (isIrrelevantAutoReadRel(resolved.relPath)) continue;

			if (lowRel.startsWith("story/")) {
				if (info.isCurrentTurn) {
					storyOrder.push({ absPath: resolved.absPath, relPath: resolved.relPath });
				}
				continue;
			}
			// lore/、profile/、memory/（非推演笔记，如大纲、伏笔台账、人物表）自动纳入共享设定池
			if (lowRel.startsWith("lore/") || lowRel.startsWith("profile/") || lowRel.startsWith("memory/")) {
				readOrder.push({ absPath: resolved.absPath, relPath: resolved.relPath, isCurrentTurn: info.isCurrentTurn });
			}
		}
	}

	// 去重并优先保留本轮刚读/刚写的最新版本（按最新访问倒序定预算，再恢复阅读正序）
	const sharedNoteDocs: SharedViewDoc[] = [];
	const seenNoteAbs = new Set<string>();
	let noteBudget = DEFAULT_MAX_SHARED_NOTE_CHARS;
	// 本轮写过的笔记优先于仅读过的旧笔记
	const sortedNotes = [...noteOrder].sort((a, b) => Number(b.fromWrite) - Number(a.fromWrite));
	for (const item of sortedNotes) {
		if (seenNoteAbs.has(item.absPath) || noteBudget <= 0) continue;
		seenNoteAbs.add(item.absPath);
		const content = readCleanWorkspaceDoc(item.absPath, item.relPath, Math.min(noteBudget, DEFAULT_MAX_SHARED_NOTE_CHARS));
		if (!content) continue;
		noteBudget -= content.length;
		sharedNoteDocs.push({
			label: item.relPath,
			relPath: item.relPath,
			absPath: item.absPath,
			content,
			source: "auto-note",
		});
	}

	const sharedLoreDocs: SharedViewDoc[] = [];
	const seenLoreAbs = new Set<string>(seenNoteAbs);
	let loreBudget = DEFAULT_MAX_SHARED_LORE_TOTAL_CHARS;
	// 本轮读过的设定优先，其次前几轮读过的设定（保留最新不丢重要背景）
	const prioritizedReads = [
		...readOrder.filter((r) => r.isCurrentTurn),
		...readOrder.filter((r) => !r.isCurrentTurn),
	];
	for (const item of prioritizedReads) {
		if (seenLoreAbs.has(item.absPath) || loreBudget <= 0) continue;
		seenLoreAbs.add(item.absPath);
		const cap = Math.min(DEFAULT_MAX_SHARED_LORE_FILE_CHARS, loreBudget);
		const content = readCleanWorkspaceDoc(item.absPath, item.relPath, cap);
		if (!content) continue;
		loreBudget -= content.length;
		sharedLoreDocs.push({
			label: item.relPath,
			relPath: item.relPath,
			absPath: item.absPath,
			content,
			source: "auto-read",
		});
	}

	const sharedStoryDocs: SharedViewDoc[] = [];
	const seenStoryAbs = new Set<string>([...seenNoteAbs, ...seenLoreAbs]);
	let storyBudget = DEFAULT_MAX_SHARED_STORY_CHARS;
	for (const item of storyOrder) {
		if (seenStoryAbs.has(item.absPath) || storyBudget <= 0) continue;
		seenStoryAbs.add(item.absPath);
		const content = readCleanWorkspaceDoc(item.absPath, item.relPath, Math.min(12_000, storyBudget));
		if (!content) continue;
		storyBudget -= content.length;
		sharedStoryDocs.push({
			label: item.relPath,
			relPath: item.relPath,
			absPath: item.absPath,
			content,
			source: "auto-story",
		});
	}

	// 讨论共识提取：
	// - 写作模式：未压缩讨论区里去噪后的用户/主 Agent 真实人话往来；
	// - 扮演模式：仅提取戏外 OOC 讨论轮（未走 stage_perform 的往来），绝不与 prevBeats 里的戏内拍重复，且排除当前正在进行的最后一拍。
	const discussionConsensus: DiscussionTurnLite[] = [];
	const rawTurns: DiscussionTurnLite[] = [];
	if (opts.mode === "writing") {
		for (const rawEntry of live) {
			const e = rawEntry as { type?: string; message?: BranchProcessMsg };
			if (e?.type !== "message" || !e.message) continue;
			const role = e.message.role;
			if (role !== "user" && role !== "assistant") continue;
			const txt = contextText(e.message.content).trim();
			if (!txt) continue;
			// 剥离过长的系统块回显，仅保留干净人话共识
			const clipped = txt.length > 1_600 ? `${txt.slice(0, 1_600)}…` : txt;
			const prev = rawTurns[rawTurns.length - 1];
			if (prev && prev.role === role) {
				prev.text = `${prev.text}\n${clipped}`;
			} else {
				rawTurns.push({ role, text: clipped });
			}
		}
	} else {
		// 扮演模式按 user 轮切片（只扫描当前轮之前的已完成轮次），筛出戏外 OOC 问答
		const oocEnd = userIndices.length > 0 ? currentTurnStart : live.length;
		let turnStart = -1;
		const flushRoleplayTurn = (startIdx: number, endIdx: number) => {
			if (startIdx < 0 || startIdx >= endIdx) return;
			let usedPerform = false;
			const turnMsgs: DiscussionTurnLite[] = [];
			for (let k = startIdx; k < endIdx; k++) {
				const ent = live[k] as {
					type?: string;
					customType?: string;
					data?: { message?: BranchProcessMsg };
					message?: BranchProcessMsg;
				};
				if (ent?.type === "custom" && ent.customType === CONVERSATION_PROCESS_TYPE) {
					const pm = ent.data?.message;
					if (pm?.role === "assistant" && Array.isArray(pm.content)) {
						for (const part of pm.content as Array<{ type?: string; name?: string }>) {
							if (part?.type === "toolCall" && part.name === "stage_perform") {
								usedPerform = true;
							}
						}
					}
					continue;
				}
				if (ent?.type !== "message" || !ent.message) continue;
				const m = ent.message;
				if (m.details?.liyuanOocReply !== true && (m.details?.liyuanComposedReply === true || typeof m.details?.storyFile === "string")) {
					usedPerform = true;
					continue;
				}
				if (m.role !== "user" && m.role !== "assistant") continue;
				const txt = contextText(m.content).trim();
				if (!txt) continue;
				const clipped = txt.length > 1_600 ? `${txt.slice(0, 1_600)}…` : txt;
				turnMsgs.push({ role: m.role, text: clipped });
			}
			if (usedPerform || turnMsgs.length === 0) return;
			// 必须包含至少一条助手戏外答复才视为已形成的 OOC 讨论共识
			if (!turnMsgs.some((m) => m.role === "assistant")) return;
			for (const tm of turnMsgs) {
				const prev = rawTurns[rawTurns.length - 1];
				if (prev && prev.role === tm.role) prev.text = `${prev.text}\n${tm.text}`;
				else rawTurns.push({ role: tm.role, text: tm.text });
			}
		};
		for (let i = 0; i < oocEnd; i++) {
			const e = live[i] as { type?: string; message?: BranchProcessMsg };
			if (e?.type === "message" && e.message?.role === "user") {
				if (turnStart >= 0) flushRoleplayTurn(turnStart, i);
				turnStart = i;
			}
		}
		if (turnStart >= 0) flushRoleplayTurn(turnStart, oocEnd);
	}
	if (rawTurns.length > 0) {
		// 倒序预算裁剪，优先保留最近对话共识
		let discBudget = DEFAULT_MAX_DISCUSSION_CHARS;
		const kept: DiscussionTurnLite[] = [];
		for (let i = rawTurns.length - 1; i >= 0 && discBudget > 0; i--) {
			const turn = rawTurns[i]!;
			const t = turn.text.length > discBudget ? `…${turn.text.slice(-discBudget)}` : turn.text;
			discBudget -= t.length;
			kept.unshift({ role: turn.role, text: t });
		}
		discussionConsensus.push(...kept);
	}

	return {
		sharedLoreDocs,
		sharedNoteDocs,
		sharedStoryDocs,
		discussionConsensus,
	};
}

/**
 * 轻量流式 JSON 字符串字段提取器：
 * 在接收 `toolcall_delta`（如 `{"content":"第一句\n第二句"}`）时，无需等待整段 JSON 闭合，
 * 逐字符实时解码指定字符串字段的明文增量，供前台流式上屏与落盘（零 JSON 转义字符泄漏）。
 */
export class JsonStringFieldStreamer {
	#fieldName: string;
	#buf = "";
	#scanPos = 0;
	#state: "seeking" | "reading" | "done" = "seeking";
	#escaped = false;
	#unicodeHex: string | null = null;
	#emitted = "";

	constructor(fieldName = "content") {
		this.#fieldName = fieldName;
	}

	/** 喂入一段原始 toolcall JSON 增量，返回本次新解码出的纯文本片段 */
	push(delta: string): string {
		if (!delta || this.#state === "done") return "";
		this.#buf += delta;
		let out = "";

		if (this.#state === "seeking") {
			// 匹配 "<fieldName>"\s*:\s*"
			const keyToken = `"${this.#fieldName}"`;
			let searchFrom = Math.max(0, this.#scanPos - keyToken.length - 8);
			while (true) {
				const idx = this.#buf.indexOf(keyToken, searchFrom);
				if (idx < 0) {
					this.#scanPos = this.#buf.length;
					return "";
				}
				let p = idx + keyToken.length;
				while (p < this.#buf.length && /\s/.test(this.#buf[p]!)) p++;
				if (p >= this.#buf.length) return "";
				if (this.#buf[p] !== ":") {
					searchFrom = idx + keyToken.length;
					continue;
				}
				p++;
				while (p < this.#buf.length && /\s/.test(this.#buf[p]!)) p++;
				if (p >= this.#buf.length) return "";
				if (this.#buf[p] !== '"') {
					searchFrom = p + 1;
					continue;
				}
				this.#scanPos = p + 1;
				this.#state = "reading";
				break;
			}
		}

		while (this.#state === "reading" && this.#scanPos < this.#buf.length) {
			const ch = this.#buf[this.#scanPos++]!;
			if (this.#unicodeHex !== null) {
				if (/[0-9a-fA-F]/.test(ch)) {
					this.#unicodeHex += ch;
					if (this.#unicodeHex.length === 4) {
						out += String.fromCharCode(parseInt(this.#unicodeHex, 16));
						this.#unicodeHex = null;
					}
				} else {
					out += `\\u${this.#unicodeHex}${ch}`;
					this.#unicodeHex = null;
				}
				continue;
			}
			if (this.#escaped) {
				this.#escaped = false;
				if (ch === "n") out += "\n";
				else if (ch === "r") out += "\r";
				else if (ch === "t") out += "\t";
				else if (ch === '"') out += '"';
				else if (ch === "\\") out += "\\";
				else if (ch === "/") out += "/";
				else if (ch === "b") out += "\b";
				else if (ch === "f") out += "\f";
				else if (ch === "u") this.#unicodeHex = "";
				else out += ch;
				continue;
			}
			if (ch === "\\") {
				this.#escaped = true;
				continue;
			}
			if (ch === '"') {
				this.#state = "done";
				break;
			}
			out += ch;
		}

		if (out) this.#emitted += out;
		return out;
	}

	/** 截至目前累计解码出的明文 */
	get text(): string {
		return this.#emitted;
	}
}
