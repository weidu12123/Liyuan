/**
 * V3 工作区统一正文（story/*.md）的扮演拍编解码、上下文重建与分支同步投影。
 *
 * 设计原则（docs/PLAN-V3-WORKSPACE-CONVERGENCE.md §2.2–§2.3）：
 * - story/*.md 是扮演模式与 agent 写作模式共同的唯一正文真相；
 * - 扮演模式下玩家的沉浸发言以标准 Markdown 引用块置于当拍 .md 顶部：
 *     > **玩家名**：玩家发言……
 *
 *     角色演出正文……
 * - 戏外指导走导演备注（directorNote），不写入 .md；
 * - 严格只解析带 `> **<名字>**：`（或 `:`）头的首段引文块，绝不误拆普通小说开头的诗句/格言引用。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { applyCardSkin } from "../cardSkin.ts";
import { hasDepthLimits, rulesAtDepth, type DisplayRule } from "../cardfront.ts";
import { cleanAssistantText } from "../postprocess.ts";
import { applyDraftOps, type DraftMsgLike } from "../draft.ts";
import { isBackstageText } from "../stance.ts";
import { CONVERSATION_PROCESS_TYPE, storyBranch } from "../conversation-mode.ts";
import { insidePath } from "../paths.ts";
import type { MacroContext } from "../types.ts";
import { applyDraftRevisions } from "./draft-projection.ts";
import type { BeatMsg, BranchEntryLike } from "./assemble.ts";
import { isNoteRelPath } from "./shared-view.ts";
import { listStoryFiles, storyDirectory, StoryHistory, type Checkpoint } from "./story-history.ts";
import { isV3WorkspaceDir } from "../workspace.ts";
import { WorkspaceRepo, repoCommitToStoryCheckpoint, type RepoActor } from "../workspace-store/repo.ts";

function commitBeatCheckpoint(
	chatDir: string,
	opts: { author: Checkpoint["author"]; actor?: RepoActor; message: string; turnId?: string },
): Checkpoint | undefined {
	if (isV3WorkspaceDir(chatDir)) {
		const actor: RepoActor = opts.actor ?? (opts.author === "roleplay" ? "roleplay" : opts.author === "agent" ? "agent" : "user");
		const c = new WorkspaceRepo(chatDir).commit({
			actor,
			message: opts.message,
			...(opts.turnId ? { turnId: opts.turnId } : {}),
			...(actor === "user" ? { coalesceWindowMs: 0 } : {}),
		});
		return c ? repoCommitToStoryCheckpoint(c) : undefined;
	}
	return new StoryHistory(chatDir).commit({
		author: opts.author,
		message: opts.message,
		...(opts.turnId ? { turnId: opts.turnId } : {}),
	});
}

/** 统一开场白文件名（与 agent 模式新建项目落盘协议保持一致） */
export const STORY_GREETING_FILE = "000-开场.md";

/** 存量 V3 扮演工作区历史拍一次性无损回填的文件名映射条目（只增不改历史 .jsonl 行） */
export const STORY_BACKFILL_TYPE = "rp-story-backfill";

/** 首行玩家发言引文头：`> **speaker**：firstLine` 或 `> **speaker**: firstLine` */
const LEAD_HEADER_RE = /^>\s*\*\*([^*\r\n]+?)\*\*\s*[：:]\s?(.*)$/;

export interface ParsedBeatMarkdown {
	/** 原始 Markdown 引用块全文（供展示或调试） */
	rawLead?: string;
	/** 玩家角色显示名 */
	userSpeaker?: string;
	/** 玩家发言纯文本（已去除 `> ` 与 `**speaker**：`） */
	userText?: string;
	/** 角色演出 / 小说正文主体 */
	body: string;
}

/** 将一拍扮演内容编码为 story/*.md 文本 */
export function formatBeatMarkdown(o: { userText?: string; userName?: string; aiText: string }): string {
	const ai = o.aiText.replace(/\r\n/g, "\n").trim();
	const rawUser = o.userText?.replace(/\r\n/g, "\n").trim() ?? "";
	if (!rawUser || isBackstageText(rawUser)) {
		return ai;
	}
	const speaker = (o.userName?.trim() || "你").replace(/[*:\r\n]/g, "").trim() || "你";
	const lines = rawUser.split("\n");
	const quoted = lines.map((line, i) => {
		if (i === 0) return `> **${speaker}**：${line}`;
		return line.length > 0 ? `> ${line}` : ">";
	});
	if (!ai) return quoted.join("\n");
	return `${quoted.join("\n")}\n\n${ai}`;
}

/**
 * 拆解 story/*.md：若顶部为扮演玩家发言引用块（`> **名**：...`），分离玩家发言与 AI 正文；
 * 否则视为纯小说章节，原文整段归入 body（不误拆普通 `> 引用`）。
 */
export function parseBeatMarkdown(raw: string): ParsedBeatMarkdown {
	const norm = raw.replace(/\r\n/g, "\n");
	const trimmedStart = norm.replace(/^\uFEFF/, "");
	const lines = trimmedStart.split("\n");
	const firstLine = lines[0] ?? "";
	const headerMatch = LEAD_HEADER_RE.exec(firstLine);
	if (!headerMatch) {
		return { body: trimmedStart };
	}

	const userSpeaker = headerMatch[1]!.trim();
	const userLines: string[] = [headerMatch[2] ?? ""];
	const rawLeadLines: string[] = [firstLine];
	let idx = 1;
	while (idx < lines.length) {
		const line = lines[idx]!;
		if (line.startsWith(">")) {
			rawLeadLines.push(line);
			userLines.push(line.replace(/^>\s?/, ""));
			idx += 1;
		} else {
			break;
		}
	}

	// 引文块后必须接文件结尾或至少一个空行，才认作结构化玩家发言头
	if (idx < lines.length && lines[idx]!.trim() !== "") {
		return { body: trimmedStart };
	}
	while (idx < lines.length && lines[idx]!.trim() === "") {
		idx += 1;
	}
	const body = lines.slice(idx).join("\n");
	const userText = userLines.join("\n").trim();
	return {
		rawLead: rawLeadLines.join("\n"),
		userSpeaker,
		userText,
		body,
	};
}

/** 计算下一拍不撞名的 story/*.md 文件名（在当前目录最大数字前缀后递增） */
export function nextStoryFileName(storyDir: string): string {
	const existing = listStoryFiles(storyDir);
	const nameSet = new Set(existing.map((f) => f.name.toLowerCase()));
	let maxNum = 0;
	for (const f of existing) {
		const m = /^(\d+)/.exec(f.name);
		if (m) {
			const n = Number.parseInt(m[1]!, 10);
			if (Number.isFinite(n) && n > maxNum) maxNum = n;
		}
	}
	let seq = maxNum + 1;
	while (true) {
		const candidate = `${String(seq).padStart(3, "0")}-第${seq}拍.md`;
		if (!nameSet.has(candidate.toLowerCase())) return candidate;
		seq += 1;
	}
}

/** 写入/更新单拍 .md 文件并可选提交 StoryHistory 检查点 */
export function upsertStoryBeatFile(
	chatDir: string,
	o: {
		fileName: string;
		userText?: string;
		userName?: string;
		aiText: string;
		author?: Checkpoint["author"];
		commitMessage?: string;
		turnId?: string;
		skipCommit?: boolean;
	},
): { fileName: string; text: string; checkpoint?: Checkpoint } {
	const dir = storyDirectory(chatDir);
	mkdirSync(dir, { recursive: true });
	if (isV3WorkspaceDir(chatDir)) {
		new WorkspaceRepo(chatDir).ensureBaseline();
	}
	const text = formatBeatMarkdown({ userText: o.userText, userName: o.userName, aiText: o.aiText });
	const abs = join(dir, o.fileName);
	writeFileSync(abs, text, "utf8");
	let checkpoint: Checkpoint | undefined;
	if (!o.skipCommit) {
		checkpoint = commitBeatCheckpoint(chatDir, {
			author: o.author ?? "roleplay",
			message: o.commitMessage?.trim() || `写入 ${o.fileName}`,
			...(o.turnId ? { turnId: o.turnId } : {}),
		});
	}
	return { fileName: o.fileName, text, checkpoint };
}

/** 写入/覆盖 000-开场.md（仅在目录为空或已有 000-开场.md 时可覆写） */
export function writeStoryGreetingFile(
	chatDir: string,
	greetingText: string,
	opts?: { overwriteExisting?: boolean; commitMessage?: string },
): Checkpoint | undefined {
	const text = greetingText.replace(/\r\n/g, "\n").trim();
	if (!text) return undefined;
	const dir = storyDirectory(chatDir);
	mkdirSync(dir, { recursive: true });
	const abs = join(dir, STORY_GREETING_FILE);
	const existing = listStoryFiles(dir);
	if (existing.length > 0 && !opts?.overwriteExisting) return undefined;
	if (existsSync(abs)) {
		try {
			if (readFileSync(abs, "utf8").replace(/\r\n/g, "\n").trim() === text) return undefined;
		} catch {
			/* ignore */
		}
	}
	if (isV3WorkspaceDir(chatDir)) {
		new WorkspaceRepo(chatDir).ensureBaseline();
	}
	writeFileSync(abs, text, "utf8");
	return commitBeatCheckpoint(chatDir, {
		author: "user",
		actor: "roleplay",
		message: opts?.commitMessage ?? "开场白落成正文",
	});
}

/**
 * 从 story/*.md 重建扮演主模型的送模历史（V3 工作区唯一真相）：
 * - 跳过已被 `rp-summary` 覆盖的文件（按 `coveredFiles`）；
 * - 带玩家引文的 .md 拆为 user + assistant 两条，纯小说章（开场白 / agent 新增章）归为 assistant；
 * - 套 promptRules（按角色组 depth）与 cleanAssistantText，并合并相邻同 role 消息；
 * - 若本拍刚发出用户输入（尚未落盘），经 `pendingUserText` 拼在历史末尾。
 */
export function rebuildHistoryFromStory(
	storyDir: string,
	opts?: {
		coveredFiles?: string[];
		summary?: string;
		excludeFiles?: Set<string>;
		promptRules?: DisplayRule[];
		macros?: MacroContext;
		pendingUserText?: string;
	},
): { history: BeatMsg[]; lastUserText: string; lastNarrativeText: string; summary?: string } {
	const files = listStoryFiles(storyDir);
	const coveredSet = new Set(opts?.coveredFiles ?? []);
	const excludeSet = opts?.excludeFiles;
	const rawStream: Array<{ role: "user" | "assistant"; text: string }> = [];

	for (const f of files) {
		if (coveredSet.has(f.name)) continue;
		if (excludeSet?.has(f.name)) continue;
		let content = "";
		try {
			content = readFileSync(join(storyDir, f.name), "utf8");
		} catch {
			continue;
		}
		if (!content.trim()) continue;
		const parsed = parseBeatMarkdown(content);
		if (parsed.userText?.trim()) {
			rawStream.push({ role: "user", text: parsed.userText.trim() });
		}
		if (parsed.body.trim()) {
			rawStream.push({ role: "assistant", text: parsed.body.trim() });
		}
	}

	if (opts?.pendingUserText?.trim()) {
		rawStream.push({ role: "user", text: opts.pendingUserText.trim() });
	}

	const promptRules = opts?.promptRules ?? [];
	const macros = opts?.macros ?? { charName: "", userName: "" };
	const needDepth = hasDepthLimits(promptRules);
	const groupOf: number[] = [];
	let groups = 0;
	if (needDepth) {
		let prevRole: "user" | "assistant" | null = null;
		for (const m of rawStream) {
			if (m.role !== prevRole) groups += 1;
			prevRole = m.role;
			groupOf.push(groups - 1);
		}
	}

	const history: BeatMsg[] = [];
	for (let i = 0; i < rawStream.length; i++) {
		const m = rawStream[i]!;
		let text = m.text;
		const rules = needDepth ? rulesAtDepth(promptRules, groups - 1 - groupOf[i]!) : promptRules;
		if (rules.length > 0) text = applyCardSkin(text, rules, macros);
		if (m.role === "assistant") text = cleanAssistantText(text);
		text = text.trim();
		if (!text) continue;
		const prev = history[history.length - 1];
		if (prev && prev.role === m.role) {
			prev.text = `${prev.text}\n\n${text}`;
		} else {
			history.push({ role: m.role, text });
		}
	}

	let lastUserText = "";
	for (let i = history.length - 1; i >= 0; i--) {
		if (history[i]!.role === "user") {
			lastUserText = history[i]!.text;
			break;
		}
	}
	let lastNarrativeText = "";
	{
		let inBackstageTurn = false;
		for (const m of history) {
			if (m.role === "user") {
				inBackstageTurn = isBackstageText(m.text);
			} else if (!inBackstageTurn) {
				lastNarrativeText = m.text;
			}
		}
	}
	return {
		history,
		lastUserText,
		lastNarrativeText,
		...(opts?.summary ? { summary: opts.summary } : {}),
	};
}

/** 从消息内容中抽取纯文本 */
function extractMsgText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((p): p is { type: "text"; text: string } => Boolean(p && typeof p === "object" && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string"))
		.map((p) => p.text)
		.join("");
}

/** 从树条目收集存量回填映射（entryId → storyFile） */
export function collectBackfillStoryMap(entries: BranchEntryLike[]): Map<string, string> {
	const map = new Map<string, string>();
	for (const e of entries) {
		if (e.type !== "custom" || e.customType !== STORY_BACKFILL_TYPE) continue;
		const rawMap = (e.data as { map?: unknown } | undefined)?.map;
		if (!rawMap || typeof rawMap !== "object") continue;
		for (const [id, file] of Object.entries(rawMap as Record<string, unknown>)) {
			if (id && typeof file === "string" && file.trim()) {
				map.set(id, file.trim());
			}
		}
	}
	return map;
}

/** 判断一条 assistant 消息是否包含未落正文的 toolCall 块（中间工具调用轮，不应吞掉 pendingUser 或当正文回填） */
function hasAssistantToolCall(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.some(
		(p) => Boolean(p && typeof p === "object" && (p as { type?: unknown }).type === "toolCall"),
	);
}

/** 获取一条树节点绑定的 storyFile（兼容新 details.storyFile 与存量回填映射，覆盖 assistant / rp-edited-reply / rp-import） */
export function storyFileOfEntry(e: BranchEntryLike, backfillMap?: Map<string, string>): string | undefined {
	if (e.type === "message" && e.message?.role === "assistant") {
		const sf = (e.message.details as { storyFile?: unknown } | undefined)?.storyFile;
		if (typeof sf === "string" && sf.trim()) return sf.trim();
		if (e.id && backfillMap?.has(e.id)) return backfillMap.get(e.id);
		return undefined;
	}
	if (e.type === "custom_message" && (e.customType === "rp-edited-reply" || e.customType === "rp-import")) {
		const sf = (e as { details?: { storyFile?: unknown } }).details?.storyFile;
		if (typeof sf === "string" && sf.trim()) return sf.trim();
		if (e.id && backfillMap?.has(e.id)) return backfillMap.get(e.id);
	}
	return undefined;
}

/** 查找同一 userId 下已有兄弟变体绑定的 storyFile（swipe 重 roll / /editreply 复用同一文件） */
export function findStoryFileForUserTurn(allEntries: BranchEntryLike[], userId: string | undefined): string | undefined {
	if (!userId) return undefined;
	const backfillMap = collectBackfillStoryMap(allEntries);
	const byParent = new Map<string, BranchEntryLike[]>();
	for (const e of allEntries) {
		const p = e.parentId;
		if (!p) continue;
		const list = byParent.get(p) ?? [];
		list.push(e);
		byParent.set(p, list);
	}
	// 从 userId 向下 BFS 找第一条绑定 storyFile 的 assistant 或 rp-edited-reply 节点（跨过过程/调试节点，遇下一个 user 停止）
	const queue: string[] = [userId];
	const visited = new Set<string>([userId]);
	while (queue.length > 0) {
		const cur = queue.shift()!;
		for (const child of byParent.get(cur) ?? []) {
			if (child.id && visited.has(child.id)) continue;
			if (child.id) visited.add(child.id);
			if (child.type === "message" && child.message?.role === "user") continue;
			if (
				(child.type === "message" && child.message?.role === "assistant") ||
				(child.type === "custom_message" && child.customType === "rp-edited-reply")
			) {
				const sf = storyFileOfEntry(child, backfillMap);
				if (sf) return sf;
				// 工具调用中间 assistant 节点仍属于同一拍（后面接 toolResult → 最终正文 assistant），须继续向下搜索
				if (child.type === "message" && hasAssistantToolCall(child.message?.content) && child.id) {
					queue.push(child.id);
				}
				continue;
			}
			if (child.id) queue.push(child.id);
		}
	}
	return undefined;
}

export interface StashedRerollFile {
	absPath: string;
	content: Buffer;
}

/** 从一组会话树过程节点里抽取成功写入的演前推演笔记相对路径（仅限 memory/notes/ 与 memory/rp-notes/） */
function extractWrittenNoteRels(entries: ReadonlyArray<BranchEntryLike>, workspaceDir: string): string[] {
	const wsRoot = resolve(workspaceDir);
	const callById = new Map<string, string>();
	const failedIds = new Set<string>();
	const seen = new Set<string>();
	const out: string[] = [];

	const normRel = (rawPath: string): string | null => {
		const cleaned = rawPath.trim().replace(/^@+/, "");
		if (!cleaned) return null;
		const abs = resolve(wsRoot, cleaned);
		if (!insidePath(wsRoot, abs) || abs === wsRoot) return null;
		const rel = relative(wsRoot, abs).replace(/\\/g, "/");
		if (!rel || rel.startsWith("..") || !isNoteRelPath(rel)) return null;
		return rel;
	};

	for (const e of entries) {
		if (e.type !== "custom" || e.customType !== CONVERSATION_PROCESS_TYPE) continue;
		const msg = (e.data as { message?: { role?: string; content?: unknown; toolCallId?: string; isError?: boolean } } | undefined)
			?.message;
		if (!msg) continue;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const part of msg.content as Array<{ type?: string; id?: string; name?: string; arguments?: Record<string, unknown> }>) {
				if (part?.type !== "toolCall" || part.name !== "write") continue;
				const rawPath =
					typeof part.arguments?.path === "string"
						? part.arguments.path
						: typeof part.arguments?.file_path === "string"
							? part.arguments.file_path
							: "";
				const rel = normRel(rawPath);
				if (!rel) continue;
				if (typeof part.id === "string" && part.id) callById.set(part.id, rel);
				else if (!seen.has(rel.toLowerCase())) {
					seen.add(rel.toLowerCase());
					out.push(rel);
				}
			}
		} else if (msg.role === "toolResult" && msg.isError && typeof msg.toolCallId === "string") {
			failedIds.add(msg.toolCallId);
		}
	}

	for (const [id, rel] of callById.entries()) {
		if (failedIds.has(id)) continue;
		const key = rel.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(rel);
	}
	return out;
}

/**
 * 查找同一 userId 下历史变体分支自己写入的推演笔记（memory/notes/ 或 memory/rp-notes/），
 * 排除在 userId 之前祖先分支里已出现过的同名路径，供重 roll 期间暂隐，避免新变体看到旧笔记误以为已演完而续写。
 */
export function findNoteFilesWrittenInUserTurn(
	allEntries: ReadonlyArray<BranchEntryLike>,
	userId: string | undefined,
	ancestorBranch: ReadonlyArray<BranchEntryLike>,
	workspaceDir: string,
): string[] {
	if (!userId || !workspaceDir) return [];
	const byParent = new Map<string, BranchEntryLike[]>();
	for (const e of allEntries) {
		const p = e.parentId;
		if (!p) continue;
		const list = byParent.get(p) ?? [];
		list.push(e);
		byParent.set(p, list);
	}
	const turnEntries: BranchEntryLike[] = [];
	const queue: string[] = [userId];
	const visited = new Set<string>([userId]);
	while (queue.length > 0) {
		const cur = queue.shift()!;
		for (const child of byParent.get(cur) ?? []) {
			if (child.id && visited.has(child.id)) continue;
			if (child.id) visited.add(child.id);
			if (child.type === "message" && child.message?.role === "user") continue;
			turnEntries.push(child);
			if (child.id) queue.push(child.id);
		}
	}
	if (turnEntries.length === 0) return [];
	const writtenInTurn = extractWrittenNoteRels(turnEntries, workspaceDir);
	if (writtenInTurn.length === 0) return [];
	const priorIdx = ancestorBranch.findIndex((e) => e.id === userId);
	const priorSlice = priorIdx >= 0 ? ancestorBranch.slice(0, priorIdx) : ancestorBranch;
	const ancestorNotes = new Set(extractWrittenNoteRels(priorSlice, workspaceDir).map((p) => p.toLowerCase()));
	return writtenInTurn.filter((rel) => !ancestorNotes.has(rel.toLowerCase()));
}

/** 重 roll 期间将旧变体落盘文件读入内存备份并从磁盘暂隐，防止主循环通过 ls/read 把旧变体当作前文续写 */
export function stashFilesForReroll(absPaths: Iterable<string>): StashedRerollFile[] {
	const seen = new Set<string>();
	const stashed: StashedRerollFile[] = [];
	for (const raw of absPaths) {
		const absPath = resolve(raw);
		const key = absPath.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		if (!existsSync(absPath)) continue;
		try {
			const content = readFileSync(absPath);
			rmSync(absPath, { force: true });
			stashed.push({ absPath, content });
		} catch {
			/* 单个文件暂隐失败不阻断重 roll */
		}
	}
	return stashed;
}

/** 重 roll 失败或中止无产出时，把暂隐的旧变体文件无损恢复回磁盘 */
export function restoreStashedFiles(stashed: ReadonlyArray<StashedRerollFile>): void {
	for (const item of stashed) {
		try {
			mkdirSync(dirname(item.absPath), { recursive: true });
			writeFileSync(item.absPath, item.content);
		} catch {
			/* 单个文件还原失败不阻断其余文件 */
		}
	}
}

/** 扮演分支中单个已落盘拍的投影摘要（携带原生树元数据，供 storyView 精确匹配，不靠数组下标猜测） */
export interface RoleplayBranchBeat {
	fileName: string;
	entryId?: string;
	userId?: string;
	userText?: string;
	aiText: string;
	isGreeting?: boolean;
	greetingPick?: { index: number; total: number };
	timeline?: unknown[];
	thinking?: string;
	notes?: string[];
	unfinished?: boolean;
}

function extractThinkingText(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const joined = content
		.filter((p): p is { type: "thinking"; thinking: string } => Boolean(p && typeof p === "object" && (p as { type?: unknown }).type === "thinking" && typeof (p as { thinking?: unknown }).thinking === "string"))
		.map((p) => p.thinking)
		.join("\n")
		.trim();
	return joined || undefined;
}

/**
 * 从当前扮演会话分支提取全部扮演拍与文件名绑定（已套用 draft revision / rp-draft-op / rp-edited-reply / rp-import）。
 * 供 swipe 同步、回退/世界线投影、以及前端 storyView 挂载精确元数据使用。
 */
export function extractRoleplayBranchBeats(rawBranch: BranchEntryLike[], allEntries?: BranchEntryLike[]): RoleplayBranchBeat[] {
	const tree = allEntries ?? rawBranch;
	const backfillMap = collectBackfillStoryMap(tree);
	const branch = applyDraftRevisions(storyBranch(rawBranch), { omitEditRequests: true });
	// 套 rp-draft-op 补丁到 assistant 正文
	const stream: Array<{ entry: BranchEntryLike; msg: DraftMsgLike }> = [];
	for (const e of branch) {
		if (e.type === "message" && e.message && (e.message.role === "user" || e.message.role === "assistant")) {
			stream.push({ entry: e, msg: { role: e.message.role, content: e.message.content } });
		} else if (e.type === "custom_message" && typeof e.customType === "string") {
			if (
				e.customType === "rp-draft-op" ||
				e.customType === "rp-greeting" ||
				e.customType === "rp-edited-reply" ||
				e.customType === "rp-import"
			) {
				stream.push({ entry: e, msg: { role: "custom", customType: e.customType, content: e.content } });
			}
		}
	}
	const { messages: patched } = applyDraftOps(stream.map((s) => s.msg));
	// 重建被保留条目与新文本的映射（applyDraftOps 只移除 rp-draft-op，其余按原序一一对应）
	const nonOpEntries = stream.filter((s) => !(s.entry.type === "custom_message" && s.entry.customType === "rp-draft-op"));

	const beats: RoleplayBranchBeat[] = [];
	let pendingUser: { id?: string; text: string } | null = null;

	for (let i = 0; i < nonOpEntries.length; i++) {
		const e = nonOpEntries[i]!.entry;
		const text = extractMsgText(patched[i]?.content ?? (e.type === "message" ? e.message?.content : e.content)).trim();
		if (e.type === "custom_message" && e.customType === "rp-greeting") {
			if (text) {
				const rawPick = (e as { details?: { rpGreeting?: { index?: number; total?: number } } }).details?.rpGreeting;
				const greetingPick =
					rawPick && typeof rawPick.index === "number" && typeof rawPick.total === "number"
						? { index: rawPick.index, total: rawPick.total }
						: undefined;
				beats.push({
					fileName: STORY_GREETING_FILE,
					entryId: e.id,
					aiText: text,
					isGreeting: true,
					...(greetingPick ? { greetingPick } : {}),
				});
			}
			continue;
		}
		if (e.type === "custom_message" && e.customType === "rp-import") {
			const sf = storyFileOfEntry(e, backfillMap);
			if (sf && text) {
				beats.push({
					fileName: sf,
					entryId: e.id,
					aiText: text,
				});
			}
			continue;
		}
		if (e.type === "message" && e.message?.role === "user") {
			pendingUser = { id: e.id, text };
			continue;
		}
		if (e.type === "message" && e.message?.role === "assistant") {
			const directSf = storyFileOfEntry(e, backfillMap);
			// 纯工具调用中间轮（无显式绑定 storyFile）：绝不吞掉 pendingUser
			if (!directSf && hasAssistantToolCall(e.message.content)) {
				continue;
			}
			// 戏外 // 讨论轮（无显式绑定 storyFile）：不作为正拍投影
			if (!directSf && pendingUser && isBackstageText(pendingUser.text)) {
				pendingUser = null;
				continue;
			}
			// 兼容 v1.7.2 旧 swipe 兄弟变体：同一 userId 下兄弟已绑定 storyFile 时自动认领复用
			const sf = directSf ?? (text && pendingUser?.id ? findStoryFileForUserTurn(tree, pendingUser.id) : undefined);
			if (sf && text) {
				const details = e.message.details as {
					rpTimeline?: unknown[];
					rpNotes?: unknown[];
				} | undefined;
				const timeline = Array.isArray(details?.rpTimeline) && details.rpTimeline.length > 0 ? details.rpTimeline : undefined;
				const notes = Array.isArray(details?.rpNotes)
					? details.rpNotes.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
					: undefined;
				const thinking = extractThinkingText(e.message.content);
				const stopReason = (e.message as { stopReason?: unknown }).stopReason;
				beats.push({
					fileName: sf,
					entryId: e.id,
					userId: pendingUser?.id,
					userText: pendingUser?.text,
					aiText: text,
					...(timeline ? { timeline } : {}),
					...(thinking ? { thinking } : {}),
					...(notes && notes.length > 0 ? { notes } : {}),
					...(stopReason === "aborted" ? { unfinished: true } : {}),
				});
			}
			pendingUser = null;
			continue;
		}
		if (e.type === "custom_message" && e.customType === "rp-edited-reply") {
			if (text) {
				if (pendingUser) {
					// /editreply 先退到 user 节点（原 assistant 进旁支）再追加 rp-edited-reply：
					// 必须认领同 userId 兄弟 assistant 原本绑定的 storyFile，绝不能误覆盖上一拍！
					const inherited =
						findStoryFileForUserTurn(tree, pendingUser.id) ??
						storyFileOfEntry(e, backfillMap);
					if (inherited) {
						beats.push({
							fileName: inherited,
							entryId: e.id,
							userId: pendingUser.id,
							userText: pendingUser.text,
							aiText: text,
						});
					}
					pendingUser = null;
				} else {
					// 若紧跟在已有 assistant 拍之后，原地覆盖该拍正文（不改变 storyFile 名）
					const last = beats[beats.length - 1];
					if (last && !last.isGreeting) {
						last.aiText = text;
						if (e.id) last.entryId = e.id;
					}
				}
			}
			continue;
		}
	}
	return beats;
}

/**
 * 存量 V3 扮演工作区无损回填：
 * 当升级前已有历史扮演会话（分支存在未绑定 storyFile 的旧拍），而 story/ 尚空（或仅有 000-开场.md）时，
 * 一次性把当前分支的开场白与全部历史拍（含 rp-import / rp-edited-reply，过滤 // 戏外与纯工具轮）落盘成 story/000~NNN.md，
 * 并通过回调在会话树追加一条 `rp-story-backfill` 映射条目（只增不改历史 .jsonl），彻底防止老会话历史“隐身”或下一拍失忆。
 */
export function backfillRoleplayBranchToStory(
	chatDir: string,
	rawBranch: BranchEntryLike[],
	allEntries: BranchEntryLike[],
	opts: {
		userName: string;
		appendBackfillMap?: (map: Record<string, string>) => void;
		commitMessage?: string;
	},
): { backfilled: number; checkpoint?: Checkpoint } {
	const dir = storyDirectory(chatDir);
	const existing = listStoryFiles(dir);
	// 若 story/ 已有除 000-开场.md 之外的正文章节，绝不覆盖用户既有作品
	const nonGreetingExisting = existing.filter((f) => f.name !== STORY_GREETING_FILE);
	if (nonGreetingExisting.length > 0) return { backfilled: 0 };

	const backfillMap = collectBackfillStoryMap(allEntries);
	const branch = applyDraftRevisions(storyBranch(rawBranch), { omitEditRequests: true });
	const stream: Array<{ entry: BranchEntryLike; msg: DraftMsgLike }> = [];
	for (const e of branch) {
		if (e.type === "message" && e.message && (e.message.role === "user" || e.message.role === "assistant")) {
			stream.push({ entry: e, msg: { role: e.message.role, content: e.message.content } });
		} else if (e.type === "custom_message" && typeof e.customType === "string") {
			if (
				e.customType === "rp-draft-op" ||
				e.customType === "rp-greeting" ||
				e.customType === "rp-edited-reply" ||
				e.customType === "rp-import"
			) {
				stream.push({ entry: e, msg: { role: "custom", customType: e.customType, content: e.content } });
			}
		}
	}
	const { messages: patched } = applyDraftOps(stream.map((s) => s.msg));
	const nonOpEntries = stream.filter((s) => !(s.entry.type === "custom_message" && s.entry.customType === "rp-draft-op"));

	// 收集分支上尚未绑定 storyFile 的历史拍（含开场白、导入前情、编辑后回复）
	let greetingText = "";
	const historyTurns: Array<{
		entryId?: string;
		userText?: string;
		aiText: string;
		existingFile?: string;
		preferredSlug?: string;
	}> = [];
	let pendingUser: { id?: string; text: string } | undefined;

	for (let i = 0; i < nonOpEntries.length; i++) {
		const e = nonOpEntries[i]!.entry;
		const text = extractMsgText(patched[i]?.content ?? (e.type === "message" ? e.message?.content : e.content)).trim();
		if (e.type === "custom_message" && e.customType === "rp-greeting") {
			if (text) greetingText = text;
			continue;
		}
		if (e.type === "custom_message" && e.customType === "rp-import") {
			if (text) {
				historyTurns.push({
					entryId: e.id,
					aiText: text,
					existingFile: storyFileOfEntry(e, backfillMap),
					preferredSlug: "导入前情",
				});
			}
			continue;
		}
		if (e.type === "message" && e.message?.role === "user") {
			pendingUser = { id: e.id, text };
			continue;
		}
		if (e.type === "message" && e.message?.role === "assistant") {
			const existingFile = storyFileOfEntry(e, backfillMap);
			// 中间工具调用轮（无显式 storyFile）绝不清空 pendingUser，也不误当正文落盘
			if (!existingFile && hasAssistantToolCall(e.message.content)) {
				continue;
			}
			// 戏外 // 讨论轮不写入 story/*.md
			if (!existingFile && pendingUser && isBackstageText(pendingUser.text)) {
				pendingUser = undefined;
				continue;
			}
			if (text) {
				historyTurns.push({
					entryId: e.id,
					userText: pendingUser?.text,
					aiText: text,
					existingFile: existingFile ?? (pendingUser?.id ? findStoryFileForUserTurn(allEntries, pendingUser.id) : undefined),
				});
			}
			pendingUser = undefined;
			continue;
		}
		if (e.type === "custom_message" && e.customType === "rp-edited-reply") {
			if (text) {
				if (pendingUser) {
					// /editreply 先分支回 user 再追加 rp-edited-reply：必须作为当拍独立入列，绝不覆写上一拍！
					historyTurns.push({
						entryId: e.id,
						userText: pendingUser.text,
						aiText: text,
						existingFile:
							findStoryFileForUserTurn(allEntries, pendingUser.id) ??
							storyFileOfEntry(e, backfillMap),
					});
					pendingUser = undefined;
				} else {
					const last = historyTurns[historyTurns.length - 1];
					if (last) {
						last.aiText = text;
						if (e.id && !last.entryId) last.entryId = e.id;
					}
				}
			}
			continue;
		}
	}

	const unboundTurns = historyTurns.filter((x) => !x.existingFile);
	if (unboundTurns.length === 0) {
		// 尚无历史拍：如果只有开场白且 story/ 全空，照常播种 000-开场.md
		if (greetingText && existing.length === 0) {
			const cp = writeStoryGreetingFile(chatDir, greetingText, { overwriteExisting: false, commitMessage: opts.commitMessage });
			return { backfilled: 1, checkpoint: cp };
		}
		return { backfilled: 0 };
	}

	mkdirSync(dir, { recursive: true });
	let count = 0;
	if (greetingText && !existsSync(join(dir, STORY_GREETING_FILE))) {
		writeFileSync(join(dir, STORY_GREETING_FILE), greetingText, "utf8");
		count += 1;
	}

	const newMap: Record<string, string> = {};
	let seq = 1;
	for (const turn of historyTurns) {
		const slug = turn.preferredSlug ?? `第${seq}拍`;
		const fileName = turn.existingFile ?? `${String(seq).padStart(3, "0")}-${slug}.md`;
		seq += 1;
		const content = formatBeatMarkdown({ userText: turn.userText, userName: opts.userName, aiText: turn.aiText });
		writeFileSync(join(dir, fileName), content, "utf8");
		if (turn.entryId && !turn.existingFile) {
			newMap[turn.entryId] = fileName;
		}
		count += 1;
	}

	if (Object.keys(newMap).length > 0) {
		opts.appendBackfillMap?.(newMap);
	}
	const checkpoint = commitBeatCheckpoint(chatDir, {
		author: "roleplay",
		actor: "system",
		message: opts.commitMessage ?? "回填历史扮演正文到 story/",
	});
	return { backfilled: count, checkpoint };
}

/** 为目标扮演分支上尚未绑定 storyFile 的旧历史节点（如切换至 v1.7.2 其他世界线分支或旧 Swipe）动态分配不冲突的文件名 */
function collectUnboundBranchBackfillMap(
	chatDir: string,
	allEntries: BranchEntryLike[],
	currentBranch: BranchEntryLike[],
): Record<string, string> {
	const backfillMap = collectBackfillStoryMap(allEntries);
	const usedFiles = new Set<string>(backfillMap.values());
	for (const e of allEntries) {
		const sf = storyFileOfEntry(e, backfillMap);
		if (sf) usedFiles.add(sf);
	}
	for (const f of listStoryFiles(storyDirectory(chatDir))) {
		usedFiles.add(f.name);
	}
	let maxSeq = 0;
	for (const name of usedFiles) {
		const m = /^(\d+)/.exec(name);
		if (m) {
			const n = Number.parseInt(m[1]!, 10);
			if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
		}
	}

	const branch = applyDraftRevisions(storyBranch(currentBranch), { omitEditRequests: true });
	const stream: Array<{ entry: BranchEntryLike; msg: DraftMsgLike }> = [];
	for (const e of branch) {
		if (e.type === "message" && e.message && (e.message.role === "user" || e.message.role === "assistant")) {
			stream.push({ entry: e, msg: { role: e.message.role, content: e.message.content } });
		} else if (e.type === "custom_message" && typeof e.customType === "string") {
			if (
				e.customType === "rp-draft-op" ||
				e.customType === "rp-greeting" ||
				e.customType === "rp-edited-reply" ||
				e.customType === "rp-import"
			) {
				stream.push({ entry: e, msg: { role: "custom", customType: e.customType, content: e.content } });
			}
		}
	}
	const { messages: patched } = applyDraftOps(stream.map((s) => s.msg));
	const nonOpEntries = stream.filter((s) => !(s.entry.type === "custom_message" && s.entry.customType === "rp-draft-op"));

	const newMap: Record<string, string> = {};
	let pendingUser: { id?: string; text: string } | null = null;
	const allocFile = (slug?: string): string => {
		maxSeq += 1;
		let cand = `${String(maxSeq).padStart(3, "0")}-${slug ?? `第${maxSeq}拍`}.md`;
		while (usedFiles.has(cand)) {
			maxSeq += 1;
			cand = `${String(maxSeq).padStart(3, "0")}-${slug ?? `第${maxSeq}拍`}.md`;
		}
		usedFiles.add(cand);
		return cand;
	};

	for (let i = 0; i < nonOpEntries.length; i++) {
		const e = nonOpEntries[i]!.entry;
		const text = extractMsgText(patched[i]?.content ?? (e.type === "message" ? e.message?.content : e.content)).trim();
		if (e.type === "custom_message" && e.customType === "rp-import") {
			if (text && e.id && !storyFileOfEntry(e, backfillMap)) {
				const f = allocFile("导入前情");
				newMap[e.id] = f;
				backfillMap.set(e.id, f);
			}
			continue;
		}
		if (e.type === "message" && e.message?.role === "user") {
			pendingUser = { id: e.id, text };
			continue;
		}
		if (e.type === "message" && e.message?.role === "assistant") {
			const directSf = storyFileOfEntry(e, backfillMap);
			if (!directSf && hasAssistantToolCall(e.message.content)) continue;
			if (!directSf && pendingUser && isBackstageText(pendingUser.text)) {
				pendingUser = null;
				continue;
			}
			if (!directSf && text && e.id) {
				const inherited = pendingUser?.id ? findStoryFileForUserTurn(allEntries, pendingUser.id) : undefined;
				const f = inherited ?? allocFile();
				newMap[e.id] = f;
				backfillMap.set(e.id, f);
			}
			pendingUser = null;
			continue;
		}
		if (e.type === "custom_message" && e.customType === "rp-edited-reply") {
			if (text && pendingUser) {
				const directSf = storyFileOfEntry(e, backfillMap);
				const inherited = findStoryFileForUserTurn(allEntries, pendingUser.id);
				if (!directSf && !inherited && e.id) {
					const f = allocFile();
					newMap[e.id] = f;
					backfillMap.set(e.id, f);
				}
				pendingUser = null;
			}
			continue;
		}
	}
	return newMap;
}

/** 清理已不在当前分支上的历史受管扮演拍文件（如带参 /reroll 取代的旧拍，绝不触碰 agent 独立章） */
export function pruneOrphanedRoleplayStoryFiles(
	chatDir: string,
	allEntries: BranchEntryLike[],
	currentBranch: BranchEntryLike[],
): string[] {
	const dir = storyDirectory(chatDir);
	if (!existsSync(dir)) return [];
	const backfillMap = collectBackfillStoryMap(allEntries);
	const managedRpFiles = new Set<string>(backfillMap.values());
	for (const e of allEntries) {
		const sf = storyFileOfEntry(e, backfillMap);
		if (sf) managedRpFiles.add(sf);
	}
	const beats = extractRoleplayBranchBeats(currentBranch, allEntries);
	const aliveFiles = new Set(beats.map((b) => b.fileName));
	const removed: string[] = [];
	for (const managed of managedRpFiles) {
		if (aliveFiles.has(managed)) continue;
		const abs = join(dir, managed);
		if (existsSync(abs)) {
			try {
				rmSync(abs, { force: true });
				removed.push(managed);
			} catch {
				/* ignore */
			}
		}
	}
	return removed;
}

/**
 * 扮演分支结构变化（/rewind /drop /editreply /世界线跳转）后同步投影到 story/*.md：
 * - 若目标分支来自尚未回填的 v1.7.2 其他世界线分叉，先自动补分配 storyFile 并持久化映射，杜绝切线后正文蒸发与失忆；
 * - 仅移除「曾被扮演树占有、但当前分支已不存在」的受管扮演文件，绝对不误删 agent 模式独立写的章；
 * - 将当前分支上全部已绑定 storyFile 的扮演拍同步覆写（仅内容变化时落盘），统一提交一次检查点。
 */
export function syncStoryFromRoleplayBranch(
	chatDir: string,
	allEntries: BranchEntryLike[],
	currentBranch: BranchEntryLike[],
	opts: {
		userName: string;
		commitMessage?: string;
		syncGreeting?: boolean;
		appendBackfillMap?: (map: Record<string, string>) => void;
	},
): Checkpoint | undefined {
	const dir = storyDirectory(chatDir);
	mkdirSync(dir, { recursive: true });
	if (isV3WorkspaceDir(chatDir)) {
		new WorkspaceRepo(chatDir).ensureBaseline();
	}

	// 0) 兜底为目标分支上尚未绑定 storyFile 的历史拍（v1.7.2 旁支世界线 / 旧 Swipe）补齐映射
	const extraBackfill = collectUnboundBranchBackfillMap(chatDir, allEntries, currentBranch);
	const effectiveEntries: BranchEntryLike[] =
		Object.keys(extraBackfill).length > 0
			? [...allEntries, { type: "custom", customType: STORY_BACKFILL_TYPE, data: { map: extraBackfill } }]
			: allEntries;
	if (Object.keys(extraBackfill).length > 0) {
		opts.appendBackfillMap?.(extraBackfill);
	}

	// 1) 清理已不在当前分支上的旧受管扮演拍文件（不动任何 agent 独立章）
	pruneOrphanedRoleplayStoryFiles(chatDir, effectiveEntries, currentBranch);

	// 2) 提取当前活动分支的扮演拍列表并同步写入（仅在内容与磁盘不同时写入）
	const beats = extractRoleplayBranchBeats(currentBranch, effectiveEntries);
	for (const b of beats) {
		if (b.isGreeting && !opts.syncGreeting) continue;
		const desired = b.isGreeting
			? b.aiText.replace(/\r\n/g, "\n").trim()
			: formatBeatMarkdown({ userText: b.userText, userName: opts.userName, aiText: b.aiText });
		const abs = join(dir, b.fileName);
		let current = "";
		try {
			if (existsSync(abs)) current = readFileSync(abs, "utf8").replace(/\r\n/g, "\n");
		} catch {
			/* ignore */
		}
		if (current !== desired) {
			writeFileSync(abs, desired, "utf8");
		}
	}

	return commitBeatCheckpoint(chatDir, {
		author: "roleplay",
		actor: "worldline",
		message: opts.commitMessage ?? "同步扮演分支到正文目录",
	});
}
