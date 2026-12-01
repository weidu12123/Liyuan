/**
 * 世界线 / 存档点（纯函数，零 pi 依赖）。
 *
 * 语义（产品定稿）：
 * - 存档（/store）= 当前世界线上的节点；一条线上可有多个存档。
 * - 仅当「回到旧存档后走出与既有后续不同的路」再 /store 时，才产生新世界线。
 * - 世界线名默认自动生成，可被 meta 覆盖；用户必交互的是存档名。
 *
 * 树内存：customType === "rp-save" 的会话条目。
 * 旁路 meta：.liyuan-worldline/<sessionId>.json（软删除、线名覆盖）——避免 tombstone 污染 leaf。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { readJsonFile } from "./jsonio.ts";

export const RP_SAVE_TYPE = "rp-save";

interface SaveData {
	/** 稳定 id（软删除与查找用，不等于树 entry id） */
	id: string;
	name: string;
	worldlineId: string;
	worldlineName: string;
	/** 同线上一个存档的 save id */
	parentSaveId?: string;
	/** 若本线从某存档分叉，记录分叉源 save id */
	forkFromSaveId?: string;
	createdAt: number;
}

/** 树条目上的存档（带 entryId） */
export interface SaveOnTree extends SaveData {
	entryId: string;
	/** 树父节点 id（会话 entry 的 parentId） */
	treeParentId: string | null;
	timestamp?: string;
}

export interface WorldlineMeta {
	deletedSaveIds: string[];
	/** worldlineId → 用户自定义线名 */
	worldlineNames: Record<string, string>;
}

interface WorldlineSaveNode {
	id: string;
	name: string;
	entryId: string;
	createdAt: number;
	/** 同线上一个存档；分叉首存则为分叉源存档 id */
	parentSaveId?: string;
	/** 当前叶所在分支是否经过此存档 */
	onCurrentBranch: boolean;
	worldlineId: string;
}

interface WorldlineLine {
	id: string;
	name: string;
	/** 分叉源存档 id（主线无） */
	forkFromSaveId?: string;
	saves: WorldlineSaveNode[];
}

export interface WorldlineView {
	lines: WorldlineLine[];
	/** 当前分支上最近的存档 id */
	currentSaveId: string | null;
	leafEntryId: string | null;
	/** 自动投影的会话回合树（V2 画布用；可选以保持旧单测/旧调用兼容） */
	graph?: AutoWorldlineGraph;
}

export interface AutoTreeEntry extends TreeEntryLite {
	/** message 条目的 role（user / assistant / custom / toolResult 等） */
	role?: string;
	/** 提取好的纯文本摘要（用户输入或角色回复） */
	text?: string;
	/** assistant 条目的 stopReason（stop / length / toolUse / error / aborted） */
	stopReason?: string;
	/** 是否为报错/中止条目（不计入成功正文节点） */
	isError?: boolean;
}

export interface AutoWorldlineBookmark {
	id: string;
	name: string;
	worldlineId: string;
	worldlineName: string;
}

export interface AutoWorldlineNode {
	/** 节点稳定 id（等于代表条目的 entryId） */
	id: string;
	/** 父节点 id（无则为根） */
	parentId: string | null;
	/** 节点类型：开场白 / 完整回合（用户输入+可选回复） / 并列回复变体（swipe 分叉） */
	kind: "greeting" | "turn" | "reply";
	/** 跳转目标 entryId（落在回合末尾的 rp-state / rp-save / assistant 上，确保状态对齐） */
	jumpEntryId: string;
	/** 1-based 楼层/深度（开场白为 0） */
	floor: number;
	/** 用户输入预览 */
	userPreview: string;
	/** 角色回复预览 */
	replyPreview: string;
	/** 创建时间戳（ms） */
	createdAt: number;
	/** 是否在当前叶到根的路径上 */
	onCurrentBranch: boolean;
	/** 是否为当前叶所在的最深节点 */
	isCurrent: boolean;
	/** 若该节点区间内有未软删的手动 /store 存档，附带书签信息 */
	bookmark?: AutoWorldlineBookmark;
}

export interface AutoWorldlineGraph {
	nodes: AutoWorldlineNode[];
	currentNodeId: string | null;
	/** 叶子分支总数（世界线条数） */
	branchCount: number;
	leafEntryId: string | null;
}

export interface TreeEntryLite {
	id: string;
	parentId: string | null;
	type: string;
	customType?: string;
	data?: unknown;
	timestamp?: string;
}

const newId = () => randomBytes(8).toString("hex");

function emptyMeta(): WorldlineMeta {
	return { deletedSaveIds: [], worldlineNames: {} };
}

export function loadWorldlineMeta(file: string): WorldlineMeta {
	try {
		const raw = readJsonFile(file) as Partial<WorldlineMeta>;
		return {
			deletedSaveIds: Array.isArray(raw.deletedSaveIds)
				? raw.deletedSaveIds.filter((x): x is string => typeof x === "string")
				: [],
			worldlineNames:
				raw.worldlineNames && typeof raw.worldlineNames === "object" && !Array.isArray(raw.worldlineNames)
					? Object.fromEntries(
							Object.entries(raw.worldlineNames).filter(
								(kv): kv is [string, string] => typeof kv[0] === "string" && typeof kv[1] === "string",
							),
						)
					: {},
		};
	} catch {
		return emptyMeta();
	}
}

export function saveWorldlineMeta(file: string, meta: WorldlineMeta): void {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(meta, null, "\t"), "utf8");
}

export function softDeleteSave(meta: WorldlineMeta, saveId: string): WorldlineMeta {
	if (meta.deletedSaveIds.includes(saveId)) return meta;
	return { ...meta, deletedSaveIds: [...meta.deletedSaveIds, saveId] };
}

export function renameWorldline(meta: WorldlineMeta, worldlineId: string, name: string): WorldlineMeta {
	const n = name.trim();
	if (!n) return meta;
	return { ...meta, worldlineNames: { ...meta.worldlineNames, [worldlineId]: n } };
}

/** 从会话 entries 抽出存档（不含已软删） */
export function extractSaves(entries: TreeEntryLite[], meta: WorldlineMeta = emptyMeta()): SaveOnTree[] {
	const deleted = new Set(meta.deletedSaveIds);
	const out: SaveOnTree[] = [];
	for (const e of entries) {
		if (e.type !== "custom" || e.customType !== RP_SAVE_TYPE) continue;
		const d = parseSaveData(e.data);
		if (!d || deleted.has(d.id)) continue;
		out.push({
			...d,
			entryId: e.id,
			treeParentId: e.parentId,
			timestamp: e.timestamp,
		});
	}
	return out;
}

function parseSaveData(raw: unknown): SaveData | null {
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	if (typeof o.id !== "string" || typeof o.name !== "string") return null;
	if (typeof o.worldlineId !== "string" || typeof o.worldlineName !== "string") return null;
	if (typeof o.createdAt !== "number") return null;
	return {
		id: o.id,
		name: o.name,
		worldlineId: o.worldlineId,
		worldlineName: o.worldlineName,
		...(typeof o.parentSaveId === "string" ? { parentSaveId: o.parentSaveId } : {}),
		...(typeof o.forkFromSaveId === "string" ? { forkFromSaveId: o.forkFromSaveId } : {}),
		createdAt: o.createdAt,
	};
}

/** 默认存档名 */
export function defaultSaveName(now = Date.now()): string {
	const d = new Date(now);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `存档 ${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * 规划新存档的世界线归属。
 *
 * @param branchEntryIds 当前叶→根路径上的 entry id（任意序；内部会用 set）
 * @param allSaves 全树存档（已滤软删）
 * @param prevOnBranch 当前分支上最近的存档（不含将写入的新点）
 */
export function planNewSave(opts: {
	name: string;
	prevOnBranch: SaveOnTree | null;
	/** 当前分支 entry id 集合 */
	branchEntryIds: Set<string>;
	allSaves: SaveOnTree[];
	/** entryId → 祖先 id 链（含自身），用于判断「某存档是否在 prev 分叉的其他后继上」 */
	ancestorsOf: (entryId: string) => Set<string>;
	now?: number;
}): SaveData {
	const now = opts.now ?? Date.now();
	const name = opts.name.trim() || defaultSaveName(now);
	const id = newId();
	const prev = opts.prevOnBranch;

	if (!prev) {
		return {
			id,
			name,
			worldlineId: newId(),
			worldlineName: "主线",
			createdAt: now,
		};
	}

	// prev 之后是否存在「不在当前分支上」的存档 → 曾走出过另一条后续；本次若是分叉后首存则开新线。
	// 调用方应传入 latestSaveOnBranch 作为 prev（当前线上最近钉），故不会再有「prev 之后的同线存档」。
	const divergent = opts.allSaves.filter((s) => {
		if (s.id === prev.id) return false;
		if (opts.branchEntryIds.has(s.entryId)) return false;
		return opts.ancestorsOf(s.entryId).has(prev.entryId);
	});

	if (divergent.length > 0) {
		const forkCount = new Set(
			opts.allSaves.filter((s) => s.forkFromSaveId === prev.id).map((s) => s.worldlineId),
		).size;
		return {
			id,
			name,
			worldlineId: newId(),
			worldlineName: `从「${prev.name}」分出 · 线${forkCount + 2}`,
			parentSaveId: prev.id,
			forkFromSaveId: prev.id,
			createdAt: now,
		};
	}

	// 同线延长
	return {
		id,
		name,
		worldlineId: prev.worldlineId,
		worldlineName: prev.worldlineName,
		parentSaveId: prev.id,
		...(prev.forkFromSaveId ? { forkFromSaveId: prev.forkFromSaveId } : {}),
		createdAt: now,
	};
}

/** 当前分支上最近的存档 */
export function latestSaveOnBranch(saves: SaveOnTree[], branchEntryIds: Set<string>): SaveOnTree | null {
	const on = saves.filter((s) => branchEntryIds.has(s.entryId));
	if (on.length === 0) return null;
	on.sort((a, b) => b.createdAt - a.createdAt);
	return on[0];
}

/** 按名或 id 查找（精确名优先，其次唯一前缀） */
export function findSave(saves: SaveOnTree[], query: string): SaveOnTree | null {
	const q = query.trim();
	if (!q) return null;
	const byId = saves.find((s) => s.id === q || s.entryId === q);
	if (byId) return byId;
	const exact = saves.filter((s) => s.name === q);
	if (exact.length === 1) return exact[0];
	if (exact.length > 1) return exact.sort((a, b) => b.createdAt - a.createdAt)[0];
	const pref = saves.filter((s) => s.name.startsWith(q));
	if (pref.length === 1) return pref[0];
	return null;
}

/** 组装前端/命令展示用视图 */
export function buildWorldlineView(
	saves: SaveOnTree[],
	meta: WorldlineMeta,
	branchEntryIds: Set<string>,
	leafEntryId: string | null,
): WorldlineView {
	const byLine = new Map<string, SaveOnTree[]>();
	for (const s of saves) {
		const list = byLine.get(s.worldlineId) ?? [];
		list.push(s);
		byLine.set(s.worldlineId, list);
	}

	const lines: WorldlineLine[] = [];
	for (const [id, list] of byLine) {
		list.sort((a, b) => a.createdAt - b.createdAt);
		const sample = list[0];
		const name = meta.worldlineNames[id] || sample.worldlineName || "世界线";
		lines.push({
			id,
			name,
			...(sample.forkFromSaveId ? { forkFromSaveId: sample.forkFromSaveId } : {}),
			saves: list.map((s, i) => {
				// 同线首存：若从别的节点分叉，父 = 分叉源；否则无父（根）
				// 同线后续：父 = 同线前一个存档（parentSaveId 或按序前驱）
				const parentSaveId =
					s.parentSaveId ??
					(i === 0 ? sample.forkFromSaveId : list[i - 1]?.id);
				return {
					id: s.id,
					name: s.name,
					entryId: s.entryId,
					createdAt: s.createdAt,
					...(parentSaveId ? { parentSaveId } : {}),
					onCurrentBranch: branchEntryIds.has(s.entryId),
					worldlineId: id,
				};
			}),
		});
	}

	// 主线（无 fork）在前，其余按首存时间
	lines.sort((a, b) => {
		const af = a.forkFromSaveId ? 1 : 0;
		const bf = b.forkFromSaveId ? 1 : 0;
		if (af !== bf) return af - bf;
		const at = a.saves[0]?.createdAt ?? 0;
		const bt = b.saves[0]?.createdAt ?? 0;
		return at - bt;
	});

	const current = latestSaveOnBranch(saves, branchEntryIds);

	return {
		lines,
		currentSaveId: current?.id ?? null,
		leafEntryId,
	};
}

/**
 * 视图摊平成「一张按时间排的存档表」——工具面（worldline_list）要表不要树。
 *
 * 线名在此下沉到每条存档上：`WorldlineSaveNode` 只带 `worldlineId`，消费端各自回查
 * `lines` 必然各写一遍。助手侧那份就写错了（读的是不存在的顶层 `view.saves`，
 * 恒得空表 → 工具永远回「尚无存档」），故摊平归此处一份，两面共用。
 */
export function flattenWorldlineSaves(view: WorldlineView): {
	saves: Array<WorldlineSaveNode & { worldlineName: string }>;
	currentSaveId: string | null;
} {
	const saves = view.lines
		.flatMap((l) => l.saves.map((s) => ({ ...s, worldlineName: l.name })))
		.sort((a, b) => a.createdAt - b.createdAt);
	return { saves, currentSaveId: view.currentSaveId };
}

/**
 * 从扁平 entries 建 parent→children 与 ancestors 查询。
 * 供扩展/ host 注入 planNewSave。
 */
export function buildAncestryIndex(entries: TreeEntryLite[]): {
	ancestorsOf: (entryId: string) => Set<string>;
	branchIdsFromLeaf: (leafId: string | null) => Set<string>;
} {
	const parent = new Map<string, string | null>();
	for (const e of entries) parent.set(e.id, e.parentId);

	const cache = new Map<string, Set<string>>();
	const ancestorsOf = (entryId: string): Set<string> => {
		const hit = cache.get(entryId);
		if (hit) return hit;
		const set = new Set<string>();
		let cur: string | null | undefined = entryId;
		const guard = new Set<string>();
		while (cur && !guard.has(cur)) {
			guard.add(cur);
			set.add(cur);
			cur = parent.has(cur) ? parent.get(cur)! : null;
		}
		cache.set(entryId, set);
		return set;
	};

	const branchIdsFromLeaf = (leafId: string | null): Set<string> => {
		if (!leafId) return new Set();
		return ancestorsOf(leafId);
	};

	return { ancestorsOf, branchIdsFromLeaf };
}

/** TUI / 通知用的纯文本时间线 */
export function formatWorldlineText(view: WorldlineView): string {
	if (view.lines.length === 0) return "尚无存档。用 /store 在当前剧情点钉一个存档。";
	const lines: string[] = ["世界线：", ""];
	for (const line of view.lines) {
		lines.push(`◆ ${line.name}`);
		for (const s of line.saves) {
			const mark = s.onCurrentBranch ? (s.id === view.currentSaveId ? "●" : "○") : "·";
			const cur = s.id === view.currentSaveId ? " ← 当前" : s.onCurrentBranch ? "" : "";
			lines.push(`  ${mark} ${s.name}${cur}`);
		}
		lines.push("");
	}
	lines.push("提示：/back <存档名> 回档；/store [名] 存档。");
	return lines.join("\n").trimEnd();
}

/* ==================== V2 自动会话树投影 ==================== */

const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const FENCE_BLOCK_RE = /```[\s\S]*?```/g;

function cleanPreview(raw: string | undefined, maxLen: number): string {
	if (!raw) return "";
	const s = raw
		.replace(THINK_BLOCK_RE, " ")
		.replace(FENCE_BLOCK_RE, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!s) return "";
	return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function parseEntryTime(ts: string | undefined): number {
	if (!ts) return 0;
	const n = Date.parse(ts);
	return Number.isFinite(n) ? n : 0;
}

function isUserEntry(e: AutoTreeEntry): boolean {
	return e.type === "message" && e.role === "user";
}

function isGreetingEntry(e: AutoTreeEntry): boolean {
	return (
		(e.type === "custom_message" && e.customType === "rp-greeting") ||
		(e.type === "message" && e.role === "custom" && e.customType === "rp-greeting")
	);
}

function isSuccessfulReplyEntry(e: AutoTreeEntry): boolean {
	if (e.isError) return false;
	if (e.stopReason === "error" || e.stopReason === "aborted" || e.stopReason === "toolUse") return false;
	const isRoleMatch =
		(e.type === "message" && e.role === "assistant") ||
		(e.type === "message" && e.role === "custom" && e.customType === "rp-edited-reply") ||
		(e.type === "custom_message" && e.customType === "rp-edited-reply");
	if (!isRoleMatch) return false;
	return cleanPreview(e.text, 56).length > 0;
}

/**
 * 从完整会话树自动投影出「回合节点树」（世界线 V2 画布数据）。
 *
 * 规则：
 * - 每条 `user` 消息起一个 `turn` 节点；开场白起一个 `greeting` 节点。
 * - 若一条 `user` 消息下只有一条回复链（无 swipe 分叉），把紧随的回复与 trailing metadata
 *   （`rp-state` / `rp-save` / `liyuan-story-checkpoint` 等）折叠进同一个 `turn` 节点，
 *   `jumpEntryId` 指向该回合最末的对齐条目。
 * - 若一条 `user` 消息下存在多个并列回复分支（swipe / reroll），`user` 节点本身作为分叉点，
 *   每个并列回复分支生成 `reply` 子节点。
 * - 手动 `/store`（`rp-save`）自动融合为对应节点上的 `bookmark` 书签。
 */
export function buildAutoWorldlineGraph(
	entries: AutoTreeEntry[],
	meta: WorldlineMeta = emptyMeta(),
	leafEntryId: string | null = null,
): AutoWorldlineGraph {
	if (entries.length === 0) {
		return { nodes: [], currentNodeId: null, branchCount: 0, leafEntryId };
	}

	const byId = new Map<string, AutoTreeEntry>();
	const children = new Map<string | null, AutoTreeEntry[]>();
	for (const e of entries) {
		byId.set(e.id, e);
		const pid = e.parentId && byId.has(e.parentId) ? e.parentId : e.parentId;
		const list = children.get(pid ?? null) ?? [];
		list.push(e);
		children.set(pid ?? null, list);
	}
	// 修正乱序 parent：如果 parentId 不在 byId 中，视为根
	const roots: AutoTreeEntry[] = [];
	for (const e of entries) {
		if (!e.parentId || !byId.has(e.parentId)) {
			roots.push(e);
		}
	}

	// 建立 rp-save 查找表（entryId → bookmark）
	const saves = extractSaves(entries, meta);
	const saveByEntryId = new Map<string, AutoWorldlineBookmark>();
	for (const s of saves) {
		const wlName = meta.worldlineNames[s.worldlineId] || s.worldlineName || "世界线";
		saveByEntryId.set(s.entryId, {
			id: s.id,
			name: s.name,
			worldlineId: s.worldlineId,
			worldlineName: wlName,
		});
	}

	const { branchIdsFromLeaf } = buildAncestryIndex(entries);
	const branchIds = branchIdsFromLeaf(leafEntryId);

	const nodes: AutoWorldlineNode[] = [];
	/** 记录每个折叠节点吞并的 raw entry ids，用于判定 onCurrentBranch */
	const nodeEntries = new Map<string, string[]>();

	const getKids = (id: string): AutoTreeEntry[] => children.get(id) ?? [];

	/**
	 * 沿单链向下吞并 trailing 非 user、非 greeting、非成功正文回复的元数据/工具条目，
	 * 返回最终停靠的 entry、吞并过的书签、以及下一步要递归的子节点列表。
	 */
	const absorbTail = (
		start: AutoTreeEntry,
		covered: string[],
		bookmarkRef: { bm?: AutoWorldlineBookmark },
	): { tail: AutoTreeEntry; nextChildren: AutoTreeEntry[] } => {
		let cur = start;
		while (true) {
			const bm = saveByEntryId.get(cur.id);
			if (bm) bookmarkRef.bm = bm;
			const kids = getKids(cur.id);
			if (kids.length === 1 && !isUserEntry(kids[0]) && !isGreetingEntry(kids[0]) && !isSuccessfulReplyEntry(kids[0])) {
				cur = kids[0];
				covered.push(cur.id);
				continue;
			}
			return { tail: cur, nextChildren: kids };
		}
	};

	/**
	 * 从某个 user 条目出发，穿透中间工具调用（toolUse / toolResult / rp-process）与报错重试，
	 * 收集在遇到下一条 user 之前所有「成功返回正文」的回复条目及其覆盖的中间路径。
	 */
	const collectSuccessfulReplies = (
		userEntry: AutoTreeEntry,
	): Array<{ reply: AutoTreeEntry; pathIds: string[]; bookmark?: AutoWorldlineBookmark }> => {
		const results: Array<{ reply: AutoTreeEntry; pathIds: string[]; bookmark?: AutoWorldlineBookmark }> = [];
		const dfs = (cur: AutoTreeEntry, pathIds: string[], bm?: AutoWorldlineBookmark) => {
			for (const k of getKids(cur.id)) {
				if (isUserEntry(k) || isGreetingEntry(k)) continue;
				const nextBm = saveByEntryId.get(k.id) ?? bm;
				if (isSuccessfulReplyEntry(k)) {
					results.push({ reply: k, pathIds: [...pathIds, k.id], bookmark: nextBm });
					continue;
				}
				// 报错/中止条目若无有效后续，直接剪枝；若有后续（极少见）继续穿透
				dfs(k, [...pathIds, k.id], nextBm);
			}
		};
		dfs(userEntry, [userEntry.id], saveByEntryId.get(userEntry.id));
		return results;
	};

	const walk = (entry: AutoTreeEntry, parentNodeId: string | null, depth: number): void => {
		if (isGreetingEntry(entry)) {
			const covered = [entry.id];
			const bmRef: { bm?: AutoWorldlineBookmark } = {};
			const { tail, nextChildren } = absorbTail(entry, covered, bmRef);
			const node: AutoWorldlineNode = {
				id: entry.id,
				parentId: parentNodeId,
				kind: "greeting",
				jumpEntryId: tail.id,
				floor: 0,
				userPreview: "",
				replyPreview: cleanPreview(entry.text, 56),
				createdAt: parseEntryTime(entry.timestamp),
				onCurrentBranch: false,
				isCurrent: false,
				...(bmRef.bm ? { bookmark: bmRef.bm } : {}),
			};
			nodes.push(node);
			nodeEntries.set(node.id, covered);
			for (const c of nextChildren) walk(c, node.id, 1);
			return;
		}

		if (isUserEntry(entry)) {
			const replies = collectSuccessfulReplies(entry);
			// 未成功返回正文（例如报错、中止、空回复）：不生成世界线节点，直接剪枝
			if (replies.length === 0) return;

			// 情况 A：只有 1 条成功回复 → 折叠成单个 turn 节点
			if (replies.length === 1) {
				const { reply, pathIds, bookmark } = replies[0];
				const covered = [...pathIds];
				const bmRef: { bm?: AutoWorldlineBookmark } = { bm: bookmark };
				const { tail, nextChildren } = absorbTail(reply, covered, bmRef);
				const node: AutoWorldlineNode = {
					id: entry.id,
					parentId: parentNodeId,
					kind: "turn",
					jumpEntryId: tail.id,
					floor: depth,
					userPreview: cleanPreview(entry.text, 44),
					replyPreview: cleanPreview(reply.text, 56),
					createdAt: parseEntryTime(entry.timestamp) || parseEntryTime(reply.timestamp),
					onCurrentBranch: false,
					isCurrent: false,
					...(bmRef.bm ? { bookmark: bmRef.bm } : {}),
				};
				nodes.push(node);
				nodeEntries.set(node.id, covered);
				for (const c of nextChildren) walk(c, node.id, depth + 1);
				return;
			}

			// 情况 B：存在多条成功回复（swipe / reroll）→ user 成主节点，每条成功回复各自成 reply 子节点
			const userBm = saveByEntryId.get(entry.id);
			const userNode: AutoWorldlineNode = {
				id: entry.id,
				parentId: parentNodeId,
				kind: "turn",
				jumpEntryId: entry.id,
				floor: depth,
				userPreview: cleanPreview(entry.text, 44),
				replyPreview: "",
				createdAt: parseEntryTime(entry.timestamp),
				onCurrentBranch: false,
				isCurrent: false,
				...(userBm ? { bookmark: userBm } : {}),
			};
			nodes.push(userNode);
			nodeEntries.set(userNode.id, [entry.id]);

			for (const { reply, pathIds, bookmark } of replies) {
				const covered = pathIds.filter((id) => id !== entry.id);
				const bmRef: { bm?: AutoWorldlineBookmark } = { bm: bookmark };
				const { tail, nextChildren } = absorbTail(reply, covered, bmRef);
				const replyNode: AutoWorldlineNode = {
					id: reply.id,
					parentId: userNode.id,
					kind: "reply",
					jumpEntryId: tail.id,
					floor: depth + 1,
					userPreview: "",
					replyPreview: cleanPreview(reply.text, 56),
					createdAt: parseEntryTime(reply.timestamp),
					onCurrentBranch: false,
					isCurrent: false,
					...(bmRef.bm ? { bookmark: bmRef.bm } : {}),
				};
				nodes.push(replyNode);
				nodeEntries.set(replyNode.id, covered);
				for (const c of nextChildren) walk(c, replyNode.id, depth + 2);
			}
			return;
		}

		if (isSuccessfulReplyEntry(entry)) {
			const covered = [entry.id];
			const bmRef: { bm?: AutoWorldlineBookmark } = {};
			const { tail, nextChildren } = absorbTail(entry, covered, bmRef);
			const node: AutoWorldlineNode = {
				id: entry.id,
				parentId: parentNodeId,
				kind: "reply",
				jumpEntryId: tail.id,
				floor: depth,
				userPreview: "",
				replyPreview: cleanPreview(entry.text, 56),
				createdAt: parseEntryTime(entry.timestamp),
				onCurrentBranch: false,
				isCurrent: false,
				...(bmRef.bm ? { bookmark: bmRef.bm } : {}),
			};
			nodes.push(node);
			nodeEntries.set(node.id, covered);
			for (const c of nextChildren) walk(c, node.id, depth + 1);
			return;
		}

		// 其他引擎内部根/中间条目（rp-card / model_change / compaction / 报错残留）：透明穿透
		for (const c of getKids(entry.id)) {
			walk(c, parentNodeId, depth);
		}
	};

	for (const r of roots) {
		walk(r, null, 1);
	}

	// 计算 onCurrentBranch 与 isCurrent
	const hasChildren = new Set<string>();
	for (const n of nodes) {
		if (n.parentId) hasChildren.add(n.parentId);
	}

	let currentNodeId: string | null = null;
	let currentDepth = -1;
	for (const n of nodes) {
		const covered = nodeEntries.get(n.id) ?? [n.id, n.jumpEntryId];
		n.onCurrentBranch = covered.some((id) => branchIds.has(id));
		if (n.onCurrentBranch && n.floor >= currentDepth) {
			currentDepth = n.floor;
			currentNodeId = n.id;
		}
	}
	if (currentNodeId) {
		const cur = nodes.find((n) => n.id === currentNodeId);
		if (cur) cur.isCurrent = true;
	}

	const leafNodes = nodes.filter((n) => !hasChildren.has(n.id));
	return {
		nodes,
		currentNodeId,
		branchCount: leafNodes.length,
		leafEntryId,
	};
}

/** CLI / 通知用的自动世界线树纯文本视图 */
export function formatAutoWorldlineText(graph: AutoWorldlineGraph): string {
	if (graph.nodes.length === 0) {
		return "尚无对话节点。发送第一条消息后，世界线会自动生长。";
	}
	const children = new Map<string | null, AutoWorldlineNode[]>();
	for (const n of graph.nodes) {
		const list = children.get(n.parentId) ?? [];
		list.push(n);
		children.set(n.parentId, list);
	}
	for (const list of children.values()) {
		list.sort((a, b) => {
			if (a.onCurrentBranch !== b.onCurrentBranch) return a.onCurrentBranch ? -1 : 1;
			return a.createdAt - b.createdAt;
		});
	}

	const out: string[] = [`世界线（${graph.nodes.length} 个节点 · ${graph.branchCount} 条分支）：`, ""];
	const render = (node: AutoWorldlineNode, prefix: string, isLast: boolean, isRoot: boolean) => {
		const branch = isRoot ? "" : isLast ? "└─ " : "├─ ";
		const mark = node.isCurrent ? "●" : node.onCurrentBranch ? "○" : "·";
		const tag = node.kind === "greeting" ? "开场" : node.kind === "reply" ? "变体" : `#${node.floor}`;
		const title = node.userPreview || node.replyPreview || "（空）";
		const bm = node.bookmark ? ` [★ ${node.bookmark.name}]` : "";
		const cur = node.isCurrent ? " ← 当前" : "";
		out.push(`${prefix}${branch}${mark} ${tag} ${title}${bm} (${node.jumpEntryId.slice(0, 8)})${cur}`);
		const kids = children.get(node.id) ?? [];
		const nextPrefix = isRoot ? "" : prefix + (isLast ? "   " : "│  ");
		kids.forEach((k, i) => render(k, nextPrefix, i === kids.length - 1, false));
	};

	const roots = children.get(null) ?? [];
	roots.forEach((r, i) => render(r, "", i === roots.length - 1, true));
	out.push("");
	out.push("提示：/back <节点ID前缀或存档名> 跳转到任意节点。");
	return out.join("\n").trimEnd();
}
