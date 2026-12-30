/**
 * 旧数据（V0 扁平 / V1·V2 三层卡空间）→ V3 明文工作区无损幂等迁移器（docs/PLAN-CARD-WORKSPACE-V3.md §7）。
 *
 * 铁律：
 * 1. 动任何老数据前，强制通过已补全 `cards/` 范围的 `buildBackupZip` 创建迁移前完整快照；备份失败直接中止。
 * 2. 一张老卡含 N ≥ 2 个独立对话子项目（扮演对话/写作对话/旧对话）时，各自展开为独立工作区，绝不合并串台。
 * 3. 保全未应用的 `创作/` 影子草稿、无子项目的 `补充设定集.json`、卡根手写 `记忆/`、`卡.json` 空数组 `[]` 语义。
 * 4. 所有全局配置文件（尤其 Docker 软链 `liyuan.config.json`）原地 `writeFileSync` 覆写，绝不 `unlink+rename`。
 * 5. 跨卷移动统一用 `copyPathSafe`，杜绝 Docker `EXDEV`；重跑 100% 幂等。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";

import { BACKUP_ROOT, buildBackupZip } from "./backup.ts";
import { coverSidecarOf, readCardRawBuffer } from "./card.ts";
import { ensureV3AgentsSanitized } from "./card-agents.ts";
import { listChats, loadCardConfig, type ChatInfo } from "./cardspace.ts";
import { copyPathSafe } from "./fs-copy.ts";
import { readJsonFile } from "./jsonio.ts";
import { loadLorebookFile, loreFingerprint, mountedLorebookPaths } from "./lorebook.ts";
import {
	ALL_CHATS_DIRS,
	CARD_AUTHORING_DIR,
	CARD_CONFIG_FILE,
	CARD_OVERLAY_FILE,
	CARDS_ROOT,
	CHAT_BTW_SESSIONS_DIR,
	CHAT_DOCS_MEMORY_DIR,
	CHAT_HISTORY_DIR,
	CHAT_MEMORY_DIR,
	CHAT_META_FILE,
	CHAT_PANELS_FILE,
	CHAT_SESSIONS_DIR,
	CHAT_STATE_FILE,
	CHAT_STORY_DIR,
	CHAT_SUMMARY_FILE,
	CHAT_WORLDLINE_FILE,
	CONFIG_FILE,
	DIRS,
	PERSONAS_FILE,
	cardMemoryDirOf,
	dir,
	nameSafe,
} from "./paths.ts";
import {
	ensureWorkspaceRuntimeDirs,
	freeWorkspaceId,
	isV3WorkspaceDir,
	libraryCardsRoot,
	libraryLorebooksRoot,
	workspaceDirOf,
	workspacePaths,
	workspacesRoot,
	writeWorkspaceMeta,
} from "./workspace.ts";
import { unpackCardBufferToDir } from "./workspace-codec.ts";
import { WorkspaceRepo } from "./workspace-store/repo.ts";
import {
	copyLoreBookToWorkspace,
	formatLoreMarkdown,
	listWorkspaceLoreBooks,
	parseRawLoreBook,
	safeFileStem,
	saveLoreBookToLibrary,
	writeLoreBookDir,
} from "./workspace-lore.ts";
import {
	LIBRARY_CARDS_DIR,
	WORKSPACE_VERSION,
	WS_APPEND_SYSTEM_FILE,
	WS_LORE_DIR,
	WS_META_DIR,
	type WorkspaceMeta,
} from "./workspace-types.ts";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface V3MigrationRecord {
	legacyFolder: string;
	legacyCardRel: string;
	archiveRel: string;
	workspaces: Array<{ id: string; chatId?: string; mode: "roleplay" | "agent" }>;
}

export interface V3MigrationResult {
	migrated: boolean;
	backupZip?: string;
	records: V3MigrationRecord[];
	log: string[];
}

function sha256File(abs: string): string {
	return createHash("sha256").update(readFileSync(abs)).digest("hex");
}

/** 严格通过内容魔数与解析识别老卡文件夹里的真卡本体，避免把 JSON 侧挂裸图 .png 误认作卡 */
function detectLegacyCardFile(cardDirAbs: string): { cardFileAbs: string; sidecarCoverAbs?: string } | null {
	let ents: import("node:fs").Dirent[];
	try {
		ents = readdirSync(cardDirAbs, { withFileTypes: true });
	} catch {
		return null;
	}
	const folderStem = basename(cardDirAbs).toLowerCase();
	const candidates = ents
		.filter((e) => e.isFile())
		.map((e) => e.name)
		.filter(
			(n) =>
				n !== CARD_CONFIG_FILE &&
				n !== CARD_OVERLAY_FILE &&
				(/\.(png|json)$/i.test(n)),
		)
		.sort((a, b) => {
			const aMatch = a.replace(/\.(png|json)$/i, "").toLowerCase() === folderStem ? 0 : 1;
			const bMatch = b.replace(/\.(png|json)$/i, "").toLowerCase() === folderStem ? 0 : 1;
			if (aMatch !== bMatch) return aMatch - bMatch;
			return a.localeCompare(b);
		});

	for (const name of candidates) {
		const abs = join(cardDirAbs, name);
		try {
			const buf = readFileSync(abs);
			const { isPng, raw } = readCardRawBuffer(buf);
			const data = raw.data && typeof raw.data === "object" ? (raw.data as Record<string, unknown>) : raw;
			if (typeof data.name === "string" && data.name.trim()) {
				const sidecar = !isPng && existsSync(coverSidecarOf(abs)) ? coverSidecarOf(abs) : undefined;
				return { cardFileAbs: abs, sidecarCoverAbs: sidecar };
			}
		} catch {
			// 裸图 PNG 或普通 JSON，不是卡本体，继续下一候选
		}
	}
	return null;
}

/** 将老卡原包无损归档到 assets/cards/（按 sha256 去重，不重复生成冗余副本） */
function archiveLegacyCardBinary(cwd: string, srcAbs: string, preferredName: string): string {
	const root = libraryCardsRoot(cwd);
	mkdirSync(root, { recursive: true });
	const srcHash = sha256File(srcAbs);

	for (const ent of readdirSync(root, { withFileTypes: true })) {
		if (!ent.isFile() || !/\.(png|json)$/i.test(ent.name)) continue;
		try {
			if (sha256File(join(root, ent.name)) === srcHash) {
				return `${LIBRARY_CARDS_DIR}/${ent.name}`;
			}
		} catch {
			/* ignore */
		}
	}

	const rawExt = extname(srcAbs).toLowerCase();
	const ext: ".png" | ".json" = rawExt === ".png" ? ".png" : ".json";
	const base = safeFileStem(preferredName, "card", 52);
	let cand = `${base}${ext}`;
	let n = 2;
	while (existsSync(join(root, cand))) {
		cand = `${base}-${n}${ext}`;
		n += 1;
	}
	const dstAbs = join(root, cand);
	copyPathSafe(srcAbs, dstAbs);
	return `${LIBRARY_CARDS_DIR}/${cand}`;
}

/** 扫描 cards/ 下尚未迁移为 V3 工作区的老卡文件夹 */
export function findLegacyCardFolders(cwd: string): Array<{ folder: string; dirAbs: string; cardFileAbs: string; sidecarCoverAbs?: string }> {
	const root = workspacesRoot(cwd);
	if (!existsSync(root)) return [];
	const out: Array<{ folder: string; dirAbs: string; cardFileAbs: string; sidecarCoverAbs?: string }> = [];
	for (const ent of readdirSync(root, { withFileTypes: true })) {
		if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
		const dirAbs = join(root, ent.name);
		if (isV3WorkspaceDir(dirAbs)) continue;
		const hit = detectLegacyCardFile(dirAbs);
		if (hit) out.push({ folder: ent.name, dirAbs, ...hit });
	}
	return out.sort((a, b) => a.folder.localeCompare(b.folder));
}

/** 将单个老子项目的运行态、会话、记忆、正文及用户文件无损搬入目标 V3 工作区 */
function copyChatRuntimeIntoWorkspace(chat: ChatInfo, targetWsDir: string): void {
	const mode: "roleplay" | "agent" = chat.meta.mode === "agent" ? "agent" : "roleplay";
	const p = ensureWorkspaceRuntimeDirs(targetWsDir, mode);

	const copySubDir = (srcSub: string, dstAbs: string) => {
		const s = join(chat.dir, srcSub);
		if (existsSync(s)) copyPathSafe(s, dstAbs);
	};
	const copySubFile = (srcName: string, dstAbs: string) => {
		const s = join(chat.dir, srcName);
		if (existsSync(s)) {
			mkdirSync(join(dstAbs, ".."), { recursive: true });
			copyPathSafe(s, dstAbs);
		}
	};

	// 写作模式（agent）旧会话直接落入独立轨道 .liyuan/agent-sessions/，彻底杜绝侧栏误标为扮演或首击搬移报错
	copySubDir(CHAT_SESSIONS_DIR, mode === "agent" ? p.agentSessionsDir : p.sessionsDir);
	copySubDir("稿件", p.draftsDir);
	copySubDir(CHAT_MEMORY_DIR, p.vectorMemoryDir);
	copySubDir("脚本数据", p.scriptDataDir);
	copySubDir(CHAT_DOCS_MEMORY_DIR, p.memoryDir);
	copySubDir(CHAT_STORY_DIR, p.storyDir);

	copySubFile(CHAT_STATE_FILE, p.stateFile);
	copySubFile(CHAT_WORLDLINE_FILE, p.worldlineFile);
	copySubFile(CHAT_PANELS_FILE, p.panelsFile);
	copySubFile(CHAT_SUMMARY_FILE, p.recapFile);

	// 子项目级 APPEND_SYSTEM.md：若工作区已有卡级 APPEND_SYSTEM.md，拼接保留，绝不互相覆盖
	const chatAppend = join(chat.dir, "APPEND_SYSTEM.md");
	if (existsSync(chatAppend)) {
		const chatText = readFileSync(chatAppend, "utf8").trim();
		if (chatText) {
			if (existsSync(p.appendSystemFile)) {
				const existing = readFileSync(p.appendSystemFile, "utf8").trim();
				if (existing && !existing.includes(chatText)) {
					writeFileSync(p.appendSystemFile, `${existing}\n\n---\n\n${chatText}\n`, "utf8");
				}
			} else {
				writeFileSync(p.appendSystemFile, `${chatText}\n`, "utf8");
			}
		}
	}

	// 子项目内用户自建的其他文件/目录原样保留到工作区根（不覆盖已存在的核心目录）
	const handled = new Set([
		CHAT_SESSIONS_DIR,
		CHAT_BTW_SESSIONS_DIR,
		"稿件",
		CHAT_MEMORY_DIR,
		"脚本数据",
		CHAT_DOCS_MEMORY_DIR,
		CHAT_STORY_DIR,
		CHAT_HISTORY_DIR,
		CHAT_META_FILE,
		CHAT_STATE_FILE,
		CHAT_WORLDLINE_FILE,
		CHAT_PANELS_FILE,
		CHAT_SUMMARY_FILE,
		"APPEND_SYSTEM.md",
	]);
	for (const ent of readdirSync(chat.dir, { withFileTypes: true })) {
		if (handled.has(ent.name)) continue;
		const dst = join(targetWsDir, ent.name);
		if (!existsSync(dst)) {
			copyPathSafe(join(chat.dir, ent.name), dst);
		}
	}
}

/** 将全局/卡级 disabledLore 指纹同步应用到工作区 lore/ 副本的 Frontmatter enabled=false */
function applyDisabledFingerprintsToWorkspaceLore(workspaceDir: string, disabled: string[] | undefined): void {
	if (!disabled || disabled.length === 0) return;
	const off = new Set(disabled);
	for (const book of listWorkspaceLoreBooks(workspaceDir)) {
		for (const doc of book.docs) {
			if (!doc.file) continue;
			if (off.has(loreFingerprint(doc.content)) && doc.enabled !== false) {
				writeFileSync(join(book.dir, doc.file), formatLoreMarkdown({ ...doc, enabled: false }), "utf8");
			}
		}
	}
}

/** 将老补充设定集（JSON）转为工作区 lore/补充设定/*.md */
function migrateOverlayLoreIntoWorkspace(overlayAbs: string, workspaceDir: string): number {
	if (!existsSync(overlayAbs)) return 0;
	try {
		const entries = loadLorebookFile(overlayAbs);
		if (entries.length === 0) return 0;
		const raw = readJsonFile(overlayAbs) as Record<string, unknown>;
		const { meta, docs } = parseRawLoreBook(raw, "补充设定", "legacy-overlay");
		if (docs.length === 0) return 0;
		const targetDir = join(workspaceDir, WS_LORE_DIR, "补充设定");
		if (!existsSync(targetDir)) {
			writeLoreBookDir(targetDir, meta, docs);
		}
		return docs.length;
	} catch {
		return 0;
	}
}

/** 对齐 v1.7.2 `script-api.ts` 的 `sanitizeScopeId`（保留汉字、限 64 字符），并保留旧 ASCII 清洗作第二兜底 */
function legacyCharacterScriptCandidates(raw: string): string[] {
	const norm = raw.replace(/\\/g, "/");
	const v17 = norm.replace(/[^\w\u4e00-\u9fa5.-]/g, "_").replace(/\.+/g, ".").slice(0, 64) || "default";
	const ascii = norm.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "default";
	return v17 === ascii ? [v17] : [v17, ascii];
}

/** 原地覆写 JSON 文件（保护 Docker 软链，绝不 unlink + rename） */
function writeJsonInPlace(absPath: string, data: unknown): void {
	mkdirSync(join(absPath, ".."), { recursive: true });
	writeFileSync(absPath, `${JSON.stringify(data, null, "\t")}\n`, "utf8");
}

/**
 * 同步重写全部按旧卡路径键控的全局索引，且全程原地写入兼容 Docker 软链。
 */
function rewriteGlobalIndicesForV3(
	cwd: string,
	records: V3MigrationRecord[],
	log: string[],
): void {
	if (records.length === 0) return;
	const byLegacyCardRel = new Map<string, string[]>();
	const byLegacyCardRelLower = new Map<string, string[]>();
	const byLegacyFolder = new Map<string, string[]>();
	const byLegacyFolderLower = new Map<string, string[]>();
	for (const rec of records) {
		const wsIds = rec.workspaces.map((w) => w.id).filter(Boolean);
		if (wsIds.length === 0) continue;
		const relNorm = rec.legacyCardRel.replace(/\\/g, "/").replace(/^\.\//, "");
		byLegacyCardRel.set(relNorm, wsIds);
		byLegacyCardRelLower.set(relNorm.toLowerCase(), wsIds);
		byLegacyFolder.set(rec.legacyFolder, wsIds);
		byLegacyFolderLower.set(rec.legacyFolder.toLowerCase(), wsIds);
	}
	const mapCardRefAll = (ref: string | undefined): string[] => {
		if (!ref) return [];
		const norm = ref.replace(/\\/g, "/").replace(/^\.\//, "");
		const direct = byLegacyCardRel.get(norm) ?? byLegacyCardRelLower.get(norm.toLowerCase());
		if (direct) return direct;
		if (norm.startsWith(`${CARDS_ROOT}/`) || norm.toLowerCase().startsWith(`${CARDS_ROOT}/`)) {
			const folder = norm.slice(CARDS_ROOT.length + 1).split("/")[0] ?? "";
			return byLegacyFolder.get(folder) ?? byLegacyFolderLower.get(folder.toLowerCase()) ?? [];
		}
		return [];
	};
	const mapCardRef = (ref: string | undefined): string | null => mapCardRefAll(ref)[0] ?? null;

	// 1. liyuan.config.json（原地写保护软链）
	const cfgPath = join(cwd, CONFIG_FILE);
	if (existsSync(cfgPath)) {
		try {
			const cfg = readJsonFile(cfgPath) as Record<string, unknown>;
			const mapped = mapCardRef(typeof cfg.card === "string" ? cfg.card : undefined);
			let cfgChanged = false;
			if (mapped) {
				if (cfg.workspace !== mapped) {
					cfg.workspace = mapped;
					cfgChanged = true;
					log.push(`liyuan.config.json：workspace 指向「${mapped}」`);
				}
				const canonicalCard = `${CARDS_ROOT}/${mapped}`;
				if (cfg.card !== canonicalCard) {
					cfg.card = canonicalCard;
					cfgChanged = true;
				}
				if ("displayName" in cfg) {
					delete cfg.displayName;
					cfgChanged = true;
				}
			}
			// V3 工作区世界书已 100% 自包含于工作区 lore/，清理旧全局挂载残留避免混淆
			if ("lorebook" in cfg) {
				delete cfg.lorebook;
				cfgChanged = true;
			}
			if ("lorebooks" in cfg) {
				delete cfg.lorebooks;
				cfgChanged = true;
			}
			if (cfgChanged) {
				cfg.configVersion = 3;
				writeJsonInPlace(cfgPath, cfg);
			}
		} catch (err) {
			log.push(`更新 liyuan.config.json 失败：${err instanceof Error ? err.message : String(err)}`);
		}
	}

	// 2. .liyuan-personas.json（保留 byCard 兼容 + 新增 byWorkspace；拆出的第 2..N 个工作区一并继承原卡人设锁）
	const personasPath = join(cwd, PERSONAS_FILE);
	if (existsSync(personasPath)) {
		try {
			const store = readJsonFile(personasPath) as Record<string, unknown>;
			const byCard = (store.byCard && typeof store.byCard === "object" ? store.byCard : {}) as Record<string, string>;
			const byWorkspace = (store.byWorkspace && typeof store.byWorkspace === "object" ? store.byWorkspace : {}) as Record<string, string>;
			let changed = false;
			for (const [oldRef, personaId] of Object.entries(byCard)) {
				for (const wsId of mapCardRefAll(oldRef)) {
					if (wsId && !byWorkspace[wsId]) {
						byWorkspace[wsId] = personaId;
						changed = true;
					}
				}
			}
			if (changed) {
				store.byWorkspace = byWorkspace;
				writeJsonInPlace(personasPath, store);
			}
		} catch {
			/* ignore */
		}
	}

	// 3. .liyuan-cache/card-favs.json（拆出的全部工作区一并继承收藏星标）
	const favsPath = join(cwd, DIRS.cache, "card-favs.json");
	if (existsSync(favsPath)) {
		try {
			const raw = readJsonFile(favsPath);
			if (Array.isArray(raw)) {
				const set = new Set(raw.filter((x): x is string => typeof x === "string"));
				let changed = false;
				for (const item of [...set]) {
					for (const wsId of mapCardRefAll(item)) {
						if (wsId && !set.has(wsId)) {
							set.add(wsId);
							changed = true;
						}
					}
				}
				if (changed) writeJsonInPlace(favsPath, [...set]);
			}
		} catch {
			/* ignore */
		}
	}

	// 4. .liyuan-cache/usage-order.json（将旧卡路径键映射补齐到 V3 工作区 id，保留常用排序）
	const usagePath = join(cwd, DIRS.cache, "usage-order.json");
	if (existsSync(usagePath)) {
		try {
			const raw = readJsonFile(usagePath) as Record<string, unknown>;
			if (raw && typeof raw.cards === "object" && raw.cards && !Array.isArray(raw.cards)) {
				const cardsUsage = raw.cards as Record<string, number>;
				let changed = false;
				for (const [oldKey, ts] of Object.entries({ ...cardsUsage })) {
					if (typeof ts !== "number") continue;
					for (const wsId of mapCardRefAll(oldKey)) {
						if (wsId && (cardsUsage[wsId] ?? 0) < ts) {
							cardsUsage[wsId] = ts;
							changed = true;
						}
					}
				}
				if (changed) writeJsonInPlace(usagePath, raw);
			}
		} catch {
			/* ignore */
		}
	}

	// 5. .liyuan-state/script-data/character/<sanitizedCard>.json → 拷入工作区 _character.json（兼容中文卡名）
	const charScriptRoot = join(cwd, DIRS.state, "script-data", "character");
	if (existsSync(charScriptRoot)) {
		for (const rec of records) {
			const src = legacyCharacterScriptCandidates(rec.legacyCardRel)
				.map((k) => join(charScriptRoot, `${k}.json`))
				.find((p) => existsSync(p));
			if (!src) continue;
			for (const ws of rec.workspaces) {
				const dst = join(workspacePaths(workspaceDirOf(cwd, ws.id)).scriptDataDir, "_character.json");
				mkdirSync(join(dst, ".."), { recursive: true });
				if (!existsSync(dst)) copyPathSafe(src, dst);
			}
		}
	}
}

/** 判断一个旧三层子项目是否含有效用户数据（有会话、正文、记忆、向量库、稿件、脚本数据、世界线、局部规则、状态、面板或用户自定义文件）；避免把 0 会话空壳拆成垃圾工作区 */
function isNonEmptyLegacyChat(chat: ChatInfo): boolean {
	try {
		if (existsSync(chat.sessionsDir)) {
			const hasSession = readdirSync(chat.sessionsDir, { withFileTypes: true }).some(
				(e) => e.isFile() && e.name.endsWith(".jsonl"),
			);
			if (hasSession) return true;
		}
	} catch {
		/* ignore */
	}
	for (const sub of [CHAT_STORY_DIR, CHAT_DOCS_MEMORY_DIR, CHAT_MEMORY_DIR, "稿件", "脚本数据"]) {
		const abs = join(chat.dir, sub);
		try {
			if (existsSync(abs) && readdirSync(abs).some((n) => !n.startsWith("."))) return true;
		} catch {
			/* ignore */
		}
	}
	for (const file of ["APPEND_SYSTEM.md", CHAT_SUMMARY_FILE, CHAT_STATE_FILE, CHAT_PANELS_FILE, CHAT_WORLDLINE_FILE]) {
		const abs = join(chat.dir, file);
		try {
			if (existsSync(abs) && statSync(abs).size > 2) return true;
		} catch {
			/* ignore */
		}
	}
	// 子项目根下的任意用户自建文件或非空自定义目录（如大纲.md / notes/）也视为非空
	const knownEmptyShell = new Set([
		CHAT_SESSIONS_DIR,
		CHAT_STORY_DIR,
		CHAT_DOCS_MEMORY_DIR,
		CHAT_MEMORY_DIR,
		"稿件",
		"脚本数据",
		CHAT_HISTORY_DIR,
		CHAT_BTW_SESSIONS_DIR,
		CHAT_META_FILE,
		"APPEND_SYSTEM.md",
		CHAT_SUMMARY_FILE,
		CHAT_STATE_FILE,
		CHAT_PANELS_FILE,
		CHAT_WORLDLINE_FILE,
	]);
	try {
		for (const ent of readdirSync(chat.dir, { withFileTypes: true })) {
			if (ent.name.startsWith(".") || knownEmptyShell.has(ent.name)) continue;
			const abs = join(chat.dir, ent.name);
			if (ent.isFile() && statSync(abs).size > 0) return true;
			if (ent.isDirectory() && readdirSync(abs).some((n) => !n.startsWith("."))) return true;
		}
	} catch {
		/* ignore */
	}
	return false;
}

/** 扫描 cards/ 下非 V3 工作区且找不到卡本体文件的孤立空目录名称 */
function findOrphanCardFolders(cwd: string): string[] {
	const root = join(cwd, CARDS_ROOT);
	if (!existsSync(root)) return [];
	const orphans: string[] = [];
	for (const ent of readdirSync(root, { withFileTypes: true })) {
		if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
		const dirAbs = join(root, ent.name);
		if (isV3WorkspaceDir(dirAbs)) continue;
		if (!detectLegacyCardFile(dirAbs)) orphans.push(ent.name);
	}
	return orphans.sort();
}

/**
 * 执行 V0/V1/V2 老三层卡空间 → V3 明文工作区的一键幂等迁移。
 */
export function migrateLegacyCardsToV3Workspaces(
	cwd: string,
	agentHome: string,
	opts?: { skipBackup?: boolean; onProgress?: (line: string) => void },
): V3MigrationResult {
	const log: string[] = [];
	const emit = (line: string) => {
		log.push(line);
		opts?.onProgress?.(line);
	};

	const legacyCards = findLegacyCardFolders(cwd);
	const orphans = findOrphanCardFolders(cwd);
	for (const orphan of orphans) {
		emit(`忽略无角色卡文件的孤立目录「${orphan}」（不含 .png/.json 卡文件）`);
	}
	if (legacyCards.length === 0) {
		return { migrated: false, records: [], log };
	}

	let backupZip: string | undefined;

	// 0. 迁移前强制全量备份（含 cards/）
	if (!opts?.skipBackup) {
		emit(`检测到 ${legacyCards.length} 个旧卡空间，正在创建 V3 迁移前全量备份…`);
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const zipAbs = join(cwd, BACKUP_ROOT, `pre-v3-migration-${stamp}.zip`);
		buildBackupZip(cwd, agentHome, zipAbs);
		backupZip = relative(cwd, zipAbs).replace(/\\/g, "/");
		emit(`V3 迁移前全量备份已创建：${backupZip}`);
	}

	// 读取全局配置作为继承基线
	let globalCfg: Record<string, unknown> = {};
	const cfgPath = join(cwd, CONFIG_FILE);
	if (existsSync(cfgPath)) {
		try {
			globalCfg = readJsonFile(cfgPath) as Record<string, unknown>;
		} catch {
			globalCfg = {};
		}
	}
	const globalActiveCardRel = typeof globalCfg.card === "string" ? globalCfg.card.replace(/\\/g, "/") : "";
	const globalLorebooks = mountedLorebookPaths(globalCfg as { lorebook?: string; lorebooks?: string[] });
	const globalDisabledLore = Array.isArray(globalCfg.disabledLore) ? (globalCfg.disabledLore as string[]) : [];
	const globalCardSkinOff = Array.isArray(globalCfg.cardSkinOff) ? (globalCfg.cardSkinOff as string[]) : [];

	const records: V3MigrationRecord[] = [];
	const totalCards = legacyCards.length;

	try {
	for (let cardIdx = 0; cardIdx < totalCards; cardIdx += 1) {
		const item = legacyCards[cardIdx]!;
		const { folder, dirAbs, cardFileAbs, sidecarCoverAbs } = item;
		emit(`[${cardIdx + 1}/${totalCards}] 正在迁移「${folder}」…`);
		const legacyCardRel = relative(cwd, cardFileAbs).replace(/\\/g, "/");
		const cardCfg = loadCardConfig(dirAbs);
		const rawChats = listChats(dirAbs);
		let chats = rawChats;
		if (rawChats.length > 1) {
			const nonEmpty = rawChats.filter(isNonEmptyLegacyChat);
			const nextChats = nonEmpty.length > 0 ? nonEmpty : rawChats.slice(0, 1);
			const skippedEmpty = rawChats.length - nextChats.length;
			if (skippedEmpty > 0) {
				emit(`卡「${folder}」已跳过 ${skippedEmpty} 个 0 会话且无自定义数据的空子项目`);
			}
			chats = nextChats;
		}

		// 1. 检测是否存在旧版 创作/ 影子目录：按原包拆解并将 创作/ 完整保留到 .liyuan/legacy-authoring/ 供核对
		const effectiveCardBuf = readFileSync(cardFileAbs);
		const authoringDir = join(dirAbs, CARD_AUTHORING_DIR);
		const preserveAuthoringDir = existsSync(authoringDir);
		if (preserveAuthoringDir) {
			log.push(`卡「${folder}」检测到旧版 创作/ 目录，按原包拆解并将旧目录完整保留到 .liyuan/legacy-authoring/`);
		}

		// 2. 确定卡名并将原始卡包归档到 assets/cards/
		const rawCardObj = readCardRawBuffer(readFileSync(cardFileAbs)).raw;
		const rawData =
			rawCardObj.data && typeof rawCardObj.data === "object" ? (rawCardObj.data as Record<string, unknown>) : rawCardObj;
		const cardName = typeof rawData.name === "string" && rawData.name.trim() ? rawData.name.trim() : folder;
		const archiveRel = archiveLegacyCardBinary(cwd, cardFileAbs, cardName);

		// 3. 解析该卡实际挂载的外部世界书：
		//    - 显式配置了 cardCfg.lorebooks（含 []）严格沿用；
		//    - 未配置时仅对全局当前正在玩的活跃卡继承 globalLorebooks，严禁把全局挂载广播污染给其他无关卡
		const isGlobalActiveCard =
			globalActiveCardRel !== "" && legacyCardRel.replace(/\\/g, "/") === globalActiveCardRel;
		const effectiveLorebooks =
			cardCfg.lorebooks !== undefined ? cardCfg.lorebooks : isGlobalActiveCard ? globalLorebooks : [];
		const effectiveDisabledLore =
			cardCfg.disabledLore !== undefined ? cardCfg.disabledLore : globalDisabledLore;
		const skinOffList =
			cardCfg.cardSkinOff !== undefined ? cardCfg.cardSkinOff : globalCardSkinOff;
		const legacyCardNorm = legacyCardRel.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
		const skinEnabled = !skinOffList.some(
			(x) => x.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase() === legacyCardNorm,
		);

		// 4. 暂存老目录里的附属文件（先全部拷贝到临时工作区或直接准备创建的目标工作区）
		const legacyAgentsAbs = join(dirAbs, "AGENTS.md");
		const legacyAppendAbs = join(dirAbs, "APPEND_SYSTEM.md");
		const legacySkillsAbs = join(dirAbs, "技能");
		const legacyCardMemAbs = cardMemoryDirOf(dirAbs);
		const overlayCandidates = [
			join(dirAbs, CARD_OVERLAY_FILE),
			join(dir(cwd, "lore"), `${nameSafe(cardName)}.json`),
			join(dir(cwd, "lore"), `${nameSafe(folder)}.json`),
		].filter((p, idx, arr) => arr.indexOf(p) === idx && existsSync(p));

		// 先把老卡解包到一个临时干净模板目录，便于多子项目克隆 & 事务性安全切换
		const stageTemplateDir = join(
			cwd,
			DIRS.cache,
			`v3-mig-tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
		);
		const createdWorkspaces: Array<{ id: string; chatId?: string; mode: "roleplay" | "agent" }> = [];
		try {
			const unpacked = unpackCardBufferToDir(effectiveCardBuf, stageTemplateDir, {
				mountEmbeddedLore: true,
				sidecarCoverPath: sidecarCoverAbs,
			});

			// 内嵌世界书自动复制一份入共享世界书库（assets/lorebooks/）
			if (unpacked.embeddedLore && unpacked.embeddedLore.docs.length > 0) {
				const libRoot = libraryLorebooksRoot(cwd);
				const expectedName = safeFileStem(cardName, "lorebook", 48);
				if (!existsSync(join(libRoot, expectedName)) && !existsSync(join(libRoot, `${expectedName}.json`))) {
					saveLoreBookToLibrary(
						libRoot,
						{ ...unpacked.embeddedLore.meta, source: "card-import", sourceName: cardName },
						unpacked.embeddedLore.docs,
						{ folderName: cardName },
					);
				}
			}

			// 把卡级附属文件合入模板目录（同时剥离旧卡投影与世界书镜像，备份留于 .liyuan/legacy-agents-backup.md）
			if (existsSync(legacyAgentsAbs)) {
				copyPathSafe(legacyAgentsAbs, join(stageTemplateDir, "AGENTS.md"));
				ensureV3AgentsSanitized(stageTemplateDir);
			}
			if (existsSync(legacyAppendAbs)) copyPathSafe(legacyAppendAbs, join(stageTemplateDir, WS_APPEND_SYSTEM_FILE));
			if (existsSync(legacySkillsAbs)) copyPathSafe(legacySkillsAbs, join(stageTemplateDir, "skills"));

			// 把该卡实际挂载的外部共享世界书按值复制一份进工作区 lore/（与已拆解的卡自带书内容重复时自动跳过）
			for (const relBook of effectiveLorebooks) {
				const absBook = resolve(cwd, relBook);
				if (existsSync(absBook)) {
					try {
						const copied = copyLoreBookToWorkspace(absBook, stageTemplateDir, { skipIfDuplicate: true });
						if (copied.skippedDuplicate) {
							log.push(
								`卡「${folder}」已跳过与 lore/${copied.duplicateOf?.folder ?? "card"}/ 内容重复的外部世界书「${copied.bookName}」`,
							);
						}
					} catch {
						/* 跳过损坏外部书 */
					}
				}
			}
			// 迁移遗留补充设定集（无论有没有子项目都不丢！）
			for (const ov of overlayCandidates) {
				migrateOverlayLoreIntoWorkspace(ov, stageTemplateDir);
			}
			// 将老 disabledLore 映射为工作区副本 Frontmatter 的 enabled: false
			applyDisabledFingerprintsToWorkspaceLore(stageTemplateDir, effectiveDisabledLore);

			// 若有未解决冲突的 创作/ 目录，保全到模板 .liyuan/legacy-authoring/
			if (preserveAuthoringDir && existsSync(authoringDir)) {
				copyPathSafe(authoringDir, join(stageTemplateDir, WS_META_DIR, "legacy-authoring"));
			}
			// 若尚有未清理的老卡根手写记忆（常驻摘要.md / 记忆.md），保全到模板 memory/
			if (existsSync(legacyCardMemAbs)) {
				for (const [fn, targetName] of [
					["常驻摘要.md", "旧卡级常驻摘要.md"],
					["记忆.md", "旧卡级记忆手册.md"],
				] as const) {
					const src = join(legacyCardMemAbs, fn);
					if (existsSync(src) && readFileSync(src, "utf8").trim()) {
						mkdirSync(join(stageTemplateDir, "memory"), { recursive: true });
						copyPathSafe(src, join(stageTemplateDir, "memory", targetName));
					}
				}
			}

			// 将 dirAbs 里除了已处理旧结构外的用户自定义文件提前并入 stageTemplateDir，确保拆出的全部 1..N 工作区都能继承
			const legacySpecial = new Set<string>([
				...ALL_CHATS_DIRS,
				CARD_CONFIG_FILE,
				CARD_OVERLAY_FILE,
				CARD_AUTHORING_DIR,
				"记忆",
				"技能",
				"AGENTS.md",
				"APPEND_SYSTEM.md",
				".liyuan",
				basename(cardFileAbs),
				...(sidecarCoverAbs ? [basename(sidecarCoverAbs)] : []),
			]);
			for (const ent of readdirSync(dirAbs, { withFileTypes: true })) {
				if (legacySpecial.has(ent.name)) continue;
				const dst = join(stageTemplateDir, ent.name);
				if (!existsSync(dst)) copyPathSafe(join(dirAbs, ent.name), dst);
			}

			// 5. 为多子项目（第 2..N 个）先建独立工作区目录，最后再原地转换主目录（第 1 个 / 0 个）
			const legacyPreset = (cardCfg as Record<string, unknown>).preset;
			const baseMetaFields: Omit<WorkspaceMeta, "id" | "name" | "mode" | "createdAt"> = {
				version: WORKSPACE_VERSION,
				sourceCard: archiveRel,
				legacyCardRef: legacyCardRel,
				skinEnabled,
				agentSessionsMigrated: true,
				...(cardCfg.greeting !== undefined ? { greeting: cardCfg.greeting } : {}),
				...(cardCfg.greetingIndex !== undefined ? { greetingIndex: cardCfg.greetingIndex } : {}),
				...(typeof legacyPreset === "string" && legacyPreset.trim() ? { preset: legacyPreset } : {}),
				...(cardCfg.userName !== undefined ? { userName: cardCfg.userName } : {}),
				...(cardCfg.userPersona !== undefined ? { userPersona: cardCfg.userPersona } : {}),
				...(cardCfg.sandboxAllow?.length ? { sandboxAllow: [...cardCfg.sandboxAllow] } : {}),
				...(cardCfg.sandboxBashAllow?.length ? { sandboxBashAllow: [...cardCfg.sandboxBashAllow] } : {}),
			};

			// 5a. 第 2..N 个子项目各自展开为独立工作区
			for (let i = 1; i < chats.length; i += 1) {
				const chat = chats[i]!;
				const mode: "roleplay" | "agent" = chat.meta.mode === "agent" ? "agent" : "roleplay";
				const suffix = chat.meta.name?.trim() || chat.id.slice(-4);
				const wsName = `${cardCfg.displayName || cardName} · ${suffix}`;
				const newId = freeWorkspaceId(cwd, `${folder}-${suffix}`);
				const newDir = workspaceDirOf(cwd, newId);
				copyPathSafe(stageTemplateDir, newDir);
				copyChatRuntimeIntoWorkspace(chat, newDir);
				writeWorkspaceMeta(newDir, {
					...baseMetaFields,
					id: newId,
					name: wsName,
					mode,
					createdAt: chat.meta.createdAt || new Date().toISOString(),
				});
				new WorkspaceRepo(newDir).commit({ actor: "system", message: `从旧子项目「${suffix}」迁移到 V3 工作区`, force: true });
				createdWorkspaces.push({ id: newId, chatId: chat.id, mode });
			}

			// 5b. 第 1 个子项目（或无子项目）落入主工作区 cards/<folder>/
			const primaryChat = chats[0];
			const primaryMode: "roleplay" | "agent" = primaryChat?.meta.mode === "agent" ? "agent" : "roleplay";
			// 先将主子项目数据合入 stageTemplateDir，确认全部落盘后再替换 dirAbs 内的老三层内容
			if (primaryChat) {
				copyChatRuntimeIntoWorkspace(primaryChat, stageTemplateDir);
			} else {
				ensureWorkspaceRuntimeDirs(stageTemplateDir, "roleplay");
			}

			const primaryMeta: WorkspaceMeta = {
				...baseMetaFields,
				id: folder,
				name: cardCfg.displayName || cardName,
				mode: primaryMode,
				createdAt: primaryChat?.meta.createdAt || new Date().toISOString(),
			};
			writeWorkspaceMeta(stageTemplateDir, primaryMeta);
			new WorkspaceRepo(stageTemplateDir).commit({ actor: "system", message: `从旧卡空间「${folder}」迁移到 V3 工作区`, force: true });

			// 事务性原子替换原 dirAbs：先移走旧目录作回滚备份，再落位新 V3 目录，失败自动回滚不丢原卡
			const backupOldDir = `${dirAbs}.v3-mig-old-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
			let movedOld = false;
			try {
				renameSync(dirAbs, backupOldDir);
				movedOld = true;
				try {
					renameSync(stageTemplateDir, dirAbs);
				} catch (err) {
					const code = (err as { code?: string }).code;
					if (code !== "EXDEV" && code !== "EPERM") throw err;
					copyPathSafe(stageTemplateDir, dirAbs);
				}
				// 落位后再次校准 meta.id === folder，确保目录与元信息完全一致
				writeWorkspaceMeta(dirAbs, primaryMeta);
				rmSync(backupOldDir, { recursive: true, force: true });
			} catch (err) {
				if (movedOld && existsSync(backupOldDir)) {
					try {
						rmSync(dirAbs, { recursive: true, force: true });
						renameSync(backupOldDir, dirAbs);
					} catch {
						/* 回滚尽力而为，旧目录仍保留在 backupOldDir */
					}
				}
				throw err;
			}

			createdWorkspaces.unshift({ id: folder, chatId: primaryChat?.id, mode: primaryMode });
			records.push({
				legacyFolder: folder,
				legacyCardRel,
				archiveRel,
				workspaces: createdWorkspaces,
			});
			emit(
				chats.length > 1
					? `卡「${folder}」已无损拆分为 ${createdWorkspaces.length} 个独立 V3 工作区（原包归档至 ${archiveRel}）`
					: `卡「${folder}」已迁移为 V3 明文工作区（原包归档至 ${archiveRel}）`,
			);
		} finally {
			rmSync(stageTemplateDir, { recursive: true, force: true });
		}
	}

	} finally {
		// 6. 同步改写全部全局路径键控索引（即使某张卡中途失败，已落盘成功的卡也绝不漏写全局索引；原地写兼容 Docker 软链）
		rewriteGlobalIndicesForV3(cwd, records, log);
	}

	return {
		migrated: records.length > 0,
		backupZip,
		records,
		log,
	};
}
