/**
 * V3 工作区七大逐级展开功能抽屉（L2 360px 功能管理侧栏 + L3 420px 详情/编辑子栏）。
 *
 * 设计原则：
 * - 底层 1:1 映射磁盘工作区文件（零黑箱数据库），每个抽屉右上角都可一键切换至原始文件视图；
 * - 交互上严格遵守梨园全站统一的 L1 (272px 导航) → L2 (360px 功能管理) → L3 (420px 编辑/预览) 逐级展开规则，
 *   不再一上来炸开 60% 宽叠多层头栏的文件浏览器；
 * - 视觉复用白瓷·朱砂设计变量、`.conn-editor-sub` 详情壳与现有 `LoreEntryEditor` / `JsonExplorerView` 组件。
 */

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
	apiDelete,
	apiGetCacheClear,
	apiPost,
	copyLibraryLorebookToWorkspaceApi,
	downloadWorkspaceArchive,
	fetchLibraryLorebookEntries,
	fetchLibraryLorebooks,
	fetchWorkspaceLoreEntry,
	fetchWorkspaceOverview,
	formatFsBytes,
	fsDelete,
	fsMkdir,
	fsRawUrl,
	fsReadFile,
	fsRename,
	fsTree,
	fsUpload,
	fsWriteFile,
	importLibraryLorebookApi,
	saveWorkspaceLoreEntry,
	setWorkspaceCoverApi,
	updateWorkspaceMetaApi,
	type FsScope,
	type FsTreeNode,
	type LibraryLoreBookItem,
	type WorkspaceLoreEntryDoc,
	type WorkspaceOverviewResponse,
} from "../api.ts";
import { fillPanelTemplate } from "../../../src/panelTemplate.ts";
import type { RpPanel, WireSessionInfo, WireStoryFile, WorldState } from "../wire.ts";
import { renderMarkdown } from "./ArtifactPanel.tsx";
import { LoreEntryEditor } from "./LoreEntryEditor.tsx";
import { JsonExplorerView } from "./JsonExplorerView.tsx";
import { ConfirmButton, useAction, usePanelManualRefreshTick, useWatchPanelsTick } from "./kit.tsx";
import {
	IconBookText,
	IconBookmark,
	IconCheck,
	IconChevronDown,
	IconChevronLeft,
	IconChevronRight,
	IconClose,
	IconCode,
	IconDoc,
	IconDock,
	IconDownload,
	IconEdit,
	IconExternalLink,
	IconFolder,
	IconFolderOpen,
	IconFolderPlus,
	IconImage,
	IconLorebook,
	IconPencil,
	IconPlus,
	IconQuoteRef,
	IconSave,
	IconSearch,
	IconSparkles,
	IconStatus,
	IconTrash,
	IconUpload,
	IconWorldline,
} from "./icons.tsx";
import { t } from "../i18n/index.ts";
import "./WorkspaceV3.css";

// ============================================================================
// 共享类型与工具函数
// ============================================================================

export type WorkspaceDrawerDetail =
	| { kind: "story-chapter"; relPath: string; title?: string }
	| { kind: "lore-entry"; relPath: string; title?: string; bookFolder?: string }
	| { kind: "lore-warehouse" }
	| { kind: "greeting"; relPath: string; title?: string; index?: number }
	| { kind: "profile-doc"; relPath: string; label: string }
	| {
			kind: "artifact-file";
			relPath: string;
			title?: string;
			isJson?: boolean;
			isImage?: boolean;
	  }
	| { kind: "panel-file"; relPath: string; panelName: string };

const PROFILE_SLOTS: Array<{ file: string; slot: string; label: () => string; hint: () => string }> = [
	{ file: "profile/description.md", slot: "description", label: () => t("角色描述"), hint: () => t("外貌、身份、背景与核心设定") },
	{ file: "profile/personality.md", slot: "personality", label: () => t("性格特征"), hint: () => t("性格关键词、习惯与说话风格") },
	{ file: "profile/scenario.md", slot: "scenario", label: () => t("故事场景"), hint: () => t("开局处境、舞台与双方关系") },
	{ file: "profile/mes_example.md", slot: "mes_example", label: () => t("对话示范"), hint: () => t("示例台词与语气锚点") },
	{ file: "profile/system_prompt.md", slot: "system_prompt", label: () => t("卡内系统提示词"), hint: () => t("角色卡附带的底层提示") },
	{ file: "profile/post_history.md", slot: "post_history", label: () => t("末端指令"), hint: () => t("附在历史对话末尾的提醒") },
	{ file: "profile/creator_notes.md", slot: "creator_notes", label: () => t("作者备注"), hint: () => t("卡作者说明与使用建议") },
];

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

function stripMdExt(name: string): string {
	return name.replace(/\.(?:md|markdown|txt)$/i, "");
}

function cleanSnippet(md: string, maxChars = 140): string {
	const cleaned = md
		.replace(/^---[\s\S]*?---\s*/, "")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/^#{1,6}\s+/gm, "")
		.replace(/[`*_~>]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return "";
	return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

function fmtRelativeTime(ms?: number): string {
	if (!ms) return "";
	const diff = Date.now() - ms;
	if (diff < 60_000) return t("刚刚");
	if (diff < 3_600_000) return t("{n} 分钟前", { n: Math.floor(diff / 60_000) });
	if (diff < 86_400_000) return t("{n} 小时前", { n: Math.floor(diff / 3_600_000) });
	const d = new Date(ms);
	return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function sanitizeFileSlug(raw: string): string {
	return raw
		.trim()
		.replace(/[\\/:*?"<>|]+/g, "-")
		.replace(/\s+/g, "-")
		.replace(/^\.+|\.+$/g, "")
		.slice(0, 48);
}

function findDirChildren(nodes: FsTreeNode[], dirRelPath: string): FsTreeNode[] {
	for (const n of nodes) {
		if (n.relPath === dirRelPath && n.kind === "directory") return n.children ?? [];
		if (n.children) {
			const hit = findDirChildren(n.children, dirRelPath);
			if (hit.length > 0) return hit;
		}
	}
	return [];
}

function panelKindLabel(kind: string): string {
	if (kind === "markdown") return t("文档");
	if (kind === "svg") return t("图形");
	if (kind === "html") return t("网页");
	return kind;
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

// ============================================================================
// 1. 会话管理抽屉（L2 360px）
// ============================================================================

export function WorkspaceSessionsDrawer({
	workspaceId,
	conversationMode,
	sessions,
	worldlineActive,
	busy,
	onOpenSession,
	onNewSession,
	onOpenWorldline,
	onImportStChat,
	onRefreshSessions,
	toast,
}: {
	workspaceId: string | null;
	conversationMode: "roleplay" | "agent";
	sessions: WireSessionInfo[] | null;
	worldlineActive?: boolean;
	busy: boolean;
	onOpenSession: (sessionPath: string, cardPath?: string) => Promise<void> | void;
	onNewSession: () => Promise<void> | void;
	onOpenWorldline?: () => void;
	onImportStChat?: () => void;
	onRefreshSessions: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy: acting, run } = useAction(toast);
	const [query, setQuery] = useState("");
	const [renamingPath, setRenamingPath] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");

	const list = sessions ?? [];
	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		const sorted = [...list].sort((a, b) => {
			if (a.current !== b.current) return a.current ? -1 : 1;
			return (b.modified || 0) - (a.modified || 0);
		});
		if (!q) return sorted;
		return sorted.filter(
			(s) =>
				(s.name ?? "").toLowerCase().includes(q) ||
				(s.firstMessage ?? "").toLowerCase().includes(q) ||
				(s.preview ?? "").toLowerCase().includes(q),
		);
	}, [list, query]);

	const commitRename = async (path: string) => {
		const next = renameDraft.trim();
		if (!next) {
			setRenamingPath(null);
			return;
		}
		await run(async () => {
			await apiPost("/api/sessions/rename", { path, name: next });
			setRenamingPath(null);
			onRefreshSessions();
		}, t("已重命名会话"));
	};

	const handleDelete = (path: string) =>
		run(async () => {
			await apiDelete(`/api/sessions?path=${encodeURIComponent(path)}`);
			onRefreshSessions();
		});

	const manualTick = usePanelManualRefreshTick();
	const lastManualTickRef = useRef(manualTick);
	useEffect(() => {
		if (manualTick !== lastManualTickRef.current) {
			lastManualTickRef.current = manualTick;
			onRefreshSessions();
		}
	}, [manualTick, onRefreshSessions]);

	return (
		<div className="v3-drawer-body">
			<div className="v3-drawer-toolbar">
				<button
					type="button"
					className="ws-pill-btn primary"
					disabled={busy || acting}
					onClick={() => void onNewSession()}
				>
					<IconPlus size={12.5} /> {t("新建会话")}
				</button>
				{onOpenWorldline && (
					<button
						type="button"
						className={`ws-pill-btn ${worldlineActive ? "primary-soft" : ""}`}
						onClick={onOpenWorldline}
					>
						<IconWorldline size={12.5} /> {t("世界线")}
					</button>
				)}
				{onImportStChat && workspaceId && (
					<button
						type="button"
						className="ws-pill-btn"
						title={t("导入酒馆聊天记录（ST.jsonl）到记忆库")}
						onClick={onImportStChat}
					>
						<IconUpload size={12} /> {t("酒馆记录")}
					</button>
				)}
			</div>

			{list.length > 3 && (
				<div className="up-search-bar v3-drawer-search">
					<IconSearch size={13} />
					<input
						type="search"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("搜索会话标题或对话内容…")}
					/>
				</div>
			)}

			<div className="v3-drawer-meta-strip">
				<span>{conversationMode === "agent" ? t("写作讨论会话") : t("扮演演出会话")}</span>
				<span>{t("共 {n} 条", { n: list.length })}</span>
			</div>

			<div className="v3-drawer-scroll">
				{sessions === null ? (
					<div className="sp-empty">{t("加载会话列表中…")}</div>
				) : filtered.length === 0 ? (
					<div className="sp-empty">
						{list.length === 0 ? t("暂无会话记录，点击上方「新建会话」开始。") : t("没有匹配的会话。")}
					</div>
				) : (
					<div className="v3-drawer-list">
						{filtered.map((s) => {
							const title = s.name?.trim() || s.firstMessage?.trim().slice(0, 36) || t("未命名会话");
							const preview = (s.preview || s.firstMessage || "").replace(/\s+/g, " ").trim();
							const isRenaming = renamingPath === s.path;
							return (
								<div
									key={s.path}
									className={`v3-drawer-card v3-session-card ${s.current ? "active" : ""}`}
								>
									{isRenaming ? (
										<form
											className="v3-inline-rename"
											onSubmit={(e) => {
												e.preventDefault();
												void commitRename(s.path);
											}}
										>
											<input
												type="text"
												className="panel-search"
												autoFocus
												value={renameDraft}
												onChange={(e) => setRenameDraft(e.target.value)}
												onKeyDown={(e) => {
													if (e.key === "Escape") setRenamingPath(null);
												}}
											/>
											<button type="submit" className="v3-mini-ico active" disabled={acting} title={t("保存")}>
												<IconCheck size={12} />
											</button>
											<button
												type="button"
												className="v3-mini-ico"
												onClick={() => setRenamingPath(null)}
												title={t("取消")}
											>
												<IconClose size={12} />
											</button>
										</form>
									) : (
										<button
											type="button"
											className="v3-session-card-main"
											onClick={() => void onOpenSession(s.path, workspaceId ? `cards/${workspaceId}` : undefined)}
										>
											<div className="v3-session-card-top">
												<span className="v3-session-card-title">{title}</span>
												{s.current && <span className="v3-badge accent">{t("当前")}</span>}
											</div>
											{preview && preview !== title && (
												<p className="v3-session-card-preview">{preview}</p>
											)}
											<div className="v3-session-card-foot">
												<span>{t("{n} 条消息", { n: s.messageCount })}</span>
												{s.modified > 0 && <span>· {fmtRelativeTime(s.modified)}</span>}
											</div>
										</button>
									)}
									{!isRenaming && (
										<div className="v3-drawer-row-acts">
											<button
												type="button"
												className="v3-mini-ico"
												disabled={busy || acting}
												title={t("重命名会话")}
												onClick={(e) => {
													e.stopPropagation();
													setRenamingPath(s.path);
													setRenameDraft(s.name?.trim() || title);
												}}
											>
												<IconPencil size={11.5} />
											</button>
											{!s.current && (
												<ConfirmButton
													className="v3-mini-ico danger"
													disabled={busy || acting}
													title={t("删除此会话")}
													confirmText={t("删")}
													onConfirm={() => handleDelete(s.path)}
												>
													<IconTrash size={11.5} />
												</ConfirmButton>
											)}
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}

// ============================================================================
// 2. 故事正文管理抽屉（L2 360px）
// ============================================================================

export function WorkspaceStoryDrawer({
	workspaceId,
	workspaceName,
	storyOutline,
	revisionKey,
	detail,
	canOpenInReader,
	onSelectDetail,
	onOpenStoryChapter,
	onQuoteRef,
	onChanged,
	toast,
}: {
	workspaceId: string | null;
	workspaceName: string;
	storyOutline: WireStoryFile[] | null;
	revisionKey: number;
	detail: WorkspaceDrawerDetail | null;
	canOpenInReader: boolean;
	onSelectDetail: (next: WorkspaceDrawerDetail | null) => void;
	onOpenStoryChapter?: (fileName: string) => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onChanged: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const watchTick = useWatchPanelsTick();
	const [nodes, setNodes] = useState<FsTreeNode[]>([]);
	const [loading, setLoading] = useState(true);
	const [query, setQuery] = useState("");
	const [reverse, setReverse] = useState(false);
	const [creating, setCreating] = useState(false);
	const [newName, setNewName] = useState("");

	const scope = useMemo<FsScope | null>(
		() => (workspaceId ? { kind: "workspace", workspace: workspaceId } : null),
		[workspaceId],
	);

	const load = useCallback(async () => {
		if (!scope) {
			setNodes([]);
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			apiGetCacheClear("/api/fs/tree");
			const res = await fsTree(scope);
			setNodes(findDirChildren(res.tree ?? [], "story"));
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [scope, toast]);

	useEffect(() => {
		void load();
	}, [load, revisionKey, watchTick]);

	const outlineMap = useMemo(() => {
		const m = new Map<string, WireStoryFile>();
		for (const f of storyOutline ?? []) m.set(f.name, f);
		return m;
	}, [storyOutline]);

	const chapters = useMemo(() => {
		const raw = nodes.filter((n) => n.kind === "file" && /\.(?:md|markdown|txt)$/i.test(n.name));
		const sorted = [...raw].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
		const ordered = reverse ? sorted.reverse() : sorted;
		const q = query.trim().toLowerCase();
		if (!q) return ordered;
		return ordered.filter((n) => {
			const meta = outlineMap.get(n.name);
			return (
				n.name.toLowerCase().includes(q) ||
				(meta?.title ?? "").toLowerCase().includes(q)
			);
		});
	}, [nodes, reverse, query, outlineMap]);

	const totalChapters = useMemo(
		() => nodes.filter((n) => n.kind === "file" && /\.(?:md|markdown|txt)$/i.test(n.name)).length,
		[nodes],
	);

	const activeRel = detail?.kind === "story-chapter" ? detail.relPath : null;

	const openCreate = () => {
		setNewName(`${pad2(totalChapters + 1)}-`);
		setCreating(true);
	};

	const handleCreate = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!scope) return;
		let clean = newName.trim().replace(/^\/+|\/+$/g, "");
		if (!clean) return;
		if (!/\.(?:md|markdown|txt)$/i.test(clean)) clean = `${clean}.md`;
		await run(async () => {
			const relPath = `story/${clean}`;
			await fsWriteFile(scope, relPath, `# ${stripMdExt(clean)}\n\n`, { createOnly: true });
			setCreating(false);
			setNewName("");
			onChanged();
			await load();
			onSelectDetail({ kind: "story-chapter", relPath, title: stripMdExt(clean) });
		}, t("已新建章节"));
	};

	if (!scope) return <div className="sp-empty">{t("请先选择一个工作区")}</div>;

	return (
		<div className="v3-drawer-body">
			<div className="v3-drawer-toolbar">
				<button type="button" className="ws-pill-btn primary" disabled={busy} onClick={openCreate}>
					<IconPlus size={12.5} /> {t("新建章节")}
				</button>
				{totalChapters > 1 && (
					<div className="v3-seg-group">
						<button
							type="button"
							className={`v3-seg-btn ${!reverse ? "active" : ""}`}
							onClick={() => setReverse(false)}
						>
							{t("正序")}
						</button>
						<button
							type="button"
							className={`v3-seg-btn ${reverse ? "active" : ""}`}
							onClick={() => setReverse(true)}
						>
							{t("倒序")}
						</button>
					</div>
				)}
				{workspaceId && (
					<button
						type="button"
						className="ws-pill-btn"
						title={t("导出工作区归档")}
						onClick={() => void run(() => downloadWorkspaceArchive(workspaceId, { fallbackName: workspaceName }))}
					>
						<IconDownload size={12} /> {t("导出")}
					</button>
				)}
			</div>

			{creating && (
				<form className="v3-drawer-inline-form" onSubmit={(e) => void handleCreate(e)}>
					<input
						className="panel-search"
						autoFocus
						value={newName}
						onChange={(e) => setNewName(e.target.value)}
						placeholder={t("章名（如 03-夜闯寒潭.md）…")}
						onKeyDown={(e) => {
							if (e.key === "Escape") setCreating(false);
						}}
					/>
					<button type="submit" className="ws-pill-btn primary" disabled={busy || !newName.trim()}>
						{t("创建")}
					</button>
					<button type="button" className="ws-pill-btn" onClick={() => setCreating(false)}>
						{t("取消")}
					</button>
				</form>
			)}

			{totalChapters > 6 && (
				<div className="up-search-bar v3-drawer-search">
					<IconSearch size={13} />
					<input
						type="search"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("筛选章节标题或文件名…")}
					/>
				</div>
			)}

			<div className="v3-drawer-meta-strip">
				<span>{t("共 {n} 章", { n: totalChapters })}</span>
				<span>{t("点击章节在右侧展开编辑")}</span>
			</div>

			<div className="v3-drawer-scroll">
				{loading && nodes.length === 0 ? (
					<div className="sp-empty">{t("读取章节目录中…")}</div>
				) : chapters.length === 0 ? (
					<div className="sp-empty">
						{totalChapters === 0
							? t("故事正文还是空的，推进剧情后会自动归档于此，也可点击上方「新建章节」。")
							: t("没有符合筛选条件的章节。")}
					</div>
				) : (
					<div className="v3-drawer-compact-list">
						{chapters.map((ch, idx) => {
							const seq = reverse ? chapters.length - idx : idx + 1;
							const meta = outlineMap.get(ch.name);
							const title = meta?.title || stripMdExt(ch.name);
							const isActive = activeRel === ch.relPath;
							return (
								<div key={ch.relPath} className={`v3-drawer-row v3-story-row ${isActive ? "active" : ""}`}>
									<button
										type="button"
										className="v3-drawer-row-main"
										title={`${title}\n${ch.relPath}`}
										onClick={() => onSelectDetail({ kind: "story-chapter", relPath: ch.relPath, title })}
									>
										<span className="v3-story-seq">{pad2(seq)}</span>
										<span className="v3-drawer-row-title">{title}</span>
										<span className="v3-drawer-row-sub">
											{meta ? t("{n} 字", { n: meta.chars }) : formatFsBytes(ch.sizeBytes)}
										</span>
									</button>
									<div className="v3-drawer-row-acts">
										{canOpenInReader && onOpenStoryChapter && (
											<button
												type="button"
												className="v3-mini-ico"
												title={t("在主阅读器中定位此章")}
												onClick={(e) => {
													e.stopPropagation();
													onOpenStoryChapter(ch.name);
												}}
											>
												<IconBookText size={12} />
											</button>
										)}
										<button
											type="button"
											className="v3-mini-ico"
											title={t("引用到对话")}
											onClick={(e) => {
												e.stopPropagation();
												onQuoteRef(scope, ch.relPath, "file");
											}}
										>
											<IconQuoteRef size={11.5} />
										</button>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}

// ============================================================================
// 3. 局内面板管理抽屉（L2 360px）
// ============================================================================

export function WorkspacePanelsDrawer({
	workspaceId,
	charName,
	agentPanels,
	statusPanelActive,
	activeAgentPanelName,
	panelBusy,
	revisionKey,
	detail,
	onSelectDetail,
	onToggleStatusPanel,
	onToggleAgentPanel,
	onImportPanelsFile,
	onDeleteAgentPanel,
	onChanged,
	toast,
}: {
	workspaceId: string | null;
	charName?: string;
	agentPanels: RpPanel[];
	statusPanelActive: boolean;
	activeAgentPanelName: string | null;
	panelBusy: boolean;
	revisionKey: number;
	detail: WorkspaceDrawerDetail | null;
	onSelectDetail: (next: WorkspaceDrawerDetail | null) => void;
	onToggleStatusPanel: () => void;
	onToggleAgentPanel: (name: string) => void;
	onImportPanelsFile: (file: File) => Promise<void>;
	onDeleteAgentPanel: (name: string) => Promise<void>;
	onChanged: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const watchTick = useWatchPanelsTick();
	const importRef = useRef<HTMLInputElement>(null);
	const [panelFiles, setPanelFiles] = useState<FsTreeNode[]>([]);
	const [creating, setCreating] = useState(false);
	const [newName, setNewName] = useState("");
	const [newExt, setNewExt] = useState<"html" | "md" | "svg">("html");

	const scope = useMemo<FsScope | null>(
		() => (workspaceId ? { kind: "workspace", workspace: workspaceId } : null),
		[workspaceId],
	);

	const loadFiles = useCallback(async () => {
		if (!scope) {
			setPanelFiles([]);
			return;
		}
		try {
			const res = await fsTree(scope);
			setPanelFiles(findDirChildren(res.tree ?? [], "panels").filter((n) => n.kind === "file"));
		} catch {
			setPanelFiles([]);
		}
	}, [scope]);

	useEffect(() => {
		void loadFiles();
	}, [loadFiles, revisionKey, watchTick]);

	// 合并运行时面板与磁盘 panels/ 文件，保留磁盘路径以便在 L3 源码编辑
	const items = useMemo(() => {
		const map = new Map<
			string,
			{ name: string; kind: string; relPath?: string; runtime?: RpPanel }
		>();
		for (const p of agentPanels) {
			map.set(p.name, { name: p.name, kind: p.kind, runtime: p });
		}
		for (const f of panelFiles) {
			const stem = f.name.replace(/\.(?:html|htm|svg|md|markdown)$/i, "");
			const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
			const inferred = ext === "svg" ? "svg" : ext === "md" || ext === "markdown" ? "markdown" : "html";
			const cur = map.get(stem);
			if (cur) {
				cur.relPath = f.relPath;
			} else {
				map.set(stem, { name: stem, kind: inferred, relPath: f.relPath });
			}
		}
		return [...map.values()];
	}, [agentPanels, panelFiles]);

	const handleCreate = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!scope) return;
		const slug = sanitizeFileSlug(newName);
		if (!slug) return;
		const relPath = `panels/${slug}.${newExt}`;
		const template =
			newExt === "html"
				? `<div style="padding:12px;font-family:sans-serif">\n  <h3 style="margin:0 0 8px">${slug}</h3>\n  <p>{{state.time}}</p>\n</div>\n`
				: newExt === "svg"
					? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">\n  <rect width="320" height="180" rx="12" fill="#f7f5f1"/>\n  <text x="160" y="96" text-anchor="middle" fill="#2d2620">${slug}</text>\n</svg>\n`
					: `# ${slug}\n\n`;
		await run(async () => {
			await fsWriteFile(scope, relPath, template, { createOnly: true });
			setCreating(false);
			setNewName("");
			onChanged();
			await loadFiles();
			onSelectDetail({ kind: "panel-file", relPath, panelName: slug });
		}, t("已新建自定义面板"));
	};

	const activeDetailPath = detail?.kind === "panel-file" ? detail.relPath : null;

	return (
		<div className="v3-drawer-body">
			<input
				ref={importRef}
				type="file"
				accept=".json,application/json"
				style={{ display: "none" }}
				onChange={(e) => {
					const file = e.target.files?.[0];
					e.target.value = "";
					if (file) void onImportPanelsFile(file);
				}}
			/>
			<div className="v3-drawer-toolbar">
				<button type="button" className="ws-pill-btn primary" disabled={busy || !scope} onClick={() => setCreating(true)}>
					<IconPlus size={12.5} /> {t("新建面板")}
				</button>
				<button type="button" className="ws-pill-btn" onClick={() => importRef.current?.click()}>
					<IconUpload size={12} /> {t("导入")}
				</button>
				{agentPanels.length > 0 && (
					<button
						type="button"
						className="ws-pill-btn"
						onClick={() => exportPanelsJson(charName, agentPanels)}
					>
						<IconDownload size={12} /> {t("全部导出")}
					</button>
				)}
			</div>

			{creating && (
				<form className="v3-drawer-inline-form" onSubmit={(e) => void handleCreate(e)}>
					<input
						className="panel-search"
						autoFocus
						value={newName}
						onChange={(e) => setNewName(e.target.value)}
						placeholder={t("面板名称（如 宗门态势）…")}
						onKeyDown={(e) => {
							if (e.key === "Escape") setCreating(false);
						}}
					/>
					<select
						className="v3-mini-select"
						value={newExt}
						onChange={(e) => setNewExt(e.target.value as "html" | "md" | "svg")}
					>
						<option value="html">HTML</option>
						<option value="md">Markdown</option>
						<option value="svg">SVG</option>
					</select>
					<button type="submit" className="ws-pill-btn primary" disabled={busy || !newName.trim()}>
						{t("创建")}
					</button>
				</form>
			)}

			<div className="v3-drawer-scroll">
				<div className="v3-drawer-section-label">{t("内置运行态面板")}</div>
				<button
					type="button"
					className={`v3-drawer-card v3-panel-feature-card ${statusPanelActive ? "active" : ""}`}
					onClick={onToggleStatusPanel}
				>
					<span className="v3-panel-feature-ico">
						<IconStatus size={16} />
					</span>
					<span className="v3-panel-feature-text">
						<strong>{t("局内状态 & 登场名录")}</strong>
						<span>{t("时间地点、人物状态、MVU 变量与在场角色")}</span>
					</span>
					<span className={`v3-badge ${statusPanelActive ? "accent" : ""}`}>
						{statusPanelActive ? t("已开启") : t("打开")}
					</span>
				</button>

				<div className="v3-drawer-section-label">
					{t("工作区自定义面板")} · {items.length}
				</div>
				{items.length === 0 ? (
					<div className="sp-empty">{t("暂无自定义面板。可让 Agent 绘制地图/面板，或点击上方「新建面板」。")}</div>
				) : (
					<div className="v3-drawer-compact-list">
						{items.map((item) => {
							const floatOn = activeAgentPanelName === item.name;
							const editingThis = Boolean(item.relPath && activeDetailPath === item.relPath);
							return (
								<div
									key={item.name}
									className={`v3-drawer-row ${editingThis || floatOn ? "active" : ""}`}
								>
									<button
										type="button"
										className="v3-drawer-row-main"
										onClick={() => {
											if (item.relPath) {
												onSelectDetail({
													kind: "panel-file",
													relPath: item.relPath,
													panelName: item.name,
												});
											} else {
												onToggleAgentPanel(item.name);
											}
										}}
									>
										<IconDock size={13.5} />
										<span className="v3-drawer-row-title">{item.name}</span>
										<span className="v3-badge">{panelKindLabel(item.kind)}</span>
									</button>
									<div className="v3-drawer-row-acts always">
										{item.runtime && (
											<button
												type="button"
												className={`v3-mini-ico ${floatOn ? "active" : ""}`}
												title={floatOn ? t("关闭浮窗") : t("在浮窗中打开")}
												onClick={(e) => {
													e.stopPropagation();
													onToggleAgentPanel(item.name);
												}}
											>
												<IconExternalLink size={11.5} />
											</button>
										)}
										{item.runtime && (
											<button
												type="button"
												className="v3-mini-ico"
												title={t("导出此面板")}
												onClick={(e) => {
													e.stopPropagation();
													exportPanelsJson(charName, [item.runtime!], item.name);
												}}
											>
												<IconDownload size={11.5} />
											</button>
										)}
										<ConfirmButton
											className="v3-mini-ico danger"
											disabled={panelBusy || busy}
											title={t("删除此面板")}
											confirmText={t("删")}
											onConfirm={async () => {
												if (item.runtime) {
													await onDeleteAgentPanel(item.name);
												} else if (scope && item.relPath) {
													await fsDelete(scope, item.relPath);
												}
												if (editingThis) onSelectDetail(null);
												onChanged();
												await loadFiles();
											}}
										>
											<IconTrash size={11.5} />
										</ConfirmButton>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}

// ============================================================================
// 4. 文档与产物抽屉（L2 360px：多文档 / 多级目录自由产物柜）
// ============================================================================

const DEDICATED_WS_ROOTS = new Set([
	"story",
	"profile",
	"greetings",
	"lore",
	"preset",
	"panels",
	"cover.png",
	"card.json",
]);
const TECH_EXTENSION_ROOTS = new Set(["ui", "scripts", "skills"]);

function isNoiseArtifact(node: FsTreeNode): boolean {
	return node.name.startsWith(".") || /\.bak(?:\.|$)/i.test(node.name);
}

function artifactDisplayMeta(node: FsTreeNode): {
	label: string;
	badge?: string;
	badgeAccent?: boolean;
	isJson?: boolean;
	isImage?: boolean;
} {
	const isJson = node.kind === "file" && /\.(?:json|jsonl|ndjson)$/i.test(node.name);
	const isImage = node.kind === "file" && node.category === "image";
	if (node.relPath === "memory/MEMORY.md") {
		return { label: t("长期记忆索引"), badge: t("常驻索引"), badgeAccent: true };
	}
	if (node.relPath === "memory/ST.jsonl" || (node.relPath.startsWith("memory/") && /\.jsonl$/i.test(node.name))) {
		return {
			label: node.relPath === "memory/ST.jsonl" ? t("酒馆历史记录") : stripMdExt(node.name),
			badge: t("酒馆"),
			isJson: true,
		};
	}
	return {
		label: node.kind === "directory" ? node.name : stripMdExt(node.name),
		badge: isJson ? "JSON" : undefined,
		isJson,
		isImage,
	};
}

function filterArtifactNodes(nodes: FsTreeNode[], query: string): FsTreeNode[] {
	const q = query.trim().toLowerCase();
	if (!q) return nodes.filter((n) => !isNoiseArtifact(n));
	const out: FsTreeNode[] = [];
	for (const n of nodes) {
		if (isNoiseArtifact(n)) continue;
		const meta = artifactDisplayMeta(n);
		const hit =
			n.name.toLowerCase().includes(q) ||
			n.relPath.toLowerCase().includes(q) ||
			meta.label.toLowerCase().includes(q);
		if (n.kind === "directory") {
			const children = filterArtifactNodes(n.children ?? [], q);
			if (hit || children.length > 0) {
				out.push({ ...n, children: hit ? (n.children ?? []).filter((c) => !isNoiseArtifact(c)) : children });
			}
		} else if (hit) {
			out.push(n);
		}
	}
	return out;
}

function countTreeFiles(nodes: FsTreeNode[]): number {
	let total = 0;
	for (const n of nodes) {
		if (isNoiseArtifact(n)) continue;
		if (n.kind === "directory") total += countTreeFiles(n.children ?? []);
		else total += 1;
	}
	return total;
}

export function WorkspaceArtifactsDrawer({
	workspaceId,
	revisionKey,
	detail,
	onSelectDetail,
	onQuoteRef,
	onChanged,
	toast,
}: {
	workspaceId: string | null;
	revisionKey: number;
	detail: WorkspaceDrawerDetail | null;
	onSelectDetail: (next: WorkspaceDrawerDetail | null) => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onChanged: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const watchTick = useWatchPanelsTick();
	const uploadRef = useRef<HTMLInputElement>(null);
	const [rootTree, setRootTree] = useState<FsTreeNode[]>([]);
	const [loading, setLoading] = useState(true);
	const [query, setQuery] = useState("");
	const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
	const [techOpen, setTechOpen] = useState(false);
	const [createMode, setCreateMode] = useState<null | { kind: "file" | "dir"; parentDir: string; name: string }>(null);
	const [renaming, setRenaming] = useState<{ relPath: string; name: string } | null>(null);
	const uploadTargetDirRef = useRef<string>("memory");

	const scope = useMemo<FsScope | null>(
		() => (workspaceId ? { kind: "workspace", workspace: workspaceId } : null),
		[workspaceId],
	);

	const load = useCallback(async () => {
		if (!scope) {
			setRootTree([]);
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			apiGetCacheClear("/api/fs/tree");
			const res = await fsTree(scope);
			setRootTree(res.tree ?? []);
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [scope, toast]);

	useEffect(() => {
		void load();
	}, [load, revisionKey, watchTick]);

	// 拆分为 3 组：常驻上下文（仅展示实际存在的）/ 自由文档与产物多级树（memory/* + 根目录自建产物）/ 低频技术扩展（ui/scripts/skills）
	const { residentNodes, workspaceArtifactNodes, techNodes, totalFiles } = useMemo(() => {
		const residents: FsTreeNode[] = [];
		const artifacts: FsTreeNode[] = [];
		const tech: FsTreeNode[] = [];

		for (const node of rootTree) {
			if (isNoiseArtifact(node)) continue;
			const lower = node.relPath.toLowerCase();
			if (DEDICATED_WS_ROOTS.has(lower)) continue;

			if (node.kind === "directory" && TECH_EXTENSION_ROOTS.has(lower)) {
				if ((node.children ?? []).some((c) => !isNoiseArtifact(c))) {
					tech.push(node);
				}
				continue;
			}
			if (node.kind === "directory" && lower === "memory") {
				for (const ch of node.children ?? []) {
					if (isNoiseArtifact(ch)) continue;
					if (ch.kind === "file" && ch.relPath === "memory/MEMORY.md") {
						residents.push(ch);
					} else {
						artifacts.push(ch);
					}
				}
				continue;
			}
			artifacts.push(node);
		}

		// 自由产物排序：文件夹在前、文件在后，同级按名称自然序
		artifacts.sort((a, b) => {
			if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
			return a.name.localeCompare(b.name, undefined, { numeric: true });
		});

		const total = residents.length + countTreeFiles(artifacts);
		return { residentNodes: residents, workspaceArtifactNodes: artifacts, techNodes: tech, totalFiles: total };
	}, [rootTree]);

	const filteredResidents = useMemo(() => filterArtifactNodes(residentNodes, query), [residentNodes, query]);
	const filteredArtifacts = useMemo(() => filterArtifactNodes(workspaceArtifactNodes, query), [workspaceArtifactNodes, query]);
	const filteredTech = useMemo(() => filterArtifactNodes(techNodes, query), [techNodes, query]);

	const activeRel = detail?.kind === "artifact-file" ? detail.relPath : null;

	const openArtifactFile = (node: FsTreeNode) => {
		const meta = artifactDisplayMeta(node);
		onSelectDetail({
			kind: "artifact-file",
			relPath: node.relPath,
			title: meta.label,
			isJson: meta.isJson,
			isImage: meta.isImage,
		});
	};

	const toggleDir = (relPath: string) => {
		setExpandedDirs((prev) => {
			const next = new Set(prev);
			if (next.has(relPath)) next.delete(relPath);
			else next.add(relPath);
			return next;
		});
	};

	const handleCreateSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!scope || !createMode) return;
		const cleanName = createMode.name.trim().replace(/^\/+|\/+$/g, "");
		if (!cleanName) return;
		const parent = createMode.parentDir.replace(/^\/+|\/+$/g, "");
		if (createMode.kind === "dir") {
			const targetRel = parent ? `${parent}/${cleanName}` : cleanName;
			await run(async () => {
				await fsMkdir(scope, targetRel);
				apiGetCacheClear("/api/fs");
				setExpandedDirs((prev) => new Set([...prev, targetRel, ...(parent ? [parent] : [])]));
				setCreateMode(null);
				onChanged();
				await load();
			}, t("已新建文件夹"));
			return;
		}
		const withExt = /\.[a-z0-9]{1,8}$/i.test(cleanName) ? cleanName : `${cleanName}.md`;
		const targetRel = parent ? `${parent}/${withExt}` : withExt;
		const isJson = /\.(?:json|jsonl|ndjson)$/i.test(withExt);
		const initContent = isJson ? "{}\n" : `# ${stripMdExt(withExt)}\n\n`;
		await run(async () => {
			await fsWriteFile(scope, targetRel, initContent, { createOnly: true });
			apiGetCacheClear("/api/fs");
			if (parent) setExpandedDirs((prev) => new Set([...prev, parent]));
			setCreateMode(null);
			onChanged();
			await load();
			onSelectDetail({
				kind: "artifact-file",
				relPath: targetRel,
				title: stripMdExt(withExt),
				isJson,
			});
		}, t("已新建文档"));
	};

	const handleRenameSubmit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!scope || !renaming) return;
		const clean = renaming.name.trim().replace(/^\/+|\/+$/g, "");
		if (!clean) {
			setRenaming(null);
			return;
		}
		const dir = renaming.relPath.includes("/") ? renaming.relPath.slice(0, renaming.relPath.lastIndexOf("/")) : "";
		const toRel = dir ? `${dir}/${clean}` : clean;
		if (toRel === renaming.relPath) {
			setRenaming(null);
			return;
		}
		await run(async () => {
			await fsRename(scope, renaming.relPath, toRel);
			apiGetCacheClear("/api/fs");
			if (activeRel === renaming.relPath) {
				onSelectDetail({
					kind: "artifact-file",
					relPath: toRel,
					title: stripMdExt(clean),
					isJson: /\.(?:json|jsonl|ndjson)$/i.test(clean),
					isImage: /\.(?:png|jpe?g|webp|gif|svg)$/i.test(clean),
				});
			}
			setRenaming(null);
			onChanged();
			await load();
		}, t("已重命名"));
	};

	const handleUploadFiles = async (files: FileList | File[]) => {
		if (!scope) return;
		const list = Array.from(files);
		if (list.length === 0) return;
		const targetDir = uploadTargetDirRef.current || "memory";
		await run(async () => {
			let lastSaved: { relPath: string; name: string } | null = null;
			for (const file of list) {
				const isStJsonl = /\.jsonl$/i.test(file.name);
				const saved = await fsUpload(scope, targetDir, file, isStJsonl ? { fileName: file.name } : undefined);
				lastSaved = { relPath: saved.relPath, name: file.name };
			}
			apiGetCacheClear("/api/fs");
			onChanged();
			await load();
			if (lastSaved) {
				const isJson = /\.(?:json|jsonl|ndjson)$/i.test(lastSaved.name);
				const isImage = /\.(?:png|jpe?g|webp|gif|svg)$/i.test(lastSaved.name);
				onSelectDetail({
					kind: "artifact-file",
					relPath: lastSaved.relPath,
					title: stripMdExt(lastSaved.name),
					isJson,
					isImage,
				});
			}
		}, t("已上传 {n} 个资料文件", { n: list.length }));
	};

	const renderArtifactTree = (nodes: FsTreeNode[], depth = 0) =>
		nodes.map((node) => {
			const isDir = node.kind === "directory";
			const meta = artifactDisplayMeta(node);
			const isExpanded = query.trim().length > 0 || expandedDirs.has(node.relPath);
			const isActive = !isDir && activeRel === node.relPath;
			const isRenaming = renaming?.relPath === node.relPath;
			const childNodes = (node.children ?? []).filter((c) => !isNoiseArtifact(c));
			const isSystemFile = node.relPath === "memory/MEMORY.md";

			return (
				<div key={node.relPath}>
					<div
						className={`v3-drawer-row v3-artifact-row ${isActive ? "active" : ""}`}
						style={{ paddingLeft: 8 + depth * 14 }}
					>
						{isRenaming ? (
							<form className="v3-inline-rename" onSubmit={(e) => void handleRenameSubmit(e)}>
								<input
									className="panel-search"
									autoFocus
									value={renaming.name}
									onChange={(e) => setRenaming({ ...renaming, name: e.target.value })}
									onKeyDown={(e) => {
										if (e.key === "Escape") setRenaming(null);
									}}
								/>
								<button type="submit" className="v3-mini-ico active" disabled={busy} title={t("保存")}>
									<IconCheck size={12} />
								</button>
								<button
									type="button"
									className="v3-mini-ico"
									onClick={() => setRenaming(null)}
									title={t("取消")}
								>
									<IconClose size={12} />
								</button>
							</form>
						) : (
							<>
								<button
									type="button"
									className="v3-drawer-row-main"
									title={node.relPath}
									onClick={() => (isDir ? toggleDir(node.relPath) : openArtifactFile(node))}
								>
									{isDir ? (
										<span className="v3-artifact-chev">
											{isExpanded ? <IconChevronDown size={11} /> : <IconChevronRight size={11} />}
										</span>
									) : null}
									<span className={`v3-artifact-ico ${meta.badgeAccent ? "accent" : ""}`}>
										{isDir ? (
											<IconFolder size={13.5} />
										) : node.relPath === "memory/MEMORY.md" ? (
											<IconBookmark size={13.5} />
										) : meta.isImage ? (
											<IconImage size={13.5} />
										) : meta.isJson ? (
											<IconCode size={13.5} />
										) : (
											<IconDoc size={13.5} />
										)}
									</span>
									<span className="v3-drawer-row-title">{meta.label}</span>
									{meta.badge ? (
										<span className={meta.badgeAccent ? "v3-hot-tag" : "v3-studio-badge"}>{meta.badge}</span>
									) : isDir ? (
										<span className="v3-drawer-row-sub">{childNodes.length}</span>
									) : (
										<span className="v3-drawer-row-sub">{formatFsBytes(node.sizeBytes)}</span>
									)}
								</button>
								<div className="v3-drawer-row-acts">
									{isDir && (
										<button
											type="button"
											className="v3-mini-ico"
											title={t("在此文件夹新建文档")}
											onClick={(e) => {
												e.stopPropagation();
												setCreateMode({ kind: "file", parentDir: node.relPath, name: "" });
											}}
										>
											<IconPlus size={11.5} />
										</button>
									)}
									<button
										type="button"
										className="v3-mini-ico"
										title={t("引用到对话")}
										onClick={(e) => {
											e.stopPropagation();
											if (scope) onQuoteRef(scope, node.relPath, node.kind);
										}}
									>
										<IconQuoteRef size={11.5} />
									</button>
									{!isSystemFile && !node.protected && (
										<button
											type="button"
											className="v3-mini-ico"
											title={t("重命名")}
											onClick={(e) => {
												e.stopPropagation();
												setRenaming({ relPath: node.relPath, name: node.name });
											}}
										>
											<IconPencil size={11.5} />
										</button>
									)}
								</div>
							</>
						)}
					</div>
					{isDir && isExpanded && childNodes.length > 0 && renderArtifactTree(childNodes, depth + 1)}
				</div>
			);
		});

	if (!scope) return <div className="sp-empty">{t("请先选择一个工作区")}</div>;

	const hasAnyVisible =
		filteredResidents.length > 0 || filteredArtifacts.length > 0 || filteredTech.length > 0;

	return (
		<div className="v3-drawer-body">
			<input
				ref={uploadRef}
				type="file"
				multiple
				style={{ display: "none" }}
				onChange={(e) => {
					if (e.target.files?.length) void handleUploadFiles(e.target.files);
					e.target.value = "";
				}}
			/>

			<div className="v3-drawer-toolbar">
				<button
					type="button"
					className="ws-pill-btn primary"
					disabled={busy}
					onClick={() => setCreateMode({ kind: "file", parentDir: "memory", name: "" })}
				>
					<IconPlus size={12.5} /> {t("新建文档")}
				</button>
				<button
					type="button"
					className="ws-pill-btn"
					disabled={busy}
					onClick={() => setCreateMode({ kind: "dir", parentDir: "memory", name: "" })}
				>
					<IconFolderPlus size={12} /> {t("文件夹")}
				</button>
				<button
					type="button"
					className="ws-pill-btn"
					disabled={busy}
					title={t("上传参考资料、笔记或酒馆 .jsonl 聊天记录")}
					onClick={() => {
						uploadTargetDirRef.current = "memory";
						uploadRef.current?.click();
					}}
				>
					<IconUpload size={12} /> {t("上传资料")}
				</button>
			</div>

			{createMode && (
				<form className="v3-drawer-inline-form v3-artifact-create-form" onSubmit={(e) => void handleCreateSubmit(e)}>
					<div className="v3-artifact-create-path">
						<span>{createMode.parentDir ? `${createMode.parentDir}/` : "/"}</span>
					</div>
					<div className="v3-artifact-create-row">
						<input
							className="panel-search"
							autoFocus
							value={createMode.name}
							onChange={(e) => setCreateMode({ ...createMode, name: e.target.value })}
							placeholder={
								createMode.kind === "dir"
									? t("文件夹名（如 大纲、人物小传）…")
									: t("文档名（如 卷一大纲.md）…")
							}
							onKeyDown={(e) => {
								if (e.key === "Escape") setCreateMode(null);
							}}
						/>
						<button type="submit" className="ws-pill-btn primary" disabled={busy || !createMode.name.trim()}>
							{t("创建")}
						</button>
						<button type="button" className="ws-pill-btn" onClick={() => setCreateMode(null)}>
							{t("取消")}
						</button>
					</div>
				</form>
			)}

			<div className="up-search-bar v3-drawer-search">
				<IconSearch size={13} />
				<input
					type="search"
					value={query}
					onChange={(e) => setQuery(e.target.value)}
					placeholder={t("筛选文档、产物或文件夹…")}
				/>
			</div>

			<div className="v3-drawer-meta-strip">
				<span>{t("共 {n} 份文档与产物", { n: totalFiles })}</span>
				<span>{t("支持多文件自由分目录")}</span>
			</div>

			<div className="v3-drawer-scroll">
				{loading && rootTree.length === 0 ? (
					<div className="sp-empty">{t("读取工作区文档中…")}</div>
				) : !hasAnyVisible ? (
					<div className="sp-empty">
						{totalFiles === 0
							? t("还没有工作区文档或产物。可自由新建多篇大纲、伏笔清单、分析文档或上传参考资料。")
							: t("没有匹配的文档或文件夹。")}
					</div>
				) : (
					<>
						{filteredResidents.length > 0 && (
							<>
								<div className="v3-drawer-section-label">{t("常驻上下文文档")}</div>
								<div className="v3-drawer-compact-list">{renderArtifactTree(filteredResidents)}</div>
							</>
						)}

						{filteredArtifacts.length > 0 && (
							<>
								<div className="v3-drawer-section-label">{t("工作区文档与文件夹")}</div>
								<div className="v3-drawer-compact-list">{renderArtifactTree(filteredArtifacts)}</div>
							</>
						)}

						{filteredTech.length > 0 && (
							<div className="v3-artifact-tech-fold">
								<button
									type="button"
									className="v3-artifact-tech-toggle"
									aria-expanded={techOpen || query.trim().length > 0}
									onClick={() => setTechOpen((v) => !v)}
								>
									{techOpen || query.trim().length > 0 ? (
										<IconChevronDown size={11} />
									) : (
										<IconChevronRight size={11} />
									)}
									<span>{t("前端皮肤、脚本与技能目录")}</span>
									<span className="v3-studio-badge">{filteredTech.length}</span>
								</button>
								{(techOpen || query.trim().length > 0) && (
									<div className="v3-drawer-compact-list">{renderArtifactTree(filteredTech)}</div>
								)}
							</div>
						)}
					</>
				)}
			</div>
		</div>
	);
}

// ============================================================================
// 5. 角色设定大纲抽屉（L2 360px）
// ============================================================================

export function WorkspaceProfileDrawer({
	workspaceId,
	revisionKey,
	detail,
	onSelectDetail,
	onOpenCardStudio,
	onQuoteRef,
	onChanged,
	toast,
}: {
	workspaceId: string | null;
	revisionKey: number;
	detail: WorkspaceDrawerDetail | null;
	onSelectDetail: (next: WorkspaceDrawerDetail | null) => void;
	onOpenCardStudio: () => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onChanged: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const watchTick = useWatchPanelsTick();
	const coverRef = useRef<HTMLInputElement>(null);
	const [overview, setOverview] = useState<WorkspaceOverviewResponse | null>(null);
	const [cardMeta, setCardMeta] = useState<{ name?: string; creator?: string; character_version?: string; tags?: string[] }>({});
	const [editingMeta, setEditingMeta] = useState(false);
	const [metaDraft, setMetaDraft] = useState({ name: "", creator: "", version: "", tags: "" });
	const [loading, setLoading] = useState(true);
	const [coverTick, setCoverTick] = useState(0);

	const scope = useMemo<FsScope | null>(
		() => (workspaceId ? { kind: "workspace", workspace: workspaceId } : null),
		[workspaceId],
	);

	const load = useCallback(async () => {
		if (!workspaceId || !scope) {
			setOverview(null);
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			apiGetCacheClear("/api/workspace/overview");
			const ov = await fetchWorkspaceOverview(workspaceId);
			setOverview(ov);
			try {
				const raw = await fsReadFile(scope, "card.json");
				const parsed = JSON.parse(raw.content) as Record<string, unknown>;
				setCardMeta({
					name: typeof parsed.name === "string" ? parsed.name : ov.cardName,
					creator: typeof parsed.creator === "string" ? parsed.creator : "",
					character_version: typeof parsed.character_version === "string" ? parsed.character_version : "",
					tags: Array.isArray(parsed.tags) ? parsed.tags.map(String) : [],
				});
			} catch {
				setCardMeta({ name: ov.cardName });
			}
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [workspaceId, scope, toast]);

	useEffect(() => {
		void load();
	}, [load, revisionKey, watchTick]);

	const profileMap = useMemo(() => {
		const m = new Map<string, number>();
		for (const p of overview?.files.profile ?? []) m.set(p.file, p.chars);
		return m;
	}, [overview]);

	const startEditMeta = () => {
		setMetaDraft({
			name: cardMeta.name || overview?.cardName || "",
			creator: cardMeta.creator || "",
			version: cardMeta.character_version || "",
			tags: (cardMeta.tags ?? []).join(", "),
		});
		setEditingMeta(true);
	};

	const saveMeta = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!scope || !workspaceId) return;
		await run(async () => {
			let existing: Record<string, unknown> = {};
			try {
				const raw = await fsReadFile(scope, "card.json");
				existing = JSON.parse(raw.content) as Record<string, unknown>;
			} catch {
				/* init */
			}
			const tags = metaDraft.tags
				.split(/[,，\n]/)
				.map((s) => s.trim())
				.filter(Boolean);
			const nextCard = {
				...existing,
				name: metaDraft.name.trim() || existing.name || workspaceId,
				creator: metaDraft.creator.trim(),
				character_version: metaDraft.version.trim(),
				tags,
			};
			await fsWriteFile(scope, "card.json", `${JSON.stringify(nextCard, null, 2)}\n`);
			setEditingMeta(false);
			onChanged();
			await load();
		}, t("已保存作品基础信息"));
	};

	const activeRel = detail?.kind === "profile-doc" ? detail.relPath : null;
	const coverUrl = scope && overview?.hasCover ? fsRawUrl(scope, "cover.png", revisionKey + coverTick) : null;

	if (!scope || !workspaceId) return <div className="sp-empty">{t("请先选择一个工作区")}</div>;

	return (
		<div className="v3-drawer-body">
			<input
				ref={coverRef}
				type="file"
				accept="image/png,image/jpeg,image/webp"
				style={{ display: "none" }}
				onChange={(e) => {
					const file = e.target.files?.[0];
					e.target.value = "";
					if (!file) return;
					void run(async () => {
						await setWorkspaceCoverApi(workspaceId, file);
						setCoverTick((n) => n + 1);
						onChanged();
						await load();
					}, t("已更新角色封面"));
				}}
			/>

			<div className="v3-drawer-scroll">
				{/* 作品封面与基础信息速览 */}
				<div className="v3-profile-hero-card">
					<button
						type="button"
						className="v3-profile-cover-btn"
						title={t("点击更换角色封面")}
						disabled={busy}
						onClick={() => coverRef.current?.click()}
					>
						{coverUrl ? (
							<img src={coverUrl} alt={cardMeta.name || ""} />
						) : (
							<span className="v3-profile-cover-empty">
								<IconImage size={18} />
							</span>
						)}
					</button>
					<div className="v3-profile-hero-info">
						<div className="v3-profile-hero-top">
							<strong>{cardMeta.name || overview?.cardName || workspaceId}</strong>
							<button
								type="button"
								className="v3-mini-ico"
								title={t("编辑基础信息")}
								onClick={startEditMeta}
							>
								<IconPencil size={11.5} />
							</button>
						</div>
						<div className="v3-profile-hero-sub">
							{cardMeta.creator ? `${t("作者")} ${cardMeta.creator}` : t("未填写作者")}
							{cardMeta.character_version ? ` · v${cardMeta.character_version}` : ""}
						</div>
						{(cardMeta.tags ?? []).length > 0 && (
							<div className="v3-profile-tags">
								{(cardMeta.tags ?? []).slice(0, 5).map((tg) => (
									<span key={tg} className="v3-badge">
										{tg}
									</span>
								))}
							</div>
						)}
					</div>
				</div>

				{editingMeta && (
					<form className="v3-profile-meta-form" onSubmit={(e) => void saveMeta(e)}>
						<label>
							<span>{t("角色 / 作品名称")}</span>
							<input
								className="panel-search"
								value={metaDraft.name}
								onChange={(e) => setMetaDraft((d) => ({ ...d, name: e.target.value }))}
							/>
						</label>
						<div className="v3-profile-meta-row2">
							<label>
								<span>{t("作者")}</span>
								<input
									className="panel-search"
									value={metaDraft.creator}
									onChange={(e) => setMetaDraft((d) => ({ ...d, creator: e.target.value }))}
								/>
							</label>
							<label>
								<span>{t("版本")}</span>
								<input
									className="panel-search"
									value={metaDraft.version}
									onChange={(e) => setMetaDraft((d) => ({ ...d, version: e.target.value }))}
								/>
							</label>
						</div>
						<label>
							<span>{t("标签（逗号分隔）")}</span>
							<input
								className="panel-search"
								value={metaDraft.tags}
								onChange={(e) => setMetaDraft((d) => ({ ...d, tags: e.target.value }))}
							/>
						</label>
						<div className="v3-profile-meta-acts">
							<button type="button" className="ws-pill-btn" onClick={() => setEditingMeta(false)}>
								{t("取消")}
							</button>
							<button type="submit" className="ws-pill-btn primary" disabled={busy}>
								{t("保存")}
							</button>
						</div>
					</form>
				)}

				<div className="v3-drawer-section-label">{t("设定正文（profile/）")}</div>
				{loading && !overview ? (
					<div className="sp-empty">{t("读取角色设定中…")}</div>
				) : (
					<div className="v3-drawer-compact-list">
						{PROFILE_SLOTS.map((slot) => {
							const chars = profileMap.get(slot.file) ?? 0;
							const isActive = activeRel === slot.file;
							return (
								<div key={slot.file} className={`v3-drawer-row v3-profile-slot-row ${isActive ? "active" : ""}`}>
									<button
										type="button"
										className="v3-drawer-row-main"
										onClick={() =>
											onSelectDetail({
												kind: "profile-doc",
												relPath: slot.file,
												label: slot.label(),
											})
										}
									>
										<div className="v3-profile-slot-text">
											<span className="v3-drawer-row-title">{slot.label()}</span>
											<span className="v3-profile-slot-hint">{slot.hint()}</span>
										</div>
										<span className={`v3-drawer-row-sub ${chars === 0 ? "muted" : ""}`}>
											{chars > 0 ? t("{n} 字", { n: chars }) : t("空")}
										</span>
										<IconChevronRight size={12} className="v3-row-arrow" />
									</button>
									<div className="v3-drawer-row-acts">
										<button
											type="button"
											className="v3-mini-ico"
											title={t("引用到对话")}
											onClick={(e) => {
												e.stopPropagation();
												onQuoteRef(scope, slot.file, "file");
											}}
										>
											<IconQuoteRef size={11.5} />
										</button>
									</div>
								</div>
							);
						})}
					</div>
				)}

				<div className="v3-drawer-section-label">{t("高级工坊工具")}</div>
				<button type="button" className="v3-drawer-card v3-panel-feature-card" onClick={onOpenCardStudio}>
					<span className="v3-panel-feature-ico">
						<IconCode size={15} />
					</span>
					<span className="v3-panel-feature-text">
						<strong>{t("卡表单、状态栏正则、脚本与打包")}</strong>
						<span>{t("配置一档皮肤、作者脚本、静态体检与导出 PNG/JSON 角色卡")}</span>
					</span>
					<IconChevronRight size={13} className="v3-row-arrow" />
				</button>
			</div>
		</div>
	);
}

// ============================================================================
// 6. 开场白管理抽屉（L2 360px）
// ============================================================================

export function WorkspaceGreetingsDrawer({
	workspaceId,
	revisionKey,
	detail,
	onSelectDetail,
	onQuoteRef,
	onChanged,
	toast,
}: {
	workspaceId: string | null;
	revisionKey: number;
	detail: WorkspaceDrawerDetail | null;
	onSelectDetail: (next: WorkspaceDrawerDetail | null) => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onChanged: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const watchTick = useWatchPanelsTick();
	const [overview, setOverview] = useState<WorkspaceOverviewResponse | null>(null);
	const [previews, setPreviews] = useState<Record<string, string>>({});
	const [loading, setLoading] = useState(true);

	const scope = useMemo<FsScope | null>(
		() => (workspaceId ? { kind: "workspace", workspace: workspaceId } : null),
		[workspaceId],
	);

	const load = useCallback(async () => {
		if (!workspaceId || !scope) {
			setOverview(null);
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			apiGetCacheClear("/api/workspace/overview");
			const ov = await fetchWorkspaceOverview(workspaceId);
			setOverview(ov);
			const list = ov.files.greetings ?? [];
			const map: Record<string, string> = {};
			await Promise.all(
				list.slice(0, 20).map(async (g) => {
					try {
						const r = await fsReadFile(scope, g.file);
						map[g.file] = cleanSnippet(r.content, 120);
					} catch {
						map[g.file] = "";
					}
				}),
			);
			setPreviews(map);
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [workspaceId, scope, toast]);

	useEffect(() => {
		void load();
	}, [load, revisionKey, watchTick]);

	const greetings = overview?.files.greetings ?? [];
	const currentIdx = overview?.greetingIndex ?? 0;
	const activeRel = detail?.kind === "greeting" ? detail.relPath : null;

	const handleSetDefault = (idx: number) => {
		if (!workspaceId) return;
		void run(async () => {
			await updateWorkspaceMetaApi(workspaceId, { greetingIndex: idx });
			apiGetCacheClear("/api/workspace/overview");
			apiGetCacheClear("/api/card");
			onChanged();
			await load();
		}, idx === 0 ? t("已将默认开场白设为开局首选") : t("已将备选开场白 #{n} 设为开局首选", { n: idx }));
	};

	const handleAddGreeting = () => {
		if (!scope) return;
		const nextIdx = greetings.length === 0 ? 0 : greetings[greetings.length - 1]!.index + 1;
		const fileName = nextIdx === 0 ? "00-default.md" : `${pad2(nextIdx)}-alt.md`;
		const relPath = `greetings/${fileName}`;
		const title = nextIdx === 0 ? t("默认开场白") : t("备选开场白 #{n}", { n: nextIdx });
		void run(async () => {
			await fsWriteFile(scope, relPath, "", { createOnly: true });
			apiGetCacheClear("/api/fs");
			apiGetCacheClear("/api/workspace/overview");
			onChanged();
			await load();
			onSelectDetail({ kind: "greeting", relPath, title, index: nextIdx });
		}, t("已新增备选开场白"));
	};

	if (!scope || !workspaceId) return <div className="sp-empty">{t("请先选择一个工作区")}</div>;

	return (
		<div className="v3-drawer-body">
			<div className="v3-drawer-toolbar">
				<button type="button" className="ws-pill-btn primary" disabled={busy} onClick={handleAddGreeting}>
					<IconPlus size={12.5} /> {t("新增备选开场白")}
				</button>
			</div>

			<div className="v3-drawer-meta-strip">
				<span>{t("共 {n} 条开场白", { n: greetings.length })}</span>
				<span>{t("点击卡片在右侧阅读与修改")}</span>
			</div>

			<div className="v3-drawer-scroll">
				{loading && !overview ? (
					<div className="sp-empty">{t("读取开场白列表中…")}</div>
				) : greetings.length === 0 ? (
					<div className="sp-empty">{t("还没有开场白，点击上方按钮添加第一条。")}</div>
				) : (
					<div className="v3-drawer-list">
						{greetings.map((g) => {
							const isCurrent = g.index === currentIdx;
							const isActive = activeRel === g.file;
							const title = g.index === 0 ? t("默认开场白") : t("备选开场白 #{n}", { n: g.index });
							const snippet = previews[g.file] || "";
							return (
								<div
									key={g.file}
									className={`v3-drawer-card v3-greeting-mini-card ${isCurrent ? "is-default" : ""} ${isActive ? "active" : ""}`}
								>
									<button
										type="button"
										className="v3-greeting-mini-main"
										onClick={() => onSelectDetail({ kind: "greeting", relPath: g.file, title, index: g.index })}
									>
										<div className="v3-greeting-mini-top">
											<span className="v3-greeting-mini-title">
												<IconSparkles size={12.5} />
												{title}
											</span>
											<span className="v3-greeting-mini-right">
												{isCurrent && <span className="v3-badge accent">{t("默认")}</span>}
												<span className="v3-drawer-row-sub">{t("{n} 字", { n: g.chars })}</span>
											</span>
										</div>
										<p className="v3-greeting-mini-excerpt">
											{snippet || t("（空白开场白，点击编写）")}
										</p>
									</button>
									<div className="v3-greeting-mini-foot">
										{!isCurrent ? (
											<button
												type="button"
												className="v3-link-btn"
												disabled={busy}
												onClick={() => handleSetDefault(g.index)}
											>
												<IconCheck size={11.5} /> {t("设为默认")}
											</button>
										) : (
											<span className="v3-greeting-mini-note">{t("新对话自动使用此条")}</span>
										)}
										<button
											type="button"
											className="v3-mini-ico"
											title={t("引用到对话")}
											onClick={() => onQuoteRef(scope, g.file, "file")}
										>
											<IconQuoteRef size={11.5} />
										</button>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}

// ============================================================================
// 7. 工作区世界书管理抽屉（L2 360px）
// ============================================================================

export function WorkspaceLoreDrawer({
	workspaceId,
	revisionKey,
	detail,
	onSelectDetail,
	onChanged,
	toast,
}: {
	workspaceId: string | null;
	revisionKey: number;
	detail: WorkspaceDrawerDetail | null;
	onSelectDetail: (next: WorkspaceDrawerDetail | null) => void;
	onChanged: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const watchTick = useWatchPanelsTick();
	const [overview, setOverview] = useState<WorkspaceOverviewResponse | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const loadSeqRef = useRef(0);
	const [selectedBook, setSelectedBook] = useState<string>("");
	const [lampFilter, setLampFilter] = useState<"all" | "constant" | "trigger" | "off">("all");
	const [query, setQuery] = useState("");
	const deferredQuery = useDeferredValue(query);
	const [renderLimit, setRenderLimit] = useState(80);
	const [creatingBook, setCreatingBook] = useState(false);
	const [newBookName, setNewBookName] = useState("");
	const [creatingEntry, setCreatingEntry] = useState(false);
	const [newEntryTitle, setNewEntryTitle] = useState("");
	const [togglingPath, setTogglingPath] = useState<string | null>(null);
	const [savingConstMode, setSavingConstMode] = useState(false);

	const scope = useMemo<FsScope | null>(
		() => (workspaceId ? { kind: "workspace", workspace: workspaceId } : null),
		[workspaceId],
	);

	const load = useCallback(async () => {
		const seq = ++loadSeqRef.current;
		if (!workspaceId) {
			setOverview(null);
			setLoadError(null);
			setLoading(false);
			return;
		}
		setLoading(true);
		setLoadError(null);
		try {
			apiGetCacheClear("/api/workspace/overview");
			const ov = await fetchWorkspaceOverview(workspaceId, "lore");
			if (seq !== loadSeqRef.current) return;
			setOverview(ov);
			setSelectedBook((prev) => {
				if (prev && ov.loreBooks.some((b) => b.folder === prev)) return prev;
				return ov.loreBooks[0]?.folder ?? "";
			});
		} catch (e) {
			if (seq !== loadSeqRef.current) return;
			const msg = e instanceof Error ? e.message : String(e);
			setLoadError(msg);
			toast("error", msg);
		} finally {
			if (seq === loadSeqRef.current) setLoading(false);
		}
	}, [workspaceId, toast]);

	useEffect(() => {
		void load();
	}, [load, revisionKey, watchTick]);

	const books = overview?.loreBooks ?? [];
	const currentBook = books.find((b) => b.folder === selectedBook) ?? books[0] ?? null;

	const counts = useMemo(() => {
		const entries = currentBook?.entries ?? [];
		let constant = 0;
		let trigger = 0;
		let off = 0;
		for (const e of entries) {
			if (!e.enabled) off += 1;
			else if (e.constant) constant += 1;
			else trigger += 1;
		}
		return { all: entries.length, constant, trigger, off };
	}, [currentBook]);

	const visibleEntries = useMemo(() => {
		const entries = currentBook?.entries ?? [];
		const q = deferredQuery.trim().toLowerCase();
		return entries.filter((e) => {
			if (lampFilter === "constant" && (!e.enabled || !e.constant)) return false;
			if (lampFilter === "trigger" && (!e.enabled || e.constant)) return false;
			if (lampFilter === "off" && e.enabled) return false;
			if (!q) return true;
			return (
				e.title.toLowerCase().includes(q) ||
				(e.keys ?? []).some((k) => k.toLowerCase().includes(q)) ||
				e.file.toLowerCase().includes(q)
			);
		});
	}, [currentBook, lampFilter, deferredQuery]);

	useEffect(() => {
		setRenderLimit(80);
	}, [workspaceId, currentBook?.folder, lampFilter, deferredQuery]);

	const renderedEntries = useMemo(() => visibleEntries.slice(0, renderLimit), [visibleEntries, renderLimit]);

	const patchEntry = async (file: string, patch: Partial<Pick<WorkspaceLoreEntryDoc, "enabled" | "constant">>) => {
		if (!scope) return;
		setTogglingPath(file);
		try {
			const res = await fetchWorkspaceLoreEntry(scope, file);
			const nextDoc: WorkspaceLoreEntryDoc = { ...res.entry, ...patch };
			await saveWorkspaceLoreEntry(scope, file, nextDoc);
			apiGetCacheClear("/api/workspace/overview");
			await load();
			onChanged();
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setTogglingPath(null);
		}
	};

	const handleCreateBook = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!scope) return;
		const slug = sanitizeFileSlug(newBookName);
		if (!slug) return;
		await run(async () => {
			await fsMkdir(scope, `lore/${slug}`);
			apiGetCacheClear("/api/fs");
			apiGetCacheClear("/api/workspace/overview");
			setCreatingBook(false);
			setNewBookName("");
			setSelectedBook(slug);
			onChanged();
			await load();
		}, t("已新建世界书"));
	};

	const handleCreateEntry = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!scope || !currentBook) return;
		const title = newEntryTitle.trim();
		if (!title) return;
		const existingPaths = new Set(currentBook.entries.map((ent) => ent.file.toLowerCase()));
		let order = currentBook.entries.length + 1;
		const slug = sanitizeFileSlug(title) || `entry-${order}`;
		const buildRel = (n: number) => {
			const fileName = `${pad2(n)}-${slug}.md`;
			return currentBook.folder === "." ? `lore/${fileName}` : `lore/${currentBook.folder}/${fileName}`;
		};
		let relPath = buildRel(order);
		while (existingPaths.has(relPath.toLowerCase())) {
			order += 1;
			relPath = buildRel(order);
		}
		await run(async () => {
			const doc: WorkspaceLoreEntryDoc = {
				uid: Date.now() % 1000000,
				title,
				keys: [],
				secondary_keys: [],
				enabled: true,
				constant: false,
				selective: false,
				order: 100,
				position: "before_char",
				content: "",
			};
			await saveWorkspaceLoreEntry(scope, relPath, doc);
			apiGetCacheClear("/api/fs");
			apiGetCacheClear("/api/workspace/overview");
			setCreatingEntry(false);
			setNewEntryTitle("");
			onChanged();
			await load();
			onSelectDetail({ kind: "lore-entry", relPath, title, bookFolder: currentBook.folder });
		}, t("已新建世界书条目"));
	};

	const handleDeleteCurrentBook = async () => {
		if (!scope || !currentBook || currentBook.folder === ".") return;
		const folder = currentBook.folder;
		const label = currentBook.name || folder;
		await run(async () => {
			await fsDelete(scope, `lore/${folder}`);
			if (detail?.kind === "lore-entry" && detail.bookFolder === folder) {
				onSelectDetail(null);
			}
			apiGetCacheClear("/api/fs");
			apiGetCacheClear("/api/workspace/overview");
			setSelectedBook("");
			onChanged();
			await load();
		}, t("已移除世界书「{name}」", { name: label }));
	};

	const bookSourceLabel = (book: WorkspaceOverviewResponse["loreBooks"][number]): string => {
		if (book.folder === "card" || book.source === "card-embedded") return t("卡自带");
		if (book.source === "library-copy") return t("共享库拷入");
		return t("自建");
	};

	const activeRel = detail?.kind === "lore-entry" ? detail.relPath : null;

	const constantLoreMode = overview?.constantLoreMode ?? "auto";
	const constantLoreCount = overview?.constantLoreCount ?? 0;
	const constantLoreChars = overview?.constantLoreChars ?? 0;
	const constantLoreAutoLimit = overview?.constantLoreAutoLimit ?? 32_000;
	const constantLoreOverAuto = constantLoreChars > constantLoreAutoLimit;

	const handleChangeConstantMode = async (nextMode: "auto" | "inline" | "index") => {
		if (!workspaceId || savingConstMode || nextMode === constantLoreMode) return;
		setSavingConstMode(true);
		try {
			await updateWorkspaceMetaApi(workspaceId, { constantLoreMode: nextMode });
			setOverview((prev) => (prev ? { ...prev, constantLoreMode: nextMode } : prev));
			toast(
				"info",
				nextMode === "auto"
					? t("蓝灯策略已切为「智能 32k」（超出部分自动转按需索引）")
					: nextMode === "inline"
						? t("蓝灯策略已切为「全量常驻」（全部蓝灯每拍直注）")
						: t("蓝灯策略已切为「按需索引」（全部蓝灯改由模型按需查阅）"),
			);
			onChanged();
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setSavingConstMode(false);
		}
	};

	const formatLoreChars = (n: number): string => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

	if (!scope || !workspaceId) return <div className="sp-empty">{t("请先选择一个工作区")}</div>;

	return (
		<div className="v3-drawer-body">
			<div className="v3-drawer-toolbar">
				<button
					type="button"
					className="ws-pill-btn primary"
					disabled={busy || !currentBook}
					onClick={() => {
						setCreatingBook(false);
						setCreatingEntry(true);
					}}
				>
					<IconPlus size={12.5} /> {t("新建条目")}
				</button>
				<button
					type="button"
					className="ws-pill-btn"
					disabled={busy}
					onClick={() => {
						setCreatingEntry(false);
						setCreatingBook(true);
					}}
				>
					<IconLorebook size={12} /> {t("新建书")}
				</button>
				<button
					type="button"
					className={`ws-pill-btn ${detail?.kind === "lore-warehouse" ? "active" : ""}`}
					aria-pressed={detail?.kind === "lore-warehouse"}
					title={t("在右侧展开世界书仓库，为当前工作区挂载其他世界书")}
					onClick={() =>
						onSelectDetail(detail?.kind === "lore-warehouse" ? null : { kind: "lore-warehouse" })
					}
				>
					{t("世界书仓库")}
				</button>
			</div>

			{creatingBook && (
				<form className="v3-drawer-inline-form" onSubmit={(e) => void handleCreateBook(e)}>
					<input
						className="panel-search"
						autoFocus
						value={newBookName}
						onChange={(e) => setNewBookName(e.target.value)}
						placeholder={t("输入新世界书名…")}
						onKeyDown={(e) => {
							if (e.key === "Escape") setCreatingBook(false);
						}}
					/>
					<button type="submit" className="ws-pill-btn primary" disabled={busy || !newBookName.trim()}>
						{t("创建")}
					</button>
					<button type="button" className="ws-pill-btn" onClick={() => setCreatingBook(false)}>
						{t("取消")}
					</button>
				</form>
			)}

			{creatingEntry && currentBook && (
				<form className="v3-drawer-inline-form" onSubmit={(e) => void handleCreateEntry(e)}>
					<input
						className="panel-search"
						autoFocus
						value={newEntryTitle}
						onChange={(e) => setNewEntryTitle(e.target.value)}
						placeholder={t("条目标题（将创建到「{book}」）…", { book: currentBook.name || currentBook.folder })}
						onKeyDown={(e) => {
							if (e.key === "Escape") setCreatingEntry(false);
						}}
					/>
					<button type="submit" className="ws-pill-btn primary" disabled={busy || !newEntryTitle.trim()}>
						{t("创建")}
					</button>
					<button type="button" className="ws-pill-btn" onClick={() => setCreatingEntry(false)}>
						{t("取消")}
					</button>
				</form>
			)}

			{/* 蓝灯常驻安全阀与注入模式（仅在工作区有蓝灯条目时展示） */}
			{books.length > 0 && constantLoreCount > 0 && (
				<div className={`v3-lore-const-bar ${constantLoreOverAuto && constantLoreMode !== "index" ? "over" : ""}`}>
					<div className="v3-lore-const-meta">
						<i className="v3-lamp-dot constant" />
						<span className="v3-lore-const-stat">
							{t("蓝灯 {n} 条 · {chars} 字", {
								n: constantLoreCount,
								chars: formatLoreChars(constantLoreChars),
							})}
						</span>
						{constantLoreMode === "auto" && constantLoreOverAuto && (
							<span className="v3-lore-const-tip">{t("超 32k 部分自动转按需索引")}</span>
						)}
					</div>
					<div className="v3-lore-const-segs" role="radiogroup" aria-label={t("蓝灯注入策略")}>
						{(
							[
								["auto", t("智能 32k")],
								["inline", t("全量常驻")],
								["index", t("按需索引")],
							] as const
						).map(([val, label]) => (
							<button
								key={val}
								type="button"
								role="radio"
								aria-checked={constantLoreMode === val}
								disabled={savingConstMode || busy}
								className={`v3-lore-const-seg ${constantLoreMode === val ? "active" : ""}`}
								onClick={() => void handleChangeConstantMode(val)}
							>
								{label}
							</button>
						))}
					</div>
				</div>
			)}

			{/* 书本选择器 */}
			{books.length > 0 && (
				<div className="v3-lore-book-bar">
					{books.length <= 3 ? (
						<div className="v3-lore-book-tabs" role="tablist">
							{books.map((b) => (
								<button
									key={b.folder}
									type="button"
									role="tab"
									aria-selected={b.folder === currentBook?.folder}
									className={`v3-lore-book-tab ${b.folder === currentBook?.folder ? "active" : ""}`}
									onClick={() => setSelectedBook(b.folder)}
									title={b.name || b.folder}
								>
									<span>{b.name || b.folder}</span>
									<em>{b.count}</em>
								</button>
							))}
						</div>
					) : (
						<select
							className="v3-lore-book-select"
							value={currentBook?.folder ?? ""}
							onChange={(e) => setSelectedBook(e.target.value)}
						>
							{books.map((b) => (
								<option key={b.folder} value={b.folder}>
									{b.name || b.folder} ({b.count})
								</option>
							))}
						</select>
					)}
				</div>
			)}

			{currentBook && (
				<>
					<div className="v3-lore-book-meta">
						<div className="v3-lore-book-meta-info">
							<span className="v3-lore-book-source">{bookSourceLabel(currentBook)}</span>
							<code className="v3-lore-book-path" title={`lore/${currentBook.folder}/`}>
								{currentBook.folder === "." ? "lore/" : `lore/${currentBook.folder}/`}
							</code>
						</div>
						{currentBook.folder !== "." && (
							<ConfirmButton
								className="v3-lore-book-del"
								confirmText={t("确认移除")}
								disabled={busy}
								onConfirm={handleDeleteCurrentBook}
								title={t("从当前工作区移除这本世界书")}
							>
								<IconTrash size={12} /> {t("移除本书")}
							</ConfirmButton>
						)}
					</div>
					<div className="v3-drawer-lamp-bar">
						<button
							type="button"
							className={`v3-lamp-filter-btn ${lampFilter === "all" ? "active" : ""}`}
							onClick={() => setLampFilter("all")}
						>
							{t("全部")} <em>{counts.all}</em>
						</button>
						<button
							type="button"
							className={`v3-lamp-filter-btn constant ${lampFilter === "constant" ? "active" : ""}`}
							onClick={() => setLampFilter("constant")}
						>
							<i className="v3-lamp-dot constant" />
							{t("常驻")} <em>{counts.constant}</em>
						</button>
						<button
							type="button"
							className={`v3-lamp-filter-btn trigger ${lampFilter === "trigger" ? "active" : ""}`}
							onClick={() => setLampFilter("trigger")}
						>
							<i className="v3-lamp-dot trigger" />
							{t("触发")} <em>{counts.trigger}</em>
						</button>
						<button
							type="button"
							className={`v3-lamp-filter-btn off ${lampFilter === "off" ? "active" : ""}`}
							onClick={() => setLampFilter("off")}
						>
							{t("停用")} <em>{counts.off}</em>
						</button>
					</div>

					<div className="up-search-bar v3-drawer-search">
						<IconSearch size={13} />
						<input
							type="search"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							placeholder={t("筛选条目标题或关键词…")}
						/>
					</div>
				</>
			)}

			<div className="v3-drawer-scroll">
				{loading && !overview ? (
					<div className="sp-empty">{t("读取工作区世界书中…")}</div>
				) : loadError && !overview ? (
					<div className="sp-empty">
						<div>{loadError}</div>
						<button type="button" className="ws-pill-btn" style={{ marginTop: 8 }} onClick={() => void load()}>
							{t("重试")}
						</button>
					</div>
				) : books.length === 0 ? (
					<div className="sp-empty">
						{t("当前工作区还没有世界书。可点击上方「新建书」或打开「世界书仓库」挂载。")}
					</div>
				) : visibleEntries.length === 0 ? (
					<div className="sp-empty">
						{counts.all === 0 ? t("这本世界书还没有条目。") : t("没有符合筛选条件的条目。")}
					</div>
				) : (
					<>
						<div className="v3-drawer-compact-list">
							{renderedEntries.map((item) => {
								const lampKind = !item.enabled ? "off" : item.constant ? "constant" : "trigger";
								const isToggling = togglingPath === item.file;
								const isActive = activeRel === item.file;
								const shownKeys = (item.keys ?? []).slice(0, 3);
								const displayTitle = item.title || t("未命名条目");
								return (
									<div
										key={item.file}
										className={`v3-drawer-row v3-lore-compact-row ${!item.enabled ? "disabled" : ""} ${isActive ? "active" : ""}`}
									>
										<button
											type="button"
											className={`v3-lamp-dot-btn ${lampKind}`}
											disabled={isToggling}
											title={
												!item.enabled
													? t("已停用，点击重新启用")
													: item.constant
														? t("常驻注入：点击切换为关键词触发")
														: t("关键词触发：点击切换为常驻注入")
											}
											onClick={() => {
												if (!item.enabled) void patchEntry(item.file, { enabled: true });
												else void patchEntry(item.file, { constant: !item.constant });
											}}
										>
											<i className={`v3-lamp-dot ${lampKind}`} />
										</button>
										<button
											type="button"
											className="v3-lore-compact-main"
											onClick={() =>
												onSelectDetail({
													kind: "lore-entry",
													relPath: item.file,
													title: displayTitle,
													bookFolder: currentBook?.folder,
												})
											}
										>
											<span className="v3-drawer-row-title">{displayTitle}</span>
											{shownKeys.length > 0 ? (
												<span className="v3-lore-compact-keys">
													{shownKeys.join(" · ")}
													{(item.keys?.length ?? 0) > 3 ? ` +${(item.keys?.length ?? 0) - 3}` : ""}
												</span>
											) : (
												<span className="v3-lore-compact-keys muted">
													{item.constant ? t("每轮常驻") : t("无关键词")}
												</span>
											)}
										</button>
										<button
											type="button"
											role="switch"
											aria-checked={item.enabled}
											aria-label={item.enabled ? t("停用此条目") : t("启用此条目")}
											className={`toggle v3-mini-toggle ${item.enabled ? "on" : ""}`}
											disabled={isToggling}
											onClick={() => void patchEntry(item.file, { enabled: !item.enabled })}
										>
											<span className="toggle-knob" />
										</button>
									</div>
								);
							})}
						</div>
						{visibleEntries.length > renderLimit && (
							<button
								type="button"
								className="ws-pill-btn v3-card-expand-btn"
								onClick={() => setRenderLimit((n) => n + 80)}
							>
								{t("继续加载其余 {n} 条", { n: visibleEntries.length - renderLimit })}
							</button>
						)}
					</>
				)}
			</div>
		</div>
	);
}

// ============================================================================
// 统一 L3 详情/编辑子栏（420px，与全站 .conn-editor-sub 100% 同源）
// ============================================================================

function MarkdownSubEditor({
	scope,
	relPath,
	revisionKey,
	busy,
	allowDelete = true,
	defaultEditing = false,
	extraAction,
	onQuoteRef,
	onSaved,
	onDeleted,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	revisionKey: number;
	busy: boolean;
	allowDelete?: boolean;
	defaultEditing?: boolean;
	extraAction?: React.ReactNode;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onSaved: () => void;
	onDeleted: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy: acting, run } = useAction(toast);
	const [loading, setLoading] = useState(true);
	const [editing, setEditing] = useState(defaultEditing);
	const [content, setContent] = useState("");
	const [savedContent, setSavedContent] = useState("");
	const [notFound, setNotFound] = useState(false);
	const dirty = content !== savedContent;
	const dirtyRef = useRef(false);
	dirtyRef.current = dirty;
	const loadedKeyRef = useRef("");
	const fileKey = `${scope.kind}:${scope.kind === "workspace" ? scope.workspace : scope.kind === "library" ? scope.lib : ""}:${relPath}`;

	const load = useCallback(async () => {
		setLoading(true);
		setNotFound(false);
		try {
			apiGetCacheClear("/api/fs/file");
			const res = await fsReadFile(scope, relPath);
			setContent(res.content);
			setSavedContent(res.content);
			setEditing(defaultEditing || !res.content.trim());
		} catch {
			setContent("");
			setSavedContent("");
			setNotFound(true);
			setEditing(true);
		} finally {
			setLoading(false);
		}
	}, [scope, relPath, defaultEditing]);

	useEffect(() => {
		const isSame = loadedKeyRef.current === fileKey;
		// 正在编辑且有未保存改动时，忽略后台 revisionKey 刷新，防止冲毁草稿
		if (isSame && dirtyRef.current) return;
		loadedKeyRef.current = fileKey;
		void load();
	}, [load, fileKey, revisionKey]);

	const save = useCallback(async () => {
		await run(async () => {
			await fsWriteFile(scope, relPath, content);
			setSavedContent(content);
			setNotFound(false);
			onSaved();
		}, t("已保存"));
	}, [scope, relPath, content, run, onSaved]);

	const remove = () =>
		run(async () => {
			await fsDelete(scope, relPath);
			onDeleted();
		}, t("已删除"));

	return (
		<div className="v3-sub-doc-wrap">
			<div className="v3-sub-doc-bar">
				<div className="v3-seg-group">
					<button
						type="button"
						className={`v3-seg-btn ${!editing ? "active" : ""}`}
						onClick={() => setEditing(false)}
					>
						{t("阅读")}
					</button>
					<button
						type="button"
						className={`v3-seg-btn ${editing ? "active" : ""}`}
						onClick={() => setEditing(true)}
					>
						<IconEdit size={11} /> {t("编辑")}
					</button>
				</div>
				<div className="v3-sub-doc-acts">
					{extraAction}
					<button
						type="button"
						className="v3-mini-ico"
						title={t("引用到对话")}
						onClick={() => onQuoteRef(scope, relPath, "file")}
					>
						<IconQuoteRef size={12} />
					</button>
					{allowDelete && !notFound && (
						<ConfirmButton
							className="v3-mini-ico danger"
							disabled={busy || acting}
							title={t("删除此文件")}
							confirmText={t("删")}
							onConfirm={remove}
						>
							<IconTrash size={12} />
						</ConfirmButton>
					)}
				</div>
			</div>

			<div className="v3-sub-doc-main">
				{loading ? (
					<div className="sp-empty">{t("读取中…")}</div>
				) : editing ? (
					<textarea
						className="v3-sub-textarea"
						value={content}
						onChange={(e) => setContent(e.target.value)}
						placeholder={t("在此编写正文内容（支持 Markdown，Ctrl+S 保存）…")}
						onKeyDown={(e) => {
							if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
								e.preventDefault();
								if (!acting && !busy && (dirty || notFound)) void save();
							}
						}}
						spellCheck={false}
					/>
				) : content.trim() ? (
					<div className="v3-sub-markdown">{renderMarkdown(content)}</div>
				) : (
					<div className="sp-empty">{t("内容为空，切到「编辑」开始填写。")}</div>
				)}
			</div>

			{(editing || dirty) && (
				<div className="v3-sub-doc-foot">
					<span className="v3-sub-doc-count">
						{t("{n} 字", { n: content.length })}
						{dirty ? t(" · 未保存") : ""}
					</span>
					<button
						type="button"
						className="ws-pill-btn primary"
						disabled={busy || acting || (!dirty && !notFound)}
						onClick={() => void save()}
					>
						<IconSave size={12} /> {t("保存")}
					</button>
				</div>
			)}
		</div>
	);
}

function PanelFileSubEditor({
	scope,
	relPath,
	panelName,
	worldState,
	revisionKey,
	busy,
	onSaved,
	onDeleted,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	panelName: string;
	worldState: WorldState | null;
	revisionKey: number;
	busy: boolean;
	onSaved: () => void;
	onDeleted: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy: acting, run } = useAction(toast);
	const [loading, setLoading] = useState(true);
	const [mode, setMode] = useState<"preview" | "code">("preview");
	const [content, setContent] = useState("");
	const [savedContent, setSavedContent] = useState("");
	const isMd = /\.(?:md|markdown)$/i.test(relPath);
	const dirty = content !== savedContent;
	const dirtyRef = useRef(false);
	dirtyRef.current = dirty;
	const loadedKeyRef = useRef("");
	const fileKey = `${scope.kind}:${scope.kind === "workspace" ? scope.workspace : scope.kind === "library" ? scope.lib : ""}:${relPath}`;

	const load = useCallback(async () => {
		setLoading(true);
		try {
			apiGetCacheClear("/api/fs/file");
			const res = await fsReadFile(scope, relPath);
			setContent(res.content);
			setSavedContent(res.content);
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [scope, relPath, toast]);

	useEffect(() => {
		const isSame = loadedKeyRef.current === fileKey;
		if (isSame && dirtyRef.current) return;
		loadedKeyRef.current = fileKey;
		void load();
	}, [load, fileKey, revisionKey]);
	const panelData = worldState?.panelData?.[panelName];
	const renderedHtml = useMemo(() => {
		if (isMd) return "";
		const raw = panelData ? fillPanelTemplate(content, panelData, { escapeMarkup: true }) : content;
		if (/<html[\s>]/i.test(raw)) return raw;
		return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:12px;background:transparent;box-sizing:border-box;}</style></head><body>${raw}</body></html>`;
	}, [content, panelData, isMd]);

	const save = async () => {
		await run(async () => {
			await fsWriteFile(scope, relPath, content);
			setSavedContent(content);
			onSaved();
		}, t("已保存面板源码"));
	};

	return (
		<div className="v3-sub-doc-wrap">
			<div className="v3-sub-doc-bar">
				<div className="v3-seg-group">
					<button
						type="button"
						className={`v3-seg-btn ${mode === "preview" ? "active" : ""}`}
						onClick={() => setMode("preview")}
					>
						{t("预览")}
					</button>
					<button
						type="button"
						className={`v3-seg-btn ${mode === "code" ? "active" : ""}`}
						onClick={() => setMode("code")}
					>
						<IconCode size={11} /> {t("源码")}
					</button>
				</div>
				<div className="v3-sub-doc-acts">
					<ConfirmButton
						className="v3-mini-ico danger"
						disabled={busy || acting}
						title={t("删除面板文件")}
						confirmText={t("删")}
						onConfirm={() =>
							run(async () => {
								await fsDelete(scope, relPath);
								onDeleted();
							}, t("已删除"))
						}
					>
						<IconTrash size={12} />
					</ConfirmButton>
				</div>
			</div>

			<div className="v3-sub-doc-main">
				{loading ? (
					<div className="sp-empty">{t("读取中…")}</div>
				) : mode === "code" ? (
					<textarea
						className="v3-sub-textarea mono"
						value={content}
						onChange={(e) => setContent(e.target.value)}
						onKeyDown={(e) => {
							if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
								e.preventDefault();
								if (!acting && !busy && dirty) void save();
							}
						}}
						spellCheck={false}
					/>
				) : isMd ? (
					<div className="v3-sub-markdown">{renderMarkdown(content)}</div>
				) : (
					<iframe
						className="v3-sub-panel-frame"
						title={relPath}
						sandbox="allow-scripts"
						srcDoc={renderedHtml}
					/>
				)}
			</div>

			{(mode === "code" || dirty) && (
				<div className="v3-sub-doc-foot">
					<span className="v3-sub-doc-count">
						{t("{n} 字", { n: content.length })}
						{dirty ? t(" · 未保存") : ""}
					</span>
					<button
						type="button"
						className="ws-pill-btn primary"
						disabled={busy || acting || !dirty}
						onClick={() => void save()}
					>
						<IconSave size={12} /> {t("保存")}
					</button>
				</div>
			)}
		</div>
	);
}

/** L3 世界书仓库挂载副栏：紧贴工作区 L2「世界书」右侧展开，直接挂载/移除或导入新世界书 */
function LoreWarehouseSubPane({
	workspaceId,
	revisionKey,
	busy: externalBusy,
	onChanged,
	toast,
}: {
	workspaceId: string;
	revisionKey: number;
	busy: boolean;
	onChanged: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const watchTick = useWatchPanelsTick();
	const [books, setBooks] = useState<LibraryLoreBookItem[]>([]);
	const [mountedBooks, setMountedBooks] = useState<WorkspaceOverviewResponse["loreBooks"]>([]);
	const [loading, setLoading] = useState(true);
	const [query, setQuery] = useState("");
	const [expandedPath, setExpandedPath] = useState<string | null>(null);
	const [previewMap, setPreviewMap] = useState<Record<string, WorkspaceLoreEntryDoc[]>>({});
	const [previewLoading, setPreviewLoading] = useState<string | null>(null);
	const [dragging, setDragging] = useState(false);
	const dragDepthRef = useRef(0);
	const fileInputRef = useRef<HTMLInputElement>(null);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			apiGetCacheClear("/api/library/lorebooks");
			apiGetCacheClear("/api/workspace/overview");
			const [libRes, ovRes] = await Promise.all([
				fetchLibraryLorebooks(),
				fetchWorkspaceOverview(workspaceId),
			]);
			const sorted = [...(libRes.books ?? [])].sort((a, b) => b.modified - a.modified);
			setBooks(sorted);
			setMountedBooks(ovRes.loreBooks ?? []);
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [workspaceId, toast]);

	useEffect(() => {
		void load();
	}, [load, revisionKey, watchTick]);

	const visibleBooks = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return books;
		return books.filter(
			(b) =>
				b.name.toLowerCase().includes(q) ||
				b.folder.toLowerCase().includes(q) ||
				(b.sourceName ?? "").toLowerCase().includes(q),
		);
	}, [books, query]);

	const findMounted = (b: LibraryLoreBookItem) => {
		const bName = b.name.trim().toLowerCase();
		const bFolder = b.folder.trim().toLowerCase();
		return (
			mountedBooks.find(
				(m) =>
					m.name.trim().toLowerCase() === bName ||
					m.folder.trim().toLowerCase() === bFolder,
			) ?? null
		);
	};

	const togglePreview = (b: LibraryLoreBookItem) => {
		if (expandedPath === b.relPath) {
			setExpandedPath(null);
			return;
		}
		setExpandedPath(b.relPath);
		if (previewMap[b.relPath]) return;
		setPreviewLoading(b.relPath);
		void fetchLibraryLorebookEntries(b.relPath)
			.then((res) => {
				setPreviewMap((prev) => ({ ...prev, [b.relPath]: res.entries ?? [] }));
			})
			.catch((e) => {
				toast("error", e instanceof Error ? e.message : String(e));
			})
			.finally(() => {
				setPreviewLoading((cur) => (cur === b.relPath ? null : cur));
			});
	};

	const handleMount = (b: LibraryLoreBookItem) => {
		void run(async () => {
			const res = await copyLibraryLorebookToWorkspaceApi({
				bookPath: b.relPath,
				workspaceId,
			});
			apiGetCacheClear("/api/fs");
			apiGetCacheClear("/api/workspace/overview");
			onChanged();
			await load();
			if (res.skippedDuplicate && res.duplicateOf) {
				toast(
					"info",
					t("本工作区已包含相同世界书「{name}」（lore/{folder}/），已跳过重复复制", {
						name: res.duplicateOf.name,
						folder: res.duplicateOf.folder,
					}),
				);
			} else {
				toast("info", t("已挂载世界书「{name}」（{n} 条）", { name: res.bookName, n: res.entryCount }));
			}
		});
	};

	const handleUnmount = (mounted: WorkspaceOverviewResponse["loreBooks"][number]) => {
		void run(async () => {
			await fsDelete({ kind: "workspace", workspace: workspaceId }, `lore/${mounted.folder}`);
			apiGetCacheClear("/api/fs");
			apiGetCacheClear("/api/workspace/overview");
			onChanged();
			await load();
		}, t("已移除世界书「{name}」", { name: mounted.name || mounted.folder }));
	};

	const handleImportFiles = (fileList: FileList | File[]) => {
		const files = [...fileList].filter((f) => /\.json$/i.test(f.name));
		if (files.length === 0) {
			toast("warning", t("请选择 .json 格式的世界书文件"));
			return;
		}
		void run(async () => {
			let lastName = "";
			let lastCount = 0;
			for (const f of files) {
				const content = await f.text();
				const res = await importLibraryLorebookApi(f.name, content);
				lastName = res.name;
				lastCount = res.entryCount;
			}
			apiGetCacheClear("/api/library/lorebooks");
			await load();
			toast("info", t("已导入世界书「{name}」（{n} 条）到仓库", { name: lastName, n: lastCount }));
		});
	};

	const disabled = busy || externalBusy;

	return (
		<div
			className={`v3-lore-wh-pane ${dragging ? "dragging" : ""}`}
			onDragEnter={(e) => {
				e.preventDefault();
				dragDepthRef.current += 1;
				setDragging(true);
			}}
			onDragOver={(e) => e.preventDefault()}
			onDragLeave={(e) => {
				e.preventDefault();
				dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
				if (dragDepthRef.current === 0) setDragging(false);
			}}
			onDrop={(e) => {
				e.preventDefault();
				dragDepthRef.current = 0;
				setDragging(false);
				if (!disabled && e.dataTransfer.files?.length) {
					handleImportFiles(e.dataTransfer.files);
				}
			}}
		>
			<input
				ref={fileInputRef}
				type="file"
				accept=".json"
				multiple
				hidden
				onChange={(e) => {
					if (e.target.files?.length) handleImportFiles(e.target.files);
					e.target.value = "";
				}}
			/>

			<div className="v3-lore-wh-bar">
				<div className="up-search-bar v3-drawer-search v3-lore-wh-search">
					<IconSearch size={13} />
					<input
						type="search"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("搜索世界书仓库…")}
					/>
				</div>
				<button
					type="button"
					className="ws-pill-btn"
					disabled={disabled}
					title={t("导入酒馆 .json 世界书到世界书仓库")}
					onClick={() => fileInputRef.current?.click()}
				>
					<IconUpload size={11.5} /> {t("导入 .json")}
				</button>
			</div>

			<div className="v3-lore-wh-summary">
				{dragging
					? t("松开导入 .json 世界书到仓库")
					: t("共 {total} 本 · 当前工作区已挂载 {mounted} 本", {
							total: books.length,
							mounted: mountedBooks.length,
						})}
			</div>

			<div className="v3-lore-wh-list">
				{loading && books.length === 0 ? (
					<div className="sp-empty">{t("读取世界书仓库中…")}</div>
				) : visibleBooks.length === 0 ? (
					<div className="sp-empty">
						{books.length === 0
							? t("世界书仓库还是空的，可点右上角「导入 .json」或拖入酒馆世界书。")
							: t("没有匹配的世界书")}
					</div>
				) : (
					visibleBooks.map((b) => {
						const mounted = findMounted(b);
						const isExpanded = expandedPath === b.relPath;
						const entries = previewMap[b.relPath];
						const isPrevLoading = previewLoading === b.relPath;
						return (
							<div
								key={b.relPath}
								className={`v3-lore-wh-card ${mounted ? "mounted" : ""} ${isExpanded ? "expanded" : ""}`}
							>
								<div className="v3-lore-wh-head">
									<button
										type="button"
										className="v3-lore-wh-title-btn"
										aria-expanded={isExpanded}
										title={isExpanded ? t("收起预览条目") : t("展开预览条目")}
										onClick={() => togglePreview(b)}
									>
										{isExpanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
										<IconLorebook size={13} />
										<span className="v3-lore-wh-name">{b.name}</span>
									</button>
									<div className="v3-lore-wh-acts">
										{mounted ? (
											<>
												<span className="v3-lore-wh-mounted-tag">
													{mounted.folder === "card" ? t("卡自带") : t("已挂载")}
												</span>
												{mounted.folder !== "card" && (
													<ConfirmButton
														className="v3-mini-ico danger"
														disabled={disabled}
														title={t("从当前工作区移除此世界书")}
														aria-label={t("从当前工作区移除此世界书")}
														confirmText={t("移")}
														onConfirm={() => handleUnmount(mounted)}
													>
														<IconTrash size={12} />
													</ConfirmButton>
												)}
											</>
										) : (
											<button
												type="button"
												className="ws-pill-btn primary-soft"
												disabled={disabled}
												onClick={() => handleMount(b)}
											>
												<IconPlus size={11.5} /> {t("挂载")}
											</button>
										)}
									</div>
								</div>

								<div className="v3-lore-wh-meta">
									<span>{t("{n} 条", { n: b.entryCount })}</span>
									{typeof b.constantCount === "number" && b.constantCount > 0 && (
										<span>· {t("常驻 {n}", { n: b.constantCount })}</span>
									)}
									{b.sourceName && <span>· {b.sourceName}</span>}
									{mounted && <code>lore/{mounted.folder}/</code>}
								</div>

								{isExpanded && (
									<div className="v3-lore-wh-preview">
										{isPrevLoading ? (
											<div className="v3-lore-wh-preview-hint">{t("读取中…")}</div>
										) : !entries || entries.length === 0 ? (
											<div className="v3-lore-wh-preview-hint">{t("暂无可预览条目")}</div>
										) : (
											<>
												{entries.slice(0, 30).map((e, i) => {
													const lamp = !e.enabled ? "off" : e.constant ? "constant" : "trigger";
													return (
														<div key={e.uid ?? i} className={`v3-lore-wh-entry ${!e.enabled ? "off" : ""}`}>
															<span className={`v3-lamp-dot ${lamp}`} aria-hidden="true" />
															<span className="v3-lore-wh-entry-title">
																{e.title || t("（无标题）")}
															</span>
														</div>
													);
												})}
												{entries.length > 30 && (
													<div className="v3-lore-wh-preview-hint">
														{t("共 {n} 条，仅预览前 30 条", { n: entries.length })}
													</div>
												)}
											</>
										)}
									</div>
								)}
							</div>
						);
					})
				)}
			</div>
		</div>
	);
}

export function WorkspaceDrawerDetailPane({
	workspaceId,
	detail,
	revisionKey,
	busy,
	worldState,
	canOpenInReader,
	onOpenStoryChapter,
	onOpenInRawViewer,
	onQuoteRef,
	onChanged,
	onClose,
	toast,
}: {
	workspaceId: string | null;
	detail: WorkspaceDrawerDetail;
	revisionKey: number;
	busy: boolean;
	worldState: WorldState | null;
	canOpenInReader: boolean;
	onOpenStoryChapter?: (fileName: string) => void;
	onOpenInRawViewer: (relPath: string) => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onChanged: () => void;
	onClose: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const scope = useMemo<FsScope | null>(
		() => (workspaceId ? { kind: "workspace", workspace: workspaceId } : null),
		[workspaceId],
	);

	if (!scope) return null;

	const isWarehouse = detail.kind === "lore-warehouse";
	const relPath = isWarehouse ? "assets/lorebooks/" : detail.relPath;
	const title =
		detail.kind === "lore-warehouse"
			? t("世界书仓库")
			: detail.kind === "story-chapter"
				? detail.title || stripMdExt(detail.relPath.split("/").pop() || detail.relPath)
				: detail.kind === "lore-entry"
					? detail.title || stripMdExt(detail.relPath.split("/").pop() || detail.relPath)
					: detail.kind === "greeting"
						? detail.title || stripMdExt(detail.relPath.split("/").pop() || detail.relPath)
						: detail.kind === "profile-doc"
							? detail.label
							: detail.kind === "panel-file"
								? detail.panelName
								: detail.title || detail.relPath.split("/").pop() || detail.relPath;

	const chapterFileName = relPath.split("/").pop() || relPath;

	return (
		<aside className="conn-editor-sub v3-ws-detail-sub" aria-label={title}>
			<div className="panel-head workspace-section-head v3-ws-detail-head">
				<button
					type="button"
					className="subpane-mobile-back"
					onClick={onClose}
					aria-label={t("返回列表")}
				>
					<IconChevronLeft size={16} />
				</button>
				<div className="v3-ws-detail-titles">
					<span className="panel-head-title">{title}</span>
					<code className="v3-ws-detail-path">{relPath}</code>
				</div>
				<span className="panel-head-actions">
					{!isWarehouse && (
						<button
							type="button"
							className="icon-btn"
							title={t("在宽屏文件视图中打开")}
							aria-label={t("在宽屏文件视图中打开")}
							onClick={() => onOpenInRawViewer(relPath)}
						>
							<IconFolderOpen size={14.5} />
						</button>
					)}
					<button
						type="button"
						className="icon-btn"
						onClick={onClose}
						title={t("收起详情")}
						aria-label={t("收起详情")}
					>
						<IconClose size={15.5} />
					</button>
				</span>
			</div>

			<div className="v3-ws-detail-body">
				{detail.kind === "lore-warehouse" ? (
					<LoreWarehouseSubPane
						workspaceId={workspaceId!}
						revisionKey={revisionKey}
						busy={busy}
						onChanged={onChanged}
						toast={toast}
					/>
				) : detail.kind === "lore-entry" ? (
					<LoreEntryEditor
						scope={scope}
						relPath={detail.relPath}
						revisionKey={revisionKey}
						busy={busy}
						onQuoteRef={onQuoteRef}
						onSaved={onChanged}
						onDeleted={() => {
							onChanged();
							onClose();
						}}
						toast={toast}
					/>
				) : detail.kind === "artifact-file" && detail.isImage ? (
					<div className="v3-sub-image-wrap">
						<img src={fsRawUrl(scope, detail.relPath, revisionKey)} alt={title} />
						<div className="v3-sub-image-acts">
							<button
								type="button"
								className="ws-pill-btn"
								onClick={() => onQuoteRef(scope, detail.relPath, "file")}
							>
								<IconQuoteRef size={12} /> {t("引用到对话")}
							</button>
						</div>
					</div>
				) : detail.kind === "artifact-file" && detail.isJson ? (
					<JsonExplorerView
						scope={scope}
						relPath={detail.relPath}
						revisionKey={revisionKey}
						busy={busy}
						onQuoteRef={onQuoteRef}
						onDeleted={() => {
							onChanged();
							onClose();
						}}
						renderRawEditor={() => (
							<MarkdownSubEditor
								scope={scope}
								relPath={detail.relPath}
								revisionKey={revisionKey}
								busy={busy}
								defaultEditing
								onQuoteRef={onQuoteRef}
								onSaved={onChanged}
								onDeleted={() => {
									onChanged();
									onClose();
								}}
								toast={toast}
							/>
						)}
						toast={toast}
					/>
				) : detail.kind === "panel-file" ? (
					<PanelFileSubEditor
						scope={scope}
						relPath={detail.relPath}
						panelName={detail.panelName}
						worldState={worldState}
						revisionKey={revisionKey}
						busy={busy}
						onSaved={onChanged}
						onDeleted={() => {
							onChanged();
							onClose();
						}}
						toast={toast}
					/>
				) : (
					<MarkdownSubEditor
						scope={scope}
						relPath={detail.relPath}
						revisionKey={revisionKey}
						busy={busy}
						allowDelete={detail.kind !== "profile-doc"}
						extraAction={
							detail.kind === "story-chapter" && canOpenInReader && onOpenStoryChapter ? (
								<button
									type="button"
									className="ws-pill-btn primary-soft"
									onClick={() => onOpenStoryChapter(chapterFileName)}
								>
									<IconBookText size={11.5} /> {t("定位阅读器")}
								</button>
							) : undefined
						}
						onQuoteRef={onQuoteRef}
						onSaved={onChanged}
						onDeleted={() => {
							onChanged();
							onClose();
						}}
						toast={toast}
					/>
				)}
			</div>
		</aside>
	);
}
