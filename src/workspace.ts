/**
 * V3 工作区生命周期与双库流转管理（docs/PLAN-CARD-WORKSPACE-V3.md §2–§3）。
 *
 * 物理布局（零断卷兼容 docker-compose.yml）：
 * - 角色卡库（原包仓）：`<cwd>/assets/cards/`
 * - 共享世界书库：`<cwd>/assets/lorebooks/`
 * - 项目层工作区根：`<cwd>/cards/<workspaceId>/`（以 `.liyuan/workspace.json` 为 V3 身份标志）
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";

import { copyPathSafe } from "./fs-copy.ts";
import { readJsonFile } from "./jsonio.ts";
import { CARDS_ROOT, DIRS, folderSafe, insidePath, nameSafe } from "./paths.ts";
import { packWorkspaceToCard, unpackCardBufferToDir, unpackCardFileToDir, type PackWorkspaceOptions } from "./workspace-codec.ts";
import { WorkspaceRepo } from "./workspace-store/repo.ts";
import { readAnyLoreBook, safeFileStem, saveLoreBookToLibrary } from "./workspace-lore.ts";
import {
	LIBRARY_CARDS_DIR,
	LIBRARY_LOREBOOKS_DIR,
	WORKSPACE_VERSION,
	WS_AGENTS_FILE,
	WS_AGENT_SESSIONS_DIR,
	WS_APPEND_SYSTEM_FILE,
	WS_CARD_FILE,
	WS_COMPAT_FILE,
	WS_COVER_FILE,
	WS_DRAFTS_DIR,
	WS_GREETINGS_DIR,
	WS_HISTORY_DIR,
	WS_LORE_DIR,
	WS_MEMORY_DIR,
	WS_META_DIR,
	WS_META_FILE,
	WS_PANELS_DIR,
	WS_PANELS_FILE,
	WS_PRESET_DIR,
	WS_PROFILE_DIR,
	WS_RECAP_FILE,
	WS_RECAP_JSON_FILE,
	WS_REPO_DIR,
	WS_SCRIPT_DATA_DIR,
	WS_SCRIPTS_DIR,
	WS_SESSIONS_DIR,
	WS_SKILLS_DIR,
	WS_STATE_DIR,
	WS_STATE_FILE,
	WS_STORY_DIR,
	WS_UI_DIR,
	WS_VECTOR_MEMORY_DIR,
	WS_WORLDLINE_FILE,
	type WorkspaceCardJson,
	type WorkspaceInfo,
	type WorkspaceMeta,
	type WorkspacePaths,
} from "./workspace-types.ts";

export function workspacesRoot(cwd: string): string {
	return join(cwd, CARDS_ROOT);
}

export function libraryCardsRoot(cwd: string): string {
	return join(cwd, LIBRARY_CARDS_DIR);
}

export function libraryLorebooksRoot(cwd: string): string {
	return join(cwd, LIBRARY_LOREBOOKS_DIR);
}

export function workspaceDirOf(cwd: string, workspaceId: string): string {
	return join(workspacesRoot(cwd), workspaceId);
}

export function workspacePaths(dirAbs: string): WorkspacePaths {
	const metaDir = join(dirAbs, WS_META_DIR);
	const stateDir = join(metaDir, WS_STATE_DIR);
	return {
		dir: dirAbs,
		coverFile: join(dirAbs, WS_COVER_FILE),
		cardFile: join(dirAbs, WS_CARD_FILE),
		agentsFile: join(dirAbs, WS_AGENTS_FILE),
		appendSystemFile: join(dirAbs, WS_APPEND_SYSTEM_FILE),
		profileDir: join(dirAbs, WS_PROFILE_DIR),
		greetingsDir: join(dirAbs, WS_GREETINGS_DIR),
		loreDir: join(dirAbs, WS_LORE_DIR),
		uiDir: join(dirAbs, WS_UI_DIR),
		scriptsDir: join(dirAbs, WS_SCRIPTS_DIR),
		memoryDir: join(dirAbs, WS_MEMORY_DIR),
		storyDir: join(dirAbs, WS_STORY_DIR),
		skillsDir: join(dirAbs, WS_SKILLS_DIR),
		presetDir: join(dirAbs, WS_PRESET_DIR),
		metaDir,
		metaFile: join(metaDir, WS_META_FILE),
		compatFile: join(metaDir, WS_COMPAT_FILE),
		sessionsDir: join(metaDir, WS_SESSIONS_DIR),
		agentSessionsDir: join(metaDir, WS_AGENT_SESSIONS_DIR),
		draftsDir: join(metaDir, WS_DRAFTS_DIR),
		stateDir,
		stateFile: join(stateDir, WS_STATE_FILE),
		worldlineFile: join(stateDir, WS_WORLDLINE_FILE),
		panelsFile: join(stateDir, WS_PANELS_FILE),
		scriptDataDir: join(stateDir, WS_SCRIPT_DATA_DIR),
		vectorMemoryDir: join(metaDir, WS_VECTOR_MEMORY_DIR),
		recapFile: join(metaDir, WS_RECAP_FILE),
		recapJsonFile: join(metaDir, WS_RECAP_JSON_FILE),
		historyDir: join(metaDir, WS_HISTORY_DIR),
		repoDir: join(metaDir, WS_REPO_DIR),
	};
}

/** 判断一个目录是否为已初始化的 V3 明文工作区 */
export function isV3WorkspaceDir(dirAbs: string): boolean {
	if (!existsSync(dirAbs)) return false;
	const metaFile = join(dirAbs, WS_META_DIR, WS_META_FILE);
	return existsSync(metaFile);
}

const wsMetaFileCache = new Map<string, { sig: string; meta: WorkspaceMeta | null }>();
const wsCardFileCache = new Map<string, { sig: string; card: WorkspaceCardJson }>();
const wsListCache = new Map<string, { at: number; rootMtime: number; list: WorkspaceInfo[] }>();
const WS_LIST_CACHE_TTL_MS = 1500;

/** 精准失效工作区列表与单目录元信息缓存（建/改/删/切工作区或会话变动时调用） */
export function invalidateWorkspaceListCache(cwd?: string, wsDir?: string): void {
	if (cwd) {
		wsListCache.delete(resolve(cwd));
	} else {
		wsListCache.clear();
	}
	if (wsDir) {
		wsMetaFileCache.delete(join(wsDir, WS_META_DIR, WS_META_FILE));
		wsCardFileCache.delete(join(wsDir, WS_CARD_FILE));
	}
}

export function readWorkspaceMeta(dirAbs: string): WorkspaceMeta | null {
	const metaFile = join(dirAbs, WS_META_DIR, WS_META_FILE);
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(metaFile);
	} catch {
		wsMetaFileCache.delete(metaFile);
		return null;
	}
	const sig = `${Math.trunc(st.mtimeMs)}:${st.size}`;
	const hit = wsMetaFileCache.get(metaFile);
	if (hit && hit.sig === sig) {
		return hit.meta ? { ...hit.meta } : null;
	}
	try {
		const raw = readJsonFile(metaFile) as Partial<WorkspaceMeta>;
		if (!raw || typeof raw !== "object") {
			wsMetaFileCache.set(metaFile, { sig, meta: null });
			return null;
		}
		const id = basename(dirAbs);
		const meta: WorkspaceMeta = {
			version: WORKSPACE_VERSION,
			id,
			name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id,
			mode: raw.mode === "agent" ? "agent" : "roleplay",
			...(raw.lastMode === "agent" || raw.lastMode === "roleplay" ? { lastMode: raw.lastMode } : {}),
			...(raw.agentSessionsMigrated === true ? { agentSessionsMigrated: true } : {}),
			...(typeof raw.sourceCard === "string" && raw.sourceCard ? { sourceCard: raw.sourceCard } : {}),
			...(typeof raw.legacyCardRef === "string" && raw.legacyCardRef ? { legacyCardRef: raw.legacyCardRef } : {}),
			...(typeof raw.greetingIndex === "number" ? { greetingIndex: raw.greetingIndex } : {}),
			...(typeof raw.greeting === "boolean" ? { greeting: raw.greeting } : {}),
			...(typeof raw.skinEnabled === "boolean" ? { skinEnabled: raw.skinEnabled } : {}),
			...(raw.constantLoreMode === "auto" || raw.constantLoreMode === "inline" || raw.constantLoreMode === "index"
				? { constantLoreMode: raw.constantLoreMode }
				: {}),
			...(typeof raw.userName === "string" ? { userName: raw.userName } : {}),
			...(typeof raw.userPersona === "string" ? { userPersona: raw.userPersona } : {}),
			...(Array.isArray(raw.sandboxAllow) ? { sandboxAllow: raw.sandboxAllow } : {}),
			...(Array.isArray(raw.sandboxBashAllow) ? { sandboxBashAllow: raw.sandboxBashAllow } : {}),
			createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
			...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
		};
		wsMetaFileCache.set(metaFile, { sig, meta });
		return { ...meta };
	} catch {
		wsMetaFileCache.set(metaFile, { sig, meta: null });
		return null;
	}
}

export function writeWorkspaceMeta(dirAbs: string, meta: WorkspaceMeta): void {
	const p = workspacePaths(dirAbs);
	mkdirSync(p.metaDir, { recursive: true });
	const resolvedId = typeof meta.id === "string" && meta.id.trim() ? meta.id.trim() : basename(dirAbs);
	writeFileSync(p.metaFile, `${JSON.stringify({ ...meta, version: WORKSPACE_VERSION, id: resolvedId }, null, "\t")}\n`, "utf8");
	wsMetaFileCache.delete(p.metaFile);
	wsListCache.clear();
}

function readWorkspaceCardMeta(dirAbs: string, fallbackName: string): WorkspaceCardJson {
	const cardFile = join(dirAbs, WS_CARD_FILE);
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(cardFile);
	} catch {
		wsCardFileCache.delete(cardFile);
		return { name: fallbackName };
	}
	const sig = `${Math.trunc(st.mtimeMs)}:${st.size}`;
	const hit = wsCardFileCache.get(cardFile);
	if (hit && hit.sig === sig) {
		return { ...hit.card, name: hit.card.name || fallbackName };
	}
	try {
		const raw = readJsonFile(cardFile) as Partial<WorkspaceCardJson>;
		const card: WorkspaceCardJson = {
			...raw,
			name: typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : fallbackName,
		};
		wsCardFileCache.set(cardFile, { sig, card });
		return { ...card };
	} catch {
		return { name: fallbackName };
	}
}

function sessionStatsIn(sessionsDirs: string[], fallbackDir: string): { count: number; modified: number } {
	let count = 0;
	let modified = 0;
	for (const sessionsDir of sessionsDirs) {
		if (!existsSync(sessionsDir)) continue;
		try {
			for (const ent of readdirSync(sessionsDir, { withFileTypes: true })) {
				if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
				count += 1;
				try {
					const m = statSync(join(sessionsDir, ent.name)).mtimeMs;
					if (m > modified) modified = m;
				} catch {
					/* ignore */
				}
			}
		} catch {
			/* ignore */
		}
	}
	if (!modified) {
		try {
			modified = statSync(fallbackDir).mtimeMs;
		} catch {
			modified = 0;
		}
	}
	return { count, modified };
}

/** 构造单个工作区的完整信息快照 */
export function inspectWorkspace(dirAbs: string): WorkspaceInfo | null {
	const meta = readWorkspaceMeta(dirAbs);
	if (!meta) return null;
	const paths = workspacePaths(dirAbs);
	const card = readWorkspaceCardMeta(dirAbs, meta.name);
	const { count, modified } = sessionStatsIn([paths.sessionsDir, paths.agentSessionsDir], dirAbs);
	return {
		id: meta.id,
		dir: dirAbs,
		meta,
		card,
		paths,
		hasCover: existsSync(paths.coverFile),
		sessionCount: count,
		modified,
	};
}

/** 枚举全部 V3 工作区（按最近活跃时间倒序；带列表短缓存 + 文件级 meta/card 缓存，300+ 工作区 < 20ms） */
export function listWorkspaces(cwd: string): WorkspaceInfo[] {
	const root = workspacesRoot(cwd);
	let rootMtime = 0;
	try {
		rootMtime = Math.trunc(statSync(root).mtimeMs);
	} catch {
		wsListCache.delete(resolve(cwd));
		return [];
	}
	const key = resolve(cwd);
	const now = Date.now();
	const cached = wsListCache.get(key);
	if (cached && cached.rootMtime === rootMtime && now - cached.at < WS_LIST_CACHE_TTL_MS) {
		return cached.list.slice();
	}
	const out: WorkspaceInfo[] = [];
	for (const ent of readdirSync(root, { withFileTypes: true })) {
		if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
		const info = inspectWorkspace(join(root, ent.name));
		if (info) out.push(info);
	}
	out.sort((a, b) => b.modified - a.modified || a.id.localeCompare(b.id));
	wsListCache.set(key, { at: now, rootMtime, list: out });
	return out.slice();
}

/** 解析工作区引用（支持裸 id、"cards/<id>" 或旧路径 "cards/<id>/..."） */
export function resolveWorkspace(cwd: string, ref: string): WorkspaceInfo | null {
	if (!ref) return null;
	const norm = ref.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
	let id = norm;
	if (norm.startsWith(`${CARDS_ROOT}/`)) {
		id = norm.slice(CARDS_ROOT.length + 1).split("/")[0] ?? "";
	} else if (norm.includes("/")) {
		return null;
	}
	if (!id || id === "." || id === "..") return null;
	return inspectWorkspace(workspaceDirOf(cwd, id));
}

/** 找一个不撞名的工作区文件夹名 */
export function freeWorkspaceId(cwd: string, preferred: string): string {
	const base = folderSafe(safeFileStem(preferred, "workspace", 52)) || "workspace";
	const root = workspacesRoot(cwd);
	let cand = base;
	let n = 2;
	while (existsSync(join(root, cand))) {
		cand = `${base}-${n}`;
		n += 1;
	}
	return cand;
}

/** 返回工作区指定模式对应的独立会话目录（roleplay → .liyuan/sessions，agent → .liyuan/agent-sessions） */
export function workspaceSessionsDirForMode(dirAbs: string, mode: "roleplay" | "agent" = "roleplay"): string {
	const p = workspacePaths(dirAbs);
	return mode === "agent" ? p.agentSessionsDir : p.sessionsDir;
}

/**
 * 一次性兼容迁移：将早期 V3 `mode: "agent"` 工作区里误落在 `.liyuan/sessions/` 的写作讨论会话
 * 无损归位到 `.liyuan/agent-sessions/`（幂等、防覆盖），确保升级后老写作会话不丢且与扮演轨道隔离。
 */
export function migrateLegacyV3AgentSessions(dirAbs: string): boolean {
	if (!isV3WorkspaceDir(dirAbs)) return false;
	const meta = readWorkspaceMeta(dirAbs);
	if (!meta || meta.agentSessionsMigrated || meta.mode !== "agent") return false;
	const p = workspacePaths(dirAbs);
	mkdirSync(p.agentSessionsDir, { recursive: true });
	let moved = false;
	if (existsSync(p.sessionsDir)) {
		try {
			for (const ent of readdirSync(p.sessionsDir, { withFileTypes: true })) {
				if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
				const src = join(p.sessionsDir, ent.name);
				const dst = join(p.agentSessionsDir, ent.name);
				if (existsSync(dst)) continue;
				try {
					renameSync(src, dst);
				} catch {
					copyPathSafe(src, dst);
					rmSync(src, { force: true });
				}
				moved = true;
			}
		} catch {
			/* ignore */
		}
	}
	writeWorkspaceMeta(dirAbs, {
		...meta,
		lastMode: meta.lastMode ?? "agent",
		agentSessionsMigrated: true,
	});
	return moved;
}

/** 确保工作区基础运行态子目录存在（中立工作区天生带齐扮演与写作双轨道及 story/ 目录） */
export function ensureWorkspaceRuntimeDirs(dirAbs: string, _mode: "roleplay" | "agent" = "roleplay"): WorkspacePaths {
	const p = workspacePaths(dirAbs);
	for (const d of [p.metaDir, p.sessionsDir, p.agentSessionsDir, p.stateDir, p.memoryDir, p.storyDir]) {
		mkdirSync(d, { recursive: true });
	}
	migrateLegacyV3AgentSessions(dirAbs);
	return p;
}

/**
 * 工作区级轻量内容指纹（纯 statSync，不读正文，典型 200 文件 < 2ms）：
 * 供 StageEngine materials.ts 与 cardfront 缓存判断是否需要重读。
 */
const STAMP_SKIP_TOP_DIRS = new Set([WS_PANELS_DIR, WS_STORY_DIR, WS_MEMORY_DIR, WS_SKILLS_DIR]);

export function workspaceContentStamp(workspaceDir: string): string {
	const parts: string[] = [];
	const visitedDirs = new Set<string>();
	const walk = (absDir: string, relPrefix: string) => {
		if (!existsSync(absDir)) return;
		try {
			const real = realpathSync(absDir);
			if (visitedDirs.has(real)) return;
			visitedDirs.add(real);
		} catch {
			return;
		}
		let ents: Dirent<string>[];
		try {
			ents = readdirSync(absDir, { withFileTypes: true, encoding: "utf8" });
		} catch {
			return;
		}
		ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const ent of ents) {
			if (!relPrefix && STAMP_SKIP_TOP_DIRS.has(ent.name)) {
				// 面板、章节正文、笔记记忆与技能不进入卡内容指纹，避免高频写章/记笔记冲刷 materialsCache
				continue;
			}
			if (!relPrefix && ent.name === WS_META_DIR) {
				// .liyuan 下仅关注 workspace.json
				const metaP = join(absDir, WS_META_DIR, WS_META_FILE);
				try {
					const st = statSync(metaP);
					parts.push(`.liyuan/workspace.json:${Math.round(st.mtimeMs)}:${st.size}`);
				} catch {
					/* ignore */
				}
				continue;
			}
			if (relPrefix === WS_PRESET_DIR && ent.name === "btw") {
				// 静默忽略老工作区遗留的 preset/btw/，不删文件也不触发缓存抖动
				continue;
			}
			if (
				(relPrefix === WS_PRESET_DIR ||
					relPrefix === `${WS_PRESET_DIR}/roleplay` ||
					relPrefix === `${WS_PRESET_DIR}/agent`) &&
				ent.name === WS_SKILLS_DIR
			) {
				// preset/<role>/skills/ 由 scanSkillFiles 每拍现扫，跳过卡内容指纹避免冲刷 materialsCache
				continue;
			}
			const full = join(absDir, ent.name);
			const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
			let isDir = ent.isDirectory();
			let isFile = ent.isFile();
			let st: ReturnType<typeof statSync> | null = null;
			if (ent.isSymbolicLink()) {
				try {
					st = statSync(full);
					isDir = st.isDirectory();
					isFile = st.isFile();
				} catch {
					continue;
				}
			}
			if (isDir) {
				walk(full, rel);
			} else if (isFile) {
				try {
					const fileSt = st ?? statSync(full);
					parts.push(`${rel}:${Math.round(fileSt.mtimeMs)}:${fileSt.size}`);
				} catch {
					/* ignore */
				}
			}
		}
	};
	walk(workspaceDir, "");
	return createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16);
}

/** 创建空白工作区（零黑盒、直接落盘规范明文目录） */
export function createBlankWorkspace(
	cwd: string,
	input: {
		name: string;
		mode?: "roleplay" | "agent";
		description?: string;
		personality?: string;
		scenario?: string;
		firstMes?: string;
		mesExample?: string;
		alternateGreetings?: string[];
		tags?: string[];
	},
): WorkspaceInfo {
	const name = input.name.trim();
	if (!name) throw new Error("工作区名称不能为空");
	const mode = input.mode === "agent" ? "agent" : "roleplay";
	const id = freeWorkspaceId(cwd, name);
	const dirAbs = workspaceDirOf(cwd, id);
	const p = ensureWorkspaceRuntimeDirs(dirAbs, mode);
	mkdirSync(p.profileDir, { recursive: true });
	mkdirSync(p.greetingsDir, { recursive: true });

	const cardJson: WorkspaceCardJson = {
		name,
		spec: "chara_card_v3",
		spec_version: "3.0",
		...(input.tags?.length ? { tags: [...input.tags] } : {}),
	};
	writeFileSync(p.cardFile, `${JSON.stringify(cardJson, null, "\t")}\n`, "utf8");
	writeFileSync(join(p.profileDir, "description.md"), input.description ?? "", "utf8");
	writeFileSync(join(p.profileDir, "personality.md"), input.personality ?? "", "utf8");
	writeFileSync(join(p.profileDir, "scenario.md"), input.scenario ?? "", "utf8");
	if (input.mesExample) writeFileSync(join(p.profileDir, "mes_example.md"), input.mesExample, "utf8");

	writeFileSync(join(p.greetingsDir, "00-default.md"), input.firstMes ?? "", "utf8");
	(input.alternateGreetings ?? []).forEach((g, i) => {
		const idx = String(i + 1).padStart(2, "0");
		writeFileSync(join(p.greetingsDir, `${idx}-alt.md`), g, "utf8");
	});

	writeWorkspaceMeta(dirAbs, {
		version: WORKSPACE_VERSION,
		id,
		name,
		mode,
		skinEnabled: true,
		createdAt: new Date().toISOString(),
	});
	new WorkspaceRepo(dirAbs).commit({ actor: "system", message: "初始化工作区", force: true });
	return inspectWorkspace(dirAbs)!;
}

/** 找角色卡库中不冲突的原包文件名 */
function freeArchiveFileName(archiveDir: string, preferredStem: string, ext: ".png" | ".json"): string {
	const base = safeFileStem(preferredStem, "card", 52);
	let cand = `${base}${ext}`;
	let n = 2;
	while (existsSync(join(archiveDir, cand))) {
		cand = `${base}-${n}${ext}`;
		n += 1;
	}
	return cand;
}

export interface ImportCardArchiveOptions {
	/** 原始上传文件名（用于辨识扩展名与默认命名） */
	fileName: string;
	/** 是否自动解压建一个新工作区（默认 true） */
	createWorkspace?: boolean;
	/** 解压建工作区时，是否把卡自带世界书一并挂载到工作区 lore/card/（默认 true；false 时仍自动复制一份到共享世界书库） */
	mountEmbeddedLore?: boolean;
	/** 新建工作区的模式（默认 roleplay） */
	mode?: "roleplay" | "agent";
	/** 指定工作区显示名（默认用卡名） */
	workspaceName?: string;
}

export interface ImportCardArchiveResult {
	archiveRelPath: string;
	archiveAbsPath: string;
	cardName: string;
	/** 若卡内自带世界书，已自动复制收录到共享世界书库的目录信息 */
	archivedLoreBook: { folder: string; dir: string; entryCount: number } | null;
	workspace: WorkspaceInfo | null;
}

/**
 * 标准导入流（PLAN-CARD-WORKSPACE-V3 §3.2）：
 * 1. 原始 .png/.json 原包存入 `assets/cards/`；
 * 2. 若卡含内嵌世界书，自动复制拆解一份到共享世界书库 `assets/lorebooks/<卡名>/`；
 * 3. 若 createWorkspace !== false，按 mountEmbeddedLore 选项解压出独立工作区 `cards/<id>/`。
 */
export function importCardArchive(
	cwd: string,
	buf: Buffer,
	opts: ImportCardArchiveOptions,
): ImportCardArchiveResult {
	const archiveDir = libraryCardsRoot(cwd);
	mkdirSync(archiveDir, { recursive: true });

	const isPng = buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
	const ext: ".png" | ".json" = isPng ? ".png" : ".json";

	// 先在内存中校验与预拆解：借临时目标或先拆进目标工作区
	const wantWorkspace = opts.createWorkspace !== false;
	const mode = opts.mode === "agent" ? "agent" : "roleplay";

	// 预先读取卡名以便确定原包与工作区文件名
	let preliminaryName = basename(opts.fileName, extname(opts.fileName));
	let unpackRes: ReturnType<typeof unpackCardBufferToDir>;
	let workspaceInfo: WorkspaceInfo | null = null;
	let archiveAbsPath = "";
	let archiveRelPath = "";
	let archivedLoreBook: ImportCardArchiveResult["archivedLoreBook"] = null;

	if (wantWorkspace) {
		// 先落盘到工作区（使用安全唯一 ID）
		const tmpStageId = freeWorkspaceId(cwd, opts.workspaceName || preliminaryName || "card");
		const tmpDir = workspaceDirOf(cwd, tmpStageId);
		unpackRes = unpackCardBufferToDir(buf, tmpDir, {
			mountEmbeddedLore: opts.mountEmbeddedLore !== false,
		});
		const cardName = unpackRes.cardName;
		// 如果未传 workspaceName 且临时目录名与真实卡名不一致，重命名到可读卡名
		let finalId = tmpStageId;
		let finalDir = tmpDir;
		if (!opts.workspaceName) {
			const preferredId = freeWorkspaceId(cwd, cardName);
			if (preferredId !== tmpStageId && safeFileStem(cardName) !== safeFileStem(preliminaryName)) {
				finalId = preferredId;
				finalDir = workspaceDirOf(cwd, finalId);
				renameSync(tmpDir, finalDir);
			}
		}

		// 1. 原包落盘到角色卡库
		const archiveFileName = freeArchiveFileName(archiveDir, cardName, ext);
		archiveAbsPath = join(archiveDir, archiveFileName);
		writeFileSync(archiveAbsPath, buf);
		archiveRelPath = `${LIBRARY_CARDS_DIR}/${archiveFileName}`;

		// 2. 卡自带世界书自动复制一份到共享世界书库
		if (unpackRes.embeddedLore && unpackRes.embeddedLore.docs.length > 0) {
			archivedLoreBook = saveLoreBookToLibrary(
				libraryLorebooksRoot(cwd),
				{ ...unpackRes.embeddedLore.meta, source: "card-import", sourceName: cardName },
				unpackRes.embeddedLore.docs,
				{ folderName: cardName },
			);
		}

		// 3. 写入工作区元信息与初始检查点
		ensureWorkspaceRuntimeDirs(finalDir, mode);
		writeWorkspaceMeta(finalDir, {
			version: WORKSPACE_VERSION,
			id: finalId,
			name: opts.workspaceName?.trim() || cardName,
			mode,
			sourceCard: archiveRelPath,
			skinEnabled: true,
			createdAt: new Date().toISOString(),
		});
		new WorkspaceRepo(finalDir).commit({ actor: "system", message: `导入角色卡「${cardName}」`, force: true });
		workspaceInfo = inspectWorkspace(finalDir);
	} else {
		// 仅入库原包 + 自动收录自带世界书，暂不创建工作区
		const scratchDir = join(cwd, ".liyuan-cache", `unpack-probe-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
		try {
			unpackRes = unpackCardBufferToDir(buf, scratchDir, { mountEmbeddedLore: false });
			const cardName = unpackRes.cardName;
			const archiveFileName = freeArchiveFileName(archiveDir, cardName, ext);
			archiveAbsPath = join(archiveDir, archiveFileName);
			writeFileSync(archiveAbsPath, buf);
			archiveRelPath = `${LIBRARY_CARDS_DIR}/${archiveFileName}`;
			if (unpackRes.embeddedLore && unpackRes.embeddedLore.docs.length > 0) {
				archivedLoreBook = saveLoreBookToLibrary(
					libraryLorebooksRoot(cwd),
					{ ...unpackRes.embeddedLore.meta, source: "card-import", sourceName: cardName },
					unpackRes.embeddedLore.docs,
					{ folderName: cardName },
				);
			}
		} finally {
			rmSync(scratchDir, { recursive: true, force: true });
		}
	}

	return {
		archiveRelPath,
		archiveAbsPath,
		cardName: unpackRes.cardName,
		archivedLoreBook,
		workspace: workspaceInfo,
	};
}

/** 从角色卡库（assets/cards/<file>）再解压创建一个全新的独立工作区 */
export function unpackArchiveToNewWorkspace(
	cwd: string,
	archiveRelOrAbs: string,
	opts?: { name?: string; mode?: "roleplay" | "agent"; mountEmbeddedLore?: boolean },
): WorkspaceInfo {
	const abs = resolve(cwd, archiveRelOrAbs);
	if (!existsSync(abs)) throw new Error(`角色卡原包不存在：${archiveRelOrAbs}`);
	const mode = opts?.mode === "agent" ? "agent" : "roleplay";
	const rel = relative(cwd, abs).replace(/\\/g, "/");

	const tmpId = freeWorkspaceId(cwd, opts?.name || basename(abs, extname(abs)));
	const tmpDir = workspaceDirOf(cwd, tmpId);
	const res = unpackCardFileToDir(abs, tmpDir, {
		mountEmbeddedLore: opts?.mountEmbeddedLore !== false,
	});

	let finalId = tmpId;
	let finalDir = tmpDir;
	if (!opts?.name) {
		const pref = freeWorkspaceId(cwd, res.cardName);
		if (pref !== tmpId && safeFileStem(res.cardName) !== safeFileStem(basename(abs, extname(abs)))) {
			finalId = pref;
			finalDir = workspaceDirOf(cwd, finalId);
			renameSync(tmpDir, finalDir);
		}
	}

	ensureWorkspaceRuntimeDirs(finalDir, mode);
	writeWorkspaceMeta(finalDir, {
		version: WORKSPACE_VERSION,
		id: finalId,
		name: opts?.name?.trim() || res.cardName,
		mode,
		sourceCard: rel,
		skinEnabled: true,
		createdAt: new Date().toISOString(),
	});
	new WorkspaceRepo(finalDir).commit({ actor: "system", message: `从卡库创建工作区「${res.cardName}」`, force: true });
	return inspectWorkspace(finalDir)!;
}

/** 克隆现有工作区（用于开平行剧情线或安全魔改分支；默认不拷贝历史会话/运行态，可选携带） */
export function cloneWorkspace(
	cwd: string,
	sourceWorkspaceId: string,
	opts?: { name?: string; includeSessionsAndState?: boolean; mode?: "roleplay" | "agent" },
): WorkspaceInfo {
	const src = resolveWorkspace(cwd, sourceWorkspaceId);
	if (!src) throw new Error(`工作区不存在：${sourceWorkspaceId}`);
	const displayName = opts?.name?.trim() || `${src.meta.name} 副本`;
	const newId = freeWorkspaceId(cwd, displayName);
	const dstDir = workspaceDirOf(cwd, newId);
	mkdirSync(dstDir, { recursive: true });

	// 拷贝全部可见文件（未勾选携带会话/状态时跳过旧 story/，避免源工作区旧章节挡住新开场白）
	for (const ent of readdirSync(src.dir, { withFileTypes: true })) {
		if (ent.name === WS_META_DIR) continue;
		if (!opts?.includeSessionsAndState && ent.name === WS_STORY_DIR) continue;
		copyPathSafe(join(src.dir, ent.name), join(dstDir, ent.name));
	}
	// 拷贝 compat.raw.json（保留无损导出兜底舱）
	const dstPaths = ensureWorkspaceRuntimeDirs(dstDir, opts?.mode ?? src.meta.mode);
	if (existsSync(src.paths.compatFile)) {
		copyPathSafe(src.paths.compatFile, dstPaths.compatFile);
	}
	if (opts?.includeSessionsAndState) {
		for (const sub of [WS_SESSIONS_DIR, WS_AGENT_SESSIONS_DIR, WS_DRAFTS_DIR, WS_STATE_DIR, WS_VECTOR_MEMORY_DIR]) {
			const s = join(src.paths.metaDir, sub);
			if (existsSync(s)) copyPathSafe(s, join(dstPaths.metaDir, sub));
		}
		if (existsSync(src.paths.recapFile)) copyPathSafe(src.paths.recapFile, dstPaths.recapFile);
		if (existsSync(src.paths.recapJsonFile)) copyPathSafe(src.paths.recapJsonFile, dstPaths.recapJsonFile);
	}

	writeWorkspaceMeta(dstDir, {
		...src.meta,
		id: newId,
		name: displayName,
		mode: opts?.mode ?? src.meta.mode,
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	});
	new WorkspaceRepo(dstDir).commit({ actor: "system", message: `克隆自「${src.meta.name}」`, force: true });
	return inspectWorkspace(dstDir)!;
}

/** 重命名工作区显示名（默认不改目录名以免打断引用；仅改 meta.name） */
export function renameWorkspace(cwd: string, workspaceId: string, newName: string): WorkspaceInfo {
	const ws = resolveWorkspace(cwd, workspaceId);
	if (!ws) throw new Error(`工作区不存在：${workspaceId}`);
	const clean = newName.replace(/[\r\n]+/g, " ").trim();
	if (!clean) throw new Error("名称不能为空");
	writeWorkspaceMeta(ws.dir, { ...ws.meta, name: clean, updatedAt: new Date().toISOString() });
	return inspectWorkspace(ws.dir)!;
}

/** 物理删除工作区目录 */
export function deleteWorkspace(cwd: string, workspaceId: string): void {
	const ws = resolveWorkspace(cwd, workspaceId);
	if (!ws) throw new Error(`工作区不存在：${workspaceId}`);
	rmSync(ws.dir, { recursive: true, force: true });
	invalidateWorkspaceListCache(cwd, ws.dir);
}

/** 将当前工作区重新打包归档到角色卡库（支持覆盖原包或另存为新版本） */
export function packWorkspaceToLibrary(
	cwd: string,
	workspaceId: string,
	opts: PackWorkspaceOptions & { overwriteSource?: boolean; fileNameStem?: string },
): { archiveRelPath: string; archiveAbsPath: string; size: number } {
	const ws = resolveWorkspace(cwd, workspaceId);
	if (!ws) throw new Error(`工作区不存在：${workspaceId}`);
	const packed = packWorkspaceToCard(ws.dir, opts);
	const archiveDir = libraryCardsRoot(cwd);
	mkdirSync(archiveDir, { recursive: true });

	let targetAbs: string;
	if (opts.overwriteSource && ws.meta.sourceCard) {
		const cand = resolve(cwd, ws.meta.sourceCard);
		if (insidePath(resolve(archiveDir), cand) && extname(cand).toLowerCase() === packed.ext) {
			targetAbs = cand;
		} else {
			const stem = basename(cand, extname(cand));
			targetAbs = join(archiveDir, `${stem}${packed.ext}`);
		}
	} else {
		const fileName = freeArchiveFileName(archiveDir, opts.fileNameStem || ws.card.name || ws.meta.name, packed.ext);
		targetAbs = join(archiveDir, fileName);
	}
	writeFileSync(targetAbs, packed.buffer);
	const archiveRelPath = relative(cwd, targetAbs).replace(/\\/g, "/");
	writeWorkspaceMeta(ws.dir, { ...ws.meta, sourceCard: archiveRelPath, updatedAt: new Date().toISOString() });
	return { archiveRelPath, archiveAbsPath: targetAbs, size: packed.buffer.length };
}

interface CachedLibraryLoreBook {
	name: string;
	entryCount: number;
	enabledCount: number;
	constantCount: number;
	sizeBytes: number;
	isDir: boolean;
	source?: string;
	sourceName?: string;
	modified: number;
}

const LOREBOOK_LIB_CACHE_VERSION = 2;
const loreLibCache = new Map<string, { sig: string; entry: CachedLibraryLoreBook | null }>();
const loreLibDiskLoaded = new Set<string>();

function loreLibCacheFile(cwd: string): string {
	return join(cwd, DIRS.cache, "lorebook-library.json");
}

function hydrateLoreLibDiskCache(cwd: string, root: string): void {
	const rootKey = resolve(root);
	if (loreLibDiskLoaded.has(rootKey)) return;
	loreLibDiskLoaded.add(rootKey);
	const file = loreLibCacheFile(cwd);
	if (!existsSync(file)) return;
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as {
			version?: number;
			entries?: Record<string, { sig: string; entry: CachedLibraryLoreBook | null }>;
		};
		if (raw?.version !== LOREBOOK_LIB_CACHE_VERSION || !raw.entries || typeof raw.entries !== "object") return;
		for (const [name, rec] of Object.entries(raw.entries)) {
			if (!rec || typeof rec.sig !== "string") continue;
			loreLibCache.set(join(root, name), { sig: rec.sig, entry: rec.entry ?? null });
		}
	} catch {
		/* 缓存损坏时忽略，本次扫描会重建 */
	}
}

function persistLoreLibDiskCache(cwd: string, root: string, liveNames: Set<string>): void {
	try {
		const entries: Record<string, { sig: string; entry: CachedLibraryLoreBook | null }> = {};
		for (const name of liveNames) {
			const rec = loreLibCache.get(join(root, name));
			if (rec) entries[name] = rec;
		}
		mkdirSync(join(cwd, DIRS.cache), { recursive: true });
		writeFileSync(
			loreLibCacheFile(cwd),
			JSON.stringify({ version: LOREBOOK_LIB_CACHE_VERSION, entries }),
			"utf8",
		);
	} catch {
		/* 写盘失败不影响读取结果 */
	}
}

function loreBookDirStatSig(dirAbs: string): { sig: string; sizeBytes: number; modified: number } {
	let modified = 0;
	try {
		modified = statSync(dirAbs).mtimeMs;
	} catch {
		modified = 0;
	}
	let sizeBytes = 0;
	const parts: string[] = [];
	try {
		const files = readdirSync(dirAbs, { withFileTypes: true })
			.filter((d) => d.isFile() && !d.name.startsWith(".") && (d.name === "book.json" || d.name.toLowerCase().endsWith(".md")))
			.map((d) => d.name)
			.sort();
		for (const fn of files) {
			try {
				const st = statSync(join(dirAbs, fn));
				sizeBytes += st.size;
				if (st.mtimeMs > modified) modified = st.mtimeMs;
				parts.push(`${fn}:${Math.trunc(st.mtimeMs)}:${st.size}`);
			} catch {
				/* ignore */
			}
		}
	} catch {
		/* ignore */
	}
	const digest = createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 16);
	return { sig: `d:${parts.length}:${sizeBytes}:${digest}`, sizeBytes, modified };
}

/** 列举共享世界书库中的所有书（兼容目录书与 ST .json 书；带磁盘持久化增量缓存） */
export function listLibraryLoreBooks(cwd: string): Array<{
	id: string;
	folder: string;
	relPath: string;
	absPath: string;
	name: string;
	entryCount: number;
	enabledCount: number;
	constantCount: number;
	sizeBytes: number;
	isDir: boolean;
	source?: string;
	sourceName?: string;
	modified: number;
}> {
	const root = libraryLorebooksRoot(cwd);
	if (!existsSync(root)) return [];
	hydrateLoreLibDiskCache(cwd, root);

	const out: Array<{
		id: string;
		folder: string;
		relPath: string;
		absPath: string;
		name: string;
		entryCount: number;
		enabledCount: number;
		constantCount: number;
		sizeBytes: number;
		isDir: boolean;
		source?: string;
		sourceName?: string;
		modified: number;
	}> = [];
	const liveNames = new Set<string>();
	let cacheDirty = false;

	for (const ent of readdirSync(root, { withFileTypes: true })) {
		if (ent.name.startsWith(".")) continue;
		const isDir = ent.isDirectory();
		const isJson = ent.isFile() && ent.name.toLowerCase().endsWith(".json") && !ent.name.endsWith(".判定.json");
		if (!isDir && !isJson) continue;

		liveNames.add(ent.name);
		const abs = join(root, ent.name);
		let sig = "";
		let sizeBytes = 0;
		let modified = 0;
		if (isDir) {
			const stat = loreBookDirStatSig(abs);
			sig = stat.sig;
			sizeBytes = stat.sizeBytes;
			modified = stat.modified;
		} else {
			try {
				const st = statSync(abs);
				sizeBytes = st.size;
				modified = st.mtimeMs;
				const declAbs = `${abs.replace(/\.json$/i, "")}.判定.json`;
				let declSig = "0";
				try {
					if (existsSync(declAbs)) declSig = String(Math.trunc(statSync(declAbs).mtimeMs));
				} catch {
					declSig = "0";
				}
				sig = `f:${Math.trunc(st.mtimeMs)}:${st.size}:${declSig}`;
			} catch {
				continue;
			}
		}

		let cached = loreLibCache.get(abs);
		if (!cached || cached.sig !== sig) {
			let entry: CachedLibraryLoreBook | null = null;
			try {
				const { meta, docs } = readAnyLoreBook(abs);
				let enabledCount = 0;
				let constantCount = 0;
				for (const d of docs) {
					if (d.enabled !== false) {
						enabledCount += 1;
						if (d.constant) constantCount += 1;
					}
				}
				entry = {
					name: meta.name,
					entryCount: docs.length,
					enabledCount,
					constantCount,
					sizeBytes,
					isDir,
					...(meta.source ? { source: meta.source } : {}),
					...(meta.sourceName ? { sourceName: meta.sourceName } : {}),
					modified,
				};
			} catch {
				entry = null;
			}
			cached = { sig, entry };
			loreLibCache.set(abs, cached);
			cacheDirty = true;
		}
		if (!cached.entry) continue;
		out.push({
			id: ent.name,
			folder: ent.name,
			relPath: `${LIBRARY_LOREBOOKS_DIR}/${ent.name}`,
			absPath: abs,
			...cached.entry,
		});
	}

	const rootPrefix = `${resolve(root)}${process.platform === "win32" ? "\\" : "/"}`;
	for (const absKey of [...loreLibCache.keys()]) {
		if (resolve(absKey).startsWith(rootPrefix) && !liveNames.has(basename(absKey))) {
			loreLibCache.delete(absKey);
			cacheDirty = true;
		}
	}
	if (cacheDirty) persistLoreLibDiskCache(cwd, root, liveNames);
	return out.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
}

export { nameSafe };
