/**
 * 梨园 Web 宿主（PLAN-PHASE3 §2）：进程内嵌 pi SDK，向浏览器暴露 wire 协议。
 *
 * D3 扩展条款：本文件是接线层之外唯一允许接触 pi API 的地方，且只许碰
 * 会话托管面（runtime 创建 / 事件订阅 / prompt / abort / bindExtensions / 树导航桥接）；
 * 领域逻辑在 .liyuan/extensions/roleplay.ts；本文件只碰会话托管面。
 * 前端只见 wire 协议（server/wire.ts）。
 *
 * 用法：node server/main.ts [--new]        （cwd 必须是 Liyuan/ 产品根）
 *   HOST=0.0.0.0 PORT=7620 可经环境变量覆盖。默认绑 0.0.0.0：手机可连，勿暴露公网。
 *   --new 开新会话；默认续接最近会话。同一会话勿同时开 TUI（无文件锁）。
 */

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	getAgentDir,
	SessionManager,
	type AgentSession,
	type CreateAgentSessionRuntimeFactory,
} from "@liyuan/agent-runtime";

import {
	ACCESS_COOKIE,
	clearPassword,
	issueToken,
	loadAccess,
	parseCookies,
	revokeToken,
	setPassword,
	verifyPassword,
	verifyToken,
	type AccessData,
} from "../src/access.ts";
import {
	formatAskAnswersText,
	type AskAnswerItem,
	type AskQuestionItem,
	type AskReplyOutcome,
} from "../src/ask-choice.ts";
import {
	applyEntryThinkingMap,
	findModelEntry,
	loadAgentConfig,
	normalizeAgentConfig,
	syncAgentConfigToRuntime,
} from "../src/agent-config.ts";
import { loadCardFile, readCardRawJson } from "../src/card.ts";
import { applyMacros } from "../src/card-macros.ts";
import { prepareDisplayText } from "../src/postprocess.ts";
import { findInitVar, findSchemaDefaults, seedMvuIfNeeded } from "../src/mvu.ts";
import { authorScriptManifest, extractAuthorScripts } from "../src/authorScripts.ts";
import { ScriptApiService, type ScriptMessageItem, type ScriptTargetDescriptor } from "../src/script-api.ts";
import { buildGreeting, resolveGreetingSelection } from "../src/greeting.ts";
import { StageEngine, type AssistantMsgLike, type StageModelLike, type StageStreamFn } from "../src/stage/engine.ts";
import { wrapSideRelayStreamFn } from "../src/stage/provider-relay-stream.ts";
import { displayConversationBranch, storyBranch, messageMode } from "../src/conversation-mode.ts";
import { buildCardPreviewRequest, CardPreviewHub } from "./card-preview.ts";
import { buildWorkspacePreview } from "./card-preview.ts";
import { WorkspaceWatcher } from "./workspace-watcher.ts";
import { findLegacyCardFolders, migrateLegacyCardsToV3Workspaces } from "../src/migrate-v3.ts";
import {
	createBlankWorkspace,
	ensureWorkspaceRuntimeDirs,
	invalidateWorkspaceListCache,
	isV3WorkspaceDir,
	listWorkspaces,
	readWorkspaceMeta,
	resolveWorkspace,
	workspaceContentStamp,
	workspaceSessionsDirForMode,
	writeWorkspaceMeta,
} from "../src/workspace.ts";
import { buildWorkspaceOverview, checkWorkspaceIntegrity } from "../src/workspace-check.ts";
import { readWorkspaceCardData } from "../src/workspace-codec.ts";
import { uploadFsBuffer } from "../src/workspace-fs.ts";
import { ScreenshotHub } from "./screenshot.ts";
import { stateFromBranch, SUMMARY_ENTRY_TYPE, type BranchEntryLike } from "../src/stage/assemble.ts";
import { appendFrontAddonForDisplay, extractBranchFrontAddons } from "../src/stage/card-front-addon.ts";
import {
	activePanels,
	closePanel as closePanelInMap,
	closeWorkspacePanel,
	loadPanels,
	loadWorkspacePanels,
	savePanels,
	writePanel,
	writeWorkspacePanel,
} from "../src/panels.ts";
import {
	dir,
	migrateLegacyLayout,
	preferLiyuanAgentHome,
	seedBuiltinSkills,
	seedStageSystemPrompt,
	resolveConfigPath,
	takeAgentMergeLog,
} from "../src/paths.ts";
import { seedBashDenylist } from "../src/bash-denylist.ts";
import { seedRelayRules } from "../src/relay-rules.ts";
import { activeRosterSets, applyPatch, formatState, loadState, saveState, type RosterTableKey } from "../src/state.ts";
import { DEFAULT_CONFIG, type RpConfig, type WorldState } from "../src/types.ts";
import {
	loadTtsConfig,
	saveAudioBuffer,
	synthesizeSpeech,
	ttsConfigHint,
} from "../src/tts.ts";
import {
	buildAncestryIndex,
	buildAutoWorldlineGraph,
	buildWorldlineView,
	extractSaves,
	flattenWorldlineSaves,
	latestSaveOnBranch,
	loadWorldlineMeta,
	planNewSave,
	renameWorldline as renameWorldlineMeta,
	RP_SAVE_TYPE,
	saveWorldlineMeta,
	softDeleteSave,
	type AutoTreeEntry,
	type TreeEntryLite,
} from "../src/worldline.ts";
import {
	lastStoryUserEntryId,
	listReplyVariants,
	swipeMetaForUser,
	type SwipeEntry,
} from "../src/swipe.ts";
import {
	memoryArchiveCompacted,
	memorySearchReport,
	onNarrativeTurnEnd,
} from "../src/memory/index.ts";
import {
	currentCardPath,
	deleteLoreEntryAnywhere,
	handleApiRequest,
	loadCardFrontSnapshot,
	loadConfig,
	loadMergedLoreMarked,
	lorebookShelf,
	loreWriteTargets,
	patchLoreEntryAnywhere,
	saveConfig,
	setLorebookMounted,
	syncCardFiles,
	thinkingLevelOfEntry,
	writeMaybeGzip,
	type CurrentModelInfo,
	type PresetSyncResult,
	type RestHost,
} from "./rest.ts";

// 用户级 agent 目录 → ~/.liyuan/agent（须在 getAgentDir / 建会话之前）
// 并合并 fork 改名后遗留的 ~/.pi/agent（会话/配置，不覆盖更新的新树）
const agentHome = preferLiyuanAgentHome();
import {
	isBackstageText,
	skinAtDepth,
	summarizeToolResult,
	toWireHistory,
	toWireMsg,
	type ClientFrame,
	type ServerFrame,
	type WireActivity,
	type WireNames,
	type WireStats,
	type WireStoryFile,
	type WireCheckpoint,
} from "./wire.ts";
import { chapterTitle, listStoryFiles, STORY_CHECKPOINT_TYPE, StoryHistory, storyDirectory, type Checkpoint } from "../src/stage/story-history.ts";
import {
	backfillRoleplayBranchToStory,
	extractRoleplayBranchBeats,
	findNoteFilesWrittenInUserTurn,
	findStoryFileForUserTurn,
	parseBeatMarkdown,
	pruneOrphanedRoleplayStoryFiles,
	restoreStashedFiles,
	stashFilesForReroll,
	STORY_BACKFILL_TYPE,
	STORY_GREETING_FILE,
	syncStoryFromRoleplayBranch,
	upsertStoryBeatFile,
	writeStoryGreetingFile,
	type StashedRerollFile,
} from "../src/stage/story-beat.ts";
import {
	exportChatTranscript,
	exportNovelManuscript,
	normalizeChapterFileName,
	stripCardFrontendForExport,
} from "../src/novel-export.ts";
import { DISCUSSION_SUMMARY_TYPE } from "../src/stage/discussion.ts";
import { CHAT_META_FILE, chatDirOf, chatSessionsDirOf, ensureGlobalRuntimeDirs, globalSessionsDir, globalWorkspaceDir, insidePath, sameCardPath } from "../src/paths.ts";
import { loadPersonas, personaForCard } from "../src/personas.ts";
import { readSessionCardInfo } from "../src/session-scan.ts";
import { getUiLocale, t } from "../src/i18n/index.ts";
import { chatDataPath, chatDirOfSessionDir, chatModeOfSessionDir, isGlobalSessionDir, isInternalChatWorkspacePath, listChatMarkdownAssets, listCardSpaces, migrateLegacyCardChats, resolveCardSpace } from "../src/cardspace.ts";
import { chatSessionsOf, chatsOfCard, ensureStorySessionDir, newChatSessionDir, storySessionTarget } from "../src/story-guide.ts";
import { alreadyMigrated, applyCardMigration, migrateLegacyCardMemoryToChatAssets, planCardMigration, planOrphanSessions, promoteStagedCard } from "../src/migrate-cards.ts";
import {
	appendLorebookFileEntry,
	mountedLorebookPaths,
} from "../src/lorebook.ts";
import {
	resetWorkspaceState,
	resolveEffectiveWorldState,
	syncBranchStateToWorkspace,
	writeWorkspaceState,
} from "../src/workspace-store/state-store.ts";
import { clearWorkspaceRecap, invalidateWorkspaceRecapIfStale, syncBranchRecapToWorkspace } from "../src/workspace-store/recap.ts";
import { readVectorSyncIndex, syncWorkspaceVectorMemory } from "../src/workspace-store/memory-sync.ts";
import {
	WorkspaceRepo,
	exportWorkspaceArchive,
	filterRepoChangeSet,
	hasRepoChanges,
	importWorkspaceArchive,
	repoCommitToStoryCheckpoint,
	type RepoActor,
	type RepoCommit,
	type RepoScope,
} from "../src/workspace-store/index.ts";
import { applyPendingBackupRestore, BACKUP_ROOT, buildBackupZip, projectSessionDir } from "../src/backup.ts";
import { assetVault, SNAPSHOT_INTERVAL_MS } from "../src/asset-vault.ts";
import { fileChangeOf, toolStartDetail } from "../src/activity-format.ts";
import {
	checkLatestRelease,
	compareVersions,
	downloadAndStage,
	discardPendingUpdate,
	readPendingUpdate,
	type UpdateCheckResult,
} from "../src/update.ts";
import type { UpdateWire } from "./wire.ts";
import {
	defaultSessionEnabledIds,
	getMcpHub,
	RP_MCP_TYPE,
} from "../src/mcp.ts";
import { mcpEnabledFromBranch } from "../src/stage/mcp-stage.ts";
import { createCliFrontend, formatCliUsage, parseCliArgs, type CliFrontend } from "./cli-frontend.ts";
import {
	classifyControlRisk,
	discoverControlCatalog,
	dispatchInProcessApi,
	type ControlExtraHost,
} from "./inprocess-api.ts";
import { tryHandleCliCommand } from "./cli-commands.ts";

const cliArgs = parseCliArgs(process.argv.slice(2));
if (cliArgs.help) {
	process.stdout.write(`${formatCliUsage()}\n`);
	process.exit(0);
}
const bootLog = (line: string) => {
	// --json 模式下启动日志走 stderr，避免污染 stdout 的 NDJSON 流
	if (cliArgs.json) console.error(line);
	else console.log(line);
};

const cwd = process.cwd();
// 桌面版（docs/PLAN-DESKTOP.md §四）：cwd＝数据根（用户可见、可写），产品根只读、
// 经 LIYUAN_PRODUCT_ROOT 告知；若从独立数据目录直接 `node /path/to/server/main.ts`
// 启动而未设 LIYUAN_PRODUCT_ROOT，则自动探测代码仓根（含 assets/），避免扩展与 web/dist 失联。
const serverCodeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const productRoot =
	process.env.LIYUAN_PRODUCT_ROOT ??
	(existsSync(join(serverCodeRoot, "assets")) ? serverCodeRoot : cwd);
const HOST = process.env.HOST ?? "0.0.0.0";
const PORT = Number(process.env.PORT ?? 7620);
const newSessionFlag = cliArgs.newSession;
/**
 * CLI 模式（`--cli` / `-p` / `--api` / `--json`）：终端前端，与 Web 共用同一份台上引擎与进程内控制总线。
 * HTTP/WS 一律不启，支持交互式 REPL、单轮非交互执行与纯管理接口直调。
 */
const cliMode = cliArgs.cliMode;

// 数据目录/配置文件：.rp-* → .liyuan-*，rp.config.json → liyuan.config.json
for (const line of migrateLegacyLayout(cwd)) {
	bootLog(`[liyuan] 迁移 ${line}`); // i18n-ignore：终端日志
}

// 待恢复备份（导入备份后重启触发）：必须在播种系统提示词与内置技能之前铺回数据，
// 以便紧接着的 seedStageSystemPrompt / seedBuiltinSkills 自动平滑升级备份中的旧默认提示词并补齐新版内置技能。
for (const line of applyPendingBackupRestore(cwd, agentHome)) {
	bootLog(`[liyuan] 恢复 ${line}`); // i18n-ignore：终端日志
}

// 扮演骨架与内置技能播种（首次启动落盘默认模板，未手改的旧版默认提示词/内置技能自动平滑升级，用户手改过的一律不动）
seedStageSystemPrompt(productRoot, agentHome);
seedBashDenylist(agentHome);
seedRelayRules(agentHome);
seedBuiltinSkills(cwd, productRoot);

// 卡＝工作空间一次性迁移（仅旧 V0/V1/V2 仓库运行；一旦进入 V3，assets/cards/ 变为只读原包库，绝不再升格搬出）。
const isV3Repo =
	Boolean(loadConfig(cwd).workspace) ||
	(loadConfig(cwd).configVersion ?? 0) >= 3 ||
	listWorkspaces(cwd).length > 0;

if (!isV3Repo && !alreadyMigrated(cwd)) {
	const plan = planCardMigration(cwd, projectSessionDir(cwd, agentHome));
	if (plan.cards.length > 0 || plan.sessions.length > 0) {
		let backupOk = true;
		try {
			const snap = join(cwd, BACKUP_ROOT, `pre-cards-migration-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`);
			const { count } = buildBackupZip(cwd, agentHome, snap);
			console.log(`[liyuan] 迁移前快照：${count} 项 → ${basename(snap)}`); // i18n-ignore：终端日志
		} catch (err) {
			backupOk = false;
			console.error(`[liyuan] 迁移前快照失败，跳过迁移：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：终端日志
		}
		if (backupOk && !alreadyMigrated(cwd)) {
			for (const line of applyCardMigration(cwd, plan)) console.log(`[liyuan] 卡迁移 ${line}`); // i18n-ignore：终端日志
		}
	}
}

if (!isV3Repo) {
	const cur = loadConfig(cwd).card ?? "";
	if (cur) {
		try {
			const promoted = promoteStagedCard(cwd, projectSessionDir(cwd, agentHome), cur);
			if (promoted) console.log(`[liyuan] 卡迁移 当前卡升格：${cur} → ${promoted}`); // i18n-ignore：终端日志
		} catch (err) {
			console.error(`[liyuan] 当前卡升格失败：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：终端日志
		}
	}
}

{
	try {
		if (!isV3Repo) {
			const strays = planOrphanSessions(cwd, projectSessionDir(cwd, agentHome));
			if (strays.length > 0) {
				for (const line of applyCardMigration(cwd, { cards: [], sessions: strays, skipped: [] })) {
					console.log(`[liyuan] 卡迁移 ${line}`); // i18n-ignore：终端日志
				}
			}
			// 若即将进入 V3 迁移，跳过旧 V2 的 migrateLegacyCardMemoryToChatAssets（它会在多对话卡里删卡根记忆并仅把补充设定集扁平摊进 1 个对话），
			// 由下方 migrateLegacyCardsToV3Workspaces 无损保全到全部拆出工作区的 lore/补充设定/ 与 memory/旧卡级*.md。
			if (findLegacyCardFolders(cwd).length === 0) {
				for (const line of migrateLegacyCardMemoryToChatAssets(cwd)) {
					console.log(`[liyuan] 资产迁移 ${line}`); // i18n-ignore：终端日志
				}
			}
			for (const line of migrateLegacyCardChats(cwd)) {
				console.log(`[liyuan] 对话目录迁移 ${line}`); // i18n-ignore：终端日志
			}
		}
		migrateLegacyCardsToV3Workspaces(cwd, agentHome, {
			onProgress: (line) => console.log(`[liyuan] V3工作区迁移 ${line}`), // i18n-ignore：终端日志
		});
	} catch (err) {
		console.error(`[liyuan] 收散会话失败：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：终端日志
	}
}

// 自操作接口（LIYUAN_HTTP → 剧情 system prompt）已退役（2026-07-14）：剧情模型不再 curl 自家 API。
// 曾接手它的右栏「助手」也已于 2026-09-12 删除——要动配置/文件走主会话工作模式。

// Windows 环境修补（F3 实测缺陷，2026-07-10）：pi 以非登录模式启动 bash，PATH 里没有
// Git 的 usr/bin，agent 的 bash 工具找不到 cat/sed/grep 等 coreutils（python3 还会撞上
// 微软商店 stub）。从 .liyuan/settings.json 的 shellPath 推导 usr/bin 前置进 PATH，子进程继承。
try {
	const settings = JSON.parse(readFileSync(join(cwd, ".liyuan", "settings.json"), "utf8")) as { shellPath?: string };
	if (settings.shellPath) {
		const usrBin = dirname(settings.shellPath);
		if (existsSync(usrBin) && !(process.env.PATH ?? "").split(";").includes(usrBin)) {
			process.env.PATH = `${usrBin};${process.env.PATH ?? ""}`;
		}
	}
} catch {
	// 无 settings.json 或不可读：跳过（非 Windows/标准安装不需要修补）
}

// ---------- 显示名（角色/用户）：直接读配置与卡（领域层，合法） ----------

const names: WireNames = { charName: "角色", userName: "用户" }; // i18n-ignore：模块顶层不翻，refreshNamesFromConfig 启动即覆盖
/** 当前卡标识（liyuan.config.json 的 card 路径原文，兼容会话过滤用） */
let cardPath = "";
/** V3 当前工作区 ID（优先于旧 cardPath） */
let activeWorkspaceId = "";

const activeWorkspace = () => {
	if (activeWorkspaceId) {
		const hit = resolveWorkspace(cwd, activeWorkspaceId);
		if (hit) return hit;
	}
	if (cardPath) {
		const hit = resolveWorkspace(cwd, cardPath);
		if (hit) return hit;
	}
	return null;
};

/** 从项目配置刷新显示名与当前工作区/卡（启动时与每次配置写入/会话重载后调用） */
const refreshNamesFromConfig = () => {
	names.charName = t("角色");
	names.userName = t("用户");
	cardPath = "";
	activeWorkspaceId = "";
	try {
		const config = JSON.parse(readFileSync(resolveConfigPath(cwd), "utf8")) as {
			card?: string;
			workspace?: string;
			userName?: string;
			displayName?: string;
		};
		if (config.userName) names.userName = config.userName;
		const ws =
			(config.workspace ? resolveWorkspace(cwd, config.workspace) : null) ??
			(config.card ? resolveWorkspace(cwd, config.card) : null);
		if (ws) {
			activeWorkspaceId = ws.id;
			cardPath = `cards/${ws.id}`;
			names.charName = ws.meta.name || ws.card.name;
			if (ws.meta.userName) names.userName = ws.meta.userName;
		} else if (config.card) {
			cardPath = config.card;
			const abs = isAbsolute(config.card) ? config.card : join(cwd, config.card);
			names.charName = loadCardFile(abs).name;
		}
		if (config.displayName) names.charName = config.displayName;
	} catch (err) {
		console.error(`[liyuan] 读取角色显示名失败（用占位名继续）：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：终端日志
	}
};
refreshNamesFromConfig();

// ---------- pi 会话宿主 ----------

let sharedModelRuntime: AgentSession["modelRuntime"] | undefined;
let sharedSettingsManager: AgentSession["settingsManager"] | undefined;

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
	const services = await createAgentSessionServices({
		cwd,
		...(sharedModelRuntime ? { modelRuntime: sharedModelRuntime } : {}),
		...(sharedSettingsManager ? { settingsManager: sharedSettingsManager } : {}),
		// 刀1（PLAN-AGENT-SLOTS §一）：打开 pi 的上下文文件槽位后，应用根目录自己的
		// AGENTS.md/CLAUDE.md（开发者指令：铁律、src 索引、测试命令）会顺着 cwd 进
		// 扮演基座——那是给改梨园代码的 agent 看的，不是剧情素材。只滤应用根这一层；
		// 卡目录及用户自建的 AGENTS.md（刀3 的正主）照常继承。
		resourceLoaderOptions: {
			noThemes: true,
			noPromptTemplates: true,
			// 桌面版：cwd＝数据根，pi 按 cwd/.liyuan/extensions 扫不到产品扩展——经 pi 现成的
			// 显式路径通道指到产品根（roleplay.ts 的 ../../src 相对引用只在那一侧成立）。
			// 通道只认单个文件（目录语义是「包根」），照 stage 规则枚举 *.ts。
			...(productRoot !== cwd
				? {
						additionalExtensionPaths: existsSync(join(productRoot, ".liyuan", "extensions"))
							? readdirSync(join(productRoot, ".liyuan", "extensions"))
									.filter((f) => f.endsWith(".ts"))
									.map((f) => join(productRoot, ".liyuan", "extensions", f))
							: [],
					}
				: {}),
			agentsFilesOverride: (base) => ({
				agentsFiles: base.agentsFiles.filter((f) => {
					const rel = relative(cwd, f.path);
					return !(rel === "AGENTS.md" || rel === "CLAUDE.md" || rel === "AGENTS.override.md");
				}),
			}),
			// 刀2：用户规矩由 stage 每拍现读（materials 指纹缓存，改完下一拍生效）；
			// pi 原生的 APPEND_SYSTEM.md 发现是启动时缓存的，退出它＝单一主人=stage，不双份。
			appendSystemPromptOverride: () => [],
		},
	});
	sharedModelRuntime = services.modelRuntime;
	sharedSettingsManager = services.settingsManager;
	return {
		...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
		services,
		diagnostics: services.diagnostics,
	};
};

// 刀4 引导：
// - `--global` 或 0 工作区且无有效卡文件 → 直接进入无工作区独立会话（.liyuan-global/sessions）；
// - 否则当前卡是 cards/ 卡文件夹 ⇒ 按两层布局定 sessionDir（最新子项目的会话目录）；
// - 否则 undefined ⇒ pi 默认目录（老布局）。--new 仍表示「开局就要干净的」。
const bootGuide = storySessionTarget(cwd, cardPath);
if (bootGuide.space && !bootGuide.sessionDir) {
	bootGuide.sessionDir = ensureStorySessionDir(cwd, cardPath) ?? undefined;
}
const hasBootCardFile = Boolean(cardPath && existsSync(isAbsolute(cardPath) ? cardPath : join(cwd, cardPath)));
const bootStandaloneGlobal = cliArgs.global || (!bootGuide.space && !bootGuide.sessionDir && !activeWorkspace() && !hasBootCardFile);
const bootSessionDir = bootStandaloneGlobal ? ensureGlobalRuntimeDirs(cwd).sessionsDir : bootGuide.sessionDir;
let runtime = await createAgentSessionRuntime(createRuntime, {
	cwd,
	agentDir: getAgentDir(),
	sessionManager: bootStandaloneGlobal
		? newSessionFlag
			? SessionManager.create(cwd, bootSessionDir)
			: SessionManager.continueRecent(cwd, bootSessionDir)
		: newSessionFlag || (bootSessionDir === undefined && !bootGuide.space)
			? SessionManager.create(cwd, bootSessionDir ?? undefined)
			: SessionManager.continueRecent(cwd, bootSessionDir ?? undefined),
});

let session: AgentSession = runtime.session;
const isGlobalSessionActive = (): boolean => isGlobalSessionDir(session.sessionManager.getSessionDir?.());
let stage: StageEngine;
let unsubscribe: (() => void) | undefined;

// ---------- WS 广播 ----------

const clients = new Set<WebSocket>();

const wsAlive = new WeakMap<WebSocket, boolean>();
const wsPingTimer = cliMode
	? undefined
	: setInterval(() => {
			for (const sock of clients) {
				if (sock.readyState !== sock.OPEN) continue;
				if (wsAlive.get(sock) === false) {
					sock.terminate();
					clients.delete(sock);
					continue;
				}
				wsAlive.set(sock, false);
				sock.ping();
			}
		}, 20_000);

/**
 * 资料保护快照（刀3，docs/PLAN-AGENT-BACK-TO-PI.md §四）的定时兜底。
 * 没有 OS 隔离时，这是唯一能覆盖「agent 用 bash 直写素材目录」那条路径的机制；
 * 经 API 的写/删另有 server/rest.ts 每请求的补快照。unref：别拖住进程退出。
 */
const assetSnapshotTimer = cliMode
	? undefined
	: setInterval(() => {
			try {
				const c = assetVault(cwd).snapshot("timer");
				if (c) console.log(`[liyuan] 素材快照：${Object.keys(c.files).length} 个文件有记录`); // i18n-ignore：终端日志
			} catch (err) {
				console.error(`[liyuan] 素材快照失败：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：终端日志
			}
		}, SNAPSHOT_INTERVAL_MS);
assetSnapshotTimer?.unref();
wsPingTimer?.unref();
let cli: CliFrontend | undefined;
let sessionAllowHighRiskControl = false;
let suppressCliStartupNoise = cliMode;
let lastTurnError: string | undefined;
let pendingCliDraftText: string | undefined;
const deferredHostActions: Array<{ label: string; run: () => Promise<string | void> }> = [];
let flushingDeferred = false;
const broadcast = (frame: ServerFrame) => {
	if (cli) {
		if (frame.type === "notify") {
			if (suppressCliStartupNoise && /^RP 模式：.*已装载/.test(frame.text)) {
				// 启动参数切换期间抑制重复装载回显
			} else {
				cli.emitEvent({ type: "notify", level: frame.level, text: frame.text }, `[${frame.level}] ${frame.text}`);
			}
		} else if (frame.type === "error") {
			cli.emitEvent({ type: "error", text: frame.text }, `[error] ${frame.text}`);
		}
	}
	const data = JSON.stringify(frame);
	for (const ws of clients) {
		if (ws.readyState === ws.OPEN) ws.send(data);
	}
};
/** agent 预览：广播请求并返回在线页面数（0 ＝ 没人能渲染） */
const cardPreviews = new CardPreviewHub((request) => {
	const frame = { type: "card_preview" as const, ...request };
	broadcast(frame);
	return [...clients].filter((ws) => ws.readyState === ws.OPEN).length;
});
/** agent 截图：广播请求，页面把渲染好的稿子截成 PNG 回报 */
const screenshots = new ScreenshotHub((request) => {
	broadcast({ type: "screenshot", ...request });
	return [...clients].filter((ws) => ws.readyState === ws.OPEN).length;
});

// ---------- 在线更新（主页 chip → 弹窗 → toast 进度；替换由启动脚本完成） ----------

const APP_VERSION: string = (() => {
	// 桌面版：数据根没有 package.json，版本取自产品根（源码包两根合一，先命中 cwd）
	for (const root of [cwd, productRoot]) {
		try {
			return (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string }).version ?? "0.0.0";
		} catch {
			/* 换下一个根 */
		}
	}
	return "0.0.0";
})();

let updateState: UpdateWire = { phase: "none", currentVersion: APP_VERSION };
let updateCheck: UpdateCheckResult | null = null;
let updateBusy = false;

const UPDATE_SUPERVISED = process.env.LIYUAN_SUPERVISED === "1";
/** Docker 部署：升级靠宿主机 git pull + rebuild，容器内不下载 zip（覆盖只写可写层、重建即丢） */
const IS_DOCKER = existsSync("/.dockerenv") || process.env.LIYUAN_DOCKER === "1";
/** 桌面版：升级走安装包，应用内 zip 更新没有启动脚本接盘（docs/PLAN-DESKTOP.md §四） */
const IS_DESKTOP = process.env.LIYUAN_DESKTOP === "1";
const updateFramePayload = (): UpdateWire => ({
	...updateState,
	supervised: UPDATE_SUPERVISED,
	dockerDeploy: IS_DOCKER,
	desktopDeploy: IS_DESKTOP,
});
const pushUpdate = () => broadcast({ type: "update", update: updateFramePayload() });

/** 启动后静默检查一次；失败不提示（manual 时才把 error 带给 UI） */
const runUpdateCheck = async (manual: boolean): Promise<void> => {
	// 已有暂存包：直接就绪态（跨重启持久；旧暂存版本低于当前版则丢弃）
	const pending = readPendingUpdate(cwd);
	if (pending) {
		if (IS_DOCKER || IS_DESKTOP || compareVersions(pending.version, APP_VERSION) <= 0) {
			discardPendingUpdate(cwd);
		} else {
			updateState = {
				phase: "ready",
				currentVersion: APP_VERSION,
				latestVersion: pending.version,
				verified: pending.verified,
			};
			pushUpdate();
			return;
		}
	}
	const r = await checkLatestRelease(APP_VERSION);
	updateCheck = r;
	if (r.error) {
		if (manual) {
			updateState = { ...updateState, phase: updateState.phase === "ready" ? "ready" : "none", error: r.error };
			pushUpdate();
		}
		return; // 静默降级：启动检查失败不打扰
	}
	if (r.hasUpdate && r.asset) {
		updateState = {
			phase: "available",
			currentVersion: APP_VERSION,
			latestVersion: r.latestVersion ?? undefined,
			releaseName: r.releaseName,
			releaseNotes: r.releaseNotes,
			releaseUrl: r.releaseUrl,
			publishedAt: r.publishedAt,
			assetSize: r.asset.size,
		};
	} else {
		updateState = { phase: "none", currentVersion: APP_VERSION, latestVersion: r.latestVersion ?? undefined };
	}
	pushUpdate();
};

/** 下载并暂存（进度限流 500ms 一帧）；完成后 ready，失败回 available 带 error */
const startUpdateDownload = async (mirror?: string): Promise<void> => {
	if (IS_DOCKER) throw new Error(t("Docker 部署请到宿主机执行 git pull && docker compose up -d --build"));
	if (IS_DESKTOP) throw new Error(t("桌面版请到 GitHub Releases 下载新版安装包"));
	if (updateBusy) throw new Error(t("已在下载中"));
	if (!updateCheck?.hasUpdate || !updateCheck.asset) throw new Error(t("没有可下载的更新"));
	updateBusy = true;
	const base = updateState;
	updateState = { ...base, phase: "downloading", received: 0, total: updateCheck.asset.size, error: undefined };
	pushUpdate();
	let lastPush = 0;
	try {
		const pending = await downloadAndStage({
			cwd,
			check: updateCheck,
			mirror,
			onProgress: (p) => {
				const now = Date.now();
				if (now - lastPush < 500) return;
				lastPush = now;
				updateState = { ...updateState, received: p.received, total: p.total || updateCheck?.asset?.size || 0 };
				pushUpdate();
			},
		});
		updateState = {
			phase: "ready",
			currentVersion: APP_VERSION,
			latestVersion: pending.version,
			releaseUrl: base.releaseUrl,
			verified: pending.verified,
		};
		pushUpdate();
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		updateState = { ...base, phase: "available", error: msg };
		pushUpdate();
		throw new Error(t("下载更新失败：{msg}", { msg }));
	} finally {
		updateBusy = false;
	}
};

// 启动 3s 后后台静默检查（仅 Web 服务模式；CLI 模式不后台联网检查更新）
const updateCheckTimer = cliMode ? undefined : setTimeout(() => void runUpdateCheck(false).catch(() => {}), 3000);
updateCheckTimer?.unref();

// ---------- 会话统计与世界状态（右栏信息面板的数据源） ----------

const safeStats = (): WireStats | null => {
	try {
		const s = session.getSessionStats();
		// 引擎自算优先：压缩刚发生、下一拍真实 usage 还没落地时，pi 的数还停在压缩前
		// （压缩条目是 custom entry，不进 pi 的消息列表）。其余时刻仍用 pi 的实测值。
		const cu = stage?.contextUsage?.() ?? s.contextUsage;
		// 消息数按当前活动分支统计（不含重 roll 废弃变体与其他世界线分支），与压缩拍数口径一致
		const rawBranch = session.sessionManager.getBranch() as Array<{
			type?: string;
			customType?: string;
			message?: { role?: string };
		}>;
		const isAgent = chatModeOfSessionDir(session.sessionManager.getSessionDir?.()) === "agent";
		const activeBranch = isAgent
			? rawBranch
			: applyDraftRevisions(storyBranch(rawBranch as never) as never, { omitEditRequests: true }) as typeof rawBranch;
		let userMessages = 0;
		let assistantMessages = 0;
		for (const e of activeBranch) {
			if (e.type === "message") {
				if (e.message?.role === "user") userMessages++;
				else if (e.message?.role === "assistant") assistantMessages++;
			} else if (e.type === "custom_message") {
				if (e.customType === "rp-import") userMessages++;
				else if (e.customType === "rp-edited-reply") assistantMessages++;
			}
		}
		return {
			userMessages,
			assistantMessages,
			totalTokens: s.tokens.total,
			cost: s.cost,
			contextPercent: cu?.percent ?? null,
			contextTokens: cu?.tokens ?? null,
			contextWindow: cu?.contextWindow ?? session.model?.contextWindow ?? null,
		};
	} catch {
		return null;
	}
};

/**
 * 子项目级数据的落点：**一个子项目一份**（同一子项目里的多个会话看同一份账本／面板／世界线
 * ——那正是「在第二个会话窗口继续聊」的意思）。老布局（尚未迁移／内存会话）自动回落到
 * 今天按 sessionId 分文件的旧路径，分叉只在 src/cardspace.ts 的 chatDataPath 里那一处。
 */
const stateFileOf = (sessionId: string = session.sessionId) =>
	chatDataPath(cwd, session.sessionManager.getSessionDir(), sessionId, "state");
const panelsFileOf = (sessionId: string = session.sessionId) =>
	chatDataPath(cwd, session.sessionManager.getSessionDir(), sessionId, "panels");
const worldlineFileOf = (sessionId: string = session.sessionId) =>
	chatDataPath(cwd, session.sessionManager.getSessionDir(), sessionId, "worldline");

/**
 * 向量记忆的作用域：新布局落在子项目里（`<子项目>/向量记忆/`），一个子项目一份；
 * 老布局没有 chatDir ⇒ 仍按 `<卡hash>__<sessionId>` 落全局，行为不变。
 */
const memoryScopeFor = (sessionId: string = session.sessionId) => ({
	sessionId,
	card: cardPath || undefined,
	chatDir: chatDirOfSessionDir(session.sessionManager.getSessionDir()) ?? undefined,
});

/**
 * 落盘即推送的目录监听：落点随会话走，故换会话/换子项目时要重挂（rearm 由 bindSession 调）。
 * Windows 下同一次写可能触发多次事件，200ms 去抖。
 */
const makeDataWatcher = (kind: "state" | "panels", onHit: () => void) => {
	let watcher: ReturnType<typeof watch> | undefined;
	let armedDir = "";
	let armedFile = "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	return {
		rearm() {
			if (cliMode) return;
			const target = stateOrPanels(kind);
			const d = dirname(target);
			const f = basename(target);
			if (d === armedDir && f === armedFile && watcher) return;
			try {
				watcher?.close();
			} catch {
				/* 已失效的监听关不掉不影响重挂 */
			}
			watcher = undefined;
			armedDir = d;
			armedFile = f;
			try {
				mkdirSync(d, { recursive: true });
				watcher = watch(d, (_evt, filename) => {
					if (filename !== armedFile) return;
					clearTimeout(timer);
					timer = setTimeout(() => {
						try {
							onHit();
						} catch {
							// 读取竞态（写入未完成）：下次事件再推
						}
					}, 200);
				});
			} catch {
				watcher = undefined; // 目录还不存在等：下次 rearm 再试
			}
		},
		close() {
			clearTimeout(timer);
			try {
				watcher?.close();
			} catch {
				/* ignore */
			}
			watcher = undefined;
		},
	};
};
const stateOrPanels = (kind: "state" | "panels") => (kind === "state" ? stateFileOf() : panelsFileOf());
/**
 * 展示用账本。权威是会话树（R4：世界 = f(分支)）——swipe/rewind/切世界线后
 * 磁盘缓存仍是旧分支的账本，只有树快照能给出当前分支的正确值。
 * 树上无快照（未记账的新会话）时回落磁盘缓存：旧会话与导入建账都只有文件。
 *
 * MVU 卡：读出的 state 若还没建变量树（首拍/老会话，见 src/mvu.ts），从卡的初值声明懒建初始树
 * （世界书 `[initvar]` 优先，没有就退到卡自带脚本里 Zod schema 的 prefault），使状态栏面板与
 * 作者悬浮球在开局就有数据（之后由场记每拍推动）。按 cardPath 记忆卡料，避免每次读盘。
 */
/** 卡文件指纹：(mtime, size)。写卡应用、面板改卡、手工替换都会变——按路径 memo 会在应用后读到旧料（9/11 实弹：状态栏应用后挂载点永不补）。 */
const cardFingerprint = (abs: string): string => {
	try {
		const st = statSync(abs);
		return `${st.mtimeMs}:${st.size}`;
	} catch {
		return "missing";
	}
};
let mvuBookCache: { key: string; entries: Array<{ comment?: string; content?: string }> } | null = null;
const cardBookForMvu = (): Array<{ comment?: string; content?: string }> => {
	const ws = activeWorkspace();
	if (ws) {
		const key = `ws:${ws.id}@${workspaceContentStamp(ws.dir)}`;
		if (mvuBookCache?.key === key) return mvuBookCache.entries;
		try {
			const entries = readWorkspaceCardData(ws.dir).loreEntries.map((e) => ({ comment: e.comment, content: e.content }));
			mvuBookCache = { key, entries };
			return entries;
		} catch {
			return [];
		}
	}
	if (!cardPath) return [];
	const abs = isAbsolute(cardPath) ? cardPath : join(cwd, cardPath);
	const key = cardPath + "@" + cardFingerprint(abs);
	if (mvuBookCache?.key === key) return mvuBookCache.entries;
	try {
		const entries = loadCardFile(abs).book.map((e) => ({ comment: e.comment, content: e.content }));
		mvuBookCache = { key, entries };
		return entries;
	} catch {
		return [];
	}
};
/** 卡自带运行时脚本（初值第二形式的住处）；与卡书同一套 memo 纪律（指纹随卡文件失效） */
let mvuScriptCache: { key: string; scripts: Array<{ content?: string }> } | null = null;
const cardScriptsForMvu = (): Array<{ content?: string }> => {
	const ws = activeWorkspace();
	if (ws) {
		const key = `ws:${ws.id}@${workspaceContentStamp(ws.dir)}`;
		if (mvuScriptCache?.key === key) return mvuScriptCache.scripts;
		try {
			const scripts = readWorkspaceCardData(ws.dir).authorScripts;
			mvuScriptCache = { key, scripts };
			return scripts;
		} catch {
			return [];
		}
	}
	if (!cardPath) return [];
	const abs = isAbsolute(cardPath) ? cardPath : join(cwd, cardPath);
	const key = cardPath + "@" + cardFingerprint(abs);
	if (mvuScriptCache?.key === key) return mvuScriptCache.scripts;
	try {
		const scripts = extractAuthorScripts(readCardRawJson(abs).raw, "card");
		mvuScriptCache = { key, scripts };
		return scripts;
	} catch {
		return [];
	}
};
const currentState = (): WorldState => {
	const chatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir?.());
	const raw = ((): WorldState => {
		try {
			const branch = session.sessionManager.getBranch() as BranchEntryLike[];
			return resolveEffectiveWorldState(chatDir, branch, stateFileOf());
		} catch {
			// 树不可读（极早期生命周期）→ 磁盘缓存
			return loadState(stateFileOf());
		}
	})();
	return seedMvuIfNeeded(raw, cardBookForMvu(), names.userName, names.charName, cardScriptsForMvu()) as WorldState;
};

/** V3 扮演模式显式分支导航后，把目标分支的 rp-state 与 rp-summary 锚点同步回共享状态与前情账本 */
const syncRoleplayBranchToWorkspaceStore = (): void => {
	if (stage?.mode === "agent") return;
	const chatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir?.());
	if (!chatDir || !isV3WorkspaceDir(chatDir)) return;
	try {
		const branch = session.sessionManager.getBranch() as BranchEntryLike[];
		const allEntries = session.sessionManager.getEntries() as BranchEntryLike[];
		syncBranchStateToWorkspace(chatDir, branch);
		syncBranchRecapToWorkspace(chatDir, branch, allEntries);
	} catch {
		/* ignore */
	}
};

/**
 * 本卡的 MVU 变量树归梨园管吗——**判据必须与 seedMvuIfNeeded 的前提逐字同义**：
 * 卡有可解的初值声明（世界书 `[initvar]` 或卡自带脚本里的 Zod schema prefault）。
 * 两处判据一旦分家，就会出现「树建了但面板挂载点不补」这类只在某类卡上现形的怪毛病。
 * 归梨园管，梨园就要连 MVU 插件「回复后追加面板挂载点」那一步也一起干（src/mvu.ts）。
 * 按 cardPath memo：显示侧每条消息都要问一次，别重复解 YAML / 扫脚本。
 */
let mvuOwnedCache: { key: string; owned: boolean } | null = null;
const hasMvuTree = (): boolean => {
	const ws = activeWorkspace();
	if (ws) {
		const key = `ws:${ws.id}@${workspaceContentStamp(ws.dir)}`;
		if (mvuOwnedCache?.key === key) return mvuOwnedCache.owned;
		const owned = findInitVar(cardBookForMvu()) !== null || findSchemaDefaults(cardScriptsForMvu()) !== null;
		mvuOwnedCache = { key, owned };
		return owned;
	}
	if (!cardPath) return false;
	const key = cardPath + "@" + cardFingerprint(isAbsolute(cardPath) ? cardPath : join(cwd, cardPath));
	if (mvuOwnedCache?.key === key) return mvuOwnedCache.owned;
	const owned = findInitVar(cardBookForMvu()) !== null || findSchemaDefaults(cardScriptsForMvu()) !== null;
	mvuOwnedCache = { key, owned };
	return owned;
};

// V3 工作区轻量目录监听（180ms 分类去抖：ui/scripts → cardfront_updated；card/profile/lore → workspace_meta；其他 → fs_changed）
const broadcastCardFrontLight = () => {
	try {
		const cf = loadCardFrontSnapshot(cwd);
		const { scripts, ...lite } = cf;
		broadcast({
			type: "cardfront_updated",
			cardfront: { ...lite, scriptManifest: authorScriptManifest(scripts) },
		});
	} catch {
		/* ignore */
	}
};
/** V3 工作区向量记忆防抖串行同步（按 story/*.md SHA256 增量维护，脱钩会话树 nodeId 与模式） */
const vectorSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();
const vectorSyncQueues = new Map<string, Promise<void>>();
const runWorkspaceVectorSyncSerialized = (
	wsDir: string | null | undefined,
	opts?: { force?: boolean; notify?: boolean },
): Promise<void> => {
	if (!wsDir || !isV3WorkspaceDir(wsDir)) return Promise.resolve();
	const key = resolve(wsDir);
	const prevJob = vectorSyncQueues.get(key) ?? Promise.resolve();
	const nextJob = prevJob
		.catch(() => {})
		.then(async () => {
			if (!existsSync(wsDir) || !isV3WorkspaceDir(wsDir)) return;
			try {
				const r = await syncWorkspaceVectorMemory(cwd, wsDir, opts?.force ? { force: true } : undefined);
				if (
					opts?.notify &&
					r.synced &&
					(r.addedFiles.length || r.updatedFiles.length || r.removedFiles.length) &&
					activeWorkspace()?.dir &&
					resolve(activeWorkspace()!.dir) === key
				) {
					broadcast({
						type: "notify",
						level: "info",
						text: t("向量记忆已同步（新增 {a} / 更新 {u} / 移除 {r} 章）", {
							a: r.addedFiles.length,
							u: r.updatedFiles.length,
							r: r.removedFiles.length,
						}),
					});
				}
			} catch (e) {
				console.warn("[memory] workspace vector sync failed", e);
			}
		});
	vectorSyncQueues.set(key, nextJob);
	void nextJob.finally(() => {
		if (vectorSyncQueues.get(key) === nextJob) vectorSyncQueues.delete(key);
	});
	return nextJob;
};
const scheduleWorkspaceVectorSync = (wsDir: string | null | undefined, delayMs = 250): void => {
	if (!wsDir || !isV3WorkspaceDir(wsDir)) return;
	const key = resolve(wsDir);
	const prevTimer = vectorSyncTimers.get(key);
	if (prevTimer) clearTimeout(prevTimer);
	const timer = setTimeout(() => {
		vectorSyncTimers.delete(key);
		void runWorkspaceVectorSyncSerialized(wsDir);
	}, delayMs);
	vectorSyncTimers.set(key, timer);
};
const cancelWorkspaceVectorSync = async (wsDir: string | null | undefined): Promise<void> => {
	if (!wsDir) return;
	const key = resolve(wsDir);
	const prevTimer = vectorSyncTimers.get(key);
	if (prevTimer) {
		clearTimeout(prevTimer);
		vectorSyncTimers.delete(key);
	}
	const inflight = vectorSyncQueues.get(key);
	if (inflight) {
		await inflight.catch(() => {});
	}
};

const workspaceWatcher = new WorkspaceWatcher({
	onCardFrontChanged: () => {
		mvuScriptCache = null;
		mvuOwnedCache = null;
		broadcastCardFrontLight();
	},
	onWorkspaceMetaChanged: (dir) => {
		invalidateWorkspaceListCache(cwd, dir);
		mvuBookCache = null;
		mvuOwnedCache = null;
		refreshNamesFromConfig();
		const ws = activeWorkspace();
		if (ws) {
			broadcast({
				type: "workspace_meta",
				workspaceId: ws.id,
				name: ws.meta.name,
				charName: names.charName,
				userName: names.userName,
				mode: stage?.mode === "agent" ? "agent" : "roleplay",
			});
		}
	},
	onStoryChanged: (dir) => {
		if (!stage?.isStreaming && storyChatDir()) {
			resyncAll();
		}
		scheduleWorkspaceVectorSync(dir);
	},
	onPanelsChanged: () => {
		broadcast({ type: "panels", panels: currentPanels() });
	},
	onFsChanged: (_dir, paths) => {
		const ws = activeWorkspace();
		broadcast({
			type: "fs_changed",
			scope: "workspace",
			...(ws ? { workspaceId: ws.id } : {}),
			paths,
		});
	},
});

// 场记记账落盘即推送（PLAN-PHASE3 §4：fs.watch 目录级监听，零扩展改动）
const stateWatcher = makeDataWatcher("state", () => broadcast({ type: "state", state: currentState() }));

// agent 自建面板（柱 2）：V3 工作区直读 <ws>/panels/*.{html,svg,md}；旧单文件卡沿用 panels.json
const loadActivePanelsMap = (sessionId?: string) => {
	const ws = activeWorkspace();
	const legacyFile = panelsFileOf(sessionId);
	return ws ? loadWorkspacePanels(ws.dir, { legacyPanelsFile: legacyFile }) : loadPanels(legacyFile);
};
const currentPanels = () => activePanels(loadActivePanelsMap());
const panelsWatcher = makeDataWatcher("panels", () => broadcast({ type: "panels", panels: currentPanels() }));

/** 会话树条目 → swipe 纯函数输入 */
const swipeEntriesFromSession = (): SwipeEntry[] => {
	const raw = session.sessionManager.getEntries() as unknown as Array<Record<string, unknown>>;
	return raw.map((e) => {
		const id = String(e.id);
		const parentId = (e.parentId as string | null) ?? null;
		const type = String(e.type);
		const timestamp = typeof e.timestamp === "string" ? e.timestamp : undefined;
		if (type === "message" && e.message && typeof e.message === "object") {
			const m = e.message as { role?: unknown; customType?: unknown };
			return {
				id,
				parentId,
				type: "message",
				role: typeof m.role === "string" ? m.role : undefined,
				customType: typeof m.customType === "string" ? m.customType : undefined,
				timestamp,
			};
		}
		return {
			id,
			parentId,
			type,
			customType: typeof e.customType === "string" ? e.customType : undefined,
			timestamp,
		};
	});
};

const extractEntryText = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((p) =>
			p && typeof p === "object" && (p as { type?: unknown }).type === "text"
				? String((p as { text?: unknown }).text ?? "")
				: "",
		)
		.join("");
};

/**
 * reroll/编辑输入的「回退叶」：branch 前记录旧叶；生成失败或停止无产出时
 * 回退到它（8/05：reroll 链上停止，当前分支只剩 user、旧回复全部消失）。
 * onTurnEnd 消费后清空。
 */
let rerollFallbackLeaf: string | null = null;
/** reroll/编辑输入前暂隐的旧变体磁盘文件（story 文件与演前笔记），失败回退时无损还原，成功则丢弃 */
let rerollStashedFiles: StashedRerollFile[] = [];
/** agent 新内核回合期间推迟的配置软刷新标记，待 onTurnEnd 统一补刷 /rprefresh */
let pendingStageSoftRefresh = false;
/** 合并并发的 modelRuntime.refresh，防止并发 GET /api/models 与 /api/agent-config 交错 clearProviders/抢文件锁 */
let refreshModelsInflight: Promise<void> | null = null;

/**
 * 导演备注（PLAN-DIRECTOR-NOTE）：戏外当拍指示的「待生效」暂存。不落盘、不进树——
 * 被下一拍扮演生成消费即焚（普通发送/重 roll 都算）；工作/agent 轮不消费。
 * 入口：`/note <文本>` 武装、`/note` 清除；CLI 与 Web 共用这一条通道。
 */
let pendingDirectorNote: string | null = null;

/** 取走待生效的导演备注（一次性；仅扮演轮消费——工作/agent 轮不动它） */
const takeDirectorNote = (): string | undefined => {
	if (stage?.mode !== "roleplay") return undefined;
	const note = pendingDirectorNote;
	pendingDirectorNote = null;
	return note ?? undefined;
};

/** 当前分支上最后一条用户消息 entry id（agent 模式查全部分支 user；roleplay 模式查剧情轮） */
const lastStoryUserId = (): string | null => {
	const isAgent = stage?.mode === "agent";
	if (isAgent) {
		const rawBranch = session.sessionManager.getBranch() as unknown as Array<Record<string, unknown>>;
		for (let i = rawBranch.length - 1; i >= 0; i--) {
			const e = rawBranch[i];
			if (e.type === "message" && e.message && typeof e.message === "object") {
				const m = e.message as { role?: unknown };
				if (m.role === "user" && typeof e.id === "string") return e.id;
			}
		}
		return null;
	}
	const branch = storyBranch(session.sessionManager.getBranch()) as unknown as Array<Record<string, unknown>>;
	const lite = branch.map((e) => {
		const type = String(e.type);
		if (type === "message" && e.message && typeof e.message === "object") {
			const m = e.message as { role?: unknown; content?: unknown };
			return {
				id: String(e.id),
				type: "message",
				role: typeof m.role === "string" ? m.role : undefined,
				text: extractEntryText(m.content),
			};
		}
		return { id: String(e.id), type };
	});
	return lastStoryUserEntryId(lite, isBackstageText);
};

/**
 * 当前分支上的节点 id 集合（向量记忆按分支隔离用，8/29）。
 *
 * 剧情库此前只按 {卡, 会话} 存：重roll/rewind 丢弃的那一拍照样入库，下一拍又被【剧情记忆】
 * 召回，模型把废弃分支当「上一拍」续写。树/账本/面板都是 f(分支)，这里给记忆补上同一坐标。
 * 取树失败返回空集——下游按「不判、放行」处理（宁可漏掉隔离，不可让记忆整体消失）。
 */
const branchNodeIds = (): Set<string> => {
	try {
		const out = new Set<string>();
		for (const e of storyBranch(session.sessionManager.getBranch()) as Array<{ id?: unknown }>) {
			if (typeof e?.id === "string" && e.id) out.add(e.id);
		}
		return out;
	} catch {
		return new Set<string>();
	}
};

/**
 * 给历史 wire 消息挂上 ST swipe 元数据：仅「当前分支最后一轮剧情角色回复」一条。
 * total=0 时不挂（尚无回复，箭头由前端在空状态决定是否展示——目前只在有 narrative 时显示）。
 */
const annotateSwipes = (messages: import("./wire.ts").WireMsg[]): import("./wire.ts").WireMsg[] => {
	const userId = lastStoryUserId();
	if (!userId) return messages;
	const leafId = session.sessionManager.getLeafId();
	const meta = swipeMetaForUser(swipeEntriesFromSession(), userId, leafId);
	// total=0 也挂上（仅 user 尚无回复时 UI 可点右生成；有 narrative 时至少 1）
	// 找最后一条 narrative（非 backstage 流里的角色回复）
	let lastNar = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].channel === "narrative") {
			lastNar = i;
			break;
		}
	}
	if (lastNar < 0) return messages;
	const total = Math.max(1, meta?.total ?? 1);
	const index = meta && meta.total > 0 ? meta.index : 0;
	return messages.map((m, i) => (i === lastNar ? { ...m, swipe: { index, total } } : m));
};

/** 当前卡显示向皮肤（wire 上屏：先正则再 unwrap） */
const currentDisplaySkin = () => {
	try {
		const snap = loadCardFrontSnapshot(cwd);
		if (!snap.enabled || !snap.hasSkin || !snap.rules.length) return null;
		return {
			rules: snap.rules,
			charName: snap.charName || names.charName,
			userName: snap.userName || names.userName,
			// 树归梨园管 ⇒ 梨园在替 MVU 插件干活，那就连它「回复后追加面板挂载点」那一步也一起干
			// （src/mvu.ts mountMvuPanel）。没有树的卡（含全部非 MVU 卡）此位为 false，显示侧零变化。
			mvu: hasMvuTree(),
		};
	} catch {
		return null;
	}
};

/**
 * 会话树当前分支 → 显示层消息列表。
 * 台上引擎直接写树（R1 循环自持），AgentSession 的内存副本不再是权威——
 * 显示层一律以 SessionManager 分支为准（含 rp-greeting/rp-draft-op 等 custom_message）。
 */
const branchMessages = (): unknown[] => {
	let branch = session.sessionManager.getBranch();
	try { branch = applyDraftRevisions(branch); } catch { /* A broken draft receipt must not discard mode provenance. */ }
	const frontAddons = extractBranchFrontAddons(
		branch as unknown as Array<{ type?: string; customType?: string; data?: unknown }>,
	);
	const out: unknown[] = [];
	for (const e of displayConversationBranch(branch) as unknown as Array<Record<string, unknown>>) {
		if (e.type === "message" && e.message) {
			const entryId = typeof e.id === "string" ? e.id : "";
			const addonRec = entryId ? frontAddons.byEntryId.get(entryId) : undefined;
			const m = e.message as Record<string, unknown>;
			if (addonRec) {
				const prevDet =
					m.details && typeof m.details === "object" && !Array.isArray(m.details)
						? (m.details as Record<string, unknown>)
						: {};
				out.push({
					...m,
					...(entryId ? { __entryId: entryId } : {}),
					details: { ...prevDet, rpFrontAddon: addonRec.addon },
				});
			} else if (entryId) {
				out.push({ ...m, __entryId: entryId });
			} else {
				out.push(m);
			}
		} else if (e.type === "custom_message") {
			// details 必须透传：开场白序号等元数据只存在于树条目上。
			const entryId = typeof e.id === "string" ? e.id : "";
			out.push({
				role: "custom",
				customType: e.customType,
				content: e.content,
				display: e.display,
				details: e.details,
				...(entryId ? { __entryId: entryId } : {}),
			});
		} else if (e.type === "custom" && e.customType === "rp-draft-revision") {
			const revision = e.data as { requestId?: string; version?: number } | undefined;
			if (revision?.requestId) out.push({ role: "custom", customType: "rp-draft-revision", content: t("上一拍已修订 · v{v}", { v: revision.version }), display: true });
		} else if (e.type === "custom" && e.customType === STORY_CHECKPOINT_TYPE) {
			// agent 模式：检查点在讨论区显示为「本轮改动」卡片（真相在 历史/检查点.jsonl，这只是树上的留痕）
			const cp = e.data as Omit<Checkpoint, "files"> | undefined;
			if (!cp?.id || !cp.changed) continue;
			out.push({ role: "custom", customType: STORY_CHECKPOINT_TYPE, display: true, content: cp.message, details: { checkpoint: toWireCheckpoint(cp) } });
		} else if (e.type === "custom" && (e.customType === SUMMARY_ENTRY_TYPE || e.customType === DISCUSSION_SUMMARY_TYPE)) {
			// 压缩记录卡片：摘要原本只在树上（custom entry），界面看不见——用户报「压完那份摘要我看不见」。
			// 只投影有正文的条目；覆盖了什么、压了多少都随卡片带出去（数据在条目上，前端不猜）。
			const d = e.data as { summary?: unknown; turns?: unknown; chars?: unknown; coveredFiles?: unknown } | undefined;
			if (typeof d?.summary !== "string" || !d.summary.trim()) continue;
			out.push({
				role: "custom",
				customType: e.customType,
				display: true,
				content: "",
				details: {
					rpCompaction: {
						kind: e.customType === DISCUSSION_SUMMARY_TYPE ? "discussion" : "story",
						// 老条目没记 turns/chars（2026-10-16 前落的摘要）——不拿 0 冒充，缺就不给
						...(typeof d.turns === "number" ? { turns: d.turns } : {}),
						...(typeof d.chars === "number" ? { chars: d.chars } : {}),
						...(Array.isArray(d.coveredFiles) ? { covered: d.coveredFiles.length } : {}),
						summary: d.summary,
					},
				},
			});
		}
	}
	return out;
};

/** 用户手改的稿子文件名：稿子目录下的一个 .md，不带路径分隔与非法字符 */
const STORY_FILE_NAME_RE = /^[^\\/:*?"<>|]+\.md$/i;
const toWireCheckpoint = (c: Omit<Checkpoint, "files">): WireCheckpoint => ({
	id: c.id, ts: c.ts, author: c.author, message: c.message, changed: c.changed,
	...(c.turnId ? { turnId: c.turnId } : {}), ...(c.aborted ? { aborted: true } : {}), ...(c.restoredFrom ? { restoredFrom: c.restoredFrom } : {}),
});
const repoCommitToWireCheckpoint = (c: RepoCommit): WireCheckpoint => {
	const storyCp = repoCommitToStoryCheckpoint(c);
	const storyChanges = filterRepoChangeSet(c.changed, "story");
	const cardChanges = filterRepoChangeSet(c.changed, "card");
	return {
		...toWireCheckpoint(storyCp),
		actor: c.actor,
		...(c.restoredScope ? { restoredScope: c.restoredScope } : {}),
		hasStoryChanges: hasRepoChanges(storyChanges),
		hasCardChanges: hasRepoChanges(cardChanges),
		cardChanged: cardChanges,
		allChanged: c.changed,
	};
};
const broadcastStoryCheckpoints = (): void => {
	const outline = storyOutline();
	if (!outline) return;
	broadcast({ type: "story_checkpoints", checkpoints: outline.checkpoints });
};
const invalidateCardCaches = (wsDir?: string): void => {
	if (wsDir) invalidateWorkspaceListCache(cwd, wsDir);
	else invalidateWorkspaceListCache(cwd);
	mvuBookCache = null;
	mvuScriptCache = null;
	mvuOwnedCache = null;
	cardCache.clear();
	refreshNamesFromConfig();
};
const afterWorkspaceRepoRestored = (wsDir: string, scope: RepoScope): void => {
	if (!isV3WorkspaceDir(wsDir)) return;
	const touchesStory = scope === "all" || scope === "story" || typeof scope === "object";
	const touchesCard = scope === "all" || scope === "card" || typeof scope === "object";
	if (touchesStory) {
		invalidateWorkspaceRecapIfStale(wsDir);
		scheduleWorkspaceVectorSync(wsDir, 50);
	}
	const active = activeWorkspace();
	const isActive = Boolean(active && resolve(active.dir) === resolve(wsDir));
	if (isActive) {
		if (touchesCard) {
			invalidateCardCaches(wsDir);
			broadcastCardFrontLight();
		}
		resyncAll();
	}
};
const resetV3RoleplayWorkspaceForNewSession = (wsDir: string): void => {
	if (!isV3WorkspaceDir(wsDir)) return;
	const sDir = storyDirectory(wsDir);
	const oldFiles = listStoryFiles(sDir);
	if (oldFiles.length > 0) {
		try {
			commitUnifiedHistory(wsDir, {
				actor: "roleplay",
				author: "user",
				message: t("新开扮演对话前自动备份正文"),
				force: true,
				coalesceWindowMs: 0,
			});
		} catch {
			/* ignore */
		}
		for (const f of oldFiles) {
			try {
				rmSync(join(sDir, f.name), { force: true });
			} catch {
				/* ignore */
			}
		}
	}
	resetWorkspaceState(wsDir);
	clearWorkspaceRecap(wsDir);
	scheduleWorkspaceVectorSync(wsDir, 50);
};
const commitUnifiedHistory = (
	chatDir: string,
	opts: { actor: RepoActor; author: Checkpoint["author"]; message: string; turnId?: string; restoredFrom?: string; force?: boolean; coalesceWindowMs?: number },
): Checkpoint | undefined => {
	if (isV3WorkspaceDir(chatDir)) {
		const repo = new WorkspaceRepo(chatDir);
		repo.ensureBaseline();
		const c = repo.commit({
			actor: opts.actor,
			message: opts.message,
			...(opts.turnId ? { turnId: opts.turnId } : {}),
			...(opts.restoredFrom ? { restoredFrom: opts.restoredFrom } : {}),
			...(opts.force ? { force: true } : {}),
			...(opts.coalesceWindowMs !== undefined ? { coalesceWindowMs: opts.coalesceWindowMs } : {}),
		});
		return c ? repoCommitToStoryCheckpoint(c) : undefined;
	}
	return new StoryHistory(chatDir).commit({
		author: opts.author,
		message: opts.message,
		...(opts.turnId ? { turnId: opts.turnId } : {}),
		...(opts.restoredFrom ? { restoredFrom: opts.restoredFrom } : {}),
		...(opts.force ? { force: true } : {}),
	});
};
/** 当前工作区/子项目的正文目录宿主（V3 工作区双模式共享 story/，旧布局仅 agent 子项目可用） */
const storyChatDir = (): string | undefined => {
	const chatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir?.()) ?? undefined;
	if (!chatDir) return undefined;
	if (isV3WorkspaceDir(chatDir)) return chatDir;
	return stage?.mode === "agent" ? chatDir : undefined;
};
/** agent 子项目目录（仅写作模式生效） */
const agentChatDir = (): string | undefined => {
	if (stage?.mode !== "agent") return undefined;
	return chatDirOfSessionDir(session.sessionManager.getSessionDir?.()) ?? undefined;
};
/** 正文目录与检查点列表（hello 用，轻；正文与 diff 经 REST；V3 工作区统一走 WorkspaceRepo） */
const storyOutline = (): { files: WireStoryFile[]; checkpoints: WireCheckpoint[] } | undefined => {
	const chatDir = storyChatDir();
	if (!chatDir) return undefined;
	const frontAddons = extractBranchFrontAddons(
		session.sessionManager.getBranch() as unknown as Array<{ type?: string; customType?: string; data?: unknown }>,
	);
	const files = listStoryFiles(storyDirectory(chatDir)).map((f) => {
		const addon = frontAddons.byStoryFile.get(f.name);
		return {
			name: f.name,
			title: chapterTitle(f.name),
			chars: f.chars,
			mtime: addon ? Math.max(f.mtime, addon.createdAt) : f.mtime,
		};
	});
	const checkpoints = isV3WorkspaceDir(chatDir)
		? new WorkspaceRepo(chatDir).list().map(repoCommitToWireCheckpoint)
		: new StoryHistory(chatDir).list().map(toWireCheckpoint);
	return { files, checkpoints };
};

const helloFrame = (): ServerFrame => {
	const inGlobal = isGlobalSessionActive();
	const cfg = loadConfig(cwd);
	const liveTimeline = stage?.getLiveTimeline();
	if (inGlobal) {
		const globalNames: WireNames = { charName: t("梨园助手"), userName: names.userName };
		return {
			type: "hello",
			uiLanguage: cfg.uiLanguage,
			sessionScope: "global",
			sessionId: session.sessionId,
			charName: globalNames.charName,
			userName: globalNames.userName,
			messages: toWireHistory(branchMessages(), globalNames, { skin: null }),
			state: null,
			stats: safeStats(),
			panels: [],
			...(liveTimeline ? { liveTimeline } : {}),
			streaming: stage?.isStreaming ?? false,
			conversationMode: "agent",
			turnMode: stage?.turnMode,
			cardfront: {
				enabled: false,
				hasSkin: false,
				rules: [],
				charName: "",
				userName: globalNames.userName,
				scriptManifest: [],
			},
		};
	}
	const workspace = stage?.getWorkspace();
	const cardfront = loadCardFrontSnapshot(cwd);
	const skin =
		cardfront.enabled && cardfront.hasSkin && cardfront.rules.length
			? {
					rules: cardfront.rules,
					charName: cardfront.charName || names.charName,
					userName: cardfront.userName || names.userName,
					// 同 currentDisplaySkin：树归梨园管就补挂面板挂载点。
					// 首屏这一路走 toWireHistory，由它按 depth 把非最新那些清掉。
					mvu: hasMvuTree(),
				}
			: null;
	/**
	 * hello 里**不带作者脚本正文，只带轻清单**。
	 *
	 * 显示规则必须与消息同帧（否则首屏 StatusBlock 会回落统一面板），脚本不然：它是页面级的，
	 * 晚一个往返出现完全不影响任何一条消息——酒馆那边也是聊天加载完才跑脚本。
	 * 而正文很重：实测一个预设自带的脚本 3.58MB。REST 那条路有 gzip（4.36MB→1.17MB），
	 * **hello 走 WebSocket 不压缩，且每次重放/回退都重发**——塞进 hello 就是每次 resync 白扛 4MB。
	 * 前端拿清单算指纹，只在换卡/换预设（指纹变了）时才去拉一次正文。
	 */
	const { scripts, ...cardfrontLite } = cardfront;
	return {
		type: "hello",
		uiLanguage: cfg.uiLanguage,
		sessionScope: "workspace",
		sessionId: session.sessionId,
		charName: names.charName,
		userName: names.userName,
		messages: annotateSwipes(toWireHistory(branchMessages(), names, { skin })),
		state: currentState(),
		stats: safeStats(),
		panels: currentPanels(),
		workspace: workspace ? workspaceView(workspace) : undefined,
		...(liveTimeline ? { liveTimeline } : {}),
		streaming: stage?.isStreaming ?? false,
		conversationMode: stage?.mode ?? "roleplay",
		turnMode: stage?.turnMode,
		...(storyChatDir() ? { story: storyOutline() } : {}),
		// 一档皮肤与消息同帧:首屏不得依赖二次 REST(缓存/竞态会让 StatusBlock 回落统一面板)
		...(activeWorkspaceId ? { workspaceId: activeWorkspaceId } : {}),
		cardfront: { ...cardfrontLite, scriptManifest: authorScriptManifest(scripts) },
	};
};

/** 全量重放（斜杠命令 / 树导航 / 压缩后：让所有端与会话文件对齐） */
const resyncAll = () => broadcast(helloFrame());

const workspaceView = (workspace: TurnWorkspace) => {
	const { mediaDeliveries: _media, ...view } = workspace;
	return { ...view, revisions: workspace.revisions.map(({ text: _text, ...revision }) => revision) };
};

/** 会话树条目是否为开场白 */
const isGreetingTreeEntry = (e: Record<string, unknown>): boolean => {
	const t = String(e.type ?? "");
	if (t === "custom_message" && e.customType === "rp-greeting") return true;
	const msg = e.message as { role?: unknown; customType?: unknown } | undefined;
	if (t === "message" && msg?.role === "custom" && msg?.customType === "rp-greeting") return true;
	return false;
};

/**
 * 宿主层切换开场白：await 导航 + 注入 + resync，避免叠楼。
 * （扩展里 pi.sendMessage 是 fire-and-forget，resync 会抢跑；且 custom_message 识别曾漏检）
 */
const hostSwitchGreeting = async (rawArg: string): Promise<void> => {
	const configPath = resolveConfigPath(cwd);
	let cfg: RpConfig = { ...DEFAULT_CONFIG };
	try {
		if (existsSync(configPath)) {
			cfg = { ...DEFAULT_CONFIG, ...(JSON.parse(readFileSync(configPath, "utf8")) as Partial<RpConfig>) };
		}
	} catch {
		/* default */
	}
	if (!cfg.card) {
		broadcast({ type: "notify", level: "error", text: t("未配置角色卡") });
		return;
	}
	const activeWs = resolveWorkspace(cwd, cfg.card);
	let card;
	try {
		if (activeWs) {
			card = readWorkspaceCardData(activeWs.dir).card;
		} else {
			const cardPath = isAbsolute(cfg.card) ? cfg.card : join(cwd, cfg.card);
			card = loadCardFile(cardPath);
		}
	} catch (err) {
		broadcast({
			type: "notify",
			level: "error",
			text: t("角色卡装载失败：{msg}", { msg: err instanceof Error ? err.message : String(err) }),
		});
		return;
	}
	// 全量下标（与 buildGreeting / 配置 greetingIndex 一致）+ 非空槽位（切换时跳过空开场白）
	const fullPool = [card.firstMes, ...card.alternateGreetings].map((t, i) => ({
		i,
		t: typeof t === "string" ? t : "",
	}));
	const nonempty = fullPool.filter((x) => x.t.trim());
	if (nonempty.length === 0) {
		broadcast({ type: "notify", level: "error", text: t("本卡没有开场白") });
		return;
	}
	const raw = rawArg.trim().toLowerCase();
	const curFull = activeWs?.meta.greetingIndex ?? cfg.greetingIndex ?? 0;
	let pos = nonempty.findIndex((x) => x.i === curFull);
	if (pos < 0) pos = 0;
	if (!raw || raw === "next") pos = (pos + 1) % nonempty.length;
	else if (raw === "prev") pos = (pos - 1 + nonempty.length) % nonempty.length;
	else {
		const n = Number.parseInt(raw, 10);
		if (!Number.isFinite(n)) {
			broadcast({ type: "notify", level: "error", text: t("用法：/greeting [序号|next|prev]") });
			return;
		}
		// 数字按「全量下标」理解（与配置 / 卡面板一致）
		const hit = nonempty.findIndex((x) => x.i === n);
		pos = hit >= 0 ? hit : Math.max(0, Math.min(nonempty.length - 1, n));
	}
	const idx = nonempty[pos].i; // 写入配置与 buildGreeting 的全量下标
	const displayOrdinal = pos + 1; // 角标用非空序位 1..N
	const displayTotal = nonempty.length;
	try {
		if (activeWs) {
			writeWorkspaceMeta(activeWs.dir, { ...activeWs.meta, greetingIndex: idx });
		}
		const disk = existsSync(configPath)
			? (JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>)
			: {};
		disk.greetingIndex = idx;
		writeFileSync(configPath, `${JSON.stringify(disk, null, "\t")}\n`, "utf8");
	} catch (err) {
		broadcast({
			type: "notify",
			level: "error",
			text: t("写入配置失败：{msg}", { msg: err instanceof Error ? err.message : String(err) }),
		});
		return;
	}
	cfg = { ...cfg, greetingIndex: idx };

	const sm = session.sessionManager;
	const branch = sm.getBranch() as unknown as Array<Record<string, unknown>>;
	const hasUser = branch.some((e) => {
		if (e.type !== "message") return false;
		const msg = e.message as { role?: string; content?: unknown } | undefined;
		if (msg?.role !== "user") return false;
		return !isBackstageText(extractEntryText(msg.content));
	});
	if (hasUser) {
		broadcast({
			type: "notify",
			level: "info",
			text: t("已选定开场白 {i}/{n}，当前会话已开聊，下次新会话生效。", { i: displayOrdinal, n: displayTotal }),
		});
		return;
	}

	await stage?.cancelScribe();
	const greets = branch.filter(isGreetingTreeEntry);
	if (greets.length > 0) {
		const first = greets[0];
		const parentId = (first.parentId as string | null) ?? null;
		if (parentId) {
			const result = await session.navigateTree(parentId, { summarize: false });
			if (result.cancelled) return;
		} else {
			// 树根开场白：resetLeaf，新开场白与旧的并列 sibling，当前只显示新的
			session.setLeaf(null);
		}
	}

	const text = buildGreeting(card, { ...cfg, userName: names.userName || cfg.userName }, activeWs ? { ...activeWs.meta, greetingIndex: idx } : null);
	// V3 工作区：切换备选开场白同步覆写 story/000-开场.md
	if (activeWs) {
		try {
			writeStoryGreetingFile(activeWs.dir, text, {
				overwriteExisting: true,
				commitMessage: t("切换开场白 {i}/{n}", { i: displayOrdinal, n: displayTotal }),
			});
		} catch {
			/* ignore */
		}
	}
	// details 带序号 → wire greetingPick，前端角标与正文同源
	await session.sendCustomMessage({
		customType: "rp-greeting",
		content: text,
		display: true,
		details: { rpGreeting: { index: pos, total: displayTotal, fullIndex: idx } },
	});
	resyncAll();
	broadcast({ type: "notify", level: "info", text: t("已切换开场白 {i}/{n}", { i: displayOrdinal, n: displayTotal }) });
};

/**
 * ST 式再生成：叶指针落在「最后一条剧情 user」上，再 agent.continue()。
 * 新 assistant 作为该 user 的 sibling 子树；旧变体保留在旁支。
 *
 * 注意：session.navigateTree(userId) 对 user 会退到 parent 并把文案放进 editor，
 * 不适合 swipe（会拆成多条 user）。这里用 branch(userId) 固定挂在同一 user 下。
 * 不写 /store → 不产生世界线分叉。
 */
const regenerateSwipe = async (): Promise<void> => {
	await stage?.cancelScribe();
	const userId = lastStoryUserId();
	if (!userId) {
		broadcast({ type: "notify", level: "error", text: t("没有可重新生成的剧情轮（需要先有一条用户输入）") });
		return;
	}
	const sm = session.sessionManager;
	// 记录 reroll 前的叶：生成失败/停止无产出时回退到旧回复（8/05：reroll 链上停止，前版本全消失）
	rerollFallbackLeaf = sm.getLeafId();
	if (stage?.mode === "agent") {
		const chatDir = agentChatDir();
		if (chatDir) {
			if (isV3WorkspaceDir(chatDir)) {
				const repo = new WorkspaceRepo(chatDir);
				const all = repo.list();
				let hitIdx = -1;
				for (let i = all.length - 1; i >= 0; i--) {
					if (all[i]!.turnId === userId) {
						hitIdx = i;
						break;
					}
				}
				if (hitIdx >= 0) {
					const fileTarget = all[hitIdx - 1];
					if (fileTarget) repo.restore(fileTarget.id, { scope: "story", actor: "user" });
					else {
						for (const f of listStoryFiles(storyDirectory(chatDir))) {
							try { rmSync(join(storyDirectory(chatDir), f.name)); } catch {}
						}
					}
					invalidateWorkspaceRecapIfStale(chatDir);
					scheduleWorkspaceVectorSync(chatDir, 50);
				}
			} else {
				const history = new StoryHistory(chatDir);
				const all = history.list();
				const hit = all.find((c) => c.turnId === userId);
				if (hit) {
					const idx = all.findIndex((c) => c.id === hit.id);
					const fileTarget = all[idx - 1];
					if (fileTarget) history.restore(fileTarget.id);
					else {
						for (const f of listStoryFiles(storyDirectory(chatDir))) {
							try { rmSync(join(storyDirectory(chatDir), f.name)); } catch {}
						}
					}
				}
			}
		}
	}
	// 叶钉回 user：引擎在 user 下挂新的 assistant sibling（swipe 语义）。
	// 世界状态/历史均为 f(分支)（R3/R4），无需旧的 navigateTree 恢复舞蹈——
	// 废弃分支上的场记快照天然不在新分支上，账本不会泄漏（8/02 A 雷的结构性解法）。
	if (sm.getLeafId() !== userId) {
		session.setLeaf(userId);
	}
	// V3 扮演重 roll：切回 userId 后立刻暂隐旧变体落盘的 story/*.md 与演前笔记并剔除旧向量分片，
	// 防止模型通过 ls/read/memory_search 看到旧变体而把重 roll 当成续写；若失败/中止无产出，onTurnEnd 自动无损还原。
	const rerollChatDir = storyChatDir();
	if (stage?.mode !== "agent" && rerollChatDir && isV3WorkspaceDir(rerollChatDir)) {
		const allEntries = (sm.getEntries?.() ?? sm.getBranch()) as BranchEntryLike[];
		const curBranch = sm.getBranch() as BranchEntryLike[];
		const stashTargets: string[] = [];
		const prevStoryFile = findStoryFileForUserTurn(allEntries, userId);
		if (prevStoryFile) stashTargets.push(join(storyDirectory(rerollChatDir), prevStoryFile));
		for (const rel of findNoteFilesWrittenInUserTurn(allEntries, userId, curBranch, rerollChatDir)) {
			stashTargets.push(join(rerollChatDir, rel));
		}
		rerollStashedFiles = stashFilesForReroll(stashTargets);
		if (prevStoryFile) {
			await runWorkspaceVectorSyncSerialized(rerollChatDir);
		}
	}
	syncRoleplayBranchToWorkspaceStore();
	// 展示层立刻去掉旧回复（只显示到 user）
	resyncAll();
	await stage.regenerate(takeDirectorNote());
};

/**
 * ST 式变体切换 / 再生成。
 * - prev：上一条 sibling（到头则提示）
 * - next：下一条；已在末条则再生成
 * - new：强制再生成
 */
const handleSwipe = async (dir: "prev" | "next" | "new"): Promise<void> => {
	if (dir === "new") {
		await regenerateSwipe();
		return;
	}
	await stage?.cancelScribe();
	const userId = lastStoryUserId();
	if (!userId) {
		broadcast({ type: "notify", level: "error", text: t("没有可切换的回复变体") });
		return;
	}
	const entries = swipeEntriesFromSession();
	const leafId = session.sessionManager.getLeafId();
	const variants = listReplyVariants(entries, userId, leafId);
	if (variants.length === 0) {
		// 尚无回复：next/new 等价生成
		if (dir === "next") await regenerateSwipe();
		else broadcast({ type: "notify", level: "info", text: t("还没有角色回复可切换") });
		return;
	}
	const meta = swipeMetaForUser(entries, userId, leafId);
	const idx = meta?.index ?? 0;
	if (dir === "prev") {
		if (idx <= 0) {
			broadcast({ type: "notify", level: "info", text: t("已经是第一条变体") });
			return;
		}
		const target = variants[idx - 1].leafId;
		const result = await session.navigateTree(target, { summarize: false });
		if (!result.cancelled) {
			syncActiveSwipeBeatToStory();
			syncRoleplayBranchToWorkspaceStore();
			scheduleWorkspaceVectorSync(storyChatDir(), 50);
			resyncAll();
		}
		return;
	}
	// next
	if (idx >= variants.length - 1) {
		await regenerateSwipe();
		return;
	}
	const target = variants[idx + 1].leafId;
	const result = await session.navigateTree(target, { summarize: false });
	if (!result.cancelled) {
		syncActiveSwipeBeatToStory();
		syncRoleplayBranchToWorkspaceStore();
		scheduleWorkspaceVectorSync(storyChatDir(), 50);
		resyncAll();
	}
};

/** V3 扮演模式：swipe 切换变体后仅原地更新当前这一拍对应的 story/<storyFile>，不触碰前面的任何章节 */
const syncActiveSwipeBeatToStory = (): void => {
	const chatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir?.());
	if (!chatDir || !isV3WorkspaceDir(chatDir) || stage?.mode === "agent") return;
	const branch = session.sessionManager.getBranch() as BranchEntryLike[];
	const allEntries = session.sessionManager.getEntries() as BranchEntryLike[];
	const beats = extractRoleplayBranchBeats(branch, allEntries).filter((b) => !b.isGreeting);
	const latest = beats[beats.length - 1];
	if (!latest?.fileName || !latest.aiText.trim()) return;
	try {
		upsertStoryBeatFile(chatDir, {
			fileName: latest.fileName,
			userText: latest.userText,
			userName: names.userName,
			aiText: latest.aiText,
			author: "roleplay",
			turnId: latest.userId,
			commitMessage: t("切换变体 {name}", { name: latest.fileName }),
		});
	} catch (err) {
		console.warn("[story-beat] syncActiveSwipeBeatToStory failed", err);
	}
};

/**
 * V3 工作区开场白与历史回填落盘：
 * - 扮演模式：存量历史无损回填或新会话开场白播种到 story/000-开场.md（已有正文章节则绝不覆盖）；
 * - 写作模式：全新工作区 story/ 尚空且无历史对话/删章记录时，自动将卡开场白落成 story/000-开场.md（不污染讨论树）。
 */
const ensureWorkspaceGreetingInStory = async (): Promise<void> => {
	const sessionDir = session.sessionManager.getSessionDir?.();
	const chatDir = chatDirOfSessionDir(sessionDir);
	if (!chatDir || !isV3WorkspaceDir(chatDir)) return;
	const isAgentMode = stage ? stage.mode === "agent" : chatModeOfSessionDir(sessionDir) === "agent";
	if (isAgentMode) {
		try {
			const sDir = storyDirectory(chatDir);
			if (listStoryFiles(sDir).length > 0) return;
			const entries = session.sessionManager.getEntries() as Array<{ type?: string }>;
			if (entries.some((e) => e.type === "message" || e.type === "custom_message")) return;
			const repoCommits = new WorkspaceRepo(chatDir).list();
			const storyRemovedBefore = repoCommits.some((c) =>
				c.changed.removed.some((rel) => rel.startsWith("story/")),
			);
			if (storyRemovedBefore) return;
			const ws = resolveWorkspace(cwd, basename(chatDir));
			if (!ws) return;
			const cfg = loadConfig(cwd);
			const wsData = readWorkspaceCardData(ws.dir);
			const picked = resolveGreetingSelection(
				wsData.card,
				{ ...cfg, userName: names.userName || cfg.userName },
				ws.meta,
			);
			if (!picked) return;
			writeStoryGreetingFile(chatDir, picked.text, {
				overwriteExisting: false,
				commitMessage: t("开场白落成正文"),
			});
		} catch (err) {
			console.warn("[story-beat] ensureWorkspaceGreetingInStory agent seed failed", err);
		}
		return;
	}
	const sm = session.sessionManager;
	const initialEntries = sm.getEntries() as Array<{ type?: string }>;
	if (!initialEntries.some((e) => e.type === "message" || e.type === "custom_message")) {
		try {
			const ws = resolveWorkspace(cwd, basename(chatDir));
			if (ws) {
				const cfg = loadConfig(cwd);
				const wsData = readWorkspaceCardData(ws.dir);
				const picked = resolveGreetingSelection(
					wsData.card,
					{ ...cfg, userName: names.userName || cfg.userName },
					ws.meta,
				);
				if (picked) {
					await session.sendCustomMessage({
						customType: "rp-greeting",
						content: picked.text,
						display: true,
						details: {
							rpGreeting: {
								index: picked.index,
								total: picked.total,
								fullIndex: picked.fullIndex,
							},
						},
					});
				}
			}
		} catch (err) {
			console.warn("[story-beat] ensureWorkspaceGreetingInStory roleplay seed failed", err);
		}
	}
	const rawBranch = sm.getBranch() as BranchEntryLike[];
	const allEntries = sm.getEntries() as BranchEntryLike[];
	try {
		backfillRoleplayBranchToStory(chatDir, rawBranch, allEntries, {
			userName: names.userName,
			appendBackfillMap: (map) => {
				sm.appendCustomEntry(STORY_BACKFILL_TYPE, { map });
				sm.flush();
			},
			commitMessage: t("回填历史扮演正文到 story/"),
		});
	} catch (err) {
		console.warn("[story-beat] ensureWorkspaceGreetingInStory backfill failed", err);
	}
};

// ---------- 扩展绑定：headless UI 上下文 + 命令动作桥（参考 dist/modes/rpc/rpc-mode.js） ----------

const noop = () => {};

// ---------- 剧情决策门禁通道（Phase 4 柱 1）：uiContext.select/input ↔ 前端选择卡 ----------
//
// 扩展的 ask_director 工具调用 ctx.ui.select(question, options) 停笔询问；这里把它翻成
// choice 帧广播给所有端，挂起等待应答。语义（用户定调 2026-07-10）：
//   - 应答（选项原文 / 自由输入）→ resolve 该字符串，模型据此续写；
//   - 停止 → resolve undefined + abort 本回合（笔还给用户）；
//   - 无限等待（RP 本是回合制，不设超时）；
//   - 断线重连：hello 补发未决卡；多端先答先得，其余端收 choice_resolved 收敛留痕。

interface PendingChoice {
	question: string;
	options: string[];
	questions?: AskQuestionItem[];
	placeholder?: string;
	/** value/answers=应答；stop=true=停止本回合 */
	resolve: (outcome: AskReplyOutcome) => void;
	settled: boolean;
}
const pendingChoices = new Map<string, PendingChoice>();
let choiceSeq = 0;

/** 未决卡帧（hello 补发 / 首次广播共用） */
const choiceFrame = (id: string, p: PendingChoice): ServerFrame => ({
	type: "choice",
	id,
	question: p.question,
	options: p.options,
	...(p.questions?.length ? { questions: p.questions } : {}),
	...(p.placeholder ? { placeholder: p.placeholder } : {}),
});

/** 收敛一张未决卡：resolve 扩展侧的挂起 Promise，并广播留痕态给所有端 */
const settleChoice = (id: string, outcome: AskReplyOutcome) => {
	const p = pendingChoices.get(id);
	if (!p || p.settled) return;
	p.settled = true;
	pendingChoices.delete(id);
	broadcast({
		type: "choice_resolved",
		id,
		...(outcome.stop
			? { stopped: true }
			: {
					...(outcome.value !== undefined ? { answer: outcome.value } : {}),
					...(outcome.answers?.length ? { answers: outcome.answers } : {}),
				}),
	});
	p.resolve(outcome);
};

/** 挂起一次结构化询问（支持多题与单/多选），等前端应答（signal 触发或主动 abort 时按停止处理） */
const askChoiceOutcome = (
	question: string,
	options: string[],
	placeholder: string | undefined,
	signal?: AbortSignal,
	questions?: AskQuestionItem[],
) =>
	new Promise<AskReplyOutcome>((resolve) => {
		const id = `c${Date.now().toString(36)}-${++choiceSeq}`;
		const pending: PendingChoice = {
			question,
			options,
			...(questions?.length ? { questions } : {}),
			placeholder,
			resolve,
			settled: false,
		};
		pendingChoices.set(id, pending);
		broadcast(choiceFrame(id, pending));
		// 回合被外部中止（主 Stop 按钮 / 压缩等）：未决卡按停止收敛，避免悬挂
		signal?.addEventListener("abort", () => settleChoice(id, { stop: true }), { once: true });
	});

/** 挂起一次单题询问（兼容旧调用方，返回 string | undefined） */
const askChoice = async (
	question: string,
	options: string[],
	placeholder: string | undefined,
	signal?: AbortSignal,
): Promise<string | undefined> => {
	const outcome = await askChoiceOutcome(question, options, placeholder, signal);
	return outcome.stop ? undefined : outcome.value;
};

cli = cliMode
	? createCliFrontend({
			json: cliArgs.json,
			yes: cliArgs.yes,
			nonInteractive: cliArgs.nonInteractive,
		})
	: undefined;

const uiContext = {
	// 有实义的部分：通知直达 Web 与 CLI（broadcast 已桥接 CLI）
	notify(message: string, type?: "info" | "warning" | "error") {
		broadcast({ type: "notify", level: type ?? "info", text: message });
	},
	// 决策门禁：CLI 统一走 cli.ask（杜绝无 WS 客户端时挂死）；Web 走选择卡
	select: async (title: string, options: string[], opts?: { signal?: AbortSignal }) => {
		const list = Array.isArray(options) ? options : [];
		return cli ? cli.ask(title, list, opts?.signal, { source: "host" }) : askChoice(title, list, undefined, opts?.signal);
	},
	confirm: async (title?: string) => {
		if (!cli) return false;
		const ans = await cli.ask(title || t("确认继续？"), [t("确认"), t("取消")], undefined, { source: "host" });
		return ans === t("确认") || /^(y|yes|1|true|确认)$/i.test(ans ?? "");
	},
	input: async (title: string, placeholder?: string, opts?: { signal?: AbortSignal }) =>
		cli ? cli.ask(title, [], opts?.signal, { source: "host" }) : askChoice(title, [], placeholder, opts?.signal),
	editor: async () => undefined,
	custom: async () => undefined,
	// 其余 TUI 专属能力：no-op stub
	onTerminalInput: () => noop,
	setStatus: noop,
	setWorkingMessage: noop,
	setWorkingVisible: noop,
	setWorkingIndicator: noop,
	setHiddenThinkingLabel: noop,
	setWidget: noop,
	setFooter: noop,
	setHeader: noop,
	setTitle: noop,
	pasteToEditor: noop,
	setEditorText: noop,
	getEditorText: () => "",
	addAutocompleteProvider: noop,
	setEditorComponent: noop,
	getEditorComponent: () => undefined,
	get theme() {
		return undefined;
	},
	getAllThemes: () => [],
	getTheme: () => undefined,
	setTheme: () => ({ success: false, error: "Web 模式不支持主题切换" }), // i18n-ignore：pi TUI 接口桩，界面不显示
	getToolsExpanded: () => false,
	setToolsExpanded: noop,
};

// 旁路/执笔条目解析的告警去重：每拍都会问一次，配错了不能每拍刷一条
let warnedSideEntry = "";
let warnedWriterEntry = "";
let warnedActorEntry = "";

const resolveConfiguredEntry = (
	sel: { provider: string; entry: string } | undefined,
	roleLabel: string,
	logPrefix: string,
	getWarned: () => string,
	setWarned: (v: string) => void,
): { model: StageModelLike; thinking?: string; label?: string } | undefined => {
	if (!sel) return undefined;
	const tag = `${sel.provider}/${sel.entry}`;
	const warn = (why: string): undefined => {
		if (getWarned() !== tag + why) {
			setWarned(tag + why);
			console.error(`[${logPrefix}] ${roleLabel} ${tag} ${why}，本次回落跟随剧情模型`); // i18n-ignore：终端日志
		}
		return undefined;
	};
	try {
		const agent = loadAgentConfig(cwd).config;
		const entry = findModelEntry(agent.providers?.[sel.provider]?.models, sel.entry);
		if (!entry) return warn("不在连接配置里"); // i18n-ignore：终端日志
		const base = session.modelRuntime.getModel(sel.provider, entry.id);
		if (!base) return warn(`模型 ${entry.id} 不在可用清单`); // i18n-ignore：终端日志
		if (!session.modelRuntime.hasConfiguredAuth(base.provider)) return warn("缺少 API key"); // i18n-ignore：终端日志
		const m = applyEntryThinkingMap(base, entry);
		if (getWarned()) setWarned("");
		const thinking = thinkingLevelOfEntry(agent, sel.provider, sel.entry);
		return { model: m as never, ...(thinking ? { thinking } : {}), label: sel.entry };
	} catch (err) {
		return warn(`解析失败（${err instanceof Error ? err.message : String(err)}）`); // i18n-ignore：终端日志
	}
};

/**
 * 旁路条目：`config.sideModel` 指向连接配置里的一条模型条目（provider + 条目名）。
 * 没配 = 返回 undefined = 调用方跟随剧情模型（旧行为逐字不变）。
 * 条目找不到 / 模型不可用 / 没 key 时告警一次并回落——绝不因为一条配错的旁路把正事丢掉。
 * 场记/压缩（引擎）与跨会话记忆同步（本文件）共用这一个主人。
 */
const sideEntryOf = (): { model: StageModelLike; thinking?: string; label?: string } | undefined =>
	resolveConfiguredEntry(
		loadConfig(cwd).sideModel,
		"旁路条目", // i18n-ignore：终端日志
		"stage-side",
		() => warnedSideEntry,
		(v) => {
			warnedSideEntry = v;
		},
	);

/**
 * 执笔条目：`config.writerModel` 指向连接配置里的一条模型条目，专供写作模式 `story_compose` 脱壳执笔。
 * 没配 / 不可用时平滑回落跟随主模型。
 */
const writerEntryOf = (): { model: StageModelLike; thinking?: string; label?: string } | undefined =>
	resolveConfiguredEntry(
		loadConfig(cwd).writerModel,
		"执笔条目", // i18n-ignore：终端日志
		"stage-writer",
		() => warnedWriterEntry,
		(v) => {
			warnedWriterEntry = v;
		},
	);

/**
 * 演员条目：`config.actorModel` 指向连接配置里的一条模型条目，专供扮演模式 `stage_perform` 脱壳演出。
 * 没配 / 不可用时平滑回落跟随主模型。
 */
const actorEntryOf = (): { model: StageModelLike; thinking?: string; label?: string } | undefined =>
	resolveConfiguredEntry(
		loadConfig(cwd).actorModel,
		"演员条目", // i18n-ignore：终端日志
		"stage-actor",
		() => warnedActorEntry,
		(v) => {
			warnedActorEntry = v;
		},
	);

/**
 * 一次性旁路文本调用（单发）。restHost.runSideText（预设分拣等旁路声明）与
 * 跨会话记忆同步共用这一条——同 StageEngine.#sideText 的调用形状。
 * 走哪条模型由调用方给（剧情模型，或 sideEntryOf 解出的旁路条目）。
 */
const sideStreamWithRelay = wrapSideRelayStreamFn(
	((m: unknown, c: unknown, o: unknown) => session.modelRuntime.streamSimple(m as never, c as never, o as never)) as unknown as StageStreamFn,
	{ getPolicy: () => loadConfig(cwd).relayPolicy },
);

const sideTextOnce = async (
	model: StageModelLike | undefined,
	systemPrompt: string,
	userText: string,
	opts?: { maxTokens?: number; reasoning?: string; signal?: AbortSignal },
): Promise<string | { error: string }> => {
	if (!model) return { error: t("无可用模型") };
	const modelMax = typeof model.maxTokens === "number" && model.maxTokens > 0 ? Math.floor(model.maxTokens) : undefined;
	try {
		const s = sideStreamWithRelay(
			model,
			{ systemPrompt, messages: [{ role: "user", content: [{ type: "text", text: userText }], timestamp: Date.now() }] },
			{ maxTokens: opts?.maxTokens ?? modelMax ?? 8192, reasoning: (opts?.reasoning ?? "off") as never, signal: opts?.signal },
		);
		let final: AssistantMsgLike | null = null;
		for await (const e of s) {
			if (e.type === "done") final = e.message ?? null;
			else if (e.type === "error") return { error: e.error?.errorMessage || `stopReason=${e.error?.stopReason ?? "?"}` };
		}
		if (!final) return { error: t("流未产出最终消息") };
		const text = final.content
			.filter((c) => c.type === "text")
			.map((c) => c.text ?? "")
			.join("")
			.trim();
		return text || { error: t("最终消息无文本") };
	} catch (err) {
		return { error: err instanceof Error ? err.message : String(err) };
	}
};

/**
 * 跨会话记忆同步（第二步）：当前会话落在 cards/ 的某个子项目里才发生——内容变了的
 * 子项目逐个复盘，复盘文件有增/改/删就合并＋遗忘。进度走活动条（name=memory）；
 * 全程后台，失败只进日志——记忆滞后不影响演出。
 */
const bindSession = async () => {
	session = runtime.session;
	// 换会话/换子项目/新建/回档重挂——凡重绑必到：待生效的导演备注不带过去（PLAN-DIRECTOR-NOTE）
	pendingDirectorNote = null;
	// 换会话时重置本会话高风险项目控制放行标记
	sessionAllowHighRiskControl = false;
	// 账本/面板与 V3 工作区文件监听跟着会话走（CLI 无浏览器端时不挂 FS watcher）
	if (!cliMode) {
		stateWatcher.rearm();
		const activeWsForWatch = activeWorkspace();
		if (!activeWsForWatch) panelsWatcher.rearm();
		workspaceWatcher.watch(activeWsForWatch?.dir ?? null);
	}
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- headless stub 集合，形状对齐 rpc-mode 的实现
	await session.bindExtensions({
		uiContext: uiContext as any,
		mode: "rpc",
		commandContextActions: {
			waitForIdle: () => session.waitForIdle(),
			newSession: (options: unknown) => runtime.newSession(options as never),
			fork: async (entryId: string, options: unknown) => {
				const result = await runtime.fork(entryId, options as never);
				return { cancelled: result.cancelled };
			},
			navigateTree: async (targetId: string, options: unknown) => {
				const result = await session.navigateTree(targetId, options as never);
				return { cancelled: result.cancelled };
			},
			switchSession: (sessionPath: string, options: unknown) => runtime.switchSession(sessionPath, options as never),
			reload: () => session.reload(),
		} as never,
		onError: (err: { extensionPath: string; event: string; error: string }) => {
			broadcast({ type: "error", text: t("扩展错误（{event}）：{error}", { event: err.event, error: err.error }) });
		},
	});
	// V3 工作区：若 story/ 尚空则自动将开场白落成 000-开场.md（扮演兼顾历史回填；写作仅首次空工作区播种）
	await ensureWorkspaceGreetingInStory();

	unsubscribe?.();
	unsubscribe = session.subscribe((event) => {
		// RP 增量与落树由拍级回调交付；原生工具起止事件与自动重试供过程栏和状态通知使用。
		if (stage?.isStreaming && event.type !== "tool_execution_start" && event.type !== "tool_execution_end" && event.type !== "auto_retry_start") return;
		switch (event.type) {
			case "agent_start":
				broadcast({ type: "agent", state: "start" });
				break;
			case "agent_end":
				if (!event.willRetry) {
					broadcast({ type: "agent", state: "end" });
					const stats = safeStats();
					if (stats) broadcast({ type: "stats", stats });
					// 挂上 swipe 序号（流式 message 帧无树元数据）
					resyncAll();
					// 内置向量记忆：V3 工作区由 story/*.md 增量同步接管，此处跳过老 nodeId 写入防污染
					const curV3Chat = chatDirOfSessionDir(session.sessionManager.getSessionDir?.());
					if (curV3Chat && isV3WorkspaceDir(curV3Chat)) break;
					// 老布局：按策略把本轮助手正文入库（异步，失败不影响叙事）
					// ⚠ 树坐标必须**在进异步块之前**同步取：用户紧接着重roll 会把叶挪回 user 节点，
					// 那时再取就会给这条记忆打上「每条分支都可见」的坐标，隔离当场失效。
					const memNodeId = session.sessionManager.getLeafId();
					const memBranchIds = branchNodeIds();
					void (async () => {
						try {
							const msgs = branchMessages() as Array<{ role?: string; content?: unknown }>;
							let lastText = "";
							for (let i = msgs.length - 1; i >= 0; i--) {
								const m = msgs[i];
								if (m?.role !== "assistant") continue;
								const c = m.content;
								if (typeof c === "string") lastText = c;
								else if (Array.isArray(c)) {
									lastText = c
										.map((p) =>
											p && typeof p === "object" && (p as { type?: string }).type === "text"
												? String((p as { text?: string }).text ?? "")
												: "",
										)
										.join("");
								}
								if (lastText.trim()) break;
							}
							const mem = await onNarrativeTurnEnd(
								cwd,
								memoryScopeFor(),
								lastText,
								{ nodeId: memNodeId ?? undefined, branchIds: memBranchIds },
							);
							if (mem.error) {
								broadcast({
									type: "notify",
									level: "warning",
									text: t("向量记忆：入库失败 · {error}", { error: mem.error }),
								});
							} else if (mem.stored) {
								const how = mem.merged ? t("合并入已有条目") : t("新开条目");
								broadcast({
									type: "notify",
									level: "info",
									text: t("向量记忆：剧情库{how}（第 {n} 轮 · 当前对话）", { how, n: mem.counter }),
								});
							}
						} catch (e) {
							console.warn("[memory] auto ingest failed", e);
						}
					})();
				}
				break;
			case "message_update": {
				const e = event.assistantMessageEvent;
				if (e.type === "text_delta") {
					cli?.stream("text", e.delta);
					broadcast({ type: "delta", kind: "text", delta: e.delta });
				} else if (e.type === "thinking_delta") {
					cli?.stream("thinking", e.delta);
					broadcast({ type: "delta", kind: "thinking", delta: e.delta });
				}
				break;
			}
			case "message_end": {
				// 刚生成的这条就是最新消息（depth 0）——作者的深度限定按此筛，
				// 否则「N 楼外删掉」这类规则会当场把本拍的状态栏删了
				const wire = toWireMsg(event.message, names, { skin: skinAtDepth(currentDisplaySkin(), 0) });
				// user 消息在 prompt 受理时已回显，这里跳过防重
				if (wire && wire.channel !== "user") {
					broadcast({ type: "message", message: wire });
				} else if ((event.message as { role?: string } | undefined)?.role === "assistant") {
					// 中间 tool 轮 / 纯工具轮被过滤：清掉前端流式半成品，整轮只保留一个角色气泡
					broadcast({ type: "stream", state: "clear" });
				}
				break;
			}
			case "tool_execution_start": {
				// RP 人话摘要（非 JSON）；模型台侧旁白另由 stream→note 捕获
				const detail = toolStartDetail(event.toolName, event.args);
				const change = fileChangeOf(event.toolName, event.args);
				cli?.out(`[tool] ${event.toolName} ${JSON.stringify(event.args)}`);
				broadcast({ type: "activity", activity: { kind: "tool_start", name: event.toolName, detail, ...(change ? { change } : {}) } });
				break;
			}
			case "tool_execution_end": {
				const summary = summarizeToolResult(event.result);
				cli?.out(`[result] ${event.isError ? "✗ " : ""}${event.toolName} ${summary.slice(0, 300)}`);
				broadcast({
					type: "activity",
					activity: {
						kind: "tool_end",
						name: event.toolName,
						detail: summary,
						isError: event.isError === true,
					},
				});
				break;
			}
			case "compaction_start":
				broadcast({ type: "compaction", state: "start" });
				break;
			case "compaction_end":
				broadcast({ type: "compaction", state: "end", ok: !event.aborted && !event.errorMessage });
				resyncAll();
				break;
			case "auto_retry_start": {
				const rawReason = typeof event.errorMessage === "string" ? event.errorMessage.replace(/\s+/g, " ").trim() : "";
				const briefReason = rawReason.length > 140 ? `${rawReason.slice(0, 140)}…` : rawReason;
				const retryText = briefReason
					? t("模型请求失败（{reason}），自动重试 {attempt}/{max}…", {
							reason: briefReason,
							attempt: event.attempt,
							max: event.maxAttempts,
						})
					: t("模型请求失败，自动重试 {attempt}/{max}…", { attempt: event.attempt, max: event.maxAttempts });
				broadcast({ type: "activity", activity: { kind: "note", name: "retry", detail: retryText } });
				broadcast({ type: "notify", level: "warning", text: retryText });
				break;
			}
			default:
				break;
		}
	});

	// 第二步·跨会话记忆：落进某个会话（启动/切会话/换子项目）就给这张卡同步一次。
	// 后台进行不等它；老布局（会话不在 cards/ 里）内部自行短路。
};

/** 给 runtime 挂会话替换钩子（新建 runtime 时也要挂：new 帧「新开子项目」会换 runtime） */
const wireRuntimeHooks = () => {
	runtime.setRebindSession(async () => {
		await bindSession();
		resyncAll(); // /branch 等替换会话后，所有端对齐新会话
	});
};

/**
 * 切换到指定 sessionDir 上的新 SessionManager（同 pi teardownCurrent 收尾：发 reason="new"|"resume"，
 * 不发 reason="quit"，避免把进程级 MCP 连接池当成退出而销毁）。
 */
const openSessionFileSafe = async (sessionPath: string, targetDir: string): Promise<void> => {
	const curDir = session.sessionManager.getSessionDir?.() ?? "";
	if (curDir && resolve(targetDir) === resolve(curDir)) {
		try {
			await runtime.switchSession(sessionPath);
			return;
		} catch {
			// 跨机导入的会话若 header 仍含旧 cwd，回落用 cwdOverride 强开
		}
	}
	await replaceRuntimeForSessionDir(SessionManager.open(sessionPath, targetDir, cwd), "resume");
	resyncAll();
};

const replaceRuntimeForSessionDir = async (sessionManager: SessionManager, reason: "new" | "resume" = "new") => {
	const previousSessionFile = session.sessionFile;
	await session.abort();
	await session.extensionRunner.emit({
		type: "session_shutdown",
		reason,
		targetSessionFile: sessionManager.getSessionFile(),
	});
	session.dispose();
	runtime = await createAgentSessionRuntime(createRuntime, {
		cwd,
		agentDir: getAgentDir(),
		sessionManager,
		sessionStartEvent: { type: "session_start", reason, previousSessionFile },
	});
	wireRuntimeHooks();
	await bindSession();
};

wireRuntimeHooks();
await bindSession();

/**
 * 在当前 V3 工作区内零重启切换运行模式（roleplay ↔ agent）：
 * - 不切换工作区目录、不动 story/*.md 与世界状态；
 * - 扮演轨道落在 `.liyuan/sessions/`，写作轨道落在 `.liyuan/agent-sessions/`，彼此物理隔离；
 * - 持久化 `workspace.json.lastMode`（兼容同步 `mode` 字段），广播 `workspace_meta`、`sessions` 与全量 `hello`。
 */
const switchConversationMode = async (targetMode: "roleplay" | "agent"): Promise<void> => {
	await stage?.waitForScribe();
	if (isGlobalSessionActive()) {
		broadcast({
			type: "notify",
			level: "warning",
			text: t("独立会话固定为通用 Agent 模式；如需扮演请先切入具体工作区"),
		});
		return;
	}
	const currentMode: "roleplay" | "agent" = stage?.mode === "agent" ? "agent" : "roleplay";
	const curChatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir?.());
	const ws = (curChatDir && isV3WorkspaceDir(curChatDir) ? resolveWorkspace(cwd, basename(curChatDir)) : null) ?? resolveWorkspace(cwd, cardPath);
	if (!ws) {
		broadcast({ type: "notify", level: "warning", text: t("仅 V3 工作区支持同目录切换扮演与写作模式") });
		return;
	}
	ensureWorkspaceRuntimeDirs(ws.dir, targetMode);
	const targetDir = workspaceSessionsDirForMode(ws.dir, targetMode);
	const freshMeta = readWorkspaceMeta(ws.dir) ?? ws.meta;
	writeWorkspaceMeta(ws.dir, {
		...freshMeta,
		mode: targetMode,
		lastMode: targetMode,
		updatedAt: new Date().toISOString(),
	});
	invalidateWorkspaceListCache(cwd, ws.dir);
	if (currentMode === targetMode && resolve(session.sessionManager.getSessionDir?.() ?? "") === resolve(targetDir)) {
		resyncAll();
		return;
	}
	const existing = readdirSync(targetDir, { withFileTypes: true })
		.filter((d) => d.isFile() && d.name.endsWith(".jsonl"))
		.map((d) => join(targetDir, d.name))
		.sort((a, b) => b.localeCompare(a));
	if (existing.length > 0) {
		await replaceRuntimeForSessionDir(SessionManager.open(existing[0]!, targetDir, cwd), "resume");
	} else {
		await replaceRuntimeForSessionDir(SessionManager.create(cwd, targetDir), "new");
	}
	broadcast({
		type: "workspace_meta",
		workspaceId: ws.id,
		name: freshMeta.name,
		charName: names.charName,
		userName: names.userName,
		mode: targetMode,
	});
	broadcast(await listSessions());
	resyncAll();
	broadcast({
		type: "notify",
		level: "info",
		text: targetMode === "agent" ? t("已切换至写作模式") : t("已切换至扮演模式"),
	});
};

// ---------- REST 宿主接口（rest.ts 经此触碰 pi；pi 类型不出本文件） ----------

const currentModelInfo = (): CurrentModelInfo | null => {
	const m = session.model;
	if (!m) return null;
	return {
		provider: m.provider,
		id: m.id,
		name: m.name || m.id,
		thinkingLevel: session.thinkingLevel,
		availableLevels: session.getAvailableThinkingLevels(),
		contextWindow: m.contextWindow ?? 0,
		maxTokens: typeof m.maxTokens === "number" && m.maxTokens > 0 ? m.maxTokens : undefined,
	};
};

/** 统一世界状态写入通道（用户面板编辑、EJS 写回与写作模式 world_state_update 共用）：写入共享 state.json + 按需落扮演分支锚点 + 立即广播 */
const applyHostStatePatch = (patch: Record<string, unknown>) => {
	const chatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir?.());
	const isV3 = Boolean(chatDir && isV3WorkspaceDir(chatDir));
	const r = applyPatch(currentState(), patch);
	if (isV3 && chatDir) {
		writeWorkspaceState(chatDir, r.state);
	} else {
		saveState(stateFileOf(), r.state);
	}
	// V3 仅在扮演轨道补写 rp-state 作为世界线分支锚点；写作轨道不再往私有讨论树写冗余 rp-state
	if (!isV3 || stage?.mode !== "agent") {
		try {
			const branch = session.sessionManager.getBranch() as BranchEntryLike[];
			const latestOnBranch = stateFromBranch(branch);
			if (JSON.stringify(latestOnBranch) !== JSON.stringify(r.state)) {
				session.sessionManager.appendCustomEntry("rp-state", r.state);
				session.sessionManager.flush();
			}
		} catch {
			// 树不可写时磁盘已落盘，下拍会从盘恢复
		}
	}
	broadcast({ type: "state", state: r.state });
	return r;
};

const restHost: RestHost = {
	cwd,
	isStreaming: () => session.isStreaming || Boolean(stage?.isStreaming),
	settleCardPreview: (report) => cardPreviews.settle(report),
	settleScreenshot: (report) => screenshots.settle(report),
	runCardPreview: (args, cardAbs) => {
		const config = loadConfig(cwd);
		const ws = (cardAbs ? resolveWorkspace(cwd, relative(cwd, cardAbs)) : null) ?? activeWorkspace();
		if (!ws) throw new Error(t("当前未装载 V3 角色卡工作区，无法运行预览"));
		const data = buildWorkspacePreview(ws.dir, config.userName);
		// 读取当前活跃会话的最新真实正文与实时世界状态，供 source="auto"/"latest" 复现真实对话现场
		let liveMessage: string | undefined;
		let liveVariables: Record<string, unknown> | undefined;
		try {
			const branch = session.sessionManager.getBranch() as BranchEntryLike[];
			const story = storyBranch(branch);
			for (let i = story.length - 1; i >= 0; i--) {
				const entry = story[i] as { message?: { role?: string; content?: unknown } };
				if (entry.message?.role !== "assistant") continue;
				const content = entry.message.content;
				const text =
					typeof content === "string"
						? content
						: Array.isArray(content)
							? content
									.filter((p): p is { type: string; text?: string } => !!p && typeof p === "object" && (p as { type?: string }).type === "text")
									.map((p) => p.text ?? "")
									.join("")
							: "";
				if (text.trim()) {
					liveMessage = text;
					break;
				}
			}
			const st = stateFromBranch(branch);
			const mvu = st && typeof st === "object" ? (st as unknown as { mvu?: Record<string, unknown> }).mvu : undefined;
			if (mvu && Object.keys(mvu).length > 0) liveVariables = mvu;
		} catch {
			// 取不到实时态时静默退回开场白与初值
		}
		return cardPreviews.run(
			buildCardPreviewRequest(cardPreviews.nextId(), data, args, {
				...(liveMessage ? { message: liveMessage } : {}),
				...(liveVariables ? { variables: liveVariables } : {}),
			}),
		);
	},
	listModels: () => ({
		current: currentModelInfo(),
		models: session.modelRuntime.getAvailableSnapshot().map((m) => ({
			provider: m.provider,
			providerName: session.modelRuntime.getProvider(m.provider)?.name ?? m.provider,
			id: m.id,
			name: m.name || m.id,
			reasoning: m.reasoning === true,
			vision: Array.isArray(m.input) && m.input.includes("image"),
			contextWindow: m.contextWindow ?? 0,
			maxTokens: typeof m.maxTokens === "number" && m.maxTokens > 0 ? m.maxTokens : undefined,
		})),
	}),
	async selectModel(provider, id) {
		const m = session.modelRuntime.getModel(provider, id);
		if (!m) throw new Error(t("模型不存在：{model}", { model: `${provider}/${id}` }));
		if (session.model?.provider === m.provider && session.model?.id === m.id) {
			session.agent.state.model = m;
		} else {
			await session.setModel(m);
		}
		try {
			session.settingsManager.setDefaultModelAndProvider(m.provider, m.id);
		} catch {
			/* 忽略只读或非持久化设置环境 */
		}
		const current = currentModelInfo();
		if (!current) throw new Error(t("模型切换后状态异常"));
		const stats = safeStats();
		if (stats) broadcast({ type: "stats", stats });
		return current;
	},
	setThinkingLevel(level) {
		// 各模型档位名不同（off/low/high/xhigh/max…），由用户按模型文档自填英文，不做固定白名单
		const lv = level.trim();
		if (!lv) throw new Error(t("思考档位不能为空"));
		session.setThinkingLevel(lv as never);
		const current = currentModelInfo();
		if (!current) throw new Error(t("会话未就绪"));
		const stats = safeStats();
		if (stats) broadcast({ type: "stats", stats });
		return current;
	},
	authProviders() {
		const counts = new Map<string, number>();
		for (const m of session.modelRuntime.getModels()) {
			counts.set(m.provider, (counts.get(m.provider) ?? 0) + 1);
		}
		// 当前会话模型所属 provider 置顶，便于在「现有渠道」里看见
		const currentProvider = session.model?.provider;
		return [...counts.entries()]
			.map(([provider, modelCount]) => {
				const status = session.modelRuntime.getProviderAuthStatus(provider);
				const ready = session.modelRuntime.hasConfiguredAuth(provider);
				return {
					provider,
					displayName: session.modelRuntime.getProvider(provider)?.name ?? provider,
					configured: status.configured,
					ready,
					...(ready || status.configured
						? {
								source: status.configured ? status.source : "environment",
								...(status.label ? { label: status.label } : {}),
							}
						: status.source === "environment" && status.label
							? { label: status.label } // 未就绪也提示可配哪个环境变量
							: {}),
					modelCount,
				};
			})
			.sort((a, b) => {
				if (currentProvider) {
					if (a.provider === currentProvider && b.provider !== currentProvider) return -1;
					if (b.provider === currentProvider && a.provider !== currentProvider) return 1;
				}
				return Number(b.ready) - Number(a.ready) || Number(b.configured) - Number(a.configured) || a.displayName.localeCompare(b.displayName);
			});
	},
	async setAuthKey(provider, key) {
		await session.modelRuntime.login(provider, "api_key", { prompt: async () => key, notify: () => {} });
	},
	async removeAuth(provider) {
		await session.modelRuntime.logout(provider);
	},
	agentDir: () => getAgentDir(),
	providerSnapshot(provider) {
		const all = session.modelRuntime.getModels().filter((m) => m.provider === provider);
		if (all.length === 0) return null;
		const sample = all[0] as { baseUrl?: string; api?: string; id: string; name?: string; reasoning?: boolean; contextWindow?: number; maxTokens?: number };
		const status = session.modelRuntime.getProviderAuthStatus(provider);
		const envKey =
			status.source === "environment" && status.label
				? status.label
				: provider === "deepseek"
					? "DEEPSEEK_API_KEY"
					: undefined;
		return {
			provider,
			baseUrl: typeof sample.baseUrl === "string" ? sample.baseUrl : undefined,
			api: typeof sample.api === "string" ? sample.api : undefined,
			envKey,
			models: all.map((m) => ({
				...(m as unknown as Record<string, unknown>),
				id: m.id,
				name: m.name || m.id,
				reasoning: m.reasoning === true,
				contextWindow: m.contextWindow ?? undefined,
				maxTokens: (m as { maxTokens?: number }).maxTokens,
			})),
		};
	},
	async refreshModels() {
		if (refreshModelsInflight) return refreshModelsInflight;
		refreshModelsInflight = session.modelRuntime
			.refresh({ allowNetwork: false })
			.then(() => undefined)
			.finally(() => {
				refreshModelsInflight = null;
			});
		return refreshModelsInflight;
	},
	modelConfigError() {
		return session.modelRuntime.getError();
	},
	async reloadSession() {
		await session.reload();
		refreshNamesFromConfig();
		resyncAll();
	},
	/** 身份/配置/预设等：V3 工作区走零阻塞轻刷新，异步推进 presetSyncChain 落入 <ws>/APPEND_SYSTEM.md & AGENTS.md */
	async softRefreshConfig(opts?: { reprocessPreset?: boolean; syncPreset?: boolean }) {
		const ws = activeWorkspace();
		if (ws) {
			if (opts?.syncPreset !== false) {
				void syncPresetNow(opts?.reprocessPreset === true);
			}
			refreshNamesFromConfig();
			mvuBookCache = null;
			mvuScriptCache = null;
			mvuOwnedCache = null;
			if (!stage?.isStreaming) {
				broadcastCardFrontLight();
				broadcastStoryCheckpoints();
				broadcast({
					type: "workspace_meta",
					workspaceId: ws.id,
					name: ws.meta.name,
					charName: names.charName,
					userName: names.userName,
					mode: ws.meta.mode,
				});
			}
			return;
		}
		if (opts?.syncPreset !== false) {
			// 预设/世界书/卡变动时同步装载态与（预设）条目
			await syncPresetNow(opts?.reprocessPreset === true);
		}
		if (stage?.isStreaming && !session.isStreaming) {
			refreshNamesFromConfig();
			pendingStageSoftRefresh = true;
			return;
		}
		if (session.isStreaming) {
			void session
				.prompt("/rprefresh", { streamingBehavior: "followUp" })
				.then(() => {
					refreshNamesFromConfig();
					if (!stage?.isStreaming) resyncAll();
				})
				.catch((err) => {
					broadcast({
						type: "notify",
						level: "error",
						text: err instanceof Error ? err.message : String(err),
					});
				});
			return;
		}
		await session.prompt("/rprefresh");
		refreshNamesFromConfig();
		resyncAll();
	},
	async switchWorkspace(workspaceId: string, opts?: { switchSession?: boolean; sessionPath?: string }) {
		await stage?.waitForScribe();
		const ws = resolveWorkspace(cwd, workspaceId);
		if (!ws) throw new Error(t("工作区不存在：{id}", { id: workspaceId }));
		invalidateWorkspaceListCache(cwd, ws.dir);
		ensureWorkspaceRuntimeDirs(ws.dir, ws.meta.mode);
		const cfg = loadConfig(cwd);
		// 按目标工作区锁定身份投影（若未锁定则恢复全局默认身份，绝不把上一工作区的 ws.meta.userName/userPersona 泄漏污染到下一工作区）
		// 同时严格按目标工作区投影 greetingIndex（缺省归 0），绝不沿用上一工作区残留的开场白下标。
		const pstore = loadPersonas(cwd);
		const resolvedPersona = personaForCard(pstore, `cards/${ws.id}`, ws.id, ws.meta.legacyCardRef);
		const nextCfg = {
			...cfg,
			workspace: ws.id,
			card: `cards/${ws.id}`,
			configVersion: 3,
			greetingIndex: ws.meta.greetingIndex ?? 0,
			...(resolvedPersona ? { userName: resolvedPersona.name, userPersona: resolvedPersona.persona } : {}),
		};
		delete (nextCfg as Record<string, unknown>).displayName;
		writeFileSync(resolveConfigPath(cwd), `${JSON.stringify(nextCfg, null, "\t")}\n`, "utf8");
		refreshNamesFromConfig();
		void syncPresetNow();
		mvuBookCache = null;
		mvuScriptCache = null;
		mvuOwnedCache = null;
		cardCache.clear();
		workspaceWatcher.watch(ws.dir);
		if (opts?.switchSession === false) {
			broadcast(await listSessions());
			return "switched" as const;
		}
		if (opts?.sessionPath) {
			let absSess = resolve(opts.sessionPath);
			let inRp = insidePath(resolve(ws.paths.sessionsDir), absSess);
			let inAgent = insidePath(resolve(ws.paths.agentSessionsDir), absSess);
			// 若刚刚被 ensureWorkspaceRuntimeDirs 从旧 .liyuan/sessions/ 惰性归位到 .liyuan/agent-sessions/，自动跟随新路径
			if (inRp && !existsSync(absSess)) {
				const moved = join(ws.paths.agentSessionsDir, basename(absSess));
				if (existsSync(moved)) {
					absSess = resolve(moved);
					inRp = false;
					inAgent = true;
				}
			}
			if ((!inRp && !inAgent) || !existsSync(absSess)) {
				throw new Error(t("不是本工作区的合法会话文件"));
			}
			const pickedMode: "roleplay" | "agent" = inAgent ? "agent" : "roleplay";
			writeWorkspaceMeta(ws.dir, { ...ws.meta, mode: pickedMode, lastMode: pickedMode, updatedAt: new Date().toISOString() });
			await openSessionFileSafe(absSess, dirname(absSess));
			if (pickedMode === "roleplay") syncRoleplayBranchToWorkspaceStore();
			broadcast(await listSessions());
			return "switched" as const;
		}
		const activeMode = ws.meta.lastMode ?? ws.meta.mode;
		const targetSessionsDir = workspaceSessionsDirForMode(ws.dir, activeMode);
		const existing = readdirSync(targetSessionsDir, { withFileTypes: true })
			.filter((d) => d.isFile() && d.name.endsWith(".jsonl"))
			.map((d) => join(targetSessionsDir, d.name))
			.sort((a, b) => b.localeCompare(a));
		let result: "switched" | "created";
		if (existing.length > 0) {
			await replaceRuntimeForSessionDir(SessionManager.open(existing[0]!, targetSessionsDir, cwd), "resume");
			resyncAll();
			result = "switched";
		} else {
			await replaceRuntimeForSessionDir(SessionManager.create(cwd, targetSessionsDir), "new");
			resyncAll();
			result = "created";
		}
		broadcast(await listSessions());
		return result;
	},
	isGlobalSessionActive() {
		return isGlobalSessionActive();
	},
	async listGlobalSessions() {
		const gDir = globalSessionsDir(cwd);
		const items = existsSync(gDir) ? await listSessionsInDirCached(gDir) : [];
		const curFile = session.sessionFile;
		const curId = session.sessionId;
		const inGlobal = isGlobalSessionActive();
		const list: Array<{
			path: string;
			id: string;
			name?: string;
			firstMessage: string;
			modified: number;
			messageCount: number;
			current: boolean;
			preview?: string;
		}> = items.map((s) => {
			const mtime = s.modified instanceof Date ? s.modified.getTime() : Number(s.modified) || 0;
			const preview = readSessionPreview(s.path, mtime);
			return {
				path: s.path,
				id: s.id,
				...(s.name ? { name: s.name } : {}),
				firstMessage: s.firstMessage,
				modified: mtime,
				messageCount: s.messageCount,
				current: inGlobal && (s.id === curId || isSameSessionPath(s.path, curFile)),
				...(preview ? { preview } : {}),
			};
		});
		if (inGlobal && curId && !list.some((x) => x.current)) {
			let messageCount = 0;
			try {
				messageCount = session.messages?.length ?? 0;
			} catch {
				messageCount = 0;
			}
			let curName: string | undefined;
			try {
				const entries = session.sessionManager.getEntries() as Array<{ type?: string; name?: string }>;
				for (let i = entries.length - 1; i >= 0; i--) {
					if (entries[i]?.type === "session_info" && typeof entries[i]?.name === "string" && entries[i]!.name!.trim()) {
						curName = entries[i]!.name!.trim();
						break;
					}
				}
			} catch {
				/* ignore */
			}
			list.push({
				path: curFile || "",
				id: curId,
				...(curName ? { name: curName } : {}),
				firstMessage: "",
				modified: Date.now(),
				messageCount,
				current: true,
			});
		}
		list.sort((a, b) => b.modified - a.modified);
		return list;
	},
	async createGlobalSession(opts) {
		await stage?.waitForScribe();
		const { sessionsDir } = ensureGlobalRuntimeDirs(cwd);
		workspaceWatcher.watch(null);
		await replaceRuntimeForSessionDir(SessionManager.create(cwd, sessionsDir), "new");
		const cleanName = opts?.name?.replace(/[\r\n]+/g, " ").trim();
		if (cleanName) {
			try {
				session.sessionManager.appendSessionInfo(cleanName);
				session.sessionManager.flush();
			} catch {
				/* ignore */
			}
		}
		sessionDirListCache.delete(sessionsDir);
		resyncAll();
		broadcast(await listSessions());
		return {
			sessionId: session.sessionId,
			path: session.sessionManager.getSessionFile?.() ?? session.sessionFile ?? null,
		};
	},
	async openGlobalSession(target) {
		await stage?.waitForScribe();
		const { sessionsDir } = ensureGlobalRuntimeDirs(cwd);
		const all = await restHost.listGlobalSessions!();
		let hit: (typeof all)[number] | undefined;
		if (target?.path) {
			const absTarget = resolve(target.path);
			if (!insidePath(resolve(sessionsDir), absTarget) || !existsSync(absTarget)) {
				throw new Error(t("不是合法的独立会话文件"));
			}
			hit = all.find((s) => isSameSessionPath(s.path, absTarget)) ?? {
				path: absTarget,
				id: "",
				firstMessage: "",
				modified: 0,
				messageCount: 0,
				current: false,
			};
		} else if (typeof target?.index === "number" && Number.isInteger(target.index) && target.index >= 1 && target.index <= all.length) {
			hit = all[target.index - 1];
		} else if (target?.id) {
			const q = target.id.trim();
			hit = all.find((s) => s.id === q || s.id.startsWith(q));
		} else {
			// 无参数：优先续接最近已有落盘的独立会话，否则新建
			hit = all.find((s) => Boolean(s.path && existsSync(s.path)));
		}
		if (!hit || !hit.path || !existsSync(hit.path)) {
			if (target?.path || target?.id || target?.index !== undefined) {
				throw new Error(t("未找到指定独立会话"));
			}
			const created = await restHost.createGlobalSession!();
			return { ...created, created: true };
		}
		workspaceWatcher.watch(null);
		await openSessionFileSafe(hit.path, sessionsDir);
		broadcast(await listSessions());
		return {
			sessionId: session.sessionId,
			path: hit.path,
			created: false,
		};
	},
	async renameGlobalSession(path, name) {
		const gDir = globalSessionsDir(cwd);
		const absPath = resolve(path);
		if (!insidePath(resolve(gDir), absPath)) {
			throw new Error(t("不是合法的独立会话文件"));
		}
		const clean = name.replace(/[\r\n]+/g, " ").trim();
		if (!clean) throw new Error(t("名字不能为空"));
		if (isSameSessionPath(session.sessionFile, absPath)) {
			session.sessionManager.appendSessionInfo(clean);
			session.sessionManager.flush();
			sessionDirListCache.delete(gDir);
			return;
		}
		if (!existsSync(absPath)) throw new Error(t("会话文件不存在"));
		const lines = readFileSync(absPath, "utf8").split(/\r?\n/);
		let parentId: string | null = null;
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i].trim();
			if (!line) continue;
			try {
				const e = JSON.parse(line) as { id?: unknown };
				if (typeof e.id === "string") {
					parentId = e.id;
					break;
				}
			} catch {
				/* 半行跳过 */
			}
		}
		const entry = {
			type: "session_info",
			id: randomBytes(4).toString("hex"),
			parentId,
			timestamp: new Date().toISOString(),
			name: clean,
		};
		appendFileSync(absPath, `${JSON.stringify(entry)}\n`, "utf8");
		sessionDirListCache.delete(gDir);
	},
	async deleteGlobalSession(path) {
		await stage?.waitForScribe();
		const gDir = globalSessionsDir(cwd);
		const absPath = resolve(path);
		if (!insidePath(resolve(gDir), absPath)) {
			throw new Error(t("不是合法的独立会话文件"));
		}
		const deletingCurrent = isGlobalSessionActive() && isSameSessionPath(session.sessionFile, absPath);
		if (deletingCurrent) {
			const all = await restHost.listGlobalSessions!();
			const fallback = all.find((s) => s.path && !isSameSessionPath(s.path, absPath) && existsSync(s.path));
			if (fallback) {
				await openSessionFileSafe(fallback.path, gDir);
			} else {
				const { sessionsDir } = ensureGlobalRuntimeDirs(cwd);
				await replaceRuntimeForSessionDir(SessionManager.create(cwd, sessionsDir), "new");
				resyncAll();
			}
		}
		if (existsSync(absPath)) {
			unlinkSync(absPath);
		}
		cardCache.delete(absPath);
		previewCache.delete(absPath);
		sessionDirListCache.delete(gDir);
		broadcast(await listSessions());
	},
	async listWorkspaceSessions(workspaceId, limit = 20) {
		const ws = resolveWorkspace(cwd, workspaceId);
		if (!ws) throw new Error(t("工作区不存在：{id}", { id: workspaceId }));
		// 展开侧栏时确保旧迁入的写作会话已惰性归位至 .liyuan/agent-sessions/，避免误标为 roleplay
		ensureWorkspaceRuntimeDirs(ws.dir, ws.meta.mode);
		const [rpItems, agentItems] = await Promise.all([
			existsSync(ws.paths.sessionsDir) ? listSessionsInDirCached(ws.paths.sessionsDir) : Promise.resolve([]),
			existsSync(ws.paths.agentSessionsDir) ? listSessionsInDirCached(ws.paths.agentSessionsDir) : Promise.resolve([]),
		]);
		const curFile = session.sessionFile;
		const curId = session.sessionId;
		const inGlobal = isGlobalSessionActive();
		const mapItem = (s: (typeof rpItems)[number], mode: "roleplay" | "agent") => {
			const mtime = s.modified instanceof Date ? s.modified.getTime() : Number(s.modified) || 0;
			const preview = readSessionPreview(s.path, mtime);
			return {
				path: s.path,
				id: s.id,
				...(s.name ? { name: s.name } : {}),
				firstMessage: s.firstMessage,
				modified: mtime,
				messageCount: s.messageCount,
				current: !inGlobal && (s.id === curId || isSameSessionPath(s.path, curFile)),
				...(preview ? { preview } : {}),
				mode,
			};
		};
		return [
			...rpItems.map((s) => mapItem(s, "roleplay")),
			...agentItems.map((s) => mapItem(s, "agent")),
		]
			.sort((a, b) => b.modified - a.modified)
			.slice(0, limit);
	},
	async switchToCard(opts?: { switchSession?: boolean }) {
		await stage?.waitForScribe();
		refreshNamesFromConfig(); // rest.ts 已写盘新 card，先让会话过滤对准新卡
		// 换卡：装载中的预设要按新卡（宏按卡求值）重新落条目；声明全局留档（assets/presets/.liyuan/），
		// 换卡不再重复问模型。后台跑，不挡切会话：链条自带串行（presetSyncChain）与跑完通知；
		// 开场白来自卡本体，不吃预设条目，紧接着的第一拍万一赶在转译落盘前，下一拍现读即生效。
		void syncPresetNow();
		// 清卡缓存：换卡后列表必须按新 cardPath 重读 rp-card
		cardCache.clear();
		if (opts?.switchSession === false) {
			broadcast(await listSessions());
			return "switched";
		}
		const frame = await listSessions();
		const list = (frame as { type: "sessions"; list: Array<{ path: string; current: boolean; card?: string }> }).list;
		// 只在本卡会话里挑「最近非当前」；没有则新建（不把其它卡的 current 误当目标）
		const target = list.find((s) => !s.current && (!s.card || sameCardPath(s.card, cardPath, cwd)));
		let result: "switched" | "created";
		if (target) {
			await runtime.switchSession(target.path);
			result = "switched";
		} else {
			// 没有可切的历史会话：卡空间就落到「落脚子项目」（没有子项目就先建一个）——
			// 会话必须住进卡里，不然项目树不长项目、会话也不属于这张卡。
			// 老布局（ensure 返回 null）或已经在该子项目里：保持原行为 runtime.newSession()。
			const dir = ensureStorySessionDir(cwd, cardPath);
			const curChat = chatDirOfSessionDir(session.sessionManager.getSessionDir());
			if (dir && curChat !== chatDirOfSessionDir(dir)) {
				await replaceRuntimeForSessionDir(SessionManager.create(cwd, dir), "new");
				resyncAll();
				result = "created";
			} else {
				await runtime.newSession();
				result = "created";
			}
		}
		broadcast(await listSessions());
		return result;
	},
	promptCommand: (text) => handlePrompt(text),
	queueCommand(text) {
		const queued = storyStreaming();
		// 不等待执行完成（流式中排队到本轮结束；扩展命令进度经 notify 推送）
		void handlePrompt(text).catch((err) => {
			broadcast({ type: "error", text: err instanceof Error ? err.message : String(err) });
		});
		return queued;
	},
	// 面板导入：V3 落 <ws>/panels/*，旧卡落 panels.json + 进程内收编
	async importPanels(list) {
		const ws = activeWorkspace();
		const file = panelsFileOf();
		if (ws) {
			try { new WorkspaceRepo(ws.dir).ensureBaseline(); } catch { /* ignore */ }
		}
		let panels = ws ? loadWorkspacePanels(ws.dir, { legacyPanelsFile: file }) : loadPanels(file);
		let imported = 0;
		const names: string[] = [];
		const errors: string[] = [];
		for (const item of list) {
			const name = String(item?.name ?? "");
			const input = {
				name,
				kind: String(item?.kind ?? ""),
				content: String(item?.content ?? ""),
			};
			const r = ws ? writeWorkspacePanel(ws.dir, input, { legacyPanelsFile: file }) : writePanel(panels, input);
			if (r.ok) {
				panels = r.panels;
				imported++;
				names.push(name.trim());
			} else {
				errors.push(`「${name || "?"}」：${r.error}`);
			}
		}
		if (imported > 0) {
			if (ws) {
				try {
					new WorkspaceRepo(ws.dir).commit({ actor: "user", message: t("导入 {n} 个面板", { n: imported }), coalesceWindowMs: 0 });
				} catch { /* ignore */ }
				broadcastStoryCheckpoints();
			} else {
				savePanels(file, panels);
			}
			broadcast({ type: "panels", panels: currentPanels() });
		}
		return { imported, names, errors };
	},
	// 用户删除面板：写盘 + 进程内收编
	async closePanel(name) {
		const ws = activeWorkspace();
		const file = panelsFileOf();
		if (ws) {
			try { new WorkspaceRepo(ws.dir).ensureBaseline(); } catch { /* ignore */ }
			const r = closeWorkspacePanel(ws.dir, name, { legacyPanelsFile: file });
			if (!r.ok) throw new Error(r.error);
			try {
				new WorkspaceRepo(ws.dir).commit({ actor: "user", message: t("关闭面板「{name}」", { name }), coalesceWindowMs: 0 });
			} catch { /* ignore */ }
			broadcastStoryCheckpoints();
			broadcast({ type: "panels", panels: currentPanels() });
			return;
		}
		const panels = loadPanels(file);
		const r = closePanelInMap(panels, name);
		if (!r.ok) throw new Error(r.error);
		savePanels(file, r.panels);
		broadcast({ type: "panels", panels: currentPanels() });
	},
	// 用户手改面板源码：同 import 写路径，但要求面板已存在且未归档
	async savePanel(input) {
		const name = String(input?.name ?? "").trim();
		if (!name) throw new Error(t("面板名不能为空"));
		const ws = activeWorkspace();
		const file = panelsFileOf();
		const panels = ws ? loadWorkspacePanels(ws.dir, { legacyPanelsFile: file }) : loadPanels(file);
		const prev = panels[name];
		if (!prev) throw new Error(t("没有名为「{name}」的面板", { name }));
		if (prev.archived) throw new Error(t("面板「{name}」已归档，请先由 agent 同名写入重开", { name }));
		const kind = typeof input.kind === "string" && input.kind.trim() ? input.kind.trim() : prev.kind;
		if (ws) {
			try { new WorkspaceRepo(ws.dir).ensureBaseline(); } catch { /* ignore */ }
		}
		const r = ws
			? writeWorkspacePanel(ws.dir, { name, kind, content: String(input.content ?? "") }, { legacyPanelsFile: file })
			: writePanel(panels, { name, kind, content: String(input.content ?? "") });
		if (!r.ok) throw new Error(r.error);
		if (ws) {
			try {
				new WorkspaceRepo(ws.dir).commit({ actor: "user", message: t("编辑面板 {name}", { name }) });
			} catch { /* ignore */ }
			broadcastStoryCheckpoints();
		} else {
			savePanels(file, r.panels);
		}
		broadcast({ type: "panels", panels: currentPanels() });
		const saved = r.panels[name]!;
		return { name: saved.name, kind: saved.kind, updatedAt: saved.updatedAt };
	},
	// ---- 世界状态编辑（PLAN-PANELS §2.11）：用户主权与写作模式统一 applyPatch，落盘 + 落会话树 + 立即广播 ----
	async applyStatePatch(patch) {
		await stage?.waitForScribe();
		const r = applyHostStatePatch(patch);
		return { applied: r.applied, warnings: r.warnings };
	},
	async refreshState() {
		return await hostRescribe({ silentToast: true });
	},
	// ---- 统一正文目录（story/*.md）与快照仓（V3 工作区扮演/写作双模式共享） ----
	storyView() {
		const chatDir = storyChatDir();
		const outline = storyOutline();
		if (!chatDir || !outline) return { files: [] };
		const dir = storyDirectory(chatDir);
		// 上屏正文与扮演气泡同一条链（prepareDisplayText：MVU 挂载点 → 卡皮肤正则 → 整页 HTML 保护 → fold/strip）；
		// 深度＝文件序列上倒数第几个（最后一个＝0），作者「N 楼外删掉」类规则按此生效。
		// 若文件顶部含玩家发言引文块，仅对 AI 正文段走皮肤正则，防止 AI 侧正则误伤玩家发言；text 保留完整原 .md 给编辑框。
		const skin = currentDisplaySkin();
		const n = outline.files.length;
		const frontAddons = extractBranchFrontAddons(
			session.sessionManager.getBranch() as unknown as Array<{ type?: string; customType?: string; data?: unknown }>,
		);
		const beatMetaByFile = new Map<string, import("./wire.ts").WireStoryBeatMeta>();
		if (stage?.mode !== "agent") {
			try {
				const sm = session.sessionManager;
				const rawBranch = sm.getBranch() as BranchEntryLike[];
				const allEntries = sm.getEntries() as BranchEntryLike[];
				const branchBeats = extractRoleplayBranchBeats(rawBranch, allEntries);
				const wireMsgsForId = annotateSwipes(toWireHistory(branchMessages(), names, { skin: null })).filter(
					(m) => m.channel === "user" || m.channel === "narrative" || m.channel === "greeting",
				);
				const messageIdByEntryId = new Map<string, number>();
				wireMsgsForId.forEach((m, idx) => {
					if (m.entryId) messageIdByEntryId.set(m.entryId, idx);
				});
				const greetingBeat = branchBeats.find((b) => b.isGreeting);
				if (greetingBeat) {
					let greetingPick = greetingBeat.greetingPick;
					if (!greetingPick) {
						const ws = activeWorkspace();
						if (ws) {
							const picked = resolveGreetingSelection(
								readWorkspaceCardData(ws.dir).card,
								loadConfig(cwd),
								ws.meta,
							);
							if (picked) greetingPick = { index: picked.index, total: picked.total };
						}
					}
					const greetingMsgId = greetingBeat.entryId
						? messageIdByEntryId.get(greetingBeat.entryId)
						: wireMsgsForId[0]?.channel === "greeting"
							? 0
							: undefined;
					beatMetaByFile.set(STORY_GREETING_FILE, {
						...(greetingBeat.entryId ? { entryId: greetingBeat.entryId } : {}),
						...(greetingMsgId !== undefined ? { messageId: greetingMsgId } : {}),
						isGreeting: true,
						...(greetingPick ? { greetingPick } : {}),
					});
				}
				const nonGreetBeats = branchBeats.filter((b) => !b.isGreeting);
				const swipeEntries = nonGreetBeats.length > 0 ? swipeEntriesFromSession() : [];
				const leafId = sm.getLeafId();
				for (let bi = 0; bi < nonGreetBeats.length; bi++) {
					const beat = nonGreetBeats[bi]!;
					const isLatest = bi === nonGreetBeats.length - 1;
					const swipe = isLatest && beat.userId ? swipeMetaForUser(swipeEntries, beat.userId, leafId) : undefined;
					const beatMsgId = beat.entryId ? messageIdByEntryId.get(beat.entryId) : undefined;
					beatMetaByFile.set(beat.fileName, {
						...(beat.entryId ? { entryId: beat.entryId } : {}),
						...(beatMsgId !== undefined ? { messageId: beatMsgId } : {}),
						...(swipe ? { swipe } : {}),
						...(beat.timeline?.length ? { timeline: beat.timeline as import("./wire.ts").WireSegment[] } : {}),
						...(beat.thinking ? { thinking: beat.thinking } : {}),
						...(beat.notes?.length ? { notes: beat.notes } : {}),
						...(beat.unfinished ? { unfinished: true } : {}),
						...(isLatest ? { isLatest: true } : {}),
					});
				}
			} catch {
				/* 元数据提取失败不影响正文展示 */
			}
		}
		return {
			files: outline.files.map((f, i) => {
				let text = "";
				try {
					text = readFileSync(join(dir, f.name), "utf8");
				} catch {
					/* 读不到：正文空，目录仍在 */
				}
				const parsed = parseBeatMarkdown(text);
				const beatSkin = skinAtDepth(skin, n - 1 - i);
				const addonRec = frontAddons.byStoryFile.get(f.name);
				const displaySource = appendFrontAddonForDisplay(parsed.body, addonRec?.addon, Boolean(beatSkin));
				const display = prepareDisplayText(displaySource, beatSkin);
				const beatMeta = beatMetaByFile.get(f.name);
				return {
					...f,
					text,
					display,
					...(parsed.userText ? { userLead: parsed.userText } : {}),
					...(parsed.userSpeaker ? { userSpeaker: parsed.userSpeaker } : {}),
					...(beatMeta ? { beatMeta } : {}),
				};
			}),
		};
	},
	storyDiff(checkpointId, scope) {
		const chatDir = storyChatDir();
		if (!chatDir) throw new Error(t("当前工作区无正文目录"));
		if (isV3WorkspaceDir(chatDir)) {
			const repoScope: RepoScope = scope ?? "all";
			return { files: new WorkspaceRepo(chatDir).diff(checkpointId, repoScope) };
		}
		return { files: new StoryHistory(chatDir).diff(checkpointId) };
	},
	async editStoryFile(input) {
		const chatDir = storyChatDir();
		if (!chatDir) throw new Error(t("当前工作区无正文目录"));
		if (stage.isStreaming) throw new Error(t("模型正在写，稍后再改"));
		if (!STORY_FILE_NAME_RE.test(input.name) || input.name.startsWith(".")) throw new Error(t("文件名须是稿子目录下的 .md 文件"));
		if (isV3WorkspaceDir(chatDir)) new WorkspaceRepo(chatDir).ensureBaseline();
		const dir = storyDirectory(chatDir);
		mkdirSync(dir, { recursive: true });
		const abs = join(dir, input.name);
		if (input.text === null) { if (existsSync(abs)) rmSync(abs); }
		else writeFileSync(abs, input.text, "utf8");
		const cp = commitUnifiedHistory(chatDir, {
			actor: "user",
			author: "user",
			message: input.text === null ? t("删除 {name}", { name: input.name }) : t("手改 {name}", { name: input.name }),
			coalesceWindowMs: input.text === null ? 0 : undefined,
		});
		if (cp) {
			const { files: _files, ...lite } = cp;
			session.sessionManager.appendCustomEntry(STORY_CHECKPOINT_TYPE, lite);
			session.sessionManager.flush();
		}
		scheduleWorkspaceVectorSync(chatDir, 50);
		resyncAll();
		return { checkpointId: cp?.id };
	},
	async applyStoryBatch(input) {
		const chatDir = storyChatDir();
		if (!chatDir) throw new Error(t("当前工作区无正文目录"));
		if (stage.isStreaming) throw new Error(t("模型正在写，稍后再改"));
		const dir = storyDirectory(chatDir);
		mkdirSync(dir, { recursive: true });
		// 须在任何重命名/删除写盘之前建立初始基线，防止无基线工作区永久丢失被删改前原稿
		if (isV3WorkspaceDir(chatDir)) {
			try { new WorkspaceRepo(chatDir).ensureBaseline(); } catch { /* ignore */ }
		}
		const renames = input.renames ?? [];
		const deletes = input.deletes ?? [];
		const upserts = input.upserts ?? [];
		const validName = (n: string): string => {
			const normalized = n.toLowerCase().endsWith(".md") ? n.trim() : normalizeChapterFileName(n);
			if (!STORY_FILE_NAME_RE.test(normalized) || normalized.startsWith(".")) {
				throw new Error(t("文件名须是稿子目录下的 .md 文件"));
			}
			return normalized;
		};
		const actionSummaryParts: string[] = [];
		for (const r of renames) {
			const from = validName(r.from);
			const to = validName(r.to);
			if (from === to) continue;
			const fromAbs = join(dir, from);
			const toAbs = join(dir, to);
			if (!existsSync(fromAbs)) throw new Error(t("章节不存在：{name}", { name: from }));
			if (existsSync(toAbs)) throw new Error(t("目标章节名已存在：{name}", { name: to }));
			renameSync(fromAbs, toAbs);
			actionSummaryParts.push(t("重命名 {from} → {to}", { from, to }));
		}
		for (const rawDel of deletes) {
			const delName = validName(rawDel);
			const abs = join(dir, delName);
			if (existsSync(abs)) {
				rmSync(abs);
				actionSummaryParts.push(t("删除旧章 {name}", { name: delName }));
			}
		}
		for (const u of upserts) {
			const targetName = validName(u.name);
			const abs = join(dir, targetName);
			const existed = existsSync(abs);
			writeFileSync(abs, u.text, "utf8");
			actionSummaryParts.push(existed ? t("更新章节 {name}", { name: targetName }) : t("导入/新建章节 {name}", { name: targetName }));
		}
		const autoMsg = actionSummaryParts.join(t("；")) || t("整理章节");
		const message = input.message?.trim() || autoMsg;
		const cp = commitUnifiedHistory(chatDir, { actor: "user", author: "user", message, coalesceWindowMs: 0 });
		if (cp) {
			const { files: _files, ...lite } = cp;
			session.sessionManager.appendCustomEntry(STORY_CHECKPOINT_TYPE, lite);
			session.sessionManager.flush();
		}
		invalidateWorkspaceRecapIfStale(chatDir);
		scheduleWorkspaceVectorSync(chatDir, 50);
		resyncAll();
		return {
			checkpointId: cp?.id,
			files: listStoryFiles(dir).map((f) => f.name),
		};
	},
	exportStory(opts) {
		const chatDir = storyChatDir();
		if (!chatDir) throw new Error(t("当前工作区无正文目录"));
		const view = restHost.storyView();
		const exportSkin = currentDisplaySkin();
		const exportMacros = { charName: names.charName, userName: names.userName };
		const filterSet = opts.files?.length ? new Set(opts.files) : null;
		const chapters = view.files
			.filter((f) => !filterSet || filterSet.has(f.name))
			.map((f) => {
				// 导出小说始终剥净卡前端标签块、状态栏 <details> 与隐藏注释（含 --!>），不改磁盘 story/*.md
				const strippedText = stripCardFrontendForExport(f.text, {
					displayRules: exportSkin?.rules,
					macros: exportMacros,
				});
				const strippedBody = stripCardFrontendForExport(parseBeatMarkdown(f.text).body, {
					displayRules: exportSkin?.rules,
					macros: exportMacros,
				});
				return {
					name: f.name,
					title: f.title,
					text: strippedText,
					display: prepareDisplayText(strippedBody, null),
					mtime: f.mtime,
				};
			});
		let defaultTitle = names.charName || t("未命名作品");
		try {
			const rawMeta = JSON.parse(readFileSync(join(chatDir, CHAT_META_FILE), "utf8")) as { name?: string };
			if (typeof rawMeta?.name === "string" && rawMeta.name.trim()) defaultTitle = rawMeta.name.trim();
		} catch {
			/* ignore */
		}
		return exportNovelManuscript({
			bookTitle: opts.title?.trim() || defaultTitle,
			author: names.charName || undefined,
			chapters,
			format: opts.format,
		});
	},
	exportSession(opts) {
		const msgs = annotateSwipes(toWireHistory(branchMessages(), names, { skin: null }));
		const skinRules = currentDisplaySkin()?.rules;
		const exportMacros = { charName: names.charName || "", userName: names.userName || "" };
		const turns: Array<{ floor: number; role: "user" | "assistant"; speaker: string; text: string }> = [];
		let floor = 0;
		for (const m of msgs) {
			if (m.channel === "backstage" || m.backstage) continue;
			const role: "user" | "assistant" | null =
				m.channel === "user"
					? "user"
					: m.channel === "narrative" || m.channel === "greeting"
						? "assistant"
						: null;
			if (!role) continue;
			const rawText = (m.text ?? "").trim();
			const text =
				role === "assistant"
					? stripCardFrontendForExport(rawText, { displayRules: skinRules, macros: exportMacros })
					: rawText;
			if (!text) continue;
			floor += 1;
			turns.push({
				floor,
				role,
				speaker: m.name?.trim() || (role === "user" ? names.userName || t("你") : names.charName || "AI"),
				text,
			});
		}
		const curChatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir?.());
		let defaultTitle = session.sessionManager.getSessionName?.()?.trim() || "";
		if (!defaultTitle) {
			const activeWs = resolveWorkspace(cwd, cardPath);
			if (activeWs?.meta.name?.trim()) defaultTitle = activeWs.meta.name.trim();
		}
		if (!defaultTitle && curChatDir) {
			try {
				const rawMeta = JSON.parse(readFileSync(join(curChatDir, CHAT_META_FILE), "utf8")) as { name?: string };
				if (typeof rawMeta?.name === "string" && rawMeta.name.trim()) defaultTitle = rawMeta.name.trim();
			} catch {
				/* ignore */
			}
		}
		if (!defaultTitle) defaultTitle = names.charName || t("剧情对话记录");
		return exportChatTranscript({
			title: opts.title?.trim() || defaultTitle,
			charName: names.charName || "AI",
			userName: names.userName || t("你"),
			turns,
			format: opts.format,
		});
	},
	isCurrentChatAgent: () => Boolean(agentChatDir()),
	switchConversationMode: (mode) => switchConversationMode(mode),
	currentSessionFile: () => session.sessionFile,
	syncDiskStateToRuntime() {
		const state = loadState(stateFileOf());
		if (stage?.mode !== "agent") {
			try {
				const branch = session.sessionManager.getBranch() as BranchEntryLike[];
				const latestOnBranch = stateFromBranch(branch);
				if (JSON.stringify(latestOnBranch) !== JSON.stringify(state)) {
					session.sessionManager.appendCustomEntry("rp-state", state);
					session.sessionManager.flush();
				}
			} catch {
				// 树不可写时磁盘已更新
			}
		}
		broadcast({ type: "state", state });
	},
	reloadPanelsFromDisk() {
		broadcast({ type: "panels", panels: currentPanels() });
	},
	async refreshSessionsBroadcast() {
		broadcast(await listSessions());
	},
	syncStoryDirChange(message: string) {
		const chatDir = storyChatDir();
		if (!chatDir) return;
		const cp = commitUnifiedHistory(chatDir, { actor: "user", author: "user", message, coalesceWindowMs: 0 });
		if (cp) {
			const { files: _files, ...lite } = cp;
			session.sessionManager.appendCustomEntry(STORY_CHECKPOINT_TYPE, lite);
			session.sessionManager.flush();
		}
		invalidateWorkspaceRecapIfStale(chatDir);
		scheduleWorkspaceVectorSync(chatDir, 50);
		resyncAll();
	},
	async cancelScribe() {
		await stage?.cancelScribe();
	},
	cancelWorkspaceVectorSync: (wsDir: string) => cancelWorkspaceVectorSync(wsDir),
	notifyWorkspaceRepoChanged(wsDir: string, opts?: { touchesStory?: boolean; touchesCard?: boolean; restoredScope?: "story" | "card" | "all" }) {
		if (!isV3WorkspaceDir(wsDir)) return;
		if (opts?.restoredScope) {
			afterWorkspaceRepoRestored(wsDir, opts.restoredScope);
			return;
		}
		if (opts?.touchesStory) {
			invalidateWorkspaceRecapIfStale(wsDir);
			scheduleWorkspaceVectorSync(wsDir, 50);
		}
		const active = activeWorkspace();
		if (active && resolve(active.dir) === resolve(wsDir)) {
			if (opts?.touchesCard) {
				invalidateCardCaches(wsDir);
				broadcastCardFrontLight();
			}
			broadcastStoryCheckpoints();
		}
	},
	// ---- 世界线视图 / 跳转 / 软删除 / 线名 ----
	worldlineView() {
		const sm = session.sessionManager;
		const sid = session.sessionId;
		const meta = loadWorldlineMeta(worldlineFileOf(sid));
		const extractContentText = (content: unknown): string => {
			if (typeof content === "string") return content;
			if (Array.isArray(content)) {
				return content
					.map((p) => (p && typeof p === "object" && (p as { type?: string }).type === "text" && typeof (p as { text?: string }).text === "string" ? (p as { text: string }).text : ""))
					.filter(Boolean)
					.join(" ");
			}
			return "";
		};
		const entries: AutoTreeEntry[] = sm.getEntries().map((e) => {
			const raw = e as unknown as Record<string, unknown>;
			const msg = raw.message as { role?: string; customType?: string; content?: unknown; stopReason?: string; errorMessage?: string } | undefined;
			const role = e.type === "message" && typeof msg?.role === "string" ? msg.role : undefined;
			const customType =
				typeof raw.customType === "string"
					? raw.customType
					: typeof msg?.customType === "string"
						? msg.customType
						: undefined;
			const text =
				e.type === "message"
					? extractContentText(msg?.content)
					: e.type === "custom_message"
						? extractContentText(raw.content)
						: undefined;
			const stopReason = typeof msg?.stopReason === "string" ? msg.stopReason : undefined;
			const isError = Boolean(msg?.errorMessage || stopReason === "error" || stopReason === "aborted");
			return {
				id: e.id,
				parentId: e.parentId,
				type: e.type,
				...(role ? { role } : {}),
				...(customType ? { customType } : {}),
				...("data" in e ? { data: raw.data } : {}),
				...(text ? { text } : {}),
				...(stopReason ? { stopReason } : {}),
				...(isError ? { isError: true } : {}),
				...(typeof e.timestamp === "string" ? { timestamp: e.timestamp } : {}),
			};
		});
		const saves = extractSaves(entries, meta);
		const leafId = sm.getLeafId();
		const { branchIdsFromLeaf } = buildAncestryIndex(entries);
		const view = buildWorldlineView(saves, meta, branchIdsFromLeaf(leafId), leafId);
		view.graph = buildAutoWorldlineGraph(entries, meta, leafId);
		return view;
	},
	async jumpWorldline(entryId) {
		await stage?.cancelScribe();
		const sm = session.sessionManager;
		const all = sm.getEntries();
		const target =
			all.find((e) => e.id === entryId) ??
			(entryId.length >= 6 ? all.find((e) => e.id.startsWith(entryId)) : undefined);
		if (!target) throw new Error(t("未找到目标节点：{id}", { id: entryId }));

		if (stage?.mode === "agent") {
			const chatDir = agentChatDir();
			if (chatDir) {
				const { ancestorsOf } = buildAncestryIndex(
					all.map((e) => ({ id: e.id, parentId: e.parentId, type: e.type })),
				);
				const anc = ancestorsOf(target.id);
				const allSessionCheckpoints = all.filter(
					(e) => e.type === "custom" && (e as { customType?: string }).customType === STORY_CHECKPOINT_TYPE,
				);
				const checkpointsOnBranch = allSessionCheckpoints.filter((e) => anc.has(e.id));
				const lastCpEntry = checkpointsOnBranch[checkpointsOnBranch.length - 1] as { data?: { id?: string } } | undefined;
				if (isV3WorkspaceDir(chatDir)) {
					const repo = new WorkspaceRepo(chatDir);
					if (lastCpEntry?.data?.id) {
						if (repo.get(lastCpEntry.data.id)) {
							repo.restore(lastCpEntry.data.id, { scope: "story", actor: "worldline" });
							invalidateWorkspaceRecapIfStale(chatDir);
							scheduleWorkspaceVectorSync(chatDir, 50);
						} else {
							// 存量升级前的旧 StoryHistory ID 不在新仓：严禁误删正文，仅保留现状并提醒
							broadcast({ type: "notify", level: "warning", text: t("该历史节点来自旧版本仓，已保留当前正文文件未覆盖") });
						}
					} else if (allSessionCheckpoints.length > 0) {
						// 本写作会话产生过检查点，但目标节点位于首条检查点之前：
						// 优先恢复到首条检查点之前的父 commit（保留扮演/历史已有章节），仅当首条检查点即全仓首次提交时才清空 story/。
						const firstCpId = (allSessionCheckpoints[0] as { data?: { id?: string } } | undefined)?.data?.id;
						const allCommits = repo.list();
						const firstIdx = firstCpId ? allCommits.findIndex((c) => c.id === firstCpId) : -1;
						if (firstIdx > 0) {
							repo.restore(allCommits[firstIdx - 1]!.id, { scope: "story", actor: "worldline" });
							invalidateWorkspaceRecapIfStale(chatDir);
							scheduleWorkspaceVectorSync(chatDir, 50);
						} else if (firstIdx === 0) {
							repo.ensureBaseline();
							for (const f of listStoryFiles(storyDirectory(chatDir))) {
								try { rmSync(join(storyDirectory(chatDir), f.name)); } catch {}
							}
							repo.commit({ actor: "worldline", message: t("世界线回到首章之前") });
							invalidateWorkspaceRecapIfStale(chatDir);
							scheduleWorkspaceVectorSync(chatDir, 50);
						} else {
							broadcast({ type: "notify", level: "warning", text: t("该历史节点来自旧版本仓，已保留当前正文文件未覆盖") });
						}
					}
					// 若整条写作会话从未写过任何正文检查点（纯讨论），仅切会话上下文，绝不误删工作区已有 story/*.md
				} else if (allSessionCheckpoints.length > 0) {
					const history = new StoryHistory(chatDir);
					if (lastCpEntry?.data?.id) {
						history.restore(lastCpEntry.data.id);
					} else {
						for (const f of listStoryFiles(storyDirectory(chatDir))) {
							try { rmSync(join(storyDirectory(chatDir), f.name)); } catch {}
						}
					}
				}
			}
		}

		session.setLeaf(target.id);
		// V3 扮演模式跳转世界线后，把目标分支的受管扮演拍同步投影回 story/*.md（保护 agent 独立章）
		if (stage?.mode !== "agent") {
			const chatDir = storyChatDir();
			if (chatDir && isV3WorkspaceDir(chatDir)) {
				try {
					syncStoryFromRoleplayBranch(
						chatDir,
						sm.getEntries() as BranchEntryLike[],
						sm.getBranch() as BranchEntryLike[],
						{
							userName: names.userName,
							commitMessage: t("切换世界线同步正文"),
							appendBackfillMap: (map) => {
								sm.appendCustomEntry(STORY_BACKFILL_TYPE, { map });
								sm.flush();
							},
						},
					);
				} catch {
					/* ignore */
				}
				syncRoleplayBranchToWorkspaceStore();
				scheduleWorkspaceVectorSync(chatDir, 50);
			}
		}
		resyncAll();
		broadcast({ type: "notify", level: "info", text: t("已切换世界线节点") });
	},
	deleteWorldlineSave(saveId) {
		const file = worldlineFileOf();
		const meta = softDeleteSave(loadWorldlineMeta(file), saveId);
		saveWorldlineMeta(file, meta);
		broadcast({ type: "notify", level: "info", text: t("已删除存档节点（软删除，会话树原文保留）") });
	},
	renameWorldline(worldlineId, name) {
		const file = worldlineFileOf();
		const meta = renameWorldlineMeta(loadWorldlineMeta(file), worldlineId, name);
		saveWorldlineMeta(file, meta);
		broadcast({ type: "notify", level: "info", text: t("世界线已改名「{name}」", { name: name.trim() }) });
	},
	// ---- 会话管理（PLAN-PANELS §2.1）：面板的重命名/删除/导出/全文搜索 ----
	sessions: () => sessionInfos(),
	/** 当前子项目 id（REST 删除守卫用；老布局/未进对话时 null） */
	currentChatId() {
		const d = chatDirOfSessionDir(session.sessionManager.getSessionDir());
		return d ? basename(d) : null;
	},
	async renameSession(path, name) {
		await assertListedSession(path);
		const clean = name.replace(/[\r\n]+/g, " ").trim();
		if (!clean) throw new Error(t("名字不能为空"));
		if (session.sessionFile === path) {
			session.sessionManager.appendSessionInfo(clean);
			return;
		}
		// 离线会话：按 pi session_info 条目格式追加一行（parentId=文件最后一条的 id，等效 leaf）
		const lines = readFileSync(path, "utf8").split(/\r?\n/);
		let parentId: string | null = null;
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i].trim();
			if (!line) continue;
			try {
				const e = JSON.parse(line) as { id?: unknown };
				if (typeof e.id === "string") {
					parentId = e.id;
					break;
				}
			} catch {
				// 半行跳过
			}
		}
		const entry = {
			type: "session_info",
			id: randomBytes(4).toString("hex"),
			parentId,
			timestamp: new Date().toISOString(),
			name: clean,
		};
		appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
	},
	async deleteSession(path) {
		await assertListedSession(path);
		if (session.sessionFile === path) throw new Error(t("不能删除当前打开的会话（先切到其他会话再删）"));
		unlinkSync(path);
		cardCache.delete(path);
		previewCache.delete(path);
		// 会话文件被删后，触发记忆同步（子项目指纹变动，更新复盘）
		},
	async readSessionFile(path) {
		await assertListedSession(path);
		return readFileSync(path, "utf8");
	},
	// 全文搜索（借鉴 ST：搜会话内容而非只搜标题）；只搜 user/assistant 正文，注入素材不算命中
	async searchSessions(q) {
		const needle = q.trim().toLowerCase();
		if (!needle) return [];
		const out: Array<{
			path: string;
			name?: string;
			firstMessage: string;
			modified: number;
			messageCount: number;
			snippet: string;
			current: boolean;
		}> = [];
		for (const s of await sessionInfos()) {
			try {
				if (statSync(s.path).size > 20 * 1024 * 1024) continue; // 异常大文件跳过
				let snippet = "";
				for (const line of readFileSync(s.path, "utf8").split(/\r?\n/)) {
					if (!line.toLowerCase().includes(needle)) continue;
					try {
						const t = entryMsgText(JSON.parse(line));
						if (!t) continue;
						const flat = t.replace(/\s+/g, " ");
						const idx = flat.toLowerCase().indexOf(needle);
						if (idx < 0) continue;
						const start = Math.max(0, idx - 40);
						snippet = `${start > 0 ? "…" : ""}${flat.slice(start, idx + needle.length + 60)}…`;
						break;
					} catch {
						// 非 JSON 行跳过
					}
				}
				if (snippet) {
					out.push({
						path: s.path,
						...(s.name ? { name: s.name } : {}),
						firstMessage: s.firstMessage,
						modified: s.modified,
						messageCount: s.messageCount,
						snippet,
						current: s.current,
					});
				}
				if (out.length >= 20) break;
			} catch {
				// 单个会话读取失败不影响其余
			}
		}
		return out;
	},
	notify: (level, text) => broadcast({ type: "notify", level, text }),
	async ttsSpeak(text, caption) {
		const cfg = loadTtsConfig();
		if (!cfg) throw new Error(ttsConfigHint());
		const { buffer, ext } = await synthesizeSpeech(cfg, text);
		const saved = saveAudioBuffer(cwd, buffer, ext);
		const cap = (caption ?? text).trim().slice(0, 80);
		// 写入会话树为可展示 custom（刷新可回放）；短标记进 LLM 上下文可接受
		session.sessionManager.appendMessage({
			role: "custom",
			customType: "rp-audio",
			content: cap ? `〔配音〕${cap}` : "〔配音〕", // i18n-ignore：短标记进模型上下文，送模文案不翻
			display: true,
			details: { rpAudio: { src: saved.src, ...(cap ? { caption: cap } : {}) } },
			timestamp: Date.now(),
		} as never);
		const wireMsg = {
			channel: "audio" as const,
			text: cap,
			src: saved.src,
		};
		broadcast({ type: "message", message: wireMsg });
		return { src: saved.src, bytes: saved.bytes };
	},
	updateCheckNow: () => runUpdateCheck(true),
	updateDownload: (mirror) => startUpdateDownload(mirror),
	updateDiscard: () => {
		discardPendingUpdate(cwd);
		updateState = { phase: "none", currentVersion: APP_VERSION };
		pushUpdate();
	},
	updateRestart: () => {
		// 启动脚本循环重拉（LIYUAN_SUPERVISED=1 时 exit 87 = 请求重启）；
		// 直跑 node 的开发场景没有监护，退了就是退了（下次手动启动时应用）。
		console.log("[liyuan] 收到重启应用更新请求，退出进程…"); // i18n-ignore：终端日志
		setTimeout(() => process.exit(87), 300);
	},
	/** 向量记忆：绑定当前角色卡 + 当前对话会话 */
	memoryScope: () => memoryScopeFor(),
	// 预设声明与场记共用旁路模型选择；未配置旁路时才跟随剧情模型。
	runSideText: (systemPrompt, userText, opts) =>
		sideTextOnce((sideEntryOf()?.model ?? session.model) as StageModelLike | undefined, systemPrompt, userText, {
			maxTokens: opts?.maxTokens,
			reasoning: opts?.reasoning ?? "off",
			signal: opts?.signal,
		}),
	invokeScriptApi: (body) =>
		scriptApi.invoke({
			action: String(body.action ?? ""),
			params: body.params && typeof body.params === "object" ? (body.params as Record<string, unknown>) : body,
			target: body.target && typeof body.target === "object" ? (body.target as never) : undefined,
			scriptId: typeof body.scriptId === "string" ? body.scriptId : undefined,
			requestId: typeof body.requestId === "string" ? body.requestId : undefined,
		}),
	async syncWorkspaceGreeting(workspaceId: string) {
		const ws = resolveWorkspace(cwd, workspaceId);
		if (!ws) return;
		const freshMeta = readWorkspaceMeta(ws.dir) ?? ws.meta;
		const configPath = resolveConfigPath(cwd);
		try {
			const disk = existsSync(configPath)
				? (JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>)
				: {};
			disk.greetingIndex = freshMeta.greetingIndex ?? 0;
			writeFileSync(configPath, `${JSON.stringify(disk, null, "\t")}\n`, "utf8");
		} catch {
			/* ignore */
		}
		const active = activeWorkspace();
		if (!active || active.id !== ws.id || isGlobalSessionActive()) {
			refreshNamesFromConfig();
			resyncAll();
			return;
		}
		const sm = session.sessionManager;
		const branch = sm.getBranch() as unknown as Array<Record<string, unknown>>;
		const hasUser = branch.some((e) => {
			if (e.type !== "message") return false;
			const msg = e.message as { role?: string; content?: unknown } | undefined;
			if (msg?.role !== "user") return false;
			return !isBackstageText(extractEntryText(msg.content));
		});
		const existingStory = listStoryFiles(storyDirectory(ws.dir));
		const hasNonGreetingStory = existingStory.some((f) => f.name !== STORY_GREETING_FILE);
		if (hasUser || hasNonGreetingStory) {
			refreshNamesFromConfig();
			resyncAll();
			return;
		}
		const cfg = loadConfig(cwd);
		const wsData = readWorkspaceCardData(ws.dir);
		const picked = resolveGreetingSelection(
			wsData.card,
			{ ...cfg, userName: names.userName || cfg.userName },
			freshMeta,
		);
		const isAgentMode = stage ? stage.mode === "agent" : chatModeOfSessionDir(sm.getSessionDir?.()) === "agent";
		if (isAgentMode) {
			if (picked) {
				try {
					writeStoryGreetingFile(ws.dir, picked.text, {
						overwriteExisting: true,
						commitMessage: t("切换开场白 {i}/{n}", { i: picked.index + 1, n: picked.total }),
					});
				} catch {
					/* ignore */
				}
			}
			resyncAll();
			return;
		}
		await stage?.cancelScribe();
		const greets = branch.filter(isGreetingTreeEntry);
		if (greets.length > 0) {
			const first = greets[0];
			const parentId = (first.parentId as string | null) ?? null;
			if (parentId) {
				const result = await session.navigateTree(parentId, { summarize: false });
				if (result.cancelled) return;
			} else {
				session.setLeaf(null);
			}
		}
		if (picked) {
			try {
				writeStoryGreetingFile(ws.dir, picked.text, {
					overwriteExisting: true,
					commitMessage: t("切换开场白 {i}/{n}", { i: picked.index + 1, n: picked.total }),
				});
			} catch {
				/* ignore */
			}
			await session.sendCustomMessage({
				customType: "rp-greeting",
				content: picked.text,
				display: true,
				details: {
					rpGreeting: {
						index: picked.index,
						total: picked.total,
						fullIndex: picked.fullIndex,
					},
				},
			});
		}
		resyncAll();
	},
};

/**
 * 预设装载态同步（rest.ts syncPresetTranslation）：装载即转译、改开关即转译、卸载即剥净。
 * 失败只通知不抛出——配置刷新不能因为旁路模型断供而卡死；产物有变/首次声明才提示。
 */
let presetSyncChain: Promise<PresetSyncResult | undefined> = Promise.resolve(undefined);
const syncPresetNow = (reprocess = false): Promise<PresetSyncResult | undefined> => {
	presetSyncChain = presetSyncChain.then(async () => {
		try {
			const cur = sideEntryOf()?.model ?? restHost.listModels().current;
			const { preset: r, lore } = await syncCardFiles(
				cwd,
				{
					runSideText: restHost.runSideText,
					modelLabel: cur ? `${cur.provider}/${cur.id}` : undefined,
				},
				{ reprocess },
			);
			if (lore.state === "written") {
				broadcast({ type: "notify", level: "info", text: t("卡档案已同步世界书常驻条目：{n} 条", { n: lore.entries }) });
			}
			if (r.state === "stripped") {
				broadcast({ type: "notify", level: "info", text: t("卡文件里残留的旧（预设）条目已移除") });
			}
			return r;
		} catch (err) {
			broadcast({
				type: "notify",
				level: "error",
				text: t("预设同步失败：{msg}", { msg: err instanceof Error ? err.message : String(err) }),
			});
			return undefined;
		}
	});
	return presetSyncChain;
};

// 启动时：liyuan.agent.json → models.json，重绑模型 + 应用思考档（配置 → 当前生效）
try {
	const loaded = loadAgentConfig(cwd);
	if (loaded.exists && Object.keys(loaded.config.providers).length > 0) {
		const cfg = normalizeAgentConfig(loaded.config);
		syncAgentConfigToRuntime(cwd, getAgentDir(), cfg);
		await session.modelRuntime.refresh({ allowNetwork: false });
		const cur = session.model;
		if (cur) {
			const next = session.modelRuntime.getModel(cur.provider, cur.id);
			if (next) {
				if (cur.provider === next.provider && cur.id === next.id) {
					session.agent.state.model = next;
				} else {
					await session.setModel(next);
				}
			}
			const p = cfg.providers[cur.provider];
			const entry = Array.isArray(p?.models) ? p.models.find((m) => String(m.id) === cur.id) : undefined;
			const per =
				typeof entry?.thinkingLevel === "string" && entry.thinkingLevel.trim()
					? entry.thinkingLevel.trim()
					: "";
			const def =
				typeof cfg.defaultThinkingLevel === "string" && cfg.defaultThinkingLevel.trim()
					? cfg.defaultThinkingLevel.trim()
					: "";
			const think = per || def;
			if (think) {
				try {
					session.setThinkingLevel(think as never);
				} catch {
					/* 档位名不支持时忽略 */
				}
			}
		}
		console.log("[liyuan] 已从 liyuan.agent.json 同步 models.json 与思考档"); // i18n-ignore：终端日志
	}
} catch (err) {
	console.error(`[liyuan] 启动同步 agent 配置失败：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：终端日志
}

// ---------- HTTP：REST /api/* + 托管 web/dist（存在时）+ 健康检查 ----------

// 桌面版（或显式指定 LIYUAN_PRODUCT_ROOT）：优先服务随包产品根 web/dist，避免数据根误留旧源码 web/dist 遮蔽新版前端
const distDir =
	(IS_DESKTOP || Boolean(process.env.LIYUAN_PRODUCT_ROOT)) && existsSync(join(productRoot, "web", "dist"))
		? join(productRoot, "web", "dist")
		: existsSync(join(cwd, "web", "dist"))
			? join(cwd, "web", "dist")
			: join(productRoot, "web", "dist");
const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".avif": "image/avif",
	".ico": "image/x-icon",
	".webmanifest": "application/manifest+json",
	".manifest": "application/manifest+json",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
	".m4a": "audio/mp4",
	".webm": "video/webm",
	".aac": "audio/aac",
	".flac": "audio/flac",
	".mp4": "video/mp4",
	".m4v": "video/mp4",
	".mov": "video/quicktime",
	".mkv": "video/x-matroska",
	".ogv": "video/ogg",
	".woff2": "font/woff2",
	".map": "application/json",
};

/**
 * 可压缩的文本类型（图片/字体/音视频本身已是压缩格式，再压只烧 CPU）。
 * 首屏那两个大件就在这里：index.js 557KB→175KB、index.css 111KB→20KB。
 */
const COMPRESSIBLE_EXT = new Set([".html", ".js", ".css", ".svg", ".json", ".webmanifest", ".manifest", ".map", ".txt"]);

// ---------- 访问密码闸门（src/access.ts；设置面板「访问密码」区管理） ----------

let accessData: AccessData | null = loadAccess(cwd);
let accessFails = 0; // 连续失败计数：≥5 次后每次登录尝试强制延迟

function requestAuthed(req: IncomingMessage): boolean {
	if (!accessData) return true;
	return verifyToken(accessData, parseCookies(req.headers.cookie)[ACCESS_COOKIE]);
}

/** 需过闸的路径：业务 API 与用户数据托管；静态前端壳放行（登录页就在壳里） */
function accessGuarded(url: string): boolean {
	if (url.startsWith("/api/")) return !url.startsWith("/api/access/");
	return url.startsWith("/media/") || url.startsWith("/audio/") || url.startsWith("/uploads/");
}

function setAccessCookie(res: ServerResponse, token: string | null): void {
	const base = `${ACCESS_COOKIE}=${token ?? ""}; Path=/; HttpOnly; SameSite=Strict`;
	res.setHeader("set-cookie", token ? `${base}; Max-Age=31536000` : `${base}; Max-Age=0`);
}

function readJsonBody(req: IncomingMessage, maxBytes = 65536): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let tooBig = false;
		req.on("data", (c: Buffer) => {
			if (tooBig) return;
			size += c.length;
			if (size > maxBytes) {
				tooBig = true;
				req.resume();
				reject(new Error(t("body 过大")));
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => {
			if (tooBig) return;
			try {
				resolve(chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {});
			} catch (e) {
				reject(e as Error);
			}
		});
		req.on("error", reject);
	});
}

async function handleAccessApi(req: IncomingMessage, res: ServerResponse, url: string): Promise<void> {
	const json = (code: number, body: unknown, token?: string | null) => {
		if (token !== undefined) setAccessCookie(res, token);
		res.writeHead(code, { "content-type": "application/json" });
		res.end(JSON.stringify(body));
	};
	try {
		if (req.method === "GET" && url === "/api/access/status") {
			json(200, { required: !!accessData, ok: requestAuthed(req), uiLanguage: loadConfig(cwd).uiLanguage ?? null });
			return;
		}
		if (req.method === "POST" && url === "/api/access/login") {
			if (!accessData) {
				json(400, { error: t("未设置访问密码") });
				return;
			}
			if (accessFails >= 5) await new Promise((r) => setTimeout(r, 1500)); // 暴力尝试限速
			const body = await readJsonBody(req);
			if (typeof body.password === "string" && verifyPassword(accessData, body.password)) {
				accessFails = 0;
				json(200, { ok: true }, issueToken(cwd, accessData));
			} else {
				accessFails++;
				json(401, { error: t("密码不正确") });
			}
			return;
		}
		if (req.method === "POST" && url === "/api/access/set") {
			const body = await readJsonBody(req);
			// 已有密码时，任何变更（改/关）都必须先验旧密码
			if (accessData && (typeof body.oldPassword !== "string" || !verifyPassword(accessData, body.oldPassword))) {
				json(403, { error: t("当前密码不正确") });
				return;
			}
			const next = typeof body.newPassword === "string" ? body.newPassword : "";
			if (!next) {
				clearPassword(cwd);
				accessData = null;
				json(200, { required: false }, null);
				return;
			}
			if (next.length < 4) {
				json(400, { error: t("密码至少 4 位") });
				return;
			}
			const r = setPassword(cwd, next);
			accessData = r.data;
			accessFails = 0;
			json(200, { required: true }, r.token); // 旧 token 全部失效；当前设备用新 token 续座
			return;
		}
		if (req.method === "POST" && url === "/api/access/logout") {
			if (accessData) revokeToken(cwd, accessData, parseCookies(req.headers.cookie)[ACCESS_COOKIE]);
			json(200, { ok: true }, null);
			return;
		}
		json(404, { error: "unknown access endpoint" });
	} catch (e) {
		json(400, { error: (e as Error).message });
	}
}

const httpServer = createServer((req, res) => {
	void (async () => {
		const urlPath = (req.url ?? "/").split("?")[0];
		if (urlPath.startsWith("/api/access/")) {
			await handleAccessApi(req, res, urlPath);
			return;
		}
		if (accessGuarded(urlPath) && !requestAuthed(req)) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: t("需要登录") }));
			return;
		}
		if (await handleApiRequest(req, res, restHost)) return;
		const url = (req.url ?? "/").split("?")[0];
		if (url === "/healthz") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, sessionId: session.sessionId, char: names.charName }));
			return;
		}
		// 图片通道媒体托管（show_image → .liyuan-media/）
		if (url.startsWith("/media/")) {
			const mediaDir = resolve(dir(cwd, "media"));
			const rel = normalize(url.slice("/media/".length)).replace(/^([/\\.])+/, "");
			const file = resolve(mediaDir, rel);
			if (insidePath(mediaDir, file) && existsSync(file) && statSync(file).isFile()) {
				res.writeHead(200, {
					"content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
					"cache-control": "public, max-age=31536000, immutable", // 内容寻址文件名，可永久缓存
					"content-security-policy": "default-src 'none'",
					"x-content-type-options": "nosniff",
				});
				res.end(readFileSync(file));
			} else {
				res.writeHead(404);
				res.end();
			}
			return;
		}
		// 音频通道（show_audio / tts → .liyuan-audio/）
		if (url.startsWith("/audio/")) {
			const audioDir = resolve(dir(cwd, "audio"));
			const rel = normalize(url.slice("/audio/".length)).replace(/^([/\\.])+/, "");
			const file = resolve(audioDir, rel);
			if (insidePath(audioDir, file) && existsSync(file) && statSync(file).isFile()) {
				res.writeHead(200, {
					"content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
					"cache-control": "public, max-age=31536000, immutable",
					"content-security-policy": "default-src 'none'",
					"x-content-type-options": "nosniff",
				});
				res.end(readFileSync(file));
			} else {
				res.writeHead(404);
				res.end();
			}
			return;
		}
		// 上传区托管（.liyuan-uploads/）
		if (url.startsWith("/uploads/")) {
			const upDir = resolve(dir(cwd, "uploads"));
			let rel = "";
			try {
				rel = normalize(decodeURIComponent(url.slice("/uploads/".length))).replace(/^([/\\.])+/, "");
			} catch {
				// 畸形百分号编码：按 404 处理
			}
			const file = rel ? resolve(upDir, rel) : "";
			if (file && insidePath(upDir, file) && existsSync(file) && statSync(file).isFile()) {
				res.writeHead(200, {
					"content-type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
					"cache-control": "public, max-age=86400",
					"content-security-policy": "default-src 'none'",
					"x-content-type-options": "nosniff",
				});
				res.end(readFileSync(file));
			} else {
				res.writeHead(404);
				res.end();
			}
			return;
		}
		if (!existsSync(distDir)) {
			res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
			res.end(t("梨园 server 运行中。前端尚未构建：开发用 `npm --prefix web run dev`，或 `npm --prefix web run build` 后刷新本页。WS 端点：/ws"));
			return;
		}
		// 静态文件（含 SPA 回退），insidePath 防目录穿越与兄弟前缀绕过
		const distAbs = resolve(distDir);
		const rel = normalize(url === "/" ? "/index.html" : url).replace(/^([/\\])+/, "");
		let file = resolve(distAbs, rel);
		if (!insidePath(distAbs, file) || !existsSync(file)) file = join(distAbs, "index.html");
		try {
			const body = readFileSync(file);
			const ext = extname(file).toLowerCase();
			const headers: Record<string, string> = {
				"content-type": MIME[ext] ?? "application/octet-stream",
			};
			// 品牌图 / 壳资源：可缓存（SW 会再管一层）
			if (
				ext === ".png" ||
				ext === ".webmanifest" ||
				ext === ".js" ||
				ext === ".css" ||
				ext === ".woff2" ||
				file.endsWith(`${"sw.js"}`) ||
				file.endsWith("site.webmanifest")
			) {
				const name = file.replace(/\\/g, "/");
				if (name.includes("/assets/")) {
					headers["cache-control"] = "public, max-age=31536000, immutable";
				} else if (name.endsWith("/sw.js")) {
					headers["cache-control"] = "no-cache";
				} else {
					headers["cache-control"] = "public, max-age=86400";
				}
			}
			// HTML 必须每次向服务器验证：无此头时手机浏览器启发式缓存旧壳，
			// 旧壳引用已删除的 hashed 资源 → 更新「刷新也不生效」甚至白屏
			if (ext === ".html") {
				headers["cache-control"] = "no-cache";
			}
			if (COMPRESSIBLE_EXT.has(ext)) {
				writeMaybeGzip(res, 200, body, headers);
			} else {
				res.writeHead(200, headers);
				res.end(body);
			}
		} catch {
			res.writeHead(404);
			res.end();
		}
	})().catch((err) => {
		if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
	});
});

// ---------- WS 端点 ----------

const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

// ---------- 台上领域逻辑（生成/工具循环归 pi，RP 扩展负责装配与收尾） ----------

/** 轮末安全交接执行器：等待流式彻底收口后按序执行内部模型排期的容器切换/回滚动作 */
const flushDeferredHostActions = async (): Promise<void> => {
	if (flushingDeferred || deferredHostActions.length === 0) return;
	// 若仍在流式中，延迟一个 tick 再检（由 onTurnEnd/afterAuthoringTurn 再次兜底）
	if (stage?.isStreaming || session?.isStreaming) return;
	flushingDeferred = true;
	try {
		while (deferredHostActions.length > 0) {
			const item = deferredHostActions.shift()!;
			try {
				await item.run();
				broadcast({ type: "notify", level: "info", text: t("轮末已执行项目控制操作：{action}", { action: item.label }) });
			} catch (err) {
				broadcast({
					type: "notify",
					level: "error",
					text: t("轮末执行项目控制操作失败（{action}）：{error}", {
						action: item.label,
						error: err instanceof Error ? err.message : String(err),
					}),
				});
			}
		}
	} finally {
		flushingDeferred = false;
	}
};

/** 进程内控制总线补充宿主能力（覆盖 WS 独有动作、访问密码与阻塞式 MCP 同步） */
const controlExtraHost: ControlExtraHost = {
	getStatusSnapshot() {
		const cfg = loadConfig(cwd);
		const inGlobal = isGlobalSessionActive();
		const ws = inGlobal ? null : activeWorkspace();
		const chatDir = storyChatDir();
		const storyCount = chatDir ? listStoryFiles(storyDirectory(chatDir)).length : 0;
		return {
			sessionScope: inGlobal ? "global" : "workspace",
			...(inGlobal ? { scratchDir: globalWorkspaceDir(cwd) } : {}),
			workspace: ws
				? {
						id: ws.id,
						name: ws.meta.name,
						dir: ws.dir,
						mode: ws.meta.mode,
						lastMode: ws.meta.lastMode,
						constantLoreMode: ws.meta.constantLoreMode ?? "auto",
						skinEnabled: ws.meta.skinEnabled !== false,
						greetingIndex: ws.meta.greetingIndex ?? 0,
						greeting: ws.meta.greeting !== false,
					}
				: null,
			card: inGlobal ? null : cfg.card,
			charName: inGlobal ? t("梨园助手") : names.charName,
			userName: names.userName,
			mode: stage?.mode ?? "roleplay",
			sessionId: session.sessionId,
			sessionFile: session.sessionManager.getSessionFile?.() ?? null,
			model: currentModelInfo(),
			sideModel: cfg.sideModel ? `${cfg.sideModel.provider}/${cfg.sideModel.entry}` : null,
			writerModel: cfg.writerModel ? `${cfg.writerModel.provider}/${cfg.writerModel.entry}` : null,
			actorModel: cfg.actorModel ? `${cfg.actorModel.provider}/${cfg.actorModel.entry}` : null,
			storyCount,
			novelDelayGuard: cfg.novelDelayGuard !== false,
			rpDelayGuard: cfg.rpDelayGuard !== false,
			stats: safeStats(),
			directorNote: inGlobal ? "" : pendingDirectorNote,
		};
	},
	getStateSnapshot() {
		const st = currentState();
		return { state: st, formatted: formatState(st) };
	},
	async createSession(opts) {
		await stage?.waitForScribe();
		const ws = activeWorkspace();
		if (opts?.mode && ws && (stage?.mode ?? "roleplay") !== opts.mode) {
			await switchConversationMode(opts.mode);
		}
		const curChatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir());
		if (curChatDir && isV3WorkspaceDir(curChatDir) && stage?.mode !== "agent") {
			resetV3RoleplayWorkspaceForNewSession(curChatDir);
		}
		await runtime.newSession();
		if (opts?.name) {
			try {
				session.sessionManager.appendSessionInfo(opts.name);
				session.sessionManager.flush();
			} catch {
				/* ignore */
			}
		}
		resyncAll();
		broadcast(await listSessions());
		return { sessionId: session.sessionId, sessionFile: session.sessionManager.getSessionFile?.() ?? null, mode: stage?.mode ?? "roleplay" };
	},
	async openSession(target) {
		await stage?.waitForScribe();
		const all = await sessionInfos();
		let hit = target.path ? all.find((s) => resolve(s.path) === resolve(target.path!)) : undefined;
		if (!hit && typeof target.index === "number" && Number.isInteger(target.index) && target.index >= 1 && target.index <= all.length) {
			hit = all[target.index - 1];
		}
		if (!hit && target.id) {
			hit = all.find((s) => s.id === target.id || s.id.startsWith(target.id!));
		}
		if (!hit) throw new Error(t("未找到指定会话"));
		await openSessionFileSafe(hit.path, dirname(hit.path));
		if (chatModeOfSessionDir(dirname(hit.path)) !== "agent") {
			syncRoleplayBranchToWorkspaceStore();
		}
		resyncAll();
		broadcast(await listSessions());
		return { sessionId: session.sessionId, path: hit.path, mode: stage?.mode ?? "roleplay" };
	},
	accessStatus() {
		return { enabled: Boolean(accessData) };
	},
	setAccessPassword(password) {
		if (!password) {
			clearPassword(cwd);
			accessData = null;
		} else {
			const next = String(password).trim();
			if (next.length < 4) throw new Error(t("密码至少 4 位"));
			accessData = setPassword(cwd, next).data;
		}
		return { enabled: Boolean(accessData) };
	},
	async syncMcpNow() {
		const hub = getMcpHub(cwd);
		const fromTree = mcpEnabledFromBranch(session.sessionManager.getBranch() as unknown[], RP_MCP_TYPE);
		const want = fromTree ?? defaultSessionEnabledIds(cwd);
		const statuses = await hub.sync(want);
		return {
			enabled: want,
			statuses: statuses.map((s) => ({ id: s.id, enabled: s.enabled, status: s.status, error: s.error })),
			tools: hub.listActiveTools().map((tl) => tl.qualifiedName),
		};
	},
	enqueueDeferredAction(label, run) {
		deferredHostActions.push({ label, run });
	},
};

stage = new StageEngine({
	cwd,
	getSession: () => session as never,
	getModel: () => session.model as never,
	getAuth: async (m) => {
		const result = await session.modelRuntime.getAuth(m as never);
		if (!result) throw new Error(t("模型 {model} 没有可用鉴权", { model: `${m.provider}/${m.id}` }));
		return result.auth;
	},
	// 旁路条目（场记/压缩用）、执笔条目（story_compose 用）与演员条目（stage_perform 用）：唯一主人定义见 bindSession 前
	getSideEntry: sideEntryOf,
	getWriterEntry: writerEntryOf,
	getActorEntry: actorEntryOf,
	getThinking: () => session.thinkingLevel,
	// 场记落盘 → fs.watch 自动广播 state 帧（与扩展/REST 写路径同一条）
	getStateFile: (sessionId) => stateFileOf(sessionId),
	getCurrentState: () => currentState(),
	applyStatePatch: async (patch) => {
		await stage?.waitForScribe();
		return applyHostStatePatch(patch);
	},
	// memory_search 工具：剧情库 + 外部资料库合并取前 6
	// V3 工作区向量严格同步自当前 story/*.md（不带 nodeId），扮演/写作/@助手全共享；老布局继续按 branchNodeIds 隔离。
	searchMemory: async (sessionId, query) => {
		const scope = memoryScopeFor(sessionId);
		if (scope.chatDir && isV3WorkspaceDir(scope.chatDir)) {
			const key = resolve(scope.chatDir);
			const inflight = vectorSyncQueues.get(key);
			if (inflight) await inflight.catch(() => {});
			if (!readVectorSyncIndex(scope.chatDir)) {
				await runWorkspaceVectorSyncSerialized(scope.chatDir);
			}
			return memorySearchReport(cwd, scope, query, undefined);
		}
		return memorySearchReport(cwd, scope, query, branchNodeIds());
	},
	// 面板读写（M-D5 / V3）：V3 工作区落 <ws>/panels/*.{html,svg,md}，旧卡沿用 panels.json
	loadPanels: (sessionId) => {
		const panels = loadActivePanelsMap(sessionId);
		const result: Record<string, { name: string; kind: "markdown" | "svg" | "html"; content: string; archived?: boolean; file?: string }> = {};
		for (const [k, v] of Object.entries(panels)) {
			result[k] = { name: v.name, kind: v.kind, content: v.content, archived: v.archived, ...(v.file ? { file: v.file } : {}) };
		}
		return result;
	},
	writePanel: (sessionId, input) => {
		const ws = activeWorkspace();
		const file = panelsFileOf(sessionId);
		if (ws) {
			const r = writeWorkspacePanel(ws.dir, input, { legacyPanelsFile: file });
			if (r.ok) broadcast({ type: "panels", panels: currentPanels() });
			return r;
		}
		const panels = loadPanels(file);
		const r = writePanel(panels, input);
		if (r.ok) { savePanels(file, r.panels); broadcast({ type: "panels", panels: currentPanels() }); }
		return r;
	},
	closePanel: (sessionId, name) => {
		const ws = activeWorkspace();
		const file = panelsFileOf(sessionId);
		if (ws) {
			const r = closeWorkspacePanel(ws.dir, name, { legacyPanelsFile: file });
			if (r.ok) broadcast({ type: "panels", panels: currentPanels() });
			return r;
		}
		const panels = loadPanels(file);
		const r = closePanelInMap(panels, name);
		if (r.ok) { savePanels(file, r.panels); broadcast({ type: "panels", panels: currentPanels() }); }
		return r;
	},
	// worldline_list 工具：树形视图摊平成存档表（工具面要表不要树）。
	// 只给读——存档点必须钉在封笔之后，台上没有那个执行位（见 src/tools/worldline.ts 文件头）。
	loadWorldline: () => flattenWorldlineSaves(restHost.worldlineView()),
	// worldline_store（M-D7）：引擎在**场记之后**调这里，此刻叶＝刚落的 assistant 条目，
	// rp-state 也刚写完——回退到此点账本/面板才对得齐（扩展的 /store 要自己先补两份快照，
	// 这里不用）。分线与否交给 planNewSave 按当下树形算，模型说了不算。
	storeSave: (_sessionId, name) => {
		const sm = session.sessionManager;
		const meta = loadWorldlineMeta(worldlineFileOf());
		const entries: TreeEntryLite[] = sm.getEntries().map((e) => ({
			id: e.id,
			parentId: e.parentId,
			type: e.type,
			...("customType" in e && typeof (e as { customType?: string }).customType === "string"
				? { customType: (e as { customType: string }).customType }
				: {}),
			...("data" in e ? { data: (e as { data?: unknown }).data } : {}),
			...(typeof e.timestamp === "string" ? { timestamp: e.timestamp } : {}),
		}));
		const leafId = sm.getLeafId();
		if (!leafId) return null;
		const saves = extractSaves(entries, meta);
		const { ancestorsOf, branchIdsFromLeaf } = buildAncestryIndex(entries);
		const branchIds = branchIdsFromLeaf(leafId);
		const data = planNewSave({
			name,
			prevOnBranch: latestSaveOnBranch(saves, branchIds),
			branchEntryIds: branchIds,
			allSaves: saves,
			ancestorsOf,
		});
		sm.appendCustomEntry(RP_SAVE_TYPE, data);
		broadcast({ type: "notify", level: "info", text: t("已存档「{name}」（{worldline}）", { name: data.name, worldline: data.worldlineName }) });
		return { id: data.id, name: data.name, worldlineName: data.worldlineName };
	},
	// MCP 外设（8/06 重接）：009e22e 换引擎时 MCP 只留在扩展路径（pi.registerTool）+
	// 已删除的 director.ts，台上从此看不见——hub 连得上，模型无工具可用。此处补上注入。
	//
	// 启用集**自己从会话树读**，不问扩展要（jiti 二象性：扩展的 sessionMcpEnabled 闭包
	// 变量在 server 侧不可见）。树上的 rp-mcp 快照是唯一可靠信源，且天然随 rewind/fork 走。
	// 无快照（新会话尚未 /mcpsync，或扩展未装载）→ 回落项目 defaults，自愈不依赖扩展。
	mcp: {
		listTools: () => {
			const hub = getMcpHub(cwd);
			const fromTree = mcpEnabledFromBranch(session.sessionManager.getBranch() as unknown[], RP_MCP_TYPE);
			const want = fromTree ?? defaultSessionEnabledIds(cwd);
			// hub 的启用集与树不一致时对账一次（后台连接，本拍用当前已连上的）。
			// 不 await：装配不能被 MCP 握手拖慢；连上后的下一拍即可见。
			const current = hub.getSessionEnabled();
			if (want.join("|") !== current.join("|")) {
				void hub.sync(want).catch(() => {
					// 连不上不该拖垮叙事：本拍就当没有 MCP 工具
				});
			}
			return hub.listActiveTools();
		},
		callTool: (serverId, toolName, args, signal) => getMcpHub(cwd).callTool(serverId, toolName, args, signal),
	},
	// P7 剧情/协作决策门禁（ask 工具，支持多题与单/多选）：复用选择卡通道——
	// 弹卡 → 用户作答（单/多选/自由输入）回喂模型；停止 → 本回合收束，笔还给用户。
	askUser: (question, options, signal, source, askRequest) =>
		cli
			? cli.askStructured(question, options, signal, { source, questions: askRequest?.questions })
			: askChoiceOutcome(question, options, undefined, signal, askRequest?.questions),
	// 截图（agent 模式）：仅 Web 模式挂载；无浏览器 CLI 下直接不暴露必失败的 screenshot 工具。
	...(cliMode
		? {}
		: {
				screenshot: async (file: string | undefined, signal?: AbortSignal, target?: "story" | "chat") => {
					const report = await screenshots.run({ id: screenshots.nextId(), ...(file ? { file } : {}), ...(target ? { target } : {}) });
					if (signal?.aborted) return null;
					return report && report.png ? { png: report.png, width: report.width, height: report.height } : null;
				},
			}),
	// 全项目受控总线（仅挂载给写作 agent，扮演主模型绝不挂载）
	projectControl: {
		discover: (query, group) => ({
			endpoints: discoverControlCatalog(query, group),
			hint: "Use action='call' with method, path, and optional body. Sensitive keys are redacted automatically.",
		}),
		call: async ({ method, path, body, signal, source }) => {
			const risk = classifyControlRisk(method, path, body);
			const cfg = loadConfig(cwd);
			const autoApproved = cfg.turboMode === true || cliArgs.yes || sessionAllowHighRiskControl;
			if (risk === "high" && !autoApproved) {
				const q = t("模型请求执行高风险项目控制操作：{method} {path}，是否允许？", { method, path });
				const optOnce = t("允许本次");
				const optSession = t("本会话允许全部高风险项目控制");
				const ans = cli
					? await cli.ask(q, [optOnce, optSession], signal, { source })
					: await askChoice(q, [optOnce, optSession], undefined, signal);
				if (!ans) {
					return { ok: false, status: 403, body: { error: t("用户拒绝了高风险项目控制操作：{method} {path}", { method, path }) } };
				}
				if (ans === optSession) {
					sessionAllowHighRiskControl = true;
				} else if (ans !== optOnce && !/^(y|yes|allow|允许|同意)/i.test(ans)) {
					return { ok: false, status: 403, body: { error: t("用户未批准该操作：{ans}", { ans }) } };
				}
			}
			const res = await dispatchInProcessApi({
				method,
				path,
				...(body !== undefined ? { body } : {}),
				host: restHost,
				extra: controlExtraHost,
				caller: "model",
				redactSecrets: true,
			});
			return { ok: res.ok, status: res.status, body: res.body, ...(res.deferred ? { deferred: true } : {}) };
		},
	},
	// 媒体交付（8/06 重接）：show_image/audio/video/html + tts。
	// 与 MCP 同源的断链——wire.ts 的消费端一直健在，缺的只是台上生产端。
	media: true,
	// TTS 需要服务端环境（LIYUAN_TTS_API_KEY / OPENAI_API_KEY）：每拍现查，
	// 用户中途配好 env 重启即生效；没配就不上清单（模型不会去试一个必然失败的工具）。
	ttsAvailable: () => loadTtsConfig() !== null,
	// M4 压缩归档：V3 工作区统一走串行队列按 story/*.md SHA 增量同步（防并发覆写与跨模式共享）；老布局保留整段归档
	archiveCompacted: async (sessionId, text) => {
		const scope = memoryScopeFor(sessionId);
		if (scope.chatDir && isV3WorkspaceDir(scope.chatDir)) {
			await runWorkspaceVectorSyncSerialized(scope.chatDir);
			return;
		}
		const r = await memoryArchiveCompacted(cwd, scope, text);
		if (r.archived) {
			broadcast({ type: "notify", level: "info", text: t("向量记忆：早期剧情已归档（{n} 段，可 memory_search 召回）", { n: r.chunks }) });
		}
	},
	// 卡工程宿主件（V3 核心角色卡工具 + card_create）：由写作 agent 模式消费
	authoring: {
		project: async (args) => {
			const action = typeof args.action === "string" ? args.action : "";
			if (action === "preview") return restHost.runCardPreview(args);
			const ws = activeWorkspace();
			if (!ws) {
				throw new Error(t("当前未装载 V3 角色卡工作区"));
			}
			if (action === "overview") {
				return buildWorkspaceOverview(cwd, ws.dir, {
					guide: typeof args.guide === "string" ? args.guide : undefined,
					section: typeof args.section === "string" ? args.section : undefined,
				});
			}
			if (action === "check") {
				return checkWorkspaceIntegrity(ws.dir);
			}
			throw new Error(t("不支持的卡诊断操作：{action}", { action }));
		},
		createCard: (input) => {
			const ws = createBlankWorkspace(cwd, {
				name: input.name,
				description: input.description,
				personality: input.personality,
				scenario: input.scenario,
				firstMes: input.firstMes,
				mesExample: input.mesExample,
				alternateGreetings: input.alternateGreetings,
			});
			return { name: ws.card.name, path: ws.dir };
		},
		listCards: () => {
			const wsList = listWorkspaces(cwd);
			const active = activeWorkspace();
			if (wsList.length > 0) {
				return {
					cards: wsList.map((w) => ({ path: `cards/${w.id}`, name: w.meta.name || w.card.name || w.id })),
					current: active ? `cards/${active.id}` : loadConfig(cwd).card,
				};
			}
			const legacy = listCardSpaces(cwd);
			return {
				cards: legacy.map((s) => ({ path: relative(cwd, s.cardFile).replace(/\\/g, "/"), name: s.folder })),
				current: loadConfig(cwd).card,
			};
		},
	},
	afterAuthoringTurn: async () => {
		await restHost.softRefreshConfig();
		const ws = activeWorkspace();
		if (ws) {
			invalidateWorkspaceRecapIfStale(ws.dir);
			scheduleWorkspaceVectorSync(ws.dir, 50);
			broadcastStoryCheckpoints();
		}
		await flushDeferredHostActions();
	},
	sideStreamFn: (model, context, options) => session.modelRuntime.streamSimple(model as never, context as never, options as never) as unknown as ReturnType<StageStreamFn>,
	events: {
		onTurnStart: () => {
			lastTurnError = undefined;
			pendingCliDraftText = undefined;
			cli?.emitEvent({ type: "turn_start" }, "");
			broadcast({ type: "agent", state: "start" });
		},
		onDelta: (kind, delta, draft, reset) => {
			if (reset && draft) cli?.emitEvent({ type: "draft_reset" });
			cli?.stream(draft ? "draft" : kind, delta);
			broadcast({ type: "delta", kind, delta, ...(draft ? { draft: true } : {}), ...(reset ? { reset: true } : {}) });
		},
		onDraftResync: (segments) => {
			if (cli && Array.isArray(segments) && segments.length > 0) {
				const text = segments.join("");
				cli.emitEvent({ type: "draft_resync", text }, text ? `[draft:revised]\n${text}` : undefined);
			}
			broadcast({ type: "draft_resync", segments });
		},
		onWorkspace: (workspace) => broadcast({ type: "draft_workspace", workspace: workspaceView(workspace), streaming: stage.isStreaming }),
		onReplyRevised: () => resyncAll(),
		onFrontAddonUpdated: () => resyncAll(),
		onStreamClear: () => broadcast({ type: "stream", state: "clear" }),
		onNotify: (level, text) => { broadcast({ type: "notify", level, text }); },
		onActivity: (detail) => {
			cli?.emitEvent({ type: "activity", detail }, `[activity] ${detail}`);
			broadcast({ type: "activity", activity: { kind: "note", name: "stage", detail } });
		},
		onToolStart: (toolName, args) => {
			const detail = toolStartDetail(toolName, args);
			const change = fileChangeOf(toolName, args);
			if (cli && (toolName === "draft_write" || toolName === "draft_append")) {
				const content = typeof args.content === "string" ? args.content : "";
				pendingCliDraftText = content || undefined;
				const ver = typeof args.version === "number" ? `v${args.version}, ` : "";
				cli.emitEvent({ type: "tool_start", tool: toolName, version: args.version, chars: content.length }, `[tool] ${toolName} (${ver}${content.length} chars)`);
			} else {
				const humanLine = detail ? `[tool] ${detail}` : `[tool] ${toolName} ${JSON.stringify(args)}`;
				cli?.emitEvent({ type: "tool_start", tool: toolName, args, ...(detail ? { detail } : {}) }, humanLine);
			}
			broadcast({ type: "activity", activity: { kind: "tool_start", name: toolName, detail, ...(change ? { change } : {}) } });
		},
		onToolEnd: (toolName, result, isError) => {
			const summary = summarizeToolResult(result);
			cli?.emitEvent(
				{ type: "tool_end", tool: toolName, isError: isError === true, summary: summary.slice(0, 500) },
				`[result] ${isError ? "✗ " : ""}${toolName} ${summary.slice(0, 300)}`,
			);
			if (cli && !isError && (toolName === "draft_write" || toolName === "draft_append") && pendingCliDraftText) {
				const text = pendingCliDraftText;
				pendingCliDraftText = undefined;
				cli.emitEvent({ type: "draft", tool: toolName, text }, `\n${text}\n`);
			} else if (toolName === "draft_write" || toolName === "draft_append") {
				pendingCliDraftText = undefined;
			}
			// 媒体交付工具在 CLI 下显式输出产物路径/详情，避免静默丢失
			if (cli && !isError && /^(show_image|show_audio|show_video|show_html|tts)$/.test(toolName) && result && typeof result === "object") {
				const details = (result as { details?: Record<string, unknown> }).details;
				if (details) {
					const src = details.src ?? details.path ?? details.file ?? details.title;
					cli.emitEvent({ type: "media", tool: toolName, details }, `[media] ${toolName}${src ? ` ${String(src)}` : ""}`);
				}
			}
			const resDetails =
				result && typeof result === "object"
					? (result as { details?: { askChoice?: WireActivity["choice"]; planSteps?: WireActivity["plan"] } }).details
					: undefined;
			const askChoiceRec = resDetails?.askChoice ?? undefined;
			const planRec = Array.isArray(resDetails?.planSteps) ? resDetails.planSteps : undefined;
			broadcast({
				type: "activity",
				activity: {
					kind: "tool_end",
					name: toolName,
					detail: summary,
					isError: isError === true,
					...(askChoiceRec ? { choice: askChoiceRec } : {}),
					...(planRec ? { plan: planRec } : {}),
				},
			});
		},
		onRetryStart: (attempt, maxAttempts, _delayMs, errorMessage) => {
			const rawReason = typeof errorMessage === "string" ? errorMessage.replace(/\s+/g, " ").trim() : "";
			const briefReason = rawReason.length > 140 ? `${rawReason.slice(0, 140)}…` : rawReason;
			const retryText = briefReason
				? t("模型请求失败（{reason}），自动重试 {attempt}/{max}…", {
						reason: briefReason,
						attempt,
						max: maxAttempts,
					})
				: t("模型请求失败，自动重试 {attempt}/{max}…", { attempt, max: maxAttempts });
			broadcast({ type: "activity", activity: { kind: "note", name: "retry", detail: retryText } });
			broadcast({ type: "notify", level: "warning", text: retryText });
		},
		/** 压缩起止（自动与手动同一条）：前端据此显示常驻「压缩中」条与完成提示，不解析 activity 字符串 */
		onCompaction: (e) => {
			cli?.emitEvent({ type: "compaction", ...e }, `[compaction] ${e.detail}`);
			broadcast({ type: "compaction", state: e.state, kind: e.kind, detail: e.detail, ...(e.ok !== undefined ? { ok: e.ok } : {}) });
		},
		onTurnEnd: (info) => {
			const endMode = info.mode ?? stage.mode;
			if (info.error) lastTurnError = info.error;
			cli?.emitEvent(
				{ type: "turn_end", mode: endMode, aborted: info.aborted === true, ...(info.error ? { error: info.error } : {}) },
				`[end] mode=${endMode}${info.aborted ? " aborted" : ""}${info.error ? ` error=${info.error}` : ""}`,
			);
			broadcast({ type: "agent", state: "end" });
			if (deferredHostActions.length > 0) {
				queueMicrotask(() => void flushDeferredHostActions());
			}
			// reroll/编辑输入后无产出（aborted 无落树 / error 无落树）：回退到 reroll 前的旧叶——
			// 不许留下「只有 user 没有回复」的空拍（8/05：reroll 链上停止，前版本全消失）。
			// 若已有截断处正文落树（info.entryId 存在），则保留新回复，不得回退抹除。
			if (rerollFallbackLeaf && !info.revisedEntryId && !info.entryId) {
				console.warn(
					`[liyuan] reroll fallback rollback leaf=${rerollFallbackLeaf} aborted=${info.aborted === true} restoredFiles=${rerollStashedFiles.length}`,
				); // i18n-ignore：诊断日志
				const sm = session.sessionManager;
				if (rerollStashedFiles.length > 0) {
					restoreStashedFiles(rerollStashedFiles);
				}
				if (sm.getLeafId() !== rerollFallbackLeaf) {
					try {
						session.setLeaf(rerollFallbackLeaf);
						syncRoleplayBranchToWorkspaceStore();
					} catch {
						// 回退失败不致命：保持当前状态
					}
				}
				if (stage?.mode !== "agent") {
					const fallbackChatDir = storyChatDir();
					if (fallbackChatDir && isV3WorkspaceDir(fallbackChatDir)) {
						if (rerollStashedFiles.length === 0) syncActiveSwipeBeatToStory();
						scheduleWorkspaceVectorSync(fallbackChatDir, 50);
					}
				}
			}
			rerollFallbackLeaf = null;
			rerollStashedFiles = [];
			if (pendingStageSoftRefresh) {
				pendingStageSoftRefresh = false;
				refreshNamesFromConfig();
				void session.prompt("/rprefresh").catch(() => {
					/* 后台补刷 /rprefresh 失败不阻断本轮收口 */
				});
			}
			resyncAll();
			const stats = safeStats();
			if (stats) broadcast({ type: "stats", stats });
			// 向量记忆入库：V3 工作区统一按 story/*.md 内容 SHA256 增量同步，彻底解耦扮演/写作会话树 nodeId
			const v3ChatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir?.());
			if (v3ChatDir && isV3WorkspaceDir(v3ChatDir)) {
				if (!info.error && !info.aborted) {
					scheduleWorkspaceVectorSync(v3ChatDir, 50);
				}
				return;
			}
			// 老布局保留原按会话分支入库逻辑
			// agent 模式：正文是文件，不是讨论——检查点里新增的文件逐个入库（修改/改名不入）
			if (info.mode === "agent") {
				if (!info.checkpoint?.added.length || info.aborted || !info.entryId) return;
				const agentNodeId = info.entryId;
				const agentBranchIds = branchNodeIds();
				void (async () => {
					for (const f of info.checkpoint!.added) {
						try {
							const mem = await onNarrativeTurnEnd(cwd, memoryScopeFor(), f.text, { nodeId: agentNodeId, branchIds: agentBranchIds });
							if (mem.error) broadcast({ type: "notify", level: "warning", text: t("向量记忆：{file} 入库失败 · {error}", { file: f.name, error: mem.error }) });
							else if (mem.stored) broadcast({ type: "notify", level: "info", text: t("向量记忆：{file} 已入剧情库", { file: f.name }) });
						} catch (e) {
							console.warn("[memory] story file ingest failed", e);
						}
					}
				})();
				return;
			}
			if (!info.entryId || info.error || info.aborted) return;
			// 树坐标在进异步块前同步取（同上：随后的重roll 会挪叶）。这条路径已有 info.entryId
			// 就是本拍的落树节点，直接用它当 nodeId 最准。
			const memNodeId = info.entryId;
			const memBranchIds = branchNodeIds();
			void (async () => {
				try {
					const msgs = branchMessages() as Array<{ role?: string; content?: unknown }>;
					let lastText = "";
					for (let i = msgs.length - 1; i >= 0; i--) {
						const m = msgs[i];
						if (m?.role !== "assistant" || messageMode(m) === "authoring") continue;
						const c = m.content;
						if (typeof c === "string") lastText = c;
						else if (Array.isArray(c)) {
							lastText = c
								.map((p) =>
									p && typeof p === "object" && (p as { type?: string }).type === "text"
										? String((p as { text?: string }).text ?? "")
										: "",
								)
								.join("");
						}
						if (lastText.trim()) break;
					}
					const mem = await onNarrativeTurnEnd(
						cwd,
						memoryScopeFor(),
						lastText,
						{ nodeId: memNodeId, branchIds: memBranchIds },
					);
					if (mem.error) {
						broadcast({ type: "notify", level: "warning", text: t("向量记忆：入库失败 · {error}", { error: mem.error }) });
					} else if (mem.stored) {
						const how = mem.merged ? t("合并入已有条目") : t("新开条目");
						broadcast({ type: "notify", level: "info", text: t("向量记忆：剧情库{how}（第 {n} 轮 · 当前对话）", { how, n: mem.counter }) });
					}
				} catch (e) {
					console.warn("[memory] auto ingest failed", e);
				}
			})();
		},
	},
});

/** 台上或旧循环任一在流式中（守卫共用） */
const storyStreaming = (): boolean => session.isStreaming || stage.isStreaming;

const scriptLoreHost = {
	write: (input: { title: string; keys: string[]; content: string; constant?: boolean; book?: string }) => {
		const config = loadConfig(cwd);
		const targetBook = input.book?.trim() || mountedLorebookPaths(config)[0];
		if (!targetBook) {
			throw new Error(
				getUiLocale() === "en"
					? "No standalone lorebook is currently mounted. Call lorebook_create first or pass book to specify a target lorebook."
					: "当前尚未挂载任何独立世界书，请先调用 lorebook_create 新建世界书，或传入 book 指定目标世界书。", // i18n-ignore：脚本回执
			);
		}
		const [abs] = loreWriteTargets(cwd, config, targetBook);
		const entry = appendLorebookFileEntry(abs, {
			comment: input.title,
			keys: input.keys,
			content: input.content,
			...(input.constant !== undefined ? { constant: input.constant } : {}),
		});
		if (entry) void restHost.softRefreshConfig();
		return entry;
	},
	update: (
		fingerprint: string,
		patch: { title?: string; keys?: string[]; content?: string; constant?: boolean },
	) => {
		const r = patchLoreEntryAnywhere(cwd, loadConfig(cwd), fingerprint, {
			...(patch.title !== undefined ? { comment: patch.title } : {}),
			...(patch.keys !== undefined ? { keys: patch.keys } : {}),
			...(patch.content !== undefined ? { content: patch.content } : {}),
			...(patch.constant !== undefined ? { constant: patch.constant } : {}),
		});
		if (r) void restHost.softRefreshConfig();
		return r;
	},
	remove: (fingerprint: string) => {
		const r = deleteLoreEntryAnywhere(cwd, loadConfig(cwd), fingerprint);
		if (r) void restHost.softRefreshConfig();
		return r;
	},
	listMarked: () => loadMergedLoreMarked(cwd, loadConfig(cwd)),
	listBooks: () => lorebookShelf(cwd, loadConfig(cwd)),
	mountBook: (path: string, mounted: boolean) => {
		const next = setLorebookMounted(cwd, loadConfig(cwd), path, mounted);
		void restHost.softRefreshConfig();
		return next;
	},
};

const resolveScriptModel = (spec?: { provider?: string; id?: string }): StageModelLike | undefined => {
	if (spec?.provider && spec?.id) {
		const found = session.modelRuntime.getModel(spec.provider, spec.id);
		if (found) return found as unknown as StageModelLike;
	}
	return (sideEntryOf()?.model ?? session.model) as StageModelLike | undefined;
};

const runScriptModelStream = async (
	model: StageModelLike | undefined,
	context: { systemPrompt?: string; messages: Array<{ role: "user" | "assistant"; content: Array<{ type: "text"; text: string }>; timestamp: number }> },
	opts: { maxTokens?: number; reasoning?: string; signal: AbortSignal; onDelta?: (kind: "text" | "thinking", delta: string) => void },
): Promise<{ text: string; thinking: string; model: string; stopReason?: string }> => {
	if (!model) throw new Error(t("无可用模型"));
	const modelMax = typeof model.maxTokens === "number" && model.maxTokens > 0 ? Math.floor(model.maxTokens) : undefined;
	const stream = sideStreamWithRelay(
		model,
		context as never,
		{
			maxTokens: opts.maxTokens ?? modelMax ?? 8192,
			reasoning: (opts.reasoning ?? "off") as never,
			signal: opts.signal,
		},
	);
	let text = "";
	let thinking = "";
	let stopReason: string | undefined;
	for await (const ev of stream as unknown as AsyncIterable<{
		type: string;
		delta?: string;
		message?: AssistantMsgLike;
		error?: AssistantMsgLike;
	}>) {
		if (ev.type === "text_delta" && ev.delta) {
			text += ev.delta;
			opts.onDelta?.("text", ev.delta);
		} else if (ev.type === "thinking_delta" && ev.delta) {
			thinking += ev.delta;
			opts.onDelta?.("thinking", ev.delta);
		} else if (ev.type === "done" && ev.message) {
			stopReason = ev.message.stopReason;
			if (!text) {
				text = ev.message.content
					.filter((c) => c.type === "text")
					.map((c) => c.text ?? "")
					.join("");
			}
			if (!thinking) {
				thinking = ev.message.content
					.filter((c) => c.type === "thinking")
					.map((c) => c.thinking ?? "")
					.join("");
			}
		} else if (ev.type === "error") {
			throw new Error(ev.error?.errorMessage || `stopReason=${ev.error?.stopReason ?? "error"}`);
		}
	}
	return {
		text: text.trim(),
		thinking: thinking.trim(),
		model: `${model.provider ?? "unknown"}/${model.id}`,
		stopReason,
	};
};

const scriptApi = new ScriptApiService({
	cwd,
	getConfig: () => loadConfig(cwd),
	getTarget: (): ScriptTargetDescriptor => {
		const cfg = loadConfig(cwd);
		const chatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir());
		return {
			card: cfg.card,
			cardName: names.charName,
			charName: names.charName,
			userName: names.userName,
			chatId: chatDir ? basename(chatDir) : null,
			sessionId: session.sessionId,
			leafId: session.sessionManager.getLeafId(),
			mode: stage.mode === "agent" ? "agent" : "roleplay",
			streaming: storyStreaming(),
		};
	},
	getMessages: (): ScriptMessageItem[] => {
		const state = currentState();
		const mvuData = { stat_data: ((state.mvu && typeof state.mvu === "object" ? state.mvu : {}) as Record<string, unknown>) };
		let rawBranch = session.sessionManager.getBranch();
		try {
			rawBranch = applyDraftRevisions(rawBranch);
		} catch {
			/* ignore */
		}
		const displayEntries = (displayConversationBranch(rawBranch) as unknown as Array<Record<string, unknown>>).filter(
			(e) =>
				(e.type === "message" && e.message) ||
				(e.type === "custom_message" && (e.customType === "rp-greeting" || e.customType === "rp-edited-reply")),
		);
		const wireMsgs = annotateSwipes(toWireHistory(branchMessages(), names, { skin: null })).filter(
			(m) => m.channel === "user" || m.channel === "narrative" || m.channel === "greeting",
		);
		let greetingSwipes: string[] | undefined;
		let greetingSwipeId = 0;
		try {
			const cfg = loadConfig(cwd);
			const ws = activeWorkspace();
			greetingSwipeId = ws?.meta.greetingIndex ?? cfg.greetingIndex ?? 0;
			if (ws) {
				const card = readWorkspaceCardData(ws.dir).card;
				greetingSwipes = [card.firstMes, ...card.alternateGreetings];
			} else if (cfg.card) {
				const cardAbs = isAbsolute(cfg.card) ? cfg.card : join(cwd, cfg.card);
				const card = loadCardFile(cardAbs);
				greetingSwipes = [card.firstMes, ...card.alternateGreetings];
			}
		} catch {
			/* ignore */
		}
		return wireMsgs.map((m, idx) => {
			const entryId = m.entryId || (typeof displayEntries[idx]?.id === "string" ? (displayEntries[idx]!.id as string) : undefined);
			const role: "user" | "assistant" | "system" = m.channel === "user" ? "user" : "assistant";
			const isGreeting = idx === 0 && m.channel === "greeting";
			return {
				index: idx,
				message_id: idx,
				...(entryId ? { entryId } : {}),
				role,
				channel: m.channel,
				name: m.name ?? (role === "user" ? names.userName : names.charName),
				text: m.text,
				message: m.text,
				mes: m.text,
				...(m.thinking ? { thinking: m.thinking } : {}),
				...(m.swipe ? { swipe: m.swipe } : {}),
				...(isGreeting && greetingSwipes ? { swipe_id: greetingSwipeId, swipes: greetingSwipes } : {}),
				data: mvuData,
				variables: mvuData,
			};
		});
	},
	getState: () => currentState(),
	applyStatePatch: async (patch) => {
		const r = await restHost.applyStatePatch(patch);
		return { ...r, state: currentState() };
	},
	submitChat: async ({ text, directorNote, wait }) => {
		broadcast({
			type: "message",
			message: {
				channel: "user",
				name: names.userName,
				text,
				...(stage.mode !== "roleplay" ? { mode: stage.mode } : {}),
			},
		});
		const note = directorNote ?? takeDirectorNote();
		if (wait === false) {
			const queued = stage.isStreaming;
			void stage.performTurn(text, note);
			return { queued };
		}
		const { queued, info } = await stage.performTurnAndWait(text, note);
		const msgs = annotateSwipes(toWireHistory(branchMessages(), names, { skin: null }));
		const lastReply = [...msgs].reverse().find((m) => m.channel === "narrative");
		return {
			queued,
			aborted: info.aborted,
			entryId: info.entryId,
			error: info.error,
			replyText: lastReply?.text ?? "",
		};
	},
	regenerateChat: async (input) => {
		const text = input?.text?.trim();
		const note = input?.directorNote ?? takeDirectorNote();
		if (text) {
			await handlePrompt(`/reroll ${text}`);
		} else {
			if (note) pendingDirectorNote = note;
			await regenerateSwipe();
		}
		const msgs = annotateSwipes(toWireHistory(branchMessages(), names, { skin: null }));
		const lastReply = [...msgs].reverse().find((m) => m.channel === "narrative");
		return {
			entryId: session.sessionManager.getLeafId() ?? undefined,
			replyText: lastReply?.text ?? "",
		};
	},
	abortChat: () => {
		for (const id of [...pendingChoices.keys()]) settleChoice(id, { stop: true });
		console.warn(`[liyuan] script-api abortChat invoked stageStreaming=${stage.isStreaming} sessionStreaming=${session.isStreaming}`); // i18n-ignore：诊断日志
		stage.abort("script-api:requests.cancel");
		void session.abort().catch(() => {});
	},
	updateLastReply: async (text) => {
		await handlePrompt(`/editreply ${text}`);
		session.sessionManager.flush();
		return {
			entryId: session.sessionManager.getLeafId(),
			text,
		};
	},
	switchGreeting: async (index) => {
		await hostSwitchGreeting(String(index));
		session.sessionManager.flush();
		const cfg = loadConfig(cwd);
		const msgs = annotateSwipes(toWireHistory(branchMessages(), names, { skin: null }));
		const greet = msgs.find((m) => m.channel === "greeting");
		return {
			greetingIndex: cfg.greetingIndex ?? index,
			text: greet?.text ?? "",
		};
	},
	dropLastReply: async () => {
		await handlePrompt("/drop");
		session.sessionManager.flush();
		return {
			leafId: session.sessionManager.getLeafId(),
		};
	},
	runExplicitGeneration: async (input) => {
		const model = resolveScriptModel(input.model);
		const sysParts: string[] = [];
		if (input.systemPrompt?.trim()) sysParts.push(input.systemPrompt.trim());
		const msgs: Array<{ role: "user" | "assistant"; content: Array<{ type: "text"; text: string }>; timestamp: number }> = [];
		if (input.messages && input.messages.length > 0) {
			for (const m of input.messages) {
				if (m.role === "system") {
					sysParts.push(m.content.trim());
				} else {
					msgs.push({
						role: m.role,
						content: [{ type: "text", text: m.content }],
						timestamp: Date.now(),
					});
				}
			}
		}
		if (input.prompt?.trim()) {
			msgs.push({
				role: "user",
				content: [{ type: "text", text: input.prompt.trim() }],
				timestamp: Date.now(),
			});
		}
		if (msgs.length === 0) {
			msgs.push({
				role: "user",
				content: [{ type: "text", text: sysParts.pop() ?? "" }],
				timestamp: Date.now(),
			});
		}
		return await runScriptModelStream(
			model,
			{
				...(sysParts.length > 0 ? { systemPrompt: sysParts.join("\n\n") } : {}),
				messages: msgs,
			},
			{
				maxTokens: input.maxTokens,
				reasoning: input.reasoning,
				signal: input.signal,
				onDelta: input.onDelta,
			},
		);
	},
	runContextualGeneration: async (input) => {
		const model = resolveScriptModel(input.model);
		const assembled = stage.contextualSnapshot();
		const sys = [assembled.systemPrompt, input.systemPrompt?.trim()].filter(Boolean).join("\n\n");
		const userContent = assembled.stageBlock
			? `${assembled.stageBlock}\n\n${input.prompt.trim()}`
			: input.prompt.trim();
		return await runScriptModelStream(
			model,
			{
				systemPrompt: sys,
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: userContent }],
						timestamp: Date.now(),
					},
				],
			},
			{
				maxTokens: input.maxTokens,
				reasoning: input.reasoning,
				signal: input.signal,
				onDelta: input.onDelta,
			},
		);
	},
	getCurrentChatDir: () => chatDirOfSessionDir(session.sessionManager.getSessionDir()),
	getLoreHost: () => scriptLoreHost,
	getPanels: () => currentPanels(),
	savePanel: (input) => restHost.savePanel(input),
	importPanels: (list) => restHost.importPanels(list),
	closePanel: (name) => restHost.closePanel(name),
	getStoryView: () => restHost.storyView(),
	editStoryFile: (input) => restHost.editStoryFile(input),
	getWorldlineView: () => restHost.worldlineView(),
	listModels: () => restHost.listModels(),
	notify: (level, text) => restHost.notify(level, text),
});

/**
 * 手动补跑场记（/scribe 与 POST /api/state/refresh 共用）：基于当前分支最新一拍或最新一章刷新世界状态。
 */
const hostRescribe = async (opts?: { silentToast?: boolean }): Promise<{ kind: string; applied?: string[]; reason?: string; error?: string }> => {
	const r = await stage.rescribeNow();
	if (r.kind === "applied") {
		broadcast({ type: "state", state: r.state });
		if (!opts?.silentToast) {
			broadcast({ type: "notify", level: "info", text: t("状态栏已更新（{n} 项变更）", { n: r.applied.length }) });
		}
		return { kind: "applied", applied: r.applied };
	}
	if (r.kind === "failed") {
		if (!opts?.silentToast) {
			broadcast({ type: "notify", level: "error", text: t("状态更新失败：{error}", { error: r.error }) });
		}
		return { kind: "failed", error: r.error };
	}
	if (r.kind === "stale") {
		if (!opts?.silentToast) {
			broadcast({ type: "notify", level: "warning", text: t("状态更新已丢弃（期间切换了分支）") });
		}
		return { kind: "stale" };
	}
	if (!opts?.silentToast) {
		broadcast({
			type: "notify",
			level: "info",
			text:
				r.reason === "busy"
					? t("正在演出中，稍后再更新状态")
					: r.reason === "empty-patch"
						? t("当前状态已是最新，无需更新")
						: t("尚无可供分析的正文"),
		});
	}
	return { kind: "skipped", reason: r.reason };
};

/**
 * 手动压缩（/compact 与 WS compact 帧共用）：走台上引擎自管压缩（M4）。
 * 摘要落树后 resyncAll——重放时被覆盖的楼层照旧全在（树只追加），
 * 变的只是**送模上下文**：装配时那段改由【前情提要】/【讨论摘要】代替。
 * 起止与完成文案由引擎的 onCompaction 事件带（自动压缩同一条），这里只管没压成的那几种收场。
 */
const hostCompact = async (target: "auto" | "story" | "discussion" = "auto"): Promise<void> => {
	const r = await stage.compactNow(target);
	if (r.kind === "compacted") {
		resyncAll();
	} else if (r.kind === "failed") {
		broadcast({ type: "notify", level: "error", text: t("压缩失败：{error}", { error: r.error }) });
	} else if (r.kind === "stale") {
		broadcast({ type: "notify", level: "warning", text: t("压缩已丢弃（期间切换了分支）") });
	} else {
		broadcast({
			type: "notify",
			level: "info",
			text:
				r.reason === "busy"
					? t("正在演出中，稍后再压缩")
					: r.reason === "nothing-to-compact"
						? t("还没有可压缩的内容")
						: t("早期剧情还不够长，暂不需要压缩"),
		});
	}
};

/** 发送用户输入（含斜杠命令；命令后全量对齐所有端） */
const handlePrompt = async (text: string) => {
	const trimmed = text.trim();
	// 统一一等控制命令（/status /help /api /workspace /model /channel /auth /config /card /lorebook /persona /story /memory /skill /mcp /sandbox /rules /backup /access + 写作模式守卫）
	if (
		await tryHandleCliCommand(trimmed, {
			cwd,
			mode: stage?.mode === "agent" ? "agent" : "roleplay",
			isStreaming: storyStreaming,
			host: restHost,
			extra: controlExtraHost,
			cli,
			showSecrets: cliArgs.showSecrets,
			notify: (level, msg) => broadcast({ type: "notify", level, text: msg }),
		})
	) {
		return;
	}
	// 导演备注（PLAN-DIRECTOR-NOTE）：戏外当拍指示的武装/清除。不落树、不进历史——
	// 被下一拍扮演生成消费即焚。CLI 与 Web 共用这一条通道（Web 端 UI 随后接）。
	const noteMatch = /^\/note(?:[ \t]+([\s\S]*))?$/i.exec(trimmed);
	if (noteMatch) {
		if (stage?.mode === "agent") {
			broadcast({ type: "notify", level: "warning", text: t("导演备注仅扮演模式可用") });
			return;
		}
		const note = (noteMatch[1] ?? "").trim();
		pendingDirectorNote = note || null;
		broadcast({
			type: "notify",
			level: "info",
			text: note ? t("导演备注已就位，将影响下一拍：{note}", { note }) : t("已清除导演备注"),
		});
		return;
	}
	// CLI / 宿主命令：/project（列出项目、新建项目、切换项目）与 /session（同项目新建会话、列出会话、切换会话）与 /assets（项目级 .md 资产）
	const projectMatch = /^\/project(?:[ \t]+([\s\S]*))?$/i.exec(trimmed);
	if (projectMatch) {
		const sub = (projectMatch[1] ?? "").trim();
		const chats = chatsOfCard(cwd, cardPath) ?? [];
		const curChatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir());
		const curChatId = curChatDir ? basename(curChatDir) : null;
		if (!sub || sub === "list") {
			const lines = chats.map((c) => `${c.id === curChatId ? "* " : "  "}${c.id} [${c.meta.mode ?? "roleplay"}] ${c.meta.name ?? "(未命名)"} (${c.sessionCount} 会话)`); // i18n-ignore：CLI 终端输出
			cli?.out(lines.length ? lines.join("\n") : "[project] 暂无项目"); // i18n-ignore：CLI 终端输出
			return;
		}
		const newM = /^new(?:[ \t]+(agent|roleplay))?(?:[ \t]+(.+))?$/i.exec(sub);
		if (newM) {
			const mode = newM[1]?.toLowerCase() === "agent" ? "agent" : undefined;
			const name = newM[2]?.trim() || undefined;
			const freshDir = newChatSessionDir(cwd, cardPath, name, mode);
			if (!freshDir) {
				cli?.out("[project] 当前卡不在 cards/ 下"); // i18n-ignore：CLI 终端输出
				return;
			}
			await replaceRuntimeForSessionDir(SessionManager.create(cwd, freshDir), "new");
			resyncAll();
			const nChat = chatDirOfSessionDir(session.sessionManager.getSessionDir());
			cli?.out(`[project] 已新建并切入项目 ${nChat ? basename(nChat) : ""}`); // i18n-ignore：CLI 终端输出
			return;
		}
		const openM = /^open[ \t]+(\S+)$/i.exec(sub);
		if (openM) {
			const targetId = openM[1]!;
			const target = chats.find((c) => c.id === targetId || c.meta.name === targetId);
			if (!target) {
				cli?.out(`[project] 未找到项目：${targetId}`); // i18n-ignore：CLI 终端输出
				return;
			}
			await stage?.waitForScribe();
			const targetSessions = chatSessionsOf(cwd, cardPath)?.filter((s) => s.chatId === target.id) ?? [];
			if (targetSessions[0]) {
				await openSessionFileSafe(targetSessions[0].path, dirname(targetSessions[0].path));
				if (chatModeOfSessionDir(dirname(targetSessions[0].path)) !== "agent") {
					syncRoleplayBranchToWorkspaceStore();
				}
			} else {
				await replaceRuntimeForSessionDir(SessionManager.create(cwd, target.sessionsDir), "new");
			}
			resyncAll();
			broadcast({ type: "notify", level: "info", text: t("已切入项目 {id}", { id: target.id }) });
			return;
		}
		cli?.out("[project] 用法：/project [list | new [roleplay|agent] [名称] | open <chatId>]"); // i18n-ignore：CLI 终端输出
		return;
	}
	const sessionMatch = /^\/session(?:[ \t]+([\s\S]*))?$/i.exec(trimmed);
	if (sessionMatch) {
		const sub = (sessionMatch[1] ?? "").trim();
		const curChatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir());
		const curChatId = curChatDir ? basename(curChatDir) : null;
		const all = (await sessionInfos()).filter((s) => !curChatId || s.chatId === curChatId);
		if (!sub || sub === "list") {
			const lines = all.map((s, i) => `${s.current ? "* " : "  "}[${i + 1}] ${s.id.slice(0, 8)} (${s.messageCount} 条) ${s.name || s.firstMessage.slice(0, 30)}`); // i18n-ignore：CLI 终端输出
			cli?.out(lines.length ? lines.join("\n") : "[session] 暂无会话"); // i18n-ignore：CLI 终端输出
			return;
		}
		if (sub === "new") {
			await stage?.waitForScribe();
			if (curChatDir && isV3WorkspaceDir(curChatDir) && stage?.mode !== "agent") {
				resetV3RoleplayWorkspaceForNewSession(curChatDir);
			}
			await runtime.newSession();
			resyncAll();
			cli?.out(`[session] 已在当前项目 ${curChatId ?? ""} 下新建会话 ${session.sessionId.slice(0, 8)}`); // i18n-ignore：CLI 终端输出
			return;
		}
		const openM = /^open[ \t]+(\S+)$/i.exec(sub);
		if (openM) {
			const q = openM[1]!;
			const idx = Number(q);
			const hit = Number.isInteger(idx) && idx >= 1 && idx <= all.length
				? all[idx - 1]
				: all.find((s) => s.id.startsWith(q) || s.path === q);
			if (!hit) {
				cli?.out(`[session] 未找到会话：${q}`); // i18n-ignore：CLI 终端输出
				return;
			}
			await stage?.waitForScribe();
			await openSessionFileSafe(hit.path, dirname(hit.path));
			if (chatModeOfSessionDir(dirname(hit.path)) !== "agent") {
				syncRoleplayBranchToWorkspaceStore();
			}
			resyncAll();
			cli?.out(`[session] 已切换会话 ${hit.id.slice(0, 8)}`); // i18n-ignore：CLI 终端输出
			return;
		}
		cli?.out("[session] 用法：/session [list | new | open <序号|id>]"); // i18n-ignore：CLI 终端输出
		return;
	}
	const assetsMatch = /^\/assets(?:[ \t]+([\s\S]*))?$/i.exec(trimmed);
	if (assetsMatch) {
		const sub = (assetsMatch[1] ?? "").trim();
		const curChatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir());
		if (!curChatDir) {
			cli?.out("[assets] 当前会话不在项目目录中"); // i18n-ignore：CLI 终端输出
			return;
		}
		if (!sub || sub === "list") {
			const list = listChatMarkdownAssets(curChatDir);
			const lines = list.map((a) => `- ${a.relPath} [${a.category}] (${a.size}B)`);
			cli?.out(lines.length ? lines.join("\n") : "[assets] 当前项目暂无 .md 资产"); // i18n-ignore：CLI 终端输出
			return;
		}
		const readM = /^read[ \t]+(\S+)$/i.exec(sub);
		if (readM) {
			const rel = readM[1]!.replace(/\\/g, "/");
			const target = resolve(curChatDir, rel);
			if (!insidePath(curChatDir, target) || isInternalChatWorkspacePath(rel) || !existsSync(target)) {
				cli?.out(`[assets] 文件不存在或路径无效：${rel}`); // i18n-ignore：CLI 终端输出
				return;
			}
			cli?.out(readFileSync(target, "utf8"));
			return;
		}
		const writeM = /^write[ \t]+(\S+)[ \t]+([\s\S]+)$/i.exec(sub);
		if (writeM) {
			const rel = writeM[1]!.replace(/\\/g, "/");
			const content = writeM[2]!;
			const target = resolve(curChatDir, rel);
			if (!insidePath(curChatDir, target) || isInternalChatWorkspacePath(rel)) {
				cli?.out(`[assets] 路径无效（仅限当前项目内 .md 文件）：${rel}`); // i18n-ignore：CLI 终端输出
				return;
			}
			if (isV3WorkspaceDir(curChatDir)) {
				try { new WorkspaceRepo(curChatDir).ensureBaseline(); } catch { /* ignore */ }
			}
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, `${content.trim()}\n`, "utf8");
			if (isV3WorkspaceDir(curChatDir)) {
				try {
					new WorkspaceRepo(curChatDir).commit({ actor: "user", message: t("编辑 {path}", { path: rel }) });
				} catch { /* ignore */ }
				const touchesStory = rel === "story" || rel.startsWith("story/");
				if (touchesStory) {
					invalidateWorkspaceRecapIfStale(curChatDir);
					scheduleWorkspaceVectorSync(curChatDir, 50);
				}
				broadcastStoryCheckpoints();
			}
			cli?.out(`[assets] 已写入 ${rel}`); // i18n-ignore：CLI 终端输出
			return;
		}
		cli?.out("[assets] 用法：/assets [list | read <相对路径.md> | write <相对路径.md> <内容>]"); // i18n-ignore：CLI 终端输出
		return;
	}
	const scriptMatch = /^\/script(?:[ \t]+([\s\S]*))?$/i.exec(trimmed);
	if (scriptMatch) {
		const sub = (scriptMatch[1] ?? "").trim();
		if (!sub) {
			const env = await scriptApi.invoke({ action: "capabilities.read" });
			cli?.out(`[script] ${JSON.stringify(env)}`); // i18n-ignore：CLI 终端输出
			return;
		}
		const spaceIdx = sub.search(/\s/);
		const action = spaceIdx > 0 ? sub.slice(0, spaceIdx).trim() : sub;
		const rest = spaceIdx > 0 ? sub.slice(spaceIdx + 1).trim() : "";
		let parsedParams: Record<string, unknown> = {};
		if (rest) {
			try {
				const obj = JSON.parse(rest);
				parsedParams = obj && typeof obj === "object" && !Array.isArray(obj) ? (obj as Record<string, unknown>) : { value: obj };
			} catch {
				parsedParams = { text: rest, prompt: rest };
			}
		}
		const env = await scriptApi.invoke({
			action,
			params: parsedParams,
			...(parsedParams.target && typeof parsedParams.target === "object" ? { target: parsedParams.target as never } : {}),
			...(typeof parsedParams.scriptId === "string" ? { scriptId: parsedParams.scriptId } : {}),
		});
		cli?.out(`[script] ${JSON.stringify(env)}`); // i18n-ignore：CLI 终端输出
		return;
	}
	// ST 式变体：无参 /reroll 与 /swipe 由宿主处理（需重开一拍，扩展命令上下文无此能力）
	if (/^\/reroll\s*$/i.test(trimmed)) {
		if (storyStreaming()) {
			broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("重新生成") }) });
			return;
		}
		await regenerateSwipe();
		return;
	}
	// M-D6 R1：有参 /reroll（前端编辑用户消息）同样在宿主拦截，走 StageEngine——
	// 之前漏到 pi 跑无台上装配的裸 LLM 回合（无预设拆层/无工作区/无验收器）。
	const rerollArgMatch = /^\/reroll\s+([\s\S]+)/i.exec(trimmed);
	if (rerollArgMatch) {
		if (storyStreaming()) {
			broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("重新生成") }) });
			return;
		}
		const userId = lastStoryUserId();
		if (!userId) {
			broadcast({ type: "notify", level: "error", text: t("没有可重新生成的剧情轮（需要先有一条用户输入）") });
			return;
		}
		await stage?.cancelScribe();
		const sm = session.sessionManager;
		// 记录编辑前的叶：生成失败/停止无产出时回退到旧输入+旧回复
		rerollFallbackLeaf = sm.getLeafId();
		// 编辑输入 = **替换**该输入：钉到它的 parent，旧输入连同旧回复进旁支——
		// 树上不再有「旧输入 + 新输入」两条 user（8/05 实弹：编辑后 reroll，屏上两条输入都在）。
		// 与无参 reroll（regenerateSwipe，branch(userId) 保留输入重roll回复）语义不同。
		const branch = sm.getBranch() as Array<{ id?: string; parentId?: string }>;
		const userEntry = branch.find((e) => e.id === userId);
		const parentId = userEntry?.parentId;
		if (parentId && parentId !== userId) {
			if (sm.getLeafId() !== parentId) session.setLeaf(parentId);
		} else if (sm.getLeafId() !== userId) {
			// 旧输入是根（无 parent）：无法替换，退而保留输入本身
			session.setLeaf(userId);
		}
		// V3 扮演：切回 parentId 后立刻暂隐并清理被替换旧拍的 story/*.md 与演前笔记，并剔除旧向量分片，
		// 杜绝下一拍装配或模型 ls/read/memory_search 把被替换的旧拍当作前文续写；若失败/中止无产出则由 onTurnEnd 自动无损还原。
		const rerollChatDir = storyChatDir();
		if (stage?.mode !== "agent" && rerollChatDir && isV3WorkspaceDir(rerollChatDir)) {
			try {
				const allEntries = (sm.getEntries?.() ?? sm.getBranch()) as BranchEntryLike[];
				const curBranch = sm.getBranch() as BranchEntryLike[];
				const stashTargets: string[] = [];
				const prevStoryFile = findStoryFileForUserTurn(allEntries, userId);
				if (prevStoryFile) stashTargets.push(join(storyDirectory(rerollChatDir), prevStoryFile));
				for (const rel of findNoteFilesWrittenInUserTurn(allEntries, userId, curBranch, rerollChatDir)) {
					stashTargets.push(join(rerollChatDir, rel));
				}
				rerollStashedFiles = stashFilesForReroll(stashTargets);
				pruneOrphanedRoleplayStoryFiles(rerollChatDir, allEntries, curBranch);
			} catch { /* ignore */ }
			syncRoleplayBranchToWorkspaceStore();
			await runWorkspaceVectorSyncSerialized(rerollChatDir);
		}
		// 追加编辑后的用户消息
		session.appendMessage({ role: "user", content: [{ type: "text", text: rerollArgMatch[1].trim() }], timestamp: Date.now() });
		sm.flush();
		resyncAll();
		await stage.regenerate(takeDirectorNote());
		return;
	}
	// 开场白切换：宿主层处理，保证「同一条替换」而非叠楼
	const greetingMatch = /^\/greeting(?:\s+(.*))?$/i.exec(trimmed);
	if (greetingMatch) {
		if (storyStreaming()) {
			broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("切换开场白") }) });
			return;
		}
		await hostSwitchGreeting(greetingMatch[1] ?? "");
		return;
	}
	const swipeMatch = /^\/swipe(?:\s+(prev|next|new))?\s*$/i.exec(trimmed);
	if (swipeMatch) {
		if (storyStreaming()) {
			broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("切换回复变体") }) });
			return;
		}
		const dir = (swipeMatch[1]?.toLowerCase() ?? "next") as "prev" | "next" | "new";
		await handleSwipe(dir);
		return;
	}
	// /scribe：手动触发一轮场记，基于当前分支最新正文刷新状态栏与世界状态
	if (/^\/scribe\b/i.test(trimmed)) {
		if (storyStreaming()) {
			broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("刷新状态栏") }) });
			return;
		}
		await hostRescribe();
		return;
	}
	// /roster：查看、清理非活跃或合并登场名录条目（CLI 与前端共用 applyStatePatch 通道）
	const rosterMatch = /^\/roster(?:\s+([\s\S]*))?$/i.exec(trimmed);
	if (rosterMatch) {
		const args = (rosterMatch[1] ?? "").trim();
		const parseTable = (raw: string): RosterTableKey | null => {
			const s = raw.trim().toLowerCase();
			if (s === "characters" || s === "char" || s === "人物") return "characters"; // i18n-ignore：命令中文别名
			if (s === "places" || s === "place" || s === "地点") return "places"; // i18n-ignore：命令中文别名
			if (s === "items" || s === "item" || s === "物品") return "items"; // i18n-ignore：命令中文别名
			if (s === "events" || s === "event" || s === "事件" || s === "剧情线") return "events"; // i18n-ignore：命令中文别名
			return null;
		};
		const st = currentState();
		const roster = st.roster ?? { characters: {}, places: {}, items: {}, events: {} };
		const activeSets = activeRosterSets(st);
		if (!args || /^list$/i.test(args)) {
			const labels: Array<[RosterTableKey, string]> = [
				["characters", t("人物")],
				["places", t("地点")],
				["items", t("物品")],
				["events", t("事件")],
			];
			const lines = labels.map(([k, label]) => {
				const entries = Object.entries(roster[k] ?? {});
				if (!entries.length) return `${label}：${t("（无）")}`;
				const body = entries
					.map(([n, blurb]) => `${n}${blurb ? `(${blurb})` : ""}${activeSets[k].has(n) ? "*" : ""}`)
					.join("、");
				return `${label}（${entries.length}）：${body}`;
			});
			broadcast({ type: "notify", level: "info", text: lines.join("\n") });
			return;
		}
		if (storyStreaming()) {
			broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("编辑登场名录") }) });
			return;
		}
		const clearMatch = /^clear-gone(?:\s+(\S+))?$/i.exec(args);
		if (clearMatch) {
			const one = clearMatch[1] ? parseTable(clearMatch[1]) : null;
			if (clearMatch[1] && !one) {
				broadcast({ type: "notify", level: "warning", text: t("未知的名录分类：{table}", { table: clearMatch[1] }) });
				return;
			}
			const keys: RosterTableKey[] = one ? [one] : ["characters", "places", "items", "events"];
			const patchRoster: Record<string, Record<string, null>> = {};
			let removed = 0;
			for (const k of keys) {
				const del: Record<string, null> = {};
				for (const name of Object.keys(roster[k] ?? {})) {
					if (!activeSets[k].has(name)) {
						del[name] = null;
						removed++;
					}
				}
				if (Object.keys(del).length) patchRoster[k] = del;
			}
			if (removed === 0) {
				broadcast({ type: "notify", level: "info", text: t("没有可清理的非活跃名录条目") });
				return;
			}
			await restHost.applyStatePatch({ roster: patchRoster });
			broadcast({ type: "notify", level: "info", text: t("已清理 {n} 条非活跃名录条目", { n: removed }) });
			return;
		}
		const delMatch = /^del\s+(\S+)\s+([\s\S]+)$/i.exec(args);
		if (delMatch) {
			const table = parseTable(delMatch[1]!);
			if (!table) {
				broadcast({ type: "notify", level: "warning", text: t("未知的名录分类：{table}", { table: delMatch[1]! }) });
				return;
			}
			const name = delMatch[2]!.trim();
			await restHost.applyStatePatch({ roster: { [table]: { [name]: null } } });
			broadcast({ type: "notify", level: "info", text: t("已处理名录移除：{name}", { name }) });
			return;
		}
		const mergeMatch = /^merge\s+(\S+)\s+(.+?)\s*=>\s*(.+)$/i.exec(args);
		if (mergeMatch) {
			const table = parseTable(mergeMatch[1]!);
			if (!table) {
				broadcast({ type: "notify", level: "warning", text: t("未知的名录分类：{table}", { table: mergeMatch[1]! }) });
				return;
			}
			const from = mergeMatch[2]!.trim();
			const to = mergeMatch[3]!.trim();
			const r = await restHost.applyStatePatch({ roster: { merge: [{ table, from, to }] } });
			if (r.warnings.length) {
				broadcast({ type: "notify", level: "warning", text: r.warnings.join("；") });
			} else {
				broadcast({ type: "notify", level: "info", text: t("已将「{from}」合并到「{to}」", { from, to }) });
			}
			return;
		}
		broadcast({
			type: "notify",
			level: "info",
			text: t("用法：/roster [list | del <表> <名称> | clear-gone [表] | merge <表> <旧名> => <目标名>]"),
		});
		return;
	}
	// /mode roleplay|agent：在同一 V3 工作区内一键切换扮演与写作模式
	const modeSwitchMatch = /^\/mode(?:\s+(roleplay|rp|agent|write|writing))?$/i.exec(trimmed);
	if (modeSwitchMatch) {
		const rawArg = (modeSwitchMatch[1] ?? "").toLowerCase();
		if (!rawArg) {
			const cur = stage?.mode === "agent" ? t("写作模式") : t("扮演模式");
			broadcast({ type: "notify", level: "info", text: t("当前为{mode}；用法：/mode roleplay 或 /mode agent", { mode: cur }) });
			return;
		}
		if (storyStreaming()) {
			broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("切换模式") }) });
			return;
		}
		const targetMode: "roleplay" | "agent" = rawArg === "agent" || rawArg === "write" || rawArg === "writing" ? "agent" : "roleplay";
		await switchConversationMode(targetMode);
		return;
	}
	// /compact：台上引擎自管压缩（PLAN-RP-HARNESS M4）。
	// 旧路径 session.compact() 压的是 pi 的消息副本，看不全引擎写进树的东西
	// （rp-draft-op 补丁 / rp-state 快照 / 引擎直落的 assistant）——长局压不动，故整体让位。
	const compactMatch = /^\/compact(?:\s+(.*))?$/i.exec(trimmed);
	if (compactMatch) {
		if (storyStreaming()) {
			broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("压缩上下文") }) });
			return;
		}
		const rawTarget = (compactMatch[1] ?? "").trim().toLowerCase();
		const target: "auto" | "story" | "discussion" =
			rawTarget === "story" || rawTarget === "recap" || rawTarget === "正文" || rawTarget === "前情" // i18n-ignore：中文命令参数别名
				? "story"
				: rawTarget === "discussion" || rawTarget === "chat" || rawTarget === "讨论" // i18n-ignore：中文命令参数别名
					? "discussion"
					: "auto";
		await hostCompact(target);
		return;
	}

	// 统一工作区版本历史与整工作区导出/导入命令（V3 双模式与 CLI 通用）
	const historyCmd = /^\/history(?:\s+(.*))?$/i.exec(trimmed);
	if (historyCmd) {
		const chatDir = storyChatDir();
		if (!chatDir || !isV3WorkspaceDir(chatDir)) {
			broadcast({ type: "notify", level: "warning", text: t("当前不在 V3 工作区，暂无统一版本历史") });
			return;
		}
		const parts = (historyCmd[1] ?? "").trim().split(/\s+/).filter(Boolean);
		let scope: RepoScope = "all";
		let limit = 15;
		for (const p of parts) {
			const lo = p.toLowerCase();
			if (lo === "story" || lo === "card" || lo === "all") scope = lo;
			else if (/^\d+$/.test(lo)) limit = Math.max(1, Math.min(100, Number.parseInt(lo, 10)));
		}
		const commits = new WorkspaceRepo(chatDir).list({ scope, limit }).reverse();
		if (commits.length === 0) {
			broadcast({ type: "notify", level: "info", text: t("暂无符合条件的版本历史记录") });
			return;
		}
		const lines = commits.map((c) => {
			const hasS = hasRepoChanges(filterRepoChangeSet(c.changed, "story"));
			const hasC = hasRepoChanges(filterRepoChangeSet(c.changed, "card"));
			const tag = hasS && hasC ? t("[正文+设定]") : hasS ? t("[正文]") : hasC ? t("[设定]") : t("[快照]");
			const ts = new Date(c.ts).toISOString().slice(0, 19).replace("T", " ");
			return `${c.id}  ${ts}  ${c.actor}  ${tag}  ${c.message}`;
		});
		const out = lines.join("\n");
		broadcast({ type: "notify", level: "info", text: out });
		return;
	}

	const wsCmd = /^\/workspace(?:\s+(.*))?$/i.exec(trimmed);
	if (wsCmd) {
		const tokens = (wsCmd[1] ?? "").trim().split(/\s+/).filter(Boolean);
		const sub = (tokens[0] ?? "").toLowerCase();
		if (sub === "export") {
			const ws = activeWorkspace();
			if (!ws) {
				broadcast({ type: "notify", level: "warning", text: t("当前未装载 V3 工作区") });
				return;
			}
			const includeHistory = tokens.includes("--with-history");
			const explicitOut = tokens.slice(1).find((x) => !x.startsWith("--"));
			const outDir = join(cwd, "exports"); // i18n-ignore：放工作区外防止二次导出与版本仓套娃
			const defaultOut = join(outDir, `${ws.id}-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}.liyuan-ws.zip`);
			const targetPath = explicitOut ? (isAbsolute(explicitOut) ? explicitOut : join(cwd, explicitOut)) : defaultOut;
			try {
				const resExp = exportWorkspaceArchive(cwd, ws.id, targetPath, { includeHistory });
				broadcast({ type: "notify", level: "info", text: t("工作区已导出至 {path}（{n} 个文件）", { path: resExp.outPath, n: resExp.manifest.fileCount }) });
			} catch (err) {
				broadcast({ type: "notify", level: "error", text: t("工作区导出失败：{error}", { error: err instanceof Error ? err.message : String(err) }) });
			}
			return;
		}
		if (sub === "import") {
			if (storyStreaming()) {
				broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("导入工作区") }) });
				return;
			}
			const zipArg = tokens[1];
			if (!zipArg) {
				broadcast({ type: "notify", level: "warning", text: t("用法：/workspace import <zip路径> [新工作区名]") });
				return;
			}
			const zipAbs = isAbsolute(zipArg) ? zipArg : join(cwd, zipArg);
			const customName = tokens.slice(2).join(" ").trim() || undefined;
			try {
				const resImp = await importWorkspaceArchive(cwd, zipAbs, { name: customName });
				broadcast(await listSessions());
				broadcast({ type: "notify", level: "info", text: t("已导入工作区「{name}」（{id}，{n} 个文件）", { name: resImp.workspace.meta.name, id: resImp.workspace.id, n: resImp.importedFiles }) });
			} catch (err) {
				broadcast({ type: "notify", level: "error", text: t("工作区导入失败：{error}", { error: err instanceof Error ? err.message : String(err) }) });
			}
			return;
		}
		broadcast({ type: "notify", level: "info", text: t("用法：/workspace export [--with-history] [输出路径] 或 /workspace import <zip路径> [名称]") });
		return;
	}

	// V3 工作区酒馆聊天记录导入：原字节放入 memory/（默认 ST.jsonl，不覆盖已有文件、不解析、不调模型、不动正文与状态）
	const stImportCmd = /^\/import(?:\s+(.*))?$/i.exec(trimmed);
	if (stImportCmd) {
		const ws = activeWorkspace();
		if (!ws) {
			broadcast({ type: "notify", level: "warning", text: t("当前未装载 V3 工作区，无法导入酒馆聊天记录") });
			return;
		}
		if (storyStreaming()) {
			broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("导入酒馆聊天记录") }) });
			return;
		}
		const rawArgs = (stImportCmd[1] ?? "").trim();
		const argTokens: string[] = [];
		const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
		for (let m = tokenRe.exec(rawArgs); m; m = tokenRe.exec(rawArgs)) {
			argTokens.push(m[1] ?? m[2] ?? m[3] ?? "");
		}
		const srcArg = argTokens[0]?.trim();
		if (!srcArg) {
			broadcast({ type: "notify", level: "warning", text: t("用法：/import <酒馆聊天.jsonl路径> [目标文件名]") });
			return;
		}
		const targetName = (argTokens[1]?.trim() || "ST.jsonl");
		if (
			targetName.includes("/") ||
			targetName.includes("\\") ||
			targetName.startsWith(".") ||
			!/\.jsonl$/i.test(targetName)
		) {
			broadcast({ type: "notify", level: "error", text: t("目标文件名须为单段 .jsonl 文件名（如 ST.jsonl）") });
			return;
		}
		const srcAbs = isAbsolute(srcArg) ? srcArg : resolve(cwd, srcArg);
		if (!existsSync(srcAbs) || !statSync(srcAbs).isFile()) {
			broadcast({ type: "notify", level: "error", text: t("源文件不存在或不是普通文件：{path}", { path: srcAbs }) });
			return;
		}
		if (statSync(srcAbs).size > 256 * 1024 * 1024) {
			broadcast({ type: "notify", level: "error", text: t("源文件超过 256MB 导入上限：{path}", { path: srcAbs }) });
			return;
		}
		try {
			const buf = readFileSync(srcAbs);
			new WorkspaceRepo(ws.dir).ensureBaseline();
			const saved = uploadFsBuffer(cwd, { kind: "workspace", workspace: ws.id }, "memory", targetName, buf, { createOnly: true });
			commitUnifiedHistory(ws.dir, {
				actor: "user",
				author: "user",
				message: t("导入酒馆聊天记录 {name}", { name: targetName }),
				coalesceWindowMs: 0,
			});
			broadcastStoryCheckpoints();
			broadcast({
				type: "notify",
				level: "info",
				text: t("已导入酒馆聊天记录至 {path}（{bytes} 字节）", { path: saved.relPath, bytes: saved.sizeBytes }),
			});
		} catch (err) {
			broadcast({
				type: "notify",
				level: "error",
				text: t("导入酒馆聊天记录失败：{error}", { error: err instanceof Error ? err.message : String(err) }),
			});
		}
		return;
	}

	// V3 工作区通用显式 /restore <commitId> [story|card|all]（双模式可用；裸 /restore 留给下方 agent 快捷撤回）
	const explicitRestoreMatch = /^\/restore\s+(\S+)(?:\s+(story|card|all))?\s*$/i.exec(trimmed);
	if (explicitRestoreMatch) {
		const chatDir = storyChatDir();
		if (chatDir && isV3WorkspaceDir(chatDir)) {
			if (storyStreaming()) {
				broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("恢复版本") }) });
				return;
			}
			await stage?.cancelScribe();
			const idPrefix = explicitRestoreMatch[1]!.trim();
			const scopeArg = (explicitRestoreMatch[2]?.toLowerCase() ?? "story") as "story" | "card" | "all";
			const repo = new WorkspaceRepo(chatDir);
			const target = repo.list().reverse().find((c) => c.id === idPrefix || c.id.startsWith(idPrefix));
			if (!target) {
				broadcast({ type: "notify", level: "warning", text: t("找不到匹配的检查点：{id}", { id: idPrefix }) });
				return;
			}
			repo.restore(target.id, { scope: scopeArg, actor: "user" });
			afterWorkspaceRepoRestored(chatDir, scopeArg);
			broadcast({ type: "notify", level: "info", text: t("已按范围（{scope}）恢复至「{name}」", { scope: scopeArg, name: target.message }) });
			return;
		}
	}

	// agent 模式：/save 落检查点仓；/store 同时钉世界线书签（独立自由会话无工作区时仅钉书签）；/restore 走检查点回退
	if (stage?.mode === "agent") {
		const saveMatch = /^\/(save|store)(?:\s+(.*))?$/i.exec(trimmed);
		if (saveMatch) {
			const isStore = saveMatch[1]!.toLowerCase() === "store";
			if (storyStreaming()) {
				broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: isStore ? t("存档世界线") : t("保存检查点") }) });
				return;
			}
			const chatDir = agentChatDir();
			const msg = (saveMatch[2] ?? "").trim() || t("手动存档");
			let savedCp = false;
			if (chatDir) {
				const cp = commitUnifiedHistory(chatDir, { actor: "user", author: "user", message: msg, force: true, coalesceWindowMs: 0 });
				if (cp) {
					const { files: _files, ...lite } = cp;
					session.sessionManager.appendCustomEntry(STORY_CHECKPOINT_TYPE, lite);
					savedCp = true;
				}
			}
			let bookmark: { id: string; name: string; worldlineName: string } | null = null;
			if (isStore) {
				const sm = session.sessionManager;
				const leafId = sm.getLeafId();
				if (leafId) {
					const meta = loadWorldlineMeta(worldlineFileOf());
					const entries: TreeEntryLite[] = sm.getEntries().map((e) => ({
						id: e.id,
						parentId: e.parentId,
						type: e.type,
						...("customType" in e && typeof (e as { customType?: string }).customType === "string"
							? { customType: (e as { customType: string }).customType }
							: {}),
						...("data" in e ? { data: (e as { data?: unknown }).data } : {}),
						...(typeof e.timestamp === "string" ? { timestamp: e.timestamp } : {}),
					}));
					const saves = extractSaves(entries, meta);
					const { ancestorsOf, branchIdsFromLeaf } = buildAncestryIndex(entries);
					const branchIds = branchIdsFromLeaf(leafId);
					const data = planNewSave({
						name: msg,
						prevOnBranch: latestSaveOnBranch(saves, branchIds),
						branchEntryIds: branchIds,
						allSaves: saves,
						ancestorsOf,
					});
					sm.appendCustomEntry(RP_SAVE_TYPE, data);
					bookmark = { id: data.id, name: data.name, worldlineName: data.worldlineName };
				}
			}
			if (savedCp || bookmark) session.sessionManager.flush();
			resyncAll();
			if (bookmark) {
				broadcast({ type: "notify", level: "info", text: t("已存档「{name}」（{worldline}）", { name: bookmark.name, worldline: bookmark.worldlineName }) });
			} else if (chatDir) {
				broadcast({ type: "notify", level: "info", text: t("已保存检查点「{name}」", { name: msg }) });
			} else {
				broadcast({ type: "notify", level: "warning", text: t("尚无对话节点可存档") });
			}
			return;
		}
		const restoreMatch = /^\/(?:restore|back)\b/i.exec(trimmed);
		if (restoreMatch) {
			if (storyStreaming()) {
				broadcast({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what: t("回退检查点") }) });
				return;
			}
			const chatDir = agentChatDir();
			if (!chatDir) return;
			if (isV3WorkspaceDir(chatDir)) {
				const repo = new WorkspaceRepo(chatDir);
				const all = repo.list();
				const target = all[all.length - 1];
				if (!target) {
					broadcast({ type: "notify", level: "warning", text: t("尚无检查点可回退") });
					return;
				}
				const both = !!target.turnId;
				if (both) {
					const branch = session.sessionManager.getBranch() as Array<{ id?: string; parentId?: string | null }>;
					const at = branch.findIndex((e) => e.id === target.turnId);
					if (at >= 0) {
						const parent = branch[at]!.parentId ?? null;
						if (parent !== session.sessionManager.getLeafId()) {
							if (parent === null) session.sessionManager.resetLeaf();
							else await session.navigateTree(parent, { summarize: false });
						}
					}
				}
				const fileTarget = both ? all[all.length - 2] : target;
				let cp: Checkpoint | undefined;
				if (fileTarget) cp = repoCommitToStoryCheckpoint(repo.restore(fileTarget.id, { scope: both ? "all" : "story", actor: "user" }).commit);
				else {
					for (const f of listStoryFiles(storyDirectory(chatDir))) rmSync(join(storyDirectory(chatDir), f.name));
				}
				if (!cp && both) {
					cp = commitUnifiedHistory(chatDir, { actor: "user", author: "user", message: t("回到「{message}」之前", { message: target.message }), restoredFrom: target.id, force: true, coalesceWindowMs: 0 });
				}
				if (cp) {
					const { files: _files, ...lite } = cp;
					session.sessionManager.appendCustomEntry(STORY_CHECKPOINT_TYPE, lite);
					session.sessionManager.flush();
				}
				afterWorkspaceRepoRestored(chatDir, both ? "all" : "story");
				broadcast({ type: "notify", level: "info", text: t("已恢复文件并回到「{name}」之前", { name: target.message }) });
				return;
			}
			const history = new StoryHistory(chatDir);
			const all = history.list();
			const target = all[all.length - 1];
			if (!target) {
				broadcast({ type: "notify", level: "warning", text: t("尚无检查点可回退") });
				return;
			}
			const both = !!target.turnId;
			if (both) {
				const branch = session.sessionManager.getBranch() as Array<{ id?: string; parentId?: string | null }>;
				const at = branch.findIndex((e) => e.id === target.turnId);
				if (at >= 0) {
					const parent = branch[at]!.parentId ?? null;
					if (parent !== session.sessionManager.getLeafId()) {
						if (parent === null) session.sessionManager.resetLeaf();
						else await session.navigateTree(parent, { summarize: false });
					}
				}
			}
			const idx = all.findIndex((c) => c.id === target.id);
			const fileTarget = both ? all[idx - 1] : target;
			let cp: Checkpoint | undefined;
			if (fileTarget) cp = history.restore(fileTarget.id) ?? undefined;
			else {
				for (const f of listStoryFiles(storyDirectory(chatDir))) rmSync(join(storyDirectory(chatDir), f.name));
			}
			if (!cp && both) cp = history.commit({ author: "user", message: t("回到「{message}」之前", { message: target.message }), restoredFrom: target.id, force: true });
			if (cp) {
				const { files: _files, ...lite } = cp;
				session.sessionManager.appendCustomEntry(STORY_CHECKPOINT_TYPE, lite);
				session.sessionManager.flush();
			}
			resyncAll();
			broadcast({ type: "notify", level: "info", text: t("已恢复文件并回到「{name}」之前", { name: target.message }) });
			return;
		}
	}

	const exportMatch = /^\/export(?:\s+(.*))?$/i.exec(trimmed);
	if (exportMatch) {
		const arg = (exportMatch[1] ?? "").trim().toLowerCase();
		try {
			const sChatDir = storyChatDir();
			const useStoryExport = Boolean(sChatDir && listStoryFiles(storyDirectory(sChatDir)).length > 0);
			const out = useStoryExport
				? restHost.exportStory!({
						format: (arg === "md" || arg === "html" || arg === "zip" || arg === "txt" ? arg : "txt") as "txt" | "md" | "html" | "zip",
					})
				: restHost.exportSession!({
						format: (arg === "txt" || arg === "md" || arg === "html" ? arg : "html") as "html" | "txt" | "md",
					});
			const curChatDir = chatDirOfSessionDir(session.sessionManager.getSessionDir?.()) ?? cwd;
			const outDir = join(curChatDir, "导出"); // i18n-ignore：固定导出磁盘子目录名
			mkdirSync(outDir, { recursive: true });
			const outPath = join(outDir, out.fileName);
			writeFileSync(outPath, out.data);
			const rel = relative(cwd, outPath).replace(/\\/g, "/");
			broadcast({ type: "notify", level: "info", text: t("已导出至 {path}", { path: rel }) });
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			broadcast({ type: "notify", level: "error", text: t("导出失败：{error}", { error: msg }) });
		}
		return;
	}

	// 只有已注册的命令可走命令通道。路径、// 与未知斜杠文本仍是当前模式的用户输入，
	// 必须经过台上的上下文投影，不能落入裸 pi 生成。
	// 与 AgentSession 的命令解析相同：命令名止于第一个 ASCII 空格。
	const commandName = trimmed.startsWith("/") ? trimmed.slice(1).split(" ", 1)[0] : undefined;
	const isCommand = !!commandName && !!session.extensionRunner.getCommand(commandName);
	if (!isCommand) {
		broadcast({
			type: "message",
			message: { channel: "user", name: names.userName, text: trimmed, ...(stage.mode !== "roleplay" ? { mode: stage.mode } : {}) },
		});
		// 流式中送达的输入由引擎排队到本拍结束（RP 语境：不打断正在进行的叙事）
		await stage.performTurn(trimmed, takeDirectorNote());
		return;
	}
	const destructiveSlash = new Set(["rewind", "back", "drop", "editreply", "reroll", "greeting", "swipe", "branch", "load"]);
	if (commandName && destructiveSlash.has(commandName.toLowerCase())) {
		await stage?.cancelScribe();
	} else {
		await stage?.waitForScribe();
	}
	await session.prompt(trimmed, session.isStreaming ? { streamingBehavior: "followUp" } : undefined);
	// 斜杠命令可能改写历史（/rewind /reroll）或注入消息：全量对齐
	{
		// V3 扮演模式：/rewind /back /drop /editreply /branch /load 等修改树结构后，同步受管扮演文件到 story/*.md
		if (stage?.mode !== "agent" && commandName && destructiveSlash.has(commandName.toLowerCase())) {
			const chatDir = storyChatDir();
			if (chatDir && isV3WorkspaceDir(chatDir)) {
				try {
					syncStoryFromRoleplayBranch(
						chatDir,
						session.sessionManager.getEntries() as BranchEntryLike[],
						session.sessionManager.getBranch() as BranchEntryLike[],
						{
							userName: names.userName,
							commitMessage: t("执行 /{cmd} 同步正文", { cmd: commandName.toLowerCase() }),
							syncGreeting: commandName.toLowerCase() === "greeting",
							appendBackfillMap: (map) => {
								session.sessionManager.appendCustomEntry(STORY_BACKFILL_TYPE, { map });
								session.sessionManager.flush();
							},
						},
					);
				} catch {
					/* ignore */
				}
				syncRoleplayBranchToWorkspaceStore();
				scheduleWorkspaceVectorSync(chatDir, 50);
			}
		}
		resyncAll();
	}
};

/** 流式中禁止的操作统一挡下 */
const refuseWhileStreaming = (ws: WebSocket, what: string): boolean => {
	if (!storyStreaming()) return false;
	ws.send(JSON.stringify({ type: "notify", level: "warning", text: t("请等当前回复完成（或先停止），再{what}", { what }) } satisfies ServerFrame));
	return true;
};

// ---------- 会话-卡绑定（PLAN-PHASE3 §2.1）：读文件头解析 rp-card，mtime 缓存 ----------

const cardCache = new Map<string, { mtimeMs: number; info: { card: string; name: string } | null }>();
const sessionDirListCache = new Map<string, { sig: string; items: Awaited<ReturnType<typeof SessionManager.listAll>> }>();

const listSessionsInDirCached = async (dirPath: string) => {
	try {
		const files = readdirSync(dirPath).filter((f) => f.endsWith(".jsonl")).sort();
		if (files.length === 0) return [];
		const parts: string[] = [];
		for (const f of files) {
			try {
				const st = statSync(join(dirPath, f));
				parts.push(`${f}:${st.mtimeMs}:${st.size}`);
			} catch {
				// 忽略并发消失的临时文件
			}
		}
		const sig = parts.join("|");
		const hit = sessionDirListCache.get(dirPath);
		if (hit && hit.sig === sig) return hit.items;
		const items = await SessionManager.listAll(dirPath);
		sessionDirListCache.set(dirPath, { sig, items });
		return items;
	} catch {
		return [];
	}
};

const readSessionCard = (path: string, mtimeMs: number): { card: string; name: string } | null => {
	const cached = cardCache.get(path);
	if (cached && cached.mtimeMs === mtimeMs) return cached.info;
	// 扫描实现在 src/session-scan.ts（迁移器按同一判据给会话分卡）；这里只管 mtime 缓存
	const info = readSessionCardInfo(path);
	cardCache.set(path, { mtimeMs, info });
	return info;
};

/** 会话路径是否为当前打开（Windows 路径大小写/斜杠差异时 path=== 会失败） */
const isSameSessionPath = (a: string | undefined, b: string | undefined): boolean => {
	if (!a || !b) return false;
	const n = (p: string) => normalize(p).replace(/\\/g, "/").toLowerCase();
	return n(a) === n(b);
};

/**
 * 仅列**当前角色卡**下的会话（全部对话按卡绑定，不再有「未标记」分组）。
 * - 有 rp-card 且路径=当前卡 → 列出
 * - 其他卡 → 隐藏（即使是「当前打开」也不把同卡以外的旁支拉进列表）
 * - 无标记：不列入（session_start 会补写）
 * - 当前打开且绑定当前卡：标 current；当前打开却属其它卡：不列入（应已被 switchToCard 切走）
 * - 列表为空且进程有打开会话 → 兜底补一条「当前会话」
 */
const sessionInfos = async () => {
	// 每次列表前刷新卡路径，避免换卡后仍用旧 cardPath 滤错
	refreshNamesFromConfig();
	// 两层布局：当前卡是 cards/ 卡文件夹 ⇒ 会话散在各子项目里，聚合起来
	// （rp-card 过滤退役——子项目目录本身就是归属）；否则走老路径（pi 默认目录 + 卡过滤）。
	const chatEntries = chatSessionsOf(cwd, cardPath);
	// pi 的 listAll/list 只收**目录**（listSessionsFromDir 会 readdir）——传会话文件会
	// ENOTDIR 被吞、返回空。按子项目去重目录再列（带 mtime/size 缓存避免未变会话重复整读 JSONL）。
	const all = chatEntries
		? (await Promise.all([...new Set(chatEntries.map((e) => dirname(e.path)))].map((p) => listSessionsInDirCached(p)))).flat()
		: await SessionManager.list(cwd);
	// 两层布局：会话文件所在目录即其子项目的会话目录——目录→chatId 一张表。
	// 用 chatsOfCard 全量子项目建表（含还没有会话文件的空项目）——否则新建项目后的
	// 当前会话（惰性、未落盘）认不出所属项目，会游离在树外。
	const chatOfDir = new Map<string, string>();
	if (chatEntries) for (const c of chatsOfCard(cwd, cardPath) ?? []) chatOfDir.set(c.sessionsDir, c.id);
	const chatIdOf = (p: string): string | undefined => chatOfDir.get(dirname(p));
	const curFile = session.sessionFile;
	const curId = session.sessionId;
	const list: Array<{
		path: string;
		id: string;
		name?: string;
		firstMessage: string;
		modified: number;
		messageCount: number;
		current: boolean;
		preview?: string;
		cardName: string;
		card?: string;
		chatId?: string;
	}> = [];
	const belongsHere = (card: string | undefined) => {
		if (!cardPath) return false; // 未配置卡：不铺开历史
		return sameCardPath(card, cardPath, cwd);
	};
	for (const s of all) {
		const mtime = s.modified instanceof Date ? s.modified.getTime() : Number(s.modified) || 0;
		const isCurrent = s.id === curId || isSameSessionPath(s.path, curFile);
		// 两层布局不过滤：文件在这张卡的子项目目录里就是这张卡的，不必整读 JSONL 扫描 rp-card。
		// 老布局严格按卡过滤：其它卡一律不出现（含「当前打开却属其它卡」——由换卡流程切会话）。
		let info: { card: string; name: string } | null = null;
		if (!chatEntries) {
			if (cardCache.has(s.path)) {
				const c = cardCache.get(s.path)!;
				if (c.mtimeMs !== mtime) cardCache.delete(s.path);
			}
			info = readSessionCard(s.path, mtime);
			if (!info || !belongsHere(info.card)) {
				// 仅当「当前会话尚未打上标记」时保留入口，避免新建后列表空白
				if (!(isCurrent && !info && cardPath)) continue;
			}
		}
		const preview = readSessionPreview(s.path, mtime);
		const chatId = chatIdOf(s.path);
		list.push({
			path: s.path,
			id: s.id,
			...(s.name ? { name: s.name } : {}),
			firstMessage: s.firstMessage,
			modified: mtime,
			messageCount: s.messageCount,
			current: isCurrent,
			...(preview ? { preview } : {}),
			cardName: info?.name || names.charName,
			...(info?.card ? { card: info.card } : cardPath ? { card: cardPath } : {}),
			...(chatId ? { chatId } : {}),
		});
	}
	// 兜底：列表里没有任何 current，但进程确有打开会话 → 按 id/路径补一条（须属当前卡或无标记）
	if (curId && !list.some((x) => x.current)) {
		const mine = all.find((s) => s.id === curId || isSameSessionPath(s.path, curFile));
		if (mine) {
			const mtime = mine.modified instanceof Date ? mine.modified.getTime() : Number(mine.modified) || 0;
			const info = readSessionCard(mine.path, mtime);
			// 打开中的会话若明确属于其它卡：不塞进本卡列表（避免「切卡后仍见旧卡」）
			if (info && !belongsHere(info.card)) {
				// skip foreign current
			} else {
				const preview = readSessionPreview(mine.path, mtime);
				const chatId = chatIdOf(mine.path);
				const existing = list.find((x) => x.id === mine.id || isSameSessionPath(x.path, mine.path));
				if (existing) {
					existing.current = true;
				} else {
					list.push({
						path: mine.path,
						id: mine.id,
						...(mine.name ? { name: mine.name } : {}),
						firstMessage: mine.firstMessage,
						modified: mtime,
						messageCount: mine.messageCount,
						current: true,
						...(preview ? { preview } : {}),
						cardName: info?.name || names.charName,
						...(info?.card ? { card: info.card } : cardPath ? { card: cardPath } : {}),
						...(chatId ? { chatId } : {}),
					});
				}
			}
		} else if (!chatEntries || chatOfDir.has(session.sessionManager.getSessionDir())) {
			// 惰性落盘：首条 assistant 前会话文件可能尚未出现在 SessionManager.list
			let cardName = names.charName;
			let boundCard = cardPath;
			try {
				const entries = session.sessionManager.getEntries() as Array<{
					type?: string;
					customType?: string;
					data?: { name?: string; card?: string };
				}>;
				for (let i = entries.length - 1; i >= 0; i--) {
					const e = entries[i];
					if (e?.type === "custom" && e.customType === "rp-card") {
						if (typeof e.data?.name === "string" && e.data.name) cardName = e.data.name;
						if (typeof e.data?.card === "string" && e.data.card) boundCard = e.data.card;
						break;
					}
				}
			} catch {
				// 极早期生命周期：回落显示名
			}
			if (!boundCard || belongsHere(boundCard)) {
				let messageCount = 0;
				try {
					messageCount = session.messages?.length ?? 0;
				} catch {
					messageCount = 0;
				}
				const chatId = chatIdOf(curFile || "");
				list.push({
					path: curFile || "",
					id: curId,
					firstMessage: "",
					modified: Date.now(),
					messageCount,
					current: true,
					cardName,
					...(boundCard ? { card: boundCard } : {}),
					...(chatId ? { chatId } : {}),
				});
			}
		}
	}
	list.sort((a, b) => b.modified - a.modified);
	return list;
};

const listSessions = async (): Promise<ServerFrame> => {
	// 两层布局附子项目清单（含空子项目，前端两层树用）；老布局不带 chats ⇒ 前端回落扁平列表
	const chats = chatsOfCard(cwd, cardPath);
	return {
		type: "sessions",
		list: await sessionInfos(),
		...(chats
			? {
					chats: chats.map((c) => ({
						id: c.id,
						...(c.meta.name ? { name: c.meta.name } : {}),
						createdAt: c.meta.createdAt,
						modified: c.modified,
						sessionCount: c.sessionCount,
						...(c.meta.mode === "agent" ? { mode: "agent" as const } : {}),
					})),
				}
			: {}),
	};
};

// ---------- 会话文件辅助（预览/重命名/删除/搜索——面板重做 PLAN-PANELS §2.1） ----------

/** 读文件尾部若干字节（末条消息预览用；大会话不整读） */
const readFileTail = (path: string, bytes = 65536): string => {
	const fd = openSync(path, "r");
	try {
		const size = statSync(path).size;
		const start = Math.max(0, size - bytes);
		const buf = Buffer.alloc(size - start);
		const n = readSync(fd, buf, 0, buf.length, start);
		return buf.toString("utf8", 0, n);
	} finally {
		closeSync(fd);
	}
};

/** 从会话条目提取正文文本（user/assistant 消息；其余条目返回 null） */
const entryMsgText = (entry: unknown): string | null => {
	const e = entry as { message?: unknown; role?: unknown; content?: unknown } | null;
	const m = (e?.message ?? e) as { role?: unknown; content?: unknown } | null;
	if (!m || (m.role !== "assistant" && m.role !== "user")) return null;
	if (typeof m.content === "string") return m.content;
	if (Array.isArray(m.content)) {
		const t = m.content
			.map((p) => (p && typeof p === "object" && (p as { type?: unknown }).type === "text" ? String((p as { text?: unknown }).text ?? "") : ""))
			.filter(Boolean)
			.join(" ");
		return t || null;
	}
	return null;
};

const previewCache = new Map<string, { mtimeMs: number; text: string }>();

/** 末条消息预览（ST 过去聊天信息密度，借鉴项）：尾部扫描最后一条 user/assistant 正文 */
const readSessionPreview = (path: string, mtimeMs: number): string => {
	const cached = previewCache.get(path);
	if (cached && cached.mtimeMs === mtimeMs) return cached.text;
	let text = "";
	try {
		const lines = readFileTail(path).split(/\r?\n/);
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i].trim();
			if (!line) continue;
			try {
				const t = entryMsgText(JSON.parse(line));
				if (t?.trim()) {
					text = t.replace(/\s+/g, " ").trim().slice(0, 80);
					break;
				}
			} catch {
				// 尾部截断的半行：跳过
			}
		}
	} catch {
		// 文件读取失败：无预览
	}
	previewCache.set(path, { mtimeMs, text });
	return text;
};

/** 校验路径确属本项目（或卡库内其他合法卡）会话清单（所有会话文件操作的门），返回清单项 */
const assertListedSession = async (path: string) => {
	const dirSet = new Set<string>();
	const curEntries = chatSessionsOf(cwd, cardPath);
	if (curEntries) {
		for (const e of curEntries) dirSet.add(dirname(e.path));
	}
	for (const space of listCardSpaces(cwd)) {
		const entries = chatSessionsOf(cwd, `cards/${space.folder}`);
		if (entries) {
			for (const e of entries) dirSet.add(dirname(e.path));
		}
	}
	for (const ws of listWorkspaces(cwd)) {
		if (existsSync(ws.paths.sessionsDir)) dirSet.add(ws.paths.sessionsDir);
		if (existsSync(ws.paths.agentSessionsDir)) dirSet.add(ws.paths.agentSessionsDir);
	}
	const gSessions = globalSessionsDir(cwd);
	if (existsSync(gSessions)) dirSet.add(gSessions);
	const all = dirSet.size > 0
		? (await Promise.all([...dirSet].map((p) => SessionManager.listAll(p)))).flat()
		: await SessionManager.list(cwd);
	let found = all.find((s) => isSameSessionPath(s.path, path));
	if (!found && dirSet.size > 0) {
		// 兼容不在 cards/ 中的旧布局会话
		const legacy = await SessionManager.list(cwd);
		found = legacy.find((s) => isSameSessionPath(s.path, path));
	}
	if (!found) throw new Error(t("不是本项目的会话文件"));
	return found;
};

wss.on("connection", (ws, req) => {
	// 访问密码闸门：WS 与 REST 同一套 Cookie 凭据
	if (!requestAuthed(req)) {
		ws.close(4401, "unauthorized");
		return;
	}
	const wsRemote = req.socket?.remoteAddress || "unknown";
	const wsUa = String(req.headers["user-agent"] || "").replace(/\s+/g, " ").slice(0, 80);
	clients.add(ws);
	wsAlive.set(ws, true);
	ws.on("pong", () => wsAlive.set(ws, true));
	ws.send(JSON.stringify(helloFrame()));
	// hello already restores the active beat and its stream; another start would erase that snapshot.
	// 在线更新状态与当前版本/部署环境：新连接无条件同步一次，避免已是最新版时前端缺版本号与环境标识
	ws.send(JSON.stringify({ type: "update", update: updateFramePayload() } satisfies ServerFrame));
	// 断线重连 / 新端接入：补发当前挂起的决策询问（未决卡不随 hello 历史走）
	for (const [id, p] of pendingChoices) ws.send(JSON.stringify(choiceFrame(id, p)));
	for (const request of cardPreviews.pending()) ws.send(JSON.stringify({ type: "card_preview", ...request }));
	for (const request of screenshots.pending()) ws.send(JSON.stringify({ type: "screenshot", ...request }));

	ws.on("message", (data) => {
		wsAlive.set(ws, true); // 任何入站帧都算活着——前端 20s 应用层 ping 覆盖 pong 迟到的情况
		void (async () => {
			let frame: ClientFrame;
			try {
				frame = JSON.parse(String(data)) as ClientFrame;
			} catch {
				return;
			}
			try {
					switch (frame.type) {
						case "draft_history": {
							const draft = stage.getWorkspaces().find((d) => d.id === frame.id);
							if (!draft) throw new Error(t("当前分支没有这份稿件。"));
							ws.send(JSON.stringify({ type: "draft_history", id: draft.id, revisions: draft.revisions } satisfies ServerFrame));
							break;
						}
						case "draft_restore": {
							if (stage.getWorkspace()?.id !== frame.id) throw new Error(t("只能恢复当前拍的稿件版本。"));
						const restored = stage.restoreDraft(frame.id, frame.version, frame.expectedVersion);
						if (restored.entryId) {
							resyncAll();
							}
							broadcast({ type: "draft_workspace", workspace: workspaceView(restored), streaming: stage.isStreaming });
							break;
						}
					case "prompt": {
						const text = String(frame.text ?? "").trim();
						if (text) {
							if (Array.isArray(frame.runtimeInjections)) stage?.setRuntimeInjections(frame.runtimeInjections);
							await handlePrompt(text);
						}
						break;
					}
					case "abort": {
						// 强制停止：按下即收敛 UI/选择卡，再撕掉本拍（台上引擎 + 旧循环）
						console.warn(
							`[liyuan] WS abort frame received from=${wsRemote} ua="${wsUa}" stageStreaming=${stage.isStreaming} sessionStreaming=${session.isStreaming}`,
						); // i18n-ignore：诊断日志
						for (const id of [...pendingChoices.keys()]) settleChoice(id, { stop: true });
						if (session.isStreaming && !stage.isStreaming) broadcast({ type: "agent", state: "end" });
						stage.abort(`ws:client-abort(${wsRemote})`); // 引擎自会以 aborted 谢幕（半拍正文保留）
						void session.abort().catch((err) => {
							console.error(`[liyuan] abort 失败：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：终端日志
						});
						break;
					}
					case "reroll": {
						if (refuseWhileStreaming(ws, t("重新生成"))) return;
						const tText = String(frame.text ?? "").trim();
						if (stage?.mode === "agent") {
							const userId = lastStoryUserId();
							if (!userId) {
								broadcast({ type: "notify", level: "error", text: t("没有可重新生成的用户输入") });
								break;
							}
							const rawBranch = session.sessionManager.getBranch() as Array<{ id?: string; parentId?: string | null }>;
							const userEntry = rawBranch.find((e) => e.id === userId);
							if (!userEntry) {
								broadcast({ type: "notify", level: "error", text: t("没有可重新生成的用户输入") });
								break;
							}
							const chatDir = agentChatDir();
							if (chatDir) {
								if (isV3WorkspaceDir(chatDir)) {
									const repo = new WorkspaceRepo(chatDir);
									const all = repo.list();
									let hitIdx = -1;
									for (let i = all.length - 1; i >= 0; i--) {
										if (all[i]!.turnId === userId) {
											hitIdx = i;
											break;
										}
									}
									if (hitIdx >= 0) {
										const fileTarget = all[hitIdx - 1];
										if (fileTarget) repo.restore(fileTarget.id, { scope: "story", actor: "user" });
										else {
											for (const f of listStoryFiles(storyDirectory(chatDir))) {
												try { rmSync(join(storyDirectory(chatDir), f.name)); } catch {}
											}
										}
										invalidateWorkspaceRecapIfStale(chatDir);
										scheduleWorkspaceVectorSync(chatDir, 50);
									}
								} else {
									const history = new StoryHistory(chatDir);
									const all = history.list();
									const hit = all.find((c) => c.turnId === userId);
									if (hit) {
										const idx = all.findIndex((c) => c.id === hit.id);
										const fileTarget = all[idx - 1];
										if (fileTarget) history.restore(fileTarget.id);
										else {
											for (const f of listStoryFiles(storyDirectory(chatDir))) {
												try { rmSync(join(storyDirectory(chatDir), f.name)); } catch {}
											}
										}
									}
								}
							}
							await stage?.cancelScribe();
							if (tText) {
								const parent = userEntry.parentId ?? null;
								if (parent === null) session.sessionManager.resetLeaf();
								else session.setLeaf(parent);
								resyncAll();
								broadcast({
									type: "message",
									message: { channel: "user", name: names.userName, text: tText, mode: "agent" },
								});
								await stage.performTurn(tText);
							} else {
								session.setLeaf(userId);
								resyncAll();
								await stage.regenerate();
							}
							break;
						}
						if (Array.isArray(frame.runtimeInjections)) stage?.setRuntimeInjections(frame.runtimeInjections);
						// 无参 = ST sibling 变体；有参 = 改用户文案后整轮重来（扩展 /reroll）
						await handlePrompt(tText ? `/reroll ${tText}` : "/reroll");
						break;
					}
					case "swipe": {
						if (refuseWhileStreaming(ws, t("切换回复变体"))) return;
						const dir = frame.dir === "prev" || frame.dir === "next" || frame.dir === "new" ? frame.dir : "next";
						if (Array.isArray(frame.runtimeInjections) && dir !== "prev") {
							stage?.setRuntimeInjections(frame.runtimeInjections);
						}
						await handleSwipe(dir);
						if (dir === "prev") stage?.setRuntimeInjections([]);
						break;
					}
					case "compact":
						if (refuseWhileStreaming(ws, t("压缩上下文"))) return;
						await hostCompact();
						break;
					case "sessions":
						ws.send(JSON.stringify(await listSessions()));
						break;
					case "open": {
						if (refuseWhileStreaming(ws, t("切换会话"))) return;
						const path = String(frame.path ?? "");
						if (!path || path === session.sessionFile) return;
						await assertListedSession(path);
						await stage?.waitForScribe();
						const targetDir = dirname(path);
						const targetWsDir = chatDirOfSessionDir(targetDir);
						const pickedMode: "roleplay" | "agent" = chatModeOfSessionDir(targetDir) === "agent" ? "agent" : "roleplay";
						if (targetWsDir && isV3WorkspaceDir(targetWsDir)) {
							const meta = readWorkspaceMeta(targetWsDir);
							if (meta) {
								writeWorkspaceMeta(targetWsDir, { ...meta, mode: pickedMode, lastMode: pickedMode, updatedAt: new Date().toISOString() });
							}
						}
						await openSessionFileSafe(path, targetDir);
						if (pickedMode === "roleplay") {
							syncRoleplayBranchToWorkspaceStore();
						}
						broadcast(await listSessions());
						broadcast({ type: "notify", level: "info", text: t("已切换会话") });
						break;
					}
					case "new":
						if (refuseWhileStreaming(ws, t("新建会话"))) return;
						await stage?.waitForScribe();
						if (isGlobalSessionActive()) {
							const gName = typeof frame.name === "string" ? frame.name.trim() || undefined : undefined;
							await restHost.createGlobalSession!(gName ? { name: gName } : undefined);
							return;
						}
						// 幂等短路（8/29）：当前已是干净的新会话（分支上没有任何剧情 user 消息）时，
						// 再建一个**语义等价**——同一张卡、同样的开局——却要付一次 hello 帧的全量界面
						// 重建（messages 整体替换 + 卡皮肤重挂 + 会话列表清空重拉），还在会话列表里
						// 堆一个空会话。这正是「哪怕单纯重复点击也刷新一次」的来源。
						// 幂等短路只对老布局成立（同 sessionDir 下再建一个语义等价的空会话是浪费）；
						// cards/ 卡上「新开对话」永远是新子项目，没有等价一说，不短路。
						if (!lastStoryUserId() && !resolveCardSpace(cwd, cardPath) && !resolveWorkspace(cwd, cardPath)) {
							ws.send(JSON.stringify({ type: "notify", level: "info", text: t("当前已是新会话") } satisfies ServerFrame));
							return;
						}
						// 两层布局：完全新开对话＝新建一个子项目——给 runtime 换一个
						// 新 sessionDir 上的干净会话（换 runtime 是 pi 提供的唯一切 sessionDir 通道，
						// switchSession 只能在既有文件间切）。同一子项目里再开会话＝
						// 「第二个窗口继续聊」，由 switchSession/open 承担。老布局走 runtime.newSession()。
						// name＝新建项目弹窗起的名（缺省前端已给「新建对话（N）」默认名）。
						const newName = typeof frame.name === "string" ? frame.name.trim() || undefined : undefined;
						// mode:"agent"＝新建一个 agent 子项目（docs/PLAN-AGENT-MODE.md §5.1：形态在建项目时定）；老布局不支持
						const newMode = frame.mode === "agent" ? "agent" : undefined;
						const freshDir = newChatSessionDir(cwd, cardPath, newName, newMode);
						if (newMode && !freshDir) {
							ws.send(JSON.stringify({ type: "notify", level: "error", text: t("agent 模式只在 cards/ 的子项目里可用") } satisfies ServerFrame));
							return;
						}
						if (freshDir) {
							const activeWs = resolveWorkspace(cwd, cardPath);
							// V3 扮演模式新建会话（重开新局）：先备份当前 story/ 为检查点（历史可随时恢复），再清空旧正文，
							// 防止上一局 story/*.md 串进新扮演会话的上下文；写作模式新建讨论会话则保留 story/*.md 不动。
							const targetIsAgent = newMode === "agent" || chatModeOfSessionDir(freshDir) === "agent";
							if (activeWs && !targetIsAgent) {
								resetV3RoleplayWorkspaceForNewSession(activeWs.dir);
							}
							// agent 子项目：用户选的开场白落成稿子第一个文件（docs/PLAN-AGENT-CODING.md §十三）——素材进稿子是用户的动作，不是注入
							if (newMode && Number.isInteger(frame.greeting) && frame.greeting! >= 0) {
								const chatDir = chatDirOfSessionDir(freshDir);
								let charName = "";
								let pool: string[] = [];
								if (activeWs) {
									const wsCard = readWorkspaceCardData(activeWs.dir).card;
									charName = wsCard.name;
									pool = [wsCard.firstMes, ...wsCard.alternateGreetings];
								} else {
									const card = loadCardFile(isAbsolute(cardPath) ? cardPath : join(cwd, cardPath));
									charName = card.name;
									pool = [card.firstMes, ...card.alternateGreetings];
								}
								const mes = pool[frame.greeting!];
								if (chatDir && typeof mes === "string" && mes.trim()) {
									const dir = storyDirectory(chatDir);
									mkdirSync(dir, { recursive: true });
									writeFileSync(join(dir, "000-开场.md"), applyMacros(mes, { charName, userName: loadConfig(cwd).userName }), "utf8"); // i18n-ignore：稿子文件名是协议
									commitUnifiedHistory(chatDir, { actor: "roleplay", author: "user", message: t("开场白落成第一个文件"), coalesceWindowMs: 0 });
								}
							}
							await replaceRuntimeForSessionDir(SessionManager.create(cwd, freshDir), "new");
							resyncAll();
						} else {
							await runtime.newSession();
						}
						broadcast(await listSessions());
							broadcast({ type: "notify", level: "info", text: t("已新建会话") });
						break;
					case "story_restore": {
						// 统一按作用域恢复：V3 走 WorkspaceRepo（repoScope: story / card / all）；老布局走 StoryHistory。
						if (refuseWhileStreaming(ws, t("恢复"))) return;
						await stage?.cancelScribe();
						const chatDir = storyChatDir();
						if (!chatDir) throw new Error(t("当前工作区无正文目录"));
						if (isV3WorkspaceDir(chatDir)) {
							const repo = new WorkspaceRepo(chatDir);
							const all = repo.list();
							const target = all.find((c) => c.id === String(frame.checkpointId ?? ""));
							if (!target) throw new Error(t("没有这个检查点"));
							const both = stage?.mode === "agent" && frame.scope === "both" && !!target.turnId;
							const repoScope: "story" | "card" | "all" =
								frame.repoScope === "story" || frame.repoScope === "card" || frame.repoScope === "all"
									? frame.repoScope
									: both
										? "all"
										: "story";
							if (both) {
								const branch = session.sessionManager.getBranch() as Array<{ id?: string; parentId?: string | null }>;
								const at = branch.findIndex((e) => e.id === target.turnId);
								if (at < 0) throw new Error(t("那轮输入不在当前会话里，只能恢复文件"));
								const parent = branch[at]!.parentId ?? null;
								if (parent !== session.sessionManager.getLeafId()) {
									if (parent === null) session.sessionManager.resetLeaf();
									else {
										const result = await session.navigateTree(parent, { summarize: false });
										if (result.cancelled) return;
									}
								}
							}
							const idx = all.findIndex((c) => c.id === target.id);
							const fileTarget = both ? all[idx - 1] : target;
							let cp: Checkpoint | undefined;
							if (fileTarget) {
								const restored = repo.restore(fileTarget.id, { scope: repoScope, actor: "user" });
								cp = repoCommitToStoryCheckpoint(restored.commit);
							} else if (repoScope === "story" || repoScope === "all") {
								for (const f of listStoryFiles(storyDirectory(chatDir))) rmSync(join(storyDirectory(chatDir), f.name));
							}
							if (!cp && both) {
								cp = commitUnifiedHistory(chatDir, {
									actor: "user",
									author: "user",
									message: t("回到「{message}」之前", { message: target.message }),
									restoredFrom: target.id,
									force: true,
									coalesceWindowMs: 0,
								});
							}
							if (cp) {
								const { files: _files, ...lite } = cp;
								session.sessionManager.appendCustomEntry(STORY_CHECKPOINT_TYPE, lite);
								session.sessionManager.flush();
							}
							afterWorkspaceRepoRestored(chatDir, repoScope);
							broadcast({
								type: "notify",
								level: "info",
								text: both
									? t("已恢复文件并回到那次输入之前。")
									: repoScope === "card"
										? t("已仅恢复设定与界面文件（正文不受影响）。")
										: repoScope === "all"
											? t("已恢复全部工作区文件。")
											: t("已恢复正文文件；讨论与设定不变。"),
							});
							break;
						}
						const history = new StoryHistory(chatDir);
						const target = history.get(String(frame.checkpointId ?? ""));
						if (!target) throw new Error(t("没有这个检查点"));
						const both = stage?.mode === "agent" && frame.scope === "both" && !!target.turnId;
						if (both) {
							// 目标＝那轮 user 条目的父节点：那次输入还没发出的状态。底层仍是 pi 的叶子移动，但不提供树导航入口。
							const branch = session.sessionManager.getBranch() as Array<{ id?: string; parentId?: string | null }>;
							const at = branch.findIndex((e) => e.id === target.turnId);
							if (at < 0) throw new Error(t("那轮输入不在当前会话里，只能恢复文件"));
							const parent = branch[at]!.parentId ?? null;
							if (parent !== session.sessionManager.getLeafId()) {
								if (parent === null) session.sessionManager.resetLeaf(); // 那轮是首条输入：回到空树
								else {
									const result = await session.navigateTree(parent, { summarize: false });
									if (result.cancelled) return;
								}
							}
						}
						// 文件回到「那次改动之前」（both）或「那次改动之后」（files）——both 是回到输入前，文件也该是输入前的样子
						const all = history.list();
						const idx = all.findIndex((c) => c.id === target.id);
						const fileTarget = both ? all[idx - 1] : target;
						let cp: Checkpoint | undefined;
						if (fileTarget) cp = history.restore(fileTarget.id) ?? undefined;
						else {
							// 第一条检查点之前＝空稿子
							for (const f of listStoryFiles(storyDirectory(chatDir))) rmSync(join(storyDirectory(chatDir), f.name));
						}
						// both 且文件本来就一样：仍落一条空改动的检查点——树上要有它，pi 重载时叶子才停在截断处（叶子＝文件里最后一条）
						if (!cp && both) cp = history.commit({ author: "user", message: t("回到「{message}」之前", { message: target.message }), restoredFrom: target.id, force: true });
						if (cp) {
							const { files: _files, ...lite } = cp;
							session.sessionManager.appendCustomEntry(STORY_CHECKPOINT_TYPE, lite);
							session.sessionManager.flush();
						}
						resyncAll();
						broadcast({ type: "notify", level: "info", text: both ? t("已恢复文件并回到那次输入之前。") : t("已恢复文件；讨论不变。") });
						break;
					}
					case "story_checkpoint": {
						if (refuseWhileStreaming(ws, t("保存检查点"))) return;
						const chatDir = storyChatDir();
						if (!chatDir) throw new Error(t("当前工作区无正文目录"));
						const msg = (frame.message ?? "").trim() || t("手动存档");
						const cp = commitUnifiedHistory(chatDir, { actor: "user", author: "user", message: msg, force: true, coalesceWindowMs: 0 });
						if (cp) {
							const { files: _files, ...lite } = cp;
							session.sessionManager.appendCustomEntry(STORY_CHECKPOINT_TYPE, lite);
							session.sessionManager.flush();
						}
						resyncAll();
						broadcast({ type: "notify", level: "info", text: t("已保存检查点「{name}」", { name: msg }) });
						break;
					}
					case "switch_mode": {
						if (refuseWhileStreaming(ws, t("切换模式"))) return;
						const targetMode: "roleplay" | "agent" = frame.mode === "agent" ? "agent" : "roleplay";
						await switchConversationMode(targetMode);
						break;
					}
					case "ping":
						break;
					case "choice_reply": {
						const id = String(frame.id ?? "");
						if (!pendingChoices.has(id)) return; // 已被他端应答/超时收敛
						if (frame.stop) {
							// 停止本回合：先收敛留痕（防重入），再中止当前生成，笔还给用户
							settleChoice(id, { stop: true });
							await session.abort();
						} else {
							const answers: AskAnswerItem[] | undefined = Array.isArray(frame.answers) && frame.answers.length > 0
								? frame.answers
								: undefined;
							const rawVal = String(frame.value ?? "").trim();
							const value = rawVal || (answers ? formatAskAnswersText(answers, getUiLocale() === "en").trim() : "");
							if (!value && !answers) return; // 空应答忽略，卡片保持未决
							settleChoice(id, { value, ...(answers ? { answers } : {}) });
						}
						break;
					}
				}
			} catch (err) {
				broadcast({ type: "error", text: err instanceof Error ? err.message : String(err) });
			}
		})();
	});

	const dropWs = () => {
		clients.delete(ws);
	};
	ws.on("close", dropWs);
	ws.on("error", dropWs);
});

// ---------- 启动 ----------

/** 两条入口（HTTP / CLI）共用的启动尾巴：素材快照 + 装配对账 */
function bootSideEffects(opts?: { skipSnapshot?: boolean }): void {
	// 刀3：起一次素材快照（Web 模式启动全量对账；CLI 单次/管理指令跳过防冷启卡顿）
	if (!opts?.skipSnapshot) {
		try {
			const snap = assetVault(cwd).snapshot("startup");
			if (snap) bootLog(`[liyuan] 素材快照：${Object.keys(snap.files).length} 个文件`); // i18n-ignore：终端日志
		} catch (err) {
			console.error(`[liyuan] 素材快照失败：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：终端日志
		}
	}
	// 启动时对一次账：装载中的预设与挂载书的镜像（升级前的状态也算）落进卡文件，再刷一次装配
	void restHost.softRefreshConfig().catch(() => {});
}

if (cli) {
	void runCliLoop();
} else {
	httpServer.on("error", (err: NodeJS.ErrnoException) => {
		const hint =
			err.code === "EADDRINUSE"
				? `[liyuan] 端口 ${PORT} 已被占用，请更换 PORT 环境变量或关闭占用进程后重试。` // i18n-ignore：终端日志
				: `[liyuan] HTTP 服务启动失败：${err.message}`; // i18n-ignore：终端日志
		console.error(hint); // i18n-ignore：终端日志
		process.exitCode = 1;
	});
	wss.on("error", (err) => {
		console.error(`[liyuan] WebSocket 服务异常：${err.message}`); // i18n-ignore：终端日志
	});
	httpServer.listen(PORT, HOST, () => {
		const urls = [`http://localhost:${PORT}`];
		if (HOST === "0.0.0.0") {
			for (const list of Object.values(networkInterfaces())) {
				for (const ni of list ?? []) {
					if (ni.family === "IPv4" && !ni.internal) urls.push(`http://${ni.address}:${PORT}`);
				}
			}
		}
		console.log(`[liyuan] ${names.charName} 已就位（会话 ${session.sessionId.slice(0, 8)}…）`); // i18n-ignore：终端日志
		console.log(`[liyuan] agent 目录 ${agentHome}`); // i18n-ignore：终端日志
		for (const line of takeAgentMergeLog()) {
			console.log(`[liyuan] 迁移 ${line}`); // i18n-ignore：终端日志
		}
		console.log(`[liyuan] ${urls.join("  |  ")}（手机连同一 Wi-Fi 访问后者；勿暴露公网）`); // i18n-ignore：终端日志
		bootSideEffects();
	});
}

let shuttingDown = false;
const shutdown = async (exitCode = 0) => {
	if (shuttingDown) return;
	shuttingDown = true;
	try {
		unsubscribe?.();
		if (wsPingTimer) clearInterval(wsPingTimer);
		if (assetSnapshotTimer) clearInterval(assetSnapshotTimer);
		if (updateCheckTimer) clearTimeout(updateCheckTimer);
		stateWatcher.close();
		panelsWatcher.close();
		workspaceWatcher.dispose();
		for (const timer of vectorSyncTimers.values()) clearTimeout(timer);
		vectorSyncTimers.clear();
		cli?.close();
		if (!cli) {
			for (const ws of clients) ws.close();
			wss.close();
			httpServer.close();
		}
		await stage?.waitForScribe(5000);
		await runtime.dispose();
		await getMcpHub(cwd).closeAll();
	} finally {
		process.exit(exitCode);
	}
};
process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));

/** 应用 CLI 启动期上下文参数（--global / --workspace / --mode / --model），返回 false 表示参数解析或切换失败 */
async function applyCliStartupOptions(): Promise<boolean> {
	if (cliArgs.global) {
		if (!isGlobalSessionActive()) {
			if (cliArgs.newSession) await restHost.createGlobalSession!();
			else await restHost.openGlobalSession!();
		}
	} else if (cliArgs.workspace) {
		const list = listWorkspaces(cwd);
		const q = cliArgs.workspace.trim();
		const qLower = q.toLowerCase();
		const wsLabel = (w: (typeof list)[number]) => (w.meta.name || w.card.name || w.id).trim();
		const hit =
			list.find((w) => w.id === q || wsLabel(w) === q || w.card.name === q) ??
			list.find(
				(w) =>
					w.id.toLowerCase().includes(qLower) ||
					wsLabel(w).toLowerCase().includes(qLower) ||
					(w.card.name ?? "").toLowerCase().includes(qLower),
			);
		if (!hit) {
			cli!.emitEvent({ type: "error", text: `Workspace not found: ${q}` }, `[error] 未找到工作区：${q}`); // i18n-ignore：CLI 终端输出
			return false;
		}
		await restHost.switchWorkspace!(hit.id, { switchSession: !cliArgs.newSession });
	}
	if (!cliArgs.global && cliArgs.mode && stage.mode !== cliArgs.mode) {
		await switchConversationMode(cliArgs.mode);
	}
	if (!cliArgs.global && cliArgs.newSession && (cliArgs.workspace || cliArgs.mode)) {
		await controlExtraHost.createSession?.({ mode: stage.mode === "agent" ? "agent" : "roleplay" });
	}
	if (cliArgs.model) {
		const q = cliArgs.model.trim();
		const all = restHost.listModels().models;
		const slash = q.indexOf("/");
		const hit =
			slash > 0
				? all.find(
						(m) =>
							m.provider.toLowerCase() === q.slice(0, slash).trim().toLowerCase() &&
							(m.id.toLowerCase() === q.slice(slash + 1).trim().toLowerCase() || m.name.toLowerCase() === q.slice(slash + 1).trim().toLowerCase()),
					)
				: all.find((m) => m.id.toLowerCase() === q.toLowerCase() || m.name.toLowerCase() === q.toLowerCase());
		if (!hit) {
			cli!.emitEvent({ type: "error", text: `Model not found: ${q}` }, `[error] 未找到模型：${q}`); // i18n-ignore：CLI 终端输出
			return false;
		}
		await restHost.selectModel(hit.provider, hit.id);
	}
	return true;
}

/**
 * CLI 主循环（`--cli` / `-p` / `--api` / `--json`）：
 * - `--api`：进程内直调任意 /api/* 控制端点并按 ok 退出；
 * - `-p/--prompt`：单轮执行指定输入或斜杠命令（含轮末交接）并退出；
 * - 默认交互 REPL：一行输入 → 一拍，支持动态提示符与 Ctrl+C 分级中止。
 */
async function runCliLoop(): Promise<void> {
	let exitCode = 0;
	try {
		const okBoot = await applyCliStartupOptions();
		suppressCliStartupNoise = false;
		if (!okBoot) {
			await shutdown(1);
			return;
		}

		// 纯管理接口直调模式（零冷启快照、执行完毕立即按成败退出）
		if (cliArgs.api) {
			let body: unknown = undefined;
			if (cliArgs.api.bodyRaw !== undefined) {
				try {
					body = JSON.parse(cliArgs.api.bodyRaw);
				} catch (err) {
					const errMsg = err instanceof Error ? err.message : String(err);
					cli!.emitEvent({ type: "api_result", ok: false, status: 400, error: `Invalid JSON body: ${errMsg}` }, `[error] JSON 参数解析失败：${errMsg}`); // i18n-ignore：CLI 终端输出
					await shutdown(1);
					return;
				}
			}
			const res = await dispatchInProcessApi({
				method: cliArgs.api.method,
				path: cliArgs.api.path,
				...(body !== undefined ? { body } : {}),
				host: restHost,
				extra: controlExtraHost,
				caller: "cli",
				redactSecrets: !cliArgs.showSecrets,
			});
			cli!.emitEvent(
				{ type: "api_result", ok: res.ok, status: res.status, body: res.body },
				typeof res.body === "string" ? res.body : JSON.stringify(res.body, null, 2),
			);
			await shutdown(res.ok ? 0 : 1);
			return;
		}

		// 若存在默认启用 MCP，启动时同步等待就绪（消除 CLI 首拍 MCP 工具空窗）
		const wantMcp = mcpEnabledFromBranch(session.sessionManager.getBranch() as unknown[], RP_MCP_TYPE) ?? defaultSessionEnabledIds(cwd);
		if (wantMcp.length > 0) {
			try {
				await getMcpHub(cwd).sync(wantMcp);
			} catch {
				/* 单个 MCP 连不上不阻塞 CLI 启动 */
			}
		}

		// 单轮非交互模式（-p / --prompt）
		if (cliArgs.prompt !== undefined) {
			bootSideEffects({ skipSnapshot: true });
			lastTurnError = undefined;
			try {
				await handlePrompt(cliArgs.prompt);
				await flushDeferredHostActions();
				if (lastTurnError) exitCode = 1;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				cli!.emitEvent({ type: "error", text: msg }, `[error] ${msg}`);
				exitCode = 1;
			}
			await shutdown(exitCode);
			return;
		}

		// 交互式 REPL 模式
		const initSnap = await controlExtraHost.getStatusSnapshot!();
		const wsInfo = initSnap.workspace as { id?: string; name?: string } | null;
		const modelInfo = initSnap.model as { provider?: string; id?: string; thinkingLevel?: string } | null;
		const isGlobalBoot = initSnap.sessionScope === "global";
		const wsLabel = isGlobalBoot
			? "无工作区（独立会话）" // i18n-ignore：CLI 终端输出
			: wsInfo
				? `${wsInfo.name ?? wsInfo.id} (${wsInfo.id})`
				: String(loadConfig(cwd).card || "(未装载)"); // i18n-ignore：CLI 终端输出
		const modelLabel = modelInfo ? `${modelInfo.provider}/${modelInfo.id}` : "未配置"; // i18n-ignore：CLI 终端输出
		cli!.emitEvent(
			{ type: "ready", status: initSnap },
			[
				`[liyuan] CLI｜${isGlobalBoot ? "独立会话" : `工作区 ${wsLabel}`}｜模式 ${stage.mode === "agent" ? "写作(agent)" : "扮演(roleplay)"}｜模型 ${modelLabel}`, // i18n-ignore：CLI 终端输出
				"[liyuan] 输入内容直接对话；/help 查看全部命令；/status 查看状态；/global 管理独立会话；/api list 查看全量控制面；/exit 退出；Ctrl+C 停本拍", // i18n-ignore：CLI 终端输出
			].join("\n"),
		);
		for (const line of takeAgentMergeLog()) {
			cli!.out(`[liyuan] 迁移 ${line}`); // i18n-ignore：终端日志
		}
		// Ctrl+C 在 CLI 下按优先级分级中止：挂起选择卡 → stage → session → 退出
		process.removeAllListeners("SIGINT");
		process.on("SIGINT", () => {
			if (cli?.hasPendingAsk()) {
				cli.cancelPendingAsk();
				return;
			}
			if (stage.isStreaming) {
				cli?.out("[liyuan] 已请求停止本拍"); // i18n-ignore：终端日志
				stage.abort("process:SIGINT");
				return;
			}
			if (session.isStreaming) {
				cli?.out("[liyuan] 已请求停止当前操作"); // i18n-ignore：终端日志
				void session.abort();
				return;
			}
			void shutdown(0);
		});
		bootSideEffects({ skipSnapshot: true });

		const promptPrefix = (): string => {
			if (isGlobalSessionActive()) {
				return `[独立会话|agent] > `; // i18n-ignore：CLI 提示符
			}
			const ws = activeWorkspace();
			const name = ws?.meta.name || names.charName || "liyuan";
			const m = stage.mode === "agent" ? "写作" : "扮演"; // i18n-ignore：CLI 提示符
			return `[${name}|${m}] > `;
		};

		let inFlightStage: Promise<void> | null = null;
		for (;;) {
			const raw = await cli!.readLine(inFlightStage ? undefined : promptPrefix());
			if (raw === null) {
				if (inFlightStage) await inFlightStage;
				await flushDeferredHostActions();
				break;
			}
			const trimmed = raw.trim();
			if (!trimmed) continue;
			if (trimmed === "/exit" || trimmed === "/quit") {
				if (inFlightStage) await inFlightStage;
				await flushDeferredHostActions();
				break;
			}
			if (inFlightStage) await inFlightStage;
			const run = (async () => {
				try {
					await handlePrompt(trimmed);
					await flushDeferredHostActions();
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					cli!.emitEvent({ type: "error", text: msg }, `[error] ${msg}`);
				}
			})().finally(() => {
				if (inFlightStage === run) inFlightStage = null;
			});
			inFlightStage = run;
			// 同步控制命令（非流式）立即等待结束再打下一行提示符，保证提示符与输出不交错
			if (trimmed.startsWith("/")) {
				await run;
			}
		}
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		cli?.emitEvent({ type: "error", text: msg }, `[error] ${msg}`);
		exitCode = 1;
	}
	await shutdown(exitCode);
}
import { applyDraftRevisions } from "../src/stage/draft-projection.ts";
import type { TurnWorkspace } from "../src/stage/workspace.ts";
