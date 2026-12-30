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

import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
	ensureAssetUsage,
	loadUsageOrder,
	normalizeAssetSort,
	recordAssetUsage,
	removeAssetUsage,
} from "../src/usage-order.ts";

import {
	deleteChannelFromProfiles,
	deleteProfile,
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
	coverSidecarOf,
	loadCardFile,
	readCardRawJson,
	stripCardChunksFromPng,
} from "../src/card.ts";
import {
	buildCardFrontSnapshot,
	type CardFrontSnapshot,
} from "../src/cardfront.ts";
import { localizedCommands, RP_COMMANDS } from "../src/commands.ts";
import { executeJsonQueryParams } from "../src/json-explorer.ts";
import { setUiLocale, t } from "../src/i18n/index.ts";
import {
	getMemoryStatus,
	memoryClearStore,
	memoryDeleteChunk,
	memoryImportText,
	memoryListChunks,
	memoryManualAdd,
	memoryReembedScope,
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
	UPLOAD_PREFIX,
	UPLOAD_PREFIX_LEGACY,
	isV3WorkspaceRoot,
	normalizeDataPath,
	resolveConfigPath,
	sameCardPath,
} from "../src/paths.ts";
import { createCardSpace, exportChatZip, listCardSpaces, loadCardConfig, resolveCardSpace } from "../src/cardspace.ts";
import { scanSkillFiles, stageSkillRoot } from "../src/stage/materials.ts";
import {
	deleteStageSkill,
	hasBuiltinSkillDefault,
	listSkillReferenceFiles,
	resetStageSkillToBuiltin,
	saveStageSkill,
	type SkillReferencesPatch,
	type StageSkillGuard,
	type StageSkillMode,
} from "../src/stage/skill-store.ts";
import type { WorldlineView } from "../src/worldline.ts";
import type { WireStoryFile } from "./wire.ts";
import type { FileDiff } from "../src/stage/story-history.ts";
import {
	appendLorebookFileEntry,
	applyDisabledLore,
	bookOfEntries,
	deleteLorebookFileEntry,
	exportStLorebook,
	loadLorebookFile,
	loreFingerprint,
	mergeEntries,
	mountedLorebookPaths,
	normalizeEntries,
	patchLorebookFileEntry,
	setMountedLorebooks,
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
	agentRulesPath,
	agentWriterRulesPath,
	cardRulesPath,
	globalRulesPath,
	readLocalizedGlobalSlot,
	rpWriterRulesPath,
	rulesAgentDir,
	shippedSlotPrompt,
	systemPromptPath,
	type ShippedSlotName,
} from "../src/user-rules.ts";
import {
	applyPromptPreset,
	deletePromptPreset,
	listPromptPresets,
	resetPromptModeToDefault,
	savePromptPreset,
	type PromptPresetMode,
} from "../src/prompt-presets.ts";
import { denylistContent, denylistPath, parseDenylist } from "../src/bash-denylist.ts";
import { cardAgentsPath, ensureV3AgentsSanitized } from "../src/card-agents.ts";
import {
	formatEntry,
	lorebookSourceSuffix,
	renderSkillBodyForModel,
	stripEntriesWhere,
	uniqueEntryName,
} from "../src/prompt-entries.ts";
import type { CardPreviewReport } from "./card-preview.ts";
import {
	compileStPresetFile,
	handleWorkspaceRestRoute,
	patchStPresetFileToggles,
} from "./rest-workspace.ts";
import { resolveWorkspace, workspaceContentStamp, writeWorkspaceMeta } from "../src/workspace.ts";
import { buildWorkspaceFrontSnapshot, readWorkspaceCardData } from "../src/workspace-codec.ts";
import type { WorkspaceInfo } from "../src/workspace-types.ts";
import type { ScreenshotReport } from "./screenshot.ts";
import { readDeclaration } from "../src/lorebook-declare.ts";
import { loadStageMaterials } from "../src/stage/materials.ts";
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
import { BACKUP_ROOT, buildBackupZip, projectSessionDir, stageRestore } from "../src/backup.ts";
import { assetVault, isProtectedPath, KEEP_CHECKPOINTS } from "../src/asset-vault.ts";
import { promoteStagedCard } from "../src/migrate-cards.ts";
import { DEFAULT_CONFIG, type CharacterCard, type LorebookEntry, type RpConfig } from "../src/types.ts";
import { readJsonFile } from "../src/jsonio.ts";
import { formatBytes, listMedia, listUploads, saveUpload } from "../src/uploads.ts";
import {
	deleteFsEntry,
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
	/** 若 models.json / provider 校验出错，返回可读错误摘要（避免静默清空自定义模型） */
	modelConfigError?(): string | undefined;
	/** 会话重载（session_start 重放，素材重装）+ 服务端显示名刷新 + 全端对齐 */
	reloadSession(): Promise<void>;
	/**
	 * 热更新：扩展内重读 config/卡/世界书/预设并重建 system prompt，不 session.reload。
	 * 用于切身份、改 user 设定、挂载世界书等——ST 式即时生效。
	 * reprocessPreset：强制重新声明并转译（装载/重新装载按钮用）。
	 */
	softRefreshConfig(opts?: { reprocessPreset?: boolean; syncPreset?: boolean }): Promise<void>;
	/** 页面回报 agent 预览结果；未决请求不存在时返回 false */
	settleCardPreview(report: CardPreviewReport): boolean;
	/** 页面回报截图；未决请求不存在时返回 false */
	settleScreenshot(report: ScreenshotReport): boolean;
	/** 与写卡工具同一条预览通道（REST 侧供面板与验证用） */
	runCardPreview(args: Record<string, unknown>, cardAbs?: string): Promise<unknown>;
	/** config.card 已写盘后调用：切到该卡最近会话，无则新建；switchSession=false 时仅刷新左栏会话树不切活跃对话 */
	switchToCard(opts?: { switchSession?: boolean }): Promise<"switched" | "created">;
	/** V3 工作区原子切换 */
	switchWorkspace?(workspaceId: string, opts?: { switchSession?: boolean; sessionPath?: string }): Promise<"switched" | "created">;
	/** 列出全部无工作区独立会话（.liyuan-global/sessions） */
	listGlobalSessions?(): Promise<SessionInfoLite[]>;
	/** 新建并切入无工作区独立会话 */
	createGlobalSession?(opts?: { name?: string }): Promise<{ sessionId: string; path: string | null }>;
	/** 打开（或续接）无工作区独立会话 */
	openGlobalSession?(target?: { path?: string; id?: string; index?: number }): Promise<{ sessionId: string; path: string | null; created?: boolean }>;
	/** 重命名无工作区独立会话 */
	renameGlobalSession?(path: string, name: string): Promise<void>;
	/** 删除无工作区独立会话（若为当前打开会话会自动切走） */
	deleteGlobalSession?(path: string): Promise<void>;
	/** 懒查询指定工作区下扮演与写作最近会话（供左栏外层展开预览） */
	listWorkspaceSessions?(workspaceId: string, limit?: number): Promise<Array<SessionInfoLite & { mode: "roleplay" | "agent" }>>;
	/** 当前是否处于无工作区独立会话 */
	isGlobalSessionActive?(): boolean;
	/** 经会话通道执行斜杠命令（/mcpsync、/mcpset 等，扩展的 notify 会以 wire notify 推送） */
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
	/** 当前子项目 id（老布局 null） */
	currentChatId(): string | null;
	sessions(): Promise<SessionInfoLite[]>;
	renameSession(path: string, name: string): Promise<void>;
	deleteSession(path: string): Promise<void>;
	readSessionFile(path: string): Promise<string>;
	searchSessions(q: string): Promise<SessionSearchHit[]>;
	/** 世界状态用户主权编辑（applyPatch 语义，落盘+ await statesync） */
	applyStatePatch(patch: Record<string, unknown>): Promise<{ applied: string[]; warnings: string[] }>;
	/** 手动触发一轮场记刷新状态栏与世界状态 */
	refreshState(): Promise<{ kind: string; applied?: string[]; reason?: string; error?: string }>;
	notify(level: "info" | "warning" | "error", text: string): void;
	/** 世界线时间线视图（会话树 rp-save + 旁路 meta） */
	worldlineView(): import("../src/worldline.ts").WorldlineView;
	/** 统一正文目录视图（V3 工作区双模式共用 story/*.md；含玩家引文拆分与扮演章节元数据） */
	storyView(): {
		files: Array<
			WireStoryFile & {
				text: string;
				display: string;
				userLead?: string;
				userSpeaker?: string;
				beatMeta?: import("./wire.ts").WireStoryBeatMeta;
			}
		>;
	};
	/** 某检查点相对前一条的逐文件差（可选 scope：story | card | all） */
	storyDiff(checkpointId: string, scope?: "story" | "card" | "all"): { files: Array<FileDiff & { binary?: boolean; sizeBefore?: number; sizeAfter?: number }> };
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
	/** 在当前 V3 工作区内真切换扮演/写作会话轨道 */
	switchConversationMode?(mode: "roleplay" | "agent"): Promise<void>;
	/** 工作区开场白默认下标或开关变更后，同步 config 并在未开聊时即时刷新开场白与 000-开场.md */
	syncWorkspaceGreeting?(workspaceId: string): Promise<void>;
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
	/** 中止在途异步场记（REST 历史恢复前调用） */
	cancelScribe?(): Promise<void>;
	/** 删除工作区前取消待触发与在途向量同步，防目录复活 */
	cancelWorkspaceVectorSync?(wsDir: string): Promise<void>;
	/** V3 工作区发生版本写入或恢复后通知宿主失效前情、调度向量同步、刷新缓存并推送检查点 */
	notifyWorkspaceRepoChanged?(
		wsDir: string,
		opts?: { touchesStory?: boolean; touchesCard?: boolean; restoredScope?: "story" | "card" | "all" },
	): void;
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

const cardFrontSnapCache = new Map<string, { key: string; snapshot: CardFrontSnapshot }>();

function fileStatSig(p: string | null | undefined): string {
	if (!p) return "-";
	try {
		const s = statSync(p);
		return `${Math.trunc(s.mtimeMs)}:${s.size}`;
	} catch {
		return "-";
	}
}

/**
 * 一档皮肤快照(hello 与 GET /api/cardfront 唯一组装点)。
 * 读盘失败不抛:无皮肤即可,前端清空 cardSkin。
 * 规则表 = 卡自带 regex_scripts。
 * 按卡内容指纹缓存，避免每次 helloFrame / resyncAll 反复解析多 MB PNG。
 */
export function loadCardFrontSnapshot(cwd: string): CardFrontSnapshot {
	const config = loadConfig(cwd);
	const ws =
		(config.workspace ? resolveWorkspace(cwd, config.workspace) : null) ??
		(config.card ? resolveWorkspace(cwd, config.card) : null);
	if (ws) {
		const sig = [
			"v3",
			ws.id,
			workspaceContentStamp(ws.dir),
			ws.meta.skinEnabled === false ? "off" : "on",
			ws.meta.userName ?? config.userName ?? "",
		].join("|");
		const cached = cardFrontSnapCache.get(cwd);
		if (cached && cached.key === sig) return cached.snapshot;

		const snapshot = buildWorkspaceFrontSnapshot(ws.dir, {
			enabled: ws.meta.skinEnabled !== false,
			userName: ws.meta.userName || config.userName || DEFAULT_CONFIG.userName,
		});
		cardFrontSnapCache.set(cwd, { key: sig, snapshot });
		return snapshot;
	}

	const abs = resolvePath(cwd, config.card);
	const sig = [
		abs,
		fileStatSig(abs),
		Array.isArray(config.cardSkinOff) ? config.cardSkinOff.join(",") : "",
		config.userName ?? "",
	].join("|");
	const cached = cardFrontSnapCache.get(cwd);
	if (cached && cached.key === sig) return cached.snapshot;

	let raw: Record<string, unknown> | null = null;
	let charName = "";
	try {
		raw = readCardRawJson(abs).raw as Record<string, unknown>;
		const dataObj = (raw?.data && typeof raw.data === "object" ? (raw.data as Record<string, unknown>) : raw) as Record<string, unknown> | null;
		const fromRaw = typeof dataObj?.name === "string" ? dataObj.name.trim() : "";
		charName = fromRaw || loadCardFile(abs).name;
	} catch {
		try {
			charName = loadCardFile(abs).name;
		} catch {
			/* ignore */
		}
	}
	const snapshot = buildCardFrontSnapshot(config, raw, charName);
	cardFrontSnapCache.set(cwd, { key: sig, snapshot });
	return snapshot;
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
	"lorebook",
	"lorebooks",
	"relayPolicy",
	"samplers",
	"disabledLore",
	"backendControl",
	"turboMode",
	"novelDelayGuard",
	"rpDelayGuard",
	"cardFrontSidecar",
	"sideModel",
	"writerModel",
	"actorModel",
	"compactEveryNTurns",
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
	if (next.turboMode === true) next.turboMode = true;
	else delete next.turboMode;
	if (next.novelDelayGuard === false) next.novelDelayGuard = false;
	else if (next.novelDelayGuard === true) next.novelDelayGuard = true;
	else delete next.novelDelayGuard;
	if (next.rpDelayGuard === false) next.rpDelayGuard = false;
	else if (next.rpDelayGuard === true) next.rpDelayGuard = true;
	else delete next.rpDelayGuard;
	if (next.cardFrontSidecar === false) next.cardFrontSidecar = false;
	else if (next.cardFrontSidecar === true) next.cardFrontSidecar = true;
	else delete next.cardFrontSidecar;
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
	// 旁路模型、执笔模型与演员模型：只认 { provider, entry } 形——entry 是连接配置里那条模型条目的名字，
	// 不是模型 id（同一个 id 可以有多条条目）。非法值删除（缺省=跟随剧情模型）
	for (const key of ["sideModel", "writerModel", "actorModel"] as const) {
		if (next[key] !== undefined) {
			const sm = next[key] as { provider?: unknown; entry?: unknown } | null;
			if (
				!sm ||
				typeof sm !== "object" ||
				typeof sm.provider !== "string" ||
				!sm.provider.trim() ||
				typeof sm.entry !== "string" ||
				!sm.entry.trim()
			) {
				delete next[key];
			} else {
				next[key] = { provider: sm.provider.trim(), entry: sm.entry.trim() };
			}
		}
	}
	// 挂载书：lorebooks 数组优先；兼容旧单本 lorebook
	const paths = mountedLorebookPaths(next as unknown as RpConfig);
	Object.assign(next, setMountedLorebooks(next as unknown as RpConfig, paths));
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
interface ActiveCardContext {
	isV3: boolean;
	ws: WorkspaceInfo | null;
	cardDir: string;
	cardName: string;
	readCard: () => CharacterCard;
}

function resolveActiveCardContext(cwd: string, config: RpConfig): ActiveCardContext | null {
	const ws = resolveWorkspace(cwd, config.workspace || config.card);
	if (ws) {
		return {
			isV3: true,
			ws,
			cardDir: ws.dir,
			cardName: ws.meta.name || ws.card.name || ws.id,
			readCard: () => readWorkspaceCardData(ws.dir).card,
		};
	}
	if (!config.card) return null;
	const cardAbs = resolvePath(cwd, config.card);
	return {
		isV3: false,
		ws: null,
		cardDir: dirname(cardAbs),
		cardName: config.displayName ?? basename(config.card).replace(/\.(png|json)$/i, ""),
		readCard: () => loadCardFile(cardAbs),
	};
}

function loadMergedLoreWithSource(
	cwd: string,
	config: RpConfig,
): {
	entries: LorebookEntry[];
	sourceOf: (e: LorebookEntry) => LoreSource;
	cardName: string;
	paths: string[];
} {
	const ctx = resolveActiveCardContext(cwd, config);
	if (ctx?.isV3 && ctx.ws) {
		const data = readWorkspaceCardData(ctx.ws.dir);
		const entries = applyDisabledLore(data.loreEntries, config.disabledLore);
		return { entries, sourceOf: () => "file", cardName: data.card.name, paths: [] };
	}
	const card = ctx ? ctx.readCard() : loadCardFile(resolvePath(cwd, config.card));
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
	if (!resolveWorkspace(cwd, cardRel)) {
		const base = cardRel.includes("/") ? cardRel.slice(0, cardRel.lastIndexOf("/")) : ".";
		const abs = resolvePath(cwd, base);
		if (!isV3WorkspaceRoot(abs) && !specs.some((s) => s.abs === abs)) specs.push({ abs, relBase: base });
	}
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

/** 缓存最近一次已同步到 runtime 的 liyuan.agent.json + liyuan-profiles + models.json 磁盘指纹，避免 GET 反复写盘重建 */
const agentConfigSyncCache = new Map<string, string>();
const agentConfigSyncInflight = new Map<string, Promise<{ path: string; exists: boolean; config: LiyuanAgentConfig; seeded: boolean; synced: boolean }>>();

function agentConfigDiskSig(cwd: string, agentDir: string): string {
	const statBrief = (p: string): string => {
		try {
			const s = statSync(p);
			return `${Math.trunc(s.mtimeMs)}:${s.size}`;
		} catch {
			return "-";
		}
	};
	const agentPath = loadAgentConfig(cwd).path;
	const modelsPath = join(agentDir, "models.json");
	const profDir = join(cwd, "liyuan-profiles");
	let profSig = "-";
	try {
		if (existsSync(profDir)) {
			const names = readdirSync(profDir).filter((f) => f.endsWith(".json")).sort();
			profSig = names.map((n) => `${n}@${statBrief(join(profDir, n))}`).join(",");
		}
	} catch {
		profSig = "err";
	}
	return `${statBrief(agentPath)}|${statBrief(modelsPath)}|${profSig}`;
}

async function loadOrSeedAgentConfig(
	host: RestHost,
): Promise<{ path: string; exists: boolean; config: LiyuanAgentConfig; seeded: boolean; synced: boolean }> {
	const cacheKey = `${host.cwd}::${host.agentDir()}`;
	const curSig = agentConfigDiskSig(host.cwd, host.agentDir());
	const loadedFast = loadAgentConfig(host.cwd);
	if (
		agentConfigSyncCache.get(cacheKey) === curSig &&
		Object.keys(loadedFast.config.providers).length > 0 &&
		existsSync(join(host.agentDir(), "models.json"))
	) {
		return { path: loadedFast.path, exists: true, config: loadedFast.config, seeded: false, synced: false };
	}

	const inflight = agentConfigSyncInflight.get(cacheKey);
	if (inflight) return inflight;

	const task = (async () => {
		// 把历史 liyuan-profiles/*.json 里的所有渠道合并进 liyuan.agent.json，实现多渠道同时在线聚合
		mergeProfilesIntoActiveConfig(host.cwd);

		const loaded = loadAgentConfig(host.cwd);

		// 已有配置：把残留 $ENV 收成配置文件明文（Agent 只读自己的配置文件）
		// 仅在磁盘指纹变动或尚未同步时写 models.json 并刷新 runtime
		if (Object.keys(loaded.config.providers).length > 0) {
			const cfg = loaded.config;
			if (materializeEnvKeysInConfig(cfg)) {
				saveAgentConfig(host.cwd, cfg);
			}
			syncAgentConfigToRuntime(host.cwd, host.agentDir(), cfg);
			await host.refreshModels();
			agentConfigSyncCache.set(cacheKey, agentConfigDiskSig(host.cwd, host.agentDir()));
			return { path: loaded.path, exists: true, config: cfg, seeded: false, synced: true };
		}

		const { current } = host.listModels();
		if (!current) return { ...loaded, seeded: false, synced: false };
		const snap = host.providerSnapshot(current.provider);
		if (!snap || snap.models.length === 0) return { ...loaded, seeded: false, synced: false };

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
		agentConfigSyncCache.set(cacheKey, agentConfigDiskSig(host.cwd, host.agentDir()));
		return { path: loaded.path, exists: true, config, seeded: true, synced: true };
	})().finally(() => {
		agentConfigSyncInflight.delete(cacheKey);
	});
	agentConfigSyncInflight.set(cacheKey, task);
	return task;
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
	agentConfigSyncCache.set(`${host.cwd}::${host.agentDir()}`, agentConfigDiskSig(host.cwd, host.agentDir()));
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
	if (think && after.thinkingLevel !== think) {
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

// ---------- 历史遗留（预设）条目轻量清理 ----------

export interface PresetSyncResult {
	/** none=无残留；stripped=已剥净 */
	state: "none" | "stripped";
}

/** 两份文件的旧（预设）条目剥离：产物相同不写；剥空了就删文件 */
function stripLegacyPresetEntriesInFile(path: string): { changed: boolean } {
	if (!existsSync(path)) return { changed: false };
	const raw = readFileSync(path, "utf8");
	const stripped = stripEntriesWhere(raw, (e) => e.source?.kind === "preset");
	const next = stripped.trim() ? `${stripped.trim()}\n` : "";
	if (next === raw) return { changed: false };
	if (!next) {
		unlinkSync(path);
		return { changed: true };
	}
	writeFileSync(path, next, "utf8");
	return { changed: true };
}

/**
 * V3 原生预设已收口到工作区独立 `preset/` 集合包，彻底停用旧酒馆预设运行时装载与转译。
 * 本函数仅保留历史清理：V3 工作区幂等去投影；旧单文件卡剥除残留 `（预设）` 寄生条目。
 */
export async function syncPresetTranslation(
	cwd: string,
	_deps?: unknown,
	_opts: { reprocess?: boolean } = {},
): Promise<PresetSyncResult> {
	const config = loadConfig(cwd);
	const ctx = resolveActiveCardContext(cwd, config);
	if (!ctx) return { state: "none" };
	if (ctx.isV3) {
		ensureV3AgentsSanitized(ctx.cardDir);
		return { state: "none" };
	}
	const a = stripLegacyPresetEntriesInFile(cardRulesPath(ctx.cardDir));
	const b = stripLegacyPresetEntriesInFile(cardAgentsPath(ctx.cardDir));
	return { state: a.changed || b.changed ? "stripped" : "none" };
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
	const ctx = resolveActiveCardContext(cwd, config);
	// V3 工作区世界书直读 lore/**/*.md，彻底取消 AGENTS.md 世界书镜像
	if (!ctx || ctx.isV3) return { state: "none", entries: 0 };
	const agentsAbs = cardAgentsPath(ctx.cardDir);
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

/** 配置刷新时的卡文件对账：旧卡迁移净化 + 非 V3 世界书镜像 */
export async function syncCardFiles(
	cwd: string,
	deps: unknown = { runSideText: async () => ({ error: "no-side-model" }) },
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

function projectPersonaToConfig(cwd: string, p: Persona, clearWsOverride = false): void {
	const config = loadConfig(cwd) as unknown as Record<string, unknown>;
	config.userName = p.name;
	config.userPersona = p.persona;
	writeJsonWithBackup(configPath(cwd), config);
	if (clearWsOverride) {
		const wsRef = (typeof config.workspace === "string" && config.workspace) || (typeof config.card === "string" ? config.card : "");
		const curWs = wsRef ? resolveWorkspace(cwd, wsRef) : null;
		if (curWs && (curWs.meta.userName !== undefined || curWs.meta.userPersona !== undefined)) {
			const nextMeta = { ...curWs.meta };
			delete nextMeta.userName;
			delete nextMeta.userPersona;
			writeWorkspaceMeta(curWs.dir, nextMeta);
		}
	}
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

const ASSET_VAULT_WRITE_RE =
	/^\/api\/(?:cards?(?:\/|$)|lorebooks?(?:\/|$)|personas?(?:\/|$)|(?:stage-)?skills(?:\/|$)|fs\/|assets\/|rules(?:\/|$))/;
const assetVaultTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleAssetVaultSnapshot(cwd: string, urlPath: string): void {
	if (!ASSET_VAULT_WRITE_RE.test(urlPath)) return;
	if (urlPath === "/api/card/switch") return;
	const prev = assetVaultTimers.get(cwd);
	if (prev) clearTimeout(prev);
	const timer = setTimeout(() => {
		assetVaultTimers.delete(cwd);
		try {
			assetVault(cwd).snapshot("api");
		} catch (err) {
			console.error(`[liyuan] 素材快照失败：${err instanceof Error ? err.message : String(err)}`); // i18n-ignore：服务端日志
		}
	}, 150);
	(timer as { unref?: () => void }).unref?.();
	assetVaultTimers.set(cwd, timer);
}

export async function handleApiRequest(req: IncomingMessage, res: ServerResponse, host: RestHost): Promise<boolean> {
	const handled = await routeApiRequest(req, res, host);
	// 经 API 的受保护资产写/删成功之后异步防抖补一次快照：失败请求（>=400）不触发全盘扫描
	if (handled && req.method !== "GET" && req.method !== "HEAD" && res.statusCode < 400) {
		const urlPath = (req.url ?? "/").split("?")[0];
		scheduleAssetVaultSnapshot(host.cwd, urlPath);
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
		if (await handleWorkspaceRestRoute(req, res, host, route, query, refuseWhileStreaming)) {
			return true;
		}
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
				const rawScope = (query.get("scope") ?? "").trim();
				const scope = rawScope === "all" || rawScope === "card" || rawScope === "story" ? rawScope : undefined;
				sendJson(res, 200, host.storyDiff(id, scope));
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

			// ---- 台上写作 skill 库（skills/<目录>/SKILL.md）：编辑器 CRUD 与引擎读同一份文件，
			// 保存后下一拍装载即生效（loadStageMaterials 每拍现读）。
			case "GET /api/stage-skills": {
				sendJson(res, 200, {
					defaultScope: stageSkillRoot(host.cwd) === stageSkillRoot(host.cwd, "global") ? "global" : "card",
					skills: scanSkillFiles(host.cwd, true, "all").map((s) => {
						const refFiles = s.root && s.dir ? listSkillReferenceFiles(join(s.root, s.dir)) : [];
						const dir = s.dir ?? s.name;
						return {
							dir,
							scope: s.scope,
							shadowed: s.shadowed,
							...(s.shadowedBy ? { shadowedBy: s.shadowedBy } : {}),
							name: s.name,
							description: s.description,
							chars: s.body.length,
							enabledChars: renderSkillBodyForModel(s.body).length,
							hasBuiltinDefault: hasBuiltinSkillDefault(dir),
							body: s.body,
							disabled: s.disableModelInvocation === true,
							...(s.mode ? { mode: s.mode } : {}),
							...(s.guard ? { guard: s.guard } : {}),
							...(refFiles.length > 0 ? { referenceFiles: refFiles } : {}),
						};
					}),
				});
				return true;
			}
			case "POST /api/stage-skills": {
				const body = JSON.parse(await readBody(req)) as {
					dir?: string;
					reset?: boolean;
					name?: string;
					description?: string;
					body?: string;
					disabled?: boolean;
					mode?: unknown;
					guard?: unknown;
					references?: unknown;
					scope?: "global" | "card";
				};
				if (body.scope !== undefined && body.scope !== "global" && body.scope !== "card") throw new Error(t("scope 须为 global 或 card。"));
				if (body.reset === true) {
					const r = resetStageSkillToBuiltin(host.cwd, body.dir ?? "", body.scope);
					sendJson(res, 200, { ok: true, dir: r.dir, reset: true, note: t("下一拍装载即生效（引擎每拍现读 skills/）") });
					return true;
				}
				let mode: StageSkillMode | null | undefined;
				if (body.mode !== undefined) {
					if (body.mode === null || body.mode === "" || body.mode === "all") mode = null;
					else if (body.mode === "roleplay" || body.mode === "agent" || body.mode === "authoring") mode = body.mode;
					else throw new Error(t("mode 须为 roleplay、agent 或留空"));
				}
				let guard: StageSkillGuard | null | undefined;
				if (body.guard !== undefined) {
					if (body.guard === null || body.guard === "" || body.guard === "none") guard = null;
					else if (body.guard === "new-story" || body.guard === "rp-beat") guard = body.guard;
					else throw new Error(t("guard 须为 new-story、rp-beat 或留空"));
				}
				let references: SkillReferencesPatch | undefined;
				if (body.references && typeof body.references === "object" && !Array.isArray(body.references)) {
					const patch: SkillReferencesPatch = {};
					for (const [k, v] of Object.entries(body.references as Record<string, unknown>)) {
						if (v === null || typeof v === "string") patch[k] = v;
					}
					if (Object.keys(patch).length > 0) references = patch;
				}
				const r = saveStageSkill(host.cwd, {
					dir: typeof body.dir === "string" && body.dir.trim() ? body.dir : undefined,
					name: body.name ?? "",
					description: body.description ?? "",
					body: body.body ?? "",
					scope: body.scope,
					...(typeof body.disabled === "boolean" ? { disabled: body.disabled } : {}),
					...(mode !== undefined ? { mode } : {}),
					...(guard !== undefined ? { guard } : {}),
					...(references ? { references } : {}),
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
			// 导出子项目：整个子项目目录打成 zip 下载（兼容未迁移 V2 老存档）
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
			// ---- 真实文件管理器接口（uploads 活跃，card/chat 兼容旧存档） ----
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
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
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
			case "GET /api/fs/json-query": {
				const scopeKind = (query.get("scope") ?? "chat").trim();
				const cardParam = (query.get("card") ?? "").trim();
				const chatIdParam = (query.get("chatId") ?? host.currentChatId() ?? "").trim();
				const relPath = (query.get("path") ?? "").trim();
				if (!relPath) throw new Error(t("缺少文件路径"));
				let scope: FsScope;
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const resolved = resolveFsScopeTarget(host.cwd, scope, relPath);
				if (!existsSync(resolved.targetAbs) || !statSync(resolved.targetAbs).isFile()) {
					sendJson(res, 404, { error: t("文件不存在") });
					return true;
				}
				const payload = executeJsonQueryParams(resolved.targetAbs, query);
				sendJson(res, 200, { ...payload, relPath: resolved.relPath });
				return true;
			}
			case "GET /api/fs/preset-compile": {
				const scopeKind = (query.get("scope") ?? "chat").trim();
				const cardParam = (query.get("card") ?? "").trim();
				const chatIdParam = (query.get("chatId") ?? host.currentChatId() ?? "").trim();
				const relPath = (query.get("path") ?? "").trim();
				if (!relPath) throw new Error(t("缺少文件路径"));
				let scope: FsScope;
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const resolved = resolveFsScopeTarget(host.cwd, scope, relPath);
				if (!existsSync(resolved.targetAbs) || !statSync(resolved.targetAbs).isFile()) {
					sendJson(res, 404, { error: t("文件不存在") });
					return true;
				}
				const blockId = (query.get("blockId") ?? "").trim() || undefined;
				const payload = await compileStPresetFile(resolved.targetAbs, resolved.relPath, { blockId });
				sendJson(res, 200, payload);
				return true;
			}
			case "PUT /api/fs/preset-toggles": {
				const body = JSON.parse(await readBody(req)) as {
					scope?: string;
					card?: string;
					chatId?: string;
					path?: string;
					blocks?: Array<{ id: string; enabled: boolean }>;
				};
				const scopeKind = (body.scope ?? query.get("scope") ?? "chat").trim();
				const cardParam = (body.card ?? query.get("card") ?? "").trim();
				const chatIdParam = (body.chatId ?? query.get("chatId") ?? host.currentChatId() ?? "").trim();
				const relPath = (body.path ?? "").trim().replace(/\\/g, "/");
				if (!relPath) throw new Error(t("缺少文件路径"));
				let scope: FsScope;
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
				if (scopeKind === "uploads") {
					scope = { kind: "uploads" };
				} else {
					const curSpace = resolveCardSpace(host.cwd, cardParam ? (cardParam.startsWith("cards/") ? cardParam : `cards/${cardParam}`) : loadConfig(host.cwd).card);
					if (!curSpace) throw new Error(t("角色卡不存在"));
					scope = scopeKind === "card" ? { kind: "card", card: curSpace.folder } : { kind: "chat", card: curSpace.folder, chatId: chatIdParam };
				}
				const resolved = resolveFsScopeTarget(host.cwd, scope, relPath);
				if (!existsSync(resolved.targetAbs) || !statSync(resolved.targetAbs).isFile()) {
					sendJson(res, 404, { error: t("文件不存在") });
					return true;
				}
				const payload = await patchStPresetFileToggles(host.cwd, resolved.targetAbs, resolved.relPath, Array.isArray(body.blocks) ? body.blocks : []);
				sendJson(res, 200, payload);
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
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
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
						(written.relPath === "卡.json" || // i18n-ignore：磁盘固定文件名
							written.relPath === "补充设定集.json")) || // i18n-ignore：磁盘固定文件名
					(isActiveChat && written.relPath === "前情提要.md") // i18n-ignore：磁盘固定文件名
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
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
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
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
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
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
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
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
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
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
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
						const rs = createReadStream(resolved.targetAbs, { start, end });
						rs.on("error", () => { if (!res.writableEnded) res.end(); });
						res.on("close", () => { if (!rs.destroyed) rs.destroy(); });
						rs.pipe(res);
						return true;
					}
				}
				res.writeHead(200, {
					"content-type": mime,
					"accept-ranges": "bytes",
					"content-length": String(total),
					"cache-control": "no-cache",
				});
				const rs = createReadStream(resolved.targetAbs);
				rs.on("error", () => { if (!res.writableEnded) res.end(); });
				res.on("close", () => { if (!rs.destroyed) rs.destroy(); });
				rs.pipe(res);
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
				if (scopeKind === "workspace" || scopeKind === "library") {
					throw new Error(t("V3 工作区/素材库写操作请通过 URL 查询参数传 ?scope=workspace 或 ?scope=library"));
				}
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

			// ---- 角色卡/工作区立绘读取 ----
			case "GET /api/cards/image": {
				const wsParam = (query.get("workspace") ?? "").trim();
				const p = query.get("path") ?? "";
				// V3 工作区封面快通：支持 ?workspace=<id> 或 ?path=cards/<id>
				const wsHit = wsParam ? resolveWorkspace(host.cwd, wsParam) : p && !/\.(?:png|json)$/i.test(p) ? resolveWorkspace(host.cwd, p) : null;
				if (wsHit) {
					if (!existsSync(wsHit.paths.coverFile)) {
						sendJson(res, 404, { error: t("该卡没有立绘（PNG 卡或已设侧挂封面才有）") });
						return true;
					}
					const img = wsHit.paths.coverFile;
					let mtime = 0;
					try { mtime = statSync(img).mtimeMs; } catch { /* ignore */ }
					const etag = `"${mtime.toString(16)}"`;
					const inm = (req.headers["if-none-match"] ?? "").replace(/^W\//, "").trim();
					if (inm === etag) {
						res.writeHead(304, { etag, "cache-control": "no-cache" });
						res.end();
						return true;
					}
					res.writeHead(200, { "content-type": "image/png", "cache-control": "no-cache", etag });
					res.end(readFileSync(img));
					return true;
				}
				// 快通校验：卡片位于 cards/ 或 assets/cards/ 下且无路径逃逸时直接放行，避免每张缩略图扫两次全卡库
				let abs = "";
				if (p && /\.(?:png|json)$/i.test(p)) {
					const cand = resolvePath(host.cwd, p);
					const roots = [resolvePath(host.cwd, "cards"), resolvePath(host.cwd, "assets/cards")];
					const inSafeDir = roots.some((root) => {
						const rel = relative(root, cand);
						return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
					});
					if (inSafeDir && existsSync(cand)) abs = cand;
				}
				if (!abs) abs = assertLibraryCard(host.cwd, loadConfig(host.cwd), p);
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
				let size = 0;
				try {
					const st = statSync(img);
					mtime = st.mtimeMs;
					size = st.size;
				} catch {
					/* ignore */
				}
				const wantStrip = query.get("strip") === "1" && /\.png$/i.test(img);
				const etag = `"${mtime.toString(16)}${wantStrip ? "-s" : ""}"`;
				// 反代（nginx 等）可能把 ETag 弱化成 W/"…"，剥掉再比，否则条件请求永远不命中
				const inm = (req.headers["if-none-match"] ?? "").replace(/^W\//, "").trim();
				if (inm === etag) {
					res.writeHead(304, { etag, "cache-control": "no-cache" });
					res.end();
					return true;
				}
				let outBuf: Buffer;
				if (wantStrip) {
					// 剥离 chara/ccv3 等动辄数 MB 的内嵌角色数据 chunk 并缓存纯图，大幅降低列表缩略图传输与解码开销
					const cacheDir = join(host.cwd, DIRS.cache, "card-covers");
					const key = createHash("sha1").update(resolve(img)).digest("hex").slice(0, 16);
					const sigFile = join(cacheDir, `${key}.sig`);
					const pngFile = join(cacheDir, `${key}.png`);
					const sig = `${Math.trunc(mtime)}:${size}`;
					let hit: Buffer | null = null;
					try {
						if (existsSync(sigFile) && existsSync(pngFile) && readFileSync(sigFile, "utf8").trim() === sig) {
							hit = readFileSync(pngFile);
						}
					} catch {
						hit = null;
					}
					if (hit) {
						outBuf = hit;
					} else {
						const rawBuf = readFileSync(img);
						try {
							outBuf = stripCardChunksFromPng(rawBuf);
						} catch {
							outBuf = rawBuf;
						}
						try {
							mkdirSync(cacheDir, { recursive: true });
							writeFileSync(pngFile, outBuf);
							writeFileSync(sigFile, sig, "utf8");
						} catch {
							/* 缓存写盘失败不影响响应 */
						}
					}
				} else {
					outBuf = readFileSync(img);
				}
				res.writeHead(200, {
					"content-type": "image/png",
					"cache-control": "no-cache",
					etag,
				});
				res.end(outBuf);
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
				const curWs = resolveWorkspace(host.cwd, config.workspace || config.card);
				const active = personaForCard(store, config.card, curWs?.id, curWs?.meta.legacyCardRef);
				const usage = active?.id
					? ensureAssetUsage(host.cwd, "personas", active.id)
					: loadUsageOrder(host.cwd);
				const legacyLock = curWs?.meta.legacyCardRef
					? (store.byCard[curWs.meta.legacyCardRef] ?? store.byCard[curWs.meta.legacyCardRef.replace(/\//g, "\\")])
					: undefined;
				sendJson(res, 200, {
					personas: store.personas.map((p) => ({
						...p,
						lastUsedAt: usage.personas[p.id] ?? 0,
					})),
					current: store.current,
					lockedForCard: (curWs ? store.byWorkspace?.[curWs.id] : undefined) ?? store.byCard[config.card] ?? legacyLock ?? null,
					activeId: active?.id ?? null,
				});
				return true;
			}
			case "POST /api/personas": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { name?: string; persona?: string };
				if (!body.name?.trim()) throw new Error(t("缺少名字"));
				const store = loadPersonas(host.cwd);
				const r = createPersona(store, { name: body.name, persona: body.persona });
				// 第一个 persona 自动成为全局默认并同步投影进 config，避免首次新建后仍为空人设
				const becameDefault = r.store.current === null;
				const nextStore = becameDefault ? { ...r.store, current: r.id } : r.store;
				savePersonas(host.cwd, nextStore);
				recordAssetUsage(host.cwd, "personas", r.id);
				if (becameDefault) {
					const created = findPersona(nextStore, r.id);
					if (created) {
						projectPersonaToConfig(host.cwd, created, true);
						await host.softRefreshConfig({ syncPreset: false });
					}
				}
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
				// 改的是当前生效身份 → 投影进 config 并清掉工作区残留覆盖
				const config = loadConfig(host.cwd);
				const curWs = resolveWorkspace(host.cwd, config.workspace || config.card);
				const active = personaForCard(next, config.card, curWs?.id, curWs?.meta.legacyCardRef);
				if (active?.id === body.id) {
					projectPersonaToConfig(host.cwd, active, true);
					await host.softRefreshConfig({ syncPreset: false });
				}
				sendJson(res, 200, { ok: true });
				return true;
			}
			case "DELETE /api/personas": {
				if (refuseWhileStreaming()) return true;
				const id = query.get("id") ?? "";
				const store = loadPersonas(host.cwd);
				if (!findPersona(store, id)) throw new Error(t("身份不存在"));
				if (store.personas.length <= 1) throw new Error(t("至少保留一个身份"));
				const config = loadConfig(host.cwd);
				const curWs = resolveWorkspace(host.cwd, config.workspace || config.card);
				const wasActive = personaForCard(store, config.card, curWs?.id, curWs?.meta.legacyCardRef)?.id === id;
				let nextStore = deletePersona(host.cwd, store, id);
				if (!nextStore.current && nextStore.personas.length > 0) {
					nextStore = { ...nextStore, current: nextStore.personas[0]!.id };
				}
				savePersonas(host.cwd, nextStore);
				removeAssetUsage(host.cwd, "personas", id);
				if (wasActive) {
					const fallback = personaForCard(nextStore, config.card, curWs?.id, curWs?.meta.legacyCardRef) ?? nextStore.personas[0];
					if (fallback) {
						recordAssetUsage(host.cwd, "personas", fallback.id);
						projectPersonaToConfig(host.cwd, fallback, true);
						await host.softRefreshConfig({ syncPreset: false });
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
				const curWs = resolveWorkspace(host.cwd, config.workspace || config.card);
				const byCard = { ...store.byCard };
				const byWorkspace = { ...(store.byWorkspace ?? {}) };
				if (body.lockToCard === true) {
					if (curWs) byWorkspace[curWs.id] = p.id;
					else byCard[config.card] = p.id;
					savePersonas(host.cwd, { ...store, byCard, byWorkspace });
					recordAssetUsage(host.cwd, "personas", p.id);
					projectPersonaToConfig(host.cwd, p, true);
					await host.softRefreshConfig({ syncPreset: false });
					host.notify("info", t("已将「{name}」锁定到当前角色卡", { name: p.name }));
				} else if (body.lockToCard === false) {
					if (curWs) delete byWorkspace[curWs.id];
					delete byCard[config.card];
					if (curWs?.meta.legacyCardRef) {
						delete byCard[curWs.meta.legacyCardRef];
						delete byCard[curWs.meta.legacyCardRef.replace(/\//g, "\\")];
					}
					const nextStore = { ...store, byCard, byWorkspace };
					savePersonas(host.cwd, nextStore);
					const fallback = personaForCard(nextStore, config.card, curWs?.id, curWs?.meta.legacyCardRef) ?? findPersona(nextStore, nextStore.current) ?? p;
					projectPersonaToConfig(host.cwd, fallback, true);
					await host.softRefreshConfig({ syncPreset: false });
					host.notify("info", t("已解除本卡锁定，恢复全局默认「{name}」", { name: fallback.name }));
				} else {
					if (curWs && byWorkspace[curWs.id] && byWorkspace[curWs.id] !== p.id) delete byWorkspace[curWs.id];
					if (byCard[config.card] && byCard[config.card] !== p.id) delete byCard[config.card];
					if (curWs?.meta.legacyCardRef) {
						const lref = curWs.meta.legacyCardRef;
						if (byCard[lref] && byCard[lref] !== p.id) delete byCard[lref];
						const lwin = lref.replace(/\//g, "\\");
						if (byCard[lwin] && byCard[lwin] !== p.id) delete byCard[lwin];
					}
					savePersonas(host.cwd, { ...store, current: p.id, byCard, byWorkspace });
					recordAssetUsage(host.cwd, "personas", p.id);
					projectPersonaToConfig(host.cwd, p, true);
					await host.softRefreshConfig({ syncPreset: false });
					host.notify("info", t("已切换身份：{name}", { name: p.name }));
				}
				sendJson(res, 200, { ok: true });
				return true;
			}
			/** 上传裁剪后的头像（raw PNG/JPEG 字节，ST 式方形头像由前端裁完再传） */
			case "POST /api/personas/avatar": {
				const id = (query.get("id") ?? "").trim();
				if (!id) throw new Error(t("缺少 id"));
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
				const avatarRel = findPersona(loadPersonas(host.cwd), id)?.avatar;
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
				const store = loadPersonas(host.cwd);
				if (!findPersona(store, id)) throw new Error(t("身份不存在"));
				const next = clearPersonaAvatar(host.cwd, store, id);
				savePersonas(host.cwd, next);
				sendJson(res, 200, { ok: true });
				return true;
			}

			// ---- 全局系统提示词（启动前加载 3 槽 + 动笔写正文 2 槽：SYSTEM / APPEND_SYSTEM / AGENT_APPEND_SYSTEM / RP_WRITER / AGENT_WRITER） ----
			case "GET /api/rules": {
				const readGlobalSlot = (p: string, shippedName: ShippedSlotName, fallbackOnEmpty = false): string =>
					readLocalizedGlobalSlot(p, shippedName, { fallbackToShipped: true, fallbackOnEmpty });
				sendJson(res, 200, {
					global: { content: readGlobalSlot(globalRulesPath(), "APPEND_SYSTEM.md"), path: globalRulesPath() },
					agent: { content: readGlobalSlot(agentRulesPath(), "AGENT_APPEND_SYSTEM.md"), path: agentRulesPath() },
					system: { content: readGlobalSlot(systemPromptPath(), "SYSTEM.md", true), path: systemPromptPath() },
					rpWriter: { content: readGlobalSlot(rpWriterRulesPath(), "RP_WRITER.md"), path: rpWriterRulesPath() },
					agentWriter: { content: readGlobalSlot(agentWriterRulesPath(), "AGENT_WRITER.md"), path: agentWriterRulesPath() },
				});
				return true;
			}
			case "PUT /api/rules": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { scope?: string; content?: string; reset?: boolean };
				let abs: string;
				let shippedName: ShippedSlotName;
				if (body.scope === "system") {
					abs = systemPromptPath();
					shippedName = "SYSTEM.md";
					mkdirSync(rulesAgentDir(), { recursive: true });
				} else if (body.scope === "global") {
					abs = globalRulesPath();
					shippedName = "APPEND_SYSTEM.md";
					mkdirSync(rulesAgentDir(), { recursive: true });
				} else if (body.scope === "agent") {
					abs = agentRulesPath();
					shippedName = "AGENT_APPEND_SYSTEM.md";
					mkdirSync(rulesAgentDir(), { recursive: true });
				} else if (body.scope === "rpWriter") {
					abs = rpWriterRulesPath();
					shippedName = "RP_WRITER.md";
					mkdirSync(rulesAgentDir(), { recursive: true });
				} else if (body.scope === "agentWriter") {
					abs = agentWriterRulesPath();
					shippedName = "AGENT_WRITER.md";
					mkdirSync(rulesAgentDir(), { recursive: true });
				} else {
					throw new Error(t("scope 必须是 system、global、agent、rpWriter 或 agentWriter"));
				}
				const nextContent = body.reset ? shippedSlotPrompt(shippedName) : body.content;
				if (typeof nextContent !== "string") throw new Error(t("缺少 content"));
				writeFileSync(abs, nextContent, "utf8");
				await host.softRefreshConfig({ syncPreset: false });
				sendJson(res, 200, { ok: true, path: abs, chars: nextContent.length });
				return true;
			}
			// ---- 三板块提示词预设方案（初始化 / 切换预设 / 自定义名保存 / 删除） ----
			case "GET /api/prompt-presets": {
				const rawMode = query.get("mode")?.trim();
				const mode: PromptPresetMode | undefined =
					rawMode === "roleplay" || rawMode === "agent" ? rawMode : undefined;
				sendJson(res, 200, { presets: listPromptPresets(mode) });
				return true;
			}
			case "POST /api/prompt-presets": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { name?: string; mode?: string; id?: string };
				if (body.mode !== "roleplay" && body.mode !== "agent") {
					throw new Error(t("mode 必须是 roleplay 或 agent"));
				}
				const name = typeof body.name === "string" ? body.name.trim() : "";
				if (!name) throw new Error(t("请填写预设名称"));
				const result = savePromptPreset(host.cwd, {
					name,
					mode: body.mode,
					...(typeof body.id === "string" && body.id.trim() ? { id: body.id.trim() } : {}),
				});
				sendJson(res, 200, { ok: true, ...result });
				return true;
			}
			case "POST /api/prompt-presets/apply": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { id?: string };
				const id = typeof body.id === "string" ? body.id.trim() : "";
				if (!id) throw new Error(t("缺少预设 id"));
				const result = applyPromptPreset(host.cwd, id);
				await host.softRefreshConfig({ syncPreset: false });
				sendJson(res, 200, { ok: true, ...result });
				return true;
			}
			case "POST /api/prompt-presets/reset": {
				if (refuseWhileStreaming()) return true;
				const body = JSON.parse(await readBody(req)) as { mode?: string };
				if (body.mode !== "roleplay" && body.mode !== "agent") {
					throw new Error(t("mode 必须是 roleplay 或 agent"));
				}
				const result = resetPromptModeToDefault(host.cwd, body.mode);
				await host.softRefreshConfig({ syncPreset: false });
				sendJson(res, 200, { ok: true, ...result });
				return true;
			}
			case "DELETE /api/prompt-presets": {
				if (refuseWhileStreaming()) return true;
				const id = query.get("id")?.trim() ?? "";
				if (!id) throw new Error(t("缺少预设 id"));
				const deleted = deletePromptPreset(id);
				if (!deleted) throw new Error(t("未找到指定预设"));
				sendJson(res, 200, { ok: true, id });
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

			// 页面回报截图：PNG 的 base64
			case "POST /api/screenshot/report": {
				const body = JSON.parse(await readBody(req)) as Partial<ScreenshotReport>;
				if (typeof body.id !== "string" || typeof body.png !== "string") throw new Error(t("截图回报格式不对"));
				sendJson(res, 200, { accepted: host.settleScreenshot({ id: body.id, png: body.png, width: Number(body.width) || 0, height: Number(body.height) || 0, ...(typeof body.note === "string" ? { note: body.note.slice(0, 200) } : {}) }) });
				return true;
			}

			// ---- 模型 ----
			case "GET /api/models": {
				// 仅在磁盘配置变更或首次加载时同步 models.json 并重绑当前模型；常规读取零写盘
				const resLoad = await loadOrSeedAgentConfig(host);
				if (resLoad.synced) await rebindCurrentModel(host, resLoad.config);
				const modelError = host.modelConfigError?.();
				sendJson(res, 200, { ...host.listModels(), ...(modelError ? { modelError } : {}) });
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
				const { path, exists, config, seeded, synced } = await loadOrSeedAgentConfig(host);
				if (synced) await rebindCurrentModel(host, config);
				if (seeded) host.notify("info", t("已将当前使用中的渠道收编进梨园 Agent 配置"));
				const modelError = host.modelConfigError?.();
				sendJson(res, 200, {
					path,
					exists: exists || seeded,
					config,
					text: `${JSON.stringify(config, null, "\t")}\n`,
					seeded,
					profiles: listProfiles(host.cwd),
					...(modelError ? { modelError } : {}),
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
				await rebindCurrentModel(host, config);
				const modelError = host.modelConfigError?.();
				if (modelError) {
					host.notify("warning", t("配置已保存，但运行时模型校验异常：{err}", { err: modelError.slice(0, 200) }));
				} else {
					host.notify("info", t("当前 Agent 配置已保存"));
				}
				sendJson(res, 200, {
					ok: true,
					path: loadAgentConfig(host.cwd).path,
					config,
					text: `${JSON.stringify(config, null, "\t")}\n`,
					current: host.listModels().current,
					...(modelError ? { modelError } : {}),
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
				sendJson(res, 200, { config: cfg });
				return true;
			}
			case "PUT /api/config": {
				const patch = JSON.parse(await readBody(req)) as Record<string, unknown>;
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
				if (!uiOnly) {
					const touchesLore = "lorebook" in patch || "lorebooks" in patch || "disabledLore" in patch;
					await host.softRefreshConfig({ syncPreset: touchesLore });
				}
				sendJson(res, 200, { config: next });
				return true;
			}

			// ---- 角色卡 ----
			case "GET /api/card": {
				const config = loadConfig(host.cwd);
				const reqPath = query.get("path");
				const wsHit = resolveWorkspace(host.cwd, reqPath || config.workspace || config.card);
				if (wsHit) {
					const wsData = readWorkspaceCardData(wsHit.dir);
					const card = wsData.card;
					const isCurrent = !reqPath || reqPath === `cards/${wsHit.id}` || reqPath === wsHit.id;
					sendJson(res, 200, {
						path: `cards/${wsHit.id}`,
						isCurrent,
						hasCover: wsHit.hasCover,
						displayName: isCurrent ? (wsHit.meta.name || null) : null,
						greetingIndex: wsHit.meta.greetingIndex ?? 0,
						name: card.name,
						description: card.description,
						personality: card.personality,
						scenario: card.scenario,
						creatorNotes: card.creatorNotes,
						tags: card.tags,
						embeddedLoreCount: wsData.loreEntries.length,
						greetings: [card.firstMes, ...card.alternateGreetings].map((text, index) => ({
							index,
							label: index === 0 ? t("默认开场白") : t("备选 {n}", { n: index }),
							text,
						})),
					});
					return true;
				}
				const target = resolveTargetCard(host.cwd, config, reqPath);
				if (!existsSync(target.abs)) {
					sendJson(res, 200, {
						path: target.rel,
						isCurrent: target.isCurrent,
						hasCover: false,
						displayName: null,
						greetingIndex: 0,
						name: "",
						description: "",
						personality: "",
						scenario: "",
						creatorNotes: "",
						tags: [],
						embeddedLoreCount: 0,
						greetings: [],
					});
					return true;
				}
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
				let cleaned = false;
				const cleanup = () => {
					if (cleaned) return;
					cleaned = true;
					try {
						rmSync(outPath, { force: true });
					} catch {
						/* 清理临时导出失败无碍 */
					}
				};
				res.writeHead(200, {
					"content-type": "application/zip",
					"content-disposition": `attachment; filename="${name}"`,
				});
				const stream = createReadStream(outPath);
				stream.on("error", () => {
					cleanup();
					if (!res.writableEnded) res.end();
				});
				res.once("close", cleanup);
				res.once("finish", cleanup);
				stream.pipe(res);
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

			default:
				sendJson(res, 404, { error: t("未知接口：{route}", { route }) });
				return true;
		}
	} catch (err) {
		if (!res.headersSent) {
			const msg = err instanceof Error ? err.message : String(err);
			const code =
				(err as { code?: string })?.code === "ENOENT"
					? 404
					: /过大|too large|body size/i.test(msg)
						? 413
						: 400;
			sendJson(res, code, { error: msg });
		} else if (!res.writableEnded) {
			res.end();
		}
		return true;
	}
}

