/**
 * V3 左侧双域混合文件浏览器（docs/PLAN-V3-LEFT-SIDEBAR.md）：
 *
 * 严格区分两大存储域，与顶部引擎控制面（模型设置 / 提示词 / MCP）共同构成三段式左栏：
 * 1. 局部工作区（cards/<wsId>/，双模式统一读写）：
 *    - 工作区外层总览（新建独立会话 / 最近工作区搜索与按需展开子会话）↔ 内层详情
 *    - 创作工坊 / 1:1 原始文件双视角，逐级 L1 → L2 → L3 抽屉
 * 2. 全局空间（全局设置、连接、三板块提示词与素材库）：
 *    - 角色卡原包库 / 世界书仓库 / 第三方参考预设区 / 全局技能库 / 素材与上传
 *    - 用户角色设定（Persona）
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	apiGet,
	apiGetCacheClear,
	cardArchiveCoverUrl,
	createWorkspaceApi,
	deleteGlobalSessionApi,
	deleteWorkspaceApi,
	downloadWorkspaceArchive,
	fetchGlobalSessions,
	fetchLibraryCards,
	fetchWorkspaceSessionsApi,
	fetchWorkspaces,
	fsMkdir,
	fsOpenInOs,
	fsRawUrl,
	fsRename,
	fsTree,
	fsUpload,
	fsWriteFile,
	importLibraryCardApi,
	importWorkspaceArchiveApi,
	renameGlobalSessionApi,
	renameWorkspaceApi,
	switchWorkspaceApi,
	type AgentConfigResponse,
	type FsScope,
	type FsTreeNode,
	type GlobalSessionItem,
	type LibraryCardArchiveItem,
	type ModelsResponse,
	type WorkspaceSessionPreview,
	type WorkspaceSummary,
} from "../api.ts";
import type { RpPanel, WireSessionInfo } from "../wire.ts";
import type { FsSelection } from "./FileViewerCenter.tsx";
import { bumpWatchPanels, ConfirmButton, useAction, usePanelData, useWatchPanelsTick } from "./kit.tsx";
import {
	IconBack,
	IconBookmark,
	IconBookText,
	IconCard,
	IconCheck,
	IconChevronDown,
	IconChevronRight,
	IconDoc,
	IconDock,
	IconDownload,
	IconEdit,
	IconExternalLink,
	IconFolder,
	IconFolderOpen,
	IconFolderPlus,
	IconFolderTree,
	IconHistory,
	IconImage,
	IconLibrary,
	IconLorebook,
	IconModel,
	IconMoreHorizontal,
	IconMusic,
	IconNewChat,
	IconPersona,
	IconPlus,
	IconPreset,
	IconPuzzle,
	IconQuoteRef,
	IconRefresh,
	IconSearch,
	IconSessions,
	IconSparkles,
	IconStatus,
	IconTrash,
	IconUpload,
	IconUploads,
	IconWorldline,
} from "./icons.tsx";
import {
	formatFsTooltip,
	getFsDisplayMeta,
	matchesFsNodeQuery,
	monogramChar,
} from "../fsDisplay.ts";
import { t, useLocale } from "../i18n/index.ts";
import "./WorkspaceV3.css";

type GlobalLibId = "cards" | "lorebooks" | "presets" | "skills" | "uploads";

const LIB_VISIBLE_LIMIT = 12;
const OVERVIEW_WS_LIMIT = 8;

function formatCompactRelTime(ms: number): string {
	if (!ms || !Number.isFinite(ms)) return "";
	const diff = Math.max(0, Date.now() - ms);
	const mins = Math.floor(diff / 60_000);
	if (mins < 1) return t("刚刚");
	if (mins < 60) return t("{n}分", { n: mins });
	const hours = Math.floor(mins / 60);
	if (hours < 24) return t("{n}时", { n: hours });
	const days = Math.floor(hours / 24);
	if (days < 30) return t("{n}天", { n: days });
	const months = Math.floor(days / 30);
	if (months < 12) return t("{n}月", { n: months });
	return t("{n}年", { n: Math.floor(months / 12) });
}

function panelKindLabel(kind: string): string {
	if (kind === "markdown") return t("文档");
	if (kind === "svg") return t("图形");
	if (kind === "html") return t("网页");
	return kind;
}

export interface FileExplorerSidebarProps {
	domain: "workspace" | "global";
	sessionScope?: "workspace" | "global";
	currentWorkspaceId?: string | null;
	conversationMode?: "roleplay" | "agent";
	charName?: string;
	activePersonaName?: string;
	sessions: WireSessionInfo[] | null;
	fsSelection: FsSelection | null;
	fsRevision: number;
	agentPanels: RpPanel[];
	panelBusy?: boolean;
	statusPanelActive?: boolean;
	activeAgentPanelName?: string | null;
	connectOpen?: boolean;
	promptsOpen?: boolean;
	mcpOpen?: boolean;
	personaOverviewOpen?: boolean;
	cardOverviewOpen?: boolean;
	studioCardPath?: string | null;
	historyCardPath?: string | null;
	loreOverviewOpen?: boolean;
	libSkillsOpen?: boolean;
	worldlineActive?: boolean;
	activeWorkspacePanel?: string | null;
	storyCount?: number;
	busy: boolean;
	onOpenWorkspacePanel?: (
		panelId:
			| "ws-sessions"
			| "ws-story"
			| "ws-panels"
			| "ws-artifacts"
			| "ws-profile"
			| "ws-greetings"
			| "ws-lore",
	) => void;
	onSelectFs: (sel: FsSelection | null) => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory", diskPath?: string) => void;
	onOpenSession: (sessionPath: string, cardPath?: string) => Promise<void> | void;
	onNewSessionInChat: (chatId: string, cardPath?: string) => Promise<void> | void;
	onOpenWorldline?: () => void;
	onToggleStatusPanel: () => void;
	onToggleAgentPanel: (name: string) => void;
	onImportPanelsFile: (file: File) => Promise<void>;
	onDeleteAgentPanel: (name: string) => Promise<void>;
	onSwitchWorkspace?: (workspaceId: string) => Promise<void> | void;
	onOpenWorkspaceSession?: (workspaceId: string, sessionPath: string) => Promise<void> | void;
	onCreateGlobalSession?: (name?: string) => Promise<void> | void;
	onOpenGlobalSession?: (path: string) => Promise<void> | void;
	overviewReturnTick?: number;
	onDeletedWorkspace?: (deletedId: string, nextWorkspaceId: string | null) => void;
	onOpenConnect: () => void;
	onOpenPrompts: () => void;
	onOpenMcp: () => void;
	onOpenSkillLibrary: () => void;
	onOpenCardOverview: (opts?: { create?: boolean }) => void;
	onOpenCardHistory: (cardPath: string) => void;
	onOpenCardStudio: (cardPath: string) => void;
	onOpenPersonaOverview: () => void;
	onOpenLoreOverview: () => void;
	onRefreshSessions: () => void;
	onFsChanged: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}

function filterTreeNodes(nodes: FsTreeNode[], query: string, scope?: FsScope | null): FsTreeNode[] {
	const q = query.trim().toLowerCase();
	if (!q) return nodes;
	const out: FsTreeNode[] = [];
	for (const n of nodes) {
		const selfHit = scope
			? matchesFsNodeQuery(scope, n, q)
			: n.name.toLowerCase().includes(q) || n.relPath.toLowerCase().includes(q);
		if (n.kind === "directory") {
			const children = filterTreeNodes(n.children ?? [], q, scope);
			if (selfHit || children.length > 0) {
				out.push({ ...n, children: selfHit ? n.children : children });
			}
		} else if (selfHit) {
			out.push(n);
		}
	}
	return out;
}

function collectDirPaths(nodes: FsTreeNode[]): string[] {
	const out: string[] = [];
	for (const n of nodes) {
		if (n.kind === "directory") {
			out.push(n.relPath);
			if (n.children) out.push(...collectDirPaths(n.children));
		}
	}
	return out;
}

function fileIcon(node: FsTreeNode) {
	if (node.kind === "directory") return <IconFolder size={13} />;
	if (node.category === "image") return <IconImage size={13} />;
	if (node.category === "audio" || node.category === "video") return <IconMusic size={13} />;
	return <IconDoc size={13} />;
}

/** 20×20 微型立绘缩略图（图片加载失败自动降级为朱砂首字方印） */
function MiniCardThumb({ src, name }: { src?: string; name: string }) {
	const [broken, setBroken] = useState(false);
	useEffect(() => {
		setBroken(false);
	}, [src]);
	if (!src || broken) {
		return (
			<span className="v3-mini-seal" aria-hidden="true">
				{monogramChar(name)}
			</span>
		);
	}
	return (
		<img
			className="v3-mini-thumb"
			src={src}
			alt=""
			loading="lazy"
			onError={() => setBroken(true)}
		/>
	);
}

function sameFsScope(a: FsScope | undefined, b: FsScope): boolean {
	if (!a || a.kind !== b.kind) return false;
	if (a.kind === "uploads" && b.kind === "uploads") return true;
	if (a.kind === "workspace" && b.kind === "workspace") return a.workspace === b.workspace;
	if (a.kind === "library" && b.kind === "library") return a.lib === b.lib;
	return false;
}

function exportPanelsJson(charName: string | undefined, panels: RpPanel[], singleName?: string) {
	const data = {
		format: "liyuan-panels",
		version: 1,
		exported: new Date().toISOString(),
		card: charName ?? "",
		panels: panels.map(({ name, kind, content }) => ({ name, kind, content })),
	};
	const blob = new Blob([JSON.stringify(data, null, "\t")], { type: "application/json" });
	const a = document.createElement("a");
	a.href = URL.createObjectURL(blob);
	a.download = `${singleName || charName || "panels"}.liyuan-panels.json`;
	a.click();
	URL.revokeObjectURL(a.href);
}

export function FileExplorerSidebar({
	domain,
	sessionScope = "workspace",
	currentWorkspaceId = null,
	conversationMode = "roleplay",
	charName,
	activePersonaName = "",
	sessions,
	fsSelection,
	fsRevision,
	agentPanels,
	panelBusy = false,
	statusPanelActive = false,
	activeAgentPanelName = null,
	connectOpen = false,
	promptsOpen = false,
	mcpOpen = false,
	personaOverviewOpen = false,
	cardOverviewOpen = false,
	studioCardPath = null,
	historyCardPath = null,
	loreOverviewOpen = false,
	libSkillsOpen = false,
	worldlineActive = false,
	activeWorkspacePanel = null,
	storyCount,
	busy,
	onOpenWorkspacePanel,
	onSelectFs,
	onQuoteRef,
	onOpenSession,
	onNewSessionInChat,
	onOpenWorldline,
	onToggleStatusPanel,
	onToggleAgentPanel,
	onImportPanelsFile,
	onDeleteAgentPanel,
	onSwitchWorkspace,
	onOpenWorkspaceSession,
	onCreateGlobalSession,
	onOpenGlobalSession,
	overviewReturnTick = 0,
	onDeletedWorkspace,
	onOpenConnect,
	onOpenPrompts,
	onOpenMcp,
	onOpenSkillLibrary,
	onOpenCardOverview,
	onOpenCardHistory,
	onOpenCardStudio,
	onOpenPersonaOverview,
	onOpenLoreOverview,
	onRefreshSessions,
	onFsChanged,
	toast,
}: FileExplorerSidebarProps) {
	const { busy: acting, run } = useAction(toast);
	const watchTick = useWatchPanelsTick();
	const locale = useLocale();

	// ── 全局模型状态（与底栏 ComposerModelSwitch 复用同一 /api/models 缓存，零额外请求） ──
	const modelsData = usePanelData(() => apiGet<ModelsResponse>("/api/models"), {
		cacheKey: "/api/models",
		topics: ["models"],
		enabled: domain === "global",
	});
	const agentCfg = usePanelData(() => apiGet<AgentConfigResponse>("/api/agent-config"), {
		cacheKey: "/api/agent-config",
		topics: ["models"],
		enabled: domain === "global",
	});
	const modelStatus = useMemo<{ badge: string; accent: boolean; title: string } | null>(() => {
		const data = modelsData.data;
		if (!data) return null;
		const providers = agentCfg.data?.config?.providers ?? {};
		const hasAnyModel =
			data.models.length > 0 ||
			Object.values(providers).some((p) => Array.isArray(p?.models) && p.models.length > 0);
		if (!hasAnyModel) {
			return {
				badge: t("未配置"),
				accent: true,
				title: t("尚未配置模型，点击添加渠道与密钥"),
			};
		}
		const current = data.current;
		const currentExists = Boolean(
			current &&
				current.id &&
				current.id !== "unknown" &&
				(Boolean(providers[current.provider]?.models?.some((m) => String(m.id) === current.id)) ||
					data.models.some((m) => m.provider === current.provider && m.id === current.id)),
		);
		if (current && currentExists) {
			const storyKey =
				typeof agentCfg.data?.config?.defaultModelEntry === "string"
					? agentCfg.data.config.defaultModelEntry.trim()
					: "";
			const pModels = providers[current.provider]?.models ?? [];
			const matched = pModels.find(
				(m) => String(m.id) === current.id && (!storyKey || (m.label?.trim() || m.id) === storyKey),
			);
			const label = matched?.label?.trim() || current.name || current.id;
			return {
				badge: label,
				accent: false,
				title: t("模型设置 · {name}", { name: `${current.provider}/${current.id}` }),
			};
		}
		return {
			badge: t("未选择"),
			accent: true,
			title: t("尚未选择默认模型，点击前往设置"),
		};
	}, [modelsData.data, agentCfg.data, locale]);

	// ── 工作区两层导航状态（外层总览 overview ↔ 内层详情 detail） ──
	const [wsNavView, setWsNavView] = useState<"overview" | "detail">(() => {
		if (sessionScope === "global" || !currentWorkspaceId) return "overview";
		try {
			return localStorage.getItem("liyuan.wsNavView") === "detail" ? "detail" : "overview";
		} catch {
			return "overview";
		}
	});
	const setWsNavViewPersist = useCallback((next: "overview" | "detail") => {
		setWsNavView(next);
		try {
			localStorage.setItem("liyuan.wsNavView", next);
		} catch {
			/* ignore */
		}
	}, []);
	const prevScopeRef = useRef(sessionScope);
	const prevWsIdRef = useRef(currentWorkspaceId ?? "");
	useEffect(() => {
		const scopeChanged = prevScopeRef.current !== sessionScope;
		const wsChanged = prevWsIdRef.current !== (currentWorkspaceId ?? "");
		prevScopeRef.current = sessionScope;
		prevWsIdRef.current = currentWorkspaceId ?? "";
		if (sessionScope === "global") {
			if (scopeChanged) setWsNavViewPersist("overview");
		} else if (currentWorkspaceId && (scopeChanged || wsChanged)) {
			// 切入具体工作区（含从角色卡库导入/解包或从独立会话切换）时自动落入该工作区详情
			setWsNavViewPersist("detail");
		}
	}, [sessionScope, currentWorkspaceId, setWsNavViewPersist]);
	useEffect(() => {
		if (overviewReturnTick > 0) setWsNavViewPersist("overview");
	}, [overviewReturnTick, setWsNavViewPersist]);

	// ── 外层总览状态：搜索、工作区展开全部、按需加载工作区子会话、独立会话列表 ──
	const [overviewQuery, setOverviewQuery] = useState("");
	const [showAllOverviewWs, setShowAllOverviewWs] = useState(false);
	const [expandedOvWs, setExpandedOvWs] = useState<Set<string>>(() => new Set());
	const [wsSessionsMap, setWsSessionsMap] = useState<Record<string, WorkspaceSessionPreview[]>>({});
	const [wsSessionsLoading, setWsSessionsLoading] = useState<Record<string, boolean>>({});
	const [globalSessions, setGlobalSessions] = useState<GlobalSessionItem[]>([]);
	const [globalSessionsLoading, setGlobalSessionsLoading] = useState(false);
	const [cardPickerOpen, setCardPickerOpen] = useState(false);
	const [cardPickerQuery, setCardPickerQuery] = useState("");
	const [selectedCreateCardPath, setSelectedCreateCardPath] = useState<string | null>(null);
	const [selectedCreateThumbBroken, setSelectedCreateThumbBroken] = useState(false);
	const [libraryCards, setLibraryCards] = useState<LibraryCardArchiveItem[]>([]);
	const [libraryCardsLoading, setLibraryCardsLoading] = useState(false);
	const cardPickerRef = useRef<HTMLDivElement>(null);

	// ── 工作区状态 ──
	const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
	const [activeWsId, setActiveWsId] = useState<string>(currentWorkspaceId ?? "");
	const [tree, setTree] = useState<FsTreeNode[]>([]);
	const [treeLoading, setTreeLoading] = useState(false);
	const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
	const [filterText, setFilterText] = useState("");
	const [libFilterText, setLibFilterText] = useState("");
	const [sessionsOpen, setSessionsOpen] = useState(false);
	const [panelsOpen, setPanelsOpen] = useState(false);
	const [heroCoverFailed, setHeroCoverFailed] = useState(false);

	// ── 左栏展示模式：默认「工坊视角」，随时可一键切回「1:1 原始文件」逃生舱 ──
	const [viewMode, setViewMode] = useState<"studio" | "raw">(() => {
		try {
			return localStorage.getItem("liyuan.sidebarViewMode") === "raw" ? "raw" : "studio";
		} catch {
			return "studio";
		}
	});
	const toggleViewMode = () => {
		setViewMode((prev) => {
			const next = prev === "studio" ? "raw" : "studio";
			try {
				localStorage.setItem("liyuan.sidebarViewMode", next);
			} catch {
				/* ignore */
			}
			return next;
		});
	};
	const isStudio = viewMode === "studio";

	// ── 工作区可搜索切换器 & 「⋯」维护菜单 & 文件树「⋯」菜单 ──
	const [wsPickerOpen, setWsPickerOpen] = useState(false);
	const [wsPickerQuery, setWsPickerQuery] = useState("");
	const wsPickerRef = useRef<HTMLDivElement>(null);
	const [menuOpen, setMenuOpen] = useState(false);
	const [deleteArmed, setDeleteArmed] = useState(false);
	const menuRef = useRef<HTMLDivElement>(null);
	const [treeMenuOpen, setTreeMenuOpen] = useState(false);
	const treeMenuRef = useRef<HTMLDivElement>(null);

	// ── 全局共享仓库状态（全部默认折叠，按需懒加载） ──
	const [expandedLibs, setExpandedLibs] = useState<Set<GlobalLibId>>(() => new Set());
	const [libTrees, setLibTrees] = useState<Partial<Record<GlobalLibId, FsTreeNode[]>>>({});
	const [libLoading, setLibLoading] = useState<Partial<Record<GlobalLibId, boolean>>>({});
	const [expandedLibDirs, setExpandedLibDirs] = useState<Set<string>>(() => new Set());
	const [showAllLibDirs, setShowAllLibDirs] = useState<Set<string>>(() => new Set());
	const expandedLibsRef = useRef<Set<GlobalLibId>>(expandedLibs);
	expandedLibsRef.current = expandedLibs;

	// ── 快捷弹窗状态 ──
	const [modal, setModal] = useState<
		| null
		| { kind: "clone"; name: string; includeSessions: boolean }
		| { kind: "rename-ws"; name: string }
		| { kind: "rename-global-session"; path: string; name: string }
		| { kind: "new-file"; parentDir: string; name: string }
		| { kind: "new-dir"; parentDir: string; name: string }
		| { kind: "rename-node"; relPath: string; name: string }
	>(null);

	const uploadInputRef = useRef<HTMLInputElement>(null);
	const uploadDirRef = useRef<string>("");
	const quickCardInputRef = useRef<HTMLInputElement>(null);
	const quickCardDragDepthRef = useRef(0);
	const [quickCardDragging, setQuickCardDragging] = useState(false);
	const importArchiveInputRef = useRef<HTMLInputElement>(null);
	const importStChatInputRef = useRef<HTMLInputElement>(null);
	const panelImportInputRef = useRef<HTMLInputElement>(null);

	const refreshWorkspaces = useCallback(async () => {
		try {
			const res = await fetchWorkspaces();
			setWorkspaces(res.workspaces ?? []);
			const picked = currentWorkspaceId || res.currentWorkspaceId || res.workspaces[0]?.id || "";
			setActiveWsId(picked);
			return res;
		} catch {
			return null;
		}
	}, [currentWorkspaceId]);

	useEffect(() => {
		void refreshWorkspaces();
	}, [refreshWorkspaces, fsRevision, watchTick]);

	const refreshGlobalSessions = useCallback(async (bypass = false) => {
		setGlobalSessionsLoading(true);
		try {
			const res = await fetchGlobalSessions(bypass);
			setGlobalSessions(res.sessions ?? []);
		} catch {
			// 静默兜底
		} finally {
			setGlobalSessionsLoading(false);
		}
	}, []);

	useEffect(() => {
		if (domain === "workspace" && wsNavView === "overview") {
			void refreshGlobalSessions(true);
		}
	}, [domain, wsNavView, sessionScope, fsRevision, watchTick, sessions, refreshGlobalSessions]);

	const refreshLibraryCards = useCallback(async (bypass = false) => {
		setLibraryCardsLoading(true);
		try {
			if (bypass) apiGetCacheClear("/api/library/cards");
			const res = await fetchLibraryCards();
			const sorted = [...(res.cards ?? [])].sort((a, b) => b.modified - a.modified);
			setLibraryCards(sorted);
		} catch {
			/* ignore */
		} finally {
			setLibraryCardsLoading(false);
		}
	}, []);

	useEffect(() => {
		if (domain === "workspace" && wsNavView === "overview") {
			void refreshLibraryCards();
		}
	}, [domain, wsNavView, fsRevision, watchTick, refreshLibraryCards]);

	useEffect(() => {
		if (!cardPickerOpen) {
			setCardPickerQuery("");
			return;
		}
		void refreshLibraryCards();
		const onDown = (e: MouseEvent) => {
			if (cardPickerRef.current && !cardPickerRef.current.contains(e.target as Node)) {
				setCardPickerOpen(false);
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setCardPickerOpen(false);
		};
		document.addEventListener("mousedown", onDown);
		window.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			window.removeEventListener("keydown", onKey);
		};
	}, [cardPickerOpen, refreshLibraryCards]);

	const filteredLibraryCards = useMemo(() => {
		const q = cardPickerQuery.trim().toLowerCase();
		if (!q) return libraryCards;
		return libraryCards.filter(
			(c) =>
				c.name.toLowerCase().includes(q) ||
				c.fileName.toLowerCase().includes(q) ||
				(c.creator ?? "").toLowerCase().includes(q) ||
				c.tags.some((tg) => tg.toLowerCase().includes(q)),
		);
	}, [libraryCards, cardPickerQuery]);

	const selectedCreateCard = useMemo(
		() => (selectedCreateCardPath ? libraryCards.find((c) => c.path === selectedCreateCardPath) ?? null : null),
		[libraryCards, selectedCreateCardPath],
	);

	useEffect(() => {
		setSelectedCreateThumbBroken(false);
	}, [selectedCreateCardPath]);

	const loadWorkspaceSessions = useCallback(async (wsId: string, bypass = false) => {
		setWsSessionsLoading((prev) => ({ ...prev, [wsId]: true }));
		try {
			const res = await fetchWorkspaceSessionsApi(wsId, 8, bypass);
			setWsSessionsMap((prev) => ({ ...prev, [wsId]: res.sessions ?? [] }));
		} catch {
			setWsSessionsMap((prev) => ({ ...prev, [wsId]: prev[wsId] ?? [] }));
		} finally {
			setWsSessionsLoading((prev) => ({ ...prev, [wsId]: false }));
		}
	}, []);

	const toggleOverviewWorkspaceExpand = useCallback(
		(wsId: string) => {
			setExpandedOvWs((prev) => {
				const next = new Set(prev);
				if (next.has(wsId)) {
					next.delete(wsId);
				} else {
					next.add(wsId);
					void loadWorkspaceSessions(wsId, false);
				}
				return next;
			});
		},
		[loadWorkspaceSessions],
	);

	// 已展开的工作区在会话变更后顺带刷新其子会话列表
	useEffect(() => {
		if (domain !== "workspace" || wsNavView !== "overview" || expandedOvWs.size === 0) return;
		for (const wsId of expandedOvWs) {
			void loadWorkspaceSessions(wsId, true);
		}
	}, [domain, wsNavView, watchTick, sessions, expandedOvWs, loadWorkspaceSessions]);

	useEffect(() => {
		if (!modal) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				setModal(null);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [modal]);

	useEffect(() => {
		if (!wsPickerOpen) {
			setWsPickerQuery("");
			return;
		}
		const onDown = (e: MouseEvent) => {
			if (wsPickerRef.current && !wsPickerRef.current.contains(e.target as Node)) {
				setWsPickerOpen(false);
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setWsPickerOpen(false);
		};
		document.addEventListener("mousedown", onDown);
		window.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			window.removeEventListener("keydown", onKey);
		};
	}, [wsPickerOpen]);

	useEffect(() => {
		if (!menuOpen) {
			setDeleteArmed(false);
			return;
		}
		const onDown = (e: MouseEvent) => {
			if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
				setMenuOpen(false);
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setMenuOpen(false);
		};
		document.addEventListener("mousedown", onDown);
		window.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			window.removeEventListener("keydown", onKey);
		};
	}, [menuOpen]);

	useEffect(() => {
		if (!treeMenuOpen) return;
		const onDown = (e: MouseEvent) => {
			if (treeMenuRef.current && !treeMenuRef.current.contains(e.target as Node)) {
				setTreeMenuOpen(false);
			}
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setTreeMenuOpen(false);
		};
		document.addEventListener("mousedown", onDown);
		window.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			window.removeEventListener("keydown", onKey);
		};
	}, [treeMenuOpen]);

	useEffect(() => {
		if (currentWorkspaceId && currentWorkspaceId !== activeWsId) {
			setActiveWsId(currentWorkspaceId);
		}
	}, [currentWorkspaceId, activeWsId]);

	const activeWs = useMemo(
		() => workspaces.find((w) => w.id === activeWsId) ?? workspaces[0] ?? null,
		[workspaces, activeWsId],
	);

	const wsScope = useMemo<FsScope | null>(
		() => (activeWs ? { kind: "workspace", workspace: activeWs.id } : null),
		[activeWs],
	);

	useEffect(() => {
		setHeroCoverFailed(false);
	}, [activeWs?.id, fsRevision]);

	const loadTree = useCallback(async () => {
		if (!wsScope) {
			setTree([]);
			return;
		}
		setTreeLoading(true);
		try {
			const res = await fsTree(wsScope);
			setTree(res.tree ?? []);
		} catch {
			setTree([]);
		} finally {
			setTreeLoading(false);
		}
	}, [wsScope]);

	useEffect(() => {
		void loadTree();
	}, [loadTree, fsRevision, watchTick]);

	const globalLibs = useMemo(
		() =>
			[
				{
					id: "cards" as const,
					label: t("角色卡库"),
					scope: { kind: "library", lib: "cards" } as FsScope,
					Icon: IconCard,
					manageLabel: t("管理"),
					manageActive: cardOverviewOpen,
					onManage: () => onOpenCardOverview(),
				},
				{
					id: "lorebooks" as const,
					label: t("世界书仓库"),
					scope: { kind: "library", lib: "lorebooks" } as FsScope,
					Icon: IconLorebook,
					manageLabel: t("管理"),
					manageActive: loreOverviewOpen,
					onManage: () => onOpenLoreOverview(),
				},
				{
					id: "presets" as const,
					label: t("预设库"),
					scope: { kind: "library", lib: "presets" } as FsScope,
					Icon: IconLibrary,
					manageLabel: t("管理"),
					manageActive:
						fsSelection?.scope.kind === "library" &&
						fsSelection.scope.lib === "presets" &&
						fsSelection.relPath === "",
					onManage: () =>
						onSelectFs({
							scope: { kind: "library", lib: "presets" },
							scopeLabel: t("预设库"),
							relPath: "",
							kind: "directory",
						}),
				},
				{
					id: "skills" as const,
					label: t("全局技能库"),
					scope: { kind: "library", lib: "skills" } as FsScope,
					Icon: IconPuzzle,
					manageLabel: t("管理"),
					manageActive: libSkillsOpen,
					onManage: () => onOpenSkillLibrary(),
				},
				{
					id: "uploads" as const,
					label: t("素材与上传"),
					scope: { kind: "uploads" } as FsScope,
					Icon: IconUploads,
					manageLabel: t("画廊"),
					manageActive: fsSelection?.scope.kind === "uploads" && fsSelection.relPath === "",
					onManage: () =>
						onSelectFs({
							scope: { kind: "uploads" },
							scopeLabel: t("素材与上传"),
							relPath: "",
							kind: "directory",
						}),
				},
			],
		[
			cardOverviewOpen,
			loreOverviewOpen,
			libSkillsOpen,
			fsSelection,
			onOpenCardOverview,
			onOpenLoreOverview,
			onOpenSkillLibrary,
			onSelectFs,
			locale,
		],
	);

	const loadLibTree = useCallback(async (id: GlobalLibId, bustCache = false) => {
		const scope: FsScope = id === "uploads" ? { kind: "uploads" } : { kind: "library", lib: id };
		if (bustCache) apiGetCacheClear("/api/fs/tree");
		setLibLoading((prev) => ({ ...prev, [id]: true }));
		try {
			const res = await fsTree(scope);
			setLibTrees((prev) => ({ ...prev, [id]: res.tree ?? [] }));
		} catch {
			setLibTrees((prev) => ({ ...prev, [id]: [] }));
		} finally {
			setLibLoading((prev) => ({ ...prev, [id]: false }));
		}
	}, []);

	// 当磁盘改动或刷新触发时，仅静默刷新已展开的全局仓库
	useEffect(() => {
		if (expandedLibsRef.current.size === 0) return;
		for (const id of expandedLibsRef.current) {
			void loadLibTree(id, true);
		}
	}, [fsRevision, watchTick, loadLibTree]);

	const toggleLibRoot = (id: GlobalLibId) => {
		const willOpen = !expandedLibs.has(id);
		setExpandedLibs((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
		if (willOpen && libTrees[id] === undefined) {
			void loadLibTree(id);
		}
	};

	const toggleLibDir = (key: string) => {
		setExpandedLibDirs((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const toggleShowAllLibDir = (key: string) => {
		setShowAllLibDirs((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const visibleTree = useMemo(
		() => filterTreeNodes(tree, filterText, wsScope),
		[tree, filterText, wsScope, locale],
	);
	const hasCoverFile = useMemo(
		() => Boolean(activeWs?.hasCover || tree.some((n) => n.relPath === "cover.png" && n.kind === "file")),
		[activeWs?.hasCover, tree],
	);
	const heroCoverUrl = useMemo(
		() => (wsScope && hasCoverFile && !heroCoverFailed ? fsRawUrl(wsScope, "cover.png", fsRevision) : null),
		[wsScope, hasCoverFile, heroCoverFailed, fsRevision],
	);
	const currentSession = useMemo(() => sessions?.find((s) => s.current) ?? null, [sessions]);
	const filteredWorkspaces = useMemo(() => {
		const q = wsPickerQuery.trim().toLowerCase();
		const sorted = [...workspaces].sort((a, b) => {
			if (a.id === activeWs?.id) return -1;
			if (b.id === activeWs?.id) return 1;
			return (b.modified || 0) - (a.modified || 0);
		});
		if (!q) return sorted;
		return sorted.filter(
			(w) => w.name.toLowerCase().includes(q) || w.id.toLowerCase().includes(q) || w.cardName.toLowerCase().includes(q),
		);
	}, [workspaces, wsPickerQuery, activeWs?.id]);

	const handleSwitchWs = async (wsId: string) => {
		if (!wsId || (sessionScope === "workspace" && wsId === activeWs?.id)) return;
		await run(async () => {
			if (onSwitchWorkspace) {
				await onSwitchWorkspace(wsId);
			} else {
				await switchWorkspaceApi(wsId);
			}
			setActiveWsId(wsId);
			setExpandedDirs(new Set());
			apiGetCacheClear("/api/workspaces");
			apiGetCacheClear("/api/fs");
			bumpWatchPanels();
			onRefreshSessions();
			onFsChanged();
		}, t("已切换工作区"));
	};

	const toggleDir = (relPath: string) => {
		setExpandedDirs((prev) => {
			const next = new Set(prev);
			if (next.has(relPath)) next.delete(relPath);
			else next.add(relPath);
			return next;
		});
	};

	const openWorkspaceNode = (node: FsTreeNode) => {
		if (!wsScope || !activeWs) return;
		if (node.kind === "directory") {
			toggleDir(node.relPath);
			return;
		}
		onSelectFs({
			scope: wsScope,
			scopeLabel: activeWs.name,
			relPath: node.relPath,
			kind: "file",
		});
	};

	const triggerUploadToDir = (dirRel: string) => {
		uploadDirRef.current = dirRel;
		uploadInputRef.current?.click();
	};

	const handleCreateFromLibraryCard = (card: LibraryCardArchiveItem) => {
		setCardPickerOpen(false);
		void run(async () => {
			const res = await createWorkspaceApi({
				action: "from-archive",
				archivePath: card.path,
				mode: sessionScope === "global" ? "roleplay" : conversationMode,
				mountEmbeddedLore: card.hasEmbeddedLore,
				switch: !onSwitchWorkspace,
			});
			setSelectedCreateCardPath(null);
			apiGetCacheClear("/api/library/cards");
			apiGetCacheClear("/api/workspaces");
			apiGetCacheClear("/api/fs");
			setActiveWsId(res.workspace.id);
			setExpandedDirs(new Set());
			if (onSwitchWorkspace) {
				await onSwitchWorkspace(res.workspace.id);
			}
			setWsNavViewPersist("detail");
			await refreshWorkspaces();
			bumpWatchPanels();
			onRefreshSessions();
			onFsChanged();
			toast("info", t("已从「{name}」创建新工作区", { name: res.workspace.meta.name }));
		});
	};

	const handleQuickImportCardFiles = async (fileList: FileList | File[]) => {
		const all = [...fileList];
		const zipFiles = all.filter((f) => /\.zip$/i.test(f.name));
		const cardFiles = all.filter((f) => /\.(png|json)$/i.test(f.name));
		if (zipFiles.length === 0 && cardFiles.length === 0) {
			toast("warning", t("请选择 .png / .json 角色卡或 .liyuan-ws.zip 工作区迁移包"));
			return;
		}
		await run(async () => {
			let lastWorkspaceId = "";
			let lastWorkspaceName = "";
			let importedCards = 0;
			let importedZips = 0;
			let lastLoreInfo: { folder: string; entryCount: number } | null = null;
			for (let i = 0; i < cardFiles.length; i++) {
				const f = cardFiles[i]!;
				const isLastOverall = i === cardFiles.length - 1 && zipFiles.length === 0;
				const res = await importLibraryCardApi(f, {
					createWorkspace: true,
					mountEmbeddedLore: true,
					mode: sessionScope === "global" ? "roleplay" : conversationMode,
					switch: isLastOverall && !onSwitchWorkspace,
				});
				importedCards += 1;
				if (res.workspace?.id) {
					lastWorkspaceId = res.workspace.id;
					lastWorkspaceName = res.workspace.meta.name;
				}
				if (res.archivedLoreBook) {
					lastLoreInfo = {
						folder: res.archivedLoreBook.folder,
						entryCount: res.archivedLoreBook.entryCount,
					};
				}
			}
			for (let i = 0; i < zipFiles.length; i++) {
				const f = zipFiles[i]!;
				const res = await importWorkspaceArchiveApi(f);
				importedZips += 1;
				lastWorkspaceId = res.workspace.id;
				lastWorkspaceName = res.workspace.name;
			}
			apiGetCacheClear("/api/library/cards");
			apiGetCacheClear("/api/library/lorebooks");
			apiGetCacheClear("/api/workspaces");
			apiGetCacheClear("/api/fs");
			if (lastWorkspaceId) {
				setActiveWsId(lastWorkspaceId);
				setExpandedDirs(new Set());
				if (onSwitchWorkspace) {
					await onSwitchWorkspace(lastWorkspaceId);
				} else {
					await switchWorkspaceApi(lastWorkspaceId);
				}
				setWsNavViewPersist("detail");
			}
			await refreshWorkspaces();
			bumpWatchPanels();
			onRefreshSessions();
			onFsChanged();
			if (importedCards > 0 && lastLoreInfo) {
				toast(
					"info",
					t("已创建工作区「{name}」；自带世界书「{book}」（{count} 条）已同步入库", {
						name: lastWorkspaceName || t("角色卡工作区"),
						book: lastLoreInfo.folder,
						count: lastLoreInfo.entryCount,
					}),
				);
			} else if (importedCards > 0) {
				toast(
					"info",
					importedCards > 1
						? t("已导入 {n} 张角色卡并进入「{name}」", { n: importedCards, name: lastWorkspaceName })
						: t("已导入角色卡并进入工作区「{name}」", { name: lastWorkspaceName }),
				);
			} else if (importedZips > 0) {
				toast("info", t("已导入工作区「{name}」", { name: lastWorkspaceName }));
			}
		});
	};

	const submitModal = () => {
		if (!modal) return;
		const cur = modal;
		setModal(null);

		if (cur.kind === "rename-global-session") {
			const clean = cur.name.trim();
			if (!clean) return;
			return run(async () => {
				await renameGlobalSessionApi(cur.path, clean);
				apiGetCacheClear("/api/global-sessions");
				await refreshGlobalSessions(true);
			}, t("已重命名独立会话"));
		}

		if (cur.kind === "clone" && activeWs) {
			return run(async () => {
				const res = await createWorkspaceApi({
					action: "clone",
					sourceWorkspaceId: activeWs.id,
					name: cur.name.trim() || `${activeWs.name}-copy`,
					includeSessionsAndState: cur.includeSessions,
					switch: !onSwitchWorkspace,
				});
				setActiveWsId(res.workspace.id);
				apiGetCacheClear("/api/workspaces");
				apiGetCacheClear("/api/fs");
				onSelectFs(null);
				if (onSwitchWorkspace) {
					await onSwitchWorkspace(res.workspace.id);
				}
				await refreshWorkspaces();
				bumpWatchPanels();
				onRefreshSessions();
				onFsChanged();
			}, t("已克隆新工作区并切换"));
		}

		if (cur.kind === "rename-ws" && activeWs) {
			return run(async () => {
				if (!cur.name.trim()) return;
				await renameWorkspaceApi(activeWs.id, cur.name.trim());
				await refreshWorkspaces();
				onFsChanged();
			}, t("已重命名工作区"));
		}

		if (!wsScope) return;

		if (cur.kind === "new-file") {
			const clean = cur.name.trim().replace(/^\/+/, "");
			if (!clean) return;
			const targetRel = cur.parentDir ? `${cur.parentDir}/${clean}` : clean;
			return run(async () => {
				await fsWriteFile(wsScope, targetRel, "", { createOnly: true });
				apiGetCacheClear("/api/fs");
				await loadTree();
				onFsChanged();
				if (activeWs) {
					onSelectFs({ scope: wsScope, scopeLabel: activeWs.name, relPath: targetRel, kind: "file" });
				}
			}, t("已新建文件"));
		}

		if (cur.kind === "new-dir") {
			const clean = cur.name.trim().replace(/^\/+/, "");
			if (!clean) return;
			const targetRel = cur.parentDir ? `${cur.parentDir}/${clean}` : clean;
			return run(async () => {
				await fsMkdir(wsScope, targetRel);
				apiGetCacheClear("/api/fs");
				setExpandedDirs((prev) => new Set([...prev, targetRel]));
				await loadTree();
				onFsChanged();
			}, t("已新建文件夹"));
		}

		if (cur.kind === "rename-node") {
			const clean = cur.name.trim();
			if (!clean) return;
			const dir = cur.relPath.includes("/") ? cur.relPath.slice(0, cur.relPath.lastIndexOf("/")) : "";
			const toPath = dir ? `${dir}/${clean}` : clean;
			if (toPath === cur.relPath) return;
			return run(async () => {
				await fsRename(wsScope, cur.relPath, toPath);
				apiGetCacheClear("/api/fs");
				await loadTree();
				onFsChanged();
			}, t("已重命名"));
		}
	};

	const renderWorkspaceNodes = (nodes: FsTreeNode[], depth = 0) =>
		nodes.map((node) => {
			const isDir = node.kind === "directory";
			const isExpanded = filterText.trim().length > 0 || expandedDirs.has(node.relPath);
			const isSelected =
				fsSelection?.scope.kind === "workspace" &&
				fsSelection.scope.workspace === activeWs?.id &&
				fsSelection.relPath === node.relPath;

			const rawMeta = wsScope ? getFsDisplayMeta(wsScope, node.relPath, node.kind) : null;
			const displayName = rawMeta?.label ?? node.name;
			const displayTip = rawMeta ? formatFsTooltip(rawMeta, node.relPath) : node.relPath;
			const allowRename = !node.protected && !rawMeta?.systemReserved;

			const handleRowActivate = () => {
				openWorkspaceNode(node);
			};

			return (
				<div key={node.relPath}>
					<div
						className={`ws-session-row v3-tree-row ${isSelected ? "active" : ""}`}
						style={{ paddingLeft: 6 + depth * 12 }}
						onClick={handleRowActivate}
						role="button"
						tabIndex={0}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								handleRowActivate();
							}
						}}
					>
						<span
							className={`v3-tree-chev ${isDir ? "clickable" : ""}`}
							onClick={(e) => {
								if (!isDir) return;
								e.stopPropagation();
								toggleDir(node.relPath);
							}}
						>
							{isDir ? (isExpanded ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />) : null}
						</span>
						<span className="v3-tree-ico">{fileIcon(node)}</span>
						<span className="ws-session-name" title={displayTip}>
							{displayName}
						</span>
						{node.hotInject && <span className="v3-hot-tag">{t("常驻")}</span>}
						<span className="ws-row-acts" onClick={(e) => e.stopPropagation()}>
							{isDir && wsScope && activeWs && (
								<>
									<button
										type="button"
										className="v3-mini-ico"
										title={t("在文件视图中浏览此目录")}
										onClick={() =>
											onSelectFs({
												scope: wsScope,
												scopeLabel: activeWs.name,
												relPath: node.relPath,
												kind: "directory",
											})
										}
									>
										<IconFolderOpen size={11} />
									</button>
									<button
										type="button"
										className="v3-mini-ico"
										title={t("在此目录新建文件")}
										onClick={() => setModal({ kind: "new-file", parentDir: node.relPath, name: "" })}
									>
										<IconPlus size={11} />
									</button>
								</>
							)}
							<button
								type="button"
								className="v3-mini-ico"
								title={t("引用到对话")}
								onClick={() => wsScope && onQuoteRef(wsScope, node.relPath, node.kind, node.diskPath)}
							>
								<IconQuoteRef size={11} />
							</button>
							{allowRename && (
								<button
									type="button"
									className="v3-mini-ico"
									title={t("重命名")}
									onClick={() => setModal({ kind: "rename-node", relPath: node.relPath, name: node.name })}
								>
									<IconEdit size={11} />
								</button>
							)}
						</span>
					</div>
					{isDir && isExpanded && node.children && node.children.length > 0 && renderWorkspaceNodes(node.children, depth + 1)}
				</div>
			);
		});

	const renderLibraryNodes = (
		libId: GlobalLibId,
		scope: FsScope,
		scopeLabel: string,
		nodes: FsTreeNode[],
		parentKey: string,
		depth = 0,
	) => {
		const showAll = showAllLibDirs.has(parentKey);
		const overflow = nodes.length > LIB_VISIBLE_LIMIT;
		const sliced = overflow && !showAll ? nodes.slice(0, LIB_VISIBLE_LIMIT) : nodes;

		return (
			<>
				{sliced.map((node) => {
					const isDir = node.kind === "directory";
					const dirKey = `${libId}:${node.relPath}`;
					const isExpanded = libFilterText.trim().length > 0 || expandedLibDirs.has(dirKey);
					const isSelected = sameFsScope(fsSelection?.scope, scope) && fsSelection?.relPath === node.relPath;
					const rawMeta = getFsDisplayMeta(scope, node.relPath, node.kind);
					const displayName = rawMeta.label;
					const displayTip = formatFsTooltip(rawMeta, node.diskPath || node.relPath);

					return (
						<div key={dirKey}>
							<div
								className={`ws-session-row v3-tree-row ${isSelected ? "active" : ""}`}
								style={{ paddingLeft: 16 + depth * 12 }}
								onClick={() => {
									if (isDir) {
										toggleLibDir(dirKey);
										return;
									}
									onSelectFs({ scope, scopeLabel, relPath: node.relPath, kind: "file" });
								}}
								role="button"
								tabIndex={0}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										if (isDir) {
											toggleLibDir(dirKey);
										} else {
											onSelectFs({ scope, scopeLabel, relPath: node.relPath, kind: "file" });
										}
									}
								}}
							>
								<span
									className={`v3-tree-chev ${isDir ? "clickable" : ""}`}
									onClick={(e) => {
										if (!isDir) return;
										e.stopPropagation();
										toggleLibDir(dirKey);
									}}
								>
									{isDir ? (isExpanded ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />) : null}
								</span>
								<span className="v3-tree-ico">{fileIcon(node)}</span>
								<span className="ws-session-name" title={displayTip}>
									{displayName}
								</span>
								<span className="ws-row-acts" onClick={(e) => e.stopPropagation()}>
									{isDir && (
										<button
											type="button"
											className="v3-mini-ico"
											title={t("在文件视图中浏览此目录")}
											onClick={() => onSelectFs({ scope, scopeLabel, relPath: node.relPath, kind: "directory" })}
										>
											<IconFolderOpen size={11} />
										</button>
									)}
									<button
										type="button"
										className="v3-mini-ico"
										title={t("引用到对话")}
										onClick={() => onQuoteRef(scope, node.relPath, node.kind, node.diskPath)}
									>
										<IconQuoteRef size={11} />
									</button>
								</span>
							</div>
							{isDir && isExpanded && node.children && node.children.length > 0 &&
								renderLibraryNodes(libId, scope, scopeLabel, node.children, dirKey, depth + 1)}
						</div>
					);
				})}
				{overflow && (
					<button
						type="button"
						className="v3-lib-more"
						style={{ paddingLeft: 26 + depth * 12 }}
						onClick={() => toggleShowAllLibDir(parentKey)}
					>
						{showAll ? t("收起其余项") : t("展开其余 {n} 项", { n: nodes.length - LIB_VISIBLE_LIMIT })}
					</button>
				)}
			</>
		);
	};

	const wsStudioActive = Boolean(activeWs && studioCardPath && studioCardPath.endsWith(`/${activeWs.id}`));
	const wsHistoryActive = Boolean(activeWs && historyCardPath && historyCardPath.endsWith(`/${activeWs.id}`));
	const panelTotalCount = 1 + agentPanels.length;

	const renderSessionsAccordion = () => (
		<div className="v3-acc-block">
			<div className="v3-acc-head">
				<button
					type="button"
					className="v3-acc-toggle"
					aria-expanded={sessionsOpen}
					onClick={() => setSessionsOpen((v) => !v)}
				>
					<span className="v3-tree-chev">
						{sessionsOpen ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
					</span>
					<span className="v3-acc-label">{t("会话")}</span>
					{!sessionsOpen && currentSession && (
						<span className="v3-acc-preview">
							{currentSession.name || currentSession.firstMessage?.slice(0, 18) || ""}
						</span>
					)}
					<span className="v3-acc-count">{sessions?.length ?? 0}</span>
				</button>
				<div className="v3-acc-acts">
					{onOpenWorldline && (
						<button
							type="button"
							className={`v3-mini-ico ${worldlineActive ? "active" : ""}`}
							title={t("世界线")}
							aria-label={t("世界线")}
							aria-pressed={worldlineActive}
							onClick={onOpenWorldline}
						>
							<IconWorldline size={12} />
						</button>
					)}
					<button
						type="button"
						className="v3-mini-ico"
						title={t("新建会话")}
						disabled={busy}
						onClick={() => void onNewSessionInChat("", activeWs ? `cards/${activeWs.id}` : undefined)}
					>
						<IconPlus size={12} />
					</button>
				</div>
			</div>
			{sessionsOpen && (
				<div className="v3-acc-body">
					{(sessions ?? []).length === 0 ? (
						<div className="v3-empty-hint">{t("暂无会话")}</div>
					) : (
						(sessions ?? []).map((s) => (
							<button
								key={s.path}
								type="button"
								className={`ws-session-row ${s.current ? "active" : ""}`}
								onClick={() => void onOpenSession(s.path, activeWs ? `cards/${activeWs.id}` : undefined)}
								title={s.name || s.firstMessage || s.path}
							>
								<span className="ws-session-name">
									{s.name || s.firstMessage?.slice(0, 28) || t("未命名会话")}
								</span>
							</button>
						))
					)}
				</div>
			)}
		</div>
	);

	const renderPanelsAccordion = () => (
		<div className="v3-acc-block">
			<div className="v3-acc-head">
				<button
					type="button"
					className="v3-acc-toggle"
					aria-expanded={panelsOpen}
					onClick={() => setPanelsOpen((v) => !v)}
				>
					<span className="v3-tree-chev">
						{panelsOpen ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
					</span>
					<span className="v3-acc-label">{t("局内面板")}</span>
					<span className="v3-acc-count">{panelTotalCount}</span>
				</button>
				<div className="v3-acc-acts">
					<button
						type="button"
						className="v3-mini-ico"
						title={t("导入面板")}
						aria-label={t("导入面板")}
						onClick={() => panelImportInputRef.current?.click()}
					>
						<IconUpload size={11.5} />
					</button>
					{agentPanels.length > 0 && (
						<button
							type="button"
							className="v3-mini-ico"
							title={t("全部导出")}
							aria-label={t("全部导出")}
							onClick={() => exportPanelsJson(charName, agentPanels)}
						>
							<IconDownload size={11.5} />
						</button>
					)}
				</div>
			</div>
			{panelsOpen && (
				<div className="v3-acc-body">
					<button
						type="button"
						className={`ws-session-row ${statusPanelActive ? "active" : ""}`}
						aria-current={statusPanelActive}
						onClick={onToggleStatusPanel}
					>
						<IconStatus size={12.5} />
						<span className="ws-session-name">{t("局内状态")}</span>
					</button>
					{agentPanels.map((p) => {
						const active = activeAgentPanelName === p.name;
						return (
							<div key={p.name} className={`ws-session-row v3-tree-row ${active ? "active" : ""}`}>
								<button
									type="button"
									className="v3-panel-trigger"
									title={p.name}
									aria-current={active}
									onClick={() => onToggleAgentPanel(p.name)}
								>
									<IconDock size={12.5} />
									<span className="ws-session-name">{p.name}</span>
									<span className="v3-panel-kind">{panelKindLabel(p.kind)}</span>
								</button>
								<span className="ws-row-acts">
									<button
										type="button"
										className="v3-mini-ico"
										title={t("导出此面板")}
										aria-label={t("导出此面板")}
										onClick={() => exportPanelsJson(charName, [p], p.name)}
									>
										<IconDownload size={11} />
									</button>
									<ConfirmButton
										className="v3-mini-ico danger"
										disabled={panelBusy}
										title={t("删除此面板")}
										aria-label={t("删除面板「{name}」", { name: p.name })}
										confirmText={t("确认")}
										onConfirm={() => onDeleteAgentPanel(p.name)}
									>
										<IconTrash size={11} />
									</ConfirmButton>
								</span>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);

	const renderTreeMoreMenu = () =>
		wsScope ? (
			<div className="v3-ws-menu-wrap" ref={treeMenuRef}>
				<button
					type="button"
					className={`v3-mini-ico ${treeMenuOpen ? "active" : ""}`}
					title={t("更多文件操作")}
					aria-label={t("更多文件操作")}
					aria-expanded={treeMenuOpen}
					aria-haspopup="menu"
					onClick={() => {
						setMenuOpen(false);
						setTreeMenuOpen((v) => !v);
					}}
				>
					<IconMoreHorizontal size={12.5} />
				</button>
				{treeMenuOpen && (
					<div className="v3-ws-menu" role="menu">
						<button
							type="button"
							className="v3-ws-menu-item"
							role="menuitem"
							onClick={() => {
								setTreeMenuOpen(false);
								setModal({ kind: "new-file", parentDir: "", name: "" });
							}}
						>
							<IconPlus size={12} />
							<span>{t("新建文件")}</span>
						</button>
						<button
							type="button"
							className="v3-ws-menu-item"
							role="menuitem"
							onClick={() => {
								setTreeMenuOpen(false);
								setModal({ kind: "new-dir", parentDir: "", name: "" });
							}}
						>
							<IconFolderPlus size={12} />
							<span>{t("新建文件夹")}</span>
						</button>
						<button
							type="button"
							className="v3-ws-menu-item"
							role="menuitem"
							onClick={() => {
								setTreeMenuOpen(false);
								triggerUploadToDir("");
							}}
						>
							<IconUpload size={12} />
							<span>{t("上传文件到工作区")}</span>
						</button>
						<div className="v3-ws-menu-sep" />
						<button
							type="button"
							className="v3-ws-menu-item"
							role="menuitem"
							onClick={() => {
								setTreeMenuOpen(false);
								setExpandedDirs((prev) => (prev.size > 0 ? new Set() : new Set(collectDirPaths(tree))));
							}}
						>
							<IconFolderOpen size={12} />
							<span>{expandedDirs.size > 0 ? t("收起全部目录") : t("展开全部目录")}</span>
						</button>
						<button
							type="button"
							className="v3-ws-menu-item"
							role="menuitem"
							onClick={() => {
								setTreeMenuOpen(false);
								apiGetCacheClear("/api/fs");
								void loadTree();
							}}
						>
							<IconRefresh size={12} />
							<span>{t("刷新文件树")}</span>
						</button>
						<div className="v3-ws-menu-sep" />
						<button
							type="button"
							className="v3-ws-menu-item"
							role="menuitem"
							onClick={() => {
								setTreeMenuOpen(false);
								void run(async () => {
									await fsOpenInOs(wsScope);
								});
							}}
						>
							<IconExternalLink size={12} />
							<span>{t("在系统文件管理器中打开工作区")}</span>
						</button>
					</div>
				)}
			</div>
		) : null;

	return (
		<div className="v3-explorer-root">
			{/* 隐藏文件选择框 */}
			<input
				ref={uploadInputRef}
				type="file"
				multiple
				style={{ display: "none" }}
				onChange={(e) => {
					const files = e.target.files ? [...e.target.files] : [];
					e.target.value = "";
					if (!wsScope || files.length === 0) return;
					void run(async () => {
						for (const f of files) {
							await fsUpload(wsScope, uploadDirRef.current, f);
						}
						apiGetCacheClear("/api/fs");
						await loadTree();
						onFsChanged();
					}, t("已上传 {n} 个文件", { n: files.length }));
				}}
			/>
			<input
				ref={importArchiveInputRef}
				type="file"
				accept=".zip"
				style={{ display: "none" }}
				onChange={(e) => {
					const file = e.target.files?.[0];
					e.target.value = "";
					if (!file) return;
					void run(async () => {
						const res = await importWorkspaceArchiveApi(file);
						apiGetCacheClear("/api/workspaces");
						apiGetCacheClear("/api/fs");
						await refreshWorkspaces();
						if (onSwitchWorkspace) {
							await onSwitchWorkspace(res.workspace.id);
						} else {
							await switchWorkspaceApi(res.workspace.id);
						}
						setActiveWsId(res.workspace.id);
						bumpWatchPanels();
						onRefreshSessions();
						onFsChanged();
					}, t("已导入工作区迁移包"));
				}}
			/>
			<input
				ref={importStChatInputRef}
				type="file"
				accept=".jsonl"
				style={{ display: "none" }}
				onChange={(e) => {
					const file = e.target.files?.[0];
					e.target.value = "";
					if (!wsScope || !activeWs || !file) return;
					void run(async () => {
						const saved = await fsUpload(wsScope, "memory", file, {
							fileName: "ST.jsonl",
							createOnly: true,
						});
						setExpandedDirs((prev) => new Set([...prev, "memory"]));
						apiGetCacheClear("/api/fs");
						await loadTree();
						onFsChanged();
						onSelectFs({
							scope: wsScope,
							scopeLabel: activeWs.name,
							relPath: saved.relPath,
							kind: "file",
						});
					}, t("已导入酒馆聊天记录（memory/ST.jsonl）"));
				}}
			/>
			<input
				ref={panelImportInputRef}
				type="file"
				accept=".json,application/json"
				style={{ display: "none" }}
				onChange={(e) => {
					const file = e.target.files?.[0];
					e.target.value = "";
					if (!file) return;
					void onImportPanelsFile(file);
				}}
			/>

			{/* 单视角专属滚动主体：彻底隔离「工作区」与「全局空间」 */}
			<div className="v3-explorer-scroll">
				{domain === "workspace" ? (
				wsNavView === "overview" || !activeWs ? (
				/* ── 外层总览：+ 新建独立会话 → 工作区列表（可搜索/按需展开最近会话） → 独立会话列表 ── */
				<section className="v3-section v3-section-overview" aria-label={t("工作区与独立会话总览")}>
					{(() => {
						const ovQ = overviewQuery.trim().toLowerCase();
						const sortedWs = [...workspaces].sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0));
						const matchedWs = ovQ
							? sortedWs.filter(
									(w) => w.name.toLowerCase().includes(ovQ) || w.id.toLowerCase().includes(ovQ),
								)
							: sortedWs;
						const wsCap = ovQ ? 80 : showAllOverviewWs ? matchedWs.length : OVERVIEW_WS_LIMIT;
						const visibleWs = matchedWs.slice(0, wsCap);
						const hiddenWsCount = Math.max(0, matchedWs.length - visibleWs.length);

						const matchedGlobal = ovQ
							? globalSessions.filter((s) => {
									const hay = `${s.name ?? ""} ${s.firstMessage ?? ""} ${s.preview ?? ""}`.toLowerCase();
									return hay.includes(ovQ);
								})
							: globalSessions;

						return (
							<div className="v3-overview-wrap">
								<input
									ref={quickCardInputRef}
									type="file"
									accept=".png,.json,.zip"
									multiple
									hidden
									onChange={(e) => {
										if (e.target.files?.length) void handleQuickImportCardFiles(e.target.files);
										e.target.value = "";
									}}
								/>
								<div className="v3-overview-ctas">
									<div
										className={`v3-ws-hero v3-ov-create-hero ${quickCardDragging ? "dragging" : ""}`}
										onDragEnter={(e) => {
											e.preventDefault();
											quickCardDragDepthRef.current += 1;
											setQuickCardDragging(true);
										}}
										onDragOver={(e) => {
											e.preventDefault();
										}}
										onDragLeave={(e) => {
											e.preventDefault();
											quickCardDragDepthRef.current = Math.max(0, quickCardDragDepthRef.current - 1);
											if (quickCardDragDepthRef.current === 0) setQuickCardDragging(false);
										}}
										onDrop={(e) => {
											e.preventDefault();
											quickCardDragDepthRef.current = 0;
											setQuickCardDragging(false);
											if (!busy && !acting && e.dataTransfer.files?.length) {
												void handleQuickImportCardFiles(e.dataTransfer.files);
											}
										}}
									>
										<button
											type="button"
											className="v3-ws-hero-cover"
											disabled={busy || acting}
											title={
												selectedCreateCard
													? t("已选角色卡「{name}」，点击可切换", { name: selectedCreateCard.name })
													: t("点击展开选择角色卡")
											}
											aria-label={t("选择角色卡创建工作区")}
											onClick={() => setCardPickerOpen((v) => !v)}
										>
											{selectedCreateCard ? (
												/\.png$/i.test(selectedCreateCard.path) && !selectedCreateThumbBroken ? (
													<img
														src={cardArchiveCoverUrl(selectedCreateCard.path)}
														alt={selectedCreateCard.name}
														onError={() => setSelectedCreateThumbBroken(true)}
													/>
												) : (
													<span className="v3-ws-hero-seal" aria-hidden="true">
														{monogramChar(selectedCreateCard.name)}
													</span>
												)
											) : (
												<span className="v3-ws-hero-seal" aria-hidden="true">
													<IconPlus size={18} />
												</span>
											)}
										</button>
										<div className="v3-ws-hero-main">
											<div className="v3-ws-hero-top">
												<div className="v3-ws-picker-wrap" ref={cardPickerRef}>
													<button
														type="button"
														className={`v3-ws-hero-title-btn ${cardPickerOpen ? "open" : ""}`}
														disabled={busy || acting}
														aria-label={t("选择角色卡创建工作区")}
														aria-expanded={cardPickerOpen}
														aria-haspopup="listbox"
														title={
															selectedCreateCard
																? t("已选「{name}」，点击切换角色卡", { name: selectedCreateCard.name })
																: t("点击选择角色卡，选中后点下方「新增」创建工作区")
														}
														onClick={() => setCardPickerOpen((v) => !v)}
													>
														<span className="v3-ws-picker-label">
															{quickCardDragging
																? t("松开导入角色卡")
																: acting
																	? t("正在创建工作区…")
																	: selectedCreateCard
																		? selectedCreateCard.name
																		: t("新增角色卡工作区")}
														</span>
														<IconChevronDown size={12} />
													</button>
													{cardPickerOpen && (
														<div className="v3-ws-picker-pop" role="listbox" aria-label={t("选择角色卡创建工作区")}>
															<div className="v3-ws-picker-search">
																<IconSearch size={12} />
																<input
																	type="search"
																	autoFocus
																	value={cardPickerQuery}
																	onChange={(e) => setCardPickerQuery(e.target.value)}
																	placeholder={t("搜索角色卡…")}
																/>
																{libraryCards.length > 0 && (
																	<span className="v3-ws-picker-count">
																		{t("{n} 张", { n: libraryCards.length })}
																	</span>
																)}
															</div>
															<div className="v3-ws-picker-list">
																{libraryCardsLoading && libraryCards.length === 0 ? (
																	<div className="v3-empty-hint">{t("读取中…")}</div>
																) : filteredLibraryCards.length === 0 ? (
																	<div className="v3-empty-hint">
																		{libraryCards.length === 0
																			? t("角色卡库为空，可点击下方导入或空白新建")
																			: t("没有匹配的角色卡")}
																	</div>
																) : (
																	filteredLibraryCards.map((c) => {
																		const isSel = c.path === selectedCreateCardPath;
																		const thumb = /\.png$/i.test(c.path)
																			? cardArchiveCoverUrl(c.path)
																			: undefined;
																		return (
																			<button
																				key={c.path}
																				type="button"
																				role="option"
																				aria-selected={isSel}
																				className={`v3-ws-picker-item ${isSel ? "active" : ""}`}
																				title={c.name}
																				onClick={() => {
																					setSelectedCreateCardPath(isSel ? null : c.path);
																					setCardPickerOpen(false);
																				}}
																			>
																				<MiniCardThumb src={thumb} name={c.name} />
																				<span className="ws-session-name">{c.name}</span>
																				{isSel && <IconCheck size={12} />}
																			</button>
																		);
																	})
																)}
															</div>
															<div className="v3-ws-picker-foot">
																<button
																	type="button"
																	className="v3-ws-picker-foot-btn"
																	onClick={() => {
																		setSelectedCreateCardPath(null);
																		setCardPickerOpen(false);
																		onOpenCardOverview({ create: true });
																	}}
																>
																	<IconPlus size={11.5} /> {t("空白新建")}
																</button>
																<button
																	type="button"
																	className="v3-ws-picker-foot-btn"
																	onClick={() => {
																		setCardPickerOpen(false);
																		quickCardInputRef.current?.click();
																	}}
																>
																	<IconUpload size={11.5} /> {t("导入角色卡")}
																</button>
															</div>
														</div>
													)}
												</div>
											</div>
											<div className="v3-ws-hero-sub">
												<button
													type="button"
													className={`v3-hero-chip ${selectedCreateCard ? "active" : ""}`}
													disabled={busy || acting}
													title={
														selectedCreateCard
															? t("基于「{name}」新增工作区并进入", { name: selectedCreateCard.name })
															: t("未选角色卡时点击将打开空白新建，也可先点上方选一张卡")
													}
													onClick={() => {
														if (selectedCreateCard) {
															handleCreateFromLibraryCard(selectedCreateCard);
														} else {
															onOpenCardOverview({ create: true });
														}
													}}
												>
													<IconPlus size={11} />
													<span>{t("新增")}</span>
												</button>
												<button
													type="button"
													className="v3-hero-chip"
													disabled={busy || acting}
													title={t("选择本地 .png / .json 角色卡或 .liyuan-ws.zip 迁移包，一步建好进入")}
													onClick={() => quickCardInputRef.current?.click()}
												>
													<IconUpload size={11} />
													<span>{t("导入")}</span>
												</button>
												<button
													type="button"
													className={`v3-hero-chip ${cardOverviewOpen ? "active" : ""}`}
													disabled={busy || acting}
													title={t("打开角色卡库挑选已有原包解包")}
													onClick={() => onOpenCardOverview()}
												>
													<IconCard size={11} />
													<span>{t("角色卡库")}</span>
												</button>
											</div>
										</div>
									</div>

									<button
										type="button"
										className="v3-overview-new-btn"
										disabled={busy || acting}
										onClick={() => {
											void run(async () => {
												await onCreateGlobalSession?.();
												await refreshGlobalSessions(true);
											});
										}}
									>
										<IconNewChat size={15} />
										<span>{t("新建独立会话")}</span>
									</button>
								</div>

								<div className="v3-overview-search">
									<IconSearch size={12.5} />
									<input
										type="search"
										value={overviewQuery}
										onChange={(e) => setOverviewQuery(e.target.value)}
										placeholder={t("搜索工作区或独立会话…")}
									/>
								</div>

								{/* ── 工作区区 ── */}
								<div className="v3-overview-section">
									<div className="v3-overview-head">
										<span className="v3-overview-head-title">
											<span>{t("工作区")}</span>
											{workspaces.length > 0 && (
												<span className="v3-overview-head-count">{workspaces.length}</span>
											)}
										</span>
									</div>

									<div className="v3-overview-list">
										{visibleWs.length === 0 ? (
											<div className="v3-ov-empty">
												{workspaces.length === 0
													? t("暂无工作区，点击上方「新增角色卡工作区」导入或新建。")
													: t("没有匹配的工作区")}
											</div>
										) : (
											visibleWs.map((w) => {
												const isCurWs = sessionScope === "workspace" && w.id === activeWs?.id;
												const isExp = expandedOvWs.has(w.id);
												const wThumb = w.hasCover
													? fsRawUrl({ kind: "workspace", workspace: w.id }, "cover.png")
													: undefined;
												const subList = wsSessionsMap[w.id];
												const subLoading = Boolean(wsSessionsLoading[w.id]);

												const enterWorkspace = () => {
													if (sessionScope === "workspace" && w.id === activeWs?.id) {
														setWsNavViewPersist("detail");
														return;
													}
													void (async () => {
														await handleSwitchWs(w.id);
														setWsNavViewPersist("detail");
													})();
												};

												return (
													<div key={w.id} className="v3-ov-ws-group">
														<div
															className={`v3-ov-ws-row ${isCurWs ? "active" : ""}`}
															role="button"
															tabIndex={0}
															title={w.name}
															onClick={enterWorkspace}
															onKeyDown={(e) => {
																if (e.key === "Enter" || e.key === " ") {
																	e.preventDefault();
																	enterWorkspace();
																}
															}}
														>
															<button
																type="button"
																className="v3-ov-ws-chev"
																aria-expanded={isExp}
																aria-label={isExp ? t("收起工作区会话") : t("展开工作区最近会话")}
																title={isExp ? t("收起最近会话") : t("展开最近会话")}
																onClick={(e) => {
																	e.stopPropagation();
																	toggleOverviewWorkspaceExpand(w.id);
																}}
															>
																{isExp ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
															</button>
															<MiniCardThumb src={wThumb} name={w.name} />
															<span className="v3-ov-ws-name">{w.name}</span>
															<span className="v3-ov-ws-enter" aria-hidden="true">
																<IconChevronRight size={11.5} />
															</span>
														</div>

														{isExp && (
															<div className="v3-ov-ws-children">
																{subLoading && !subList ? (
																	<div className="v3-ov-empty">{t("读取会话中…")}</div>
																) : !subList || subList.length === 0 ? (
																	<div className="v3-ov-empty">{t("暂无历史会话")}</div>
																) : (
																	subList.map((s) => {
																		const title =
																			s.name ||
																			s.firstMessage?.replace(/\s+/g, " ").trim().slice(0, 32) ||
																			t("未命名会话");
																		return (
																			<button
																				key={s.path || s.id}
																				type="button"
																				className={`v3-ov-sub-row ${s.current ? "active" : ""}`}
																				title={s.preview || title}
																				disabled={busy || acting}
																				onClick={() => {
																					void run(async () => {
																						if (onOpenWorkspaceSession) {
																							await onOpenWorkspaceSession(w.id, s.path);
																						} else {
																							await switchWorkspaceApi(w.id, {
																								switchSession: true,
																								sessionPath: s.path,
																							});
																						}
																						setActiveWsId(w.id);
																						setWsNavViewPersist("detail");
																						onRefreshSessions();
																					});
																				}}
																			>
																				<span className="v3-ov-sub-title">{title}</span>
																				<span className={`v3-ov-mode-pill ${s.mode === "agent" ? "agent" : ""}`}>
																					{s.mode === "agent" ? t("写作") : t("扮演")}
																				</span>
																				{s.modified > 0 && (
																					<span className="v3-ov-time">{formatCompactRelTime(s.modified)}</span>
																				)}
																			</button>
																		);
																	})
																)}
															</div>
														)}
													</div>
												);
											})
										)}

										{!ovQ && matchedWs.length > OVERVIEW_WS_LIMIT && (
											<button
												type="button"
												className="v3-ov-more-btn"
												onClick={() => setShowAllOverviewWs((v) => !v)}
											>
												{showAllOverviewWs
													? t("收起至最近 {n} 部", { n: OVERVIEW_WS_LIMIT })
													: t("展开全部 {n} 部工作区", { n: matchedWs.length })}
											</button>
										)}
										{ovQ && hiddenWsCount > 0 && (
											<div className="v3-ov-empty">
												{t("还有 {n} 部匹配工作区，请输入更精确关键词筛选", { n: hiddenWsCount })}
											</div>
										)}
									</div>
								</div>

								{/* ── 独立会话区（不绑定任何工作区） ── */}
								<div className="v3-overview-section">
									<div className="v3-overview-head">
										<span className="v3-overview-head-title">
											<span>{t("独立会话")}</span>
											{globalSessions.length > 0 && (
												<span className="v3-overview-head-count">{globalSessions.length}</span>
											)}
										</span>
										<span className="v3-overview-head-acts">
											<button
												type="button"
												className="v3-mini-ico"
												title={t("新建独立会话")}
												aria-label={t("新建独立会话")}
												disabled={busy || acting}
												onClick={() => {
													void run(async () => {
														await onCreateGlobalSession?.();
														await refreshGlobalSessions(true);
													});
												}}
											>
												<IconPlus size={12.5} />
											</button>
										</span>
									</div>

									<div className="v3-overview-list">
										{globalSessionsLoading && globalSessions.length === 0 ? (
											<div className="v3-ov-empty">{t("读取中…")}</div>
										) : matchedGlobal.length === 0 ? (
											<div className="v3-ov-empty">
												{ovQ
													? t("没有匹配的独立会话")
													: t("不绑定具体工作区，直接全局对话、移植预设或整理资产。")}
											</div>
										) : (
											matchedGlobal.map((s) => {
												const title =
													s.name ||
													s.firstMessage?.replace(/\s+/g, " ").trim().slice(0, 32) ||
													t("新独立会话");
												const isCur = sessionScope === "global" && s.current;
												return (
													<div
														key={s.path || s.id}
														className={`v3-ov-gs-row ${isCur ? "active" : ""}`}
														role="button"
														tabIndex={0}
														title={s.preview || title}
														onClick={() => {
															if (!s.path) return;
															void run(async () => {
																await onOpenGlobalSession?.(s.path);
																await refreshGlobalSessions(true);
															});
														}}
														onKeyDown={(e) => {
															if (e.key === "Enter" || e.key === " ") {
																e.preventDefault();
																if (!s.path) return;
																void run(async () => {
																	await onOpenGlobalSession?.(s.path);
																	await refreshGlobalSessions(true);
																});
															}
														}}
													>
														<span className="v3-ov-gs-title">{title}</span>
														{s.modified > 0 && (
															<span className="v3-ov-time">{formatCompactRelTime(s.modified)}</span>
														)}
														{s.path && (
															<span className="v3-ov-gs-acts" onClick={(e) => e.stopPropagation()}>
																<button
																	type="button"
																	className="v3-mini-ico"
																	title={t("重命名独立会话")}
																	aria-label={t("重命名独立会话")}
																	disabled={busy || acting}
																	onClick={() =>
																		setModal({
																			kind: "rename-global-session",
																			path: s.path,
																			name: s.name || s.firstMessage?.slice(0, 32) || "",
																		})
																	}
																>
																	<IconEdit size={11} />
																</button>
																<ConfirmButton
																	className="v3-mini-ico danger"
																	disabled={busy || acting}
																	title={t("删除独立会话")}
																	aria-label={t("删除独立会话")}
																	confirmText={t("删")}
																	onConfirm={() =>
																		run(async () => {
																			await deleteGlobalSessionApi(s.path);
																			apiGetCacheClear("/api/global-sessions");
																			await refreshGlobalSessions(true);
																		}, t("已删除独立会话"))
																	}
																>
																	<IconTrash size={11} />
																</ConfirmButton>
															</span>
														)}
													</div>
												);
											})
										)}
									</div>
								</div>
							</div>
						);
					})()}
				</section>
				) : (
				<section className="v3-section v3-section-ws" aria-label={t("当前工作区")}>
					{/* 轻量返回外层总览条（不改变下方现有工作区详情布局） */}
					<div className="v3-ws-back-bar">
						<button
							type="button"
							className="v3-ws-back-btn"
							onClick={() => setWsNavViewPersist("overview")}
							title={t("返回工作区与独立会话总览")}
						>
							<IconBack size={13} />
							<span>{t("返回总览")}</span>
						</button>
						<span className="v3-ws-back-meta">{t("工作区详情")}</span>
					</div>
					{/* 作品名片头：封面缩略图 + 可搜索作品切换器 + 表单/历史直达 + 「⋯」菜单 */}
					<div className="v3-ws-hero">
						<button
							type="button"
							className="v3-ws-hero-cover"
							disabled={!activeWs}
							title={hasCoverFile ? t("查看角色封面") : t("前往卡表单上传封面")}
							onClick={() => {
								if (!activeWs || !wsScope) return;
								if (hasCoverFile) {
									onSelectFs({
										scope: wsScope,
										scopeLabel: activeWs.name,
										relPath: "cover.png",
										kind: "file",
									});
								} else {
									onOpenCardStudio(`cards/${activeWs.id}`);
								}
							}}
						>
							{heroCoverUrl ? (
								<img
									src={heroCoverUrl}
									alt={activeWs?.name || ""}
									onError={() => setHeroCoverFailed(true)}
								/>
							) : (
								<span className="v3-ws-hero-seal" aria-hidden="true">
									{monogramChar(activeWs?.name || "")}
								</span>
							)}
						</button>

						<div className="v3-ws-hero-main">
							<div className="v3-ws-hero-top">
								<div className="v3-ws-picker-wrap" ref={wsPickerRef}>
									<button
										type="button"
										className={`v3-ws-hero-title-btn ${wsPickerOpen ? "open" : ""}`}
										disabled={busy || acting || workspaces.length === 0}
										aria-label={t("切换当前工作区")}
										aria-expanded={wsPickerOpen}
										aria-haspopup="listbox"
										title={activeWs?.name || t("暂无工作区")}
										onClick={() => {
											setMenuOpen(false);
											setTreeMenuOpen(false);
											setWsPickerOpen((v) => !v);
										}}
									>
										<span className="v3-ws-picker-label">{activeWs?.name || t("暂无工作区")}</span>
										<IconChevronDown size={12} />
									</button>
									{wsPickerOpen && (
										<div className="v3-ws-picker-pop" role="listbox" aria-label={t("切换当前工作区")}>
											<div className="v3-ws-picker-search">
												<IconSearch size={12} />
												<input
													type="search"
													autoFocus
													value={wsPickerQuery}
													onChange={(e) => setWsPickerQuery(e.target.value)}
													placeholder={t("搜索工作区…")}
												/>
											</div>
											<div className="v3-ws-picker-list">
												{filteredWorkspaces.length === 0 ? (
													<div className="v3-empty-hint">{t("没有匹配的工作区")}</div>
												) : (
													filteredWorkspaces.map((w) => {
														const isCur = w.id === activeWs?.id;
														const wThumb = w.hasCover
															? fsRawUrl({ kind: "workspace", workspace: w.id }, "cover.png")
															: undefined;
														return (
															<button
																key={w.id}
																type="button"
																role="option"
																aria-selected={isCur}
																className={`v3-ws-picker-item ${isCur ? "active" : ""}`}
																title={w.name}
																onClick={() => {
																	setWsPickerOpen(false);
																	void handleSwitchWs(w.id);
																}}
															>
																<MiniCardThumb src={wThumb} name={w.name} />
																<span className="ws-session-name">{w.name}</span>
																{isCur && <IconCheck size={12} />}
															</button>
														);
													})
												)}
											</div>
											<div className="v3-ws-picker-foot">
												<button
													type="button"
													className="v3-ws-picker-foot-btn"
													onClick={() => {
														setWsPickerOpen(false);
														onOpenCardOverview({ create: true });
													}}
												>
													<IconPlus size={11.5} /> {t("空白新建")}
												</button>
												<button
													type="button"
													className="v3-ws-picker-foot-btn"
													onClick={() => {
														setWsPickerOpen(false);
														onOpenCardOverview();
													}}
												>
													<IconCard size={11.5} /> {t("角色卡库")}
												</button>
											</div>
										</div>
									)}
								</div>

								<button
									type="button"
									className="v3-mini-ico"
									title={t("新增角色卡工作区")}
									aria-label={t("新增角色卡工作区")}
									disabled={busy || acting}
									onClick={() => {
										setWsPickerOpen(false);
										setMenuOpen(false);
										setTreeMenuOpen(false);
										onOpenCardOverview();
									}}
								>
									<IconPlus size={13} />
								</button>

								<div className="v3-ws-menu-wrap" ref={menuRef}>
									<button
										type="button"
										className={`v3-mini-ico ${menuOpen ? "active" : ""}`}
										title={t("更多工作区操作")}
										aria-label={t("更多工作区操作")}
										aria-expanded={menuOpen}
										aria-haspopup="menu"
										disabled={busy || acting}
										onClick={() => {
											setTreeMenuOpen(false);
											setMenuOpen((v) => !v);
										}}
									>
										<IconMoreHorizontal size={13} />
									</button>
									{menuOpen && (
										<div className="v3-ws-menu" role="menu">
											{activeWs && (
												<>
													<button
														type="button"
														className="v3-ws-menu-item"
														role="menuitem"
														onClick={() => {
															setMenuOpen(false);
															setModal({ kind: "clone", name: `${activeWs.name}-2`, includeSessions: false });
														}}
													>
														{t("克隆工作区")}
													</button>
													<button
														type="button"
														className="v3-ws-menu-item"
														role="menuitem"
														onClick={() => {
															setMenuOpen(false);
															setModal({ kind: "rename-ws", name: activeWs.name });
														}}
													>
														{t("重命名工作区")}
													</button>
													<div className="v3-ws-menu-sep" />
													<button
														type="button"
														className="v3-ws-menu-item"
														role="menuitem"
														onClick={() => {
															setMenuOpen(false);
															importStChatInputRef.current?.click();
														}}
													>
														{t("导入酒馆记录（ST.jsonl）")}
													</button>
												</>
											)}
											<button
												type="button"
												className="v3-ws-menu-item"
												role="menuitem"
												onClick={() => {
													setMenuOpen(false);
													importArchiveInputRef.current?.click();
												}}
											>
												{t("导入工作区迁移包")}
											</button>
											{activeWs && (
												<button
													type="button"
													className="v3-ws-menu-item"
													role="menuitem"
													onClick={() => {
														setMenuOpen(false);
														void run(
															() => downloadWorkspaceArchive(activeWs.id, { fallbackName: activeWs.name }),
															t("已导出工作区迁移包"),
														);
													}}
												>
													{t("导出工作区迁移包")}
												</button>
											)}
											{activeWs && (
												<>
													<div className="v3-ws-menu-sep" />
													<button
														type="button"
														className={`v3-ws-menu-item danger ${deleteArmed ? "armed" : ""}`}
														role="menuitem"
														onClick={() => {
															if (!deleteArmed) {
																setDeleteArmed(true);
																return;
															}
															setMenuOpen(false);
															void run(async () => {
																const deletedId = activeWs.id;
																await deleteWorkspaceApi(deletedId);
																apiGetCacheClear("/api/workspaces");
																apiGetCacheClear("/api/fs");
																const res = await refreshWorkspaces();
																const nextWsId = res?.currentWorkspaceId || res?.workspaces?.[0]?.id || null;
																setActiveWsId(nextWsId ?? "");
																onDeletedWorkspace?.(deletedId, nextWsId);
																bumpWatchPanels();
																onRefreshSessions();
																onFsChanged();
															}, t("已删除工作区"));
														}}
													>
														<IconTrash size={12} />
														<span>{deleteArmed ? t("再次点击确认删除") : t("删除工作区")}</span>
													</button>
												</>
											)}
										</div>
									)}
								</div>
							</div>

							{activeWs && (
								<div className="v3-ws-hero-sub">
									<button
										type="button"
										className={`v3-hero-chip ${wsStudioActive ? "active" : ""}`}
										title={t("角色卡结构化表单与打包导出")}
										onClick={() => onOpenCardStudio(`cards/${activeWs.id}`)}
									>
										<IconEdit size={11} />
										<span>{t("卡表单")}</span>
									</button>
									<button
										type="button"
										className={`v3-hero-chip ${wsHistoryActive ? "active" : ""}`}
										title={t("工作区版本历史与检查点回退")}
										onClick={() => onOpenCardHistory(`cards/${activeWs.id}`)}
									>
										<IconHistory size={11} />
										<span>{t("版本历史")}</span>
									</button>
									{workspaces.length > 1 && (
										<span className="v3-hero-total" title={t("共 {n} 部作品", { n: workspaces.length })}>
											{t("{n} 部", { n: workspaces.length })}
										</span>
									)}
								</div>
							)}
						</div>
					</div>

					{/* 搜索框 + 更多文件操作 + [工坊 / 原始文件] 一键切换逃生舱 */}
					{activeWs && wsScope && (
						<div className="v3-search-toolbar">
							<div className="v3-search-box">
								<IconSearch size={12} />
								<input
									type="search"
									value={filterText}
									onChange={(e) => setFilterText(e.target.value)}
									placeholder={isStudio ? t("搜索设定、章节或素材…") : t("筛选工作区文件…")}
								/>
							</div>
							{!isStudio && renderTreeMoreMenu()}
							<button
								type="button"
								className={`v3-view-switch-btn ${!isStudio ? "active" : ""}`}
								aria-pressed={!isStudio}
								title={isStudio ? t("切换到 1:1 原始文件浏览器") : t("返回创作工坊视角")}
								aria-label={isStudio ? t("切换到 1:1 原始文件浏览器") : t("返回创作工坊视角")}
								onClick={toggleViewMode}
							>
								<IconFolderTree size={12.5} />
								<span>{isStudio ? t("文件视图") : t("返回工坊")}</span>
							</button>
						</div>
					)}

					{isStudio ? (
						/* ── 创作工坊视角：纯粹一级功能导航（L1），点击一律向右展开 360px 功能侧栏（L2） ── */
						activeWs && wsScope && (() => {
							const q = filterText.trim().toLowerCase();
							const dirCount = (relPath: string, filterFn?: (n: FsTreeNode) => boolean): number => {
								const hit = tree.find((n) => n.relPath === relPath && n.kind === "directory");
								const ch = hit?.children ?? [];
								return filterFn ? ch.filter(filterFn).length : ch.length;
							};
							const storyTotal =
								typeof storyCount === "number" && storyCount > 0
									? storyCount
									: dirCount("story", (n) => n.kind === "file" && /\.(?:md|markdown|txt)$/i.test(n.name));
							const countArtifactFiles = (nodes: FsTreeNode[]): number => {
								let sum = 0;
								for (const n of nodes) {
									if (n.name.startsWith(".") || /\.bak(?:\.|$)/i.test(n.name)) continue;
									if (n.kind === "directory") sum += countArtifactFiles(n.children ?? []);
									else sum += 1;
								}
								return sum;
							};
							const dedicatedRoots = new Set(["story", "profile", "greetings", "lore", "preset", "panels", "cover.png", "card.json", "ui", "scripts", "skills"]);
							const artifactTotal = countArtifactFiles(
								tree.filter((n) => !dedicatedRoots.has(n.relPath.toLowerCase())),
							);
							const greetingsTotal = dirCount("greetings", (n) => n.kind === "file" && /\.(?:md|markdown|txt)$/i.test(n.name));
							const loreTotal = dirCount("lore", (n) => n.kind === "directory");

							interface StudioNavItem {
								key: string;
								label: string;
								keywords: string;
								Icon: typeof IconSessions;
								active: boolean;
								badge?: string;
								badgeAccent?: boolean;
								onClick: () => void;
								quickAction?: React.ReactNode;
							}

							const groups: Array<{ title: string; items: StudioNavItem[] }> = [
								{
									title: t("剧情与演出"),
									items: [
										{
											key: "ws-sessions",
											label: t("会话"),
											keywords: "session chat 会话 对话 聊天", // i18n-ignore
											Icon: IconSessions,
											active: activeWorkspacePanel === "ws-sessions",
											badge: String(sessions?.length ?? 0),
											onClick: () => onOpenWorkspacePanel?.("ws-sessions"),
											quickAction: (
												<button
													type="button"
													className="v3-mini-ico"
													title={t("新建会话")}
													disabled={busy}
													onClick={(e) => {
														e.stopPropagation();
														void onNewSessionInChat("", `cards/${activeWs.id}`);
													}}
												>
													<IconPlus size={11.5} />
												</button>
											),
										},
										...(onOpenWorldline
											? [
													{
														key: "ws-worldline",
														label: t("世界线"),
														keywords: "worldline branch tree save fork 世界线 分支 存档 回档", // i18n-ignore
														Icon: IconWorldline,
														active: worldlineActive,
														onClick: () => onOpenWorldline(),
													},
												]
											: []),
										{
											key: "ws-story",
											label: t("故事正文"),
											keywords: "story chapter novel 故事 正文 章节 目录", // i18n-ignore
											Icon: IconBookText,
											active: activeWorkspacePanel === "ws-story",
											badge: storyTotal > 0 ? t("{n} 章", { n: storyTotal }) : undefined,
											onClick: () => onOpenWorkspacePanel?.("ws-story"),
										},
										{
											key: "ws-panels",
											label: t("局内面板"),
											keywords: "panels status state 面板 状态 名录", // i18n-ignore
											Icon: IconDock,
											active: activeWorkspacePanel === "ws-panels" || statusPanelActive,
											badge: String(panelTotalCount),
											onClick: () => onOpenWorkspacePanel?.("ws-panels"),
										},
									],
								},
								{
									title: t("剧本与设定"),
									items: [
										{
											key: "ws-profile",
											label: t("角色设定"),
											keywords: "profile card cover description personality 角色 设定 封面 人设", // i18n-ignore
											Icon: IconPersona,
											active: activeWorkspacePanel === "ws-profile",
											onClick: () => onOpenWorkspacePanel?.("ws-profile"),
										},
										{
											key: "ws-greetings",
											label: t("开场白"),
											keywords: "greetings first message 开场白 备选", // i18n-ignore
											Icon: IconSparkles,
											active: activeWorkspacePanel === "ws-greetings",
											badge: greetingsTotal > 0 ? t("{n} 条", { n: greetingsTotal }) : undefined,
											onClick: () => onOpenWorkspacePanel?.("ws-greetings"),
										},
										{
											key: "ws-lore",
											label: t("世界书"),
											keywords: "lore lorebook worldinfo 世界书 词条 设定集", // i18n-ignore
											Icon: IconLorebook,
											active: activeWorkspacePanel === "ws-lore",
											badge: loreTotal > 0 ? t("{n} 本", { n: loreTotal }) : undefined,
											onClick: () => onOpenWorkspacePanel?.("ws-lore"),
										},
									],
								},
								{
									title: t("文档与产物"),
									items: [
										{
											key: "ws-artifacts",
											label: t("文档与产物"),
											keywords: "artifacts docs memory notes outline st.jsonl 文档 产物 资料 记忆 笔记 大纲 酒馆记录", // i18n-ignore
											Icon: IconBookmark,
											active: activeWorkspacePanel === "ws-artifacts",
											badge: artifactTotal > 0 ? t("{n} 项", { n: artifactTotal }) : undefined,
											onClick: () => onOpenWorkspacePanel?.("ws-artifacts"),
										},
									],
								},
							];

							const filteredGroups = q
								? groups
										.map((g) => ({
											...g,
											items: g.items.filter(
												(it) =>
													it.label.toLowerCase().includes(q) || it.keywords.toLowerCase().includes(q),
											),
										}))
										.filter((g) => g.items.length > 0)
								: groups;

							// 工坊真搜索：同时按文件名与路径检索当前工作区全部文件（前 12 条），一键直开
							const matchedFiles: FsTreeNode[] = [];
							if (q) {
								const walkFiles = (nodes: FsTreeNode[]) => {
									for (const n of nodes) {
										if (matchedFiles.length >= 12) return;
										if (n.kind === "file") {
											if (
												n.name.toLowerCase().includes(q) ||
												n.relPath.toLowerCase().includes(q)
											) {
												matchedFiles.push(n);
											}
										} else if (n.children?.length) {
											walkFiles(n.children);
										}
									}
								};
								walkFiles(tree);
							}

							return (
								<div className="v3-studio-groups">
									{filteredGroups.length === 0 && matchedFiles.length === 0 ? (
										<div className="v3-empty-hint v3-studio-search-fallback">
											<span>{t("未找到包含「{q}」的入口或文件", { q: filterText.trim() })}</span>
											<button
												type="button"
												className="v3-link-btn"
												onClick={() => setViewMode("raw")}
											>
												{t("切到原始文件视图")}
											</button>
										</div>
									) : (
										<>
										{filteredGroups.map((g) => (
											<div key={g.title} className="v3-studio-group">
												<div className="v3-studio-group-head">{g.title}</div>
												<div className="v3-studio-nav-list">
													{g.items.map((item) => {
														const NavIcon = item.Icon;
														return (
															<div
																key={item.key}
																className={`v3-studio-nav-row ${item.active ? "active" : ""}`}
																role="button"
																tabIndex={0}
																aria-current={item.active}
																onClick={item.onClick}
																onKeyDown={(e) => {
																	if (e.key === "Enter" || e.key === " ") {
																		e.preventDefault();
																		item.onClick();
																	}
																}}
															>
																<span className="v3-studio-nav-ico">
																	<NavIcon size={14} />
																</span>
																<span className="ws-session-name">{item.label}</span>
																{item.badge && (
																	<span className={item.badgeAccent ? "v3-hot-tag" : "v3-studio-badge"}>
																		{item.badge}
																	</span>
																)}
																{item.quickAction && (
																	<span className="v3-studio-nav-quick" onClick={(e) => e.stopPropagation()}>
																		{item.quickAction}
																	</span>
																)}
																<span className="v3-studio-nav-arrow" aria-hidden="true">
																	<IconChevronRight size={11.5} />
																</span>
															</div>
														);
													})}
												</div>
											</div>
										))}
										{matchedFiles.length > 0 && (
											<div className="v3-studio-group">
												<div className="v3-studio-group-head">{t("匹配文件（{n}）", { n: matchedFiles.length })}</div>
												<div className="v3-studio-nav-list">
													{matchedFiles.map((f) => (
														<div
															key={f.relPath}
															className="v3-studio-nav-row"
															role="button"
															tabIndex={0}
															title={f.relPath}
															onClick={() => openWorkspaceNode(f)}
															onKeyDown={(e) => {
																if (e.key === "Enter" || e.key === " ") {
																	e.preventDefault();
																	openWorkspaceNode(f);
																}
															}}
														>
															<span className="v3-studio-nav-ico">
																<IconDoc size={13.5} />
															</span>
															<span className="ws-session-name">{f.relPath}</span>
															<span className="v3-studio-nav-arrow" aria-hidden="true">
																<IconChevronRight size={11.5} />
															</span>
														</div>
													))}
												</div>
											</div>
										)}
										</>
									)}
								</div>
							);
						})()
					) : (
						/* ── 1:1 原始文件逃生舱：零隐藏、完整目录与文件直达 ── */
						<>
							{renderSessionsAccordion()}
							{renderPanelsAccordion()}
							{activeWs && wsScope && (
								<div className="v3-ws-tree-wrap">
									<div className="ws-strip-head">
										<span>{t("原始文件（1:1）")}</span>
										<div className="v3-acc-acts">
											<button
												type="button"
												className="v3-mini-ico"
												title={t("新建文件")}
												aria-label={t("新建文件")}
												onClick={() => setModal({ kind: "new-file", parentDir: "", name: "" })}
											>
												<IconPlus size={12} />
											</button>
											<button
												type="button"
												className="v3-mini-ico"
												title={t("上传文件到工作区")}
												aria-label={t("上传文件到工作区")}
												onClick={() => triggerUploadToDir("")}
											>
												<IconUpload size={12} />
											</button>
										</div>
									</div>

									{treeLoading && tree.length === 0 ? (
										<div className="v3-empty-hint">{t("扫描文件中…")}</div>
									) : visibleTree.length === 0 ? (
										<div className="v3-empty-hint">{t("没有匹配的文件")}</div>
									) : (
										<div className="v3-tree-list">{renderWorkspaceNodes(visibleTree)}</div>
									)}
								</div>
							)}
						</>
					)}
				</section>
				)
				) : (
				/* ── 全局空间专属视图：统一分组导航行（引擎配置 → 身份设定 → 公共素材库） ── */
				<section className="v3-section v3-section-global" aria-label={t("全局空间")}>
					{(() => {
						const personaLabel = activePersonaName.trim();
						return (
							<div className="v3-global-hub v3-studio-groups">
								<div className="v3-studio-group" role="navigation" aria-label={t("引擎配置")}>
									<div className="v3-studio-group-head">{t("引擎配置")}</div>
									<div className="v3-studio-nav-list">
										<button
											type="button"
											className={`v3-studio-nav-row v3-global-nav-row ${connectOpen ? "active" : ""}`}
											title={modelStatus?.title ?? t("模型设置")}
											aria-current={connectOpen || undefined}
											onClick={onOpenConnect}
										>
											<span className="v3-studio-nav-ico">
												<IconModel size={14} />
											</span>
											<span className="ws-session-name">{t("模型设置")}</span>
											{modelStatus && (
												<span className={modelStatus.accent ? "v3-hot-tag" : "v3-studio-badge"}>
													{modelStatus.badge}
												</span>
											)}
											<span className="v3-studio-nav-arrow" aria-hidden="true">
												<IconChevronRight size={11.5} />
											</span>
										</button>
										<button
											type="button"
											className={`v3-studio-nav-row v3-global-nav-row ${promptsOpen ? "active" : ""}`}
											title={t("提示词")}
											aria-current={promptsOpen || undefined}
											onClick={onOpenPrompts}
										>
											<span className="v3-studio-nav-ico">
												<IconPreset size={14} />
											</span>
											<span className="ws-session-name">{t("提示词")}</span>
											<span className="v3-studio-nav-arrow" aria-hidden="true">
												<IconChevronRight size={11.5} />
											</span>
										</button>
										<button
											type="button"
											className={`v3-studio-nav-row v3-global-nav-row ${mcpOpen ? "active" : ""}`}
											title={t("MCP 外部工具服务")}
											aria-current={mcpOpen || undefined}
											onClick={onOpenMcp}
										>
											<span className="v3-studio-nav-ico">
												<IconPuzzle size={14} />
											</span>
											<span className="ws-session-name">MCP</span>
											<span className="v3-studio-nav-arrow" aria-hidden="true">
												<IconChevronRight size={11.5} />
											</span>
										</button>
									</div>
								</div>

								<div className="v3-studio-group" role="navigation" aria-label={t("身份设定")}>
									<div className="v3-studio-group-head">{t("身份设定")}</div>
									<div className="v3-studio-nav-list">
										<button
											type="button"
											className={`v3-studio-nav-row v3-global-nav-row ${personaOverviewOpen ? "active" : ""}`}
											title={personaLabel ? t("用户角色：{name}", { name: personaLabel }) : t("用户角色")}
											aria-current={personaOverviewOpen || undefined}
											onClick={() => onOpenPersonaOverview()}
										>
											<span className="v3-studio-nav-ico">
												<IconPersona size={14} />
											</span>
											<span className="ws-session-name">{t("用户角色")}</span>
											{personaLabel && <span className="v3-studio-badge">{personaLabel}</span>}
											<span className="v3-studio-nav-arrow" aria-hidden="true">
												<IconChevronRight size={11.5} />
											</span>
										</button>
									</div>
								</div>
							</div>
						);
					})()}

					<div className="v3-global-libs-wrap">
						<div className="v3-section-bar">
							<span className="v3-section-title">{isStudio ? t("公共素材库") : t("全局共享仓库")}</span>
							<div className="v3-acc-acts">
								<button
									type="button"
									className={`v3-view-switch-btn ${!isStudio ? "active" : ""}`}
									aria-pressed={!isStudio}
									title={isStudio ? t("切换到 1:1 原始文件浏览器") : t("返回创作工坊视角")}
									aria-label={isStudio ? t("切换到 1:1 原始文件浏览器") : t("返回创作工坊视角")}
									onClick={toggleViewMode}
								>
									<IconFolderTree size={12.5} />
									<span>{isStudio ? t("文件视图") : t("返回工坊")}</span>
								</button>
							</div>
						</div>

						{!isStudio && (
							<div className="v3-search-box">
								<IconSearch size={12} />
								<input
									type="search"
									value={libFilterText}
									onChange={(e) => setLibFilterText(e.target.value)}
									placeholder={t("筛选共享仓库文件…")}
								/>
							</div>
						)}

						<div className="v3-lib-list">
							{globalLibs.map((lib) => {
								const isOpen = !isStudio && expandedLibs.has(lib.id);
								const rawNodes = libTrees[lib.id] ?? [];
								const loading = Boolean(libLoading[lib.id]);
								const LibIcon = lib.Icon;
								return (
									<div key={lib.id} className="v3-lib-group">
										<div
											className={`v3-lib-root ${isStudio ? "v3-studio-nav-row" : ""} ${lib.manageActive ? "active" : ""}`}
											role="button"
											tabIndex={0}
											title={isStudio ? t("点击打开{name}管理侧栏", { name: lib.label }) : lib.label}
											onClick={() => (isStudio ? lib.onManage() : toggleLibRoot(lib.id))}
											onKeyDown={(e) => {
												if (e.key === "Enter" || e.key === " ") {
													e.preventDefault();
													if (isStudio) lib.onManage();
													else toggleLibRoot(lib.id);
												}
											}}
										>
											{!isStudio && (
												<button
													type="button"
													className="v3-lib-chev-btn"
													aria-expanded={isOpen}
													aria-label={isOpen ? t("收起{name}", { name: lib.label }) : t("展开{name}列表", { name: lib.label })}
													onClick={(e) => {
														e.stopPropagation();
														toggleLibRoot(lib.id);
													}}
												>
													{isOpen ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
												</button>
											)}
											<span className={isStudio ? "v3-studio-nav-ico" : "v3-lib-ico"}>
												<LibIcon size={14} />
											</span>
											<span className="ws-session-name">{lib.label}</span>
											{isStudio ? (
												<span className="v3-studio-nav-arrow" aria-hidden="true">
													<IconChevronRight size={11.5} />
												</span>
											) : (
												<button
													type="button"
													className={`v3-lib-manage ${lib.manageActive ? "active" : ""}`}
													onClick={(e) => {
														e.stopPropagation();
														lib.onManage();
													}}
												>
													{lib.manageLabel}
												</button>
											)}
										</div>

										{isOpen && (() => {
											const filteredNodes = libFilterText.trim()
												? filterTreeNodes(rawNodes, libFilterText, lib.scope)
												: rawNodes;
											return (
												<div className="v3-lib-children">
													{loading && rawNodes.length === 0 ? (
														<div className="v3-empty-hint" style={{ paddingLeft: 24 }}>{t("读取中…")}</div>
													) : filteredNodes.length === 0 ? (
														<div className="v3-empty-hint" style={{ paddingLeft: 24 }}>
															{rawNodes.length === 0 ? t("目录为空") : t("没有匹配的文件")}
														</div>
													) : (
														renderLibraryNodes(lib.id, lib.scope, lib.label, filteredNodes, `${lib.id}:root`, 0)
													)}
												</div>
											);
										})()}
									</div>
								);
							})}
						</div>
					</div>
				</section>
				)}
			</div>

			{/* 快捷弹窗：克隆 / 改名 / 新建文件或目录 / 重命名节点 */}
			{modal && (
				<div className="ws-modal-backdrop" onClick={() => setModal(null)}>
					<div className="ws-modal-card" onClick={(e) => e.stopPropagation()}>
						<h4 className="ws-modal-title">
							{modal.kind === "clone"
								? t("克隆当前工作区")
								: modal.kind === "rename-ws"
									? t("重命名工作区")
									: modal.kind === "rename-global-session"
										? t("重命名独立会话")
										: modal.kind === "new-file"
											? t("新建文件")
											: modal.kind === "new-dir"
												? t("新建文件夹")
												: t("重命名")}
						</h4>
						<div className="ws-modal-field">
							<label>
								{modal.kind === "new-file"
									? t("文件名（如 profile/notes.md 或 ui/card.html）")
									: modal.kind === "new-dir"
										? t("文件夹名称")
										: t("名称")}
							</label>
							<input
								type="text"
								autoFocus
								value={modal.name}
								onChange={(e) => setModal({ ...modal, name: e.target.value })}
								onKeyDown={(e) => {
									if (e.key === "Enter") void submitModal();
									if (e.key === "Escape") setModal(null);
								}}
							/>
						</div>
						{modal.kind === "clone" && (
							<label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
								<input
									type="checkbox"
									checked={modal.includeSessions}
									onChange={(e) => setModal({ ...modal, includeSessions: e.target.checked })}
								/>
								{t("一并复制现有对话与状态（不勾选则开启全新的干净存档）")}
							</label>
						)}
						<div className="ws-modal-foot">
							<button type="button" className="drawer-btn" onClick={() => setModal(null)}>
								{t("取消")}
							</button>
							<button
								type="button"
								className="drawer-btn spv2-modal-ok"
								disabled={acting || !modal.name.trim()}
								onClick={() => void submitModal()}
							>
								{t("确定")}
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
