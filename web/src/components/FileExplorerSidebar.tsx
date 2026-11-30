/**
 * 混合式真实文件浏览器（左栏中段主体）。
 *
 * 顶层 5 个可折叠根目录（默认全部折叠）：
 *   1. 用户角色（结构式目录：点击一键切换，或打开用户角色管理）
 *   2. 助手（结构式目录：展示 /btw 旁路助手性格模板，点击一键切换，或打开助手管理）
 *   3. 角色卡（三层真实文件浏览器：当前对话卡置顶、默认展示前 6 张，其余折叠；卡内扮演/写作对话置顶）
 *   4. 世界书（结构式目录：标出当前卡挂载状态，点击直开世界书条目编辑器）
 *   5. 资料（真实文件浏览器：.liyuan-uploads / .liyuan-media，支持子目录、拖拽上传、预览、附到对话）
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	apiDelete,
	apiGet,
	apiGetCacheClear,
	apiPost,
	apiPostFile,
	apiPut,
	formatFsBytes,
	formatFsDiskPath,
	fsCardChats,
	fsDelete,
	fsMkdir,
	fsOpenInOs,
	fsRename,
	fsTree,
	fsUpload,
	fsWriteFile,
	normalizeActiveLorebooks,
	personaAvatarUrl,
	type CardLibItem,
	type CardsResponse,
	type ExplorerChatEntry,
	type FsScope,
	type FsTreeNode,
	type LorebooksResponse,
	type PersonasResponse,
	type QuickSessionMeta,
	type RpConfigView,
} from "../api.ts";
import type { ConversationMode, WireChatInfo, WireSessionInfo } from "../wire.ts";
import type { FsSelection } from "./FileViewerCenter.tsx";
import { BTW_PERSONA_TEMPLATES, isSameBtwTarget, type BtwEditTarget } from "./PersonaPanel.tsx";
import {
	IconBot,
	IconCard,
	IconChevronDown,
	IconChevronRight,
	IconDoc,
	IconDownload,
	IconEdit,
	IconEye,
	IconFilm,
	IconFolder,
	IconFolderOpen,
	IconImage,
	IconLorebook,
	IconMusic,
	IconPencil,
	IconPersona,
	IconPlus,
	IconQuoteRef,
	IconRefresh,
	IconSearch,
	IconSessions,
	IconStar,
	IconTrash,
	IconUpload,
	IconUploads,
} from "./icons.tsx";
import { bumpWatchPanels, useAvatarBust, useWatchPanelsTick } from "./kit.tsx";
import { sortAssetItems, useAssetSort, type AssetSortMode } from "../assetSort.ts";
import { t } from "../i18n/index.ts";

function cardFolderFromPath(p: string): string | null {
	const clean = p.replace(/\\/g, "/").replace(/^\.\//, "");
	if (!clean.startsWith("cards/")) return null;
	return clean.slice("cards/".length).split("/")[0] || null;
}

function scopeKeyOf(scope: FsScope): string {
	if (scope.kind === "uploads") return "uploads";
	if (scope.kind === "card") return `card:${scope.card}`;
	return `chat:${scope.card}:${scope.chatId}`;
}

function getParentDir(relPath: string): string {
	const idx = relPath.lastIndexOf("/");
	return idx >= 0 ? relPath.slice(0, idx) : "";
}

function timeAgoShort(ms: number): string {
	if (!ms) return "";
	const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
	if (sec < 60) return t("刚刚");
	if (sec < 3600) return t("{n}分钟前", { n: Math.floor(sec / 60) });
	if (sec < 86400) return t("{n}小时前", { n: Math.floor(sec / 3600) });
	const days = Math.floor(sec / 86400);
	if (days < 30) return t("{n}天前", { n: days });
	const d = new Date(ms);
	return `${d.getMonth() + 1}/${d.getDate()}`;
}

async function copyTextSafe(text: string): Promise<boolean> {
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch {
		/* fallback */
	}
	try {
		const ta = document.createElement("textarea");
		ta.value = text;
		ta.style.position = "fixed";
		ta.style.opacity = "0";
		document.body.appendChild(ta);
		ta.select();
		const ok = document.execCommand("copy");
		document.body.removeChild(ta);
		return ok;
	} catch {
		return false;
	}
}

function renderFileNodeIcon(node: FsTreeNode, active: boolean) {
	const color = active ? "var(--accent)" : "var(--text-faint)";
	switch (node.category) {
		case "image":
			return <IconImage size={13} style={{ color, flex: "none" }} />;
		case "video":
			return <IconFilm size={13} style={{ color, flex: "none" }} />;
		case "audio":
			return <IconMusic size={13} style={{ color, flex: "none" }} />;
		default:
			return <IconDoc size={13} style={{ color, flex: "none" }} />;
	}
}

const ROOT_VISIBLE_LIMIT = 6;

function displayNodeName(scope: FsScope, node: FsTreeNode, depth: number): string {
	if (scope.kind === "uploads" && depth === 0) {
		if (node.name === "uploads") return t("我的上传");
		if (node.name === "media") return t("本地图片");
	}
	return node.name;
}

type ContextMenuState =
	| { kind: "fs-dir"; scope: FsScope; scopeLabel: string; node: FsTreeNode; x: number; y: number }
	| { kind: "fs-file"; scope: FsScope; scopeLabel: string; node: FsTreeNode; x: number; y: number }
	| { kind: "project"; card: CardLibItem; folder: string; chat: ExplorerChatEntry; x: number; y: number }
	| { kind: "card"; card: CardLibItem; folder: string; x: number; y: number }
	| { kind: "session"; card: CardLibItem; folder: string; chat: ExplorerChatEntry; session: QuickSessionMeta; isCurrent: boolean; x: number; y: number };

type InlineCreateState = {
	scope: FsScope;
	scopeLabel: string;
	parentDir: string;
	kind: "file" | "dir";
	anchorKey: string;
};

type InlineRenameState =
	| { kind: "fs"; scope: FsScope; scopeLabel: string; relPath: string; nodeKind: "file" | "directory"; value: string }
	| { kind: "project"; cardFolder: string; chatId: string; value: string }
	| { kind: "session"; sessionPath: string; cardFolder: string; value: string };

export interface FileExplorerSidebarProps {
	sessions: WireSessionInfo[] | null;
	chats: WireChatInfo[] | null;
	conversationMode: ConversationMode;
	fsSelection: FsSelection | null;
	fsRevision: number;
	btwProfile: { name: string; avatar?: string; bust: number } | null;
	personaOverviewOpen?: boolean;
	viewingPersonaId?: string | null;
	btwOverviewOpen?: boolean;
	viewingBtwTarget?: BtwEditTarget | null;
	cardOverviewOpen?: boolean;
	viewingCardPath?: string | null;
	studioCardPath?: string | null;
	loreOverviewOpen?: boolean;
	viewingLorePath?: string | null;
	busy: boolean;
	onSelectFs: (sel: FsSelection | null) => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory", diskPath?: string) => void;
	onOpenSession: (sessionPath: string, cardPath?: string) => Promise<void> | void;
	onNewProject: (mode: "rp" | "agent", cardPath?: string) => Promise<void> | void;
	onNewSessionInChat: (chatId: string, cardPath?: string) => Promise<void> | void;
	onSwitchCard: (cardPath: string) => Promise<void> | void;
	onOpenCardOverview: (opts?: { create?: boolean }) => void;
	onOpenCardHistory: (cardPath: string) => void;
	onOpenCardStudio: (cardPath: string) => void;
	onOpenPersonaOverview: (opts?: { create?: boolean }) => void;
	onOpenPersonaDetail: (personaId: string) => void;
	onPersonasChanged?: () => void;
	onOpenBtwOverview: (opts?: { create?: boolean }) => void;
	onOpenBtwDetail: (target: BtwEditTarget) => void;
	onOpenLoreOverview: (opts?: { create?: boolean }) => void;
	onOpenLoreBook: (bookPath: string, bookName?: string) => void;
	onRefreshSessions: () => void;
	onFsChanged: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}

export function FileExplorerSidebar({
	sessions,
	chats,
	conversationMode,
	fsSelection,
	fsRevision,
	btwProfile,
	personaOverviewOpen = false,
	viewingPersonaId = null,
	btwOverviewOpen = false,
	viewingBtwTarget = null,
	cardOverviewOpen = false,
	viewingCardPath = null,
	studioCardPath = null,
	loreOverviewOpen = false,
	viewingLorePath = null,
	busy,
	onSelectFs,
	onQuoteRef,
	onOpenSession,
	onNewProject,
	onNewSessionInChat,
	onSwitchCard,
	onOpenCardOverview,
	onOpenCardHistory,
	onOpenCardStudio,
	onOpenPersonaOverview,
	onOpenPersonaDetail,
	onPersonasChanged,
	onOpenBtwOverview,
	onOpenBtwDetail,
	onOpenLoreOverview,
	onOpenLoreBook,
	onRefreshSessions,
	onFsChanged,
	toast,
}: FileExplorerSidebarProps) {
	// 顶层 5 个根分类折叠状态（打开页面默认全关）
	const [rootsOpen, setRootsOpen] = useState<Record<"personas" | "btw" | "cards" | "lorebook" | "uploads", boolean>>({
		personas: false,
		btw: false,
		cards: false,
		lorebook: false,
		uploads: false,
	});
	const [cardSearchOpen, setCardSearchOpen] = useState(false);
	const [cardSearch, setCardSearch] = useState("");
	const [sectionExpandedAll, setSectionExpandedAll] = useState<
		Record<"personas" | "btw" | "cards" | "lorebook", boolean>
	>({
		personas: false,
		btw: false,
		cards: false,
		lorebook: false,
	});

	// 数据状态
	const [cardsData, setCardsData] = useState<CardsResponse | null>(null);
	const [loreData, setLoreData] = useState<LorebooksResponse | null>(null);
	const [personasData, setPersonasData] = useState<PersonasResponse | null>(null);
	const [btwConfig, setBtwConfig] = useState<RpConfigView | null>(null);
	const [btwUsage, setBtwUsage] = useState<Record<string, number>>({});
	const [assetSort, setAssetSort] = useAssetSort();
	const [cardChatsMap, setCardChatsMap] = useState<Record<string, { rpChats: ExplorerChatEntry[]; agentChats: ExplorerChatEntry[] }>>({});
	const [fsTrees, setFsTrees] = useState<Record<string, FsTreeNode[]>>({});
	const [fsRootRels, setFsRootRels] = useState<Record<string, string>>({});
	const panelTick = useWatchPanelsTick();
	const avatarBust = useAvatarBust();

	// 树节点展开状态（统一用字符串 key）
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const [dragOverKey, setDragOverKey] = useState<string | null>(null);
	const [creating, setCreating] = useState<InlineCreateState | null>(null);
	const [createName, setCreateName] = useState("");
	const [renaming, setRenaming] = useState<InlineRenameState | null>(null);
	const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
	const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
	const [uploadTarget, setUploadTarget] = useState<{ scope: FsScope; dir: string } | null>(null);
	const [importChatZipFolder, setImportChatZipFolder] = useState<string | null>(null);

	const fileInputRef = useRef<HTMLInputElement | null>(null);
	const chatZipInputRef = useRef<HTMLInputElement | null>(null);
	const menuRef = useRef<HTMLDivElement | null>(null);
	const renameInputRef = useRef<HTMLInputElement | null>(null);
	const renameSubmittingRef = useRef(false);

	const currentCardPath = cardsData?.current ?? "";
	const currentCardFolder = useMemo(() => cardFolderFromPath(currentCardPath), [currentCardPath]);
	const currentSession = useMemo(() => sessions?.find((s) => s.current) ?? null, [sessions]);
	const currentChatId = currentSession?.chatId ?? null;

	const isOpen = (key: string, defaultOpen = false) => expanded[key] ?? defaultOpen;
	const toggleKey = (key: string, defaultOpen = false) =>
		setExpanded((prev) => ({ ...prev, [key]: !(prev[key] ?? defaultOpen) }));

	// 拉取顶层元数据
	const loadCards = useCallback(async () => {
		try {
			apiGetCacheClear("/api/cards");
			const r = await apiGet<CardsResponse>("/api/cards");
			setCardsData(r);
		} catch {
			/* ignore */
		}
	}, []);

	const loadLorebooks = useCallback(async () => {
		try {
			apiGetCacheClear("/api/lorebooks");
			const r = await apiGet<LorebooksResponse>("/api/lorebooks");
			setLoreData(r);
		} catch {
			/* ignore */
		}
	}, []);

	const loadPersonas = useCallback(async () => {
		try {
			apiGetCacheClear("/api/personas");
			const r = await apiGet<PersonasResponse>("/api/personas");
			setPersonasData(r);
		} catch {
			/* ignore */
		}
	}, []);

	const loadBtwConfig = useCallback(async () => {
		try {
			apiGetCacheClear("/api/config");
			const r = await apiGet<{ config: RpConfigView; btwUsage?: Record<string, number> }>("/api/config");
			setBtwConfig(r.config);
			setBtwUsage(r.btwUsage ?? {});
		} catch {
			/* ignore */
		}
	}, []);

	const loadCardChats = useCallback(async (folder: string) => {
		try {
			apiGetCacheClear(`/api/fs/card-chats?card=${encodeURIComponent(folder)}`);
			const r = await fsCardChats(folder);
			setCardChatsMap((prev) => ({
				...prev,
				[folder]: { rpChats: r.rpChats, agentChats: r.agentChats },
			}));
		} catch {
			/* ignore */
		}
	}, []);

	const loadScopeTree = useCallback(async (scope: FsScope) => {
		const key = scopeKeyOf(scope);
		try {
			apiGetCacheClear("/api/fs/tree");
			const r = await fsTree(scope);
			setFsTrees((prev) => ({ ...prev, [key]: r.tree }));
			if (r.rootRelPath !== undefined) {
				setFsRootRels((prev) => ({ ...prev, [key]: r.rootRelPath ?? "" }));
			}
		} catch {
			/* ignore */
		}
	}, []);

	useEffect(() => {
		void loadCards();
	}, [loadCards, fsRevision, panelTick]);

	useEffect(() => {
		if (rootsOpen.lorebook) void loadLorebooks();
	}, [rootsOpen.lorebook, loadLorebooks, fsRevision, panelTick, currentCardPath]);

	useEffect(() => {
		if (rootsOpen.personas) void loadPersonas();
	}, [rootsOpen.personas, loadPersonas, fsRevision, panelTick, currentCardPath]);

	useEffect(() => {
		if (rootsOpen.btw) void loadBtwConfig();
	}, [rootsOpen.btw, loadBtwConfig, fsRevision, panelTick, btwProfile?.name, btwProfile?.avatar, btwProfile?.bust]);

	useEffect(() => {
		if (rootsOpen.uploads) void loadScopeTree({ kind: "uploads" });
	}, [rootsOpen.uploads, loadScopeTree, fsRevision, panelTick]);

	// 同步所有已手动展开的卡与项目（含非当前卡与非当前项目），避免修改后非当前树停留在旧状态
	const expandedCardFolders = useMemo(
		() =>
			Object.entries(expanded)
				.filter(([k, v]) => v && k.startsWith("card:") && !k.includes(":proj:") && !k.includes(":mode:") && !k.includes(":sess:"))
				.map(([k]) => k.slice("card:".length))
				.filter(Boolean),
		[expanded],
	);
	const expandedProjectPairs = useMemo(
		() =>
			Object.entries(expanded)
				.filter(([k, v]) => v && k.startsWith("card:") && k.includes(":proj:") && !k.includes(":sess:"))
				.map(([k]) => {
					const rest = k.slice("card:".length);
					const idx = rest.indexOf(":proj:");
					return idx > 0 ? { folder: rest.slice(0, idx), chatId: rest.slice(idx + ":proj:".length) } : null;
				})
				.filter((x): x is { folder: string; chatId: string } => Boolean(x && x.folder && x.chatId)),
		[expanded],
	);
	const expandedSig = useMemo(
		() => `${expandedCardFolders.join("|")}::${expandedProjectPairs.map((p) => `${p.folder}/${p.chatId}`).join("|")}`,
		[expandedCardFolders, expandedProjectPairs],
	);

	useEffect(() => {
		for (const folder of expandedCardFolders) {
			void loadCardChats(folder);
			void loadScopeTree({ kind: "card", card: folder });
		}
		for (const { folder, chatId } of expandedProjectPairs) {
			void loadScopeTree({ kind: "chat", card: folder, chatId });
		}
	}, [
		currentCardFolder,
		currentChatId,
		conversationMode,
		sessions?.length,
		chats?.length,
		fsRevision,
		panelTick,
		expandedSig,
		loadCardChats,
		loadScopeTree,
	]);

	// 右键菜单防溢出定位与全局关闭
	useLayoutEffect(() => {
		if (!contextMenu) {
			setMenuPos(null);
			return;
		}
		const el = menuRef.current;
		const pad = 8;
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const w = el?.offsetWidth ?? 192;
		const h = el?.offsetHeight ?? 240;
		setMenuPos({
			left: Math.max(pad, Math.min(contextMenu.x, vw - w - pad)),
			top: Math.max(pad, Math.min(contextMenu.y, vh - h - pad)),
		});
	}, [contextMenu]);

	useEffect(() => {
		if (!contextMenu) return;
		const close = () => setContextMenu(null);
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") close();
		};
		const onPointerDown = (e: MouseEvent) => {
			if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
			close();
		};
		window.addEventListener("mousedown", onPointerDown, true);
		window.addEventListener("keydown", onKeyDown);
		window.addEventListener("resize", close);
		window.addEventListener("scroll", close, true);
		return () => {
			window.removeEventListener("mousedown", onPointerDown, true);
			window.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("resize", close);
			window.removeEventListener("scroll", close, true);
		};
	}, [contextMenu]);

	// 内联重命名自动聚焦并预选主文件名
	useEffect(() => {
		if (!renaming) return;
		const input = renameInputRef.current;
		if (!input) return;
		input.focus();
		if (renaming.kind === "fs" && renaming.nodeKind === "file") {
			const dotIdx = renaming.value.lastIndexOf(".");
			if (dotIdx > 0) {
				input.setSelectionRange(0, dotIdx);
				return;
			}
		}
		input.select();
	}, [renaming?.kind, renaming && "relPath" in renaming ? renaming.relPath : "", renaming && "chatId" in renaming ? renaming.chatId : "", renaming && "sessionPath" in renaming ? renaming.sessionPath : ""]);

	const refreshAll = async () => {
		await loadCards();
		for (const folder of expandedCardFolders) {
			await loadCardChats(folder);
			await loadScopeTree({ kind: "card", card: folder });
		}
		for (const { folder, chatId } of expandedProjectPairs) {
			await loadScopeTree({ kind: "chat", card: folder, chatId });
		}
		if (rootsOpen.uploads) await loadScopeTree({ kind: "uploads" });
		if (rootsOpen.lorebook) await loadLorebooks();
		if (rootsOpen.personas) await loadPersonas();
		if (rootsOpen.btw) await loadBtwConfig();
		onRefreshSessions();
		onFsChanged();
	};

	const openCreateIn = (scope: FsScope, scopeLabel: string, parentDir: string, kind: "file" | "dir", anchorKey: string) => {
		setExpanded((prev) => ({ ...prev, [anchorKey]: true }));
		// 若从折叠态触发新建，主动拉一次该作用域树（以及卡项目表），避免按 Esc 取消后留下空壳
		if (!fsTrees[scopeKeyOf(scope)]) void loadScopeTree(scope);
		if (scope.kind === "card" && !cardChatsMap[scope.card]) void loadCardChats(scope.card);
		setCreating({ scope, scopeLabel, parentDir, kind, anchorKey });
		setCreateName("");
		setContextMenu(null);
	};

	const triggerUploadTo = (scope: FsScope, dirRel: string) => {
		setUploadTarget({ scope, dir: dirRel });
		setContextMenu(null);
		fileInputRef.current?.click();
	};

	const uploadFilesTo = async (files: FileList | File[], scope: FsScope, dirRel: string) => {
		const list = Array.from(files);
		if (!list.length) return;
		let ok = 0;
		let firstRel = "";
		for (const f of list) {
			try {
				const res = await fsUpload(scope, dirRel, f);
				ok += 1;
				if (!firstRel) firstRel = res.relPath;
			} catch (err) {
				toast("error", err instanceof Error ? err.message : String(err));
			}
		}
		if (ok > 0) {
			await loadScopeTree(scope);
			onFsChanged();
			toast("info", ok === 1 ? t("已导入 {path}", { path: firstRel }) : t("已导入 {n} 个文件", { n: ok }));
		}
	};

	const handleConfirmCreate = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!creating) return;
		const raw = createName.trim().replace(/^\/+|\/+$/g, "");
		if (!raw) return;
		const rel = creating.parentDir ? `${creating.parentDir}/${raw}` : raw;
		try {
			if (creating.kind === "dir") {
				await fsMkdir(creating.scope, rel);
				await loadScopeTree(creating.scope);
				onFsChanged();
				onSelectFs({ scope: creating.scope, scopeLabel: creating.scopeLabel, relPath: rel, kind: "directory" });
			} else {
				await fsWriteFile(creating.scope, rel, "", { createOnly: true });
				await loadScopeTree(creating.scope);
				onFsChanged();
				onSelectFs({ scope: creating.scope, scopeLabel: creating.scopeLabel, relPath: rel, kind: "file" });
			}
			setCreating(null);
			setCreateName("");
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const handleConfirmRename = async () => {
		if (!renaming || renameSubmittingRef.current) return;
		renameSubmittingRef.current = true;
		const cur = renaming;
		const trimmed = cur.value.trim().replace(/[\\/]+/g, "");
		try {
			if (!trimmed) return;
			if (cur.kind === "fs") {
				const oldName = cur.relPath.split("/").pop() || cur.relPath;
				if (trimmed === oldName) return;
				const parent = getParentDir(cur.relPath);
				const nextRel = parent ? `${parent}/${trimmed}` : trimmed;
				await fsRename(cur.scope, cur.relPath, nextRel);
				await loadScopeTree(cur.scope);
				onFsChanged();
				if (fsSelection && scopeKeyOf(fsSelection.scope) === scopeKeyOf(cur.scope)) {
					if (fsSelection.relPath === cur.relPath) {
						onSelectFs({ scope: cur.scope, scopeLabel: cur.scopeLabel, relPath: nextRel, kind: cur.nodeKind });
					} else if (cur.nodeKind === "directory" && fsSelection.relPath.startsWith(`${cur.relPath}/`)) {
						onSelectFs({
							...fsSelection,
							relPath: `${nextRel}${fsSelection.relPath.slice(cur.relPath.length)}`,
						});
					}
				}
				toast("info", t("已重命名为 {name}", { name: trimmed }));
			} else if (cur.kind === "project") {
				await apiPost("/api/chats/rename", { chatId: cur.chatId, name: trimmed, card: cur.cardFolder });
				await loadCardChats(cur.cardFolder);
				onRefreshSessions();
				bumpWatchPanels();
				toast("info", t("已重命名"));
			} else if (cur.kind === "session") {
				await apiPost("/api/sessions/rename", { path: cur.sessionPath, name: trimmed });
				await loadCardChats(cur.cardFolder);
				onRefreshSessions();
				bumpWatchPanels();
				toast("info", t("已重命名"));
			}
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		} finally {
			setRenaming(null);
			renameSubmittingRef.current = false;
		}
	};

	const handleDeleteFs = async (scope: FsScope, relPath: string, kind: "file" | "directory" = "file") => {
		setContextMenu(null);
		const name = relPath.split("/").pop() || relPath;
		const msg =
			kind === "directory"
				? t("确定删除文件夹「{name}」及其下全部内容吗？", { name })
				: t("确定删除文件「{name}」吗？", { name });
		if (!window.confirm(msg)) return;
		try {
			await fsDelete(scope, relPath);
			if (
				fsSelection &&
				scopeKeyOf(fsSelection.scope) === scopeKeyOf(scope) &&
				(fsSelection.relPath === relPath || fsSelection.relPath.startsWith(`${relPath}/`))
			) {
				onSelectFs(null);
			}
			await loadScopeTree(scope);
			onFsChanged();
			toast("info", t("已删除"));
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const handleDeleteProject = async (cardFolder: string, chatId: string, projectName?: string) => {
		setContextMenu(null);
		const label = projectName || chatId;
		if (!window.confirm(t("确定删除项目「{name}」及其下全部会话与资产吗？", { name: label }))) return;
		try {
			await apiDelete(`/api/chats?chatId=${encodeURIComponent(chatId)}&card=${encodeURIComponent(cardFolder)}`);
			if (
				fsSelection &&
				fsSelection.scope.kind === "chat" &&
				fsSelection.scope.card === cardFolder &&
				fsSelection.scope.chatId === chatId
			) {
				onSelectFs(null);
			}
			await loadCardChats(cardFolder);
			onRefreshSessions();
			onFsChanged();
			bumpWatchPanels();
			toast("info", t("已删除项目"));
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const handleDeleteSession = async (cardFolder: string, sessionPath: string, title?: string) => {
		setContextMenu(null);
		if (!window.confirm(t("确定删除对话「{name}」吗？", { name: title || sessionPath.split(/[\\/]/).pop() || "" }))) return;
		try {
			await apiDelete(`/api/sessions?path=${encodeURIComponent(sessionPath)}`);
			await loadCardChats(cardFolder);
			onRefreshSessions();
			bumpWatchPanels();
			toast("info", t("已删除对话"));
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const handleOpenInOs = async (scope: FsScope, relPath?: string) => {
		setContextMenu(null);
		try {
			await fsOpenInOs(scope, relPath);
			toast("info", t("已在系统文件管理器中打开"));
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const diskPathOf = (scope: FsScope, node: FsTreeNode) =>
		formatFsDiskPath(scope, node.relPath, fsRootRels[scopeKeyOf(scope)], node.diskPath);

	const handleCopyPath = async (scope: FsScope, node: FsTreeNode) => {
		setContextMenu(null);
		const pathStr = diskPathOf(scope, node);
		const ok = await copyTextSafe(pathStr);
		toast(ok ? "info" : "error", ok ? t("已复制路径：{path}", { path: pathStr }) : t("复制失败"));
	};

	// 渲染任意真实文件系统子树（项目内文件、卡级文件、资料库统一走此递归函数）
	const renderFsNodes = (
		scope: FsScope,
		scopeLabel: string,
		nodes: FsTreeNode[],
		depth: number,
		baseIndent: number,
	) => {
		const sKey = scopeKeyOf(scope);
		return nodes.map((node) => {
			const nodeKey = `fs:${sKey}:${node.relPath}`;
			const isSelected =
				fsSelection !== null &&
				scopeKeyOf(fsSelection.scope) === sKey &&
				fsSelection.relPath === node.relPath;
			const isRenaming =
				renaming?.kind === "fs" &&
				scopeKeyOf(renaming.scope) === sKey &&
				renaming.relPath === node.relPath;
			const padLeft = baseIndent + depth * 12;
			const label = displayNodeName(scope, node, depth);

			if (node.kind === "directory") {
				const open = isOpen(nodeKey);
				const childCount = node.children?.length ?? 0;
				const isDragOver = dragOverKey === nodeKey;

				return (
					<div key={nodeKey}>
						<div
							className={`fe-row fe-dir-row ${isSelected ? "active" : ""} ${isDragOver ? "drag-over" : ""}`}
							style={{ paddingLeft: padLeft }}
							onClick={() => {
								if (isRenaming) return;
								toggleKey(nodeKey);
								onSelectFs({ scope, scopeLabel, relPath: node.relPath, kind: "directory" });
							}}
							onContextMenu={(e) => {
								e.preventDefault();
								e.stopPropagation();
								setContextMenu({ kind: "fs-dir", scope, scopeLabel, node, x: e.clientX, y: e.clientY });
							}}
							onDragOver={(e) => {
								e.preventDefault();
								e.stopPropagation();
								setDragOverKey(nodeKey);
							}}
							onDragLeave={(e) => {
								e.stopPropagation();
								if (dragOverKey === nodeKey) setDragOverKey(null);
							}}
							onDrop={(e) => {
								e.preventDefault();
								e.stopPropagation();
								setDragOverKey(null);
								if (e.dataTransfer.files?.length) {
									void uploadFilesTo(e.dataTransfer.files, scope, node.relPath);
								}
							}}
							role="button"
							tabIndex={0}
							onKeyDown={(e) => {
								if (isRenaming) return;
								if (e.key === "Enter") {
									toggleKey(nodeKey);
									onSelectFs({ scope, scopeLabel, relPath: node.relPath, kind: "directory" });
								} else if (e.key === "F2" && !node.protected && !(scope.kind === "uploads" && depth === 0)) {
									e.preventDefault();
									renameSubmittingRef.current = false;
									setRenaming({ kind: "fs", scope, scopeLabel, relPath: node.relPath, nodeKind: "directory", value: node.name });
								}
							}}
							title={node.relPath}
						>
							<span
								className="fe-chev"
								onClick={(e) => {
									e.stopPropagation();
									toggleKey(nodeKey);
								}}
							>
								{open ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
							</span>
							{open ? (
								<IconFolderOpen size={13} className="fe-ico-dir open" />
							) : (
								<IconFolder size={13} className="fe-ico-dir" />
							)}
							{isRenaming ? (
								<input
									ref={renameInputRef}
									className="fe-rename-input"
									value={renaming.value}
									onClick={(e) => e.stopPropagation()}
									onChange={(e) => setRenaming((prev) => (prev ? { ...prev, value: e.target.value } : null))}
									onBlur={() => void handleConfirmRename()}
									onKeyDown={(e) => {
										e.stopPropagation();
										if (e.key === "Enter") {
											e.preventDefault();
											void handleConfirmRename();
										} else if (e.key === "Escape") {
											e.preventDefault();
											renameSubmittingRef.current = true;
											setRenaming(null);
										}
									}}
								/>
							) : (
								<span className="fe-label">{label}</span>
							)}
							{!isRenaming && childCount > 0 && <span className="fe-count">{childCount}</span>}
							{!isRenaming && (
								<span className="fe-row-acts">
									<button
										type="button"
										className="fe-mini-btn"
										title={t("新建文件")}
										onClick={(e) => {
											e.stopPropagation();
											openCreateIn(scope, scopeLabel, node.relPath, "file", nodeKey);
										}}
									>
										<IconPlus size={11} />
									</button>
									<button
										type="button"
										className="fe-mini-btn"
										title={t("导入文件到此文件夹")}
										onClick={(e) => {
											e.stopPropagation();
											triggerUploadTo(scope, node.relPath);
										}}
									>
										<IconUpload size={11} />
									</button>
								</span>
							)}
						</div>

						{creating?.anchorKey === nodeKey && renderInlineCreateBar(padLeft + 16)}

						{open && node.children && node.children.length > 0 && (
							<div>{renderFsNodes(scope, scopeLabel, node.children, depth + 1, baseIndent)}</div>
						)}
					</div>
				);
			}

			return (
				<div
					key={nodeKey}
					className={`fe-row fe-file-row ${isSelected ? "active" : ""}`}
					style={{ paddingLeft: padLeft + 14 }}
					onClick={() => {
						if (isRenaming) return;
						onSelectFs({ scope, scopeLabel, relPath: node.relPath, kind: "file" });
					}}
					onContextMenu={(e) => {
						e.preventDefault();
						e.stopPropagation();
						setContextMenu({ kind: "fs-file", scope, scopeLabel, node, x: e.clientX, y: e.clientY });
					}}
					role="button"
					tabIndex={0}
					onKeyDown={(e) => {
						if (isRenaming) return;
						if (e.key === "Enter") {
							onSelectFs({ scope, scopeLabel, relPath: node.relPath, kind: "file" });
						} else if (e.key === "F2" && !node.protected && !node.hotInject) {
							e.preventDefault();
							renameSubmittingRef.current = false;
							setRenaming({ kind: "fs", scope, scopeLabel, relPath: node.relPath, nodeKind: "file", value: node.name });
						}
					}}
					title={`${node.relPath}${node.sizeBytes !== undefined ? ` · ${formatFsBytes(node.sizeBytes)}` : ""}`}
				>
					{renderFileNodeIcon(node, isSelected)}
					{isRenaming ? (
						<input
							ref={renameInputRef}
							className="fe-rename-input"
							value={renaming.value}
							onClick={(e) => e.stopPropagation()}
							onChange={(e) => setRenaming((prev) => (prev ? { ...prev, value: e.target.value } : null))}
							onBlur={() => void handleConfirmRename()}
							onKeyDown={(e) => {
								e.stopPropagation();
								if (e.key === "Enter") {
									e.preventDefault();
									void handleConfirmRename();
								} else if (e.key === "Escape") {
									e.preventDefault();
									renameSubmittingRef.current = true;
									setRenaming(null);
								}
							}}
						/>
					) : (
						<span className="fe-label">{label}</span>
					)}
					{!isRenaming && node.hotInject && <span className="fe-hot-dot" title={t("常驻热注入文档")} />}
					{!isRenaming && (
						<span className="fe-row-acts">
							<button
								type="button"
								className="fe-mini-btn"
								title={t("引用到对话")}
								onClick={(e) => {
									e.stopPropagation();
									onQuoteRef(scope, node.relPath, "file", diskPathOf(scope, node));
								}}
							>
								<IconQuoteRef size={11} />
							</button>
							{!node.hotInject && !node.protected && (
								<button
									type="button"
									className="fe-mini-btn danger"
									title={t("删除")}
									onClick={(e) => {
										e.stopPropagation();
										void handleDeleteFs(scope, node.relPath, "file");
									}}
								>
									<IconTrash size={11} />
								</button>
							)}
						</span>
					)}
				</div>
			);
		});
	};

	const renderInlineCreateBar = (padLeft: number) => {
		if (!creating) return null;
		return (
			<form
				className="fe-create-form"
				style={{ paddingLeft: padLeft }}
				onSubmit={(e) => void handleConfirmCreate(e)}
			>
				<input
					className="fe-create-input"
					autoFocus
					value={createName}
					onChange={(e) => setCreateName(e.target.value)}
					placeholder={creating.kind === "dir" ? t("文件夹名…") : t("文件名…")}
					onKeyDown={(e) => {
						if (e.key === "Escape") {
							setCreating(null);
							setCreateName("");
						}
					}}
				/>
				<button type="submit" className="fe-create-ok">
					{t("建")}
				</button>
			</form>
		);
	};

	// 1. 用户角色：当前生效置顶，其余按全局排序方式（默认最近使用），默认展示前 6 项
	const sortedPersonas = useMemo(() => {
		const list = personasData?.personas ?? [];
		const activeId = personasData?.activeId ?? null;
		return sortAssetItems(list, assetSort, {
			isActive: (p) => p.id === activeId,
			lastUsedAt: (p) => p.lastUsedAt ?? 0,
			name: (p) => p.name,
		});
	}, [personasData, assetSort]);

	const visiblePersonas = useMemo(
		() => (sectionExpandedAll.personas ? sortedPersonas : sortedPersonas.slice(0, ROOT_VISIBLE_LIMIT)),
		[sortedPersonas, sectionExpandedAll.personas],
	);
	const hiddenPersonaCount = Math.max(0, sortedPersonas.length - visiblePersonas.length);

	// 2. 助手：当前生效置顶（含自定义设定），其余按全局排序方式，默认展示前 6 项
	const btwTemplates = useMemo(() => {
		if (!btwConfig) return [];
		if (Array.isArray(btwConfig.btwPersonaTemplates)) {
			return btwConfig.btwPersonaTemplates;
		}
		return BTW_PERSONA_TEMPLATES.map((tpl) => ({
			id: tpl.id,
			name: tpl.label(),
			content: tpl.content(),
		}));
	}, [btwConfig]);

	const btwEffectivePersona = useMemo(() => {
		const saved = btwConfig?.btwPersona?.trim() ?? "";
		return saved || BTW_PERSONA_TEMPLATES[0].content();
	}, [btwConfig]);

	const btwCustomActive = useMemo(() => {
		if (!btwConfig) return false;
		return !btwTemplates.some((tpl) => tpl.content.trim() === btwEffectivePersona);
	}, [btwConfig, btwTemplates, btwEffectivePersona]);

	const sortedBtwEntries = useMemo(() => {
		if (!btwConfig) return [];
		type BtwRowEntry =
			| { kind: "custom"; id: string; name: string; content: string; active: boolean }
			| { kind: "template"; id: string; name: string; content: string; active: boolean };
		const tplRows: BtwRowEntry[] = btwTemplates.map((tpl) => ({
			kind: "template",
			id: tpl.id,
			name: tpl.name,
			content: tpl.content,
			active: !btwCustomActive && tpl.content.trim() === btwEffectivePersona,
		}));
		const orderedTpls = sortAssetItems(tplRows, assetSort, {
			isActive: (r) => r.active,
			lastUsedAt: (r) => btwUsage[r.id] ?? 0,
			name: (r) => r.name,
		});
		if (btwCustomActive) {
			return [
				{
					kind: "custom" as const,
					id: "__custom__",
					name: t("自定义设定"),
					content: btwEffectivePersona,
					active: true,
				},
				...orderedTpls,
			];
		}
		return orderedTpls;
	}, [btwConfig, btwTemplates, btwCustomActive, btwEffectivePersona, assetSort, btwUsage]);

	const visibleBtwEntries = useMemo(
		() => (sectionExpandedAll.btw ? sortedBtwEntries : sortedBtwEntries.slice(0, ROOT_VISIBLE_LIMIT)),
		[sortedBtwEntries, sectionExpandedAll.btw],
	);
	const hiddenBtwCount = Math.max(0, sortedBtwEntries.length - visibleBtwEntries.length);

	// 3. 角色卡：当前激活卡置顶、收藏次之、其余按全局排序方式（默认最近使用）；未搜索时默认展示前 6 项
	const sortedCards = useMemo(() => {
		const list = cardsData?.cards ?? [];
		const q = cardSearch.trim().toLowerCase();
		const filtered = q ? list.filter((c) => c.name.toLowerCase().includes(q)) : list;
		return sortAssetItems(filtered, assetSort, {
			isActive: (c) => c.path === currentCardPath,
			isFav: (c) => c.fav,
			lastUsedAt: (c) => c.lastUsedAt ?? 0,
			mtimeMs: (c) => c.mtimeMs,
			name: (c) => c.name,
		});
	}, [cardsData, currentCardPath, cardSearch, assetSort]);

	const hasCardSearch = cardSearch.trim().length > 0;
	const visibleCards = useMemo(
		() => (hasCardSearch || sectionExpandedAll.cards ? sortedCards : sortedCards.slice(0, ROOT_VISIBLE_LIMIT)),
		[sortedCards, hasCardSearch, sectionExpandedAll.cards],
	);
	const hiddenCardCount = Math.max(0, sortedCards.length - visibleCards.length);

	// 4. 世界书：当前卡已挂载置顶，其余按全局排序方式（默认最近使用），默认展示前 6 项
	const activeLoreSet = useMemo(
		() => new Set(normalizeActiveLorebooks(loreData?.active ?? null)),
		[loreData],
	);

	const sortedLorebooks = useMemo(() => {
		const list = loreData?.books ?? [];
		return sortAssetItems(list, assetSort, {
			isActive: (b) => activeLoreSet.has(b.path),
			lastUsedAt: (b) => b.lastUsedAt ?? 0,
			mtimeMs: (b) => b.mtimeMs ?? 0,
			name: (b) => b.name,
		});
	}, [loreData, activeLoreSet, assetSort]);

	const visibleLorebooks = useMemo(
		() => (sectionExpandedAll.lorebook ? sortedLorebooks : sortedLorebooks.slice(0, ROOT_VISIBLE_LIMIT)),
		[sortedLorebooks, sectionExpandedAll.lorebook],
	);
	const hiddenLoreCount = Math.max(0, sortedLorebooks.length - visibleLorebooks.length);

	const renderMoreToggle = (
		section: "personas" | "btw" | "cards" | "lorebook",
		totalCount: number,
		hiddenCount: number,
		padLeft: number,
	) => {
		if (totalCount <= ROOT_VISIBLE_LIMIT) return null;
		const isAllOpen = sectionExpandedAll[section];
		return (
			<div
				className="fe-row fe-more-row"
				style={{ paddingLeft: padLeft }}
				onClick={() => setSectionExpandedAll((prev) => ({ ...prev, [section]: !prev[section] }))}
				role="button"
				tabIndex={0}
				onKeyDown={(e) => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						setSectionExpandedAll((prev) => ({ ...prev, [section]: !prev[section] }));
					}
				}}
			>
				<span className="fe-chev">
					{isAllOpen ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
				</span>
				<span className="fe-label">
					{isAllOpen ? t("收起其余项") : t("展开其余 {n} 项", { n: hiddenCount })}
				</span>
			</div>
		);
	};

	const renderChatProjectsGroup = (
		card: CardLibItem,
		folder: string,
		mode: "rp" | "agent",
		chatList: ExplorerChatEntry[],
		baseIndent: number,
	) => {
		const groupKey = `card:${folder}:mode:${mode}`;
		const isCurrentCard = folder === currentCardFolder;
		const open = isOpen(groupKey);
		const title = mode === "agent" ? t("写作对话") : t("扮演对话");

		return (
			<div key={groupKey}>
				<div
					className="fe-row fe-mode-row"
					style={{ paddingLeft: baseIndent }}
					onClick={() => toggleKey(groupKey)}
					role="button"
					tabIndex={0}
					onKeyDown={(e) => {
						if (e.key === "Enter") toggleKey(groupKey);
					}}
				>
					<span className="fe-chev">
						{open ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
					</span>
					<IconSessions size={13} className={`fe-ico-mode ${mode}`} />
					<span className="fe-label">{title}</span>
					{chatList.length > 0 && <span className="fe-count">{chatList.length}</span>}
					<span className="fe-row-acts">
						<button
							type="button"
							className="fe-mini-btn"
							disabled={busy}
							title={mode === "agent" ? t("新建写作项目") : t("新建扮演项目")}
							onClick={(e) => {
								e.stopPropagation();
								void onNewProject(mode, card.path);
							}}
						>
							<IconPlus size={11} />
						</button>
					</span>
				</div>

				{open && (
					<div>
						{chatList.length === 0 ? (
							<div className="fe-empty-row" style={{ paddingLeft: baseIndent + 22 }}>
								{t("暂无项目")}
							</div>
						) : (
							chatList.map((chat) => {
								const projKey = `card:${folder}:proj:${chat.id}`;
								const isCurProj = isCurrentCard && currentChatId === chat.id;
								const projOpen = isOpen(projKey);
								const sessGroupKey = `${projKey}:sessions`;
								const sessOpen = isOpen(sessGroupKey);
								const chatScope: FsScope = { kind: "chat", card: folder, chatId: chat.id };
								const chatScopeKey = scopeKeyOf(chatScope);
								const chatTree = fsTrees[chatScopeKey] ?? [];
								const scopeLabel = `${card.name} · ${chat.name}`;
								const isRenamingProj =
									renaming?.kind === "project" &&
									renaming.cardFolder === folder &&
									renaming.chatId === chat.id;
								const isDragOverProj = dragOverKey === projKey;

								return (
									<div key={projKey}>
										{/* 项目行（第一行即项目本身） */}
										<div
											className={`fe-row fe-proj-row ${isCurProj ? "cur" : ""} ${isDragOverProj ? "drag-over" : ""}`}
											style={{ paddingLeft: baseIndent + 12 }}
											onClick={() => {
												if (isRenamingProj) return;
												const nextOpen = !projOpen;
												toggleKey(projKey);
												if (nextOpen) {
													void loadScopeTree(chatScope);
												}
											}}
											onContextMenu={(e) => {
												e.preventDefault();
												e.stopPropagation();
												setContextMenu({ kind: "project", card, folder, chat, x: e.clientX, y: e.clientY });
											}}
											onDragOver={(e) => {
												e.preventDefault();
												e.stopPropagation();
												setDragOverKey(projKey);
											}}
											onDragLeave={(e) => {
												e.stopPropagation();
												if (dragOverKey === projKey) setDragOverKey(null);
											}}
											onDrop={(e) => {
												e.preventDefault();
												e.stopPropagation();
												setDragOverKey(null);
												if (e.dataTransfer.files?.length) {
													void uploadFilesTo(e.dataTransfer.files, chatScope, "");
												}
											}}
											role="button"
											tabIndex={0}
											onKeyDown={(e) => {
												if (isRenamingProj) return;
												if (e.key === "Enter") {
													const nextOpen = !projOpen;
													toggleKey(projKey);
													if (nextOpen) void loadScopeTree(chatScope);
												} else if (e.key === "F2") {
													e.preventDefault();
													renameSubmittingRef.current = false;
													setRenaming({ kind: "project", cardFolder: folder, chatId: chat.id, value: chat.name });
												}
											}}
											title={`${chat.name} · ${t("{n} 个会话", { n: chat.sessionCount })}`}
										>
											<span className="fe-chev">
												{projOpen ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
											</span>
											{projOpen ? (
												<IconFolderOpen size={13} className="fe-ico-proj open" />
											) : (
												<IconFolder size={13} className="fe-ico-proj" />
											)}
											{isRenamingProj ? (
												<input
													ref={renameInputRef}
													className="fe-rename-input"
													value={renaming.value}
													onClick={(e) => e.stopPropagation()}
													onChange={(e) => setRenaming((prev) => (prev ? { ...prev, value: e.target.value } : null))}
													onBlur={() => void handleConfirmRename()}
													onKeyDown={(e) => {
														e.stopPropagation();
														if (e.key === "Enter") {
															e.preventDefault();
															void handleConfirmRename();
														} else if (e.key === "Escape") {
															e.preventDefault();
															renameSubmittingRef.current = true;
															setRenaming(null);
														}
													}}
												/>
											) : (
												<span className="fe-label">{chat.name}</span>
											)}
											{!isRenamingProj && (
												<span className="fe-row-acts">
													<button
														type="button"
														className="fe-mini-btn"
														disabled={busy}
														title={t("新建会话")}
														onClick={(e) => {
															e.stopPropagation();
															void onNewSessionInChat(chat.id, card.path);
														}}
													>
														<IconPlus size={11} />
													</button>
													<button
														type="button"
														className="fe-mini-btn"
														title={t("新建文件")}
														onClick={(e) => {
															e.stopPropagation();
															openCreateIn(chatScope, scopeLabel, "", "file", projKey);
														}}
													>
														<IconDoc size={11} />
													</button>
												</span>
											)}
										</div>

										{creating?.anchorKey === projKey && renderInlineCreateBar(baseIndent + 28)}

										{projOpen && (
											<div>
												{/* 项目级第一行：会话列表 */}
												<div
													className="fe-row fe-sess-group-row"
													style={{ paddingLeft: baseIndent + 24 }}
													onClick={() => toggleKey(sessGroupKey)}
													onKeyDown={(e) => {
														if (e.key === "Enter" || e.key === " ") {
															e.preventDefault();
															toggleKey(sessGroupKey);
														}
													}}
													role="button"
													tabIndex={0}
												>
													<span className="fe-chev">
														{sessOpen ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
													</span>
													<IconSessions size={12.5} className="fe-ico-sess" />
													<span className="fe-label">{t("会话")}</span>
													<span className="fe-count">{chat.sessions.length}</span>
													<span className="fe-row-acts">
														<button
															type="button"
															className="fe-mini-btn"
															disabled={busy}
															title={t("在此项目新建会话")}
															onClick={(e) => {
																e.stopPropagation();
																void onNewSessionInChat(chat.id, card.path);
															}}
														>
															<IconPlus size={11} />
														</button>
													</span>
												</div>

												{sessOpen && (
													<div>
														{chat.sessions.length === 0 ? (
															<div className="fe-empty-row" style={{ paddingLeft: baseIndent + 42 }}>
																{t("暂无会话")}
															</div>
														) : (
															chat.sessions.map((s) => {
																const isCurSess = currentSession?.path === s.path;
																const titleText = s.name || s.firstMessage || t("新会话");
																const isRenamingSess =
																	renaming?.kind === "session" && renaming.sessionPath === s.path;
																return (
																	<div
																		key={s.path}
																		className={`fe-row fe-sess-row ${isCurSess ? "active" : ""}`}
																		style={{ paddingLeft: baseIndent + 38 }}
																		onClick={() => {
																			if (isRenamingSess) return;
																			void onOpenSession(s.path, isCurrentCard ? undefined : card.path);
																		}}
																		onContextMenu={(e) => {
																			e.preventDefault();
																			e.stopPropagation();
																			setContextMenu({
																				kind: "session",
																				card,
																				folder,
																				chat,
																				session: s,
																				isCurrent: isCurSess,
																				x: e.clientX,
																				y: e.clientY,
																			});
																		}}
																		role="button"
																		tabIndex={0}
																		onKeyDown={(e) => {
																			if (isRenamingSess) return;
																			if (e.key === "Enter" || e.key === " ") {
																				e.preventDefault();
																				void onOpenSession(s.path, isCurrentCard ? undefined : card.path);
																			} else if (e.key === "F2") {
																				e.preventDefault();
																				renameSubmittingRef.current = false;
																				setRenaming({ kind: "session", cardFolder: folder, sessionPath: s.path, value: s.name || "" });
																			}
																		}}
																		title={`${titleText}${s.modified ? `\n${timeAgoShort(s.modified)}` : ""}`}
																	>
																		<span className={`fe-sess-dot ${isCurSess ? "on" : ""}`} />
																		{isRenamingSess ? (
																			<input
																				ref={renameInputRef}
																				className="fe-rename-input"
																				value={renaming.value}
																				onClick={(e) => e.stopPropagation()}
																				onChange={(e) =>
																					setRenaming((prev) => (prev ? { ...prev, value: e.target.value } : null))
																				}
																				onBlur={() => void handleConfirmRename()}
																				onKeyDown={(e) => {
																					e.stopPropagation();
																					if (e.key === "Enter") {
																						e.preventDefault();
																						void handleConfirmRename();
																					} else if (e.key === "Escape") {
																						e.preventDefault();
																						renameSubmittingRef.current = true;
																						setRenaming(null);
																					}
																				}}
																			/>
																		) : (
																			<span className="fe-label">{titleText}</span>
																		)}
																		{!isRenamingSess && s.modified > 0 && (
																			<span className="fe-time">{timeAgoShort(s.modified)}</span>
																		)}
																	</div>
																);
															})
														)}
													</div>
												)}

												{/* 项目级第二行起：真实磁盘文件树（过滤顶部已由结构化「会话」组呈现的 会话/ 目录，避免重复显示） */}
												{renderFsNodes(
													chatScope,
													scopeLabel,
													chatTree.filter((n) => !(n.kind === "directory" && n.name === "会话")), // i18n-ignore：磁盘固定目录名
													0,
													baseIndent + 24,
												)}
											</div>
										)}
									</div>
								);
							})
						)}
					</div>
				)}
			</div>
		);
	};

	const uploadsTree = fsTrees["uploads"] ?? [];

	return (
		<div className="fe-explorer" aria-label={t("文件浏览器")}>
			<input
				ref={fileInputRef}
				type="file"
				multiple
				hidden
				onChange={(e) => {
					if (e.target.files?.length && uploadTarget) {
						void uploadFilesTo(e.target.files, uploadTarget.scope, uploadTarget.dir);
					}
					e.target.value = "";
				}}
			/>
			<input
				ref={chatZipInputRef}
				type="file"
				accept=".zip,application/zip"
				hidden
				onChange={(e) => {
					const f = e.target.files?.[0];
					const folderTarget = importChatZipFolder;
					e.target.value = "";
					setImportChatZipFolder(null);
					if (!f || !folderTarget) return;
					void (async () => {
						try {
							const r = await apiPostFile<{ chatId: string; fileCount: number }>(
								`/api/chats/import?card=${encodeURIComponent(folderTarget)}`,
								f,
							);
							await loadCardChats(folderTarget);
							onFsChanged();
							toast("info", t("已导入项目（{n} 个会话）", { n: r.fileCount }));
						} catch (err) {
							toast("error", err instanceof Error ? err.message : String(err));
						}
					})();
				}}
			/>

			{/* 排序方式切换条（位于 MCP 与 用户角色 之间，统一作用于左栏与各资产列表） */}
			<div className="fe-sort-bar" role="group" aria-label={t("列表排序方式")}>
				<span className="fe-sort-label">{t("排序")}</span>
				<div className="fe-sort-pills">
					{(
						[
							{ id: "recent-used", label: t("使用顺序"), tip: t("按最近使用顺序排列") },
							{ id: "recent-modified", label: t("修改时间"), tip: t("按最近修改时间排列") },
							{ id: "name", label: t("名称"), tip: t("按名称顺序排列") },
						] as Array<{ id: AssetSortMode; label: string; tip: string }>
					).map((opt) => (
						<button
							key={opt.id}
							type="button"
							className={`fe-sort-pill ${assetSort === opt.id ? "active" : ""}`}
							title={opt.tip}
							aria-pressed={assetSort === opt.id}
							onClick={() => {
								if (assetSort === opt.id) return;
								void setAssetSort(opt.id).catch((err) =>
									toast("error", err instanceof Error ? err.message : String(err)),
								);
							}}
						>
							{opt.label}
						</button>
					))}
				</div>
			</div>

			<div className="fe-section-scroll">
				{/* 1. 用户角色（默认点整行展开文件树；点右侧「详情」开汇总侧栏；展开后点角色直接快速切换，点「详情」开 420px 配置） */}
				<div className="fe-root-block">
					<div
						className={`fe-root-head ${personaOverviewOpen ? "viewing" : ""}`}
						onClick={() => setRootsOpen((p) => ({ ...p, personas: !p.personas }))}
						role="button"
						tabIndex={0}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								setRootsOpen((p) => ({ ...p, personas: !p.personas }));
							}
						}}
					>
						<span className="fe-chev">
							{rootsOpen.personas ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
						</span>
						<IconPersona size={14} className="fe-root-ico" />
						<span className="fe-root-title">{t("用户角色")}</span>
						{personasData && <span className="fe-count">{personasData.personas.length}</span>}
						<span className="fe-root-acts">
							<button
								type="button"
								className={`fe-detail-btn ${personaOverviewOpen ? "active" : ""}`}
								title={t("打开用户角色汇总")}
								onClick={(e) => {
									e.stopPropagation();
									onOpenPersonaOverview();
								}}
							>
								{t("详情")}
							</button>
							<button
								type="button"
								className="fe-mini-btn"
								title={t("新建身份")}
								onClick={(e) => {
									e.stopPropagation();
									onOpenPersonaOverview({ create: true });
								}}
							>
								<IconPlus size={11.5} />
							</button>
						</span>
					</div>
					{rootsOpen.personas && (
						<div className="fe-root-body">
							{!personasData ? (
								<div className="fe-empty-row" style={{ paddingLeft: 24 }}>{t("读取中…")}</div>
							) : sortedPersonas.length === 0 ? (
								<div className="fe-empty-row" style={{ paddingLeft: 24 }}>{t("暂无用户角色")}</div>
							) : (
								<>
									{visiblePersonas.map((p) => {
										const active = p.id === personasData.activeId;
										const locked = p.id === personasData.lockedForCard;
										const viewing = viewingPersonaId === p.id;
										const quickSelectPersona = () => {
											if (busy || active) return;
											void apiPost("/api/personas/select", { id: p.id })
												.then(() => {
													void loadPersonas();
													bumpWatchPanels();
													onPersonasChanged?.();
													toast("info", t("已切换用户角色：{name}", { name: p.name }));
												})
												.catch((err) => toast("error", err instanceof Error ? err.message : String(err)));
										};
										return (
											<div
												key={p.id}
												className={`fe-row fe-file-row fe-persona-row ${active ? "active" : ""} ${viewing ? "viewing" : ""}`}
												style={{ paddingLeft: 22 }}
												onClick={quickSelectPersona}
												onKeyDown={(e) => {
													if (e.key === "Enter" || e.key === " ") {
														e.preventDefault();
														quickSelectPersona();
													}
												}}
												role="button"
												tabIndex={0}
												title={active ? p.persona || p.name : t("点击切换用户角色：{name}", { name: p.name })}
											>
												{p.avatar ? (
													<img className="fe-card-thumb" src={personaAvatarUrl(p.id, avatarBust)} alt="" loading="lazy" />
												) : (
													<span className="fe-card-seal">{(p.name || "？").slice(0, 1)}</span>
												)}
												<span className="fe-label">{p.name}</span>
												{locked && <span className="fe-mini-tag">{t("锁定")}</span>}
												<button
													type="button"
													className={`fe-pick-btn ${viewing ? "active" : ""}`}
													title={t("查看详情与编辑")}
													onClick={(e) => {
														e.stopPropagation();
														onOpenPersonaDetail(p.id);
													}}
												>
													{t("详情")}
												</button>
											</div>
										);
									})}
									{renderMoreToggle("personas", sortedPersonas.length, hiddenPersonaCount, 14)}
								</>
							)}
						</div>
					)}
				</div>

				{/* 2. 助手 (/btw：默认点整行展开文件树；点右侧「详情」开汇总侧栏；展开后点模板直接快速切换，点「详情」开 420px 配置) */}
				<div className="fe-root-block">
					<div
						className={`fe-root-head ${btwOverviewOpen ? "viewing" : ""}`}
						onClick={() => setRootsOpen((p) => ({ ...p, btw: !p.btw }))}
						role="button"
						tabIndex={0}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								setRootsOpen((p) => ({ ...p, btw: !p.btw }));
							}
						}}
					>
						<span className="fe-chev">
							{rootsOpen.btw ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
						</span>
						<IconBot size={14} className="fe-root-ico" />
						<span className="fe-root-title">{t("助手")}</span>
						{btwConfig && <span className="fe-count">{sortedBtwEntries.length}</span>}
						<span className="fe-root-acts">
							<button
								type="button"
								className={`fe-detail-btn ${btwOverviewOpen ? "active" : ""}`}
								title={t("打开助手汇总")}
								onClick={(e) => {
									e.stopPropagation();
									onOpenBtwOverview();
								}}
							>
								{t("详情")}
							</button>
							<button
								type="button"
								className="fe-mini-btn"
								title={t("＋ 新增模板")}
								onClick={(e) => {
									e.stopPropagation();
									onOpenBtwOverview({ create: true });
								}}
							>
								<IconPlus size={11.5} />
							</button>
						</span>
					</div>
					{rootsOpen.btw && (
						<div className="fe-root-body">
							{!btwConfig ? (
								<div className="fe-empty-row" style={{ paddingLeft: 24 }}>{t("读取中…")}</div>
							) : sortedBtwEntries.length === 0 ? (
								<div className="fe-empty-row" style={{ paddingLeft: 24 }}>{t("暂无助手模板")}</div>
							) : (
								<>
									{visibleBtwEntries.map((entry) => {
										const hasBtwAvatar = Boolean(btwProfile?.avatar || btwConfig.btwAvatar);
										if (entry.kind === "custom") {
											const target: BtwEditTarget = { kind: "custom" };
											const viewing = isSameBtwTarget(viewingBtwTarget, target);
											return (
												<div
													key={entry.id}
													className={`fe-row fe-file-row fe-btw-row active ${viewing ? "viewing" : ""}`}
													style={{ paddingLeft: 22 }}
													onClick={() => onOpenBtwDetail(target)}
													onKeyDown={(e) => {
														if (e.key === "Enter" || e.key === " ") {
															e.preventDefault();
															onOpenBtwDetail(target);
														}
													}}
													role="button"
													tabIndex={0}
													title={entry.content}
												>
													{hasBtwAvatar ? (
														<img
															className="fe-card-thumb"
															src={personaAvatarUrl("__btw__", btwProfile?.bust)}
															alt=""
															loading="lazy"
														/>
													) : (
														<span className="fe-card-seal">{(btwProfile?.name || t("助手")).slice(0, 1)}</span>
													)}
													<span className="fe-label">{entry.name}</span>
													<span className="fe-mini-tag">{t("当前")}</span>
													<button
														type="button"
														className={`fe-pick-btn ${viewing ? "active" : ""}`}
														title={t("查看详情与编辑")}
														onClick={(e) => {
															e.stopPropagation();
															onOpenBtwDetail(target);
														}}
													>
														{t("详情")}
													</button>
												</div>
											);
										}
										const target: BtwEditTarget = { kind: "template", id: entry.id };
										const viewing = isSameBtwTarget(viewingBtwTarget, target);
										const quickSelectBtw = () => {
											if (busy || entry.active) return;
											void apiPut("/api/config", { btwPersona: entry.content, btwTemplateId: entry.id })
												.then(() => {
													void loadBtwConfig();
													bumpWatchPanels();
													toast("info", t("已切换助手性格：{name}", { name: entry.name }));
												})
												.catch((err) => toast("error", err instanceof Error ? err.message : String(err)));
										};
										return (
											<div
												key={entry.id}
												className={`fe-row fe-file-row fe-btw-row ${entry.active ? "active" : ""} ${viewing ? "viewing" : ""}`}
												style={{ paddingLeft: 22 }}
												onClick={quickSelectBtw}
												onKeyDown={(e) => {
													if (e.key === "Enter" || e.key === " ") {
														e.preventDefault();
														quickSelectBtw();
													}
												}}
												role="button"
												tabIndex={0}
												title={entry.active ? entry.content || entry.name : t("点击切换助手性格：{name}", { name: entry.name })}
											>
												{entry.active && hasBtwAvatar ? (
													<img
														className="fe-card-thumb"
														src={personaAvatarUrl("__btw__", btwProfile?.bust)}
														alt=""
														loading="lazy"
													/>
												) : (
													<span className="fe-card-seal">{(entry.name || "？").slice(0, 1)}</span>
												)}
												<span className="fe-label">{entry.name}</span>
												<button
													type="button"
													className={`fe-pick-btn ${viewing ? "active" : ""}`}
													title={t("查看详情与编辑")}
													onClick={(e) => {
														e.stopPropagation();
														onOpenBtwDetail(target);
													}}
												>
													{t("详情")}
												</button>
											</div>
										);
									})}
									{renderMoreToggle("btw", sortedBtwEntries.length, hiddenBtwCount, 14)}
								</>
							)}
						</div>
					)}
				</div>

				{/* 3. 角色卡（默认点整行展开文件树；点右侧「详情」开 360px 角色卡汇总；点具体卡展树，点「选择」切卡，点「详情」开 420px 介绍） */}
				<div className="fe-root-block">
					<div
						className={`fe-root-head ${cardOverviewOpen ? "viewing" : ""}`}
						onClick={() => setRootsOpen((p) => ({ ...p, cards: !p.cards }))}
						role="button"
						tabIndex={0}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								setRootsOpen((p) => ({ ...p, cards: !p.cards }));
							}
						}}
					>
						<span className="fe-chev">
							{rootsOpen.cards ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
						</span>
						<IconCard size={14} className="fe-root-ico" />
						<span className="fe-root-title">{t("角色卡")}</span>
						{cardsData && <span className="fe-count">{cardsData.cards.length}</span>}
						<span className="fe-root-acts">
							<button
								type="button"
								className={`fe-mini-btn ${cardSearchOpen ? "active" : ""}`}
								title={t("搜索角色卡")}
								onClick={(e) => {
									e.stopPropagation();
									setCardSearchOpen((v) => !v);
									if (!rootsOpen.cards) setRootsOpen((p) => ({ ...p, cards: true }));
								}}
							>
								<IconSearch size={11.5} />
							</button>
							<button
								type="button"
								className="fe-mini-btn"
								title={t("刷新文件树")}
								onClick={(e) => {
									e.stopPropagation();
									void refreshAll();
								}}
							>
								<IconRefresh size={11.5} />
							</button>
							<button
								type="button"
								className={`fe-detail-btn ${cardOverviewOpen ? "active" : ""}`}
								title={t("打开角色卡汇总")}
								onClick={(e) => {
									e.stopPropagation();
									onOpenCardOverview();
								}}
							>
								{t("详情")}
							</button>
							<button
								type="button"
								className="fe-mini-btn"
								title={t("新建或导入角色卡")}
								onClick={(e) => {
									e.stopPropagation();
									onOpenCardOverview({ create: true });
								}}
							>
								<IconPlus size={11.5} />
							</button>
						</span>
					</div>

					{rootsOpen.cards && (
						<div className="fe-root-body">
							{cardSearchOpen && (
								<div className="fe-search-wrap">
									<input
										className="fe-search-input"
										placeholder={t("筛选角色卡…")}
										value={cardSearch}
										onChange={(e) => setCardSearch(e.target.value)}
										autoFocus
									/>
								</div>
							)}

							{visibleCards.map((card) => {
								const folder = cardFolderFromPath(card.path);
								const isCur = card.path === currentCardPath;
								const viewingHistory = viewingCardPath === card.path;
								const viewingStudio = studioCardPath === card.path;
								if (!folder) {
									// 暂存卡无卡目录树：点行右侧「详情」进写卡平台，点整行查看历史/新建会话
									return (
										<div
											key={card.path}
											className={`fe-row fe-card-row ${isCur ? "cur active" : ""} ${viewingHistory || viewingStudio ? "viewing" : ""}`}
											style={{ paddingLeft: 14 }}
											onClick={() => onOpenCardHistory(card.path)}
											onKeyDown={(e) => {
												if (e.key === "Enter" || e.key === " ") {
													e.preventDefault();
													onOpenCardHistory(card.path);
												}
											}}
											role="button"
											tabIndex={0}
											title={card.name}
										>
											<IconCard size={13} />
											<span className="fe-label">{card.name}</span>
											<span className="fe-card-inline-acts" onClick={(e) => e.stopPropagation()}>
												<button
													type="button"
													className={`fe-pick-btn ${viewingHistory ? "active" : ""}`}
													title={t("查看历史记录与新建会话")}
													onClick={() => onOpenCardHistory(card.path)}
												>
													{t("历史")}
												</button>
												<button
													type="button"
													className={`fe-pick-btn ${viewingStudio ? "active" : ""}`}
													title={t("打开写卡平台")}
													onClick={() => onOpenCardStudio(card.path)}
												>
													{t("详情")}
												</button>
											</span>
										</div>
									);
								}

								const cardKey = `card:${folder}`;
								const open = isOpen(cardKey);
								const chatsForCard = cardChatsMap[folder];
								const cardScope: FsScope = { kind: "card", card: folder };
								const cardFiles = fsTrees[scopeKeyOf(cardScope)] ?? [];

								const toggleCardTree = () => {
									const nextOpen = !open;
									toggleKey(cardKey);
									if (nextOpen) {
										void loadCardChats(folder);
										void loadScopeTree(cardScope);
									}
								};

								return (
									<div key={cardKey}>
										<div
											className={`fe-row fe-card-row ${isCur ? "cur active" : ""} ${viewingHistory || viewingStudio ? "viewing" : ""}`}
											style={{ paddingLeft: 10 }}
											onClick={toggleCardTree}
											onKeyDown={(e) => {
												if (e.key === "Enter" || e.key === " ") {
													e.preventDefault();
													toggleCardTree();
												}
											}}
											onContextMenu={(e) => {
												e.preventDefault();
												e.stopPropagation();
												setContextMenu({ kind: "card", card, folder, x: e.clientX, y: e.clientY });
											}}
											role="button"
											tabIndex={0}
											title={card.name}
										>
											<span className="fe-chev">
												{open ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
											</span>
											{card.hasCover || card.isPng ? (
												<img
													className="fe-card-thumb"
													src={`/api/cards/image?path=${encodeURIComponent(card.path)}`}
													alt=""
													loading="lazy"
												/>
											) : (
												<span className="fe-card-seal">{((card.name || "").replace(/^[《「『【（(\[“"'·\s]+/, "") || card.name || "？").slice(0, 1)}</span>
											)}
											<span className="fe-label">{card.name}</span>
											{card.fav && <IconStar size={10.5} filled className="fe-fav-star" />}
											<span className="fe-card-inline-acts" onClick={(e) => e.stopPropagation()}>
												<button
													type="button"
													className={`fe-pick-btn ${viewingHistory ? "active" : ""}`}
													title={t("查看历史记录与新建会话")}
													onClick={() => onOpenCardHistory(card.path)}
												>
													{t("历史")}
												</button>
												<button
													type="button"
													className={`fe-pick-btn ${viewingStudio ? "active" : ""}`}
													title={t("打开写卡平台")}
													onClick={() => onOpenCardStudio(card.path)}
												>
													{t("详情")}
												</button>
											</span>
										</div>

										{open && (
											<div>
												{/* 卡级第 1 项：扮演对话 */}
												{renderChatProjectsGroup(card, folder, "rp", chatsForCard?.rpChats ?? [], 22)}
												{/* 卡级第 2 项：写作对话 */}
												{renderChatProjectsGroup(card, folder, "agent", chatsForCard?.agentChats ?? [], 22)}
												{/* 卡级第 3 项起：卡目录真实文件树 */}
												{creating?.anchorKey === cardKey && renderInlineCreateBar(36)}
												{renderFsNodes(cardScope, card.name, cardFiles, 0, 22)}
											</div>
										)}
									</div>
								);
							})}

							{!hasCardSearch && renderMoreToggle("cards", sortedCards.length, hiddenCardCount, 10)}
						</div>
					)}
				</div>

				{/* 4. 世界书（默认点整行展开目录树；点右侧「详情」开 360px 世界书目录；点具体世界书直接打开该书 420px 内容） */}
				<div className="fe-root-block">
					<div
						className={`fe-root-head ${loreOverviewOpen ? "viewing" : ""}`}
						onClick={() => setRootsOpen((p) => ({ ...p, lorebook: !p.lorebook }))}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								setRootsOpen((p) => ({ ...p, lorebook: !p.lorebook }));
							}
						}}
						role="button"
						tabIndex={0}
					>
						<span className="fe-chev">
							{rootsOpen.lorebook ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
						</span>
						<IconLorebook size={14} className="fe-root-ico" />
						<span className="fe-root-title">{t("世界书")}</span>
						{loreData && <span className="fe-count">{loreData.books.length}</span>}
						<span className="fe-root-acts">
							<button
								type="button"
								className={`fe-detail-btn ${loreOverviewOpen ? "active" : ""}`}
								title={t("打开世界书目录")}
								onClick={(e) => {
									e.stopPropagation();
									onOpenLoreOverview();
								}}
							>
								{t("详情")}
							</button>
							<button
								type="button"
								className="fe-mini-btn"
								title={t("新建世界书")}
								onClick={(e) => {
									e.stopPropagation();
									onOpenLoreOverview({ create: true });
								}}
							>
								<IconPlus size={11.5} />
							</button>
						</span>
					</div>
					{rootsOpen.lorebook && (
						<div className="fe-root-body">
							{!loreData ? (
								<div className="fe-empty-row" style={{ paddingLeft: 24 }}>{t("读取中…")}</div>
							) : sortedLorebooks.length === 0 ? (
								<div className="fe-empty-row" style={{ paddingLeft: 24 }}>{t("暂无世界书")}</div>
							) : (
								<>
									{visibleLorebooks.map((book) => {
										const mounted = activeLoreSet.has(book.path);
										const viewing = viewingLorePath === book.path;
										const quickToggleMount = () => {
											if (busy) return;
											void apiPost("/api/lorebooks/select", { path: book.path })
												.then(() => {
													void loadLorebooks();
													bumpWatchPanels();
													toast(
														"info",
														mounted
															? t("已卸下：{name}", { name: book.name })
															: t("已挂载：{name}", { name: book.name }),
													);
												})
												.catch((err) => toast("error", err instanceof Error ? err.message : String(err)));
										};
										return (
											<div
												key={book.path}
												className={`fe-row fe-file-row fe-lore-row ${mounted ? "mounted active" : ""} ${viewing ? "viewing" : ""}`}
												style={{ paddingLeft: 22 }}
												onClick={() => onOpenLoreBook(book.path, book.name)}
												onKeyDown={(e) => {
													if (e.key === "Enter" || e.key === " ") {
														e.preventDefault();
														onOpenLoreBook(book.path, book.name);
													}
												}}
												role="button"
												tabIndex={0}
												title={`${book.name} (${book.entryCount})`}
											>
												<span className={`fe-mount-dot ${mounted ? "on" : ""}`} title={mounted ? t("当前卡已挂载") : t("未挂载")} />
												<span className="fe-label">{book.name}</span>
												<span className="fe-count">{book.entryCount}</span>
												<button
													type="button"
													className={`fe-pick-btn ${mounted ? "active" : ""}`}
													disabled={busy}
													title={mounted ? t("卸下（不进会话）") : t("挂载（进会话）")}
													onClick={(e) => {
														e.stopPropagation();
														quickToggleMount();
													}}
												>
													{mounted ? t("已挂") : t("挂载")}
												</button>
											</div>
										);
									})}
									{renderMoreToggle("lorebook", sortedLorebooks.length, hiddenLoreCount, 14)}
								</>
							)}
						</div>
					)}
				</div>

				{/* 5. 资料（真实文件浏览器） */}
				<div className="fe-root-block">
					<div
						className={`fe-root-head ${fsSelection?.scope.kind === "uploads" && fsSelection.relPath === "" ? "viewing" : ""}`}
						onClick={() => setRootsOpen((p) => ({ ...p, uploads: !p.uploads }))}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								setRootsOpen((p) => ({ ...p, uploads: !p.uploads }));
							}
						}}
						role="button"
						tabIndex={0}
					>
						<span className="fe-chev">
							{rootsOpen.uploads ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
						</span>
						<IconUploads size={14} className="fe-root-ico" />
						<span className="fe-root-title">{t("资料")}</span>
						<span className="fe-root-acts">
							<button
								type="button"
								className={`fe-detail-btn ${fsSelection?.scope.kind === "uploads" && fsSelection.relPath === "" ? "active" : ""}`}
								title={t("打开资料画廊")}
								onClick={(e) => {
									e.stopPropagation();
									onSelectFs({ scope: { kind: "uploads" }, scopeLabel: t("资料"), relPath: "", kind: "directory" });
								}}
							>
								{t("详情")}
							</button>
							<button
								type="button"
								className="fe-mini-btn"
								title={t("新建文件")}
								onClick={(e) => {
									e.stopPropagation();
									setRootsOpen((p) => ({ ...p, uploads: true }));
									openCreateIn({ kind: "uploads" }, t("资料"), "uploads", "file", "fs:uploads:uploads");
								}}
							>
								<IconPlus size={11.5} />
							</button>
						</span>
					</div>
					{rootsOpen.uploads && (
						<div className="fe-root-body">
							{renderFsNodes({ kind: "uploads" }, t("资料"), uploadsTree, 0, 14)}
						</div>
					)}
				</div>
			</div>

			{/* 右键上下文菜单 */}
			{contextMenu && (
				<div
					ref={menuRef}
					className="fe-ctx-menu"
					role="menu"
					style={{
						left: menuPos?.left ?? contextMenu.x,
						top: menuPos?.top ?? contextMenu.y,
						visibility: menuPos ? "visible" : "hidden",
					}}
					onContextMenu={(e) => e.preventDefault()}
				>
					{contextMenu.kind === "fs-dir" && (
						<>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() =>
									openCreateIn(
										contextMenu.scope,
										contextMenu.scopeLabel,
										contextMenu.node.relPath,
										"file",
										`fs:${scopeKeyOf(contextMenu.scope)}:${contextMenu.node.relPath}`,
									)
								}
							>
								<IconPlus size={13} /> <span>{t("新建文件")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() =>
									openCreateIn(
										contextMenu.scope,
										contextMenu.scopeLabel,
										contextMenu.node.relPath,
										"dir",
										`fs:${scopeKeyOf(contextMenu.scope)}:${contextMenu.node.relPath}`,
									)
								}
							>
								<IconFolder size={13} /> <span>{t("新建子文件夹")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => triggerUploadTo(contextMenu.scope, contextMenu.node.relPath)}
							>
								<IconUpload size={13} /> <span>{t("导入文件到此文件夹")}</span>
							</button>
							<div className="fe-ctx-sep" />
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									onQuoteRef(contextMenu.scope, contextMenu.node.relPath, "directory", diskPathOf(contextMenu.scope, contextMenu.node));
									setContextMenu(null);
								}}
							>
								<IconQuoteRef size={13} /> <span>{t("引用到对话")}</span>
							</button>
							{!contextMenu.node.protected && !(contextMenu.scope.kind === "uploads" && !contextMenu.node.relPath.includes("/")) && (
								<button
									type="button"
									className="fe-ctx-item"
									onClick={() => {
										renameSubmittingRef.current = false;
										setRenaming({
											kind: "fs",
											scope: contextMenu.scope,
											scopeLabel: contextMenu.scopeLabel,
											relPath: contextMenu.node.relPath,
											nodeKind: "directory",
											value: contextMenu.node.name,
										});
										setContextMenu(null);
									}}
								>
									<IconPencil size={13} /> <span>{t("重命名")}</span> <span className="fe-ctx-kbd">F2</span>
								</button>
							)}
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => void handleCopyPath(contextMenu.scope, contextMenu.node)}
							>
								<IconDoc size={13} /> <span>{t("复制相对路径")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => void handleOpenInOs(contextMenu.scope, contextMenu.node.relPath)}
							>
								<IconFolderOpen size={13} /> <span>{t("在资源管理器中打开")}</span>
							</button>
							{!contextMenu.node.protected && !(contextMenu.scope.kind === "uploads" && !contextMenu.node.relPath.includes("/")) && (
								<>
									<div className="fe-ctx-sep" />
									<button
										type="button"
										className="fe-ctx-item danger"
										onClick={() => void handleDeleteFs(contextMenu.scope, contextMenu.node.relPath, "directory")}
									>
										<IconTrash size={13} /> <span>{t("删除文件夹")}</span>
									</button>
								</>
							)}
						</>
					)}

					{contextMenu.kind === "fs-file" && (
						<>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									onSelectFs({
										scope: contextMenu.scope,
										scopeLabel: contextMenu.scopeLabel,
										relPath: contextMenu.node.relPath,
										kind: "file",
									});
									setContextMenu(null);
								}}
							>
								<IconEye size={13} /> <span>{t("打开查看")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									onQuoteRef(contextMenu.scope, contextMenu.node.relPath, "file", diskPathOf(contextMenu.scope, contextMenu.node));
									setContextMenu(null);
								}}
							>
								<IconQuoteRef size={13} /> <span>{t("引用到对话")}</span>
							</button>
							<div className="fe-ctx-sep" />
							{!contextMenu.node.protected && !contextMenu.node.hotInject && (
								<button
									type="button"
									className="fe-ctx-item"
									onClick={() => {
										renameSubmittingRef.current = false;
										setRenaming({
											kind: "fs",
											scope: contextMenu.scope,
											scopeLabel: contextMenu.scopeLabel,
											relPath: contextMenu.node.relPath,
											nodeKind: "file",
											value: contextMenu.node.name,
										});
										setContextMenu(null);
									}}
								>
									<IconPencil size={13} /> <span>{t("重命名")}</span> <span className="fe-ctx-kbd">F2</span>
								</button>
							)}
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => void handleCopyPath(contextMenu.scope, contextMenu.node)}
							>
								<IconDoc size={13} /> <span>{t("复制相对路径")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => void handleOpenInOs(contextMenu.scope, contextMenu.node.relPath)}
							>
								<IconFolderOpen size={13} /> <span>{t("在资源管理器中定位")}</span>
							</button>
							{!contextMenu.node.hotInject && !contextMenu.node.protected && (
								<>
									<div className="fe-ctx-sep" />
									<button
										type="button"
										className="fe-ctx-item danger"
										onClick={() => void handleDeleteFs(contextMenu.scope, contextMenu.node.relPath, "file")}
									>
										<IconTrash size={13} /> <span>{t("删除")}</span>
									</button>
								</>
							)}
						</>
					)}

					{contextMenu.kind === "project" && (
						<>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const { chat, card } = contextMenu;
									setContextMenu(null);
									void onNewSessionInChat(chat.id, card.path);
								}}
							>
								<IconPlus size={13} /> <span>{t("新建会话")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() =>
									openCreateIn(
										{ kind: "chat", card: contextMenu.folder, chatId: contextMenu.chat.id },
										`${contextMenu.card.name} · ${contextMenu.chat.name}`,
										"",
										"file",
										`card:${contextMenu.folder}:proj:${contextMenu.chat.id}`,
									)
								}
							>
								<IconDoc size={13} /> <span>{t("新建文件")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() =>
									openCreateIn(
										{ kind: "chat", card: contextMenu.folder, chatId: contextMenu.chat.id },
										`${contextMenu.card.name} · ${contextMenu.chat.name}`,
										"",
										"dir",
										`card:${contextMenu.folder}:proj:${contextMenu.chat.id}`,
									)
								}
							>
								<IconFolder size={13} /> <span>{t("新建文件夹")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => triggerUploadTo({ kind: "chat", card: contextMenu.folder, chatId: contextMenu.chat.id }, "")}
							>
								<IconUpload size={13} /> <span>{t("导入文件到此项目")}</span>
							</button>
							<div className="fe-ctx-sep" />
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									renameSubmittingRef.current = false;
									setRenaming({
										kind: "project",
										cardFolder: contextMenu.folder,
										chatId: contextMenu.chat.id,
										value: contextMenu.chat.name,
									});
									setContextMenu(null);
								}}
							>
								<IconPencil size={13} /> <span>{t("重命名项目")}</span> <span className="fe-ctx-kbd">F2</span>
							</button>
							<a
								className="fe-ctx-item"
								href={`/api/chats/export?chatId=${encodeURIComponent(contextMenu.chat.id)}&card=${encodeURIComponent(contextMenu.folder)}`}
								download
								onClick={() => setContextMenu(null)}
							>
								<IconDownload size={13} /> <span>{t("导出项目 (zip)")}</span>
							</a>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => void handleOpenInOs({ kind: "chat", card: contextMenu.folder, chatId: contextMenu.chat.id })}
							>
								<IconFolderOpen size={13} /> <span>{t("在资源管理器中打开")}</span>
							</button>
							<div className="fe-ctx-sep" />
							<button
								type="button"
								className="fe-ctx-item danger"
								onClick={() => void handleDeleteProject(contextMenu.folder, contextMenu.chat.id, contextMenu.chat.name)}
							>
								<IconTrash size={13} /> <span>{t("删除项目")}</span>
							</button>
						</>
					)}

					{contextMenu.kind === "card" && (
						<>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const p = contextMenu.card.path;
									setContextMenu(null);
									void onSwitchCard(p);
								}}
							>
								<IconEye size={13} /> <span>{t("切换到此角色卡")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const p = contextMenu.card.path;
									setContextMenu(null);
									onOpenCardStudio(p);
								}}
							>
								<IconEdit size={13} /> <span>{t("打开写卡平台")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const p = contextMenu.card.path;
									setContextMenu(null);
									onOpenCardHistory(p);
								}}
							>
								<IconSessions size={13} /> <span>{t("查看历史记录")}</span>
							</button>
							<div className="fe-ctx-sep" />
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const p = contextMenu.card.path;
									setContextMenu(null);
									void onNewProject("rp", p);
								}}
							>
								<IconPlus size={13} /> <span>{t("新建扮演项目")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const p = contextMenu.card.path;
									setContextMenu(null);
									void onNewProject("agent", p);
								}}
							>
								<IconPlus size={13} /> <span>{t("新建写作项目")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const f = contextMenu.folder;
									setContextMenu(null);
									setImportChatZipFolder(f);
									chatZipInputRef.current?.click();
								}}
							>
								<IconUpload size={13} /> <span>{t("导入项目 (zip)")}</span>
							</button>
							<div className="fe-ctx-sep" />
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() =>
									openCreateIn(
										{ kind: "card", card: contextMenu.folder },
										contextMenu.card.name,
										"",
										"file",
										`card:${contextMenu.folder}`,
									)
								}
							>
								<IconDoc size={13} /> <span>{t("在卡目录新建文件")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => void handleOpenInOs({ kind: "card", card: contextMenu.folder })}
							>
								<IconFolderOpen size={13} /> <span>{t("在资源管理器中打开")}</span>
							</button>
						</>
					)}

					{contextMenu.kind === "session" && (
						<>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const { session, card, folder } = contextMenu;
									setContextMenu(null);
									void onOpenSession(session.path, folder === currentCardFolder ? undefined : card.path);
								}}
							>
								<IconEye size={13} /> <span>{t("打开会话")}</span>
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									renameSubmittingRef.current = false;
									setRenaming({
										kind: "session",
										sessionPath: contextMenu.session.path,
										cardFolder: contextMenu.folder,
										value: contextMenu.session.name || contextMenu.session.firstMessage || "",
									});
									setContextMenu(null);
								}}
							>
								<IconPencil size={13} /> <span>{t("重命名")}</span>
							</button>
							{!contextMenu.isCurrent && (
								<>
									<div className="fe-ctx-sep" />
									<button
										type="button"
										className="fe-ctx-item danger"
										onClick={() =>
											void handleDeleteSession(
												contextMenu.folder,
												contextMenu.session.path,
												contextMenu.session.name || contextMenu.session.firstMessage,
											)
										}
									>
										<IconTrash size={13} /> <span>{t("删除对话")}</span>
									</button>
								</>
							)}
						</>
					)}
				</div>
			)}
		</div>
	);
}
