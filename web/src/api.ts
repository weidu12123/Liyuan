/**
 * REST 客户端（server/rest.ts 的前端镜像）：面板 CRUD 走 /api/*，流内容走 WS。
 *
 * GET 内存缓存 + 同步 peek：预取/再次打开面板可首帧直接有数据（对齐 ST「不闪读取中」）。
 * 写操作按路径前缀失效，避免一次 POST 清空全部缓存。
 */

import { t } from "./i18n/index.ts";

/** GET 响应缓存（完整 path 含 query → 数据） */
const getCache = new Map<string, { at: number; data: unknown }>();
/** 同一 path 并发合并 */
const getInflight = new Map<string, Promise<unknown>>();
const GET_TTL_MS = 180_000;

export function apiGetCacheClear(prefix?: string): void {
	if (!prefix) {
		getCache.clear();
		return;
	}
	for (const k of [...getCache.keys()]) {
		if (k === prefix || k.startsWith(prefix)) getCache.delete(k);
	}
}

/** 同步读缓存（usePanelData 首帧水合用；过期返回 null） */
export function apiGetPeek<T>(path: string): T | null {
	const hit = getCache.get(path);
	if (!hit) return null;
	if (Date.now() - hit.at >= GET_TTL_MS) return null;
	return hit.data as T;
}

/** 写接口路径 → 需要失效的 GET 前缀（精细化，避免牵连无关面板） */
function invalidateAfterWrite(writePath: string): void {
	const p = writePath.split("?")[0];
	// 更具体的规则须排在前面（先匹配先清；stop=true 表示不再落入后续宽泛规则）
	const rules: Array<{ test: RegExp; prefixes: string[]; clearAll?: boolean; stop?: boolean }> = [
		// V3 工作区切换/增删/打包/回滚
		{
			test: /^\/api\/workspaces\/switch$/,
			prefixes: [
				"/api/workspaces",
				"/api/workspace",
				"/api/card",
				"/api/cardfront",
				"/api/rules",
				"/api/personas",
				"/api/config",
				"/api/fs",
				"/api/memory",
				"/api/worldline",
				"/api/story",
				"/api/stage-skills",
				"/api/mcp",
				"/api/sessions",
			],
			stop: true,
		},
		{
			test: /^\/api\/workspaces?/,
			prefixes: [
				"/api/workspaces",
				"/api/workspace",
				"/api/library",
				"/api/card",
				"/api/cardfront",
				"/api/rules",
				"/api/fs",
				"/api/config",
				"/api/story",
				"/api/memory",
				"/api/stage-skills",
				"/api/mcp",
				"/api/worldline",
				"/api/sessions",
			],
			stop: true,
		},
		{
			test: /^\/api\/library\//,
			prefixes: ["/api/library", "/api/workspaces", "/api/workspace", "/api/card", "/api/fs", "/api/config"],
			stop: true,
		},
		// 换卡：同时影响记忆、世界线、正文、卡技能、MCP 与面板配置
		{
			test: /^\/api\/card\/switch$/,
			prefixes: [
				"/api/card",
				"/api/cardfront",
				"/api/rules",
				"/api/personas",
				"/api/config",
				"/api/fs",
				"/api/memory",
				"/api/worldline",
				"/api/story",
				"/api/stage-skills",
				"/api/mcp",
				"/api/sessions",
			],
			stop: true,
		},
		// 皮肤开关只影响 cardfront 与 config，不误杀其余 10 个前缀
		{ test: /^\/api\/cardfront/, prefixes: ["/api/cardfront", "/api/config"], stop: true },
		// 卡详情/工坊写：包含回收站与保险库
		{
			test: /^\/api\/card\b/,
			prefixes: [
				"/api/card",
				"/api/cardfront",
				"/api/rules",
				"/api/personas",
				"/api/config",
				"/api/fs",
				"/api/assets/trash",
				"/api/assets/vault",
			],
		},
		{ test: /^\/api\/persona/, prefixes: ["/api/personas", "/api/config"] },
		{ test: /^\/api\/mcp/, prefixes: ["/api/mcp"] },
		{ test: /^\/api\/stage-skills/, prefixes: ["/api/stage-skills", "/api/fs"] },
		{ test: /^\/api\/memory/, prefixes: ["/api/memory", "/api/fs"] },
		{ test: /^\/api\/agent-/, prefixes: ["/api/agent-config", "/api/models", "/api/channels"] },
		{ test: /^\/api\/models/, prefixes: ["/api/models", "/api/agent-config", "/api/channels"] },
		{ test: /^\/api\/channels/, prefixes: ["/api/models", "/api/agent-config", "/api/channels"] },
		{ test: /^\/api\/auth/, prefixes: ["/api/auth", "/api/models", "/api/agent-config"] },
		{
			test: /^\/api\/config/,
			prefixes: ["/api/config", "/api/commands", "/api/rules", "/api/cardfront"],
		},
		{ test: /^\/api\/sessions/, prefixes: ["/api/sessions", "/api/fs", "/api/worldline"] },
		{
			test: /^\/api\/global-sessions/,
			prefixes: ["/api/global-sessions", "/api/sessions", "/api/workspaces", "/api/card", "/api/cardfront", "/api/memory", "/api/story"],
		},
		{ test: /^\/api\/worldline/, prefixes: ["/api/worldline", "/api/sessions"] },
		{ test: /^\/api\/story/, prefixes: ["/api/story", "/api/fs"] },
		{ test: /^\/api\/fs/, prefixes: ["/api/fs", "/api/workspaces", "/api/workspace", "/api/cardfront", "/api/card", "/api/uploads", "/api/story", "/api/rules", "/api/stage-skills"] },
		{ test: /^\/api\/assets\//, prefixes: ["/api/assets/", "/api/library", "/api/card", "/api/fs"] },
		{ test: /^\/api\/rules/, prefixes: ["/api/rules"] },
		{ test: /^\/api\/prompt-presets/, prefixes: ["/api/prompt-presets", "/api/rules", "/api/stage-skills"] },
		{ test: /^\/api\/bash-denylist/, prefixes: ["/api/bash-denylist"] },
		// 备份导入整库还原：必须清全表缓存；创建备份不改数据，不清缓存
		{ test: /^\/api\/backup\/import$/, prefixes: [], clearAll: true, stop: true },
		{ test: /^\/api\/backup/, prefixes: [], stop: true },
		// 只走 WS 或无 GET 缓存的写操作：显式登记避免落入全表清空
		{ test: /^\/api\/(?:state|panels|update|tts|greeting|script|access|preview)/, prefixes: [], stop: true },
		{ test: /^\/api\/upload/, prefixes: ["/api/uploads", "/api/fs"] },
	];
	let hit = false;
	for (const r of rules) {
		if (r.test.test(p)) {
			if (r.clearAll) {
				apiGetCacheClear();
				return;
			}
			for (const pref of r.prefixes) apiGetCacheClear(pref);
			hit = true;
			if (r.stop) break;
		}
	}
	// 未识别的写：整表清，保守
	if (!hit) apiGetCacheClear();
}

export async function api<T>(path: string, init?: RequestInit & { skipInvalidate?: boolean }): Promise<T> {
	const { skipInvalidate, ...fetchInit } = init ?? {};
	const method = (fetchInit.method ?? "GET").toUpperCase();
	const res = await fetch(path, {
		headers: { "content-type": "application/json" },
		...fetchInit,
	});
	let data: unknown = null;
	try {
		data = await res.json();
	} catch {
		// 非 JSON
	}
	const err = (data as { error?: string } | null)?.error;
	if (!res.ok || err) throw new Error(err || t("请求失败（HTTP {status}）", { status: res.status }));
	if (!skipInvalidate && method !== "GET" && method !== "HEAD") invalidateAfterWrite(path);
	return data as T;
}

/** 上传二进制（File 直传原始字节，非 multipart）：服务器按 body 原样读（子项目 zip 导入用） */
export async function apiPostFile<T>(path: string, file: Blob): Promise<T> {
	const res = await fetch(path, { method: "POST", body: file });
	let data: unknown = null;
	try {
		data = await res.json();
	} catch {
		// 非 JSON
	}
	const err = (data as { error?: string } | null)?.error;
	if (!res.ok || err) throw new Error(err || t("请求失败（HTTP {status}）", { status: res.status }));
	invalidateAfterWrite(path);
	return data as T;
}

/**
 * 面板重拉期间递增：其内的 apiGet 一律走网络（仍回写缓存供 peek）。
 * 内存缓存只负责「首帧秒开」，不负责「刷新/reload 结果」——否则右上角刷新会假成功。
 */
let panelFetchBypassDepth = 0;

/** @internal 由 usePanelData 包一层；业务代码勿直接调 */
export function runWithPanelFetchBypass<T>(fn: () => Promise<T>): Promise<T> {
	panelFetchBypassDepth += 1;
	let p: Promise<T>;
	try {
		p = fn();
	} catch (err) {
		panelFetchBypassDepth = Math.max(0, panelFetchBypassDepth - 1);
		return Promise.reject(err);
	}
	return p.finally(() => {
		panelFetchBypassDepth = Math.max(0, panelFetchBypassDepth - 1);
	});
}

export async function apiGet<T>(path: string, opts?: { bypassCache?: boolean }): Promise<T> {
	const bypass = !!opts?.bypassCache || panelFetchBypassDepth > 0;
	if (!bypass) {
		const hit = getCache.get(path);
		if (hit && Date.now() - hit.at < GET_TTL_MS) return hit.data as T;
		const inflight = getInflight.get(path);
		if (inflight) return inflight as Promise<T>;
	}
	const p = api<T>(path).then((d) => {
		getCache.set(path, { at: Date.now(), data: d });
		getInflight.delete(path);
		return d;
	});
	if (!bypass) getInflight.set(path, p);
	try {
		return await p;
	} catch (e) {
		getInflight.delete(path);
		throw e;
	}
}

/** 按面板 id 清相关 GET 缓存（手动刷新按钮用，避免 remount 后 peek 仍是旧数据） */
export function apiGetCacheClearForPanel(panelId: string): void {
	const map: Record<string, string[]> = {
		// 角色板块＝卡库 + 用户角色两页签，刷新一次清两边
		roles: ["/api/workspaces", "/api/workspace", "/api/library", "/api/card", "/api/cards", "/api/cardfront", "/api/personas", "/api/config", "/api/fs", "/api/assets/trash", "/api/assets/vault"],
		lorebook: ["/api/library/lorebooks", "/api/workspace", "/api/config", "/api/assets/trash", "/api/assets/vault"],
		persona: ["/api/personas", "/api/config"],
		preset: ["/api/rules", "/api/stage-skills", "/api/prompt-presets"],
		connect: ["/api/models", "/api/agent-config", "/api/channels", "/api/config", "/api/auth"],
		skills: ["/api/stage-skills"],
		mcp: ["/api/mcp"],
		settings: ["/api/config", "/api/memory", "/api/access/status", "/api/workspaces/sandbox-grants"],
		worldline: ["/api/worldline"],
		"ws-sessions": ["/api/sessions", "/api/workspaces/sessions"],
		"ws-story": ["/api/story", "/api/fs", "/api/workspace"],
		"ws-lore": ["/api/workspace", "/api/fs", "/api/library/lorebooks"],
		"ws-greetings": ["/api/workspace", "/api/fs", "/api/card"],
		"ws-profile": ["/api/workspace", "/api/fs", "/api/card"],
		"ws-artifacts": ["/api/fs", "/api/workspace"],
		"ws-panels": ["/api/workspace", "/api/fs", "/api/cardfront"],
	};
	const prefixes = map[panelId];
	if (!prefixes) {
		// 未知面板：保守不整表清，仅无 cacheKey 的组件靠 bypass 拉新
		return;
	}
	for (const pref of prefixes) apiGetCacheClear(pref);
}

/**
 * agent 台上工具名 → 它写过的资产对应的 GET 前缀。
 *
 * 只列**真正改盘**的工具。读工具（`*_search`/`*_list`/`*_read`/`world_state_get`/`skill_read`）、
 * 决策工具（`ask`）、以及走 WS 帧直接推前端的世界状态/名录/面板（`panel_*`、记账）都不在此——
 * 它们不动 GET 端点的数据，清了纯属白重拉（慢链路上 preset 全量就有 119KB）。
 * 与 `invalidateAfterWrite` 是同一套「写谁清谁」，只是这里的键是 harness 自己发行的工具名，不是路径。
 * 表里没有的工具名 → 不清（宁可漏清一格靠 180s TTL 兜，也不要每拍全表清）。
 */
const TOOL_WRITE_PREFIXES: Record<string, string[]> = {
	card_create: ["/api/workspaces", "/api/workspace", "/api/library", "/api/card", "/api/cards", "/api/cardfront", "/api/fs"],
	card_check: ["/api/workspace"],
	write: ["/api/fs", "/api/cardfront", "/api/workspaces", "/api/workspace", "/api/card", "/api/story"],
	edit: ["/api/fs", "/api/cardfront", "/api/workspaces", "/api/workspace", "/api/card", "/api/story"],
	bash: ["/api/fs", "/api/cardfront", "/api/workspaces", "/api/workspace", "/api/card", "/api/story"],
	project_control: [
		"/api/workspaces",
		"/api/workspace",
		"/api/rules",
		"/api/prompt-presets",
		"/api/stage-skills",
		"/api/config",
		"/api/personas",
		"/api/models",
		"/api/channels",
		"/api/sessions",
		"/api/global-sessions",
		"/api/fs",
		"/api/story",
	],
};

/**
 * agent 一轮结束：按**本轮真正调过的写工具**清对应缓存（8/29）。
 * 服务端的写客户端看不见（`invalidateAfterWrite` 只认前端自己发的写），故 agent 改了资产要主动失效；
 * 但此前是每轮无条件 `apiGetCacheClear()` 整表清——日常一拍只记账（走 WS，不碰 GET 缓存），
 * 却把 preset/card 等无关配置全冲了，慢链路（VPS）上就成了「每次开面板都重新加载」。
 * 现在只清本轮写工具碰过的前缀；本轮没有写工具则一格都不清。返回是否清过（供调用方决定是否还要提示重拉）。
 */
export function apiGetCacheClearForToolNames(toolNames: Iterable<string>): boolean {
	const prefixes = new Set<string>();
	for (const name of toolNames) {
		const ps = TOOL_WRITE_PREFIXES[name];
		if (ps) for (const p of ps) prefixes.add(p);
	}
	for (const p of prefixes) apiGetCacheClear(p);
	return prefixes.size > 0;
}

export const apiPost = <T,>(path: string, body: unknown, opts?: { skipInvalidate?: boolean }) =>
	api<T>(path, { method: "POST", body: JSON.stringify(body), ...(opts?.skipInvalidate ? { skipInvalidate: true } : {}) });
export const apiPut = <T,>(path: string, body: unknown) =>
	api<T>(path, { method: "PUT", body: JSON.stringify(body) });
export const apiDelete = <T,>(path: string) => api<T>(path, { method: "DELETE" });

/** 连接就绪后预热常用面板数据 */
export function prefetchPanelApis(): void {
	const paths = [
		"/api/workspaces",
		"/api/library/cards",
		"/api/library/lorebooks",
		"/api/card",
		"/api/personas",
		"/api/config",
		"/api/stage-skills",
		"/api/mcp",
		"/api/models",
		"/api/agent-config",
	];
	for (const p of paths) void apiGet(p).catch(() => {});
}

export const uploadFile = (file: File) =>
	api<{ file: string; bytes: number; size: string }>(`/api/upload?name=${encodeURIComponent(file.name)}`, {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body: file,
	});

// ---------- 模型 / 连接 ----------

export interface CurrentModelInfo {
	provider: string;
	id: string;
	name: string;
	thinkingLevel: string;
	availableLevels: string[];
	/** 当前模型上下文窗口 token 数（连接配置可改） */
	contextWindow: number;
	/** 单次最大输出 tokens（连接配置可改；未配置时运行时默认 16384） */
	maxTokens?: number;
}

export interface ModelInfo {
	provider: string;
	providerName: string;
	id: string;
	name: string;
	reasoning: boolean;
	vision: boolean;
	contextWindow: number;
	maxTokens?: number;
}

export interface ModelsResponse {
	current: CurrentModelInfo | null;
	models: ModelInfo[];
}

/**
 * Agent 配置中的模型条目。
 * 同一个模型可以有多条条目（同 id、不同思考档）；条目的身份是 `label`，没起名就回落 id。
 */
export type ModelEntry = { id: string; label?: string } & Record<string, unknown>;

/** 梨园完整 Agent 配置 */
export interface LiyuanAgentConfig {
	version: 1;
	defaultProvider?: string;
	defaultModel?: string;
	/** 剧情模型指向哪条条目（条目名）；defaultModel 仍留模型 id 给运行时 */
	defaultModelEntry?: string;
	defaultThinkingLevel?: string;
	shellPath?: string;
	skills?: string[];
	enableSkillCommands?: boolean;
	providers: Record<string, AgentProviderRaw>;
	[key: string]: unknown;
}

export type AgentProviderRaw = {
	baseUrl?: string;
	api?: string;
	apiKey?: string;
	models?: ModelEntry[];
} & Record<string, unknown>;

export interface AgentConfigResponse {
	path: string;
	exists: boolean;
	config: LiyuanAgentConfig;
	text: string;
	seeded?: boolean;
}

// ---------- 其它面板类型（保持兼容） ----------

export type AssetSortMode = "recent-used" | "recent-modified" | "name";

export interface RpConfigView {
	card: string;
	/** 多本同时挂载 */
	lorebooks?: string[];
	/** @deprecated 旧单本 */
	lorebook?: string;
	userName: string;
	displayName?: string;
	userPersona: string;
	language: string;
	uiLanguage?: "zh" | "en";
	assetSort?: AssetSortMode;
	scanDepth: number;
	maxLoreInjections: number;
	greeting: boolean;
	greetingIndex?: number;
	disabledLore?: string[];
	backendControl?: boolean;
	turboMode?: boolean;
	/** 固定楼层压缩：每 N 个叙事轮主动压缩早期正文；0=仅被动压缩 */
	compactEveryNTurns?: number;
	/** 旁路模型（记账/压缩）：指向连接配置里的一条模型条目；缺省=跟随剧情模型 */
	sideModel?: { provider: string; entry: string };
	/** 执笔模型（写作模式脱壳执笔专用）：指向连接配置里的一条模型条目；缺省=跟随剧情模型 */
	writerModel?: { provider: string; entry: string };
	/** 演员模型（扮演模式脱壳纯文本演员专用）：指向连接配置里的一条模型条目；缺省=跟随主模型 */
	actorModel?: { provider: string; entry: string };
	/** 写作模式新建章延时推演守卫（默认开启） */
	novelDelayGuard?: boolean;
	/** 扮演模式演前推演防偷懒守卫（默认开启） */
	rpDelayGuard?: boolean;
	/** 旁路补全角色卡前端（默认开启） */
	cardFrontSidecar?: boolean;
	/** 全局中转防拦截与发包策略 */
	relayPolicy?: RelayPolicyView;
	/** 全局采样参数 */
	samplers?: Record<string, number>;
}

export interface CardResponse {
	path: string;
	isCurrent?: boolean;
	hasCover?: boolean;
	displayName: string | null;
	greetingIndex: number;
	name: string;
	description: string;
	personality: string;
	scenario: string;
	creatorNotes: string;
	tags: string[];
	/** 卡内嵌 character_book 条数 */
	embeddedLoreCount?: number;
	greetings: Array<{ index: number; label: string; text: string }>;
}

export interface CommandMeta {
	name: string;
	usage: string;
	description: string;
	takesArgs: boolean;
	mode?: "roleplay" | "agent" | "all";
}

export interface StatePatchResult {
	applied: string[];
	warnings: string[];
}

export interface PersonaInfo {
	id: string;
	name: string;
	persona: string;
	/** 相对路径；有值时用 /api/personas/avatar?id= 取图 */
	avatar?: string;
	lastUsedAt?: number;
}

/** 头像 URL（带 cache-bust，保存后立刻刷新） */
export const personaAvatarUrl = (id: string, bust?: string | number) =>
	`/api/personas/avatar?id=${encodeURIComponent(id)}${bust != null ? `&t=${bust}` : ""}`;

export interface PersonasResponse {
	personas: PersonaInfo[];
	current: string | null;
	lockedForCard: string | null;
	activeId: string | null;
}

export interface RelayPolicyView {
	toolOutputMode?: "auto" | "on" | "off";
	contextPackMode?: "off" | "auto" | "tool-desc";
	antiRouteShield?: "off" | "head" | "deep" | "scramble";
	googleSafetyOff?: boolean;
	googleSafetyOnOpenAi?: boolean;
	jitterSampling?: boolean;
	squashSystemMessages?: boolean;
	refusalRetry?: boolean;
}

/** 全局系统提示词：启动前加载（SYSTEM / APPEND_SYSTEM / AGENT_APPEND_SYSTEM）+ 动笔写正文（RP_WRITER / AGENT_WRITER） */
export interface RulesResponse {
	global: { content: string; path: string };
	agent: { content: string; path: string };
	system: { content: string; path: string };
	rpWriter: { content: string; path: string };
	agentWriter: { content: string; path: string };
}

export interface RulesSaveResponse {
	ok: boolean;
	path: string;
	chars: number;
}

// ---------- 项目完整备份 / 恢复 ----------

export const createBackup = () =>
	api<{ ok: true; filename: string; files: number; bytes: number }>("/api/backup/create", {
		method: "POST",
		body: "{}",
	});

/** 导出备份包：走浏览器原生下载（携带访问 Cookie，服务器回 content-disposition） */
export function downloadBackup(): void {
	const a = document.createElement("a");
	a.href = "/api/backup/download";
	a.download = "";
	document.body.appendChild(a);
	a.click();
	a.remove();
}

export const importBackup = (file: File) =>
	api<{ ok: true; note?: string }>("/api/backup/import", {
		method: "POST",
		headers: { "content-type": "application/octet-stream" },
		body: file,
	});

export function downloadText(filename: string, text: string): void {
	const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	a.click();
	URL.revokeObjectURL(url);
}

// ---------- 真实文件管理器（/api/fs/*） ----------

export type FsFileCategory = "directory" | "markdown" | "text" | "image" | "video" | "audio" | "other";

export interface FsTreeNode {
	name: string;
	relPath: string;
	diskPath?: string;
	kind: "file" | "directory";
	category: FsFileCategory;
	sizeBytes?: number;
	mtimeMs: number;
	hotInject?: boolean;
	protected?: boolean;
	children?: FsTreeNode[];
}

export type FsScope =
	| { kind: "workspace"; workspace: string }
	| { kind: "library"; lib: "cards" | "lorebooks" | "presets" | "skills" }
	| { kind: "uploads" };

export interface FsTreeResponse {
	ok: true;
	scope: FsScope;
	rootRelPath?: string;
	tree: FsTreeNode[];
}

export interface FsFileResponse {
	ok: true;
	relPath: string;
	content: string;
	sizeBytes: number;
	truncated: boolean;
}

function buildFsQuery(scope: FsScope, extra?: Record<string, string | undefined>): string {
	const p = new URLSearchParams();
	p.set("scope", scope.kind);
	if (scope.kind === "workspace") p.set("workspace", scope.workspace);
	if (scope.kind === "library") p.set("lib", scope.lib);
	if (extra) {
		for (const [k, v] of Object.entries(extra)) {
			if (v !== undefined && v !== "") p.set(k, v);
		}
	}
	return p.toString();
}

function fsScopeBody(scope: FsScope): Record<string, string> {
	if (scope.kind === "workspace") return { scope: "workspace", workspace: scope.workspace };
	if (scope.kind === "library") return { scope: "library", lib: scope.lib };
	return { scope: "uploads" };
}

function fsWriteQuerySuffix(scope: FsScope): string {
	return scope.kind === "workspace" || scope.kind === "library" ? `?${buildFsQuery(scope)}` : "";
}

export function fsRawUrl(scope: FsScope, relPath: string, rev?: number): string {
	const qs = buildFsQuery(scope, { path: relPath, ...(rev !== undefined ? { v: String(rev) } : {}) });
	return `/api/fs/raw?${qs}`;
}

export const fsTree = (scope: FsScope) =>
	apiGet<FsTreeResponse>(`/api/fs/tree?${buildFsQuery(scope)}`);

export const fsReadFile = (scope: FsScope, relPath: string) =>
	apiGet<FsFileResponse>(`/api/fs/file?${buildFsQuery(scope, { path: relPath })}`);

export const fsWriteFile = (
	scope: FsScope,
	relPath: string,
	content: string,
	opts?: { createOnly?: boolean },
) =>
	apiPut<{ ok: true; relPath: string; sizeBytes: number }>(`/api/fs/file${fsWriteQuerySuffix(scope)}`, {
		...fsScopeBody(scope),
		path: relPath,
		content,
		...(opts?.createOnly ? { createOnly: true } : {}),
	});

/** 计算前端文件树节点对应的真实相对数据根路径（与后端沙箱解析规则 100% 对齐） */
export function formatFsDiskPath(
	scope: FsScope,
	relPath: string,
	rootRelPath?: string,
	nodeDiskPath?: string,
): string {
	if (nodeDiskPath && nodeDiskPath.trim()) return nodeDiskPath.trim();
	const clean = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	if (scope.kind === "uploads") {
		if (!clean || clean === "uploads") return ".liyuan-uploads";
		if (clean === "media") return ".liyuan-media";
		if (clean.startsWith("uploads/")) return `.liyuan-uploads/${clean.slice("uploads/".length)}`;
		if (clean.startsWith("media/")) return `.liyuan-media/${clean.slice("media/".length)}`;
		return `.liyuan-uploads/${clean}`;
	}
	if (scope.kind === "workspace") {
		const folder = `cards/${scope.workspace}`;
		return clean ? `${folder}/${clean}` : folder;
	}
	if (scope.kind === "library") {
		const folder = scope.lib === "skills" ? "skills" : `assets/${scope.lib}`;
		return clean ? `${folder}/${clean}` : folder;
	}
	const root = rootRelPath?.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	if (root) return clean ? `${root}/${clean}` : root;
	return clean;
}

const CLIENT_IMAGE_EXTS = /\.(png|jpe?g|webp|gif|bmp|svg|ico|avif)$/i;
const CLIENT_VIDEO_EXTS = /\.(mp4|mov|webm|mkv|m4v)$/i;
const CLIENT_AUDIO_EXTS = /\.(mp3|wav|m4a|ogg|opus|aac|flac)$/i;
const CLIENT_MD_EXTS = /\.(md|markdown)$/i;
const CLIENT_TEXT_EXTS = /\.(txt|json|jsonl|yaml|yml|toml|srt|vtt|csv|tsv|xml|html|htm|css|js|mjs|cjs|ts|tsx|jsx|py|sh|ps1|bat|ini|cfg|log|ejs)$/i;

/** 前端按扩展名立即归类文件，避免首帧等待 fsTree 时把图片/视频误挂到文本编辑器 */
export function classifyFsCategoryClient(relPath: string): FsFileCategory {
	const name = relPath.split("/").pop() ?? relPath;
	if (CLIENT_MD_EXTS.test(name)) return "markdown";
	if (CLIENT_IMAGE_EXTS.test(name)) return "image";
	if (CLIENT_VIDEO_EXTS.test(name)) return "video";
	if (CLIENT_AUDIO_EXTS.test(name)) return "audio";
	if (CLIENT_TEXT_EXTS.test(name)) return "text";
	return "other";
}

import type {
	JsonDetectedCollection,
	JsonFieldStat,
	JsonInspectResult,
	JsonNodeChildSummary,
	JsonNodeResult,
	JsonOverviewField,
	JsonOverviewResult,
	JsonSearchMatch,
	JsonSearchResult,
	JsonSliceItem,
	JsonSliceResult,
} from "../../src/json-explorer.ts";

import type {
	StPresetCompilePiece,
	StPresetCompilePreview,
	StPresetOrderEntryView,
	StPresetRegexView,
} from "../../src/preset-assemble.ts";

export type {
	JsonDetectedCollection,
	JsonFieldStat,
	JsonInspectResult,
	JsonNodeChildSummary,
	JsonNodeResult,
	JsonOverviewField,
	JsonOverviewResult,
	JsonSearchMatch,
	JsonSearchResult,
	JsonSliceItem,
	JsonSliceResult,
	StPresetCompilePiece,
	StPresetCompilePreview,
	StPresetOrderEntryView,
	StPresetRegexView,
};

export type JsonQueryRequest =
	| { action: "inspect" }
	| { action: "overview"; maxValueChars?: number }
	| {
			action: "slice";
			nodePath?: string;
			offset?: number;
			limit?: number;
			reverse?: boolean;
			fields?: string[];
			maxValueChars?: number;
			collapseComplex?: boolean;
	  }
	| {
			action: "search";
			q: string;
			regex?: boolean;
			caseSensitive?: boolean;
			fields?: string[];
			nodePath?: string;
			offset?: number;
			limit?: number;
	  }
	| {
			action: "get";
			line?: number;
			nodePath?: string;
			fields?: string[];
			charOffset?: number;
			charLimit?: number;
			childOffset?: number;
			childLimit?: number;
			previewChars?: number;
	  };

export function fsJsonQuery<T = Record<string, unknown>>(
	scope: FsScope,
	relPath: string,
	params: JsonQueryRequest,
): Promise<T & { ok: true; relPath: string }> {
	const extra: Record<string, string> = {
		path: relPath,
		action: params.action,
	};
	if (params.action === "overview") {
		if (params.maxValueChars !== undefined) extra.maxValueChars = String(params.maxValueChars);
	} else if (params.action === "slice") {
		if (params.nodePath) extra.nodePath = params.nodePath;
		if (params.offset !== undefined) extra.offset = String(params.offset);
		if (params.limit !== undefined) extra.limit = String(params.limit);
		if (params.reverse) extra.reverse = "1";
		if (params.fields && params.fields.length > 0) extra.fields = params.fields.join(",");
		if (params.maxValueChars !== undefined) extra.maxValueChars = String(params.maxValueChars);
		if (params.collapseComplex) extra.collapseComplex = "1";
	} else if (params.action === "search") {
		extra.q = params.q;
		if (params.regex) extra.regex = "1";
		if (params.caseSensitive) extra.caseSensitive = "1";
		if (params.fields && params.fields.length > 0) extra.fields = params.fields.join(",");
		if (params.nodePath) extra.nodePath = params.nodePath;
		if (params.offset !== undefined) extra.offset = String(params.offset);
		if (params.limit !== undefined) extra.limit = String(params.limit);
	} else if (params.action === "get") {
		if (params.line !== undefined) extra.line = String(params.line);
		if (params.nodePath) extra.nodePath = params.nodePath;
		if (params.fields && params.fields.length > 0) extra.fields = params.fields.join(",");
		if (params.charOffset !== undefined) extra.charOffset = String(params.charOffset);
		if (params.charLimit !== undefined) extra.charLimit = String(params.charLimit);
		if (params.childOffset !== undefined) extra.childOffset = String(params.childOffset);
		if (params.childLimit !== undefined) extra.childLimit = String(params.childLimit);
		if (params.previewChars !== undefined) extra.previewChars = String(params.previewChars);
	}
	return apiGet<T & { ok: true; relPath: string }>(`/api/fs/json-query?${buildFsQuery(scope, extra)}`);
}

export const fsPresetCompile = (scope: FsScope, relPath: string) =>
	apiGet<StPresetCompilePreview & { ok: true; relPath: string }>(
		`/api/fs/preset-compile?${buildFsQuery(scope, { path: relPath })}`,
	);

export const fsPresetBlockRaw = (scope: FsScope, relPath: string, blockId: string) =>
	apiGet<{
		ok: true;
		relPath: string;
		block: {
			id: string;
			name: string;
			role: "system" | "user" | "assistant";
			enabled: boolean;
			marker: boolean;
			channel: "system" | "postHistory";
			depth?: number;
			chars: number;
			content?: string;
		};
	}>(`/api/fs/preset-compile?${buildFsQuery(scope, { path: relPath, blockId })}`);

export const fsPresetPatchToggles = (
	scope: FsScope,
	relPath: string,
	blocks: Array<{ id: string; enabled: boolean }>,
) =>
	apiPut<StPresetCompilePreview & { ok: true; relPath: string; updated: number }>(
		`/api/fs/preset-toggles${fsWriteQuerySuffix(scope)}`,
		{
			...fsScopeBody(scope),
			path: relPath,
			blocks,
		},
	);

export const fsMkdir = (scope: FsScope, relPath: string) =>
	apiPost<{ ok: true; relPath: string }>(`/api/fs/mkdir${fsWriteQuerySuffix(scope)}`, {
		...fsScopeBody(scope),
		path: relPath,
	});

export const fsRename = (scope: FsScope, fromPath: string, toPath: string) =>
	apiPost<{ ok: true; fromPath: string; toPath: string }>(`/api/fs/rename${fsWriteQuerySuffix(scope)}`, {
		...fsScopeBody(scope),
		fromPath,
		toPath,
	});

export const fsUpload = (
	scope: FsScope,
	dirRel: string,
	file: File,
	opts?: { fileName?: string; createOnly?: boolean },
) =>
	apiPostFile<{ ok: true; relPath: string; sizeBytes: number }>(
		`/api/fs/upload?${buildFsQuery(scope, {
			dir: dirRel,
			name: opts?.fileName ?? file.name,
			...(opts?.createOnly ? { createOnly: "1" } : {}),
		})}`,
		file,
	);

export const fsDelete = (scope: FsScope, relPath: string) =>
	apiDelete<{ ok: true; relPath: string }>(`/api/fs/entry?${buildFsQuery(scope, { path: relPath })}`);

export const fsOpenInOs = (scope: FsScope, relPath?: string) =>
	apiPost<{ ok: true; path: string; revealedFile: boolean }>(`/api/fs/open-in-os${fsWriteQuerySuffix(scope)}`, {
		...fsScopeBody(scope),
		...(relPath ? { path: relPath } : {}),
	});

export function formatFsBytes(bytes?: number): string {
	if (bytes === undefined || !Number.isFinite(bytes)) return "";
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} B`;
}

// ---------- V3 工作区与双资源库 API（PLAN-CARD-WORKSPACE-V3） ----------

export interface WorkspaceSummary {
	id: string;
	name: string;
	cardName: string;
	mode: "roleplay" | "agent";
	skinEnabled?: boolean;
	tags: string[];
	hasCover: boolean;
	sourceCard: string | null;
	sessionCount: number;
	modified: number;
	createdAt: string;
}

export interface WorkspacesResponse {
	ok: true;
	currentWorkspaceId: string | null;
	workspaces: WorkspaceSummary[];
}

export interface WorkspaceCheckpointInfo {
	id: string;
	at: number;
	ts?: number;
	actor?: "roleplay" | "agent" | "btw" | "user" | "worldline" | "system";
	message: string;
	turnId?: string;
	restoredFrom?: string;
	restoredScope?: string;
	hasState?: boolean;
	hasStoryChanges?: boolean;
	hasCardChanges?: boolean;
	fileCount: number;
	changes?: {
		added: string[];
		modified: string[];
		renamed: Array<[string, string]>;
		removed: string[];
	};
	storyChanges?: {
		added: string[];
		modified: string[];
		renamed: Array<[string, string]>;
		removed: string[];
	};
	cardChanges?: {
		added: string[];
		modified: string[];
		renamed: Array<[string, string]>;
		removed: string[];
	};
}

export interface WorkspaceCheckIssue {
	file: string;
	severity: "error" | "warning";
	message: string;
}

export interface WorkspaceCheckResult {
	ok: boolean;
	errors: WorkspaceCheckIssue[];
	warnings: WorkspaceCheckIssue[];
	checked: {
		loreFiles: number;
		htmlTemplates: number;
		scriptFiles: number;
		regexRules: number;
	};
}

export interface WorkspaceLoreEntryDoc {
	file?: string;
	uid: number | string;
	rawObjectKey?: string;
	title: string;
	keys: string[];
	secondary_keys: string[];
	enabled: boolean;
	constant: boolean;
	selective: boolean;
	order: number;
	position?: string | number;
	depth?: number;
	role?: "system" | "user" | "assistant";
	outlet?: string;
	declare?: {
		label?: string;
		family?: string;
		method?: string;
		signals?: string[];
	};
	raw_extra?: Record<string, unknown>;
	dialect?: "st" | "v2";
	content: string;
}

export interface WorkspaceOverviewResponse {
	mode: "v3-workspace";
	workspaceRoot: string;
	cardName: string;
	hasCover: boolean;
	greetingIndex?: number;
	greetingEnabled?: boolean;
	constantLoreMode?: "auto" | "inline" | "index";
	constantLoreCount?: number;
	constantLoreChars?: number;
	constantLoreAutoLimit?: number;
	files: {
		cardMeta: string;
		profile: Array<{ slot: string; file: string; chars: number }>;
		greetings: Array<{ index: number; file: string; chars: number; hasPlaceholder: boolean; hasHtml: boolean }>;
		uiRulesFile: string | null;
		scriptsManifest: string | null;
	};
	loreBooks: Array<{
		folder: string;
		name: string;
		source?: string;
		count: number;
		enabledCount: number;
		constantCount: number;
		constantChars?: number;
		entries: Array<{
			file: string;
			uid?: number | string;
			title: string;
			keys?: string[];
			enabled: boolean;
			constant: boolean;
			order?: number;
			chars?: number;
		}>;
	}>;
	frontendGraph: {
		presetDisplayRulesCount: number;
		cardDisplayRulesCount: number;
		uiRules: Array<{
			name: string;
			findRegex: string;
			templateFile?: string;
			placement: number[];
			disabled: boolean;
			markdownOnly: boolean;
			promptOnly: boolean;
		}>;
		scripts: Array<{ id: string; name: string; file: string; enabled: boolean }>;
		mvuInitialKeys: string[];
		externalHosts: string[];
	};
	lint: {
		ok: boolean;
		errorCount: number;
		warningCount: number;
		errors: WorkspaceCheckIssue[];
	};
}

export interface LibraryCardArchiveLinkedWorkspace {
	id: string;
	name: string;
	mode: "roleplay" | "agent";
	sessionCount?: number;
	modified: number;
}

export interface LibraryCardArchiveItem {
	path: string;
	fileName: string;
	name: string;
	creator?: string;
	characterVersion?: string;
	tags: string[];
	ext: ".png" | ".json";
	hasCover: boolean;
	hasEmbeddedLore: boolean;
	embeddedLoreCount: number;
	sizeBytes: number;
	modified: number;
	linkedWorkspaces: LibraryCardArchiveLinkedWorkspace[];
}

export interface LibraryCardArchiveDetail {
	path: string;
	fileName: string;
	name: string;
	creator: string;
	characterVersion: string;
	tags: string[];
	ext: ".png" | ".json";
	hasCover: boolean;
	sizeBytes: number;
	modified: number;
	description: string;
	personality: string;
	scenario: string;
	firstMes: string;
	alternateGreetingsCount: number;
	creatorNotes: string;
	embeddedLore: {
		name: string;
		count: number;
		entries: Array<{
			uid: number | string;
			title: string;
			keys: string[];
			enabled: boolean;
			constant: boolean;
			chars: number;
		}>;
	};
	linkedWorkspaces: LibraryCardArchiveLinkedWorkspace[];
}

export interface LibraryLoreBookItem {
	id: string;
	name: string;
	folder: string;
	relPath: string;
	isDir: boolean;
	entryCount: number;
	enabledCount?: number;
	constantCount?: number;
	sizeBytes?: number;
	source?: string;
	sourceName?: string;
	modified: number;
}

export async function fileToBase64(file: Blob): Promise<string> {
	const buf = await file.arrayBuffer();
	const bytes = new Uint8Array(buf);
	let bin = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return btoa(bin);
}

export interface WorkspaceSandboxGrantsResponse {
	workspaceId: string | null;
	workspaceName: string;
	sandboxAllow: string[];
	sandboxBashAllow: string[];
}

export const fetchWorkspaceSandboxGrants = (workspaceId?: string) =>
	apiGet<WorkspaceSandboxGrantsResponse>(
		workspaceId
			? `/api/workspaces/sandbox-grants?workspace=${encodeURIComponent(workspaceId)}`
			: "/api/workspaces/sandbox-grants",
	);

export const saveWorkspaceSandboxGrants = (body: {
	workspaceId?: string;
	sandboxAllow?: string[];
	sandboxBashAllow?: string[];
}) => apiPut<{ ok: true } & WorkspaceSandboxGrantsResponse>("/api/workspaces/sandbox-grants", body);

export const fetchWorkspaces = () => apiGet<WorkspacesResponse>("/api/workspaces");

export const createWorkspaceApi = (body: {
	action?: "blank" | "from-archive" | "clone";
	name?: string;
	mode?: "roleplay" | "agent";
	description?: string;
	personality?: string;
	scenario?: string;
	firstMes?: string;
	archivePath?: string;
	mountEmbeddedLore?: boolean;
	sourceWorkspaceId?: string;
	includeSessionsAndState?: boolean;
	switch?: boolean;
}) => apiPost<{ ok: true; workspace: { id: string; meta: { name: string; mode: "roleplay" | "agent" } } }>("/api/workspaces", body);

export const switchWorkspaceApi = (workspaceId: string, opts?: { switchSession?: boolean; sessionPath?: string }) =>
	apiPost<{ ok: true; workspaceId: string; result: "switched" | "created" }>("/api/workspaces/switch", {
		workspaceId,
		...opts,
	});

export const renameWorkspaceApi = (workspaceId: string, name: string) =>
	apiPost<{ ok: true }>("/api/workspaces/rename", { workspaceId, name });

export const deleteWorkspaceApi = (workspaceId: string) =>
	apiDelete<{ ok: true; deleted: string }>(`/api/workspaces?id=${encodeURIComponent(workspaceId)}`);

export const packWorkspaceToLibraryApi = (body: {
	workspaceId?: string;
	format?: "png" | "json";
	loreMode?: "card" | "all" | "none";
	targetSpec?: "chara_card_v2" | "chara_card_v3";
	overwriteSource?: boolean;
	fileNameStem?: string;
}) => apiPost<{ ok: true; archiveRelPath: string; archiveAbsPath: string; size: number }>("/api/workspaces/pack", body);

export async function downloadPackedWorkspace(body: {
	workspaceId?: string;
	format: "png" | "json";
	loreMode?: "card" | "all" | "none";
	targetSpec?: "chara_card_v2" | "chara_card_v3";
	fallbackName?: string;
}): Promise<void> {
	const res = await fetch("/api/workspaces/pack", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ ...body, download: true }),
	});
	if (!res.ok) {
		let msg = `HTTP ${res.status}`;
		try {
			const j = (await res.json()) as { error?: string };
			if (j.error) msg = j.error;
		} catch {
			/* ignore */
		}
		throw new Error(msg);
	}
	const blob = await res.blob();
	const disp = res.headers.get("content-disposition") ?? "";
	const m = /filename\*=UTF-8''([^;]+)/i.exec(disp);
	const fileName = m ? decodeURIComponent(m[1]) : `${body.fallbackName || "card"}.${body.format}`;
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = fileName;
	document.body.appendChild(a);
	a.click();
	a.remove();
	URL.revokeObjectURL(url);
}

export const setWorkspaceCoverApi = async (workspaceId: string, file: File) =>
	apiPost<{ ok: true }>("/api/workspaces/cover", {
		workspaceId,
		dataBase64: await fileToBase64(file),
	});

export interface WorkspaceHistoryDiffLine {
	kind: "ctx" | "add" | "del" | "gap";
	text: string;
}

export interface WorkspaceHistoryDiffFile {
	kind: "added" | "modified" | "renamed" | "removed";
	name: string;
	from?: string;
	hunks: WorkspaceHistoryDiffLine[];
	binary?: boolean;
}

export const fetchWorkspaceHistory = (workspaceId?: string, scope?: "all" | "story" | "card") => {
	const p = new URLSearchParams();
	if (workspaceId) p.set("workspaceId", workspaceId);
	if (scope) p.set("scope", scope);
	const qs = p.toString();
	return apiGet<{ ok: true; workspaceId: string; checkpoints: WorkspaceCheckpointInfo[] }>(
		qs ? `/api/workspaces/history?${qs}` : "/api/workspaces/history",
		{ bypassCache: true },
	);
};

export const fetchWorkspaceHistoryDiff = (
	workspaceId: string,
	checkpointId: string,
	scope: "all" | "story" | "card" = "all",
) => {
	const p = new URLSearchParams({ workspaceId, checkpoint: checkpointId, scope });
	return apiGet<{ ok: true; workspaceId: string; files: WorkspaceHistoryDiffFile[] }>(
		`/api/workspaces/history/diff?${p.toString()}`,
		{ bypassCache: true },
	);
};

export const restoreWorkspaceHistoryApi = (
	workspaceId: string,
	checkpointId: string,
	opts?: { scope?: "all" | "story" | "card" | { paths: string[] }; includeState?: boolean },
) =>
	apiPost<{ ok: true; checkpoint: Record<string, unknown> }>("/api/workspaces/history/restore", {
		workspaceId,
		checkpointId,
		...(opts?.scope ? { scope: opts.scope } : {}),
		...(opts?.includeState ? { includeState: true } : {}),
	});

export async function downloadWorkspaceArchive(
	workspaceId: string,
	opts?: { includeHistory?: boolean; fallbackName?: string },
): Promise<void> {
	const p = new URLSearchParams({ workspaceId });
	if (opts?.includeHistory) p.set("includeHistory", "1");
	const res = await fetch(`/api/workspaces/export?${p.toString()}`);
	if (!res.ok) {
		let msg = `HTTP ${res.status}`;
		try {
			const j = (await res.json()) as { error?: string };
			if (j?.error) msg = j.error;
		} catch {
			const txt = await res.text().catch(() => "");
			if (txt.trim()) msg = txt.trim();
		}
		throw new Error(msg);
	}
	const blob = await res.blob();
	const disp = res.headers.get("content-disposition") ?? "";
	const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disp);
	const asciiMatch = /filename="([^"]+)"/i.exec(disp);
	const fallback = `${(opts?.fallbackName || workspaceId || "workspace").replace(/[\\/:*?"<>|]/g, "_")}.liyuan-ws.zip`;
	const fileName = utf8Match ? decodeURIComponent(utf8Match[1]!) : asciiMatch ? asciiMatch[1]! : fallback;
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = fileName;
	document.body.appendChild(a);
	a.click();
	a.remove();
	URL.revokeObjectURL(url);
}

export async function importWorkspaceArchiveApi(
	file: File,
	name?: string,
): Promise<{ ok: true; workspace: { id: string; name: string; mode: "roleplay" | "agent" }; importedFiles: number }> {
	const qs = name?.trim() ? `?name=${encodeURIComponent(name.trim())}` : "";
	return apiPostFile<{ ok: true; workspace: { id: string; name: string; mode: "roleplay" | "agent" }; importedFiles: number }>(
		`/api/workspaces/import${qs}`,
		file,
	);
}

export const fetchWorkspaceOverview = (workspaceId?: string, section?: string) => {
	const p = new URLSearchParams();
	if (workspaceId) p.set("workspaceId", workspaceId);
	if (section) p.set("section", section);
	const qs = p.toString();
	return apiGet<WorkspaceOverviewResponse>(qs ? `/api/workspace/overview?${qs}` : "/api/workspace/overview");
};

export const checkWorkspaceApi = (workspaceId?: string) =>
	apiPost<WorkspaceCheckResult>("/api/workspace/check", workspaceId ? { workspaceId } : {}, { skipInvalidate: true });

export const previewWorkspaceApi = (workspaceId?: string) =>
	apiPost<{
		ok: true;
		preview: import("../../src/card-authoring-types.ts").CardProjectPreview;
	}>("/api/workspace/preview", workspaceId ? { workspaceId } : {}, { skipInvalidate: true });

export const fetchWorkspaceLoreEntry = (scope: FsScope, relPath: string) => {
	const p = new URLSearchParams();
	p.set("scope", scope.kind === "library" ? "library" : "workspace");
	if (scope.kind === "workspace") p.set("workspace", scope.workspace);
	if (scope.kind === "library") p.set("lib", scope.lib);
	p.set("path", relPath);
	return apiGet<{ ok: true; relPath: string; entry: WorkspaceLoreEntryDoc; raw: string }>(
		`/api/workspace/lore/entry?${p.toString()}`,
	);
};

export const saveWorkspaceLoreEntry = (scope: FsScope, relPath: string, entry: WorkspaceLoreEntryDoc) =>
	apiPut<{ ok: true; relPath: string; sizeBytes: number; content: string }>("/api/workspace/lore/entry", {
		scope: scope.kind === "library" ? "library" : "workspace",
		...(scope.kind === "workspace" ? { workspace: scope.workspace } : {}),
		...(scope.kind === "library" ? { lib: scope.lib } : {}),
		path: relPath,
		entry,
	});

export const updateWorkspaceMetaApi = (workspaceId: string, patch: Record<string, unknown>) =>
	apiPut<{ ok: true; meta: Record<string, unknown> }>("/api/workspace/meta", { workspaceId, patch });

export const fetchLibraryCards = () =>
	apiGet<{ ok: true; cards: LibraryCardArchiveItem[] }>("/api/library/cards");

export const fetchLibraryCardDetail = (relPath: string) =>
	apiGet<{ ok: true; card: LibraryCardArchiveDetail }>(
		`/api/library/cards/detail?path=${encodeURIComponent(relPath)}`,
	);

export const cardArchiveCoverUrl = (relPath: string) =>
	`/api/cards/image?path=${encodeURIComponent(relPath)}&strip=1`;

export const importLibraryCardApi = async (
	file: File,
	opts?: {
		createWorkspace?: boolean;
		mountEmbeddedLore?: boolean;
		mode?: "roleplay" | "agent";
		workspaceName?: string;
		switch?: boolean;
	},
) =>
	apiPost<{
		ok: true;
		archiveRelPath: string;
		cardName: string;
		archivedLoreBook: { folder: string; dir: string; entryCount: number } | null;
		workspace: { id: string; meta: { name: string; mode: "roleplay" | "agent" } } | null;
	}>("/api/library/cards/import", {
		fileName: file.name,
		dataBase64: await fileToBase64(file),
		...opts,
	});

export const deleteLibraryCardApi = (relPath: string) =>
	apiDelete<{ ok: true; deleted: string; trashed?: boolean }>(
		`/api/library/cards?path=${encodeURIComponent(relPath)}`,
	);

export const fetchLibraryLorebooks = () =>
	apiGet<{ ok: true; books: LibraryLoreBookItem[] }>("/api/library/lorebooks");

export const fetchLibraryLorebookEntries = (relPath: string) =>
	apiGet<{
		ok: true;
		relPath: string;
		isDir: boolean;
		meta: Record<string, unknown>;
		entries: WorkspaceLoreEntryDoc[];
	}>(`/api/library/lorebooks/entries?path=${encodeURIComponent(relPath)}`);

export const importLibraryLorebookApi = (name: string, content: string) =>
	apiPost<{ ok: true; folder: string; dir: string; entryCount: number; name: string }>("/api/library/lorebooks/import", {
		name,
		content,
	});

export const copyLibraryLorebookToWorkspaceApi = (body: {
	bookPath: string;
	workspaceId?: string;
	folderName?: string;
	selectedUids?: Array<number | string>;
	force?: boolean;
}) =>
	apiPost<{
		ok: true;
		workspaceId: string;
		folder: string;
		dir: string;
		entryCount: number;
		bookName: string;
		skippedDuplicate?: boolean;
		duplicateOf?: { folder: string; name: string };
	}>("/api/library/lorebooks/copy-to-workspace", body);

export const saveWorkspaceLoreToLibraryApi = (body: {
	workspaceId?: string;
	folder: string;
	targetName?: string;
	overwrite?: boolean;
}) =>
	apiPost<{ ok: true; folder: string; dir: string; entryCount: number }>("/api/workspace/lore/save-to-library", body);

export const exportLibraryLorebookUrl = (relPath: string) =>
	`/api/library/lorebooks/export?path=${encodeURIComponent(relPath)}`;

export const convertLibraryLorebookToDirApi = (path: string, keepSource = false) =>
	apiPost<{
		ok: true;
		folder: string;
		relPath: string;
		name: string;
		entryCount: number;
		trashedSource: boolean;
	}>("/api/library/lorebooks/convert-to-dir", { path, keepSource });

export const deleteLibraryLorebookApi = (relPath: string) =>
	apiDelete<{ ok: true; deleted: string; trashed?: boolean }>(
		`/api/library/lorebooks?path=${encodeURIComponent(relPath)}`,
	);

// ---------------- 无工作区独立会话 & 按工作区懒查询会话 ----------------

export interface GlobalSessionItem {
	path: string;
	id: string;
	name?: string;
	firstMessage: string;
	modified: number;
	messageCount: number;
	current: boolean;
	preview?: string;
}

export interface GlobalSessionsResponse {
	ok: boolean;
	active: boolean;
	scratchDir: string;
	sessions: GlobalSessionItem[];
}

export interface WorkspaceSessionPreview extends GlobalSessionItem {
	mode: "roleplay" | "agent";
}

export interface WorkspaceSessionsResponse {
	ok: boolean;
	workspaceId: string;
	sessions: WorkspaceSessionPreview[];
}

export const fetchGlobalSessions = (bypass = false) =>
	apiGet<GlobalSessionsResponse>("/api/global-sessions", bypass ? { bypassCache: true } : undefined);

export const createGlobalSessionApi = (name?: string) =>
	apiPost<{ ok: true; sessionId: string; path: string | null }>("/api/global-sessions", name ? { name } : {});

export const openGlobalSessionApi = (target?: { path?: string; id?: string; index?: number }) =>
	apiPost<{ ok: true; sessionId: string; path: string | null; created?: boolean }>("/api/global-sessions/open", target ?? {});

export const renameGlobalSessionApi = (path: string, name: string) =>
	apiPost<{ ok: true }>("/api/global-sessions/rename", { path, name });

export const deleteGlobalSessionApi = (path: string) =>
	apiDelete<{ ok: true }>(`/api/global-sessions?path=${encodeURIComponent(path)}`);

export const fetchWorkspaceSessionsApi = (workspaceId: string, limit = 12, bypass = false) =>
	apiGet<WorkspaceSessionsResponse>(
		`/api/workspaces/sessions?workspaceId=${encodeURIComponent(workspaceId)}&limit=${limit}`,
		bypass ? { bypassCache: true } : undefined,
	);



