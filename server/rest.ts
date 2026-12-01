/**
 * REST 层（PLAN-PHASE3 §4）：面板 CRUD 走 /api/*，请求-响应形态；流内容继续走 WS wire。
 *
 * D3 纪律：本模块零 pi import——凡需要触碰 pi 的操作（模型/凭据/会话重载/换卡/命令），
 * 通过 main.ts 注入的 RestHost 接口（纯平面类型）完成；本模块自己只做
 * HTTP 路由 + liyuan.config.json / liyuan-preset.json / 世界书 / 角色卡的领域层文件操作。
 *
 * 写入纪律（PLAN-PHASE3 §4）：写 liyuan.config.json / 预设前先备份 .bak；
 * 触发会话重载的写操作在流式中一律拒绝（409）。
 */

import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
	ensureAssetUsage,
	loadUsageOrder,
	normalizeAssetSort,
	recordAssetUsage,
	removeAssetUsage,
	renameAssetUsage,
} from "../src/usage-order.ts";
import { resolveBtwPersonaTemplates } from "../src/stage/btw.ts";

import {
	deleteChannelFromProfiles,
	deleteProfile,
	enableProfile,
	findModelEntry,
	listProfiles,
	loadAgentConfig,
	loadProfile,
	materializeEnvKeysInConfig,
	mergeModelEntries,
	mergeProfilesIntoActiveConfig,
	normalizeAgentConfig,
	normalizeModels,
	publicProvider,
	saveAgentConfig,
	saveProfile,
	seedProviderFromRuntime,
	syncAgentConfigToRuntime,
	type AgentModelEntry,
	type AgentProvider,
	type LiyuanAgentConfig,
} from "../src/agent-config.ts";
import {
	addCardGreeting,
	coverSidecarOf,
	deleteCardGreeting,
	exportCardFile,
	loadCardFile,
	loreEntriesForExport,
	mergeExportLore,
	moveCardGreeting,
	readCardRawJson,
	remapGreetingIndexAfterMove,
	setCardGreetings,
	updateCardFields,
	updateCardGreeting,
	type CardExportLoreMode,
	type CardExportEntry,
	type CardFieldPatch,
} from "../src/card.ts";
import {
	buildCardFrontSnapshot,
	setSkinEnabled,
	type CardFrontSnapshot,
} from "../src/cardfront.ts";
import { localizedCommands, RP_COMMANDS } from "../src/commands.ts";
import { setUiLocale, t } from "../src/i18n/index.ts";
import {
	getMemoryStatus,
	memoryClearStore,
	memoryDeleteChunk,
	memoryImportText,
	memoryListChunks,
	memoryManualAdd,
	memoryReembedScope,
	memoryRemoveStore,
	memorySearch,
	probeCloudEmbed,
	updateMemoryConfig,
	updateStoreConfig,
} from "../src/memory/index.ts";
import {
	CARDS_ROOT,
	DIRS,
	MEDIA_PREFIX,
	MEDIA_PREFIX_LEGACY,
	SKILLS_PREFIX,
	UPLOAD_PREFIX,
	UPLOAD_PREFIX_LEGACY,
	chatDirOf,
	insidePath,
	normalizeDataPath,
	resolveConfigPath,
	sameCardPath,
} from "../src/paths.ts";
import { createCardSpace, deleteChat, exportChatZip, importChatZip, isInternalChatWorkspacePath, listCardSpaces, listChatMarkdownAssets, listChats, loadCardConfig, renameChat, resolveCardSpace, saveCardConfig } from "../src/cardspace.ts";
import { scanSkillFiles, stageSkillRoot } from "../src/stage/materials.ts";
import { deleteStageSkill, saveStageSkill } from "../src/stage/skill-store.ts";
import type { WorldlineView } from "../src/worldline.ts";
import type { WireStoryFile } from "./wire.ts";
import type { FileDiff } from "../src/stage/story-history.ts";
import {
	appendLorebookFileEntry,
	applyDisabledLore,
	bookOfEntries,
	deleteLorebookFileEntry,
	exportStLorebook,
	keysFromTitle,
	loadLorebookFile,
	loreFingerprint,
	mergeEntries,
	mountedLorebookPaths,
	normalizeEntries,
	patchLorebookFileEntry,
	searchEntries,
	setMountedLorebooks,
	toggleDisabledLore,
	type LoreEntryPatch,
	type NewLoreEntryInput,
} from "../src/lorebook.ts";
import {
	clearPersonaAvatar,
	createPersona,
	deletePersona,
	findPersona,
	loadPersonas,
	personaForCard,
	savePersonaAvatar,
	savePersonas,
	updatePersona,
	type Persona,
} from "../src/personas.ts";
import {
	loadPresetDoc,
	patchPresetRaw,
	presetDocBlock,
	presetDocView,
	type PresetBlockPatch,
	type PresetDoc,
	type PresetPatch,
} from "../src/preset-doc.ts";
import {
	assembleForDeclareWithEjs,
	compilePresetWithEjs,
	declarePieceHash,
	declarePieces,
	declareTranslateReport,
	isDeclareStation,
	normalizeDeclaration,
	runPresetDeclaration,
	stripPresetEntries,
	translatePresetWithDeclarationAsync,
	type DeclareEntry,
	type PresetDeclaration,
} from "../src/preset-declare.ts";
import {
	agentRulesPath,
	btwRulesPath,
	cardRulesPath,
	globalRulesPath,
	readLocalizedGlobalSlot,
	readUserRules,
	rulesAgentDir,
	systemPromptPath,
	type ShippedSlotName,
} from "../src/user-rules.ts";
import { denylistContent, denylistPath, parseDenylist } from "../src/bash-denylist.ts";
import { parseRelayRules, relayRulesContent, relayRulesPath } from "../src/relay-rules.ts";
import { cardAgentsPath, projectCardToAgents } from "../src/card-agents.ts";
import {
	PRESET_SOURCE_SUFFIX,
	escapeEntryText,
	formatEntry,
	lorebookSourceSuffix,
	parsePromptEntries,
	stripEntriesWhere,
	uniqueEntryName,
} from "../src/prompt-entries.ts";
import { cardProjectOperation, inspectCardProject, previewCardProject, readCardCover } from "../src/card-authoring.ts";
import type { CardPreviewReport } from "./card-preview.ts";
import type { ScreenshotReport } from "./screenshot.ts";
import { readDeclaration, removeDeclaration, writeDeclarationFromDetection } from "../src/lorebook-declare.ts";
import { loadStageMaterials } from "../src/stage/materials.ts";
import type { ScriptPresetHost, ScriptPresetSnapshot } from "../src/script-api.ts";
import {
	allocateServerId,
	discoverMcpCatalog,
	getMcpHub,
	loadMcpConfig,
	probeMcpServer,
	saveMcpConfig,
	sanitizeServerId,
	setDefaultEnabled,
	validateServerConfig,
	type McpServerConfig,
} from "../src/mcp.ts";
import { listSkills, saveSkill } from "../src/skills.ts";
import { BACKUP_ROOT, buildBackupZip, projectSessionDir, stageRestore } from "../src/backup.ts";
import { assetVault, isProtectedPath, KEEP_CHECKPOINTS } from "../src/asset-vault.ts";
import { promoteStagedCard } from "../src/migrate-cards.ts";
import { DEFAULT_CONFIG, type LorebookEntry, type RpConfig } from "../src/types.ts";
import { readJsonFile } from "../src/jsonio.ts";
import { formatBytes, listMedia, listUploads, saveUpload } from "../src/uploads.ts";
import {
	deleteFsEntry,
	listCardChatsByMode,
	mimeTypeOfFile,
	mkdirFsDir,
	modelRelPathOfFsTarget,
	openPathInOs,
	readFsFile,
	renameFsPath,
	resolveFsScopeTarget,
	scanFsScopeTree,
	uploadFsBuffer,
	writeFsFile,
	type FsScope,
} from "../src/workspace-fs.ts";

// ---------- 宿主接口（由 main.ts 实现；纯平面类型，pi 止步于 main） ----------

export interface CurrentModelInfo {
	provider: string;
	id: string;
	name: string;
	thinkingLevel: string;
	availableLevels: string[];
	/** 当前模型上下文窗口（来自 models.json / 连接配置；默认 128000） */
	contextWindow: number;
	/** 单次最大输出（来自 models.json / 连接配置；缺省时 registry 用 16384） */
	maxTokens?: number;
}

export interface ModelInfo {
	provider: string;
	providerName: string;
	id: string;
	name: string;
	reasoning: boolean;
	/** 支持图片输入（上传图片可被该模型看见） */
	vision: boolean;
	contextWindow: number;
	maxTokens?: number;
}

interface AuthProviderInfo {
	provider: string;
	displayName: string;
	/** 已写入 auth.json（可「移除已存 key」） */
	configured: boolean;
	/**
	 * 当前是否真正可用（stored / 环境变量已设 / runtime key 等）。
	 * 注意：pi 的 getAuthStatus().configured 对「仅环境变量」恒为 false，
	 * 列表展示必须以 ready 为准，否则 DeepSeek 等会沉进「未配置」。
	 */
	ready: boolean;
	/** 凭据来源（stored/environment/models_json_key…） */
	source?: string;
	/** 环境变量名等提示（如 DEEPSEEK_API_KEY） */
	label?: string;
	modelCount: number;
}

/** 运行时渠道快照（用于空配置时收编当前正在用的渠道） */
interface ProviderRuntimeSnapshot {
	provider: string;
	baseUrl?: string;
	api?: string;
	/** 环境变量名（无 $），如 DEEPSEEK_API_KEY */
	envKey?: string;
	models: Array<{
		id: string;
		name?: string;
		reasoning?: boolean;
		contextWindow?: number;
		maxTokens?: number;
	}>;
}

export interface RestHost {
	cwd: string;
	isStreaming(): boolean;
	listModels(): { current: CurrentModelInfo | null; models: ModelInfo[] };
	selectModel(provider: string, id: string): Promise<CurrentModelInfo>;
	setThinkingLevel(level: string): CurrentModelInfo;
	authProviders(): AuthProviderInfo[];
	setAuthKey(provider: string, key: string): Promise<void>;
	removeAuth(provider: string): Promise<void>;
	/** runtime agent 目录（同步用，不对用户暴露） */
	agentDir(): string;
	/** 取某 provider 的运行时模型/端点快照 */
	providerSnapshot(provider: string): ProviderRuntimeSnapshot | null;
	refreshModels(): Promise<void>;
	/** 会话重载（session_start 重放，素材重装）+ 服务端显示名刷新 + 全端对齐 */
	reloadSession(): Promise<void>;
	/**
	 * 热更新：扩展内重读 config/卡/世界书/预设并重建 system prompt，不 session.reload。
	 * 用于切身份、改 user 设定、挂载世界书等——ST 式即时生效。
	 * reprocessPreset：强制重新声明并转译（装载/重新装载按钮用）。
	 */
	softRefreshConfig(opts?: { reprocessPreset?: boolean }): Promise<void>;
	/** 页面回报 agent 预览结果；未决请求不存在时返回 false */
	settleCardPreview(report: CardPreviewReport): boolean;
	/** 页面回报截图；未决请求不存在时返回 false */
	settleScreenshot(report: ScreenshotReport): boolean;
	/** 与写卡工具同一条预览通道（REST 侧供面板与验证用） */
	runCardPreview(args: Record<string, unknown>, cardAbs?: string): Promise<unknown>;
	/** config.card 已写盘后调用：切到该卡最近会话，无则新建；switchSession=false 时仅刷新左栏会话树不切活跃对话 */
	switchToCard(opts?: { switchSession?: boolean }): Promise<"switched" | "created">;
	/** 经会话通道执行斜杠命令（/import 等，扩展的 notify 会以 wire notify 推送） */
	promptCommand(text: string): Promise<void>;
	/** 排队执行斜杠命令（不等待完成；流式中自动排到本轮结束）。返回是否进入了排队 */
	queueCommand(text: string): boolean;
	/** 面板导入（柱 2 liyuan-panels 格式）：写盘并 await panelsync 收编扩展内存 */
	importPanels(list: Array<{ name?: unknown; kind?: unknown; content?: unknown }>): Promise<{
		imported: number;
		names: string[];
		errors: string[];
	}>;
	/** 用户收起/删除面板（同 panel_close：归档出活跃列表，盘上保留，同名重写可重开） */
	closePanel(name: string): Promise<void>;
	/**
	 * 用户手改面板 content（A：通用源码编辑）。
	 * 须已有活跃面板；kind 可改（默认保留原 kind）。写盘 + 收编扩展内存 + 树快照。
	 */
	savePanel(input: {
		name: string;
		content: string;
		kind?: string;
	}): Promise<{ name: string; kind: string; updatedAt: number }>;
	// ---- 会话管理（PLAN-PANELS §2.1，main.ts 实现） ----
	/** 当前子项目 id（chats 删除守卫用）；老布局 null */
	currentChatId(): string | null;
	deleteChat(chatId: string): Promise<void>;
	sessions(): Promise<SessionInfoLite[]>;
	renameSession(path: string, name: string): Promise<void>;
	deleteSession(path: string): Promise<void>;
	/** 删除绑定某张卡的全部会话文件（删卡「相关数据」用；当前打开的会话不动） */
	deleteCardSessions(cardRel: string): Promise<number>;
	readSessionFile(path: string): Promise<string>;
	searchSessions(q: string): Promise<SessionSearchHit[]>;
	/** 世界状态用户主权编辑（applyPatch 语义，落盘+ await statesync） */
	applyStatePatch(patch: Record<string, unknown>): Promise<{ applied: string[]; warnings: string[] }>;
	/** 手动触发一轮场记刷新状态栏与世界状态 */
	refreshState(): Promise<{ kind: string; applied?: string[]; reason?: string; error?: string }>;
	notify(level: "info" | "warning" | "error", text: string): void;
	/** 世界线时间线视图（会话树 rp-save + 旁路 meta） */
	worldlineView(): import("../src/worldline.ts").WorldlineView;
	/** agent 模式的稿子：正文/ 文件与全文（非 agent 子项目为空） */
	storyView(): { files: Array<WireStoryFile & { text: string; display: string }> };
	/** 某检查点相对前一条的逐文件差 */
	storyDiff(checkpointId: string): { files: FileDiff[] };
	/** 用户直接改稿：写文件（text 为 null＝删除）并立即落检查点（来源 user） */
	editStoryFile(input: { name: string; text: string | null }): Promise<{ checkpointId?: string }>;
	/** 用户批量操作正文章节（新建/导入覆盖/重命名/删除旧章）并合并落单条检查点 */
	applyStoryBatch?(input: {
		upserts?: Array<{ name: string; text: string }>;
		renames?: Array<{ from: string; to: string }>;
		deletes?: string[];
		message?: string;
	}): Promise<{ checkpointId?: string; files: string[] }>;
	/** 一键拼接多格式导出当前写作项目章节 */
	exportStory?(opts: { format: "txt" | "md" | "html" | "zip"; files?: string[]; title?: string }): import("../src/novel-export.ts").ExportArtifact;
	/** 导出当前对话记录（带楼层目录离线 HTML / TXT / MD） */
	exportSession?(opts: { format: "html" | "txt" | "md"; title?: string }): import("../src/novel-export.ts").ExportArtifact;
	/** 当前活跃子项目是否为写作（agent）模式 */
	isCurrentChatAgent?(): boolean;
	/** 当前活跃会话文件绝对路径（防文件浏览器误删） */
	currentSessionFile?(): string | undefined;
	/** 直接编辑 世界状态.json 后把磁盘内容对齐进会话树并广播 */
	syncDiskStateToRuntime?(): void;
	/** 直接编辑 面板.json 后把磁盘内容对齐进内存并广播 */
	reloadPanelsFromDisk?(): void;
	/** 广播刷新会话与子项目列表 */
	refreshSessionsBroadcast?(): Promise<void>;
	/** 写作模式 正文/ 发生删除/重命名/上传时同步快照仓与前端 */
	syncStoryDirChange?(message: string): void;
	/** 软删除存档节点 */
	deleteWorldlineSave(saveId: string): void;
	/** 重命名世界线（自动名可改） */
	renameWorldline(worldlineId: string, name: string): void;
	/** 跳转到会话树任意节点（世界线 V2 画布） */
	jumpWorldline?(entryId: string): Promise<void>;
	/** 文生音并写入会话（气泡「配音」/ REST） */
	ttsSpeak(text: string, caption?: string): Promise<{ src: string; bytes: number }>;
	/** 向量记忆作用域：当前角色卡 + 当前对话（换卡/新对话 = 独立库） */
	memoryScope(): { sessionId: string; card?: string };
	// ---- 在线更新（主页 chip → 弹窗 → toast；状态经 WS update 帧推送） ----
	/** 手动检查（启动已静默查过一次；这里给弹窗里的重试） */
	updateCheckNow(): Promise<void>;
	/** 开始下载暂存（mirror=镜像前缀，空=直连）；进度经 WS 推送 */
	updateDownload(mirror?: string): Promise<void>;
	/** 丢弃已暂存的更新 */
	updateDiscard(): void;
	/** 重启进程应用更新（启动脚本包裹下：退出后由脚本循环重拉） */
	updateRestart(): void;
	/**
	 * 调当前会话模型做一次性旁路判断（预设分拣等装载期声明用）。
	 * 返回模型文本或 { error }。默认关思考、4k tokens。
	 */
	runSideText(
		systemPrompt: string,
		userText: string,
		opts?: { maxTokens?: number; reasoning?: string; signal?: AbortSignal },
	): Promise<string | { error: string }>;
	/** 梨园自身脚本接口（Script API）统一入口 */
	invokeScriptApi(body: Record<string, unknown>): Promise<import("../src/script-api.ts").ScriptCallEnvelope>;
}

interface SessionInfoLite {
	path: string;
	id: string;
	name?: string;
	firstMessage: string;
	modified: number;
	messageCount: number;
	current: boolean;
	preview?: string;
	cardName?: string;
}

export interface SessionSearchHit {
	path: string;
	name?: string;
	firstMessage: string;
	modified: number;
	messageCount: number;
	snippet: string;
	current: boolean;
}

// ---------- 基础工具 ----------

const MAX_BODY = 32 * 1024 * 1024; // ST 聊天记录/预设上传上限 32MB
const MAX_UPLOAD = 64 * 1024 * 1024; // 上传区文件上限 64MB
const MAX_BACKUP_UPLOAD = 512 * 1024 * 1024; // 备份包上限（素材多，留裕量）

function readBodyRaw(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => {
			size += c.length;
			if (size > maxBytes) {
				reject(new Error(t("请求体过大")));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

function readBody(req: IncomingMessage): Promise<string> {
	return readBodyRaw(req, MAX_BODY).then((b) => b.toString("utf8"));
}

/**
 * 按 Accept-Encoding 压缩后写出（>=1KB 才压：更小的体积压完反而变大）。
 *
 * 为什么放在这一层：/api/* 的 JSON 出口只有下面的 sendJson 一处（133 个调用点），
 * 静态资源出口只有 main.ts 一处 —— 两点加压缩即全站受益，不必逐端点改。
 * 实测（真实数据）：预设 273KB→108KB、卡皮肤 140KB→31KB、首屏 JS 557KB→175KB；
 * 而面板每次打开都会重新拉这些包（usePanelData 一律走网络），所以省的是每一次。
 *
 * 用同步压缩：273KB 约数毫秒，远小于省下的传输时间；且保持 sendJson 同步，
 * 不改 headersSent / 500 兜底的时序。
 */
export function writeMaybeGzip(res: ServerResponse, code: number, body: Buffer, headers: Record<string, string>): void {
	const h: Record<string, string> = { ...headers, vary: "Accept-Encoding" };
	const accepts = String(res.req?.headers["accept-encoding"] ?? "");
	// gzip;q=0 是客户端明确拒绝（罕见但合法），此时不压
	const wantsGzip = /\bgzip\b/.test(accepts) && !/\bgzip\s*;\s*q=0(\.0+)?\b/.test(accepts);
	if (body.length >= 1024 && wantsGzip) {
		const gz = gzipSync(body, { level: 6 });
		h["content-encoding"] = "gzip";
		h["content-length"] = String(gz.length);
		res.writeHead(code, h);
		res.end(gz);
		return;
	}
	h["content-length"] = String(body.length);
	res.writeHead(code, h);
	res.end(body);
}

function sendJson(res: ServerResponse, code: number, obj: unknown): void {
	const body = Buffer.from(JSON.stringify(obj) ?? "", "utf8");
	writeMaybeGzip(res, code, body, { "content-type": "application/json; charset=utf-8" });
}

const resolvePath = (cwd: string, p: string) => (isAbsolute(p) ? p : join(cwd, p));

/** 子项目 id 形状守卫：id 会拼进磁盘路径，禁路径段（..、斜杠等） */
const chatIdOk = (id: string) => /^[\w][\w.-]*$/.test(id) && !id.includes("..");

/** 带 .bak 备份的 JSON 写盘（tab 缩进，与手写配置一致） */
export function writeJsonWithBackup(path: string, data: unknown): void {
	if (existsSync(path)) copyFileSync(path, `${path}.bak`);
	writeFileSync(path, JSON.stringify(data, null, "\t") + "\n", "utf8");
}

// ---------- 配置读写 ----------

export const configPath = (cwd: string) => resolveConfigPath(cwd);

export function loadConfig(cwd: string): RpConfig {
	const p = configPath(cwd);
	if (!existsSync(p)) return { ...DEFAULT_CONFIG };
	const raw = { ...DEFAULT_CONFIG, ...(JSON.parse(readFileSync(p, "utf8")) as Partial<RpConfig>) };
	// 界面语言跟配置走：每次读盘对齐一次，PUT /api/config 之后下一条送到界面的话就换语言
	setUiLocale(raw.uiLanguage);
	// 规范化：旧 lorebook 单本 → lorebooks 数组
	return setMountedLorebooks(raw, mountedLorebookPaths(raw));
}

/**
 * 一档皮肤快照(hello 与 GET /api/cardfront 唯一组装点)。
 * 读盘失败不抛:无皮肤即可,前端清空 cardSkin。
 * 规则表 = 预设自带 regex_scripts + 卡自带 regex_scripts(顺序同酒馆 PRESET → SCOPED)。
 */
export function loadCardFrontSnapshot(cwd: string): CardFrontSnapshot {
	const config = loadConfig(cwd);
	const abs = resolvePath(cwd, config.card);
	let raw: Record<string, unknown> | null = null;
	let charName = "";
	try {
		raw = readCardRawJson(abs).raw as Record<string, unknown>;
		charName = loadCardFile(abs).name;
	} catch {
		try {
			charName = loadCardFile(abs).name;
		} catch {
			/* ignore */
		}
	}
	// 预设原文里的 regex_scripts:坏预设不许拖垮皮肤,整段兜住
	let presetRaw: Record<string, unknown> | null = null;
	try {
		presetRaw = loadEffectivePreset(cwd).doc?.raw ?? null;
	} catch {
		/* ignore */
	}
	return buildCardFrontSnapshot(config, raw, charName, presetRaw);
}

/** config PUT 白名单（card 不在内：换卡必须走 /api/card/switch 的完整流程） */
const CONFIG_EDITABLE = new Set([
	"userName",
	"userPersona",
	"displayName",
	"language",
	"uiLanguage",
	"scanDepth",
	"maxLoreInjections",
	"greeting",
	"greetingIndex",
	"importStripTags",
	"lorebook",
	"lorebooks",
	"preset",
	"relayPolicy",
	"samplers",
	"disabledLore",
	"backendControl",
	"turboMode",
	"creationMode",
	"sideModel",
	"compactEveryNTurns",
	"btwName",
	"btwAvatar",
	"btwPersona",
	"btwPersonaTemplates",
	"btwModel",
	"assetSort",
]);

export function applyConfigPatch(config: RpConfig, patch: Record<string, unknown>): RpConfig {
	const next = { ...config } as Record<string, unknown>;
	for (const [k, v] of Object.entries(patch)) {
		if (!CONFIG_EDITABLE.has(k)) continue;
		if (v === null || v === undefined || v === "") {
			delete next[k]; // 空值 = 删除可选键（displayName/lorebook/preset 等）
		} else {
			next[k] = v;
		}
	}
	// 必填字段兜底
	if (typeof next.userName !== "string" || !next.userName) next.userName = DEFAULT_CONFIG.userName;
	if (typeof next.language !== "string" || !next.language) next.language = DEFAULT_CONFIG.language;
	if (next.uiLanguage !== "zh" && next.uiLanguage !== "en") delete next.uiLanguage;
	next.scanDepth = clampInt(next.scanDepth, 1, 50, DEFAULT_CONFIG.scanDepth);
	next.maxLoreInjections = clampInt(next.maxLoreInjections, 0, 20, DEFAULT_CONFIG.maxLoreInjections);
	// 固定楼层压缩周期：0=关闭主动压缩；上限防手滑（500 轮≈永不触发）
	next.compactEveryNTurns = clampInt(next.compactEveryNTurns, 0, 500, DEFAULT_CONFIG.compactEveryNTurns ?? 30);
	next.greeting = next.greeting === true;
	// 决策门禁档位：只认 ask / silent；非法值删除（扩展缺省按 silent）
	if (next.creationMode !== "ask" && next.creationMode !== "silent") delete next.creationMode;
	if (next.turboMode === true) next.turboMode = true;
	else delete next.turboMode;
	// 后端中转策略：严格白名单校验各字段
	if (next.relayPolicy !== undefined) {
		const rawRp = next.relayPolicy as Record<string, unknown> | null;
		if (!rawRp || typeof rawRp !== "object" || Array.isArray(rawRp)) {
			delete next.relayPolicy;
		} else {
			const rp: Record<string, unknown> = {};
			if (rawRp.toolOutputMode === "auto" || rawRp.toolOutputMode === "on" || rawRp.toolOutputMode === "off") {
				rp.toolOutputMode = rawRp.toolOutputMode;
			}
			if (rawRp.contextPackMode === "off" || rawRp.contextPackMode === "auto" || rawRp.contextPackMode === "tool-desc") {
				rp.contextPackMode = rawRp.contextPackMode;
			}
			if (
				rawRp.antiRouteShield === "off" ||
				rawRp.antiRouteShield === "head" ||
				rawRp.antiRouteShield === "deep" ||
				rawRp.antiRouteShield === "scramble"
			) {
				rp.antiRouteShield = rawRp.antiRouteShield;
			}
			if (typeof rawRp.googleSafetyOff === "boolean") rp.googleSafetyOff = rawRp.googleSafetyOff;
			if (typeof rawRp.googleSafetyOnOpenAi === "boolean") rp.googleSafetyOnOpenAi = rawRp.googleSafetyOnOpenAi;
			if (typeof rawRp.jitterSampling === "boolean") rp.jitterSampling = rawRp.jitterSampling;
			if (typeof rawRp.squashSystemMessages === "boolean") rp.squashSystemMessages = rawRp.squashSystemMessages;
			if (typeof rawRp.refusalRetry === "boolean") rp.refusalRetry = rawRp.refusalRetry;
			if (rawRp.customIncludeBody && typeof rawRp.customIncludeBody === "object" && !Array.isArray(rawRp.customIncludeBody)) {
				rp.customIncludeBody = rawRp.customIncludeBody;
			}
			if (Array.isArray(rawRp.customExcludeBody)) {
				rp.customExcludeBody = rawRp.customExcludeBody.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
			}
			if (rawRp.customIncludeHeaders && typeof rawRp.customIncludeHeaders === "object" && !Array.isArray(rawRp.customIncludeHeaders)) {
				const hOut: Record<string, string> = {};
				for (const [hk, hv] of Object.entries(rawRp.customIncludeHeaders as Record<string, unknown>)) {
					if (hk.trim() && typeof hv === "string") hOut[hk.trim()] = hv;
				}
				if (Object.keys(hOut).length > 0) rp.customIncludeHeaders = hOut;
			}
			if (Object.keys(rp).length > 0) next.relayPolicy = rp;
			else delete next.relayPolicy;
		}
	}
	// 旁路模型：只认 { provider, entry } 形——entry 是连接配置里那条模型条目的名字，
	// 不是模型 id（同一个 id 可以有多条条目）。非法值删除（缺省=跟随剧情模型）
	if (next.sideModel !== undefined) {
		const sm = next.sideModel as { provider?: unknown; entry?: unknown } | null;
		if (
			!sm ||
			typeof sm !== "object" ||
			typeof sm.provider !== "string" ||
			!sm.provider.trim() ||
			typeof sm.entry !== "string" ||
			!sm.entry.trim()
		) {
			delete next.sideModel;
		} else {
			next.sideModel = { provider: sm.provider.trim(), entry: sm.entry.trim() };
		}
	}
	// 旁路助手模型：同 sideModel，指向 { provider, entry }；非法值删除（缺省=跟随剧情主模型）
	if (next.btwModel !== undefined) {
		const bm = next.btwModel as { provider?: unknown; entry?: unknown } | null;
		if (
			!bm ||
			typeof bm !== "object" ||
			typeof bm.provider !== "string" ||
			!bm.provider.trim() ||
			typeof bm.entry !== "string" ||
			!bm.entry.trim()
		) {
			delete next.btwModel;
		} else {
			next.btwModel = { provider: bm.provider.trim(), entry: bm.entry.trim() };
		}
	}
	// 旁路助手性格模板列表：允许保存空数组 []（代表用户删空了全部模板）；null/空串已在上方删除键（恢复内置默认）
	if (next.btwPersonaTemplates !== undefined) {
		if (!Array.isArray(next.btwPersonaTemplates)) {
			delete next.btwPersonaTemplates;
		} else {
			const seen = new Set<string>();
			const list: Array<{ id: string; name: string; content: string }> = [];
			for (let i = 0; i < next.btwPersonaTemplates.length; i++) {
				const raw = next.btwPersonaTemplates[i] as { id?: unknown; name?: unknown; content?: unknown } | null;
				if (!raw || typeof raw !== "object") continue;
				const name = typeof raw.name === "string" ? raw.name.trim() : "";
				const content = typeof raw.content === "string" ? raw.content.trim() : "";
				if (!name || !content) continue;
				let id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `tpl-${Date.now()}-${i}`;
				while (seen.has(id)) id = `${id}-${i}`;
				seen.add(id);
				list.push({ id, name, content });
			}
			next.btwPersonaTemplates = list;
		}
	}
	// 挂载书：lorebooks 数组优先；兼容旧单本 lorebook
	const paths = mountedLorebookPaths(next as RpConfig);
	Object.assign(next, setMountedLorebooks(next as RpConfig, paths));
	// 采样参数（刀2 D1）：只收 { 键: 数字 }，坏键丢弃
	if (next.samplers !== undefined) {
		const src = next.samplers as Record<string, unknown> | null;
		const out: Record<string, number> = {};
		if (src && typeof src === "object") {
			for (const [k, v] of Object.entries(src)) {
				if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
			}
		}
		if (Object.keys(out).length > 0) next.samplers = out;
		else delete next.samplers;
	}
	return next as unknown as RpConfig;
}

export function saveConfig(cwd: string, patch: Record<string, unknown>): RpConfig {
	const next = applyConfigPatch(loadConfig(cwd), patch);
	writeJsonWithBackup(configPath(cwd), next);
	setUiLocale(next.uiLanguage);
	return next;
}

function clampInt(v: unknown, min: number, max: number, dflt: number): number {
	const n = typeof v === "number" ? Math.round(v) : Number.parseInt(String(v), 10);
	if (!Number.isFinite(n)) return dflt;
	return Math.min(max, Math.max(min, n));
}

// ---------- 世界书（服务端只读副本，与扩展同一装配路径） ----------

type LoreSource = "card" | "file" | "agent";

/**
 * 世界书装配：已挂载独立书（0..N 本）+ agent 补充设定集。
 * 卡内 character_book **不**自动进上下文——须导入为独立书并挂载（config.lorebooks）。
 * 角色卡与世界书解耦：换卡不改挂载列表。
 * source：file=挂载书 / agent=补充设定。
 */
function loadMergedLoreWithSource(
	cwd: string,
	config: RpConfig,
): {
	entries: LorebookEntry[];
	sourceOf: (e: LorebookEntry) => LoreSource;
	cardName: string;
	paths: string[];
} {
	const card = loadCardFile(resolvePath(cwd, config.card));
	const paths = mountedLorebookPaths(config);
	const fileGroups: LorebookEntry[][] = [];
	for (const rel of paths) {
		const abs = resolvePath(cwd, rel);
		if (existsSync(abs)) fileGroups.push(loadLorebookFile(abs));
	}
	const fileEntries = mergeEntries(...fileGroups);
	const entries = applyDisabledLore(fileEntries, config.disabledLore);
	const sourceOf = (_e: LorebookEntry): LoreSource => "file";
	return { entries, sourceOf, cardName: card.name, paths };
}

export function loadMergedLore(cwd: string, config: RpConfig): LorebookEntry[] {
	return loadMergedLoreWithSource(cwd, config).entries;
}

/**
 * 导出用活跃世界书：挂载书 + 卡原内嵌（指纹去重）+ 用户停用清单。
 * 即「改过角色卡/世界书之后」的创作态，便于分享回 ST / 再导入梨园。
 */
export function collectActiveLoreForExport(cwd: string, config: RpConfig): CardExportEntry[] {
	const { raw } = readCardRawJson(resolvePath(cwd, config.card));
	const data = (raw.data && typeof raw.data === "object" ? raw.data : raw) as Record<string, unknown>;
	const book = data.character_book as { entries?: unknown } | undefined;
	const embedded = loreEntriesForExport(book?.entries);
	const paths = mountedLorebookPaths(config).map((p) => resolvePath(cwd, p));
	const active = mergeEntries(...paths.filter((p) => existsSync(p)).map((p) => {
		const source = readJsonFile(p) as { entries?: unknown };
		return loreEntriesForExport(source.entries, true);
	})) as CardExportEntry[];
	return applyDisabledLore(mergeExportLore(embedded, active), config.disabledLore) as CardExportEntry[];
}

/** 导出任意指定卡的活跃世界书：当前卡沿用会话挂载，非当前卡仅合并该卡内嵌书与卡级已锁定世界书 */
function collectCardLoreForExport(cwd: string, cardAbs: string, config: RpConfig, isCurrent: boolean): CardExportEntry[] {
	if (isCurrent) return collectActiveLoreForExport(cwd, config);
	const { raw } = readCardRawJson(cardAbs);
	const data = (raw.data && typeof raw.data === "object" ? raw.data : raw) as Record<string, unknown>;
	const book = data.character_book as { entries?: unknown } | undefined;
	const embedded = loreEntriesForExport(book?.entries);
	const space = resolveCardSpace(cwd, relative(cwd, cardAbs));
	const cardLore = space ? loadCardConfig(space.dir).lorebooks : undefined;
	if (!Array.isArray(cardLore) || cardLore.length === 0) return embedded;
	const paths = cardLore.map((p) => resolvePath(cwd, p));
	const mounted = mergeEntries(...paths.filter((p) => existsSync(p)).map((p) => {
		const source = readJsonFile(p) as { entries?: unknown };
		return loreEntriesForExport(source.entries, true);
	})) as CardExportEntry[];
	return mergeExportLore(embedded, mounted);
}

const previewText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

// ---------- 卡库（PLAN-PANELS §2.7）：扫描候选目录，卡头信息按 mtime 缓存 ----------

const cardMetaCache = new Map<string, { mtimeMs: number; meta: { name: string; tags: string[] } | null }>();

/**
 * 卡库扫描目录：cards/<文件夹>/（两层布局，每夹一张卡本体）+ assets/cards（导入暂存，
 * 迁移后仍在的老卡）+ 当前卡所在目录（用户素材常在项目外）。
 */
function cardDirSpecs(cwd: string, config: RpConfig): Array<{ abs: string; relBase: string }> {
	const specs: Array<{ abs: string; relBase: string }> = [{ abs: join(cwd, "assets", "cards"), relBase: "assets/cards" }];
	for (const space of listCardSpaces(cwd)) {
		if (!specs.some((s) => s.abs === space.dir)) specs.push({ abs: space.dir, relBase: `${CARDS_ROOT}/${space.folder}` });
	}
	const cardRel = config.card.replace(/\\/g, "/");
	const base = cardRel.includes("/") ? cardRel.slice(0, cardRel.lastIndexOf("/")) : ".";
	const abs = resolvePath(cwd, base);
	if (!specs.some((s) => s.abs === abs)) specs.push({ abs, relBase: base });
	return specs;
}

interface CardLibItem {
	path: string;
	name: string;
	tags: string[];
	isPng: boolean;
	/** 有封面可显示：PNG 卡恒真；JSON 卡看侧挂封面（同名 .png）在不在 */
	hasCover: boolean;
	mtimeMs: number;
}

function listCardLibrary(cwd: string, config: RpConfig): CardLibItem[] {
	const out: CardLibItem[] = [];
	const spaces = listCardSpaces(cwd);
	const spaceFiles = new Set(spaces.map((s) => basename(s.cardFile)));
	const spaceMainByDir = new Map(spaces.map((s) => [resolve(s.dir), basename(s.cardFile)]));
	for (const spec of cardDirSpecs(cwd, config)) {
		if (!existsSync(spec.abs)) continue;
		// cards/<folder>/ 每个工作空间只认主卡本体文件，避免用户上传的其他 .png/.json 被误列为重复角色卡
		const fixedMain = spaceMainByDir.get(resolve(spec.abs));
		const candidates = fixedMain ? [fixedMain] : readdirSync(spec.abs);
		for (const f of candidates) {
			if (!/\.(png|json)$/i.test(f)) continue;
			// 暂存区与卡空间同文件名：空间是正本，暂存是种子/残留，不并列两张
			if (spec.relBase === "assets/cards" && spaceFiles.has(f)) continue;
			const abs = join(spec.abs, f);
			let mtimeMs = 0;
			try {
				mtimeMs = statSync(abs).mtimeMs;
			} catch {
				continue;
			}
			const cached = cardMetaCache.get(abs);
			let meta = cached && cached.mtimeMs === mtimeMs ? cached.meta : undefined;
			if (meta === undefined) {
				try {
					const c = loadCardFile(abs);
					// 卡名为空视为非角色卡（同目录常混有预设等其他 JSON）
					meta = c.name.trim() ? { name: c.name, tags: c.tags } : null;
				} catch {
					meta = null;
				}
				cardMetaCache.set(abs, { mtimeMs, meta });
			}
			if (!meta) continue;
			const isPng = /\.png$/i.test(f);
			out.push({ path: `${spec.relBase}/${f}`, name: meta.name, tags: meta.tags, isPng, hasCover: isPng || existsSync(coverSidecarOf(abs)), mtimeMs });
		}
	}
	out.sort((a, b) => a.name.localeCompare(b.name));
	return out;
}

/** 校验 query 里的卡路径确属卡库（一切卡文件读操作的门），返回绝对路径 */
function assertLibraryCard(cwd: string, config: RpConfig, relPath: string): string {
	const item = listCardLibrary(cwd, config).find((c) => c.path === relPath);
	if (!item) throw new Error(t("不是卡库中的角色卡"));
	return resolvePath(cwd, relPath);
}

// 卡收藏（借鉴 ST favorites）：独立小文件，不动 rp.config（免会话重载）
const favsPath = (cwd: string) => join(cwd, DIRS.cache, "card-favs.json");

function loadFavs(cwd: string): string[] {
	try {
		const j = JSON.parse(readFileSync(favsPath(cwd), "utf8")) as unknown;
		return Array.isArray(j) ? j.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
}

function saveFavs(cwd: string, favs: string[]): void {
	mkdirSync(join(cwd, DIRS.cache), { recursive: true });
	writeFileSync(favsPath(cwd), `${JSON.stringify(favs, null, "\t")}\n`, "utf8");
}

// ---------- 梨园 Agent 配置（liyuan.agent.json 真源；同步 runtime 为实现细节） ----------

/** 读配置；若 providers 为空且会话有当前模型，自动收编一条渠道并落盘（标准化测试遗留） */
function loadProjectAgentExtras(cwd: string): {
	shellPath?: string;
	skills?: string[];
	enableSkillCommands?: boolean;
} {
	try {
		const ps = JSON.parse(readFileSync(join(cwd, ".liyuan", "settings.json"), "utf8")) as Record<string, unknown>;
		return {
			shellPath: typeof ps.shellPath === "string" ? ps.shellPath : undefined,
			skills: Array.isArray(ps.skills) ? ps.skills.filter((x): x is string => typeof x === "string") : undefined,
			enableSkillCommands: typeof ps.enableSkillCommands === "boolean" ? ps.enableSkillCommands : undefined,
		};
	} catch {
		return {};
	}
}

async function loadOrSeedAgentConfig(host: RestHost): Promise<{ path: string; exists: boolean; config: LiyuanAgentConfig; seeded: boolean }> {
	// 把历史 liyuan-profiles/*.json 里的所有渠道合并进 liyuan.agent.json，实现多渠道同时在线聚合
	mergeProfilesIntoActiveConfig(host.cwd);

	const loaded = loadAgentConfig(host.cwd);

	// 已有配置：把残留 $ENV 收成配置文件明文（Agent 只读自己的配置文件）
	// 并始终把 liyuan.agent.json 同步到 models.json，避免手改 agent.json 后重启/重开面板仍用旧 maxTokens
	if (Object.keys(loaded.config.providers).length > 0) {
		const cfg = loaded.config;
		if (materializeEnvKeysInConfig(cfg)) {
			saveAgentConfig(host.cwd, cfg);
		}
		syncAgentConfigToRuntime(host.cwd, host.agentDir(), cfg);
		await host.refreshModels();
		return { path: loaded.path, exists: true, config: cfg, seeded: false };
	}

	const { current } = host.listModels();
	if (!current) return { ...loaded, seeded: false };
	const snap = host.providerSnapshot(current.provider);
	if (!snap || snap.models.length === 0) return { ...loaded, seeded: false };

	const extras = loadProjectAgentExtras(host.cwd);
	// key 写入配置文件本身：一次性从环境取实值写入，之后不再依赖环境变量
	const apiKey =
		(snap.envKey && process.env[snap.envKey]?.trim()) ||
		(current.provider === "deepseek" ? process.env.DEEPSEEK_API_KEY?.trim() : undefined) ||
		undefined;

	const provider = seedProviderFromRuntime({
		provider: snap.provider,
		baseUrl: snap.baseUrl,
		api: snap.api,
		apiKey,
		models: snap.models,
	});
	const config: LiyuanAgentConfig = {
		version: 1,
		defaultProvider: current.provider,
		defaultModel: current.id,
		defaultThinkingLevel: current.thinkingLevel,
		...extras,
		providers: { [snap.provider]: provider },
	};
	saveAgentConfig(host.cwd, config);
	syncAgentConfigToRuntime(host.cwd, host.agentDir(), config);
	await host.refreshModels();
	return { path: loaded.path, exists: true, config, seeded: true };
}

async function persistAgentConfig(host: RestHost, config: LiyuanAgentConfig): Promise<LiyuanAgentConfig> {
	const normalized = normalizeAgentConfig(config);
	// 合并磁盘上已有的模型字段（用户手改的 compat / thinkingLevelMap / cost 等不会被面板覆盖丢失）
	const onDisk = loadAgentConfig(host.cwd).config;
	for (const [name, provider] of Object.entries(normalized.providers)) {
		const diskProvider = onDisk.providers[name];
		if (diskProvider && Array.isArray(diskProvider.models) && Array.isArray(provider.models)) {
			provider.models = mergeModelEntries(diskProvider.models, provider.models);
		}
	}
	saveAgentConfig(host.cwd, normalized);
	syncAgentConfigToRuntime(host.cwd, host.agentDir(), normalized);
	await host.refreshModels();
	return normalized;
}

/** 从 Agent 配置解析某**条目**的思考档：条目 > defaultThinkingLevel */
export function thinkingLevelOfEntry(
	config: LiyuanAgentConfig,
	provider: string,
	entryKey: string,
): string | undefined {
	const entry = findModelEntry(config.providers?.[provider]?.models, entryKey);
	const per = typeof entry?.thinkingLevel === "string" ? entry.thinkingLevel.trim() : "";
	if (per) return per;
	const def = typeof config.defaultThinkingLevel === "string" ? config.defaultThinkingLevel.trim() : "";
	return def || undefined;
}

/**
 * 从 Agent 配置按**模型 id** 解析思考档：模型条目 > defaultThinkingLevel。
 *
 * 同一个 id 可以有多条条目（各带各的档），这时候光有 id 说不准是哪条——
 * 返回 undefined，让调用方保持会话现有的档不动，而不是随便挑第一条把用户选的档顶掉。
 * 知道是哪条条目的调用方请改用 thinkingLevelOfEntry。
 */
function thinkingLevelFromConfig(
	config: LiyuanAgentConfig,
	provider: string,
	modelId: string,
): string | undefined {
	const p = config.providers?.[provider];
	const list = Array.isArray(p?.models) ? p.models : [];
	const hits = list.filter((x) => String(x.id) === modelId);
	if (hits.length > 1) return undefined;
	const per = typeof hits[0]?.thinkingLevel === "string" ? hits[0].thinkingLevel.trim() : "";
	if (per) return per;
	const def = typeof config.defaultThinkingLevel === "string" ? config.defaultThinkingLevel.trim() : "";
	return def || undefined;
}

/**
 * models.json 刷新后：重绑当前模型（contextWindow / maxTokens）
 * 并把配置里的思考档写回会话（配置 → 当前生效，双向里「从配置上来」这一侧）
 */
async function rebindCurrentModel(host: RestHost, config?: LiyuanAgentConfig): Promise<void> {
	const cur = host.listModels().current;
	if (!cur) return;
	try {
		await host.selectModel(cur.provider, cur.id);
	} catch {
		// 模型可能暂不可用；配置已落盘，下次切换仍会带上新字段
	}
	const cfg = config ?? loadAgentConfig(host.cwd).config;
	const after = host.listModels().current;
	if (!after) return;
	const think = thinkingLevelFromConfig(cfg, after.provider, after.id);
	if (think) {
		try {
			host.setThinkingLevel(think);
		} catch {
			/* 模型不认该档位名时忽略 */
		}
	}
}

function resolveProbeKey(apiKey?: string): string | undefined {
	if (!apiKey || apiKey === "placeholder") return undefined;
	if (apiKey.startsWith("$")) {
		const name = apiKey.slice(1).replace(/^\{|\}$/g, "");
		const v = process.env[name];
		return v || undefined;
	}
	if (apiKey.startsWith("!")) return undefined; // 命令取 key：探测跳过
	return apiKey;
}

async function probeModelsEndpoint(
	baseUrl: string,
	apiKey?: string,
	extraHeaders?: Record<string, string>,
): Promise<{ ok: boolean; status: number; detail: string; ids: string[] }> {
	const url = `${baseUrl.replace(/\/+$/, "")}/models`;
	const headers: Record<string, string> = {};
	const resolved = resolveProbeKey(apiKey);
	if (resolved) headers.authorization = `Bearer ${resolved}`;
	if (extraHeaders && typeof extraHeaders === "object" && !Array.isArray(extraHeaders)) {
		for (const [k, v] of Object.entries(extraHeaders)) {
			const key = k.trim();
			if (!key || typeof v !== "string") continue;
			if (key.toLowerCase() === "authorization" && headers.authorization) {
				delete headers.authorization;
			}
			headers[key] = v;
		}
	}
	try {
		const r = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
		if (!r.ok) {
			return { ok: false, status: r.status, detail: (await r.text()).slice(0, 300) || `HTTP ${r.status}`, ids: [] };
		}
		const json = (await r.json()) as {
			data?: Array<{ id?: unknown; name?: unknown }>;
			models?: Array<{ id?: unknown; name?: unknown }>;
		};
		const list = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
		const ids = list.map((m) => String(m.id ?? m.name ?? "").trim()).filter(Boolean);
		return {
			ok: true,
			status: r.status,
			detail: ids.length
				? t("连通（HTTP {status}，{n} 个模型）", { status: r.status, n: ids.length })
				: t("连通（HTTP {status}，模型清单为空）", { status: r.status }),
			ids,
		};
	} catch (e) {
		return { ok: false, status: 0, detail: e instanceof Error ? e.message : String(e), ids: [] };
	}
}

// ---------- 多预设管理（PLAN-PANELS-V2 §2.6：assets/presets/ 存多份，config.preset 指向当前） ----------

const PRESETS_DIR = "assets/presets";
/** 面板未点「保存」时的运行时草稿（立即进 system；切换预设时丢弃） */
const PRESET_OVERRIDE_REL = ".liyuan/preset-override.json";

const presetSlug = (name: string) => name.trim().replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "") || "preset";

/** 预设路径白名单：历史单文件 liyuan-preset.json 或 assets/presets/ 顶层 .json */
function validatePresetPath(p: string): string {
	const norm = p.replace(/\\/g, "/");
	if (norm === "liyuan-preset.json") return norm;
	const base = norm.startsWith(`${PRESETS_DIR}/`) ? norm.slice(PRESETS_DIR.length + 1) : "";
	if (!base || base.includes("/") || base.includes("..") || !base.endsWith(".json")) throw new Error(t("非法预设路径"));
	return norm;
}

function presetOverridePath(cwd: string): string {
	return join(cwd, PRESET_OVERRIDE_REL);
}

function clearPresetOverride(cwd: string): void {
	const p = presetOverridePath(cwd);
	if (existsSync(p)) {
		try {
			unlinkSync(p);
		} catch {
			/* ignore */
		}
	}
}

/** 预设名＝文件名（酒馆预设没有 name 字段，名字在酒馆就是文件名） */
function presetNameFromFile(file: string): string {
	const base = file.replace(/\\/g, "/").split("/").pop() ?? file;
	return base.replace(/\.json$/i, "") || "preset";
}

function readPresetDoc(cwd: string, file: string): PresetDoc {
	const abs = resolvePath(cwd, file);
	return loadPresetDoc(JSON.parse(readFileSync(abs, "utf8")), presetNameFromFile(file));
}

/** 磁盘上的已保存预设（不含草稿） */
function loadDiskPreset(cwd: string): { path: string; doc: PresetDoc } | null {
	const config = loadConfig(cwd);
	if (!config.preset) return null;
	if (!existsSync(resolvePath(cwd, config.preset))) return null;
	return { path: config.preset, doc: readPresetDoc(cwd, config.preset) };
}

/** 运行时生效：草稿优先，否则磁盘。草稿与磁盘同格式（原文），只是没落盘 */
function loadEffectivePreset(cwd: string): { path: string | null; doc: PresetDoc | null; fromOverride: boolean } {
	const config = loadConfig(cwd);
	if (!config.preset) return { path: null, doc: null, fromOverride: false };
	const ovr = presetOverridePath(cwd);
	if (existsSync(ovr)) {
		try {
			return {
				path: config.preset,
				doc: loadPresetDoc(JSON.parse(readFileSync(ovr, "utf8")), presetNameFromFile(config.preset)),
				fromOverride: true,
			};
		} catch {
			/* fall through */
		}
	}
	const disk = loadDiskPreset(cwd);
	if (!disk) return { path: config.preset, doc: null, fromOverride: false };
	return { path: disk.path, doc: disk.doc, fromOverride: false };
}

function listPresetFiles(cwd: string): Array<{ file: string; name: string; mtimeMs: number }> {
	const out: Array<{ file: string; name: string; mtimeMs: number }> = [];
	// 名字取文件名，但仍要解析一次确认是能读的 JSON——列表里不放坏文件
	const readable = (abs: string): boolean => {
		try {
			JSON.parse(readFileSync(abs, "utf8"));
			return true;
		} catch {
			return false;
		}
	};
	const mtimeOf = (abs: string): number => {
		try {
			return statSync(abs).mtimeMs;
		} catch {
			return 0;
		}
	};
	const legacy = join(cwd, "liyuan-preset.json");
	if (existsSync(legacy) && readable(legacy)) {
		out.push({ file: "liyuan-preset.json", name: presetNameFromFile("liyuan-preset.json"), mtimeMs: mtimeOf(legacy) });
	}
	const dir = join(cwd, PRESETS_DIR);
	if (existsSync(dir)) {
		for (const f of readdirSync(dir)) {
			if (!f.endsWith(".json")) continue;
			const abs = join(dir, f);
			if (!readable(abs)) continue;
			out.push({ file: `${PRESETS_DIR}/${f}`, name: presetNameFromFile(f), mtimeMs: mtimeOf(abs) });
		}
	}
	return out;
}

// ---------- 预设：面板与工具共用（M-D8 工具化）----------
//
// 写侧一律两段式：先落运行时草稿（.liyuan/preset-override.json，下一拍生效但不动用户文件），
// `savePresetDraft(true)` 才落盘。面板本来就是这套，工具沿用同一套——否则会出现
// 「agent 改了预设、用户在面板点撤销却撤不掉」。

/** 把补丁打进**运行时草稿**（不落盘）。返回改了几块、新增了哪些 id */
function writePresetDraft(cwd: string, patch: PresetPatch): { blocks: number; added: string[] } {
	const config = loadConfig(cwd);
	if (!config.preset) throw new Error(t("当前未配置预设文件"));
	const base = loadEffectivePreset(cwd).doc ?? loadDiskPreset(cwd)?.doc;
	if (!base) throw new Error(t("预设文件不存在：{file}", { file: config.preset }));
	const beforeIds = new Set(presetDocView(base).map((b) => b.id));
	const next = patchPresetRaw(base, patch);
	const ovr = presetOverridePath(cwd);
	mkdirSync(join(cwd, ".liyuan"), { recursive: true });
	writeFileSync(ovr, `${JSON.stringify(next, null, "\t")}\n`, "utf8");
	const added = presetDocView(loadPresetDoc(next, base.name))
		.map((b) => b.id)
		.filter((id) => !beforeIds.has(id));
	return { blocks: patch.blocks?.length ?? 0, added };
}

/** 草稿落盘（save=true）或整份丢弃（save=false） */
function savePresetDraft(cwd: string, save: boolean): void {
	if (!save) {
		clearPresetOverride(cwd);
		return;
	}
	const config = loadConfig(cwd);
	if (!config.preset) throw new Error(t("当前未配置预设文件"));
	const doc = loadEffectivePreset(cwd).doc ?? loadDiskPreset(cwd)?.doc;
	if (!doc) throw new Error(t("预设文件不存在：{file}", { file: config.preset }));
	writeJsonWithBackup(resolvePath(cwd, config.preset), doc.raw);
	clearPresetOverride(cwd);
}

/** 换用某份预设（null = 不用预设）。与面板同语义：**丢弃未保存草稿**。false = 文件不存在 */
function selectPresetFile(cwd: string, file: string | null): boolean {
	const config = loadConfig(cwd) as unknown as Record<string, unknown>;
	clearPresetOverride(cwd);
	if (file === null || file === "") {
		delete config.preset;
	} else {
		const safe = validatePresetPath(file);
		if (!existsSync(resolvePath(cwd, safe))) return false;
		config.preset = safe;
	}
	writeJsonWithBackup(configPath(cwd), config);
	return true;
}

/** 供 ScriptApiService 复用的预设宿主：与面板同源读取/写草稿/保存，并触发配置热刷新 */
export function createScriptPresetHost(cwd: string, refresh: () => Promise<void>): ScriptPresetHost {
	const toSnap = (file: string | null, doc: PresetDoc, dirty: boolean): ScriptPresetSnapshot => ({
		file,
		name: doc.name,
		kind: doc.kind,
		dirty,
		samplers: doc.samplers,
		blocks: presetDocView(doc, { full: true }),
		raw: doc.raw,
	});
	const get = (name?: string): ScriptPresetSnapshot | null => {
		const cfg = loadConfig(cwd);
		const wanted = typeof name === "string" ? name.trim() : "";
		if (!wanted || wanted === "in_use") {
			const eff = loadEffectivePreset(cwd);
			if (!eff.doc) return null;
			return toSnap(eff.path, eff.doc, eff.fromOverride);
		}
		const all = listPresetFiles(cwd);
		const hit = all.find(
			(p) => p.file === wanted || p.name === wanted || presetNameFromFile(p.file) === presetNameFromFile(wanted),
		);
		if (!hit) return null;
		const abs = resolvePath(cwd, hit.file);
		if (!existsSync(abs)) return null;
		try {
			const doc = readPresetDoc(cwd, hit.file);
			return toSnap(hit.file, doc, cfg.preset === hit.file && existsSync(presetOverridePath(cwd)));
		} catch {
			return null;
		}
	};
	return {
		list: () => ({
			active: loadConfig(cwd).preset ?? null,
			presets: listPresetFiles(cwd),
		}),
		get,
		update: async ({ target, patch }) => {
			const res = writePresetDraft(cwd, patch);
			if (target === "save") {
				savePresetDraft(cwd, true);
			}
			await refresh();
			const snap = get("in_use");
			if (!snap) throw new Error(t("当前未配置预设文件"));
			return { snapshot: snap, added: res.added, refreshed: true };
		},
	};
}

// ---------- 预设装载态同步：装载即转译、改开关即转译（2026-09-12 用户定序） ----------

interface PresetSyncDeps {
	runSideText: RestHost["runSideText"];
	/** 声明留档用的模型名 */
	modelLabel?: string;
}

export interface PresetSyncResult {
	/** none=未装载且无残留；stripped=卸载后剥净；unchanged=产物未变；written=产物已写 */
	state: "none" | "stripped" | "unchanged" | "written";
	preset?: string;
	active?: number;
	disabled?: number;
	/** 本次向模型声明的段数（0＝全部命中留档） */
	declared?: number;
	/** 声明失败：这些段按「拿不准一律留」落成活动条目，下次同步再问 */
	declareError?: string;
	pending?: number;
}

/**
 * 声明留档（全局一份，跟预设本体住一起——世界书同款形状）：`assets/presets/.liyuan/预设声明-*.json`。
 * 声明分类的是预设块，不依赖卡；按卡留档会让每张卡首次装载同一份预设
 * 都问一次模型（实测 20+ 秒），改为全局共享，一份预设只声明一次。
 */
export const declarationPath = (cwd: string, presetName: string): string =>
	join(cwd, PRESETS_DIR, ".liyuan", `预设声明-${presetSlug(presetName)}.json`); // i18n-ignore：文件名协议

/** 旧按卡留档：全局档缺失时的回读来源（读到即上提全局），只读不写 */
const legacyDeclarationPath = (cardDir: string, presetName: string): string =>
	join(cardDir, ".liyuan", `预设声明-${presetSlug(presetName)}.json`); // i18n-ignore：文件名协议

/** 声明失败后的退避（同一预设 60 秒内不再问模型）——每拨一次开关就撞一次 402 没有意义 */
const declareFailedAt = new Map<string, number>();
const DECLARE_RETRY_MS = 60_000;

/** 两份文件的条目级合并：先剥旧预设条目再追加；产物相同不写；剥空了就删文件（那份本就是我们生成的） */
function mergePresetEntriesInto(path: string, section: string, base: string): { changed: boolean } {
	const exists = existsSync(path);
	const raw = exists ? readFileSync(path, "utf8") : base;
	const stripped = exists ? stripPresetEntries(raw) : raw;
	let next = stripped;
	if (section) next = stripped.trim() ? `${stripped.trimEnd()}\n\n${section}` : section;
	next = next.trim() ? `${next.trim()}\n` : "";
	if (exists && next === raw) return { changed: false };
	if (!next) {
		if (exists) unlinkSync(path);
		return { changed: exists };
	}
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, next, "utf8");
	return { changed: true };
}

/**
 * 唯一主人：`config.preset`（含未保存草稿）⇒ 当前卡 APPEND_SYSTEM.md / AGENTS.md 里的（预设）条目。
 * 每次配置刷新跑一遍（装载/卸载/拨开关/保存/还原/换卡/启动都经过 softRefreshConfig）：
 * - 引擎按开关编译（含宏与 EJS） → 缺声明的段问一次模型（全局留档按块复用）
 *   → 分流成逐块（预设）条目（机制段成关闭条目）；
 * - 无预设 ⇒ 两份文件里的预设条目剥净。台上不直接吃装载的预设（materials.ts）。
 */
export async function syncPresetTranslation(
	cwd: string,
	deps: PresetSyncDeps,
	opts: { reprocess?: boolean } = {},
): Promise<PresetSyncResult> {
	const config = loadConfig(cwd);
	if (!config.card) return { state: "none" };
	const cardDir = dirname(resolvePath(cwd, config.card));
	const appendPath = cardRulesPath(cardDir);
	const agentsAbs = cardAgentsPath(cardDir);
	const { doc } = loadEffectivePreset(cwd);
	if (!doc) {
		const a = mergePresetEntriesInto(appendPath, "", "");
		const b = mergePresetEntriesInto(agentsAbs, "", "");
		return { state: a.changed || b.changed ? "stripped" : "none" };
	}
	const card = loadCardFile(resolvePath(cwd, config.card));
	const macro = { charName: card.name, userName: config.userName };
	const pieces = declarePieces(await compilePresetWithEjs(doc));

	// 声明留档：全局一份（按块 identifier 命中就复用）；缺的才问模型
	const declAbs = declarationPath(cwd, doc.name);
	let stored: PresetDeclaration | null = null;
	if (existsSync(declAbs)) {
		try {
			stored = JSON.parse(readFileSync(declAbs, "utf8")) as PresetDeclaration;
		} catch {
			stored = null;
		}
	}
	// 旧按卡留档上提：全局档还没有时回读当前卡那份——声明实质不依赖卡，读到即全库生效
	let lifted = false;
	if (!stored) {
		const legacyAbs = legacyDeclarationPath(cardDir, doc.name);
		if (existsSync(legacyAbs)) {
			try {
				stored = JSON.parse(readFileSync(legacyAbs, "utf8")) as PresetDeclaration;
				lifted = true;
			} catch {
				stored = null;
			}
		}
	}
	// 旧缓存可能把解析兜底当成功；没有内容指纹的条目不再冒充已声明。
	const hashes = new Map(pieces.map((p) => [p.id, declarePieceHash(p)]));
	const known = new Map(
		(opts.reprocess ? [] : (stored?.entries ?? []))
			.filter((e) => isDeclareStation(e.station) && e.sourceHash && (!hashes.has(e.identifier) || e.sourceHash === hashes.get(e.identifier)))
			.map((e) => [e.identifier, e]),
	);
	const missing = pieces.filter((p) => !known.has(p.id));
	let declareError: string | undefined;
	let declared = 0;
	if (missing.length > 0) {
		const key = declAbs;
		const failedAt = declareFailedAt.get(key) ?? 0;
		if (!opts.reprocess && Date.now() - failedAt < DECLARE_RETRY_MS) {
			declareError = t("声明模型刚失败过，稍后再试");
		} else {
			const result = await runPresetDeclaration(missing, { preset: doc.name }, deps.runSideText);
			for (const e of result.entries) known.set(e.identifier, e);
			declared = result.entries.length;
			declareError = result.error;
			if (result.pending.length) declareFailedAt.set(key, Date.now());
			else declareFailedAt.delete(key);
			const nextDecl: PresetDeclaration = {
				version: 1,
				preset: doc.name,
				createdAt: new Date().toISOString(),
				model: deps.modelLabel,
				entries: [...known.values()],
			};
			mkdirSync(dirname(declAbs), { recursive: true });
			writeFileSync(declAbs, JSON.stringify(nextDecl, null, "\t"), "utf8");
			// 原始响应与解析结果分开留证；不写入任何送模文件。
			writeFileSync(
				declAbs.replace(/\.json$/, ".response.json"),
				JSON.stringify(
					{
						preset: doc.name,
						model: deps.modelLabel,
						createdAt: nextDecl.createdAt,
						pending: result.pending,
						attempts: result.attempts,
					},
					null,
					"\t",
				),
				"utf8",
			);
		}
	} else if (lifted && stored) {
		// 旧档整份命中（无需重问模型）：归一后落全局（剥掉旧形态的 card 字段），其余卡此后直接命中
		const liftedDecl: PresetDeclaration = {
			version: 1,
			preset: stored.preset || doc.name,
			createdAt: stored.createdAt,
			...(stored.model ? { model: stored.model } : {}),
			entries: [...known.values()],
		};
		mkdirSync(dirname(declAbs), { recursive: true });
		writeFileSync(declAbs, JSON.stringify(liftedDecl, null, "\t"), "utf8");
	}
	// 转译用的声明＝留档 ＋ 未声明段按「拿不准一律留」（normalizeDeclaration 对缺项落 writing，不落盘）
	const declaration: PresetDeclaration = {
		version: 1,
		preset: doc.name,
		createdAt: stored?.createdAt ?? new Date().toISOString(),
		model: stored?.model ?? deps.modelLabel,
		entries: [...known.values()],
	};
	const r = await translatePresetWithDeclarationAsync(doc, declaration, macro);

	// 无档案的卡：投影打底——档案一落盘卡即进文件模式（刀3）。
	// 投影底稿只给卡自己的内容（世界书由紧随其后的 syncLorebookMirror 独立镜像持有，不硬编码抄进档案）
	let agentsBase = "";
	if (!existsSync(agentsAbs) && r.agentsSection) {
		const materials = loadStageMaterials(cwd);
		agentsBase = projectCardToAgents(materials.card, [], config);
	}
	const a = mergePresetEntriesInto(appendPath, r.appendMarkdown, "");
	const b = mergePresetEntriesInto(agentsAbs, r.agentsSection, agentsBase);
	if (a.changed || b.changed || declared > 0) {
		const reportAbs = join(cardDir, ".liyuan", `转译报告-${presetSlug(doc.name)}.md`); // i18n-ignore：文件名协议
		mkdirSync(dirname(reportAbs), { recursive: true });
		writeFileSync(reportAbs, declareTranslateReport(doc, r, declaration, config.preset ?? doc.name), "utf8");
	}
	const pending = pieces.filter((p) => !known.has(p.id)).length;
	return {
		state: a.changed || b.changed ? "written" : "unchanged",
		preset: doc.name,
		active: r.lines.filter((l) => l.action === "append" || l.action === "agents").length,
		disabled: r.lines.filter((l) => l.action === "disabled").length,
		declared,
		declareError,
		pending,
	};
}

// ---------- 世界书蓝灯镜像：挂上就有、卸下就没、书改了跟着改（2026-09-12 用户点名） ----------

/**
 * 卡档案 AGENTS.md 在场（文件模式）时，挂载书的常驻条目以 `## 标题（世界书·书名）` 条目镜像在档案里，
 * 由本函数在每次配置刷新时整组重写：先剥掉全部 `（世界书·…）` 条目，再按当前挂载书的有效常驻集
 * （与台上同一份：用户停用、协议判定、MVU 规则归属都已应用）重新落。文件就是实时的，条目视图看得见。
 * 档案不在场 ⇒ 台上本就从挂载书现场装配，无事可做。
 */
/**
 * 剥离可能由旧投影抄入档案的 `# 世界设定（常驻事实）` 大节及其下属无主条目。
 * 世界书内容只应由 syncLorebookMirror 以带后缀条目形态动态持有，不应有静态大节残留。
 */
function stripWorldSettingsSection(md: string): string {
	const lines = md.split(/\r?\n/);
	const out: string[] = [];
	let inside = false;
	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed.startsWith("#") && !trimmed.startsWith("##")) {
			// 一级大标题
			if (/^#\s+世界设定(?:（常驻事实）)?/.test(trimmed)) {
				inside = true;
				continue;
			} else {
				inside = false;
			}
		}
		// 如果在世界设定大节内部，且遇到了属于预设的条目（带（预设）后缀），退出该大节保护预设
		if (inside && /##.*（预设）/.test(trimmed)) {
			inside = false;
		}
		if (!inside) {
			out.push(line);
		}
	}
	return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function syncLorebookMirror(cwd: string): { state: "none" | "unchanged" | "written"; entries: number } {
	const config = loadConfig(cwd);
	const agentsAbs = cardAgentsPath(dirname(resolvePath(cwd, config.card)));
	if (!existsSync(agentsAbs)) return { state: "none", entries: 0 };
	const materials = loadStageMaterials(cwd);
	const bookOf = bookOfEntries(mountedLorebookPaths(config).map((rel) => resolvePath(cwd, rel)));
	const used = new Set<string>();
	const mirror: string[] = [];
	const allConstant = materials.entries.filter((e) => e.constant).sort((a, b) => a.order - b.order);
	for (const e of allConstant) {
		const book = bookOf(e) ?? "补充设定"; // i18n-ignore：镜像进 AGENTS.md，送模
		const title = (e.comment || e.keys?.[0] || `条目 ${e.uid}`).trim(); // i18n-ignore：送模
		mirror.push(formatEntry(uniqueEntryName(title, lorebookSourceSuffix(book), used), e.content, e.enabled));
	}
	const raw = readFileSync(agentsAbs, "utf8");
	const strippedLore = stripEntriesWhere(raw, (e) => e.source?.kind === "lorebook");
	const stripped = stripWorldSettingsSection(strippedLore);
	let next = stripped;
	if (mirror.length > 0) next = stripped.trim() ? `${stripped.trimEnd()}\n\n${mirror.join("\n")}` : mirror.join("\n");
	next = next.trim() ? `${next.trim()}\n` : "";
	if (next === raw) return { state: "unchanged", entries: mirror.length };
	writeFileSync(agentsAbs, next, "utf8");
	return { state: "written", entries: mirror.length };
}

/**
 * 局部提示词反向同步（用户修改 APPEND_SYSTEM.md 或 AGENTS.md 里的预设/世界书条目时，
 * 同步修改对应的预设块与世界书源文件，避免紧随其后的 syncCardFiles 把修改覆盖回去）。
 */
async function syncBackFromCardPrompts(cwd: string, scope: "card" | "agents", nextMarkdown: string): Promise<void> {
	const nextEntries = parsePromptEntries(nextMarkdown);
	const config = loadConfig(cwd);
	const cardDir = dirname(resolvePath(cwd, config.card));
	const card = loadCardFile(resolvePath(cwd, config.card));
	const prevMarkdown = (() => {
		if (scope === "card") {
			const p = cardRulesPath(cardDir);
			return existsSync(p) ? readFileSync(p, "utf8") : "";
		}
		const p = cardAgentsPath(cardDir);
		if (existsSync(p)) return readFileSync(p, "utf8");
		const materials = loadStageMaterials(cwd);
		const bookOf = bookOfEntries(mountedLorebookPaths(config).map((rel) => resolvePath(cwd, rel)));
		const allConstant = materials.entries.filter((e) => e.constant).sort((a, b) => a.order - b.order);
		return projectCardToAgents(materials.card, allConstant, config, { bookOf });
	})();
	const prevEntries = parsePromptEntries(prevMarkdown);
	const prevEntryNames = new Set(prevEntries.map((e) => e.name));
	const prevEntriesMap = new Map(prevEntries.map((e) => [e.name, e]));

	// 1. 反向同步（预设）条目
	const { doc } = loadEffectivePreset(cwd);
	if (doc && config.preset) {
		const declAbs = declarationPath(cwd, doc.name);
		let stored: PresetDeclaration | null = null;
		if (existsSync(declAbs)) {
			try {
				stored = JSON.parse(readFileSync(declAbs, "utf8")) as PresetDeclaration;
			} catch {
				stored = null;
			}
		}
		if (!stored) {
			const legacyAbs = legacyDeclarationPath(cardDir, doc.name);
			if (existsSync(legacyAbs)) {
				try {
					stored = JSON.parse(readFileSync(legacyAbs, "utf8")) as PresetDeclaration;
				} catch {
					stored = null;
				}
			}
		}
		const rawPieces = declarePieces(await compilePresetWithEjs(doc));
		const evalPieces = declarePieces(await assembleForDeclareWithEjs(doc, { charName: card.name, userName: config.userName }));
		const norm = normalizeDeclaration(
			stored ?? { version: 1, preset: doc.name, createdAt: new Date().toISOString(), entries: [] },
			rawPieces,
		);
		const stationOf = new Map(norm.entries.map((e) => [e.identifier, e]));

		const appendNames = new Set<string>();
		const agentsNames = new Set<string>();
		const expectedPreset: Array<{
			id: string;
			target: "card" | "agents";
			entryName: string;
			evalText: string;
			enabled: boolean;
		}> = [];
		for (const p of evalPieces) {
			const decl = stationOf.get(p.id);
			const station = decl?.station ?? "writing";
			if (station === "wrapper") continue;
			if (station === "identity") {
				const entryName = uniqueEntryName(p.name, PRESET_SOURCE_SUFFIX, appendNames);
				const enabled = decl?.enabled ?? true;
				expectedPreset.push({ id: p.id, target: "card", entryName, evalText: p.text, enabled });
			} else {
				const entryName = uniqueEntryName(p.name, PRESET_SOURCE_SUFFIX, agentsNames);
				const enabled = decl?.enabled ?? station === "writing";
				expectedPreset.push({ id: p.id, target: "agents", entryName, evalText: p.text, enabled });
			}
		}

		const nextPresetMap = new Map(
			nextEntries
				.filter((e) => e.source?.kind === "preset" && e.name !== `预设提示词${PRESET_SOURCE_SUFFIX}`) // i18n-ignore：协议名
				.map((e) => [e.name, e]),
		);

		const blockPatches: PresetBlockPatch[] = [];
		const contentChangedIds = new Set<string>();
		const enabledChanged = new Map<string, boolean>();

		for (const item of expectedPreset.filter((x) => x.target === scope)) {
			const hit = nextPresetMap.get(item.entryName);
			if (!hit) {
				if (prevEntryNames.has(item.entryName)) {
					blockPatches.push({ id: item.id, remove: true });
				}
				continue;
			}
			const prevHit = prevEntriesMap.get(item.entryName);
			const currentEscaped = prevHit ? prevHit.content.trim() : escapeEntryText(item.evalText.trim());
			if (hit.content.trim() !== currentEscaped) {
				const unescaped = hit.content.replace(/^＃(\s)/gm, "#$1");
				blockPatches.push({ id: item.id, content: unescaped });
				contentChangedIds.add(item.id);
			}
			const prevEnabled = prevHit ? prevHit.enabled : item.enabled;
			if (hit.enabled !== prevEnabled) {
				enabledChanged.set(item.id, hit.enabled);
			}
		}

		if (blockPatches.length > 0) {
			const nextRaw = patchPresetRaw(doc, { blocks: blockPatches });
			const presetAbs = resolvePath(cwd, config.preset);
			if (existsSync(presetAbs)) {
				writeJsonWithBackup(presetAbs, nextRaw);
			}
			const ovr = presetOverridePath(cwd);
			if (existsSync(ovr)) {
				writeFileSync(ovr, `${JSON.stringify(nextRaw, null, "\t")}\n`, "utf8");
			}
		}

		if (blockPatches.length > 0 || enabledChanged.size > 0) {
			const updatedDoc = loadEffectivePreset(cwd).doc ?? doc;
			const updatedPieces = declarePieces(await compilePresetWithEjs(updatedDoc));
			const updatedMap = new Map(updatedPieces.map((p) => [p.id, p]));
			const nextDeclEntries: DeclareEntry[] = [];
			for (const e of norm.entries) {
				const p = updatedMap.get(e.identifier);
				if (!p) continue;
				const nextEnabled = enabledChanged.has(e.identifier) ? enabledChanged.get(e.identifier) : e.enabled;
				const nextHash = contentChangedIds.has(e.identifier) || e.sourceHash ? declarePieceHash(p) : undefined;
				nextDeclEntries.push({
					...e,
					chars: p.text.length,
					...(typeof nextEnabled === "boolean" ? { enabled: nextEnabled } : {}),
					...(nextHash ? { sourceHash: nextHash } : {}),
				});
			}
			mkdirSync(dirname(declAbs), { recursive: true });
			writeFileSync(
				declAbs,
				JSON.stringify(
					{
						version: 1,
						preset: updatedDoc.name,
						createdAt: stored?.createdAt ?? new Date().toISOString(),
						...(stored?.model ? { model: stored.model } : {}),
						entries: nextDeclEntries,
					},
					null,
					"\t",
				),
				"utf8",
			);
		}
	}

	// 2. 反向同步（世界书·书名）条目（仅 AGENTS.md）
	if (scope === "agents") {
		const materials = loadStageMaterials(cwd);
		const bookOf = bookOfEntries(mountedLorebookPaths(config).map((rel) => resolvePath(cwd, rel)));
		const allConstant = materials.entries.filter((e) => e.constant).sort((a, b) => a.order - b.order);
		const used = new Set<string>();
		const expectedLore: Array<{
			entryName: string;
			entry: typeof allConstant[number];
			fp: string;
		}> = [];
		for (const e of allConstant) {
			const book = bookOf(e) ?? "补充设定"; // i18n-ignore
			const title = (e.comment || e.keys?.[0] || `条目 ${e.uid}`).trim(); // i18n-ignore
			const entryName = uniqueEntryName(title, lorebookSourceSuffix(book), used);
			expectedLore.push({ entryName, entry: e, fp: loreFingerprint(e.content) });
		}

		const nextLoreMap = new Map(
			nextEntries
				.filter((e) => e.source?.kind === "lorebook")
				.map((e) => [e.name, e]),
		);

		for (const item of expectedLore) {
			const hit = nextLoreMap.get(item.entryName);
			if (!hit) {
				if (prevEntryNames.has(item.entryName)) {
					deleteLoreEntryAnywhere(cwd, loadConfig(cwd), item.fp);
				}
				continue;
			}
			const prevHit = prevEntriesMap.get(item.entryName);
			const prevEnabled = prevHit ? prevHit.enabled : item.entry.enabled;
			if (hit.enabled !== prevEnabled) {
				const curCfg = loadConfig(cwd);
				const nextDisabled = toggleDisabledLore(curCfg.disabledLore, [item.fp], hit.enabled);
				const nextCfgObj = { ...curCfg } as Record<string, unknown>;
				if (nextDisabled.length > 0) nextCfgObj.disabledLore = nextDisabled;
				else delete nextCfgObj.disabledLore;
				writeJsonWithBackup(configPath(cwd), nextCfgObj);
				if (hit.enabled) {
					patchLoreEntryAnywhere(cwd, loadConfig(cwd), item.fp, { enabled: true });
				}
			}
			const currentEscaped = prevHit ? prevHit.content.trim() : escapeEntryText(item.entry.content.trim());
			if (hit.content.trim() !== currentEscaped) {
				const unescaped = hit.content.replace(/^＃(\s)/gm, "#$1");
				patchLoreEntryAnywhere(cwd, loadConfig(cwd), item.fp, { content: unescaped });
			}
		}
	}
}

/** 配置刷新时的卡文件对账：预设转译 + 世界书镜像（各认自己的来源后缀，互不相扰） */
export async function syncCardFiles(
	cwd: string,
	deps: PresetSyncDeps = { runSideText: async () => ({ error: "no-side-model" }) },
	opts: { reprocess?: boolean } = {},
): Promise<{
	preset: PresetSyncResult;
	strippedPresetEntries: boolean;
	lore: ReturnType<typeof syncLorebookMirror>;
}> {
	const preset = await syncPresetTranslation(cwd, deps, opts);
	const lore = syncLorebookMirror(cwd);
	return { preset, strippedPresetEntries: preset.state === "stripped", lore };
}

// ---------- 世界书文件管理（PLAN-PANELS-V2 §2.3：选书/导入/删除） ----------

const LOREBOOKS_DIR = "assets/lorebooks";

/** 世界书扫描目录：assets/lorebooks + 各挂载书所在目录（用户素材常在项目外） */
function lorebookDirSpecs(cwd: string, config: RpConfig): Array<{ abs: string; relBase: string }> {
	const specs = [{ abs: join(cwd, LOREBOOKS_DIR), relBase: LOREBOOKS_DIR }];
	for (const rel of mountedLorebookPaths(config)) {
		const base = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ".";
		const abs = resolvePath(cwd, base);
		if (!specs.some((s) => s.abs === abs)) specs.push({ abs, relBase: base });
	}
	return specs;
}

const lorebookMetaCache = new Map<string, { mtimeMs: number; count: number | null; displayName: string }>();

function listLorebookFiles(cwd: string, config: RpConfig): Array<{ path: string; name: string; entryCount: number; declared: number | null; mtimeMs: number }> {
	const out: Array<{ path: string; name: string; entryCount: number; declared: number | null; mtimeMs: number }> = [];
	for (const spec of lorebookDirSpecs(cwd, config)) {
		if (!existsSync(spec.abs)) continue;
		for (const f of readdirSync(spec.abs)) {
			if (!f.endsWith(".json")) continue;
			const abs = join(spec.abs, f);
			let mtimeMs = 0;
			try {
				mtimeMs = statSync(abs).mtimeMs;
			} catch {
				continue;
			}
			const cached = lorebookMetaCache.get(abs);
			// Prefer JSON `name` over bare filename — zip tools (Windows Compress-Archive)
			// often corrupt non-ASCII filenames while leaving UTF-8 content intact.
			let displayName = f.replace(/\.json$/i, "");
			let count: number | null;
			if (cached && cached.mtimeMs === mtimeMs) {
				count = cached.count;
				displayName = cached.displayName || displayName;
			} else {
				try {
					const raw = readJsonFile(abs) as Record<string, unknown>;
					const entries = normalizeEntries(raw.entries);
					count = entries.length > 0 ? entries.length : null; // 0 条=不是世界书（同目录常混有卡/预设）
					if (typeof raw.name === "string" && raw.name.trim()) {
						displayName = raw.name.trim();
					}
				} catch {
					count = null;
				}
				lorebookMetaCache.set(abs, { mtimeMs, count, displayName });
			}
			if (count === null) continue;
			const declaration = readDeclaration(abs);
			out.push({
				path: `${spec.relBase}/${f}`,
				name: displayName,
				entryCount: count,
				/** 刀4：协议判定数据状态——null=无判定文件（不过滤），数字=已判定停用的条目数 */
				declared: declaration ? declaration.entries.length : null,
				mtimeMs,
			});
		}
	}
	return out;
}

// ---------- 条目写侧：面板与工具共用一套寻址与善后 ----------
//
// 「改用户的书」这件事只能有一套实现。此前 PUT/DELETE 两个端点各抄一遍寻址 + 指纹迁移；
// 工具化之后再抄就是几份追着彼此跑——2026-08-22 收成下面三个函数。

/** 相对 cwd 的展示路径（回执里报「改了哪本」用） */
function relToCwd(cwd: string, abs: string): string {
	return abs.startsWith(cwd) ? abs.slice(cwd.length + 1).replace(/\\/g, "/") : abs;
}

/**
 * 可写目标的寻址范围：书单里的全部世界书 + 本卡补充设定集。
 * scope 可选：`"agent"` = 只认补充设定集；给路径 = 只认书单里的那一本
 * （**不接受任意文件路径**——书单与面板展示同源，越界即报错）。
 */
export function loreWriteTargets(cwd: string, config: RpConfig, scope?: string): string[] {
	const p = (scope ?? "").replace(/\\/g, "/").trim();
	const known = listLorebookFiles(cwd, config).map((b) => b.path);
	if (p) {
		const matched =
			known.find((k) => k === p) ??
			known.find(
				(k) =>
					k === `assets/lorebooks/${p.replace(/\.json$/i, "")}.json` ||
					k.endsWith(`/${p}`) ||
					k.endsWith(`/${p}.json`),
			);
		if (!matched) throw new Error(t("不是已知的世界书文件"));
		return [resolvePath(cwd, matched)];
	}
	return known.map((k) => resolvePath(cwd, k));
}

/**
 * 按指纹改一条：扫遍可写目标，命中哪本改哪本。
 * 内容变了＝换身份（指纹是内容 md5），停用清单里的旧指纹必须跟着迁移，
 * 否则用户亲手关掉的条目会静默复活。
 */
export function patchLoreEntryAnywhere(
	cwd: string,
	config: RpConfig,
	fingerprint: string,
	patch: LoreEntryPatch,
	scope?: string,
): { entry: LorebookEntry; newFingerprint: string; path: string } | null {
	for (const abs of loreWriteTargets(cwd, config, scope)) {
		if (!existsSync(abs)) continue;
		const r = patchLorebookFileEntry(abs, fingerprint, patch);
		if (!r) continue;
		if (r.newFingerprint !== fingerprint && config.disabledLore?.includes(fingerprint)) {
			const disabled = config.disabledLore.map((d) => (d === fingerprint ? r.newFingerprint : d));
			writeJsonWithBackup(configPath(cwd), { ...config, disabledLore: disabled });
		}
		return { ...r, path: relToCwd(cwd, abs) };
	}
	return null;
}

/** 按指纹删一条：同一寻址；顺手清掉停用清单里的残留指纹（删掉的条目不该继续占位）。 */
export function deleteLoreEntryAnywhere(
	cwd: string,
	config: RpConfig,
	fingerprint: string,
	scope?: string,
): { entry: LorebookEntry; path: string } | null {
	for (const abs of loreWriteTargets(cwd, config, scope)) {
		if (!existsSync(abs)) continue;
		const removed = deleteLorebookFileEntry(abs, fingerprint);
		if (!removed) continue;
		if (config.disabledLore?.includes(fingerprint)) {
			const disabled = config.disabledLore.filter((d) => d !== fingerprint);
			const next = { ...config } as Record<string, unknown>;
			if (disabled.length > 0) next.disabledLore = disabled;
			else delete next.disabledLore;
			writeJsonWithBackup(configPath(cwd), next);
		}
		return { entry: removed, path: relToCwd(cwd, abs) };
	}
	return null;
}

/** 书单 + 当前挂载（`lorebook_files` 工具与 GET /api/lorebooks 同源） */
export function lorebookShelf(
	cwd: string,
	config: RpConfig,
): { books: Array<{ path: string; name: string; entryCount: number }>; mounted: string[] } {
	return { books: listLorebookFiles(cwd, config), mounted: mountedLorebookPaths(config) };
}

/**
 * 挂载/卸载一本，返回挂载后的完整列表。
 * 挂载方向校验「是不是有效世界书」——与 POST /api/lorebooks/select 同一条：空书挂不上。
 */
export function setLorebookMounted(cwd: string, config: RpConfig, path: string, mounted: boolean): string[] {
	let p = path.replace(/\\/g, "/").trim();
	if (p && !existsSync(resolvePath(cwd, p))) {
		const candidate = `assets/lorebooks/${p.replace(/\.json$/i, "")}.json`;
		if (existsSync(resolvePath(cwd, candidate))) p = candidate;
	}
	if (mounted) {
		const abs = resolvePath(cwd, p);
		if (!existsSync(abs) || loadLorebookFile(abs).length === 0) {
			throw new Error(t("不是有效的世界书文件（空书要先写入条目）：{path}", { path: p }));
		}
	}
	const cur = new Set(mountedLorebookPaths(config));
	if (mounted) cur.add(p);
	else cur.delete(p);
	const next = [...cur];
	writeJsonWithBackup(configPath(cwd), setMountedLorebooks(config, next));
	return next;
}

/**
 * 新建一本世界书：**连第一条一起写，写完直接挂载**。返回 null = 同名已存在。
 *
 * 为什么不支持「建空书」：空书在本系统里根本不成立——`listLorebookFiles` 按条目数过滤
 * （0 条＝同目录混进来的卡/预设，跳过），挂载校验也拒空书。于是空书既列不出、挂不上，
 * 连 `loreWriteTargets` 都寻址不到它，建了等于没建（8/22 探针实测撞上这个死胡同）。
 */
/**
 * 建一本新世界书（`POST /api/lorebooks`，用户新建）。
 *
 * **首条必填，不接受空书**——这不是保守，是下游两条硬约束（8/29 实跑坐实，别再试图放宽）：
 *  1. `setLorebookMounted` 校验「空书要先写入条目」，空书挂不上；
 *  2. `listLorebookFiles` 用「entries 条数 > 0」当**「这个 json 到底是不是世界书」的判据**
 *     （同目录常混有卡/预设文件），所以空书压根不出现在书单里。
 * 于是空书是用户看不见、也用不了的孤儿文件——写首条失败就删盘。
 *
 * - `mount` 缺省 `true`（agent 原行为）；用户新建时可选不挂载，与「导入」那套挂载选择一致。
 * - 任何一步失败都 `unlinkSync` 回滚：否则盘上留个孤儿，下次同名新建被「已存在」挡死。
 */
export function createLorebookWithEntry(
	cwd: string,
	config: RpConfig,
	name: string,
	first: NewLoreEntryInput,
	opts?: { mount?: boolean },
): { path: string; mounted: string[] } | null {
	const safe = `${name.trim().replace(/[\\/:*?"<>|]/g, "-").replace(/\.json$/i, "")}.json`;
	if (safe === ".json") throw new Error(t("书名无效"));
	const rel = `${LOREBOOKS_DIR}/${safe}`;
	const abs = join(cwd, LOREBOOKS_DIR, safe);
	if (existsSync(abs)) return null;
	mkdirSync(dirname(abs), { recursive: true });
	writeFileSync(abs, `${JSON.stringify({ name: name.trim(), entries: {} }, null, "\t")}\n`, "utf8");
	if (!appendLorebookFileEntry(abs, first)) {
		unlinkSync(abs); // 首条没写进去 = 建出来的是挂不上、列不出的空书，不留盘
		throw new Error(t("首条内容为空，未建书"));
	}
	try {
		return {
			path: rel,
			mounted: opts?.mount !== false ? setLorebookMounted(cwd, config, rel, true) : mountedLorebookPaths(config),
		};
	} catch (e) {
		try {
			unlinkSync(abs); // 挂载失败不留孤儿文件，否则同名再建会被「已存在」挡死
		} catch {
			/* best-effort */
		}
		throw e;
	}
}

/** 合并语料及来源；内容指纹用于精确读取。 */
export function loadMergedLoreMarked(cwd: string, config: RpConfig): Array<LorebookEntry & { agentWritten?: boolean; source?: string }> {
	const { entries } = loadMergedLoreWithSource(cwd, config);
	const sources = new Map<string, string>();
	for (const rel of mountedLorebookPaths(config)) {
		const abs = resolvePath(cwd, rel);
		if (existsSync(abs)) for (const entry of loadLorebookFile(abs)) sources.set(loreFingerprint(entry.content), rel);
	}
	return entries.map((e) => ({ ...e, ...(sources.get(loreFingerprint(e.content)) ? { source: sources.get(loreFingerprint(e.content)) } : {}) }));
}

// ---------- persona 投影（PLAN-PANELS-V2 §2.5：config.userName/userPersona=当前 persona 的镜像） ----------

function projectPersonaToConfig(cwd: string, p: Persona): void {
	const config = loadConfig(cwd) as unknown as Record<string, unknown>;
	config.userName = p.name;
	config.userPersona = p.persona;
	writeJsonWithBackup(configPath(cwd), config);
}

// ---------- 卡库 / 身份：面板与两个 agent 面共用（M-D7 工具化）----------

interface NewCardInput {
	name: string;
	description?: string;
	personality?: string;
	scenario?: string;
	firstMes: string;
	mesExample?: string;
	alternateGreetings?: string[];
}

/**
 * 建一张新角色卡（CharaCard V3 JSON）。**唯一实现**，两类入口共用（8/29 提取）：
 * agent 的 `card_create` 工具
 * 与 `POST /api/cards`（用户自己新建——此前只能导入酒馆卡，不能创作）。
 *
 * - 同名拒写，返回 `null`（不覆盖用户已有的卡）。
 * - 写完立刻 `loadCardFile` 回读验证：解析不出名字就删盘回滚，不留一张打不开的卡。
 * - **不切换当前卡**：新卡出现在卡库里由用户自己打开（与 `card_create` 原有语义一致）。
 * - 同时返回相对路径 `path`（卡库/前端的标识口径）与绝对路径 `abs`（agent 薄壳沿用原回执，行为不变）。
 */
export function createCardFile(cwd: string, input: NewCardInput): { name: string; path: string; abs: string } | null {
	const safe = input.name.replace(/[\\/<>:"|?*]/g, "_").slice(0, 120).trim();
	if (!safe) throw new Error(t("卡名无效"));
	const fileName = `${safe}.json`;
	const dest = join(cwd, "assets", "cards", fileName);
	// 同名拒写：暂存里没有（创建后即升格清空），也要查已升格的卡空间
	if (existsSync(dest) || listCardSpaces(cwd).some((s) => basename(s.cardFile) === fileName)) return null;
	const card = {
		spec: "chara_card_v3",
		spec_version: "3.0",
		data: {
			name: safe,
			description: input.description ?? "",
			personality: input.personality ?? "",
			scenario: input.scenario ?? "",
			first_mes: input.firstMes,
			mes_example: input.mesExample ?? "",
			alternate_greetings: input.alternateGreetings ?? [],
			tags: [],
			creator: "",
			character_version: "",
		},
	};
	mkdirSync(dirname(dest), { recursive: true });
	writeFileSync(dest, `${JSON.stringify(card, null, 2)}\n`, "utf8");
	try {
		if (!loadCardFile(dest).name) throw new Error(t("角色卡解析失败"));
	} catch (e) {
		try {
			unlinkSync(dest); // 不留一张打不开的卡
		} catch {
			/* best-effort */
		}
		throw e instanceof Error ? new Error(t("{message}，已回滚", { message: e.message })) : e;
	}
	// 落库即建卡空间（与导入同一条）：新卡从出生就在两层布局里；升格失败留在暂存，仍可用
	try {
		const space = createCardSpace(cwd, dest, safe, { move: true });
		return { name: safe, path: `${CARDS_ROOT}/${space.folder}/${basename(space.cardFile)}`, abs: space.cardFile };
	} catch (err) {
		console.error(`[liyuan] 新建卡升格失败（留在暂存）：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：服务端日志
		return { name: safe, path: `assets/cards/${fileName}`, abs: dest };
	}
}

/**
 * 若目标角色卡在 `cards/<卡>/卡.json` 中保存了专属 `lorebooks`，切换卡片时自动应用该列表
 * （过滤掉磁盘上已不存在的文件）；未保存过则保留当前挂载不变。
 */
function applySavedCardLorebooks(cwd: string, cardPath: string, config: Record<string, unknown>): void {
	const space = resolveCardSpace(cwd, cardPath);
	if (!space) return;
	const cardCfg = loadCardConfig(space.dir);
	if (!Array.isArray(cardCfg.lorebooks)) return;
	const valid = cardCfg.lorebooks
		.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
		.map((p) => p.replace(/\\/g, "/"))
		.filter((p) => existsSync(resolvePath(cwd, p)));
	Object.assign(config, setMountedLorebooks(config as unknown as RpConfig, valid));
}

function syncLockedCardLorebooksIfAny(cwd: string, cardPath: string, paths: string[]): void {
	const space = resolveCardSpace(cwd, cardPath);
	if (!space) return;
	if (Array.isArray(loadCardConfig(space.dir).lorebooks)) {
		saveCardConfig(space.dir, { lorebooks: paths });
	}
}

/**
 * 换卡：验卡 → 写 config（清掉随卡走的 displayName/greetingIndex）→ 按卡投影身份与已保存世界书 → 切/建会话。
 * POST /api/card/switch 用此函数。
 */
async function selectCard(
	cwd: string,
	host: RestHost,
	cardPath: string,
	opts?: { switchSession?: boolean },
): Promise<{ name: string; path: string; result: "switched" | "created"; embeddedLoreCount: number; persona: string | null; promoted: boolean }> {
	const card = loadCardFile(resolvePath(cwd, cardPath)); // 先验卡，坏卡不落盘
	const config = loadConfig(cwd) as unknown as Record<string, unknown>;
	// 暂存卡（还住在 assets/cards/ 的导入卡）在真正打开时升格为卡空间：搬进 cards/<卡名>/、
	// 旧扁平会话各成一个子项目——「新建项目」这一层由此长出来。当前卡本身不升格：
	// 它可能正开着会话，搬文件会动到活会话（切走再切回即自愈）。
	const prevCard = typeof config.card === "string" ? config.card : "";
	let finalPath = cardPath;
	if (!sameCardPath(cardPath, prevCard, cwd)) {
		const promoted = promoteStagedCard(cwd, projectSessionDir(cwd, host.agentDir()), cardPath);
		if (promoted) finalPath = promoted;
	}
	delete config.displayName;
	delete config.greetingIndex;
	config.card = finalPath;
	applySavedCardLorebooks(cwd, finalPath, config);
	writeJsonWithBackup(configPath(cwd), config);
	if (finalPath !== cardPath) removeAssetUsage(cwd, "cards", cardPath);
	recordAssetUsage(cwd, "cards", finalPath);
	const persona = personaForCard(loadPersonas(cwd), finalPath);
	if (persona) projectPersonaToConfig(cwd, persona);
	const result = await host.switchToCard(opts);
	return {
		name: card.name,
		path: finalPath,
		result,
		embeddedLoreCount: card.book.length,
		persona: persona?.name ?? null,
		promoted: finalPath !== cardPath,
	};
}

/** 当前卡的绝对路径（开场白等卡文件写侧共用） */
export function currentCardPath(cwd: string, config: RpConfig): string {
	return resolvePath(cwd, config.card);
}

/** 解析接口请求的目标角色卡：缺省或与当前卡相同走当前卡，其他卡须通过卡库白名单校验 */
function resolveTargetCard(
	cwd: string,
	config: RpConfig,
	requested?: string | null,
): { abs: string; rel: string; isCurrent: boolean } {
	const trimmed = typeof requested === "string" ? requested.trim() : "";
	const curAbs = currentCardPath(cwd, config);
	if (!trimmed || sameCardPath(trimmed, config.card, cwd)) {
		return { abs: curAbs, rel: config.card, isCurrent: true };
	}
	const abs = assertLibraryCard(cwd, config, trimmed);
	return { abs, rel: trimmed, isCurrent: false };
}

// ---------- 路由 ----------

/** /api/* 请求处理；非 /api 路径返回 false 交回静态托管 */
export function importEmbeddedLoreForCards(
	cwd: string,
	targets: Array<{ card: string; mount: boolean }>,
	config: RpConfig,
): {
	results: Array<{ path: string; entryCount: number; name: string; mounted: boolean }>;
	newlyMounted: string[];
	nextConfig: RpConfig | null;
} {
	if (targets.length === 0) throw new Error(t("缺少角色卡"));

	mkdirSync(join(cwd, LOREBOOKS_DIR), { recursive: true });
	const results: Array<{ path: string; entryCount: number; name: string; mounted: boolean }> = [];
	const newlyMounted: string[] = [];

	for (const t of targets) {
		const card = loadCardFile(resolvePath(cwd, t.card));
		if (card.book.length === 0) continue;
		const safeBase = card.name.replace(/[\\/:*?"<>|]/g, "-").trim() || "card-lore";
		const stJson = exportStLorebook(card.name, card.book);
		const jsonStr = `${JSON.stringify(stJson, null, "\t")}\n`;

		let file = `${safeBase}.json`;
		let dest = join(cwd, LOREBOOKS_DIR, file);
		let n = 2;
		while (existsSync(dest)) {
			try {
				const existing = readFileSync(dest, "utf8");
				if (existing.trim() === jsonStr.trim()) {
					break;
				}
			} catch {
				/* ignore */
			}
			file = `${safeBase}-${n}.json`;
			dest = join(cwd, LOREBOOKS_DIR, file);
			n += 1;
		}
		writeFileSync(dest, jsonStr, "utf8");
		const rel = `${LOREBOOKS_DIR}/${file}`;
		if (t.mount) {
			newlyMounted.push(rel);
		}
		results.push({ path: rel, entryCount: card.book.length, name: card.name, mounted: t.mount });
	}

	if (results.length === 0) {
		throw new Error(t("所选角色卡均无内嵌世界书"));
	}

	let nextConfig: RpConfig | null = null;
	if (newlyMounted.length > 0) {
		const existing = mountedLorebookPaths(config);
		const merged = [...existing];
		for (const p of newlyMounted) {
			if (!merged.includes(p)) merged.push(p);
		}
		nextConfig = setMountedLorebooks(config, merged);
	}

	return { results, newlyMounted, nextConfig };
}

/**
 * `card_project` 执行 `apply` / `undo` 后：若角色卡内嵌 `character_book` 含有条目，
 * 自动将其同步写出至 `assets/lorebooks/<卡名>.json` 并确保挂载到当前配置，
 * 避免模型通过 `card_project` 写入卡内世界书后在梨园【世界书】面板与 `lorebook_list` 中不可见。
 */
export function syncCardAuthoringLore(cwd: string, cardAbsPath: string, mountToConfig = true): string | null {
	let card: ReturnType<typeof loadCardFile>;
	try {
		card = loadCardFile(cardAbsPath);
	} catch {
		return null;
	}
	if (!card || card.book.length === 0) return null;
	mkdirSync(join(cwd, LOREBOOKS_DIR), { recursive: true });
	const safeBase = card.name.replace(/[\\/:*?"<>|]/g, "-").trim() || "card-lore";
	const file = `${safeBase}.json`;
	const dest = join(cwd, LOREBOOKS_DIR, file);
	const stJson = exportStLorebook(card.name, card.book);
	writeFileSync(dest, `${JSON.stringify(stJson, null, "\t")}\n`, "utf8");
	lorebookMetaCache.delete(dest);
	const rel = `${LOREBOOKS_DIR}/${file}`;
	if (mountToConfig) {
		const config = loadConfig(cwd);
		const existing = mountedLorebookPaths(config);
		if (!existing.includes(rel)) {
			const merged = [...existing, rel];
			writeJsonWithBackup(configPath(cwd), setMountedLorebooks(config, merged));
			const space = resolveCardSpace(cwd, config.card);
			if (space && Array.isArray(loadCardConfig(space.dir).lorebooks)) {
				saveCardConfig(space.dir, { lorebooks: merged });
			}
		}
	}
	return rel;
}

/**
 * 用户显式删掉一个素材文件（刀3）：落在受保护目录里的一律进回收站，不硬删。
 * 卡工作空间（cards/<卡>/ 整棵）不在受保护清单里——那里有自己的「相关数据」语义，照旧。
 */
function deleteAssetOrFile(cwd: string, abs: string): void {
	if (isProtectedPath(relative(cwd, abs))) {
		assetVault(cwd).trashAsset(abs);
		return;
	}
	unlinkSync(abs);
}

export async function handleApiRequest(req: IncomingMessage, res: ServerResponse, host: RestHost): Promise<boolean> {
	const handled = await routeApiRequest(req, res, host);
	// 经 API 的资产写/删之后补一次快照（刀3）：GET 不动盘，跳过。
	// 什么都没变时只是一轮 stat，不落检查点——所以每条写请求都过一遍也便宜。
	if (handled && req.method !== "GET" && req.method !== "HEAD") {
		try {
			assetVault(host.cwd).snapshot("api");
		} catch (err) {
			console.error(`[liyuan] 素材快照失败：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：服务端日志
		}
	}
	return handled;
}

async function routeApiRequest(req: IncomingMessage, res: ServerResponse, host: RestHost): Promise<boolean> {
	const url = (req.url ?? "/").split("?")[0];
	if (!url.startsWith("/api/")) return false;
	const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
	const route = `${req.method} ${url}`;

	/** 触发会话重载/切换的写操作在流式中拒绝 */
	const refuseWhileStreaming = (): boolean => {
		if (!host.isStreaming()) return false;
		sendJson(res, 409, { error: t("正在生成回复，请稍候（或先停止）再操作") });
		return true;
	};

	try {
		switch (route) {
			// ---- 命令清单（输入框补全用；单一来源 src/commands.ts） ----
			case "GET /api/commands": {
				const lang = query.get("lang");
				const loc = lang === "en" || lang === "zh" ? lang : undefined;
				sendJson(res, 200, { commands: localizedCommands(loc) });
				return true;
			}
			// ---- 命令桥（agent 自操作 / 脚本化入口；PLAN-PHASE3 §6.3 三入口之一） ----
			case "POST /api/command": {
				const body = JSON.parse(await readBody(req)) as { text?: string };
				const text = (body.text ?? "").trim();
				const m = /^\/(\w+)(?:\s|$)/.exec(text);
				if (!m || !RP_COMMANDS.some((c) => c.name === m[1])) {
					throw new Error(t("不是可用命令：{text}（可用：{list}）", { text: text.slice(0, 40), list: RP_COMMANDS.map((c) => `/${c.name}`).join(" ") }));
				}
				const queued = host.queueCommand(text);
				sendJson(res, 200, { ok: true, queued, note: queued ? t("生成中：已排队到本轮结束执行") : t("已提交执行") });
				return true;
			}

			// ---- 梨园自身脚本接口（06/07 文档：真实业务负责人 + 目标绑定 + 结构化完成回执） ----
			case "GET /api/script/capabilities": {
				const env = await host.invokeScriptApi({ action: "capabilities.read" });
				sendJson(res, 200, env);
				return true;
			}
			case "POST /api/script": {
				const rawBody = await readBody(req);
				const body = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
				const env = await host.invokeScriptApi(body);
				sendJson(res, 200, env);
				return true;
			}

			// ---- 文生音（气泡配音 / 脚本） ----
			case "POST /api/tts": {
				const body = JSON.parse(await readBody(req)) as { text?: string; caption?: string };
				const text = (body.text ?? "").trim();
				if (!text) throw new Error(t("缺少 text"));
				const r = await host.ttsSpeak(text, body.caption?.trim() || undefined);
				sendJson(res, 200, { ok: true, ...r });
				return true;
			}

			// ---- agent 模式：稿子正文（hello 只带目录，正文走这里，有 gzip） ----
			case "GET /api/story": {
				sendJson(res, 200, host.storyView());
				return true;
			}
			case "GET /api/story/diff": {
				const id = (query.get("checkpoint") ?? "").trim();
				if (!id) throw new Error(t("需要 checkpoint"));
				sendJson(res, 200, host.storyDiff(id));
				return true;
			}
			case "POST /api/story/edit": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { name?: string; text?: string | null };
				const name = (body.name ?? "").trim();
				if (!name || (typeof body.text !== "string" && body.text !== null)) throw new Error(t("需要 name 与 text（null＝删除）"));
				sendJson(res, 200, { ok: true, ...(await host.editStoryFile({ name, text: body.text })) });
				return true;
			}
			case "POST /api/story/batch": {
				if (refuseWhileStreaming()) return true;
				if (!host.applyStoryBatch) throw new Error(t("当前环境不支持章节批处理"));
				const body = JSON.parse(await readBody(req)) as {
					upserts?: Array<{ name?: string; text?: string }>;
					renames?: Array<{ from?: string; to?: string }>;
					deletes?: string[];
					message?: string;
				};
				const upserts = Array.isArray(body.upserts)
					? body.upserts
							.filter((u) => typeof u?.name === "string" && typeof u?.text === "string")
							.map((u) => ({ name: u.name!.trim(), text: u.text! }))
					: undefined;
				const renames = Array.isArray(body.renames)
					? body.renames
							.filter((r) => typeof r?.from === "string" && typeof r?.to === "string")
							.map((r) => ({ from: r.from!.trim(), to: r.to!.trim() }))
					: undefined;
				const deletes = Array.isArray(body.deletes)
					? body.deletes.filter((d): d is string => typeof d === "string" && d.trim().length > 0).map((d) => d.trim())
					: undefined;
				const message = typeof body.message === "string" ? body.message.trim() : undefined;
				sendJson(res, 200, { ok: true, ...(await host.applyStoryBatch({ upserts, renames, deletes, message })) });
				return true;
			}
			case "GET /api/story/export": {
				if (!host.exportStory) throw new Error(t("当前环境不支持正文导出"));
				const rawFmt = (query.get("format") ?? "txt").trim().toLowerCase();
				const format = (rawFmt === "md" || rawFmt === "html" || rawFmt === "zip" ? rawFmt : "txt") as "txt" | "md" | "html" | "zip";
				const filesRaw = (query.get("files") ?? "").trim();
				const files = filesRaw ? filesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
				const title = (query.get("title") ?? "").trim() || undefined;
				const out = host.exportStory({ format, files, title });
				writeMaybeGzip(res, 200, out.data, {
					"content-type": out.mime,
					"content-disposition": `attachment; filename="story.${out.ext}"; filename*=UTF-8''${encodeURIComponent(out.fileName)}`,
				});
				return true;
			}
			case "GET /api/session/export": {
				if (!host.exportSession) throw new Error(t("当前环境不支持对话导出"));
				const rawFmt = (query.get("format") ?? "html").trim().toLowerCase();
				const format = (rawFmt === "txt" || rawFmt === "md" ? rawFmt : "html") as "html" | "txt" | "md";
				const title = (query.get("title") ?? "").trim() || undefined;
				const out = host.exportSession({ format, title });
				writeMaybeGzip(res, 200, out.data, {
					"content-type": out.mime,
					"content-disposition": `attachment; filename="transcript.${out.ext}"; filename*=UTF-8''${encodeURIComponent(out.fileName)}`,
				});
				return true;
			}

			// ---- 世界线（存档时间线） ----
			case "GET /api/worldline": {
				sendJson(res, 200, host.worldlineView() satisfies WorldlineView);
				return true;
			}
			case "POST /api/worldline/delete-save": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { saveId?: string };
				const saveId = (body.saveId ?? "").trim();
				if (!saveId) throw new Error(t("缺少 saveId"));
				host.deleteWorldlineSave(saveId);
				sendJson(res, 200, { ok: true, view: host.worldlineView() });
				return true;
			}
			case "POST /api/worldline/rename": {
				const body = JSON.parse(await readBody(req)) as { worldlineId?: string; name?: string };
				const worldlineId = (body.worldlineId ?? "").trim();
				const name = (body.name ?? "").trim();
				if (!worldlineId || !name) throw new Error(t("需要 worldlineId 与 name"));
				host.renameWorldline(worldlineId, name);
				sendJson(res, 200, { ok: true, view: host.worldlineView() });
				return true;
			}
			case "POST /api/worldline/jump": {
				if (refuseWhileStreaming()) return true;
				if (!host.jumpWorldline) throw new Error(t("当前环境不支持世界线跳转"));
				const body = JSON.parse(await readBody(req)) as { entryId?: string };
				const entryId = (body.entryId ?? "").trim();
				if (!entryId) throw new Error(t("缺少 entryId"));
				await host.jumpWorldline(entryId);
				sendJson(res, 200, { ok: true, view: host.worldlineView() });
				return true;
			}

			// ---- 上传区（附件随消息模型）：原始字节直传，文件名走 query（免 multipart 解析依赖）。
			// 不触碰会话：流式中也允许（agent 下一轮注入的【上传文件】速览自然可见）
			case "POST /api/upload": {
				const rawName = (query.get("name") ?? "").trim();
				if (!rawName) throw new Error(t("缺少 name（URL 编码的原始文件名）"));
				const data = await readBodyRaw(req, MAX_UPLOAD);
				if (data.length === 0) throw new Error(t("文件内容为空"));
				const saved = saveUpload(host.cwd, rawName, data);
				sendJson(res, 200, { ok: true, file: saved.file, bytes: saved.bytes, size: formatBytes(saved.bytes) });
				return true;
			}
			case "GET /api/uploads": {
				const map = (u: { file: string; name: string; bytes: number; mtimeMs: number }) => ({
					file: u.file,
					name: u.name,
					size: formatBytes(u.bytes),
					mtimeMs: u.mtimeMs,
				});
				sendJson(res, 200, {
					/** 我的上传：.liyuan-uploads/ */
					uploads: listUploads(host.cwd).map(map),
					/** 本地图片：.liyuan-media/（AI show_image 等） */
					media: listMedia(host.cwd).map(map),
				});
				return true;
			}
			case "DELETE /api/uploads": {
				const file = query.get("file") ?? "";
				// 只许删 .liyuan-uploads/ 或 .liyuan-media/ 顶层文件
				let base = "";
				let dir = "";
				if (file.startsWith(UPLOAD_PREFIX) || file.startsWith(UPLOAD_PREFIX_LEGACY)) {
					base = normalizeDataPath(file).slice(UPLOAD_PREFIX.length);
					dir = DIRS.uploads;
				} else if (file.startsWith(MEDIA_PREFIX) || file.startsWith(MEDIA_PREFIX_LEGACY)) {
					base = normalizeDataPath(file).slice(MEDIA_PREFIX.length);
					dir = DIRS.media;
				}
				if (!dir || !base || base.includes("/") || base.includes("\\") || base.includes("..")) {
					throw new Error(t("非法路径"));
				}
				const abs = join(host.cwd, dir, base);
				if (!existsSync(abs)) throw new Error(t("文件不存在"));
				unlinkSync(abs);
				sendJson(res, 200, { ok: true });
				return true;
			}

			// ---- 内置向量记忆（按「角色卡+对话」隔离；设置面板一等公民） ----
			case "GET /api/memory": {
				sendJson(res, 200, getMemoryStatus(host.cwd, host.memoryScope()));
				return true;
			}
			case "PUT /api/memory": {
				const body = JSON.parse(await readBody(req)) as {
					enabled?: boolean;
					searchTopK?: number;
					injectOnTurn?: boolean;
					embedMode?: "local" | "cloud";
					cloudEmbed?: { baseUrl?: string; apiKey?: string; model?: string };
					stores?: Array<{
						id: string;
						enabled?: boolean;
						everyNTurns?: number;
						maxChunks?: number;
						name?: string;
					}>;
				};
				const sc = host.memoryScope();
				const cur = getMemoryStatus(host.cwd, sc).config;
				updateMemoryConfig(host.cwd, {
					...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
					...(typeof body.searchTopK === "number" ? { searchTopK: body.searchTopK } : {}),
					...(typeof body.injectOnTurn === "boolean" ? { injectOnTurn: body.injectOnTurn } : {}),
					...(body.embedMode === "local" || body.embedMode === "cloud" ? { embedMode: body.embedMode } : {}),
					...(body.cloudEmbed
						? {
								cloudEmbed: {
									baseUrl: body.cloudEmbed.baseUrl ?? cur.cloudEmbed.baseUrl,
									apiKey: body.cloudEmbed.apiKey ?? "",
									model: body.cloudEmbed.model ?? cur.cloudEmbed.model,
								},
							}
						: {}),
				});
				if (Array.isArray(body.stores)) {
					for (const s of body.stores) {
						if (!s?.id) continue;
						updateStoreConfig(host.cwd, s.id, {
							...(typeof s.enabled === "boolean" ? { enabled: s.enabled } : {}),
							...(typeof s.everyNTurns === "number" ? { everyNTurns: s.everyNTurns } : {}),
							...(typeof s.maxChunks === "number" ? { maxChunks: s.maxChunks } : {}),
							...(typeof s.name === "string" ? { name: s.name } : {}),
						});
					}
				}
				sendJson(res, 200, getMemoryStatus(host.cwd, sc));
				return true;
			}
			case "POST /api/memory/search": {
				const body = JSON.parse(await readBody(req)) as { storeId?: string; query?: string; topK?: number };
				const storeId = (body.storeId ?? "narrative").trim();
				const query = (body.query ?? "").trim();
				if (!query) throw new Error(t("缺少 query"));
				const hits = await memorySearch(host.cwd, host.memoryScope(), storeId, query, body.topK);
				sendJson(res, 200, { hits });
				return true;
			}
			case "POST /api/memory/import": {
				const body = JSON.parse(await readBody(req)) as {
					storeId?: string;
					text?: string;
					fileName?: string;
				};
				// 仅额外库；剧情库禁止导入
				const storeId = (body.storeId ?? "external").trim() || "external";
				const text = (body.text ?? "").trim();
				if (!text) throw new Error(t("缺少 text"));
				const sc = host.memoryScope();
				const r = await memoryImportText(host.cwd, sc, storeId, text, body.fileName);
				if (r.added > 0) {
					const label = body.fileName?.trim() || t("额外库");
					host.notify(
						"info",
						t("向量记忆：向量化成功 · 额外库 +{n} 条（「{label}」· 当前对话）", { n: r.added, label }),
					);
				} else if (r.chunks > 0) {
					host.notify("info", t("向量记忆：内容已在库中（无新增）"));
				}
				sendJson(res, 200, { ok: true, ...r, ...getMemoryStatus(host.cwd, sc) });
				return true;
			}
			case "POST /api/memory/manual": {
				// 手动向量化 → 仅额外库，每段/块一条
				const body = JSON.parse(await readBody(req)) as {
					text?: string;
					title?: string;
					storeId?: string;
				};
				const text = (body.text ?? "").trim();
				if (!text) throw new Error(t("缺少 text"));
				const sc = host.memoryScope();
				const r = await memoryManualAdd(host.cwd, sc, text, {
					title: body.title,
					storeId: body.storeId,
				});
				if (r.added > 0) {
					host.notify(
						"info",
						t("向量记忆：手动向量化成功 · 额外库 +{n} 条（当前对话）", { n: r.added }),
					);
				} else {
					host.notify("info", t("向量记忆：内容已在库中（无新增）"));
				}
				sendJson(res, 200, { ok: true, ...r, ...getMemoryStatus(host.cwd, sc) });
				return true;
			}
			case "GET /api/memory/chunks": {
				const storeId = (query.get("storeId") ?? "external").trim() || "external";
				const sc = host.memoryScope();
				const chunks = memoryListChunks(host.cwd, sc, storeId);
				sendJson(res, 200, { storeId, chunks });
				return true;
			}
			case "DELETE /api/memory/chunk": {
				const storeId = (query.get("storeId") ?? "").trim();
				const id = (query.get("id") ?? "").trim();
				if (!storeId) throw new Error(t("缺少 storeId"));
				if (!id) throw new Error(t("缺少 id"));
				const sc = host.memoryScope();
				const ok = memoryDeleteChunk(host.cwd, sc, storeId, id);
				if (!ok) throw new Error(t("条目不存在或已删除"));
				host.notify("info", t("向量记忆：已删除 1 条"));
				sendJson(res, 200, { ok: true, ...getMemoryStatus(host.cwd, sc) });
				return true;
			}
			case "POST /api/memory/chunk/delete": {
				// 兼容不便发 DELETE body 的客户端
				const body = JSON.parse(await readBody(req)) as { storeId?: string; id?: string };
				const storeId = (body.storeId ?? "").trim();
				const id = (body.id ?? "").trim();
				if (!storeId) throw new Error(t("缺少 storeId"));
				if (!id) throw new Error(t("缺少 id"));
				const sc = host.memoryScope();
				const ok = memoryDeleteChunk(host.cwd, sc, storeId, id);
				if (!ok) throw new Error(t("条目不存在或已删除"));
				host.notify("info", t("向量记忆：已删除 1 条"));
				sendJson(res, 200, { ok: true, ...getMemoryStatus(host.cwd, sc) });
				return true;
			}
			case "POST /api/memory/probe-embed": {
				const r = await probeCloudEmbed(host.cwd);
				sendJson(res, 200, r);
				return true;
			}
			case "POST /api/memory/reembed": {
				// 保留原文，按当前 embed 模式重算向量（换 local/cloud 后用）
				const body = JSON.parse((await readBody(req)) || "{}") as { storeId?: string };
				const sc = host.memoryScope();
				const r = await memoryReembedScope(host.cwd, sc, {
					storeId: body.storeId?.trim() || undefined,
				});
				const modeLabel = r.mode === "cloud" ? t("云端({model})", { model: r.model }) : t("本地");
				if (r.totalChunks === 0) {
					host.notify("info", t("向量记忆：当前对话库为空，无需重向量化"));
				} else {
					host.notify(
						"info",
						t("向量记忆：重向量化完成 · {updated}/{total} 条 → {mode}（当前对话）", { updated: r.totalUpdated, total: r.totalChunks, mode: modeLabel }),
					);
				}
				sendJson(res, 200, { ok: true, ...r, ...getMemoryStatus(host.cwd, sc) });
				return true;
			}
			case "POST /api/memory/clear": {
				const body = JSON.parse(await readBody(req)) as { storeId?: string };
				const storeId = (body.storeId ?? "").trim();
				if (!storeId) throw new Error(t("缺少 storeId"));
				const sc = host.memoryScope();
				memoryClearStore(host.cwd, sc, storeId);
				sendJson(res, 200, { ok: true, ...getMemoryStatus(host.cwd, sc) });
				return true;
			}
			case "DELETE /api/memory/store": {
				const storeId = (query.get("id") ?? "").trim();
				if (!storeId) throw new Error(t("缺少 id"));
				const sc = host.memoryScope();
				memoryRemoveStore(host.cwd, sc, storeId);
				sendJson(res, 200, { ok: true, ...getMemoryStatus(host.cwd, sc) });
				return true;
			}

			// ---- 技能库：面板只读展示 + /skill:name 显式触发（触发经会话通道，同输入框打命令） ----
			case "GET /api/skills": {
				sendJson(res, 200, {
					skills: listSkills(host.cwd).map((s) => ({
						name: s.name,
						description: s.description,
						file: s.file,
						disableModelInvocation: s.disableModelInvocation === true,
					})),
				});
				return true;
			}
			case "GET /api/skills/content": {
				const file = query.get("file") ?? "";
				const base = file.startsWith(SKILLS_PREFIX) ? file.slice(SKILLS_PREFIX.length) : "";
				if (!base || base.includes("/") || base.includes("\\") || base.includes("..") || !base.endsWith(".md")) {
					throw new Error(t("非法路径"));
				}
				const abs = join(host.cwd, DIRS.skills, base);
				if (!existsSync(abs)) throw new Error(t("技能文件不存在"));
				sendJson(res, 200, { content: readFileSync(abs, "utf8") });
				return true;
			}
			// 技能写入/更新（PLAN-PANELS §2.6）：同名覆盖=更新，frontmatter 由 saveSkill 统一生成
			case "POST /api/skills": {
				const body = JSON.parse(await readBody(req)) as {
					name?: string;
					description?: string;
					content?: string;
					disableModelInvocation?: boolean;
				};
				const name = (body.name ?? "").trim();
				const content = (body.content ?? "").trim();
				if (!name) throw new Error(t("缺少技能名"));
				if (!content) throw new Error(t("技能内容为空"));
				const r = saveSkill(host.cwd, {
					name,
					description: (body.description ?? "").trim(),
					content,
					disableModelInvocation: body.disableModelInvocation === true,
				});
				sendJson(res, 200, { ok: true, ...r, note: t("system prompt 里的技能索引在下次会话重载时更新") });
				return true;
			}
			case "DELETE /api/skills": {
				const file = query.get("file") ?? "";
				const base = file.startsWith(SKILLS_PREFIX) ? file.slice(SKILLS_PREFIX.length) : "";
				if (!base || base.includes("/") || base.includes("\\") || base.includes("..") || !base.endsWith(".md")) {
					throw new Error(t("非法路径"));
				}
				const abs = join(host.cwd, DIRS.skills, base);
				if (!existsSync(abs)) throw new Error(t("技能文件不存在"));
				unlinkSync(abs);
				sendJson(res, 200, { ok: true });
				return true;
			}

			// ---- 台上写作 skill 库（skills/<目录>/SKILL.md）：编辑器 CRUD 与引擎读同一份文件，
			// 保存后下一拍装载即生效（loadStageMaterials 每拍现读）。与 .liyuan-skills（幕后服务笔记）无关。
			case "GET /api/stage-skills": {
				sendJson(res, 200, {
					defaultScope: stageSkillRoot(host.cwd) === stageSkillRoot(host.cwd, "global") ? "global" : "card",
					skills: scanSkillFiles(host.cwd, true).map((s) => ({
						dir: s.dir ?? s.name,
						scope: s.scope,
						shadowed: s.shadowed,
						name: s.name,
						description: s.description,
						chars: s.body.length,
						body: s.body,
						disabled: s.disableModelInvocation === true,
					})),
				});
				return true;
			}
			case "POST /api/stage-skills": {
				const body = JSON.parse(await readBody(req)) as {
					dir?: string;
					name?: string;
					description?: string;
					body?: string;
					disabled?: boolean;
					scope?: "global" | "card";
				};
				if (body.scope !== undefined && body.scope !== "global" && body.scope !== "card") throw new Error(t("scope 须为 global 或 card。"));
				const r = saveStageSkill(host.cwd, {
					dir: typeof body.dir === "string" && body.dir.trim() ? body.dir : undefined,
					name: body.name ?? "",
					description: body.description ?? "",
					body: body.body ?? "",
					scope: body.scope,
					...(typeof body.disabled === "boolean" ? { disabled: body.disabled } : {}),
				});
				sendJson(res, 200, { ok: true, dir: r.dir, note: t("下一拍装载即生效（引擎每拍现读 skills/）") });
				return true;
			}
			case "DELETE /api/stage-skills": {
				const scope = query.get("scope");
				if (scope !== null && scope !== "global" && scope !== "card") throw new Error(t("scope 须为 global 或 card。"));
				deleteStageSkill(host.cwd, query.get("dir") ?? "", scope ?? undefined);
				sendJson(res, 200, { ok: true });
				return true;
			}

			// ---- MCP 外设（柱 4）：多源发现 + 本对话开关 + 项目手写 + 探测 ----
			case "GET /api/mcp": {
				const hub = getMcpHub(host.cwd);
				const catalog = discoverMcpCatalog(host.cwd);
				const statuses = hub.statusList();
				// hub 尚未 session_start 时 sessionEnabled 为空：仍展示目录，enabled 全 false
				const byId = new Map(statuses.map((s) => [s.id, s]));
				const servers = catalog.map((e) => {
					const st = byId.get(e.id);
					if (st) return st;
					return {
						id: e.id,
						name: e.name,
						enabled: false,
						defaultEnabled: e.enabled,
						transport: e.transport,
						status: "disconnected" as const,
						tools: [],
						summary:
							e.transport === "stdio"
								? `${e.command ?? ""} ${(e.args ?? []).join(" ")}`.trim()
								: (e.url ?? ""),
						source: e.source,
						sources: e.sources,
						discovered: e.discovered,
						builtin: e.builtin,
					};
				});
				const project = loadMcpConfig(host.cwd);
				sendJson(res, 200, {
					servers,
					sessionEnabled: hub.getSessionEnabled(),
					// 项目手写条目（编辑表单回填）
					config: project.servers,
					// 发现项的完整配置（编辑发现项→建项目覆盖时预填表单）
					catalog: catalog.map((e) => ({
						id: e.id,
						name: e.name,
						enabled: e.enabled,
						transport: e.transport,
						command: e.command,
						args: e.args,
						env: e.env,
						cwd: e.cwd,
						url: e.url,
						headers: e.headers,
					})),
					// 发现摘要（调试/面板提示）
					discovered: catalog.length,
				});
				return true;
			}
			case "POST /api/mcp/sync": {
				try {
					await host.promptCommand("/mcpsync");
				} catch {
					// 扩展未装载：仅 hub 侧对账
					const hub = getMcpHub(host.cwd);
					await hub.sync();
				}
				sendJson(res, 200, { ok: true, servers: getMcpHub(host.cwd).statusList() });
				return true;
			}
			// 本对话启用/关闭（agent 绑会话）；可选写入「新对话默认」
			case "POST /api/mcp/enable": {
				const body = JSON.parse(await readBody(req)) as {
					id?: string;
					enabled?: boolean;
					/** true=同时写入项目 defaults，影响之后的新对话 */
					persistDefault?: boolean;
				};
				const id = sanitizeServerId(String(body.id ?? ""));
				if (!id) throw new Error(t("缺少 id"));
				const on = body.enabled === true;
				if (body.persistDefault === true) {
					setDefaultEnabled(host.cwd, id, on);
				}
				try {
					await host.promptCommand(`/mcpset ${id} ${on ? "on" : "off"}`);
				} catch (e) {
					throw new Error(t("切换失败：{message}", { message: e instanceof Error ? e.message : String(e) }));
				}
				sendJson(res, 200, {
					ok: true,
					id,
					enabled: on,
					servers: getMcpHub(host.cwd).statusList(),
					sessionEnabled: getMcpHub(host.cwd).getSessionEnabled(),
				});
				return true;
			}
			case "POST /api/mcp/servers": {
				const body = JSON.parse(await readBody(req)) as Partial<McpServerConfig> & { id?: string };
				const cfg = loadMcpConfig(host.cwd);
				const name = String(body.name ?? body.id ?? "").trim();
				if (!name && !body.command && !body.url) throw new Error(t("请填写名称，以及 command 或 url"));
				const id = body.id?.trim()
					? sanitizeServerId(body.id)
					: allocateServerId(host.cwd, name || body.command || "server");
				if (!id) throw new Error(t("无效的服务器 id"));
				if (cfg.servers.some((s) => s.id === id)) throw new Error(t("id「{id}」已在项目配置中", { id }));
				// 手写添加默认关（与发现一致）；调用方可显式 enabled:true
				const server: McpServerConfig = {
					id,
					name: name || id,
					enabled: body.enabled === true,
					transport: body.transport === "http" || body.transport === "sse" ? body.transport : "stdio",
					command: typeof body.command === "string" ? body.command.trim() : undefined,
					args: Array.isArray(body.args) ? body.args.filter((x): x is string => typeof x === "string") : undefined,
					env: body.env && typeof body.env === "object" ? (body.env as Record<string, string>) : undefined,
					cwd: typeof body.cwd === "string" ? body.cwd.trim() : undefined,
					url: typeof body.url === "string" ? body.url.trim() : undefined,
					headers: body.headers && typeof body.headers === "object" ? (body.headers as Record<string, string>) : undefined,
				};
				const v = validateServerConfig(server);
				if (v) throw new Error(v);
				cfg.servers.push(server);
				if (server.enabled) {
					cfg.defaults = { ...(cfg.defaults ?? {}), [id]: true };
				}
				saveMcpConfig(host.cwd, cfg);
				if (server.enabled) {
					try {
						await host.promptCommand(`/mcpset ${id} on`);
					} catch {
						// ignore
					}
				}
				host.notify("info", t("MCP「{name}」已写入项目配置", { name: server.name }));
				sendJson(res, 200, {
					ok: true,
					server,
					servers: getMcpHub(host.cwd).statusList(),
				});
				return true;
			}
			case "PUT /api/mcp/servers": {
				const body = JSON.parse(await readBody(req)) as Partial<McpServerConfig> & { id?: string };
				const id = sanitizeServerId(String(body.id ?? ""));
				if (!id) throw new Error(t("缺少 id"));
				const cfg = loadMcpConfig(host.cwd);
				const idx = cfg.servers.findIndex((s) => s.id === id);
				// 仅项目手写可改 endpoint；发现项请用 enable 开关
				if (idx < 0) {
					if (typeof body.enabled === "boolean") {
						// 发现项：只改开关
						setDefaultEnabled(host.cwd, id, body.enabled);
						try {
							await host.promptCommand(`/mcpset ${id} ${body.enabled ? "on" : "off"}`);
						} catch {
							// ignore
						}
						sendJson(res, 200, {
							ok: true,
							servers: getMcpHub(host.cwd).statusList(),
							sessionEnabled: getMcpHub(host.cwd).getSessionEnabled(),
						});
						return true;
					}
					throw new Error(t("项目中无手写条目「{id}」（发现项只能开关，或先「添加」做项目覆盖）", { id }));
				}
				const prev = cfg.servers[idx];
				const server: McpServerConfig = {
					...prev,
					name: typeof body.name === "string" && body.name.trim() ? body.name.trim() : prev.name,
					enabled: typeof body.enabled === "boolean" ? body.enabled : prev.enabled,
					transport:
						body.transport === "http" || body.transport === "sse" || body.transport === "stdio"
							? body.transport
							: prev.transport,
					command: body.command !== undefined ? String(body.command ?? "").trim() : prev.command,
					args: body.args === null
						? undefined
						: body.args !== undefined
							? Array.isArray(body.args)
								? body.args.filter((x): x is string => typeof x === "string")
								: prev.args
							: prev.args,
					env: body.env === null
						? undefined
						: body.env !== undefined
							? body.env && typeof body.env === "object" && Object.keys(body.env).length > 0
								? (body.env as Record<string, string>)
								: undefined
							: prev.env,
					cwd: body.cwd === null ? undefined : body.cwd !== undefined ? String(body.cwd).trim() || undefined : prev.cwd,
					url: body.url === null ? undefined : body.url !== undefined ? String(body.url).trim() || undefined : prev.url,
					headers: body.headers === null
						? undefined
						: body.headers !== undefined
							? body.headers && typeof body.headers === "object" && Object.keys(body.headers).length > 0
								? (body.headers as Record<string, string>)
								: undefined
							: prev.headers,
				};
				const v = validateServerConfig(server);
				if (v) throw new Error(v);
				cfg.servers[idx] = server;
				cfg.defaults = { ...(cfg.defaults ?? {}), [id]: server.enabled === true };
				saveMcpConfig(host.cwd, cfg);
				try {
					await host.promptCommand(`/mcpset ${id} ${server.enabled ? "on" : "off"}`);
				} catch {
					// ignore
				}
				sendJson(res, 200, { ok: true, server, servers: getMcpHub(host.cwd).statusList() });
				return true;
			}
			case "DELETE /api/mcp/servers": {
				const id = sanitizeServerId(query.get("id") ?? "");
				if (!id) throw new Error(t("缺少 id"));
				const cfg = loadMcpConfig(host.cwd);
				const next = cfg.servers.filter((s) => s.id !== id);
				if (next.length === cfg.servers.length) {
					throw new Error(t("项目中无手写「{id}」（发现项不能删除，关掉即可）", { id }));
				}
				cfg.servers = next;
				if (cfg.defaults) {
					const d = { ...cfg.defaults };
					delete d[id];
					cfg.defaults = d;
				}
				saveMcpConfig(host.cwd, cfg);
				try {
					await host.promptCommand(`/mcpset ${id} off`);
				} catch {
					// ignore
				}
				host.notify("info", t("已删除项目 MCP「{id}」", { id }));
				sendJson(res, 200, { ok: true, servers: getMcpHub(host.cwd).statusList() });
				return true;
			}
			case "POST /api/mcp/probe": {
				const body = JSON.parse(await readBody(req)) as Partial<McpServerConfig> & { id?: string };
				// 允许只传 id：从目录取 endpoint
				let server: McpServerConfig;
				if (body.id && !body.command && !body.url) {
					const hit = discoverMcpCatalog(host.cwd).find((s) => s.id === sanitizeServerId(body.id!));
					if (!hit) throw new Error(t("目录中无「{id}」", { id: body.id }));
					server = {
						id: hit.id,
						name: hit.name,
						enabled: true,
						transport: hit.transport,
						command: hit.command,
						args: hit.args,
						env: hit.env,
						cwd: hit.cwd,
						url: hit.url,
						headers: hit.headers,
					};
				} else {
					server = {
						id: sanitizeServerId(String(body.id ?? "probe")) || "probe",
						name: String(body.name ?? "probe"),
						enabled: true,
						transport: body.transport === "http" || body.transport === "sse" ? body.transport : "stdio",
						command: typeof body.command === "string" ? body.command.trim() : undefined,
						args: Array.isArray(body.args) ? body.args.filter((x): x is string => typeof x === "string") : undefined,
						env: body.env && typeof body.env === "object" ? (body.env as Record<string, string>) : undefined,
						cwd: typeof body.cwd === "string" ? body.cwd.trim() : undefined,
						url: typeof body.url === "string" ? body.url.trim() : undefined,
						headers:
							body.headers && typeof body.headers === "object" ? (body.headers as Record<string, string>) : undefined,
					};
				}
				const result = await probeMcpServer(server);
				sendJson(res, 200, result);
				return true;
			}

			// ---- Agent 自建面板：liyuan-panels 社区格式导入（柱 2）。导出走前端（内容已在 wire，零服务端） ----
			case "POST /api/panels/import": {
				const body = JSON.parse(await readBody(req)) as {
					format?: unknown;
					panels?: unknown;
					name?: unknown;
					kind?: unknown;
					content?: unknown;
				};
				// 宽进：标准 {format:"liyuan-panels",panels:[…]}，也容单面板裸对象 {name,kind,content}
				const list = Array.isArray(body.panels)
					? (body.panels as Array<{ name?: unknown; kind?: unknown; content?: unknown }>)
					: typeof body.name === "string" && typeof body.content === "string"
						? [body]
						: null;
				if (!list || list.length === 0) {
					throw new Error(t('格式不对：需要 liyuan-panels JSON（{"format":"liyuan-panels","version":1,"panels":[{"name","kind","content"}]}）'));
				}
				const result = await host.importPanels(list);
				if (result.imported > 0) {
					host.notify("info", t("已导入 {n} 个面板{failed}", { n: result.imported, failed: result.errors.length ? t("（{n} 个失败）", { n: result.errors.length }) : "" }));
				}
				sendJson(res, result.imported > 0 ? 200 : 400, { ok: result.imported > 0, ...result });
				return true;
			}
			// 用户从面板坞删除：同 agent panel_close（归档，出活跃列表；fs.watch + panelsync）
			case "DELETE /api/panels": {
				const name = (query.get("name") ?? "").trim();
				if (!name) throw new Error(t("缺少 name"));
				await host.closePanel(name);
				host.notify("info", t("已删除面板「{name}」", { name }));
				sendJson(res, 200, { ok: true, name });
				return true;
			}
			// 用户手改面板源码（markdown/svg/html 通用）：写盘 + 收编，下轮 agent 可见
			case "PUT /api/panels": {
				const body = JSON.parse(await readBody(req)) as {
					name?: unknown;
					content?: unknown;
					kind?: unknown;
				};
				const name = typeof body.name === "string" ? body.name.trim() : "";
				if (!name) throw new Error(t("缺少 name"));
				if (typeof body.content !== "string") throw new Error(t("缺少 content"));
				const kind = typeof body.kind === "string" && body.kind.trim() ? body.kind.trim() : undefined;
				const saved = await host.savePanel({ name, content: body.content, kind });
				host.notify("info", t("已保存面板「{name}」", { name: saved.name }));
				sendJson(res, 200, { ok: true, ...saved });
				return true;
			}

			// ---- 会话管理（PLAN-PANELS §2.1）：重命名/删除/导出/全文搜索 ----
			case "GET /api/sessions/search": {
				sendJson(res, 200, { hits: await host.searchSessions(query.get("q") ?? "") });
				return true;
			}
			case "POST /api/sessions/rename": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { path?: string; name?: string };
				if (!body.path || !body.name?.trim()) throw new Error(t("缺少 path / name"));
				await host.renameSession(body.path, body.name);
				sendJson(res, 200, { ok: true });
				return true;
			}
			// 子项目（对话层）改名：只动 对话.json 的 name，不触会话，流式中也无冲突
			case "POST /api/chats/rename": {
				const body = JSON.parse(await readBody(req)) as { chatId?: string; name?: string; card?: string };
				if (!body.chatId || !body.name?.trim()) throw new Error(t("缺少 chatId / name"));
				const cardRef = body.card?.trim()
					? (body.card.trim().startsWith("cards/") ? body.card.trim() : `cards/${body.card.trim()}`)
					: loadConfig(host.cwd).card;
				const space = resolveCardSpace(host.cwd, cardRef);
				if (!space) throw new Error(t("当前卡不在 cards/（老布局没有对话层）"));
				if (!chatIdOk(body.chatId)) throw new Error(t("chatId 不合法"));
				renameChat(space.dir, body.chatId, body.name);
				sendJson(res, 200, { ok: true });
				return true;
			}
			// 导出子项目：整个子项目目录打成 zip 下载
			case "GET /api/chats/export": {
				const chatId = (query.get("chatId") ?? "").trim();
				if (!chatId) throw new Error(t("缺少 chatId"));
				if (!chatIdOk(chatId)) throw new Error(t("chatId 不合法"));
				const cardParam = (query.get("card") ?? "").trim();
				const cardRef = cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card;
				const space = resolveCardSpace(host.cwd, cardRef);
				if (!space) throw new Error(t("当前卡不在 cards/（老布局没有对话层）"));
				const r = exportChatZip(space.dir, chatId);
				writeMaybeGzip(res, 200, r.data, {
					"content-type": "application/zip",
					"content-disposition": `attachment; filename="chat.zip"; filename*=UTF-8''${encodeURIComponent(r.fileName)}`,
				});
				return true;
			}
			// 导入子项目包：落成新的 对话/<新id>/（不覆盖现有），会话重绑定到目标卡（支持 ?card= 指定目标卡）
			case "POST /api/chats/import": {
				const cardParam = (query.get("card") ?? "").trim();
				const cardRef = cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card;
				const space = resolveCardSpace(host.cwd, cardRef);
				if (!space) throw new Error(t("当前卡不在 cards/（老布局没有对话层）"));
				const body = await readBodyRaw(req, MAX_UPLOAD);
				if (!body.length) throw new Error(t("缺少包体（.zip）"));
				const r = importChatZip(space.dir, body, space.cardRef);
				await host.refreshSessionsBroadcast?.();
				sendJson(res, 200, { ok: true, ...r });
				return true;
			}
			// 删除整个子项目（含全部对话、正文、快照与卡级记忆遗忘；支持平滑删除当前项目或非当前卡项目）
			case "DELETE /api/chats": {
				if (refuseWhileStreaming()) return true;
				const chatId = (query.get("chatId") ?? "").trim();
				if (!chatId) throw new Error(t("缺少 chatId"));
				if (!chatIdOk(chatId)) throw new Error(t("chatId 不合法"));
				const cardParam = (query.get("card") ?? "").trim();
				const activeSpace = resolveCardSpace(host.cwd, loadConfig(host.cwd).card);
				if (cardParam) {
					const targetRef = cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`;
					const targetSpace = resolveCardSpace(host.cwd, targetRef);
					if (!targetSpace) throw new Error(t("角色卡不存在"));
					if (!activeSpace || targetSpace.folder !== activeSpace.folder) {
						deleteChat(targetSpace.dir, chatId);
						sendJson(res, 200, { ok: true });
						return true;
					}
				}
				await host.deleteChat(chatId);
				sendJson(res, 200, { ok: true });
				return true;
			}
			// 项目级 .md 资产列举（APPEND_SYSTEM.md / 前情提要.md / 记忆/*.md）
			case "GET /api/chats/assets": {
				const chatId = (query.get("chatId") ?? host.currentChatId() ?? "").trim();
				if (!chatId || !chatIdOk(chatId)) throw new Error(t("chatId 不合法"));
				const space = resolveCardSpace(host.cwd, loadConfig(host.cwd).card);
				if (!space) {
					sendJson(res, 200, { ok: true, chatId, assets: [] });
					return true;
				}
				const cDir = chatDirOf(space.dir, chatId);
				sendJson(res, 200, { ok: true, chatId, assets: listChatMarkdownAssets(cDir) });
				return true;
			}
			case "GET /api/chats/asset": {
				const chatId = (query.get("chatId") ?? host.currentChatId() ?? "").trim();
				const rel = (query.get("path") ?? "").trim().replace(/\\/g, "/");
				if (!chatId || !chatIdOk(chatId) || !rel || isInternalChatWorkspacePath(rel)) throw new Error(t("参数不合法"));
				const space = resolveCardSpace(host.cwd, loadConfig(host.cwd).card);
				if (!space) throw new Error(t("当前卡不在 cards/（老布局没有对话层）"));
				const cDir = chatDirOf(space.dir, chatId);
				const target = resolve(cDir, rel);
				if (!insidePath(cDir, target)) throw new Error(t("路径越界"));
				const MAX_PREVIEW_BYTES = 200 * 1024;
				let content = "";
				let truncated = false;
				let totalBytes = 0;
				if (existsSync(target)) {
					const buf = readFileSync(target);
					totalBytes = buf.byteLength;
					if (buf.byteLength > MAX_PREVIEW_BYTES) {
						content = buf.subarray(0, MAX_PREVIEW_BYTES).toString("utf8");
						truncated = true;
					} else {
						content = buf.toString("utf8");
					}
				}
				sendJson(res, 200, { ok: true, chatId, path: rel, content, ...(truncated ? { truncated: true, totalBytes } : {}) });
				return true;
			}
			case "PUT /api/chats/asset": {
				const body = JSON.parse(await readBody(req)) as { chatId?: string; path?: string; content?: string };
				const chatId = (body.chatId ?? host.currentChatId() ?? "").trim();
				const rel = (body.path ?? "").trim().replace(/\\/g, "/");
				if (!chatId || !chatIdOk(chatId) || !rel || isInternalChatWorkspacePath(rel)) throw new Error(t("参数不合法"));
				const space = resolveCardSpace(host.cwd, loadConfig(host.cwd).card);
				if (!space) throw new Error(t("当前卡不在 cards/（老布局没有对话层）"));
				const cDir = chatDirOf(space.dir, chatId);
				const target = resolve(cDir, rel);
				if (!insidePath(cDir, target)) throw new Error(t("路径越界"));
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, typeof body.content === "string" ? body.content : "", "utf8");
				sendJson(res, 200, { ok: true, chatId, path: rel, assets: listChatMarkdownAssets(cDir) });
				return true;
			}
			case "DELETE /api/chats/asset": {
				const chatId = (query.get("chatId") ?? host.currentChatId() ?? "").trim();
				const rel = (query.get("path") ?? "").trim().replace(/\\/g, "/");
				if (!chatId || !chatIdOk(chatId) || !rel || isInternalChatWorkspacePath(rel)) throw new Error(t("参数不合法"));
				const space = resolveCardSpace(host.cwd, loadConfig(host.cwd).card);
				if (!space) throw new Error(t("当前卡不在 cards/（老布局没有对话层）"));
				const cDir = chatDirOf(space.dir, chatId);
				const target = resolve(cDir, rel);
				if (!insidePath(cDir, target)) throw new Error(t("路径越界"));
				if (existsSync(target)) unlinkSync(target);
				sendJson(res, 200, { ok: true, chatId, assets: listChatMarkdownAssets(cDir) });
				return true;
			}
			// ---- 真实文件管理器接口（card / chat / uploads 三域） ----
			case "GET /api/fs/card-chats": {
				const cardParam = (query.get("card") ?? "").trim();
				const cardRef = cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card;
				const space = resolveCardSpace(host.cwd, cardRef);
				if (!space) {
					sendJson(res, 200, { ok: true, card: cardParam, rpChats: [], agentChats: [] });
					return true;
				}
				const grouped = listCardChatsByMode(space.dir);
				sendJson(res, 200, { ok: true, card: space.folder, ...grouped });
				return true;
			}
			case "GET /api/fs/tree": {
				const scopeKind = (query.get("scope") ?? "chat").trim();
				const cardParam = (query.get("card") ?? "").trim();
				const chatIdParam = (query.get("chatId") ?? host.currentChatId() ?? "").trim();
				let scope: FsScope;
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					if (scopeKind === "card") scope = { kind: "card", card: curSpace.folder };
					else {
						if (!chatIdParam || !chatIdOk(chatIdParam)) throw new Error(t("chatId 不合法"));
						scope = { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
					}
				}
				const tree = scanFsScopeTree(host.cwd, scope);
				const rootRelPath = scope.kind === "uploads" ? "" : modelRelPathOfFsTarget(host.cwd, scope, "");
				sendJson(res, 200, { ok: true, scope, rootRelPath, tree });
				return true;
			}
			case "GET /api/fs/file": {
				const scopeKind = (query.get("scope") ?? "chat").trim();
				const cardParam = (query.get("card") ?? "").trim();
				const chatIdParam = (query.get("chatId") ?? host.currentChatId() ?? "").trim();
				const relPath = (query.get("path") ?? "").trim();
				let scope: FsScope;
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const data = readFsFile(host.cwd, scope, relPath);
				sendJson(res, 200, { ok: true, ...data });
				return true;
			}
			case "PUT /api/fs/file": {
				const body = JSON.parse(await readBody(req)) as {
					scope?: string;
					card?: string;
					chatId?: string;
					path?: string;
					content?: string;
					createOnly?: boolean;
				};
				const scopeKind = (body.scope ?? "chat").trim();
				const cardParam = (body.card ?? "").trim();
				const chatIdParam = (body.chatId ?? host.currentChatId() ?? "").trim();
				const relPath = (body.path ?? "").trim().replace(/\\/g, "/");
				const content = typeof body.content === "string" ? body.content : "";
				const createOnly = body.createOnly === true;
				let scope: FsScope;
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const storyPrefix = "正文/"; // i18n-ignore：磁盘固定目录名
				const activeSpace = resolveCardSpace(host.cwd, loadConfig(host.cwd).card);
				const isActiveCard = scope.kind !== "uploads" && activeSpace?.folder === scope.card;
				const isActiveChat = scope.kind === "chat" && isActiveCard && host.currentChatId() === scope.chatId;
				const isCurrentAgentStoryMd =
					isActiveChat &&
					host.isCurrentChatAgent?.() === true &&
					relPath.startsWith(storyPrefix) &&
					!relPath.slice(storyPrefix.length).includes("/") &&
					/\.md$/i.test(relPath.slice(storyPrefix.length));

				if (isCurrentAgentStoryMd && !createOnly) {
					const storyName = relPath.slice(storyPrefix.length);
					await host.editStoryFile({ name: storyName, text: content });
					sendJson(res, 200, { ok: true, relPath, sizeBytes: Buffer.byteLength(content, "utf8") });
					return true;
				}
				// 校验托管 JSON 格式合法性，避免写坏状态或面板文件
				if (
					isActiveChat &&
					(relPath === "世界状态.json" || relPath === "面板.json" || relPath === "对话.json") // i18n-ignore：磁盘固定文件名
				) {
					JSON.parse(content);
				}
				if (isActiveCard && scope.kind === "card" && (relPath === "AGENTS.md" || relPath === "APPEND_SYSTEM.md")) {
					await syncBackFromCardPrompts(host.cwd, relPath === "AGENTS.md" ? "agents" : "card", content);
				}
				const written = writeFsFile(host.cwd, scope, relPath, content, { createOnly });
				if (isCurrentAgentStoryMd && createOnly) {
					host.syncStoryDirChange?.(t("新建 {name}", { name: relPath.slice(storyPrefix.length) }));
				} else if (isActiveChat && written.relPath === "世界状态.json") { // i18n-ignore：磁盘固定文件名
					host.syncDiskStateToRuntime?.();
				} else if (isActiveChat && written.relPath === "面板.json") { // i18n-ignore：磁盘固定文件名
					host.reloadPanelsFromDisk?.();
				} else if (isActiveChat && written.relPath === "对话.json") { // i18n-ignore：磁盘固定文件名
					await host.refreshSessionsBroadcast?.();
				} else if (
					(isActiveCard &&
						scope.kind === "card" &&
						(written.relPath === "AGENTS.md" ||
							written.relPath === "APPEND_SYSTEM.md" ||
							written.relPath === "卡.json" || // i18n-ignore：磁盘固定文件名
							written.relPath === "补充设定集.json")) || // i18n-ignore：磁盘固定文件名
					(isActiveChat && (written.relPath === "APPEND_SYSTEM.md" || written.relPath === "前情提要.md")) // i18n-ignore：磁盘固定文件名
				) {
					await host.softRefreshConfig();
				}
				sendJson(res, 200, { ok: true, ...written });
				return true;
			}
			case "POST /api/fs/mkdir": {
				const body = JSON.parse(await readBody(req)) as {
					scope?: string;
					card?: string;
					chatId?: string;
					path?: string;
				};
				const scopeKind = (body.scope ?? "chat").trim();
				const cardParam = (body.card ?? "").trim();
				const chatIdParam = (body.chatId ?? host.currentChatId() ?? "").trim();
				let scope: FsScope;
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const r = mkdirFsDir(host.cwd, scope, body.path ?? "");
				sendJson(res, 200, { ok: true, ...r });
				return true;
			}
			case "POST /api/fs/rename": {
				const body = JSON.parse(await readBody(req)) as {
					scope?: string;
					card?: string;
					chatId?: string;
					fromPath?: string;
					toPath?: string;
				};
				const scopeKind = (body.scope ?? "chat").trim();
				const cardParam = (body.card ?? "").trim();
				const chatIdParam = (body.chatId ?? host.currentChatId() ?? "").trim();
				let scope: FsScope;
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const r = renameFsPath(host.cwd, scope, body.fromPath ?? "", body.toPath ?? "", {
					activeSessionFile: host.currentSessionFile?.(),
				});
				const activeSpace = resolveCardSpace(host.cwd, loadConfig(host.cwd).card);
				if (
					scope.kind === "chat" &&
					activeSpace?.folder === scope.card &&
					host.currentChatId() === scope.chatId &&
					host.isCurrentChatAgent?.() === true &&
					(r.fromPath.startsWith("正文/") || r.toPath.startsWith("正文/")) // i18n-ignore：磁盘固定目录名
				) {
					host.syncStoryDirChange?.(t("重命名 {from} → {to}", { from: basename(r.fromPath), to: basename(r.toPath) }));
				}
				sendJson(res, 200, { ok: true, ...r });
				return true;
			}
			case "POST /api/fs/upload": {
				const scopeKind = (query.get("scope") ?? "chat").trim();
				const cardParam = (query.get("card") ?? "").trim();
				const chatIdParam = (query.get("chatId") ?? host.currentChatId() ?? "").trim();
				const targetDir = (query.get("dir") ?? "").trim();
				const rawName = (query.get("name") ?? "").trim();
				if (!rawName) throw new Error(t("缺少文件名"));
				let scope: FsScope;
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const buf = await readBodyRaw(req, MAX_UPLOAD);
				const r = uploadFsBuffer(host.cwd, scope, targetDir, rawName, buf);
				const activeSpace = resolveCardSpace(host.cwd, loadConfig(host.cwd).card);
				if (
					scope.kind === "chat" &&
					activeSpace?.folder === scope.card &&
					host.currentChatId() === scope.chatId &&
					host.isCurrentChatAgent?.() === true &&
					r.relPath.startsWith("正文/") && // i18n-ignore：磁盘固定目录名
					/\.md$/i.test(r.relPath)
				) {
					host.syncStoryDirChange?.(t("导入 {name}", { name: basename(r.relPath) }));
				}
				sendJson(res, 200, { ok: true, ...r });
				return true;
			}
			case "DELETE /api/fs/entry": {
				const scopeKind = (query.get("scope") ?? "chat").trim();
				const cardParam = (query.get("card") ?? "").trim();
				const chatIdParam = (query.get("chatId") ?? host.currentChatId() ?? "").trim();
				const relPath = (query.get("path") ?? "").trim();
				let scope: FsScope;
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const r = deleteFsEntry(host.cwd, scope, relPath, {
					activeSessionFile: host.currentSessionFile?.(),
				});
				const activeSpace = resolveCardSpace(host.cwd, loadConfig(host.cwd).card);
				if (
					scope.kind === "chat" &&
					activeSpace?.folder === scope.card &&
					host.currentChatId() === scope.chatId &&
					host.isCurrentChatAgent?.() === true &&
					r.relPath.startsWith("正文/") // i18n-ignore：磁盘固定目录名
				) {
					host.syncStoryDirChange?.(t("删除 {name}", { name: basename(r.relPath) }));
				}
				sendJson(res, 200, { ok: true, ...r });
				return true;
			}
			case "GET /api/fs/raw": {
				const scopeKind = (query.get("scope") ?? "chat").trim();
				const cardParam = (query.get("card") ?? "").trim();
				const chatIdParam = (query.get("chatId") ?? host.currentChatId() ?? "").trim();
				const relPath = (query.get("path") ?? "").trim();
				let scope: FsScope;
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const resolved = resolveFsScopeTarget(host.cwd, scope, relPath);
				if (!resolved.relPath || !existsSync(resolved.targetAbs) || !statSync(resolved.targetAbs).isFile()) {
					sendJson(res, 404, { error: t("文件不存在") });
					return true;
				}
				const st = statSync(resolved.targetAbs);
				const total = st.size;
				const mime = mimeTypeOfFile(resolved.targetAbs);
				const rangeHeader = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
				if (rangeHeader && total > 0) {
					const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
					if (m) {
						let start = m[1] ? Number.parseInt(m[1], 10) : Math.max(0, total - Number.parseInt(m[2] || "0", 10));
						let end = m[2] ? Math.min(total - 1, Number.parseInt(m[2], 10)) : total - 1;
						if (!m[1] && m[2]) {
							const suffix = Number.parseInt(m[2], 10);
							start = Math.max(0, total - suffix);
							end = total - 1;
						}
						if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
							res.writeHead(416, { "content-range": `bytes */${total}` });
							res.end();
							return true;
						}
						res.writeHead(206, {
							"content-type": mime,
							"accept-ranges": "bytes",
							"content-range": `bytes ${start}-${end}/${total}`,
							"content-length": String(end - start + 1),
							"cache-control": "no-cache",
						});
						createReadStream(resolved.targetAbs, { start, end }).pipe(res);
						return true;
					}
				}
				res.writeHead(200, {
					"content-type": mime,
					"accept-ranges": "bytes",
					"content-length": String(total),
					"cache-control": "no-cache",
				});
				createReadStream(resolved.targetAbs).pipe(res);
				return true;
			}
			case "POST /api/fs/open-in-os": {
				const body = JSON.parse(await readBody(req)) as {
					scope?: string;
					card?: string;
					chatId?: string;
					path?: string;
				};
				const scopeKind = (body.scope ?? "chat").trim();
				const cardParam = (body.card ?? "").trim();
				const chatIdParam = (body.chatId ?? host.currentChatId() ?? "").trim();
				const relPath = (body.path ?? "").trim();
				let scope: FsScope;
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const resolved = resolveFsScopeTarget(host.cwd, scope, relPath);
				const opened = openPathInOs(resolved.targetAbs);
				sendJson(res, 200, { ok: true, ...opened });
				return true;
			}
			case "DELETE /api/sessions": {
				if (refuseWhileStreaming()) return true;
				// path 可给多个（面板多选删除）：一次请求、一条回执——逐条删会连甩 N 个气泡。
				const paths = query.getAll("path").filter((p) => p.trim());
				if (paths.length === 0) throw new Error(t("缺少 path"));
				const failed: string[] = [];
				for (const p of paths) {
					try {
						await host.deleteSession(p);
					} catch (e) {
						failed.push(t("{file}（{message}）", { file: basename(p), message: e instanceof Error ? e.message : String(e) }));
					}
				}
				const done = paths.length - failed.length;
				if (done === 0) throw new Error(t("删除失败：{list}", { list: failed.join(t("；")) }));
				host.notify("info", done === 1 ? t("会话已删除") : t("已删除 {n} 个会话", { n: done }));
				if (failed.length > 0) host.notify("warning", t("{n} 个未能删除：{list}", { n: failed.length, list: failed.join(t("；")) }));
				sendJson(res, 200, { ok: true, deleted: done, failed });
				return true;
			}
			case "GET /api/sessions/export": {
				const path = query.get("path") ?? "";
				if (!path) throw new Error(t("缺少 path"));
				const content = await host.readSessionFile(path);
				res.writeHead(200, {
					"content-type": "application/x-ndjson; charset=utf-8",
					"content-disposition": `attachment; filename="session.jsonl"; filename*=UTF-8''${encodeURIComponent(basename(path))}`,
				});
				res.end(content);
				return true;
			}

			// ---- 卡前端(一档皮肤,spec 2026-07-22 §7 P1) ----
			case "GET /api/cardfront": {
				// 与 GET /api/card 同：当前卡用 resolvePath（支持按路径换卡的非库内路径）
				// 载荷必须与 hello.cardfront 同源(buildCardFrontSnapshot)
				const snap = loadCardFrontSnapshot(host.cwd);
				/**
				 * 作者脚本正文默认**不带**（`?scripts=1` 才带）。
				 * 这条端点每次 hello 后都会被拉一遍（对齐皮肤开关态），而脚本正文实测可达 3.58MB；
				 * 默认带上就是每次重放/回退都白拉一遍。前端按 hello 里的清单指纹判断变没变，
				 * 只在换卡/换预设时才带 `?scripts=1` 拉一次。投影不改数据源，仍是同一份快照。
				 */
				const wantScripts = query.get("scripts") === "1";
				sendJson(res, 200, wantScripts ? snap : { ...snap, scripts: [] });
				return true;
			}
			case "PUT /api/cardfront": {
				const body = JSON.parse(await readBody(req)) as { enabled?: boolean };
				if (typeof body.enabled !== "boolean") throw new Error(t("enabled 必须是布尔值"));
				const config = loadConfig(host.cwd);
				writeJsonWithBackup(configPath(host.cwd), setSkinEnabled(config, config.card, body.enabled));
				sendJson(res, 200, { ok: true, enabled: body.enabled });
				return true;
			}

			// ---- 卡库（PLAN-PANELS §2.7）：清单/立绘/导入/收藏 ----
			case "GET /api/cards": {
				const config = loadConfig(host.cwd);
				const favs = new Set(loadFavs(host.cwd));
				const usage = ensureAssetUsage(host.cwd, "cards", config.card);
				sendJson(res, 200, {
					current: config.card,
					cards: listCardLibrary(host.cwd, config).map((c) => ({
						...c,
						fav: favs.has(c.path),
						lastUsedAt: usage.cards[c.path] ?? 0,
					})),
				});
				return true;
			}
			case "GET /api/cards/image": {
				const p = query.get("path") ?? "";
				const abs = assertLibraryCard(host.cwd, loadConfig(host.cwd), p);
				// PNG 卡＝整份卡文件（图内嵌卡数据）；JSON 卡回落侧挂封面（同名 .png，工坊「应用」落的）
				let img = abs;
				if (!/\.png$/i.test(abs)) {
					img = coverSidecarOf(abs);
					if (!existsSync(img)) throw new Error(t("该卡没有立绘（PNG 卡或已设侧挂封面才有）"));
				}
				/**
				 * 卡图＝整份卡文件（JSON 内嵌在 PNG 里），单张动辄几 MB，必须真缓存住。
				 *
				 * 缓存键归服务端一处：ETag 取 mtime，浏览器带 If-None-Match 回来就发 304。
				 * 调用方因此**不需要**在 URL 上拼任何缓存参数——先前 App 拼 `&t=Date.now()`、
				 * CardPanel 不拼，同一张图成了两个 URL，一次加载把 4.8MB 下了两遍且永不命中缓存。
				 * 两处各造一份 URL 就会各错各的；判据只留一份，调用方拼不错。
				 *
				 * 不再发 immutable：那会让换过卡图的封面最多 7 天不更新（既有缺陷）。
				 * 改为每次条件请求——命中就是一个 304 空响应，比重下几 MB 便宜几个数量级。
				 */
				let mtime = 0;
				try {
					mtime = statSync(img).mtimeMs;
				} catch {
					/* ignore */
				}
				const etag = `"${mtime.toString(16)}"`;
				// 反代（nginx 等）可能把 ETag 弱化成 W/"…"，剥掉再比，否则条件请求永远不命中
				const inm = (req.headers["if-none-match"] ?? "").replace(/^W\//, "").trim();
				if (inm === etag) {
					res.writeHead(304, { etag, "cache-control": "no-cache" });
					res.end();
					return true;
				}
				res.writeHead(200, {
					"content-type": "image/png",
					"cache-control": "no-cache",
					etag,
				});
				res.end(readFileSync(img));
				return true;
			}
			case "POST /api/cards": {
				// 用户自己新建一张角色卡（8/29）。与 agent 的 card_create 共用 createCardFile。
				// 只要卡名 + 开场白：其余字段留空，之后用现成的编辑界面（PUT /api/card、greetings 那套）慢慢写。
				// 不切当前卡——新卡出现在卡库里由用户自己打开（与 card_create 语义一致）。
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as {
					name?: string;
					firstMes?: string;
					description?: string;
					personality?: string;
					scenario?: string;
				};
				const cardName = (body.name ?? "").trim();
				if (!cardName) throw new Error(t("缺少卡名"));
				const firstMes = (body.firstMes ?? "").trim();
				if (!firstMes) throw new Error(t("缺少开场白——新会话的首条消息，卡没有它开不了场"));
				const made = createCardFile(host.cwd, {
					name: cardName,
					firstMes,
					...(body.description?.trim() ? { description: body.description.trim() } : {}),
					...(body.personality?.trim() ? { personality: body.personality.trim() } : {}),
					...(body.scenario?.trim() ? { scenario: body.scenario.trim() } : {}),
				});
				if (!made) throw new Error(t("同名角色卡已存在：{name}", { name: cardName }));
				recordAssetUsage(host.cwd, "cards", made.path);
				host.notify("info", t("角色卡「{name}」已新建——在卡库里打开它就能开演", { name: made.name }));
				sendJson(res, 200, { ok: true, name: made.name, path: made.path });
				return true;
			}
			case "POST /api/cards/import": {
				const rawName = (query.get("name") ?? "").trim();
				if (!rawName || !/\.(png|json)$/i.test(rawName)) throw new Error(t("文件名必须以 .png 或 .json 结尾"));
				const safe = rawName.replace(/[\\/:*?"<>|]/g, "-");
				const dir = join(host.cwd, "assets", "cards");
				mkdirSync(dir, { recursive: true });
				const dest = join(dir, safe);
				// 同名不覆盖：暂存里没有（导入后即升格清空），也要查已升格的卡空间
				if (existsSync(dest) || listCardSpaces(host.cwd).some((s) => basename(s.cardFile) === safe)) {
					throw new Error(t("同名卡已存在：{name}", { name: safe }));
				}
				const data = await readBodyRaw(req, MAX_UPLOAD);
				if (data.length === 0) throw new Error(t("文件内容为空"));
				writeFileSync(dest, data);
				let card: ReturnType<typeof loadCardFile>;
				try {
					card = loadCardFile(dest);
					if (!card.name.trim()) throw new Error(t("卡名为空"));
				} catch (e) {
					try {
						unlinkSync(dest); // 坏卡不留盘
					} catch {
						/* ignore */
					}
					throw new Error(t("不是有效的角色卡：{message}", { message: e instanceof Error ? e.message : String(e) }));
				}
				// 落库即建卡空间：暂存 → cards/<卡名>/。升格失败留在暂存，仍是一张可用的旧布局卡。
				let rel = `assets/cards/${safe}`;
				try {
					const space = createCardSpace(host.cwd, dest, card.name, { move: true });
					rel = `${CARDS_ROOT}/${space.folder}/${basename(space.cardFile)}`;
				} catch (err) {
					console.error(`[liyuan] 导入卡升格失败（留在暂存）：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：服务端日志
				}
				recordAssetUsage(host.cwd, "cards", rel);
				host.notify("info", t("已导入角色卡「{name}」", { name: card.name }));
				sendJson(res, 200, {
					ok: true,
					path: rel,
					name: card.name,
					embeddedLoreCount: card.book.length,
				});
				return true;
			}
			/**
			 * 删除角色卡。query：
			 * - path：卡库内相对路径（必填）
			 * - lore=1：连同配套世界书（assets/lorebooks/<卡名>.json 及 -N 变体）一起删并取消挂载
			 * - data=1：连同相关数据（该卡全部会话、补充设定集、persona 卡锁定）一起删；
			 *   不带则数据保留，重新导入同路径同名卡可无缝续玩
			 * 删除当前使用中的卡：先自动切到默认卡（或卡库剩余第一张），最后一张卡拒删。
			 */
			case "DELETE /api/cards": {
				if (refuseWhileStreaming()) return true;
				const p = query.get("path") ?? "";
				const wantLore = query.get("lore") === "1";
				const wantData = query.get("data") === "1";
				let config = loadConfig(host.cwd);
				const abs = assertLibraryCard(host.cwd, config, p);
				let cardName = basename(p).replace(/\.(png|json)$/i, "");
				try {
					cardName = loadCardFile(abs).name || cardName;
				} catch {
					// 坏卡也允许删，名字退回文件名
				}
				const isCurrent = !!config.card && resolvePath(host.cwd, config.card) === abs;

				// 删当前卡：先切走（默认卡优先，其次卡库剩余第一张；没有可去处则拒绝）
				let switchedTo: string | null = null;
				if (isCurrent) {
					const others = listCardLibrary(host.cwd, config).filter((c) => resolvePath(host.cwd, c.path) !== abs);
					const fallback = others.find((c) => c.path === DEFAULT_CONFIG.card) ?? others[0];
					if (!fallback) throw new Error(t("这是卡库里最后一张卡，删掉就没有可用角色了：请先导入其它卡"));
					// 兜底卡若还在导入暂存：同切换路径升格（与 selectCard 同一机制，各自幂等）
					const fallbackPath =
						promoteStagedCard(host.cwd, projectSessionDir(host.cwd, host.agentDir()), fallback.path) ?? fallback.path;
					const raw = config as unknown as Record<string, unknown>;
					delete raw.displayName;
					delete raw.greetingIndex;
					raw.card = fallbackPath;
					applySavedCardLorebooks(host.cwd, fallbackPath, raw);
					writeJsonWithBackup(configPath(host.cwd), raw);
					const persona = personaForCard(loadPersonas(host.cwd), fallbackPath);
					if (persona) projectPersonaToConfig(host.cwd, persona);
					await host.switchToCard();
					recordAssetUsage(host.cwd, "cards", fallbackPath);
					switchedTo = fallbackPath;
					config = loadConfig(host.cwd);
				}

				// 删卡本体前先记下卡工作空间与子项目数（卡本体一删 resolveCardSpace 就不认了）
				const space = resolveCardSpace(host.cwd, p);
				const spaceChatCount = space ? listChats(space.dir).length : 0;

				// 卡本体（JSON 卡的侧挂封面跟着卡走，留着就是孤儿裸图）
				deleteAssetOrFile(host.cwd, abs);
				removeAssetUsage(host.cwd, "cards", p);
				const sidecar = coverSidecarOf(abs);
				if (sidecar !== abs && existsSync(sidecar)) deleteAssetOrFile(host.cwd, sidecar);
				cardMetaCache.delete(abs);
				const favs = loadFavs(host.cwd);
				if (favs.includes(p)) {
					saveFavs(host.cwd, favs.filter((f) => f !== p));
				}

				// 配套世界书：与 import-embedded-lore 同一命名推导（<卡名>.json / <卡名>-N.json）
				let deletedLore = 0;
				if (wantLore) {
					const safeBase = cardName.replace(/[\\/:*?"<>|]/g, "-").trim() || "card-lore";
					const rx = new RegExp(`^${safeBase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(-\\d+)?\\.json$`, "i");
					const dir = join(host.cwd, LOREBOOKS_DIR);
					const gone: string[] = [];
					if (existsSync(dir)) {
						for (const f of readdirSync(dir)) {
							if (!rx.test(f)) continue;
							try {
								deleteAssetOrFile(host.cwd, join(dir, f));
								gone.push(`${LOREBOOKS_DIR}/${f}`);
							} catch {
								// 删不掉的留着，挂载也别拆
							}
						}
					}
					if (gone.length > 0) {
						const mounted = mountedLorebookPaths(config).filter((m) => !gone.includes(m));
						writeJsonWithBackup(configPath(host.cwd), setMountedLorebooks(config, mounted));
						await host.softRefreshConfig();
					}
					deletedLore = gone.length;
				}

				// 相关数据：会话 + 补充设定集 + persona 卡锁定 + 整棵 cards/<卡>/ 目录（保留则重新导入同路径卡即无缝续玩）
				let deletedSessions = 0;
				if (wantData) {
					deletedSessions = await host.deleteCardSessions(p);
					if (space && existsSync(space.dir)) {
						try {
							rmSync(space.dir, { recursive: true, force: true });
							deletedSessions += spaceChatCount;
						} catch {
							/* 不挡 */
						}
					}
					const pstore = loadPersonas(host.cwd);
					if (pstore.byCard[p]) {
						const byCard = { ...pstore.byCard };
						delete byCard[p];
						savePersonas(host.cwd, { ...pstore, byCard });
					}
				}

				host.notify(
					"info",
					t("已删除角色卡「{name}」{lore}{data}{switched}", {
					name: cardName,
					lore: wantLore && deletedLore > 0 ? t("，配套世界书 {n} 本", { n: deletedLore }) : "",
					data: wantData ? t("，相关数据（会话 {n} 个）", { n: deletedSessions }) : t("（数据保留，重新导入可续玩）"),
					switched: switchedTo ? t("；已切换到「{name}」", { name: basename(switchedTo) }) : "",
				}),
				);
				sendJson(res, 200, { ok: true, deletedLore, deletedSessions, switchedTo });
				return true;
			}
			case "POST /api/cards/fav": {
				const body = JSON.parse(await readBody(req)) as { path?: string; fav?: boolean };
				if (!body.path) throw new Error(t("缺少 path"));
				const favs = new Set(loadFavs(host.cwd));
				if (body.fav) favs.add(body.path);
				else favs.delete(body.path);
				saveFavs(host.cwd, [...favs]);
				sendJson(res, 200, { ok: true });
				return true;
			}

			// ---- 世界状态编辑（PLAN-PANELS §2.11）：用户主权，applyPatch 语义，不经模型 ----
			case "PUT /api/state": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { patch?: Record<string, unknown> };
				if (!body.patch || typeof body.patch !== "object") throw new Error(t("缺少 patch"));
				const r = await host.applyStatePatch(body.patch);
				sendJson(res, 200, r);
				return true;
			}
			case "POST /api/state/refresh": {
				if (refuseWhileStreaming()) return true;
				const r = await host.refreshState();
				sendJson(res, 200, r);
				return true;
			}

			// ---- 用户角色 persona（PLAN-PANELS-V2 §2.5）：多身份清单/创建/选择/编辑/删除/按卡锁定 ----
			case "GET /api/personas": {
				let store = loadPersonas(host.cwd);
				const config = loadConfig(host.cwd);
				// 迁移：首次使用且 config 已有单人设 → 自动收编为第一个 persona
				if (store.personas.length === 0 && config.userName) {
					const r = createPersona(store, { name: config.userName, persona: config.userPersona });
					store = { ...r.store, current: r.id };
					savePersonas(host.cwd, store);
				}
				const active = personaForCard(store, config.card);
				const usage = active?.id
					? ensureAssetUsage(host.cwd, "personas", active.id)
					: loadUsageOrder(host.cwd);
				sendJson(res, 200, {
					personas: store.personas.map((p) => ({
						...p,
						lastUsedAt: usage.personas[p.id] ?? 0,
					})),
					current: store.current,
					lockedForCard: store.byCard[config.card] ?? null,
					activeId: active?.id ?? null,
				});
				return true;
			}
			case "POST /api/personas": {
				const body = JSON.parse(await readBody(req)) as { name?: string; persona?: string };
				if (!body.name?.trim()) throw new Error(t("缺少名字"));
				const store = loadPersonas(host.cwd);
				const r = createPersona(store, { name: body.name, persona: body.persona });
				// 第一个 persona 自动成为全局默认
				savePersonas(host.cwd, r.store.current === null ? { ...r.store, current: r.id } : r.store);
				recordAssetUsage(host.cwd, "personas", r.id);
				sendJson(res, 200, { ok: true, id: r.id });
				return true;
			}
			case "PUT /api/personas": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { id?: string; name?: string; persona?: string };
				if (!body.id) throw new Error(t("缺少 id"));
				const store = loadPersonas(host.cwd);
				if (!findPersona(store, body.id)) throw new Error(t("身份不存在"));
				const next = updatePersona(store, body.id, { name: body.name, persona: body.persona });
				savePersonas(host.cwd, next);
				// 改的是当前生效身份 → 投影进 config 并重载
				const config = loadConfig(host.cwd);
				const active = personaForCard(next, config.card);
				if (active?.id === body.id) {
					projectPersonaToConfig(host.cwd, active);
					await host.softRefreshConfig();
				}
				sendJson(res, 200, { ok: true });
				return true;
			}
			case "DELETE /api/personas": {
				const id = query.get("id") ?? "";
				const store = loadPersonas(host.cwd);
				if (!findPersona(store, id)) throw new Error(t("身份不存在"));
				if (store.personas.length <= 1) throw new Error(t("至少保留一个身份"));
				const config = loadConfig(host.cwd);
				const wasActive = personaForCard(store, config.card)?.id === id;
				let nextStore = deletePersona(host.cwd, store, id);
				if (!nextStore.current && nextStore.personas.length > 0) {
					nextStore = { ...nextStore, current: nextStore.personas[0]!.id };
				}
				savePersonas(host.cwd, nextStore);
				removeAssetUsage(host.cwd, "personas", id);
				if (wasActive) {
					const fallback = personaForCard(nextStore, config.card) ?? nextStore.personas[0];
					if (fallback) {
						recordAssetUsage(host.cwd, "personas", fallback.id);
						projectPersonaToConfig(host.cwd, fallback);
						await host.softRefreshConfig();
					}
				}
				sendJson(res, 200, { ok: true });
				return true;
			}
			case "POST /api/personas/select": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { id?: string; lockToCard?: boolean };
				const store = loadPersonas(host.cwd);
				const p = findPersona(store, body.id ?? "");
				if (!p) throw new Error(t("身份不存在"));
				const config = loadConfig(host.cwd);
				const byCard = { ...store.byCard };
				if (body.lockToCard === true) {
					byCard[config.card] = p.id;
				} else if (body.lockToCard === false) {
					delete byCard[config.card];
				} else if (byCard[config.card] && byCard[config.card] !== p.id) {
					delete byCard[config.card];
				}
				savePersonas(host.cwd, { ...store, current: body.lockToCard ? store.current : p.id, byCard });
				recordAssetUsage(host.cwd, "personas", p.id);
				projectPersonaToConfig(host.cwd, p);
				await host.softRefreshConfig();
				host.notify("info", t("已切换身份：{name}", { name: p.name }));
				sendJson(res, 200, { ok: true });
				return true;
			}
			/** 上传裁剪后的头像（raw PNG/JPEG 字节，ST 式方形头像由前端裁完再传） */
			case "POST /api/personas/avatar": {
				const id = (query.get("id") ?? "").trim();
				if (!id) throw new Error(t("缺少 id"));
				if (id === "__btw__") {
					const data = await readBodyRaw(req, 8 * 1024 * 1024);
					const rel = "assets/personas/__btw__.png"; // i18n-ignore
					const abs = resolvePath(host.cwd, rel);
					mkdirSync(dirname(abs), { recursive: true });
					writeFileSync(abs, data);
					const nextCfg = applyConfigPatch(loadConfig(host.cwd), { btwAvatar: rel });
					writeJsonWithBackup(configPath(host.cwd), nextCfg);
					await host.softRefreshConfig();
					sendJson(res, 200, { ok: true, avatar: rel });
					return true;
				}
				const store = loadPersonas(host.cwd);
				if (!findPersona(store, id)) throw new Error(t("身份不存在"));
				const data = await readBodyRaw(req, 8 * 1024 * 1024); // 裁后头像上限 8MB
				const next = savePersonaAvatar(host.cwd, store, id, data);
				savePersonas(host.cwd, next);
				const p = findPersona(next, id)!;
				host.notify("info", t("已更新头像：{name}", { name: p.name }));
				sendJson(res, 200, { ok: true, avatar: p.avatar });
				return true;
			}
			case "GET /api/personas/avatar": {
				const id = (query.get("id") ?? "").trim();
				if (!id) throw new Error(t("缺少 id"));
				const avatarRel = id === "__btw__" ? loadConfig(host.cwd).btwAvatar : findPersona(loadPersonas(host.cwd), id)?.avatar;
				if (!avatarRel) {
					res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: t("无头像") }));
					return true;
				}
				const abs = resolvePath(host.cwd, avatarRel);
				if (!existsSync(abs)) {
					res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
					res.end(JSON.stringify({ error: t("头像文件缺失") }));
					return true;
				}
				const buf = readFileSync(abs);
				const isPng = buf[0] === 0x89 && buf[1] === 0x50;
				// 新鲜度归服务端：头像文件名按 id 固定（每次上传覆盖同名文件），
				// URL 拼不上内容键——ETag 取 mtime，条件请求回 304，换头像立即可见。
				// 此前 max-age=3600 会被调用方的 bust 参数整个废掉（两个假设相反）。
				let mtime = 0;
				try {
					mtime = statSync(abs).mtimeMs;
				} catch {
					/* ignore */
				}
				const etag = `"${mtime.toString(16)}"`;
				// 反代可能把 ETag 弱化成 W/"…"，剥掉再比
				const inm = (req.headers["if-none-match"] ?? "").replace(/^W\//, "").trim();
				if (inm === etag) {
					res.writeHead(304, { etag, "cache-control": "no-cache" });
					res.end();
					return true;
				}
				res.writeHead(200, {
					"content-type": isPng ? "image/png" : "image/jpeg",
					"cache-control": "no-cache",
					etag,
					"content-length": buf.length,
				});
				res.end(buf);
				return true;
			}
			case "DELETE /api/personas/avatar": {
				const id = (query.get("id") ?? "").trim();
				if (!id) throw new Error(t("缺少 id"));
				if (id === "__btw__") {
					const cfg = loadConfig(host.cwd);
					if (cfg.btwAvatar) {
						const abs = resolvePath(host.cwd, cfg.btwAvatar);
						try { if (existsSync(abs)) unlinkSync(abs); } catch { /* ignore */ }
					}
					const nextCfg = applyConfigPatch(cfg, { btwAvatar: "" });
					writeJsonWithBackup(configPath(host.cwd), nextCfg);
					await host.softRefreshConfig();
					sendJson(res, 200, { ok: true });
					return true;
				}
				const store = loadPersonas(host.cwd);
				if (!findPersona(store, id)) throw new Error(t("身份不存在"));
				const next = clearPersonaAvatar(host.cwd, store, id);
				savePersonas(host.cwd, next);
				sendJson(res, 200, { ok: true });
				return true;
			}

			// ---- 多预设管理（PLAN-PANELS-V2 §2.6） ----
			case "GET /api/presets": {
				const config = loadConfig(host.cwd);
				const usage = config.preset
					? ensureAssetUsage(host.cwd, "presets", config.preset)
					: loadUsageOrder(host.cwd);
				sendJson(res, 200, {
					active: config.preset ?? null,
					relayPolicy: config.relayPolicy ?? {},
					presets: listPresetFiles(host.cwd).map((p) => ({
						...p,
						lastUsedAt: usage.presets[p.file] ?? 0,
					})),
				});
				return true;
			}
			case "POST /api/presets/select": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { file?: string | null; redeclare?: boolean };
				// 切换（含“丢弃未保存草稿”）归 selectPresetFile
				if (!selectPresetFile(host.cwd, body.file ?? null)) throw new Error(t("预设文件不存在"));
				if (body.file) recordAssetUsage(host.cwd, "presets", body.file);
				if (body.file && body.redeclare) {
					const name = presetNameFromFile(body.file);
					const declAbs = declarationPath(host.cwd, name);
					if (existsSync(declAbs)) {
						try {
							unlinkSync(declAbs);
						} catch {
							/* ignore */
						}
					}
				}
				await host.softRefreshConfig({ reprocessPreset: body.redeclare === true });
				sendJson(res, 200, { ok: true });
				return true;
			}
			/**
			 * 库内任意预设的块视图（2026-09-14 用户点名：不装载也能展开拨开关）。
			 * 活动预设读生效态（草稿优先），其余读磁盘原版。
			 */
			case "GET /api/presets/blocks": {
				const file = validatePresetPath(query.get("file") ?? "");
				const config = loadConfig(host.cwd);
				const isActive = config.preset === file;
				let doc: PresetDoc | null = null;
				if (isActive) {
					doc = loadEffectivePreset(host.cwd).doc;
				} else {
					const abs = resolvePath(host.cwd, file);
					if (!existsSync(abs)) throw new Error(t("预设文件不存在：{file}", { file }));
					doc = readPresetDoc(host.cwd, file);
				}
				if (!doc) throw new Error(t("预设文件不存在：{file}", { file }));
				sendJson(res, 200, {
					file,
					active: isActive,
					dirty: isActive && existsSync(presetOverridePath(host.cwd)),
					name: doc.name,
					blocks: presetDocView(doc, { full: true }),
				});
				return true;
			}
			/**
			 * 拨库内任意预设的块开关。活动预设＝打进运行时草稿并即时重转译（与 PUT /api/preset 同语义，
			 * 「保存」才落盘）；其余＝直接写原版文件（未装载，不上台，无需刷新）。
			 */
			case "PUT /api/presets/blocks": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { file?: string; blocks?: PresetBlockPatch[] };
				const file = validatePresetPath(body.file ?? "");
				if (!Array.isArray(body.blocks) || body.blocks.length === 0) throw new Error(t("缺少 blocks"));
				const abs = resolvePath(host.cwd, file);
				if (!existsSync(abs)) throw new Error(t("预设文件不存在：{file}", { file }));
				const config = loadConfig(host.cwd);
				if (config.preset === file) {
					writePresetDraft(host.cwd, { blocks: body.blocks });
					await host.softRefreshConfig();
					sendJson(res, 200, { ok: true, dirty: true });
					return true;
				}
				const base = readPresetDoc(host.cwd, file);
				writeJsonWithBackup(abs, patchPresetRaw(base, { blocks: body.blocks }));
				sendJson(res, 200, { ok: true, dirty: false });
				return true;
			}
			case "POST /api/presets/saveas": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { name?: string };
				const name = (body.name ?? "").trim();
				if (!name) throw new Error(t("缺少预设名"));
				// 另存：取当前生效原文（含未保存草稿），整份复制到新文件；名字＝新文件名
				const current = loadEffectivePreset(host.cwd).doc?.raw ?? {};
				const file = `${PRESETS_DIR}/${presetSlug(name)}.json`;
				const abs = resolvePath(host.cwd, file);
				if (existsSync(abs)) throw new Error(t("同名预设文件已存在：{file}", { file }));
				mkdirSync(join(host.cwd, PRESETS_DIR), { recursive: true });
				clearPresetOverride(host.cwd);
				writeJsonWithBackup(abs, current);
				writeJsonWithBackup(configPath(host.cwd), { ...loadConfig(host.cwd), preset: file });
				recordAssetUsage(host.cwd, "presets", file);
				await host.softRefreshConfig();
				sendJson(res, 200, { ok: true, file });
				return true;
			}
			// 重命名＝重命名文件（预设名就是文件名，原文一个字节不动）
			case "POST /api/presets/rename": {
				const body = JSON.parse(await readBody(req)) as { file?: string; name?: string };
				const file = validatePresetPath(body.file ?? "");
				const name = (body.name ?? "").trim();
				if (!name) throw new Error(t("缺少新名字"));
				const abs = resolvePath(host.cwd, file);
				if (!existsSync(abs)) throw new Error(t("预设文件不存在"));
				const nextFile = `${PRESETS_DIR}/${presetSlug(name)}.json`;
				if (nextFile === file) {
					sendJson(res, 200, { ok: true, file });
					return true;
				}
				const nextAbs = resolvePath(host.cwd, nextFile);
				if (existsSync(nextAbs)) throw new Error(t("同名预设文件已存在：{file}", { file: nextFile }));
				mkdirSync(join(host.cwd, PRESETS_DIR), { recursive: true });
				renameSync(abs, nextAbs);
				renameAssetUsage(host.cwd, "presets", file, nextFile);
				const prevDecl = declarationPath(host.cwd, presetNameFromFile(file));
				const nextDecl = declarationPath(host.cwd, presetNameFromFile(nextFile));
				if (existsSync(prevDecl) && !existsSync(nextDecl)) {
					try {
						mkdirSync(dirname(nextDecl), { recursive: true });
						renameSync(prevDecl, nextDecl);
					} catch {
						/* ignore */
					}
				}
				const config = loadConfig(host.cwd);
				if (config.preset === file) {
					writeJsonWithBackup(configPath(host.cwd), { ...config, preset: nextFile });
					await host.softRefreshConfig();
				}
				sendJson(res, 200, { ok: true, file: nextFile });
				return true;
			}
			case "DELETE /api/presets": {
				if (refuseWhileStreaming()) return true;
				const file = validatePresetPath(query.get("file") ?? "");
				const abs = resolvePath(host.cwd, file);
				if (!existsSync(abs)) throw new Error(t("预设文件不存在"));
				deleteAssetOrFile(host.cwd, abs); // 刀3：assets/presets/ 下的进回收站
				removeAssetUsage(host.cwd, "presets", file);
				const declAbs = declarationPath(host.cwd, presetNameFromFile(file));
				if (existsSync(declAbs)) {
					try {
						unlinkSync(declAbs);
					} catch {
						/* ignore */
					}
				}
				const config = loadConfig(host.cwd) as unknown as Record<string, unknown>;
				if (config.preset === file) {
					clearPresetOverride(host.cwd);
					delete config.preset;
					writeJsonWithBackup(configPath(host.cwd), config);
					await host.softRefreshConfig();
				}
				sendJson(res, 200, { ok: true });
				return true;
			}
			// 导入：**原文原样落盘**，不转换、不分拣、不判断（PLAN-PRESET-PIPELINES §四之一）
			case "POST /api/presets/import": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { name?: string; json?: Record<string, unknown> };
				if (!body.json || typeof body.json !== "object") throw new Error(t("缺少预设 JSON"));
				const name = (body.name ?? "").trim() || "imported-preset";
				const file = `${PRESETS_DIR}/${presetSlug(name)}.json`;
				const abs = resolvePath(host.cwd, file);
				mkdirSync(join(host.cwd, PRESETS_DIR), { recursive: true });
				clearPresetOverride(host.cwd);
				writeJsonWithBackup(abs, body.json);
				writeJsonWithBackup(configPath(host.cwd), { ...loadConfig(host.cwd), preset: file });
				recordAssetUsage(host.cwd, "presets", file);
				await host.softRefreshConfig();
				const doc = loadPresetDoc(body.json, presetNameFromFile(file));
				sendJson(res, 200, {
					ok: true,
					file,
					kind: doc.kind,
					blockCount: doc.entries.length,
					enabledCount: doc.entries.filter((e) => e.enabled).length,
				});
				return true;
			}
			// 导出：原文原样吐回（酒馆能直接吃回去）
			case "GET /api/presets/export": {
				const file = validatePresetPath(query.get("file") ?? "");
				const abs = resolvePath(host.cwd, file);
				sendJson(res, 200, { name: presetNameFromFile(file), json: JSON.parse(readFileSync(abs, "utf8")) });
				return true;
			}
			// ---- 用户提示词（刀2/前端重构）：SYSTEM.md + 全局追加（扮演/写作）+ 卡级 APPEND_SYSTEM.md ----
			case "GET /api/rules": {
				const config = loadConfig(host.cwd);
				const cardDir = dirname(resolvePath(host.cwd, config.card));
				const rules = readUserRules(cardDir);
				const readGlobalSlot = (p: string, shippedName: ShippedSlotName): string =>
					readLocalizedGlobalSlot(p, shippedName, { fallbackToShipped: true });
				sendJson(res, 200, {
					global: { content: readGlobalSlot(globalRulesPath(), "APPEND_SYSTEM.md"), path: globalRulesPath() },
					agent: { content: readGlobalSlot(agentRulesPath(), "AGENT_APPEND_SYSTEM.md"), path: agentRulesPath() },
					btw: { content: readGlobalSlot(btwRulesPath(), "BTW_APPEND_SYSTEM.md"), path: btwRulesPath() },
					card: { content: rules.card, path: cardRulesPath(cardDir), cardName: config.displayName ?? basename(config.card).replace(/\.(png|json)$/i, "") },
					system: { content: readGlobalSlot(systemPromptPath(), "SYSTEM.md"), path: systemPromptPath() },
				});
				return true;
			}
			case "PUT /api/rules": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { scope?: string; content?: string };
				if (typeof body.content !== "string") throw new Error(t("缺少 content"));
				const config = loadConfig(host.cwd);
				let abs: string;
				if (body.scope === "system") {
					abs = systemPromptPath();
					mkdirSync(rulesAgentDir(), { recursive: true });
				} else if (body.scope === "global") {
					abs = globalRulesPath();
					mkdirSync(rulesAgentDir(), { recursive: true });
				} else if (body.scope === "agent") {
					abs = agentRulesPath();
					mkdirSync(rulesAgentDir(), { recursive: true });
				} else if (body.scope === "btw") {
					abs = btwRulesPath();
					mkdirSync(rulesAgentDir(), { recursive: true });
				} else if (body.scope === "card") {
					const cardDir = dirname(resolvePath(host.cwd, config.card));
					mkdirSync(cardDir, { recursive: true });
					abs = cardRulesPath(cardDir);
					await syncBackFromCardPrompts(host.cwd, "card", body.content);
				} else {
					throw new Error(t("scope 必须是 system、global、agent、btw 或 card"));
				}
				writeFileSync(abs, body.content, "utf8");
				await host.softRefreshConfig();
				sendJson(res, 200, { ok: true, path: abs, chars: body.content.length });
				return true;
			}
			// ---- 命令黑名单（docs/PLAN-AGENT-BACK-TO-PI.md §二）：设置 → agent 行为 → 后端操控 下面 ----
			case "GET /api/bash-denylist": {
				const content = denylistContent();
				sendJson(res, 200, { path: denylistPath(), content, rules: parseDenylist(content).map((r) => r.raw) });
				return true;
			}
			case "PUT /api/bash-denylist": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { content?: string };
				if (typeof body.content !== "string") throw new Error(t("缺少 content"));
				const path = denylistPath();
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, body.content, "utf8");
				sendJson(res, 200, { ok: true, path, rules: parseDenylist(body.content).map((r) => r.raw) });
				return true;
			}
			case "GET /api/relay-rules": {
				const content = relayRulesContent();
				sendJson(res, 200, { path: relayRulesPath(), content, rules: parseRelayRules(content) });
				return true;
			}
			case "PUT /api/relay-rules": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { content?: string };
				if (typeof body.content !== "string") throw new Error(t("缺少 content"));
				const path = relayRulesPath();
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(path, body.content, "utf8");
				sendJson(res, 200, { ok: true, path, rules: parseRelayRules(body.content) });
				return true;
			}
			// ---- 卡档案 AGENTS.md（刀3，docs/PLAN-AGENT-SLOTS.md §七）：文件为准 / 投影兜底 ----
			case "GET /api/card-agents": {
				const config = loadConfig(host.cwd);
				const cardDir = dirname(resolvePath(host.cwd, config.card));
				const abs = cardAgentsPath(cardDir);
				const content = existsSync(abs) ? readFileSync(abs, "utf8") : "";
				const materials = loadStageMaterials(host.cwd);
				// 生效投影（diff 基准）：跑的就是装配那条路——协议判死/归属剥离都已在内；
				// 蓝灯小节标题带 `（世界书·书名）`，与档案里的镜像条目同一形态（syncLorebookMirror）
				const bookOf = bookOfEntries(mountedLorebookPaths(config).map((rel) => resolvePath(host.cwd, rel)));
				const allConstant = materials.entries.filter((e) => e.constant).sort((a, b) => a.order - b.order);
				const projection = projectCardToAgents(materials.card, allConstant, config, { bookOf });
				// 生成素材：只给卡自己的内容——世界书由镜像同步持有，助手不必也不该把书抄进档案
				const unfilteredProjection = projectCardToAgents(materials.card, [], config);
				sendJson(res, 200, {
					exists: existsSync(abs),
					active: content.trim() ? "file" : "projection",
					content,
					projection,
					unfilteredProjection,
					/** 被运行时判死/归属剥离的条目（判定数据可改，见世界书面板） */
					droppedTitles: materials.protocolDrops.map((d) => t("{title}（{label}）", { title: d.title, label: d.label })),
					path: abs,
					cardName: config.displayName ?? basename(config.card).replace(/.(png|json)$/i, ""),
				});
				return true;
			}
			case "PUT /api/card-agents": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { content?: string };
				if (typeof body.content !== "string") throw new Error(t("缺少 content"));
				const config = loadConfig(host.cwd);
				const cardDir = dirname(resolvePath(host.cwd, config.card));
				mkdirSync(cardDir, { recursive: true });
				const abs = cardAgentsPath(cardDir);
				await syncBackFromCardPrompts(host.cwd, "agents", body.content);
				writeFileSync(abs, body.content, "utf8");
				await host.softRefreshConfig();
				const finalContent = existsSync(abs) ? readFileSync(abs, "utf8") : body.content;
				sendJson(res, 200, { ok: true, path: abs, chars: finalContent.length });
				return true;
			}
			/** 删除卡档案 ⇒ 回到自动投影（可随时重新生成） */
			case "DELETE /api/card-agents": {
				if (refuseWhileStreaming()) return true;
				const config = loadConfig(host.cwd);
				const abs = cardAgentsPath(dirname(resolvePath(host.cwd, config.card)));
				if (existsSync(abs)) unlinkSync(abs);
				await host.softRefreshConfig();
				sendJson(res, 200, { ok: true });
				return true;
			}

			// ---- 世界书文件管理（PLAN-PANELS-V2 §2.3：选书/导入/删除） ----
			case "GET /api/lorebooks": {
				const config = loadConfig(host.cwd);
				const active = mountedLorebookPaths(config);
				const space = resolveCardSpace(host.cwd, config.card);
				const cardCfg = space ? loadCardConfig(space.dir) : {};
				const usage = active.length > 0
					? ensureAssetUsage(host.cwd, "lorebooks", active)
					: loadUsageOrder(host.cwd);
				sendJson(res, 200, {
					/** 多本同时挂载 */
					active,
					books: listLorebookFiles(host.cwd, config).map((b) => ({
						...b,
						lastUsedAt: usage.lorebooks[b.path] ?? 0,
					})),
					/** 当前角色卡是否已保存专属世界书选择（`cards/<卡>/卡.json` 的 `lorebooks`） */
					lockedForCard: Array.isArray(cardCfg.lorebooks),
				});
				return true;
			}
			/**
			 * 挂载多选：
			 * - { paths: string[] } 整体覆盖挂载列表（[] = 一本都不挂）
			 * - { path, enabled?: boolean } 单本开关（默认 enabled=true 切换为挂上；enabled=false 卸下）
			 * - { path: null } 清空全部挂载
			 * - { lockToCard?: boolean } 是否将当前选择保存为当前角色卡的默认世界书（写入/移除 `卡.json` 的 `lorebooks`）
			 */
			case "POST /api/lorebooks/select": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as {
					path?: string | null;
					paths?: string[];
					enabled?: boolean;
					lockToCard?: boolean;
				};
				const config = loadConfig(host.cwd);
				const ensureBook = (p: string) => {
					const abs = resolvePath(host.cwd, p);
					if (!existsSync(abs) || loadLorebookFile(abs).length === 0) {
						throw new Error(t("不是有效的世界书文件：{path}", { path: p }));
					}
				};
				let nextPaths: string[];
				let pathsChanged = true;
				if (Array.isArray(body.paths)) {
					nextPaths = body.paths.map((p) => p.replace(/\\/g, "/")).filter(Boolean);
					for (const p of nextPaths) ensureBook(p);
				} else if (body.path === null || body.path === "") {
					nextPaths = [];
				} else if (typeof body.path === "string" && body.path.trim()) {
					const p = body.path.replace(/\\/g, "/");
					ensureBook(p);
					const cur = new Set(mountedLorebookPaths(config));
					const on = body.enabled !== false; // 默认挂上；传 false 卸下
					// 若未显式传 enabled 且已在列表中 → 视为切换（toggle）
					if (body.enabled === undefined) {
						if (cur.has(p)) cur.delete(p);
						else cur.add(p);
					} else if (on) cur.add(p);
					else cur.delete(p);
					nextPaths = [...cur];
				} else if (typeof body.lockToCard === "boolean") {
					nextPaths = mountedLorebookPaths(config);
					pathsChanged = false;
				} else {
					throw new Error(t("缺少 path 或 paths"));
				}
				if (pathsChanged) {
					const prevMounted = new Set(mountedLorebookPaths(config));
					const newlyMounted = nextPaths.filter((p) => !prevMounted.has(p));
					const next = setMountedLorebooks(config, nextPaths);
					writeJsonWithBackup(configPath(host.cwd), next);
					if (newlyMounted.length > 0) {
						recordAssetUsage(host.cwd, "lorebooks", newlyMounted);
					}
				}
				const space = resolveCardSpace(host.cwd, config.card);
				let lockedForCard = false;
				if (space) {
					const wasLocked = Array.isArray(loadCardConfig(space.dir).lorebooks);
					if (body.lockToCard === true) {
						saveCardConfig(space.dir, { lorebooks: nextPaths });
						lockedForCard = true;
					} else if (body.lockToCard === false) {
						saveCardConfig(space.dir, { lorebooks: null });
						lockedForCard = false;
					} else if (wasLocked) {
						saveCardConfig(space.dir, { lorebooks: nextPaths });
						lockedForCard = true;
					}
				}
				if (pathsChanged) {
					await host.softRefreshConfig();
				}
				sendJson(res, 200, { ok: true, active: nextPaths, lockedForCard });
				return true;
			}
			case "POST /api/lorebooks/import": {
				const rawName = (query.get("name") ?? "").trim().replace(/\.json$/i, "");
				if (!rawName) throw new Error(t("缺少 name"));
				const safe = `${rawName.replace(/[\\/:*?"<>|]/g, "-")}.json`;
				mkdirSync(join(host.cwd, LOREBOOKS_DIR), { recursive: true });
				const dest = join(host.cwd, LOREBOOKS_DIR, safe);
				if (existsSync(dest)) throw new Error(t("同名世界书已存在：{name}", { name: safe }));
				const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
				const entries = normalizeEntries(body.entries);
				if (entries.length === 0) throw new Error(t("不是有效的世界书（entries 为空）"));
				writeFileSync(dest, `${JSON.stringify(body, null, "\t")}\n`, "utf8");
				recordAssetUsage(host.cwd, "lorebooks", `${LOREBOOKS_DIR}/${safe}`);
				host.notify("info", t("世界书「{name}」已导入（{n} 条）", { name: rawName, n: entries.length }));
				sendJson(res, 200, { ok: true, path: `${LOREBOOKS_DIR}/${safe}`, entryCount: entries.length });
				return true;
			}
			/**
			 * 协议判定（刀4）：对一本书跑一遍检测并落成/刷新判定文件。
			 * 返回判定概要；判 0 条时删除既有判定文件（回到不过滤）。
			 */
			case "POST /api/lorebooks/declare": {
				const body = JSON.parse(await readBody(req)) as { path?: string };
				const p = (body.path ?? "").trim();
				if (!p) throw new Error(t("缺少 path"));
				const abs = resolvePath(host.cwd, p);
				if (!existsSync(abs)) throw new Error(t("世界书不存在：{path}", { path: p }));
				const before = readDeclaration(abs)?.entries.length ?? 0;
				const declaration = writeDeclarationFromDetection(abs);
				const count = declaration?.entries.length ?? 0;
				if (!declaration) removeDeclaration(abs);
				await host.softRefreshConfig();
				sendJson(res, 200, {
					ok: true,
					declared: count,
					changed: count !== before,
					note: count > 0 ? t("已判定停用 {n} 条（书旁 {path}.判定.json，可改可删）", { n: count, path: p }) : t("未发现协议条目（如曾判定过，判定文件已删——本书不过滤）"),
				});
				return true;
			}
			case "POST /api/lorebooks": {
				// 用户手动新建一本世界书（8/29）。
				// 首条必填：空书挂不上、也不会出现在书单里（见该函数注释），造出来就是孤儿文件。
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as {
					name?: string;
					mount?: boolean;
					first?: { title?: string; keys?: string[]; content?: string; constant?: boolean };
				};
				const name = (body.name ?? "").trim();
				if (!name) throw new Error(t("缺少书名"));
				const f = body.first;
				const content = (f?.content ?? "").trim();
				if (!content) throw new Error(t("请写第一条条目的正文——空书挂不上，也不会出现在书单里"));
				const created = createLorebookWithEntry(
					host.cwd,
					loadConfig(host.cwd),
					name,
					{
						comment: (f?.title ?? "").trim() || name,
						keys: Array.isArray(f?.keys) ? f.keys.filter((k) => typeof k === "string" && k.trim()) : [],
						content,
						...(typeof f?.constant === "boolean" ? { constant: f.constant } : {}),
					},
					{ mount: body.mount !== false },
				);
				if (!created) throw new Error(t("同名世界书已存在：{name}", { name }));
				const didMount = created.mounted.includes(created.path);
				if (didMount) syncLockedCardLorebooksIfAny(host.cwd, loadConfig(host.cwd).card, created.mounted);
				recordAssetUsage(host.cwd, "lorebooks", created.path);
				await host.softRefreshConfig(); // 挂载变化影响注入，须重装
				host.notify("info", t("世界书「{name}」已新建{mounted}", { name, mounted: didMount ? t("并挂载") : t("（未挂载）") }));
				sendJson(res, 200, { ok: true, path: created.path, mounted: created.mounted, didMount });
				return true;
			}
			case "DELETE /api/lorebooks": {
				if (refuseWhileStreaming()) return true;
				const p = (query.get("path") ?? "").replace(/\\/g, "/");
				const base = p.startsWith(`${LOREBOOKS_DIR}/`) ? p.slice(LOREBOOKS_DIR.length + 1) : "";
				if (!base || base.includes("/") || base.includes("..") || !base.endsWith(".json")) {
					throw new Error(t("只能删除 assets/lorebooks/ 下的世界书（项目外的素材文件不动）"));
				}
				const abs = join(host.cwd, LOREBOOKS_DIR, base);
				if (!existsSync(abs)) throw new Error(t("文件不存在"));
				const trashed = assetVault(host.cwd).trashAsset(abs); // 刀3：不硬删，进回收站
				removeAssetUsage(host.cwd, "lorebooks", p);
				const config = loadConfig(host.cwd);
				const active = mountedLorebookPaths(config);
				const isTarget = (item: string) => {
					const clean = item.replace(/\\/g, "/");
					return clean === p || resolvePath(host.cwd, clean) === abs;
				};
				const remaining = active.filter((x) => !isTarget(x));
				if (remaining.length !== active.length) {
					const next = setMountedLorebooks(config, remaining);
					writeJsonWithBackup(configPath(host.cwd), next);
				}
				syncLockedCardLorebooksIfAny(host.cwd, config.card, remaining);
				// 无论删除前是否挂载，删除后必须软刷新以对账 AGENTS.md 世界书镜像
				await host.softRefreshConfig();
				host.notify("info", t("世界书已移入回收站（世界书面板可还原）：{name}", { name: base }));
				sendJson(res, 200, { ok: true, trash: trashed });
				return true;
			}

			// ---- 资料保护（刀3）：回收站与快照仓（docs/PLAN-AGENT-BACK-TO-PI.md §四） ----
			case "GET /api/assets/trash": {
				sendJson(res, 200, { items: assetVault(host.cwd).trashList() });
				return true;
			}
			case "POST /api/assets/trash/restore": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { file?: string };
				const file = (body.file ?? "").trim();
				if (!file) throw new Error(t("缺少 file"));
				const item = assetVault(host.cwd).trashRestore(file);
				await host.softRefreshConfig(); // 素材回来了：挂载与装配要对一次账
				host.notify("info", t("已从回收站还原：{path}", { path: item.from }));
				sendJson(res, 200, { ok: true, item });
				return true;
			}
			case "POST /api/assets/trash/purge": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { file?: string; all?: boolean };
				const file = (body.file ?? "").trim();
				if (!file && body.all !== true) throw new Error(t("要么给 file，要么显式 all=true——真删之后拿不回来"));
				const purged = assetVault(host.cwd).trashPurge(file || undefined);
				host.notify("info", t("已从回收站真删 {n} 个文件", { n: purged }));
				sendJson(res, 200, { ok: true, purged });
				return true;
			}
			/** 快照清单（最新的在前）：每条只回摘要，完整清单在盘上 检查点.jsonl */
			case "GET /api/assets/vault": {
				const checkpoints = assetVault(host.cwd).list().slice().reverse().map((c) => ({
					id: c.id,
					ts: c.ts,
					reason: c.reason,
					files: Object.keys(c.files).length,
					changed: c.changed,
				}));
				sendJson(res, 200, { checkpoints, keep: KEEP_CHECKPOINTS });
				return true;
			}
			/** 按快照把受保护素材写回（多出来的文件进回收站，不硬删） */
			case "POST /api/assets/vault/restore": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { id?: string };
				const id = (body.id ?? "").trim();
				if (!id) throw new Error(t("缺少 id"));
				const c = assetVault(host.cwd).restore(id);
				await host.softRefreshConfig();
				host.notify("info", t("已按快照写回素材（比快照多出来的文件进了回收站）"));
				sendJson(res, 200, { ok: true, checkpointId: c?.id ?? null });
				return true;
			}

			case "GET /api/card/authoring": {
				const target = resolveTargetCard(host.cwd, loadConfig(host.cwd), query.get("card"));
				sendJson(res, 200, inspectCardProject(host.cwd, target.abs));
				return true;
			}
			// 待换封面的图像（工坊预览用）；没有待换封面时 404
			case "GET /api/card/authoring/cover": {
				const target = resolveTargetCard(host.cwd, loadConfig(host.cwd), query.get("card"));
				const cover = readCardCover(host.cwd, target.abs);
				if (!cover) { sendJson(res, 404, { error: t("没有待换封面") }); return true; }
				res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
				res.end(cover);
				return true;
			}
			// 页面回报 agent 预览：事件列表 + 是否就绪
			case "POST /api/card/authoring/preview-report": {
				const body = JSON.parse(await readBody(req)) as Partial<CardPreviewReport>;
				if (typeof body.id !== "string" || !Array.isArray(body.events)) throw new Error(t("预览回报格式不对"));
				const events = body.events.filter((e): e is CardPreviewReport["events"][number] =>
					!!e && typeof e === "object" && typeof (e as { level?: unknown }).level === "string" && typeof (e as { message?: unknown }).message === "string")
					.slice(0, 200).map((e) => ({ level: e.level, source: typeof e.source === "string" ? e.source : t("预览"), message: e.message.slice(0, 8000) }));
				sendJson(res, 200, { accepted: host.settleCardPreview({ id: body.id, ready: body.ready === true, events }) });
				return true;
			}
			// 页面回报截图：PNG 的 base64
			case "POST /api/screenshot/report": {
				const body = JSON.parse(await readBody(req)) as Partial<ScreenshotReport>;
				if (typeof body.id !== "string" || typeof body.png !== "string") throw new Error(t("截图回报格式不对"));
				sendJson(res, 200, { accepted: host.settleScreenshot({ id: body.id, png: body.png, width: Number(body.width) || 0, height: Number(body.height) || 0, ...(typeof body.note === "string" ? { note: body.note.slice(0, 200) } : {}) }) });
				return true;
			}
			case "POST /api/card/authoring":
			case "POST /api/card/authoring/preview": {
				const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
				const config = loadConfig(host.cwd);
				const requested = typeof body.card === "string" ? body.card : undefined;
				const target = resolveTargetCard(host.cwd, config, requested);
				if (route === "POST /api/card/authoring/preview") {
					sendJson(res, 200, previewCardProject(host.cwd, target.abs, config.userName));
				} else {
					const applying = body.action === "apply" || body.action === "undo";
					if (applying && target.isCurrent && refuseWhileStreaming()) return true;
					const result = body.action === "preview"
						? await host.runCardPreview(body, target.abs)
						: cardProjectOperation(host.cwd, target.abs, body);
					if (applying) {
						syncCardAuthoringLore(host.cwd, target.abs, target.isCurrent);
						if (target.isCurrent) await host.softRefreshConfig();
					}
					sendJson(res, 200, result);
				}
				return true;
			}
			// ---- 角色卡字段编辑（JSON + PNG tEXt 回写） ----
			case "PUT /api/card": {
				const rawBody = JSON.parse(await readBody(req)) as CardFieldPatch & { card?: string };
				const { card: requestedCard, ...patch } = rawBody;
				const config = loadConfig(host.cwd);
				const target = resolveTargetCard(host.cwd, config, requestedCard ?? query.get("card"));
				if (target.isCurrent && refuseWhileStreaming()) return true;
				updateCardFields(target.abs, patch);
				if (target.isCurrent) await host.softRefreshConfig(); // 当前卡字段进 system prompt，必须重装
				sendJson(res, 200, { ok: true });
				return true;
			}
			/**
			 * 导出指定或当前角色卡（含可选世界书合并）。
			 * query: card?，format=json|png，lore=active|embedded|none
			 * - active（默认）：当前卡合并挂载世界书 + 原内嵌书；非当前卡仅合并该卡内嵌书与卡级已锁定世界书
			 * - embedded：仅卡内原 character_book
			 * - none：不带世界书
			 */
			case "GET /api/card/export": {
				const config = loadConfig(host.cwd);
				const format = (query.get("format") ?? "json").toLowerCase() === "png" ? "png" : "json";
				const loreRaw = (query.get("lore") ?? "active").toLowerCase();
				const loreMode: CardExportLoreMode =
					loreRaw === "none" || loreRaw === "embedded" ? loreRaw : "active";
				const target = resolveTargetCard(host.cwd, config, query.get("card"));
				const bookEntries =
					loreMode === "active"
						? collectCardLoreForExport(host.cwd, target.abs, config, target.isCurrent)
						: undefined;
				const exp = exportCardFile(target.abs, { format, loreMode, bookEntries });
				res.writeHead(200, {
					"content-type": exp.mime,
					"content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(exp.filename)}`,
					"cache-control": "no-store",
					"x-liyuan-lore-mode": exp.loreMode,
					"x-liyuan-lore-count": String(exp.loreCount),
				});
				res.end(exp.body);
				return true;
			}
			/** 开场白 CRUD：index 0=first_mes，1..=alternate_greetings */
			case "PUT /api/card/greetings": {
				const body = JSON.parse(await readBody(req)) as {
					card?: string;
					index?: number;
					text?: string;
					greetings?: string[];
				};
				const config = loadConfig(host.cwd);
				const target = resolveTargetCard(host.cwd, config, body.card ?? query.get("card"));
				if (target.isCurrent && refuseWhileStreaming()) return true;
				if (Array.isArray(body.greetings)) {
					setCardGreetings(
						target.abs,
						body.greetings.map((t) => String(t ?? "")),
					);
				} else if (typeof body.index === "number" && typeof body.text === "string") {
					updateCardGreeting(target.abs, body.index, body.text);
				} else {
					throw new Error(t("需要 greetings[] 或 index+text"));
				}
				if (target.isCurrent) {
					// 若当前选中序号越界，钳回
					const card = loadCardFile(target.abs);
					const max = card.alternateGreetings.length;
					const gi = config.greetingIndex ?? 0;
					if (gi > max) {
						writeJsonWithBackup(configPath(host.cwd), { ...config, greetingIndex: 0 });
					}
					await host.softRefreshConfig();
				}
				sendJson(res, 200, { ok: true });
				return true;
			}
			case "POST /api/card/greetings": {
				const body = JSON.parse(await readBody(req)) as { card?: string; text?: string };
				const config = loadConfig(host.cwd);
				const target = resolveTargetCard(host.cwd, config, body.card ?? query.get("card"));
				if (target.isCurrent && refuseWhileStreaming()) return true;
				const index = addCardGreeting(target.abs, body.text ?? "");
				if (target.isCurrent) await host.softRefreshConfig();
				sendJson(res, 200, { ok: true, index });
				return true;
			}
			case "DELETE /api/card/greetings": {
				const index = Number.parseInt(query.get("index") ?? "", 10);
				if (!Number.isFinite(index)) throw new Error(t("缺少 index"));
				const config = loadConfig(host.cwd);
				const target = resolveTargetCard(host.cwd, config, query.get("card"));
				if (target.isCurrent && refuseWhileStreaming()) return true;
				deleteCardGreeting(target.abs, index);
				let gi = 0;
				if (target.isCurrent) {
					const card = loadCardFile(target.abs);
					const max = card.alternateGreetings.length;
					gi = config.greetingIndex ?? 0;
					if (gi > max) gi = 0;
					else if (gi === index) gi = Math.max(0, index - 1);
					else if (gi > index) gi = gi - 1;
					writeJsonWithBackup(configPath(host.cwd), { ...config, greetingIndex: gi });
					await host.softRefreshConfig();
				}
				sendJson(res, 200, { ok: true, greetingIndex: gi });
				return true;
			}
			/** 开场白上移/下移：{ card?, index, delta: -1|1 } */
			case "POST /api/card/greetings/move": {
				const body = JSON.parse(await readBody(req)) as { card?: string; index?: number; delta?: number };
				const index = typeof body.index === "number" ? body.index : Number.NaN;
				const delta = body.delta === -1 || body.delta === 1 ? body.delta : Number.NaN;
				if (!Number.isFinite(index) || !Number.isFinite(delta)) throw new Error(t("需要 index 与 delta（-1 上移 / 1 下移）"));
				const config = loadConfig(host.cwd);
				const target = resolveTargetCard(host.cwd, config, body.card ?? query.get("card"));
				if (target.isCurrent && refuseWhileStreaming()) return true;
				const to = moveCardGreeting(target.abs, index, delta);
				let gi = 0;
				if (target.isCurrent) {
					const gi0 = config.greetingIndex ?? 0;
					gi = remapGreetingIndexAfterMove(gi0, index, to);
					if (gi !== gi0) {
						writeJsonWithBackup(configPath(host.cwd), { ...config, greetingIndex: gi });
					}
					await host.softRefreshConfig();
				}
				sendJson(res, 200, { ok: true, index: to, greetingIndex: gi });
				return true;
			}

			// ---- 模型 ----
			case "GET /api/models": {
				// 打开连接面板时：agent.json → models.json，并重绑当前模型（手改 maxTokens 等无需整进程重启）
				(await loadOrSeedAgentConfig(host));
				await rebindCurrentModel(host);
				sendJson(res, 200, host.listModels());
				return true;
			}
			case "POST /api/models/select": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { provider?: string; id?: string };
				if (!body.provider || !body.id) throw new Error(t("缺少 provider / id"));
				const current = await host.selectModel(body.provider, body.id);
				host.notify("info", t("模型已切换：{name}", { name: current.name }));
				sendJson(res, 200, { current });
				return true;
			}
			case "POST /api/models/thinking": {
				const body = JSON.parse(await readBody(req)) as { level?: string };
				if (!body.level) throw new Error(t("缺少 level"));
				sendJson(res, 200, { current: host.setThinkingLevel(body.level) });
				return true;
			}

			// ---- API 连接 ----
			case "GET /api/auth": {
				sendJson(res, 200, { providers: host.authProviders() });
				return true;
			}
			case "POST /api/auth": {
				const body = JSON.parse(await readBody(req)) as { provider?: string; key?: string };
				if (!body.provider || !body.key) throw new Error(t("缺少 provider / key"));
				await host.setAuthKey(body.provider, body.key.trim());
				await host.refreshModels();
				sendJson(res, 200, { ok: true });
				return true;
			}
			case "DELETE /api/auth": {
				const provider = query.get("provider");
				if (!provider) throw new Error(t("缺少 provider"));
				await host.removeAuth(provider);
				await host.refreshModels();
				sendJson(res, 200, { ok: true });
				return true;
			}
			// ---- 配置仓库 liyuan-profiles/ + 当前启用 liyuan.agent.json ----
			case "GET /api/agent-profiles": {
				(await loadOrSeedAgentConfig(host)); // 触发迁移
				sendJson(res, 200, { profiles: listProfiles(host.cwd) });
				return true;
			}
			case "GET /api/agent-profiles/one": {
				const id = (query.get("id") ?? "").trim();
				if (!id) throw new Error(t("缺少 id"));
				const rec = loadProfile(host.cwd, id);
				if (!rec) throw new Error(t("配置不存在：{id}", { id }));
				sendJson(res, 200, {
					id: rec.id,
					name: rec.name,
					updatedAt: rec.updatedAt,
					config: rec.config,
					text: `${JSON.stringify(rec.config, null, "\t")}\n`,
				});
				return true;
			}
			/** 生成器：只写入仓库，不启用 */
			case "POST /api/agent-profiles": {
				const body = JSON.parse(await readBody(req)) as {
					id?: string;
					name?: string;
					config?: unknown;
					text?: string;
				};
				let parsed: unknown = body.config;
				if (typeof body.text === "string") {
					try {
						parsed = JSON.parse(body.text);
					} catch (e) {
						throw new Error(t("JSON 无法解析：{message}", { message: e instanceof Error ? e.message : String(e) }));
					}
				}
				if (!parsed) throw new Error(t("缺少 config 或 text"));
				const config = normalizeAgentConfig(parsed);
				materializeEnvKeysInConfig(config);
				const idRaw = (body.id ?? body.name ?? Object.keys(config.providers)[0] ?? "").trim();
				if (!idRaw) throw new Error(t("请填写配置名"));
				const name = (body.name ?? idRaw).trim();
				// 生成器只写入仓库，不启用；同名则覆盖仓库副本
				const rec = saveProfile(host.cwd, idRaw, name, config);
				host.notify("info", t("配置「{name}」已存入仓库（未启用）", { name: rec.name }));
				sendJson(res, 200, { ok: true, profile: { id: rec.id, name: rec.name, updatedAt: rec.updatedAt }, profiles: listProfiles(host.cwd) });
				return true;
			}
			/** 修改仓库中的配置（不自动启用，除非已是启用中的那份） */
			case "PUT /api/agent-profiles": {
				const body = JSON.parse(await readBody(req)) as {
					id?: string;
					name?: string;
					config?: unknown;
					text?: string;
				};
				const id = (body.id ?? "").trim();
				if (!id) throw new Error(t("缺少 id"));
				const prev = loadProfile(host.cwd, id);
				if (!prev) throw new Error(t("配置不存在：{id}", { id }));
				let parsed: unknown = body.config ?? prev.config;
				if (typeof body.text === "string") {
					try {
						parsed = JSON.parse(body.text);
					} catch (e) {
						throw new Error(t("JSON 无法解析：{message}", { message: e instanceof Error ? e.message : String(e) }));
					}
				}
				const config = normalizeAgentConfig(parsed);
				materializeEnvKeysInConfig(config);
				const name = (body.name ?? prev.name).trim();
				const rec = saveProfile(host.cwd, id, name, config);
				// 若正在启用这份，同步到 runtime 并重绑当前模型（contextWindow 等）
				const active = listProfiles(host.cwd).find((p) => p.active);
				if (active?.id === id) {
					await persistAgentConfig(host, config);
					await rebindCurrentModel(host);
				}
				host.notify("info", t("配置「{name}」已更新", { name: rec.name }));
				sendJson(res, 200, {
					ok: true,
					profile: { id: rec.id, name: rec.name, updatedAt: rec.updatedAt },
					profiles: listProfiles(host.cwd),
					current: host.listModels().current,
				});
				return true;
			}
			case "POST /api/agent-profiles/enable":
			case "POST /api/agent-profiles/refresh": {
				// enable：启用仓库配置；refresh：已启用时从仓库/磁盘重读并重传到 models.json（不必先关再开）
				const isRefresh = route === "POST /api/agent-profiles/refresh";
				const body = JSON.parse(await readBody(req)) as { id?: string };
				const id = (body.id ?? "").trim();
				if (!id) throw new Error(t("缺少 id"));
				if (isRefresh) {
					const active = listProfiles(host.cwd).find((p) => p.active);
					if (active?.id !== id) {
						throw new Error(t("只能刷新「启用中」的配置；其它配置请先点启用"));
					}
				}
				const config = enableProfile(host.cwd, host.agentDir(), id);
				await host.refreshModels();
				// 切换到配置里的默认模型
				if (config.defaultProvider && config.defaultModel) {
					try {
						await host.selectModel(config.defaultProvider, config.defaultModel);
					} catch {
						/* 模型可能暂不可用 */
					}
				}
				// 模型条目 thinkingLevel > defaultThinkingLevel → 会话当前生效
				await rebindCurrentModel(host, config);
				host.notify("info", isRefresh ? t("已刷新配置「{id}」并重传到运行时", { id }) : t("已启用配置「{id}」", { id }));
				sendJson(res, 200, {
					ok: true,
					refreshed: isRefresh,
					config,
					profiles: listProfiles(host.cwd),
					current: host.listModels().current,
				});
				return true;
			}
			case "DELETE /api/agent-profiles": {
				const id = (query.get("id") ?? "").trim();
				if (!id) throw new Error(t("缺少 id"));
				deleteProfile(host.cwd, id);
				host.notify("info", t("已删除配置「{id}」", { id }));
				sendJson(res, 200, { ok: true, profiles: listProfiles(host.cwd) });
				return true;
			}

			// ---- 当前启用的 Agent 配置（liyuan.agent.json）----
			case "GET /api/agent-config": {
				const { path, exists, config, seeded } = (await loadOrSeedAgentConfig(host));
				await rebindCurrentModel(host);
				if (seeded) host.notify("info", t("已将当前使用中的渠道收编进梨园 Agent 配置"));
				sendJson(res, 200, {
					path,
					exists: exists || seeded,
					config,
					text: `${JSON.stringify(config, null, "\t")}\n`,
					seeded,
					profiles: listProfiles(host.cwd),
				});
				return true;
			}
			case "PUT /api/agent-config": {
				const body = JSON.parse(await readBody(req)) as { text?: string; config?: unknown };
				let parsed: unknown;
				if (typeof body.text === "string") {
					try {
						parsed = JSON.parse(body.text);
					} catch (e) {
						throw new Error(t("JSON 无法解析：{message}", { message: e instanceof Error ? e.message : String(e) }));
					}
				} else if (body.config !== undefined) {
					parsed = body.config;
				} else {
					throw new Error(t("缺少 text 或 config"));
				}
				const config = await persistAgentConfig(host, normalizeAgentConfig(parsed));
				await rebindCurrentModel(host);
				host.notify("info", t("当前 Agent 配置已保存"));
				sendJson(res, 200, {
					ok: true,
					path: loadAgentConfig(host.cwd).path,
					config,
					text: `${JSON.stringify(config, null, "\t")}\n`,
					current: host.listModels().current,
				});
				return true;
			}
			case "POST /api/channels": {
				const body = JSON.parse(await readBody(req)) as {
					name?: string;
					baseUrl?: string;
					api?: string;
					apiKey?: string;
					models?: unknown;
					provider?: Record<string, unknown>;
					setDefault?: boolean;
				};
				const name = (body.name ?? "").trim();
				const baseUrl = (body.baseUrl ?? (body.provider?.baseUrl as string | undefined) ?? "").toString().trim();
				const api = (body.api ?? (body.provider?.api as string | undefined) ?? "").toString().trim();
				if (!name || !baseUrl || !api) throw new Error(t("渠道名、Base URL、API 类型均必填（模型清单可后补）"));
				if (!/^[\w.-]+$/.test(name)) throw new Error(t("渠道名只允许字母数字与 . - _"));
				const { config } = (await loadOrSeedAgentConfig(host));
				if (config.providers[name]) throw new Error(t("渠道已存在：{name}", { name }));
				const models = normalizeModels(body.models ?? body.provider?.models ?? []);
				const fromProvider = body.provider && typeof body.provider === "object" ? { ...body.provider } : {};
				delete fromProvider.name;
				const entry: AgentProvider = {
					...fromProvider,
					baseUrl,
					api,
					apiKey: (body.apiKey ?? (fromProvider.apiKey as string | undefined) ?? "").toString().trim() || "placeholder",
					models,
				};
				config.providers[name] = entry;
				if (body.setDefault || !config.defaultProvider) {
					config.defaultProvider = name;
					if (models[0]) config.defaultModel = models[0].id;
				}
				await persistAgentConfig(host, config);
				host.notify("info", t("渠道「{name}」已保存（{n} 个模型）", { name, n: models.length }));
				sendJson(res, 200, { ok: true, channel: publicProvider(name, entry), config });
				return true;
			}
			case "GET /api/channels": {
				const { path, config, seeded } = (await loadOrSeedAgentConfig(host));
				if (seeded) host.notify("info", t("已将当前使用中的渠道收编进梨园 Agent 配置"));
				sendJson(res, 200, {
					path,
					configPath: path,
					channels: Object.entries(config.providers).map(([name, p]) => publicProvider(name, p)),
					defaultProvider: config.defaultProvider ?? null,
					defaultModel: config.defaultModel ?? null,
				});
				return true;
			}
			case "PUT /api/channels": {
				const body = JSON.parse(await readBody(req)) as {
					name?: string;
					baseUrl?: string;
					api?: string;
					apiKey?: string;
					models?: unknown;
					mergeModels?: boolean;
					patch?: Record<string, unknown>;
					setDefault?: boolean;
				};
				const name = (body.name ?? "").trim();
				const { config } = (await loadOrSeedAgentConfig(host));
				const ch = config.providers[name];
				if (!ch) throw new Error(t("渠道不存在：{name}", { name }));
				if (body.patch && typeof body.patch === "object") {
					for (const [k, v] of Object.entries(body.patch)) {
						if (k === "name") continue;
						if (v === null) delete ch[k];
						else ch[k] = v;
					}
				}
				if (typeof body.baseUrl === "string" && body.baseUrl.trim()) ch.baseUrl = body.baseUrl.trim();
				if (typeof body.api === "string" && body.api.trim()) ch.api = body.api.trim();
				if (typeof body.apiKey === "string" && body.apiKey.trim()) ch.apiKey = body.apiKey.trim();
				if (body.models !== undefined) {
					const incoming = normalizeModels(body.models);
					ch.models = body.mergeModels ? mergeModelEntries(normalizeModels(ch.models), incoming) : incoming;
				}
				config.providers[name] = ch;
				if (body.setDefault) {
					config.defaultProvider = name;
					const mid = normalizeModels(ch.models)[0]?.id;
					if (mid) config.defaultModel = mid;
				}
				await persistAgentConfig(host, config);
				sendJson(res, 200, { ok: true, channel: publicProvider(name, ch), config });
				return true;
			}
			case "DELETE /api/channels": {
				const name = (query.get("name") ?? "").trim();
				const { config } = (await loadOrSeedAgentConfig(host));
				if (!config.providers[name]) throw new Error(t("渠道不存在：{name}", { name }));
				delete config.providers[name];
				try {
					deleteChannelFromProfiles(host.cwd, name);
				} catch {
					/* 仓库中无同名旧副本则忽略 */
				}
				if (config.defaultProvider === name) {
					const first = Object.keys(config.providers)[0];
					config.defaultProvider = first;
					config.defaultModel = first ? normalizeModels(config.providers[first].models)[0]?.id : undefined;
				}
				await persistAgentConfig(host, config);
				host.notify("info", t("渠道「{name}」已删除", { name }));
				sendJson(res, 200, { ok: true });
				return true;
			}
			case "POST /api/channels/test": {
				const body = JSON.parse(await readBody(req)) as {
					name?: string;
					baseUrl?: string;
					apiKey?: string;
					headers?: Record<string, string>;
				};
				let baseUrl = (body.baseUrl ?? "").trim();
				let apiKey = (body.apiKey ?? "").trim() || undefined;
				let extraHeaders = body.headers;
				const name = (body.name ?? "").trim();
				if (name) {
					const ch = (await loadOrSeedAgentConfig(host)).config.providers[name];
					if (!ch?.baseUrl) throw new Error(t("渠道不存在或缺 Base URL：{name}", { name }));
					baseUrl = String(ch.baseUrl);
					if (!apiKey) {
						const k = typeof ch.apiKey === "string" ? ch.apiKey : "";
						if (k && k !== "placeholder") apiKey = k; // $ENV 由 probe 解析
					}
					if (!extraHeaders && ch.headers && typeof ch.headers === "object" && !Array.isArray(ch.headers)) {
						extraHeaders = ch.headers as Record<string, string>;
					}
				}
				if (!baseUrl) throw new Error(t("缺少 name 或 baseUrl"));
				const result = await probeModelsEndpoint(baseUrl, apiKey, extraHeaders);
				sendJson(res, 200, { ok: result.ok, status: result.status, detail: result.detail });
				return true;
			}
			case "POST /api/channels/fetch-models": {
				const body = JSON.parse(await readBody(req)) as {
					name?: string;
					baseUrl?: string;
					apiKey?: string;
					headers?: Record<string, string>;
					apply?: boolean;
				};
				let baseUrl = (body.baseUrl ?? "").trim();
				let apiKey = (body.apiKey ?? "").trim() || undefined;
				let extraHeaders = body.headers;
				const name = (body.name ?? "").trim();
				const loaded = name ? (await loadOrSeedAgentConfig(host)) : null;
				const ch = name && loaded ? loaded.config.providers[name] : undefined;
				if (name) {
					if (!ch?.baseUrl) throw new Error(t("渠道不存在或缺 Base URL：{name}", { name }));
					baseUrl = String(ch.baseUrl);
					if (!apiKey) {
						const k = typeof ch.apiKey === "string" ? ch.apiKey : "";
						if (k && k !== "placeholder") apiKey = k;
					}
					if (!extraHeaders && ch?.headers && typeof ch.headers === "object" && !Array.isArray(ch.headers)) {
						extraHeaders = ch.headers as Record<string, string>;
					}
				}
				if (!baseUrl) throw new Error(t("缺少 name 或 baseUrl"));
				const result = await probeModelsEndpoint(baseUrl, apiKey, extraHeaders);
				if (!result.ok) throw new Error(t("拉取失败：{detail}", { detail: result.detail }));
				if (result.ids.length === 0) throw new Error(t("渠道返回了空模型清单"));
				const models = result.ids.map((id) => ({ id })) as AgentModelEntry[];
				if (body.apply && name && loaded && ch) {
					ch.models = mergeModelEntries(normalizeModels(ch.models), models);
					loaded.config.providers[name] = ch;
					await persistAgentConfig(host, loaded.config);
					host.notify("info", t("「{name}」已合并 {n} 个模型", { name, n: result.ids.length }));
					sendJson(res, 200, { ok: true, models: result.ids, channel: publicProvider(name, ch) });
					return true;
				}
				sendJson(res, 200, { ok: true, models: result.ids });
				return true;
			}

			// ---- 配置（用户角色 / 设置） ----
			case "GET /api/config": {
				const cfg = loadConfig(host.cwd);
				const tpls = resolveBtwPersonaTemplates(cfg);
				const curText = (cfg.btwPersona ?? "").trim();
				const matched = curText ? tpls.find((tpl) => tpl.content.trim() === curText) : tpls[0];
				const btwUsage = matched?.id
					? ensureAssetUsage(host.cwd, "btw", matched.id).btw
					: loadUsageOrder(host.cwd).btw;
				sendJson(res, 200, { config: cfg, btwUsage });
				return true;
			}
			case "PUT /api/config": {
				const rawPatch = JSON.parse(await readBody(req)) as Record<string, unknown>;
				const btwTemplateId = typeof rawPatch.btwTemplateId === "string" ? rawPatch.btwTemplateId.trim() : "";
				const patch: Record<string, unknown> = { ...rawPatch };
				delete patch.btwTemplateId;
				if ("assetSort" in patch) {
					patch.assetSort = normalizeAssetSort(patch.assetSort);
				}
				const uiOnlyKeys = new Set(["assetSort", "uiLanguage"]);
				const patchKeys = Object.keys(patch);
				const uiOnly = patchKeys.length > 0 && patchKeys.every((k) => uiOnlyKeys.has(k));
				if (!uiOnly && refuseWhileStreaming()) return true;
				const prev = loadConfig(host.cwd);
				const next = applyConfigPatch(prev, patch);
				writeJsonWithBackup(configPath(host.cwd), next);
				setUiLocale(next.uiLanguage);
				if (btwTemplateId) {
					recordAssetUsage(host.cwd, "btw", btwTemplateId);
				} else if (typeof patch.btwPersona === "string" && patch.btwPersona.trim()) {
					const trimmed = patch.btwPersona.trim();
					const matched = resolveBtwPersonaTemplates(next).find((tpl) => tpl.content.trim() === trimmed);
					if (matched?.id) recordAssetUsage(host.cwd, "btw", matched.id);
				}
				if (!uiOnly) {
					await host.softRefreshConfig();
				}
				sendJson(res, 200, { config: next, btwUsage: loadUsageOrder(host.cwd).btw });
				return true;
			}

			// ---- 角色卡 ----
			case "GET /api/card": {
				const config = loadConfig(host.cwd);
				const target = resolveTargetCard(host.cwd, config, query.get("path"));
				const card = loadCardFile(target.abs);
				sendJson(res, 200, {
					path: target.rel,
					isCurrent: target.isCurrent,
					hasCover: /\.png$/i.test(target.abs) || existsSync(coverSidecarOf(target.abs)),
					displayName: target.isCurrent ? (config.displayName ?? null) : null,
					greetingIndex: target.isCurrent ? (config.greetingIndex ?? 0) : 0,
					name: card.name,
					description: card.description,
					personality: card.personality,
					scenario: card.scenario,
					creatorNotes: card.creatorNotes,
					tags: card.tags,
					/** 卡内嵌 character_book 条数（>0 时前端可提示导入配套世界书） */
					embeddedLoreCount: card.book.length,
					greetings: [card.firstMes, ...card.alternateGreetings].map((text, index) => ({
						index,
						label: index === 0 ? t("默认开场白") : t("备选 {n}", { n: index }),
						text,
					})),
				});
				return true;
			}
			case "POST /api/greeting": {
				const body = JSON.parse(await readBody(req)) as { index?: number; apply?: boolean };
				const config = loadConfig(host.cwd);
				const card = loadCardFile(resolvePath(host.cwd, config.card));
				const max = card.alternateGreetings.length; // 合法范围 0..max
				const index = clampInt(body.index, 0, max, 0);
				writeJsonWithBackup(configPath(host.cwd), { ...config, greetingIndex: index });
				// apply=true：走扩展 /greeting，未开聊时可即时替换对话里的开场白
				if (body.apply) {
					if (refuseWhileStreaming()) return true;
					await host.promptCommand(`/greeting ${index}`);
					sendJson(res, 200, { greetingIndex: index, applied: true });
					return true;
				}
				host.notify("info", t("开场白已选定，对下一个新会话生效"));
				sendJson(res, 200, { greetingIndex: index, applied: false });
				return true;
			}
			case "POST /api/card/switch": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { card?: string; switchSession?: boolean };
				const cardPath = (body.card ?? "").trim();
				if (!cardPath) throw new Error(t("缺少 card 路径"));
				const switchSession = body.switchSession !== false;
				// 验卡 / 写盘 / 清随卡字段 / 身份投影 / 切会话 都在 selectCard 里
				const r = await selectCard(host.cwd, host, cardPath, { switchSession });
				if (switchSession) {
					host.notify(
						"info",
						t("{main}{persona}", { main: r.result === "switched" ? t("已切换到「{name}」的最近会话", { name: r.name }) : t("已为「{name}」新建会话", { name: r.name }), persona: r.persona ? t("（身份：{name}）", { name: r.persona }) : "" }),
					);
				}
				sendJson(res, 200, {
					result: r.result,
					name: r.name,
					path: r.path,
					embeddedLoreCount: r.embeddedLoreCount,
					promoted: r.promoted,
				});
				return true;
			}
			/**
			 * 把当前卡（或指定卡）的内嵌 character_book 另存为独立世界书并挂到配置。
			 * 卡内嵌书仍会随卡加载；另存后可在世界书面板管理、跨卡复用。
			 */
			case "POST /api/card/import-embedded-lore": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as {
					card?: string;
					mount?: boolean;
					cards?: Array<{ card: string; mount?: boolean }>;
				};
				const config = loadConfig(host.cwd);
				const targets: Array<{ card: string; mount: boolean }> = [];
				if (Array.isArray(body.cards) && body.cards.length > 0) {
					for (const c of body.cards) {
						if (typeof c?.card === "string" && c.card.trim()) {
							targets.push({ card: c.card.trim(), mount: c.mount !== false });
						}
					}
				} else {
					const singleCard = (body.card ?? config.card).trim();
					if (singleCard) {
						targets.push({ card: singleCard, mount: body.mount !== false });
					}
				}

				const { results, nextConfig } = importEmbeddedLoreForCards(host.cwd, targets, config);
				if (results.length > 0) {
					recordAssetUsage(host.cwd, "lorebooks", results.map((r) => r.path));
				}

				if (nextConfig) {
					writeJsonWithBackup(configPath(host.cwd), nextConfig);
					await host.softRefreshConfig();
				}

				if (results.length === 1) {
					const one = results[0];
					host.notify(
						"info",
						t("已导入配套世界书「{name}」（{n} 条）{mounted}", { name: one.name, n: one.entryCount, mounted: one.mounted ? t("并加入挂载") : "" }),
					);
					sendJson(res, 200, {
						ok: true,
						path: one.path,
						entryCount: one.entryCount,
						name: one.name,
						mounted: one.mounted,
						results,
					});
				} else {
					const mountedCount = results.filter((r) => r.mounted).length;
					host.notify(
						"info",
						t("已导入 {n} 本配套世界书{mounted}", { n: results.length, mounted: mountedCount > 0 ? t("（其中 {n} 本加入挂载）", { n: mountedCount }) : "" }),
					);
					sendJson(res, 200, {
						ok: true,
						path: results[0].path,
						entryCount: results[0].entryCount,
						name: results[0].name,
						mounted: mountedCount > 0,
						results,
					});
				}
				return true;
			}

			// ---- 世界书 ----
			/**
			 * 条目列表：默认按「当前点开的那一本」返回，不合并多本。
			 * - ?path=assets/lorebooks/xxx.json → 只返回该文件条目
			 * - ?source=agent → 只返回当前卡的 agent 补充设定
			 * - 无参 → 空列表（避免误把全部挂载书砸进 UI）
			 * 会话上下文仍由 config.lorebooks 多本合并（扩展层），与本列表解耦。
			 */
			case "GET /api/lorebook": {
				const config = loadConfig(host.cwd);
				const pathQ = (query.get("path") ?? "").replace(/\\/g, "/").trim();
				const mounted = mountedLorebookPaths(config);
				const mapEntries = (entries: LorebookEntry[], source: LoreSource) =>
					entries.map((e) => ({
						fingerprint: loreFingerprint(e.content),
						comment: e.comment,
						keys: e.keys,
						secondaryKeys: e.secondaryKeys,
						constant: e.constant,
						enabled: e.enabled,
						selective: e.selective,
						order: e.order,
						chars: e.content.length,
						source,
						preview: previewText(e.content, 160),
					}));

				if (pathQ) {
					const abs = resolvePath(host.cwd, pathQ);
					if (!existsSync(abs)) throw new Error(t("世界书文件不存在"));
					const raw = loadLorebookFile(abs);
					if (raw.length === 0) throw new Error(t("不是有效的世界书文件"));
					const entries = applyDisabledLore(raw, config.disabledLore);
					const name =
						(() => {
							try {
								const j = readJsonFile(abs) as Record<string, unknown>;
								return typeof j.name === "string" && j.name.trim() ? j.name.trim() : null;
							} catch {
								return null;
							}
						})() ?? pathQ.split("/").pop()?.replace(/\.json$/i, "") ?? pathQ;
					sendJson(res, 200, {
						lorebookPath: pathQ,
						lorebookPaths: mounted,
						viewPath: pathQ,
						viewSource: "file" as const,
						viewName: name,
						total: entries.length,
						entries: mapEntries(entries, "file"),
					});
					return true;
				}

				// 无 path：不返回合并全集（UI 必须先点选一本）
				sendJson(res, 200, {
					lorebookPath: null,
					lorebookPaths: mounted,
					viewPath: null,
					viewSource: null,
					viewName: null,
					total: 0,
					entries: [],
				});
				return true;
			}
			case "GET /api/lorebook/entry": {
				const fp = query.get("fp") ?? "";
				const config = loadConfig(host.cwd);
				// 在全部库文件里找（浏览未挂载书时也能展开正文）
				const candidates: Array<{ abs: string; source: LoreSource }> = [];
				for (const b of listLorebookFiles(host.cwd, config)) {
					candidates.push({ abs: resolvePath(host.cwd, b.path), source: "file" });
				}
				let found: LorebookEntry | null = null;
				let source: LoreSource = "file";
				for (const c of candidates) {
					if (!existsSync(c.abs)) continue;
					const hit = applyDisabledLore(loadLorebookFile(c.abs), config.disabledLore).find(
						(e) => loreFingerprint(e.content) === fp,
					);
					if (hit) {
						found = hit;
						source = c.source;
						break;
					}
				}
				if (!found) throw new Error(t("条目不存在（世界书可能已更换）"));
				sendJson(res, 200, {
					content: found.content,
					comment: found.comment,
					keys: found.keys,
					secondaryKeys: found.secondaryKeys,
					constant: found.constant,
					enabled: found.enabled,
					selective: found.selective,
					order: found.order,
					source,
					fingerprint: fp,
				});
				return true;
			}
			/**
			 * 新增条目：写进指定世界书文件（body.path=书路径）。
			 * 面板只必填标题 + 正文；关键词留空则从标题派生——绿灯条目没有 key 永远不会触发。
			 */
			case "POST /api/lorebook/entry": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as {
					path?: string;
					comment?: string;
					name?: string;
					content?: string;
					info?: string;
					keys?: string[];
					secondaryKeys?: string[];
					constant?: boolean;
					selective?: boolean;
					order?: number;
				};
				const comment = (body.comment ?? body.name ?? "").trim();
				const content = (body.content ?? body.info ?? "").trim();
				if (!comment) throw new Error(t("标题不能为空"));
				if (!content) throw new Error(t("正文不能为空"));
				const config = loadConfig(host.cwd);
				const target = (body.path ?? "").replace(/\\/g, "/").trim();
				const known = listLorebookFiles(host.cwd, config);
				const hit = known.find((b) => b.path === target);
				if (!hit) throw new Error(t("不是已知的世界书文件"));
				const abs = resolvePath(host.cwd, target);
				const targetLabel = hit.name;
				const rawKeys = Array.isArray(body.keys)
					? body.keys.filter((k): k is string => typeof k === "string").map((k) => k.trim()).filter(Boolean)
					: [];
				const entry = appendLorebookFileEntry(abs, {
					comment,
					keys: rawKeys.length > 0 ? rawKeys : keysFromTitle(comment),
					content,
					secondaryKeys: Array.isArray(body.secondaryKeys)
						? body.secondaryKeys.filter((k): k is string => typeof k === "string")
						: [],
					constant: body.constant === true,
					selective: body.selective === true,
					order: typeof body.order === "number" ? body.order : undefined,
				});
				if (!entry) {
					sendJson(res, 200, { ok: true, duplicate: true, fingerprint: loreFingerprint(content) });
					return true;
				}
				await host.softRefreshConfig();
				host.notify("info", t("已向「{target}」新增条目：{title}", { target: targetLabel, title: entry.comment }));
				sendJson(res, 200, {
					ok: true,
					duplicate: false,
					fingerprint: loreFingerprint(entry.content),
					comment: entry.comment,
					keys: entry.keys,
				});
				return true;
			}
			/**
			 * 编辑条目：写回源文件（独立世界书 file / agent 补充设定）。
			 * 可改 constant（绿/蓝灯）、order（优先级）、keys、selective、comment、content。
			 */
			case "PUT /api/lorebook/entry": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as {
					fingerprint?: string;
					path?: string;
					constant?: boolean;
					order?: number;
					keys?: string[];
					secondaryKeys?: string[];
					selective?: boolean;
					comment?: string;
					content?: string;
				};
				const fp = (body.fingerprint ?? "").trim();
				if (!fp) throw new Error(t("缺少 fingerprint"));
				const scopePath = typeof body.path === "string" && body.path.trim() ? body.path.trim() : undefined;
				const config = loadConfig(host.cwd);

				const patch: LoreEntryPatch = {};
				if (typeof body.constant === "boolean") patch.constant = body.constant;
				if (typeof body.order === "number" && Number.isFinite(body.order)) {
					patch.order = Math.max(0, Math.min(9999, Math.round(body.order)));
				}
				if (Array.isArray(body.keys)) patch.keys = body.keys.filter((k): k is string => typeof k === "string");
				if (Array.isArray(body.secondaryKeys)) {
					patch.secondaryKeys = body.secondaryKeys.filter((k): k is string => typeof k === "string");
				}
				if (typeof body.selective === "boolean") patch.selective = body.selective;
				if (typeof body.comment === "string") patch.comment = body.comment;
				if (typeof body.content === "string") patch.content = body.content;
				if (Object.keys(patch).length === 0) throw new Error(t("没有可更新的字段"));

				// 传 path 时在指定书文件内限域定位，避免多本书含同内容条目时改错其他书
				const result = patchLoreEntryAnywhere(host.cwd, config, fp, patch, scopePath);
				if (!result) throw new Error(t("未找到可写条目（世界书可能已更换，或条目不在挂载书/补充设定中）"));

				// constant / order / content 影响注入，重装会话
				await host.softRefreshConfig();
				host.notify("info", t("世界书条目已保存"));
				sendJson(res, 200, {
					ok: true,
					fingerprint: result.newFingerprint,
					constant: result.entry.constant,
					order: result.entry.order,
					path: result.path,
				});
				return true;
			}
			/**
			 * 删除条目：从源文件（独立世界书 / agent 补充设定）里移除该条。
			 * 与 PUT 同一寻址方式：按指纹扫全部书文件 + 补充设定，命中哪本删哪本。
			 * 传 ?path= 时只在该文件内删（避免多本书含同指纹条目时误删别本）。
			 */
			case "DELETE /api/lorebook/entry": {
				if (refuseWhileStreaming()) return true;
				const fp = (query.get("fp") ?? query.get("fingerprint") ?? "").trim();
				if (!fp) throw new Error(t("缺少条目 fingerprint"));
				const pathQ = (query.get("path") ?? "").replace(/\\/g, "/").trim();
				const config = loadConfig(host.cwd);
				// 寻址（含 path=agent 只删补充设定）与停用清单清理都在 deleteLoreEntryAnywhere 里
				const r = deleteLoreEntryAnywhere(host.cwd, config, fp, pathQ || undefined);
				if (!r) throw new Error(t("未找到该条目（世界书可能已更换，或条目不在可写文件中）"));
				await host.softRefreshConfig();
				host.notify("info", t("已删除条目「{title}」", { title: r.entry.comment || r.entry.keys[0] || fp }));
				sendJson(res, 200, { ok: true, comment: r.entry.comment, path: r.path });
				return true;
			}
			case "GET /api/lorebook/search": {
				const q = query.get("q") ?? "";
				const entries = loadMergedLore(host.cwd, loadConfig(host.cwd));
				const hits = searchEntries(entries, q, 5);
				sendJson(res, 200, {
					hits: hits.map((h) => ({
						comment: h.entry.comment,
						keys: h.entry.keys,
						score: h.score,
						preview: previewText(h.entry.content, 400),
					})),
				});
				return true;
			}
			case "POST /api/lorebook/toggle": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as {
					fingerprint?: string;
					fingerprints?: string[];
					enabled?: boolean;
				};
				// 单条与批量（过滤结果全启/全停）共用一个端点
				const fps = [
					...(body.fingerprint ? [body.fingerprint] : []),
					...(Array.isArray(body.fingerprints) ? body.fingerprints.filter((f): f is string => typeof f === "string") : []),
				];
				if (fps.length === 0) throw new Error(t("缺少 fingerprint(s)"));
				const config = loadConfig(host.cwd);
				const disabled = new Set(config.disabledLore ?? []);
				// 启用方向：光摘 disabledLore 恢复不了源文件里本就 disabled 的条目（导入即关闭是常态），
				// 必须把 enable 写回源文件——否则「启用」对这类条目是空操作。
				const enableCandidates = body.enabled
					? listLorebookFiles(host.cwd, config).map((b) => resolvePath(host.cwd, b.path))
					: null;
				for (const fp of fps) {
					if (body.enabled) {
						disabled.delete(fp);
						if (enableCandidates) {
							for (const abs of enableCandidates) {
								if (!existsSync(abs)) continue;
								if (patchLorebookFileEntry(abs, fp, { enabled: true })) break;
							}
						}
					} else {
						disabled.add(fp);
					}
				}
				const next = { ...config, disabledLore: [...disabled] } as Record<string, unknown>;
				if ((next.disabledLore as string[]).length === 0) delete next.disabledLore;
				writeJsonWithBackup(configPath(host.cwd), next);
				await host.softRefreshConfig(); // constant 条目影响 system prompt，必须重装
				sendJson(res, 200, { ok: true, count: fps.length });
				return true;
			}
			// 导出：?path=按书导出（原样内容）；缺省导出合并结果（agent 补充的正典也有了带走的路）
			case "GET /api/lorebook/export": {
				const p = (query.get("path") ?? "").replace(/\\/g, "/");
				if (p) {
					const abs = resolvePath(host.cwd, p);
					if (!existsSync(abs)) throw new Error(t("世界书文件不存在"));
					const entries = loadLorebookFile(abs);
					if (entries.length === 0) throw new Error(t("不是有效的世界书文件"));
					const name = p.split("/").pop()?.replace(/\.json$/i, "") ?? "lorebook";
					sendJson(res, 200, { name, json: exportStLorebook(name, entries) });
					return true;
				}
				const { entries, cardName } = loadMergedLoreWithSource(host.cwd, loadConfig(host.cwd));
				const name = t("{card}-梨园世界书", { card: cardName });
				sendJson(res, 200, { name, json: exportStLorebook(name, entries) });
				return true;
			}

			// ---- 预设 ----
			/**
			 * GET：默认读**磁盘已保存**版（切换回来应看到原样）。
			 * ?full=1 附带每块 content；?working=1 则返回当前运行时草稿（若有）。
			 */
			case "GET /api/preset": {
				const config = loadConfig(host.cwd);
				if (!config.preset) {
					sendJson(res, 200, { preset: null, dirty: false });
					return true;
				}
				const wantWorking = query.get("working") === "1";
				const full = query.get("full") === "1";
				const loaded = wantWorking ? loadEffectivePreset(host.cwd) : loadDiskPreset(host.cwd);
				const doc = loaded?.doc ?? null;
				if (!doc) {
					sendJson(res, 200, { preset: null, missing: config.preset, dirty: existsSync(presetOverridePath(host.cwd)) });
					return true;
				}
				sendJson(res, 200, {
					path: loaded?.path ?? config.preset,
					dirty: existsSync(presetOverridePath(host.cwd)),
					preset: {
						name: doc.name,
						kind: doc.kind,
						samplers: doc.samplers,
						blocks: presetDocView(doc, { full }),
					},
				});
				return true;
			}
			/** 单块全文：优先草稿，否则磁盘 */
			case "GET /api/preset/block": {
				const id = (query.get("id") ?? "").trim();
				if (!id) throw new Error(t("缺少 id"));
				const { doc, path } = loadEffectivePreset(host.cwd);
				if (!doc) throw new Error(path ? t("预设文件不存在：{file}", { file: path }) : t("当前未配置预设文件"));
				const block = presetDocBlock(doc, id);
				if (!block) throw new Error(t("找不到提示词块：{id}", { id }));
				sendJson(res, 200, block);
				return true;
			}
			/**
			 * PUT：只写入运行时草稿并热更新（**不落盘**）。
			 * 开关/改字立刻影响下一轮生成；点「保存」才写预设文件。
			 * 草稿与磁盘同格式（原文）：补丁打进原文，梨园不认识的键原样透传。
			 */
			case "PUT /api/preset": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as {
					samplers?: Record<string, number>;
					blocks?: PresetBlockPatch[];
				};
				const config = loadConfig(host.cwd);
				if (!config.preset) throw new Error(t("当前未配置预设文件"));
				const base = loadEffectivePreset(host.cwd).doc ?? loadDiskPreset(host.cwd)?.doc;
				if (!base) throw new Error(t("预设文件不存在：{file}", { file: config.preset }));
				const next = patchPresetRaw(base, body);
				const ovr = presetOverridePath(host.cwd);
				mkdirSync(join(host.cwd, ".liyuan"), { recursive: true });
				writeFileSync(ovr, `${JSON.stringify(next, null, "\t")}\n`, "utf8");
				await host.softRefreshConfig();
				sendJson(res, 200, { ok: true, dirty: true, saved: false });
				return true;
			}
			/** 把当前草稿（或请求体补丁）写入磁盘预设文件，并清除草稿标记 */
			case "POST /api/preset/save": {
				if (refuseWhileStreaming()) return true;
				const rawBody = await readBody(req).catch(() => "");
				const body = JSON.parse(rawBody.trim() || "{}") as {
					samplers?: Record<string, number>;
					blocks?: PresetBlockPatch[];
				};
				const config = loadConfig(host.cwd);
				if (!config.preset) throw new Error(t("当前未配置预设文件"));
				const filePath = resolvePath(host.cwd, config.preset);
				const base = loadEffectivePreset(host.cwd).doc ?? loadDiskPreset(host.cwd)?.doc;
				if (!base) throw new Error(t("预设文件不存在：{file}", { file: config.preset }));
				const next = body.blocks || body.samplers ? patchPresetRaw(base, body) : base.raw;
				writeJsonWithBackup(filePath, next);
				clearPresetOverride(host.cwd);
				await host.softRefreshConfig();
				sendJson(res, 200, { ok: true, dirty: false, saved: true, path: config.preset });
				return true;
			}
			/** 丢弃未保存草稿，从磁盘重载 */
			case "POST /api/preset/revert": {
				if (refuseWhileStreaming()) return true;
				savePresetDraft(host.cwd, false);
				await host.softRefreshConfig();
				sendJson(res, 200, { ok: true, dirty: false });
				return true;
			}

			// ---- 在线更新 ----
			case "POST /api/update/check": {
				await host.updateCheckNow();
				sendJson(res, 200, { ok: true });
				return true;
			}
			case "POST /api/update/download": {
				const body = JSON.parse((await readBody(req)) || "{}") as { mirror?: string };
				// 不 await 完成：进度经 WS 推送，失败也经 WS 回 available+error
				void host.updateDownload(typeof body.mirror === "string" ? body.mirror : undefined).catch(() => {});
				sendJson(res, 200, { ok: true });
				return true;
			}
			case "POST /api/update/discard": {
				host.updateDiscard();
				sendJson(res, 200, { ok: true });
				return true;
			}
			case "POST /api/update/restart": {
				if (refuseWhileStreaming()) return true;
				sendJson(res, 200, { ok: true });
				// 先回包再退：前端收到 ok 后展示「重启中」并等重连
				host.updateRestart();
				return true;
			}

			// ---- 项目完整备份 / 恢复 ----
			case "POST /api/backup/create": {
				if (refuseWhileStreaming()) return true;
				const dir = join(host.cwd, BACKUP_ROOT);
				mkdirSync(dir, { recursive: true });
				const name = `liyuan-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`;
				const outPath = join(dir, name);
				const r = buildBackupZip(host.cwd, host.agentDir(), outPath);
				host.notify("info", t("已在本机备份 {n} 个文件（{size}）", { n: r.count, size: formatBytes(r.bytes) }));
				sendJson(res, 200, { ok: true, filename: name, files: r.count, bytes: r.bytes });
				return true;
			}
			case "GET /api/backup/download": {
				if (refuseWhileStreaming()) return true;
				const dir = join(host.cwd, BACKUP_ROOT);
				mkdirSync(dir, { recursive: true });
				const name = `liyuan-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`;
				const outPath = join(dir, name);
				buildBackupZip(host.cwd, host.agentDir(), outPath);
				res.writeHead(200, {
					"content-type": "application/zip",
					"content-disposition": `attachment; filename="${name}"`,
				});
				createReadStream(outPath).pipe(res);
				res.on("finish", () => {
					try {
						rmSync(outPath, { force: true });
					} catch {
						/* 清理临时导出失败无碍 */
					}
				});
				return true;
			}
			case "POST /api/backup/import": {
				if (refuseWhileStreaming()) return true;
				const data = await readBodyRaw(req, MAX_BACKUP_UPLOAD);
				if (data.length === 0) throw new Error(t("备份文件为空"));
				// 暂存 zip 放在 restore/ 的兄弟目录——stageRestore 会先清空 restore/，写进去会被自己删掉
				const dir = join(host.cwd, BACKUP_ROOT);
				mkdirSync(dir, { recursive: true });
				const zipPath = join(dir, "incoming.zip");
				writeFileSync(zipPath, data);
				const manifest = stageRestore(host.cwd, zipPath);
				rmSync(zipPath, { force: true }); // 已解压进 restore/，暂存 zip 用完即删
				// 先回包再退：前端收到 ok 后展示「重启中」
				sendJson(res, 200, {
					ok: true,
					note: t("恢复点已就绪（{n} 个文件），正在重启应用以完成导入…", { n: manifest.fileCount }),
				});
				host.updateRestart();
				return true;
			}

			// ---- 导入 ST 聊天记录 ----
			case "POST /api/import": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { content?: string; tag?: string };
				if (!body.content?.trim()) throw new Error(t("聊天记录内容为空"));
				const dir = join(host.cwd, DIRS.cache, "imports");
				mkdirSync(dir, { recursive: true });
				const rel = join(DIRS.cache, "imports", `import-${Date.now()}.jsonl`);
				writeFileSync(join(host.cwd, rel), body.content, "utf8");
				const tag = (body.tag ?? "").trim();
				// /import 全流程（解析→清洗→摘要→建账→注入）由扩展命令完成，进度经 notify 推送
				await host.promptCommand(`/import ${rel}${tag ? ` ${tag}` : ""}`);
				sendJson(res, 200, { ok: true });
				return true;
			}

			default:
				sendJson(res, 404, { error: t("未知接口：{route}", { route }) });
				return true;
		}
	} catch (err) {
		sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
		return true;
	}
}

