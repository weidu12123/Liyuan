/**
 * 项目资产文件浏览器（MCP 下方的直达入口）。
 *
 * 把埋在「角色卡 → 卡 → 扮演/写作对话 → 项目」深处的当前项目真实文件夹直接提拔到顶层：
 * - 360px 左栏：0 缩进完整文件树，支持当前项目 / 本卡目录切换、搜索、新建文件/文件夹、拖拽上传、F2 重命名、右键菜单与 @引用。
 * - 点击文件向右步进展开嵌入式 FileViewerCenter（Markdown 渲染+编辑、图/音/视频预览、引用与定位），左侧树保持常驻便于多文档切换。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	apiGet,
	apiGetCacheClear,
	formatFsBytes,
	formatFsDiskPath,
	fsDelete,
	fsMkdir,
	fsOpenInOs,
	fsRename,
	fsTree,
	fsUpload,
	fsWriteFile,
	type CardsResponse,
	type FsScope,
	type FsTreeNode,
} from "../api.ts";
import type { ConversationMode, WireChatInfo, WireSessionInfo } from "../wire.ts";
import type { FsSelection } from "./FileViewerCenter.tsx";
import {
	IconChevronDown,
	IconChevronRight,
	IconClose,
	IconCopy,
	IconDoc,
	IconFilm,
	IconFolder,
	IconFolderOpen,
	IconImage,
	IconMusic,
	IconPencil,
	IconPlus,
	IconQuoteRef,
	IconSearch,
	IconTrash,
	IconUpload,
} from "./icons.tsx";
import { useWatchPanelsTick } from "./kit.tsx";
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
			return <IconImage size={13.5} style={{ color, flex: "none" }} />;
		case "video":
			return <IconFilm size={13.5} style={{ color, flex: "none" }} />;
		case "audio":
			return <IconMusic size={13.5} style={{ color, flex: "none" }} />;
		default:
			return <IconDoc size={13.5} style={{ color, flex: "none" }} />;
	}
}

function countTreeStats(nodes: FsTreeNode[]): { dirs: number; files: number } {
	let dirs = 0;
	let files = 0;
	const walk = (list: FsTreeNode[]) => {
		for (const n of list) {
			if (n.kind === "directory") {
				dirs += 1;
				if (n.children) walk(n.children);
			} else {
				files += 1;
			}
		}
	};
	walk(nodes);
	return { dirs, files };
}

function collectDirPaths(nodes: FsTreeNode[]): string[] {
	const out: string[] = [];
	const walk = (list: FsTreeNode[]) => {
		for (const n of list) {
			if (n.kind === "directory") {
				out.push(n.relPath);
				if (n.children) walk(n.children);
			}
		}
	};
	walk(nodes);
	return out;
}

function filterTree(nodes: FsTreeNode[], q: string): FsTreeNode[] {
	const out: FsTreeNode[] = [];
	for (const n of nodes) {
		const selfMatch = n.name.toLowerCase().includes(q) || n.relPath.toLowerCase().includes(q);
		if (n.kind === "directory") {
			if (selfMatch) {
				out.push(n);
			} else if (n.children?.length) {
				const sub = filterTree(n.children, q);
				if (sub.length > 0) out.push({ ...n, children: sub });
			}
		} else if (selfMatch) {
			out.push(n);
		}
	}
	return out;
}

type InlineCreateState = {
	parentDir: string;
	kind: "file" | "dir";
};

type InlineRenameState = {
	relPath: string;
	nodeKind: "file" | "directory";
	value: string;
};

type ContextMenuState = {
	node: FsTreeNode;
	x: number;
	y: number;
};

export interface ProjectAssetsPanelProps {
	charName: string;
	conversationMode: ConversationMode;
	sessions: WireSessionInfo[] | null;
	chats: WireChatInfo[] | null;
	activeFile: FsSelection | null;
	revisionKey: number;
	busy?: boolean;
	onSelectFile: (sel: FsSelection | null) => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory", diskPath?: string) => void;
	onChanged: () => void;
	onOpenCardsOverview?: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}

export function ProjectAssetsPanel({
	charName,
	conversationMode,
	sessions,
	chats,
	activeFile,
	revisionKey,
	busy = false,
	onSelectFile,
	onQuoteRef,
	onChanged,
	onOpenCardsOverview,
	toast,
}: ProjectAssetsPanelProps) {
	const panelTick = useWatchPanelsTick();
	const [cardsData, setCardsData] = useState<CardsResponse | null>(null);
	const [scopeTab, setScopeTab] = useState<"project" | "card">("project");
	const [tree, setTree] = useState<FsTreeNode[]>([]);
	const [scopeRootRel, setScopeRootRel] = useState("");
	const [loading, setLoading] = useState(true);
	const [search, setSearch] = useState("");
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const [searchCollapsed, setSearchCollapsed] = useState<Record<string, boolean>>({});
	const [creating, setCreating] = useState<InlineCreateState | null>(null);
	const [createName, setCreateName] = useState("");
	const [renaming, setRenaming] = useState<InlineRenameState | null>(null);
	const [dragOverDir, setDragOverDir] = useState<string | null>(null);
	const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
	const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
	const [uploadDir, setUploadDir] = useState<string>("");

	const fileInputRef = useRef<HTMLInputElement | null>(null);
	const menuRef = useRef<HTMLDivElement | null>(null);
	const renameInputRef = useRef<HTMLInputElement | null>(null);
	const renameSubmittingRef = useRef(false);
	const autoExpandedScopeRef = useRef<Set<string>>(new Set());
	const prevScopeKeyRef = useRef<string | null>(null);

	const loadCards = useCallback(async () => {
		try {
			apiGetCacheClear("/api/cards");
			const r = await apiGet<CardsResponse>("/api/cards");
			setCardsData(r);
		} catch {
			/* ignore */
		}
	}, []);

	useEffect(() => {
		void loadCards();
	}, [loadCards, panelTick, revisionKey]);

	const currentCardPath = cardsData?.current ?? "";
	const currentCardFolder = useMemo(() => cardFolderFromPath(currentCardPath), [currentCardPath]);
	const currentCardName = useMemo(() => {
		const hit = cardsData?.cards.find((c) => c.path === currentCardPath);
		return hit?.name || charName || currentCardFolder || "";
	}, [cardsData, currentCardPath, charName, currentCardFolder]);

	const currentSession = useMemo(() => sessions?.find((s) => s.current) ?? null, [sessions]);
	const currentChatId = currentSession?.chatId ?? null;
	const currentChatInfo = useMemo(
		() => (currentChatId ? chats?.find((c) => c.id === currentChatId) ?? null : null),
		[chats, currentChatId],
	);
	const currentProjectName = currentChatInfo?.name || currentSession?.name || currentChatId || "";
	const effectiveMode: ConversationMode = currentChatInfo?.mode ?? conversationMode;

	const hasProjectScope = Boolean(currentCardFolder && currentChatId);
	const hasCardScope = Boolean(currentCardFolder);
	const resolvedTab: "project" | "card" = scopeTab === "project" && !hasProjectScope && hasCardScope ? "card" : scopeTab;

	const activeScope = useMemo<FsScope | null>(() => {
		if (!currentCardFolder) return null;
		if (resolvedTab === "project" && currentChatId) {
			return { kind: "chat", card: currentCardFolder, chatId: currentChatId };
		}
		if (resolvedTab === "card") {
			return { kind: "card", card: currentCardFolder };
		}
		return null;
	}, [currentCardFolder, currentChatId, resolvedTab]);

	const activeScopeKey = activeScope ? scopeKeyOf(activeScope) : "";
	const activeScopeLabel = useMemo(() => {
		if (!activeScope) return "";
		if (activeScope.kind === "card") return currentCardName || activeScope.card;
		const fallbackId = activeScope.kind === "chat" ? activeScope.chatId : "";
		return currentProjectName ? `${currentCardName} · ${currentProjectName}` : currentCardName || fallbackId;
	}, [activeScope, currentCardName, currentProjectName]);

	const loadTree = useCallback(async () => {
		if (!activeScope) {
			setTree([]);
			setScopeRootRel("");
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			apiGetCacheClear("/api/fs/tree");
			const r = await fsTree(activeScope);
			setTree(r.tree);
			setScopeRootRel(r.rootRelPath ?? "");
			// 首次进入某个项目目录时，若存在「正文」文件夹则默认展开方便直达各章
			if (activeScope.kind === "chat" && !autoExpandedScopeRef.current.has(activeScopeKey)) {
				autoExpandedScopeRef.current.add(activeScopeKey);
				const storyDir = r.tree.find((n) => n.kind === "directory" && n.name === "正文"); // i18n-ignore：磁盘协议目录名
				if (storyDir) {
					setExpanded((prev) => ({ ...prev, [`${activeScopeKey}:${storyDir.relPath}`]: true }));
				}
			}
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		} finally {
			setLoading(false);
		}
	}, [activeScope, activeScopeKey, toast]);

	useEffect(() => {
		void loadTree();
	}, [loadTree, revisionKey, panelTick]);

	// 切换作用域（换卡 / 换项目 / 切当前项目与本卡目录）时清理旧的上下文菜单、内联框和失效的右侧预览
	useEffect(() => {
		if (prevScopeKeyRef.current !== null && prevScopeKeyRef.current !== activeScopeKey) {
			setCreating(null);
			setCreateName("");
			setRenaming(null);
			setContextMenu(null);
			if (activeFile && scopeKeyOf(activeFile.scope) !== activeScopeKey) {
				onSelectFile(null);
			}
		}
		prevScopeKeyRef.current = activeScopeKey;
	}, [activeScopeKey, activeFile, onSelectFile]);

	// 聚焦原地重命名输入框
	useEffect(() => {
		if (!renaming) return;
		renameSubmittingRef.current = false;
		const el = renameInputRef.current;
		if (!el) return;
		el.focus();
		const dot = renaming.nodeKind === "file" ? renaming.value.lastIndexOf(".") : -1;
		el.setSelectionRange(0, dot > 0 ? dot : renaming.value.length);
	}, [renaming?.relPath]);

	// 右键菜单关闭监听 + 视口防溢出定位
	useEffect(() => {
		if (!contextMenu) {
			setMenuPos(null);
			return;
		}
		const close = () => setContextMenu(null);
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") close();
		};
		window.addEventListener("click", close);
		window.addEventListener("scroll", close, true);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("click", close);
			window.removeEventListener("scroll", close, true);
			window.removeEventListener("keydown", onKey);
		};
	}, [contextMenu]);

	useEffect(() => {
		if (!contextMenu || !menuRef.current) return;
		const rect = menuRef.current.getBoundingClientRect();
		const left = Math.max(8, Math.min(contextMenu.x, window.innerWidth - rect.width - 8));
		const top = Math.max(8, Math.min(contextMenu.y, window.innerHeight - rect.height - 8));
		setMenuPos({ left, top });
	}, [contextMenu]);

	const stats = useMemo(() => countTreeStats(tree), [tree]);
	const allDirPaths = useMemo(() => collectDirPaths(tree), [tree]);
	const allExpanded = useMemo(
		() => allDirPaths.length > 0 && allDirPaths.every((p) => Boolean(expanded[`${activeScopeKey}:${p}`])),
		[allDirPaths, expanded, activeScopeKey],
	);

	const q = search.trim().toLowerCase();
	const visibleTree = useMemo(() => (q ? filterTree(tree, q) : tree), [tree, q]);

	useEffect(() => {
		setSearchCollapsed({});
	}, [q, activeScopeKey]);

	const dirOpen = (relPath: string) =>
		q ? !searchCollapsed[`${activeScopeKey}:${relPath}`] : Boolean(expanded[`${activeScopeKey}:${relPath}`]);
	const toggleDir = (relPath: string) => {
		const k = `${activeScopeKey}:${relPath}`;
		if (q) {
			setSearchCollapsed((prev) => ({ ...prev, [k]: !prev[k] }));
		} else {
			setExpanded((prev) => ({ ...prev, [k]: !prev[k] }));
		}
	};

	const toggleExpandAll = () => {
		if (!activeScopeKey || allDirPaths.length === 0) return;
		const nextVal = !allExpanded;
		setExpanded((prev) => {
			const next = { ...prev };
			for (const p of allDirPaths) next[`${activeScopeKey}:${p}`] = nextVal;
			return next;
		});
	};

	const openCreateIn = (parentDir: string, kind: "file" | "dir") => {
		if (parentDir && activeScopeKey) {
			setExpanded((prev) => ({ ...prev, [`${activeScopeKey}:${parentDir}`]: true }));
		}
		setCreating({ parentDir, kind });
		setCreateName("");
	};

	const submitCreate = async () => {
		if (!creating || !activeScope) return;
		const raw = createName.trim().replace(/^\/+|\/+$/g, "");
		if (!raw) {
			setCreating(null);
			return;
		}
		const rel = creating.parentDir ? `${creating.parentDir}/${raw}` : raw;
		try {
			if (creating.kind === "dir") {
				await fsMkdir(activeScope, rel);
				setExpanded((prev) => ({ ...prev, [`${activeScopeKey}:${rel}`]: true }));
			} else {
				await fsWriteFile(activeScope, rel, "", { createOnly: true });
				onSelectFile({ scope: activeScope, scopeLabel: activeScopeLabel, relPath: rel, kind: "file" });
			}
			setCreating(null);
			setCreateName("");
			await loadTree();
			onChanged();
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const uploadFilesTo = async (files: FileList | File[], dir: string) => {
		if (!activeScope) return;
		const list = Array.from(files);
		if (!list.length) return;
		let ok = 0;
		for (const f of list) {
			try {
				await fsUpload(activeScope, dir, f);
				ok += 1;
			} catch (err) {
				toast("error", err instanceof Error ? err.message : String(err));
			}
		}
		if (ok > 0) {
			if (dir && activeScopeKey) {
				setExpanded((prev) => ({ ...prev, [`${activeScopeKey}:${dir}`]: true }));
			}
			toast("info", t("已导入 {n} 个文件", { n: ok }));
			await loadTree();
			onChanged();
		}
	};

	const triggerUpload = (dir: string) => {
		setUploadDir(dir);
		fileInputRef.current?.click();
	};

	const submitRename = async () => {
		if (!renaming || !activeScope || renameSubmittingRef.current) return;
		renameSubmittingRef.current = true;
		const newName = renaming.value.trim().replace(/[\\/]+/g, "");
		const lastSlash = renaming.relPath.lastIndexOf("/");
		const parentDir = lastSlash >= 0 ? renaming.relPath.slice(0, lastSlash) : "";
		const oldName = lastSlash >= 0 ? renaming.relPath.slice(lastSlash + 1) : renaming.relPath;
		const nextRel = parentDir ? `${parentDir}/${newName}` : newName;
		setRenaming(null);
		if (!newName || newName === oldName) return;
		try {
			const r = await fsRename(activeScope, renaming.relPath, nextRel);
			await loadTree();
			onChanged();
			if (activeFile && scopeKeyOf(activeFile.scope) === activeScopeKey) {
				if (activeFile.relPath === renaming.relPath) {
					onSelectFile({ ...activeFile, relPath: r.toPath });
				} else if (renaming.nodeKind === "directory" && activeFile.relPath.startsWith(`${renaming.relPath}/`)) {
					onSelectFile({
						...activeFile,
						relPath: `${r.toPath}${activeFile.relPath.slice(renaming.relPath.length)}`,
					});
				}
			}
			toast("info", t("已重命名为 {name}", { name: newName }));
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const handleDeleteNode = async (node: FsTreeNode) => {
		if (!activeScope) return;
		const msg =
			node.kind === "directory"
				? t("确定删除文件夹「{name}」及其下全部内容吗？", { name: node.name })
				: t("确定删除文件「{name}」吗？", { name: node.name });
		if (!window.confirm(msg)) return;
		try {
			await fsDelete(activeScope, node.relPath);
			if (
				activeFile &&
				scopeKeyOf(activeFile.scope) === activeScopeKey &&
				(activeFile.relPath === node.relPath || activeFile.relPath.startsWith(`${node.relPath}/`))
			) {
				onSelectFile(null);
			}
			await loadTree();
			onChanged();
			toast("info", t("已删除"));
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const openInOs = async (relPath?: string) => {
		if (!activeScope) return;
		try {
			await fsOpenInOs(activeScope, relPath);
			toast("info", t("已在系统文件管理器中打开"));
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const diskPathOf = (node: FsTreeNode) =>
		activeScope ? formatFsDiskPath(activeScope, node.relPath, scopeRootRel, node.diskPath) : node.relPath;

	const copyPath = async (node: FsTreeNode) => {
		const pathStr = diskPathOf(node);
		const ok = await copyTextSafe(pathStr);
		toast(ok ? "info" : "error", ok ? t("已复制路径：{path}", { path: pathStr }) : t("复制失败"));
	};

	const handleClickFile = (node: FsTreeNode) => {
		if (!activeScope) return;
		const same =
			activeFile &&
			scopeKeyOf(activeFile.scope) === activeScopeKey &&
			activeFile.relPath === node.relPath &&
			activeFile.kind === "file";
		if (same) {
			onSelectFile(null);
		} else {
			onSelectFile({
				scope: activeScope,
				scopeLabel: activeScopeLabel,
				relPath: node.relPath,
				kind: "file",
			});
		}
	};

	const renderInlineCreateRow = (parentDir: string, depth: number) => {
		if (!creating || creating.parentDir !== parentDir) return null;
		return (
			<form
				className="fe-inline-create proj-inline-create"
				style={{ paddingLeft: 10 + depth * 16 }}
				onSubmit={(e) => {
					e.preventDefault();
					void submitCreate();
				}}
			>
				{creating.kind === "dir" ? <IconFolder size={13} /> : <IconDoc size={13} />}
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

	const renderNodes = (nodes: FsTreeNode[], depth: number): React.ReactNode =>
		nodes.map((node) => {
			const pad = 10 + depth * 16;
			const isDir = node.kind === "directory";
			const isSelected = Boolean(
				activeFile &&
					scopeKeyOf(activeFile.scope) === activeScopeKey &&
					activeFile.relPath === node.relPath,
			);
			const isRenaming = renaming?.relPath === node.relPath;
			const open = isDir && dirOpen(node.relPath);
			const dragActive = isDir && dragOverDir === node.relPath;

			if (isDir) {
				return (
					<div key={node.relPath} className="proj-node-branch">
						<div
							className={`proj-row proj-dir-row ${isSelected ? "active" : ""} ${dragActive ? "drop-active" : ""}`}
							style={{ paddingLeft: pad }}
							role="button"
							tabIndex={0}
							onClick={() => {
								if (!isRenaming) toggleDir(node.relPath);
							}}
							onKeyDown={(e) => {
								if (isRenaming) return;
								if (e.key === "F2" && !node.protected) {
									e.preventDefault();
									setRenaming({ relPath: node.relPath, nodeKind: "directory", value: node.name });
								} else if (e.key === "Enter" || e.key === " ") {
									e.preventDefault();
									toggleDir(node.relPath);
								}
							}}
							onContextMenu={(e) => {
								e.preventDefault();
								e.stopPropagation();
								setContextMenu({ node, x: e.clientX, y: e.clientY });
							}}
							onDragOver={(e) => {
								e.preventDefault();
								e.stopPropagation();
								setDragOverDir(node.relPath);
							}}
							onDragLeave={(e) => {
								e.stopPropagation();
								if (dragOverDir === node.relPath) setDragOverDir(null);
							}}
							onDrop={(e) => {
								e.preventDefault();
								e.stopPropagation();
								setDragOverDir(null);
								if (e.dataTransfer.files?.length) {
									void uploadFilesTo(e.dataTransfer.files, node.relPath);
								}
							}}
							title={node.relPath}
						>
							<span className="proj-chev">
								{open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
							</span>
							{open ? (
								<IconFolderOpen size={14} className="proj-dir-ico" />
							) : (
								<IconFolder size={14} className="proj-dir-ico" />
							)}
							{isRenaming ? (
								<input
									ref={renameInputRef}
									className="fe-rename-input"
									value={renaming.value}
									onClick={(e) => e.stopPropagation()}
									onChange={(e) => setRenaming((prev) => (prev ? { ...prev, value: e.target.value } : null))}
									onBlur={() => void submitRename()}
									onKeyDown={(e) => {
										e.stopPropagation();
										if (e.key === "Enter") {
											e.preventDefault();
											void submitRename();
										} else if (e.key === "Escape") {
											e.preventDefault();
											renameSubmittingRef.current = true;
											setRenaming(null);
										}
									}}
								/>
							) : (
								<span className="proj-label">{node.name}</span>
							)}
							{!isRenaming && (
								<>
									<span className="proj-dir-count">{node.children?.length ?? 0}</span>
									<span className="proj-hover-acts" onClick={(e) => e.stopPropagation()}>
										<button
											type="button"
											className="proj-mini-btn"
											title={t("新建文件")}
											aria-label={t("新建文件")}
											onClick={() => openCreateIn(node.relPath, "file")}
										>
											<IconPlus size={11.5} />
										</button>
										<button
											type="button"
											className="proj-mini-btn"
											title={t("导入文件到此文件夹")}
											aria-label={t("导入文件到此文件夹")}
											onClick={() => triggerUpload(node.relPath)}
										>
											<IconUpload size={11.5} />
										</button>
									</span>
								</>
							)}
						</div>
						{open && (
							<div className="proj-children">
								{renderInlineCreateRow(node.relPath, depth + 1)}
								{node.children && node.children.length > 0 ? (
									renderNodes(node.children, depth + 1)
								) : !creating || creating.parentDir !== node.relPath ? (
									<div className="proj-empty-child" style={{ paddingLeft: pad + 26 }}>
										{t("空文件夹")}
									</div>
								) : null}
							</div>
						)}
					</div>
				);
			}

			return (
				<div
					key={node.relPath}
					className={`proj-row proj-file-row ${isSelected ? "active" : ""}`}
					style={{ paddingLeft: pad + 14 }}
					role="button"
					tabIndex={0}
					onClick={() => {
						if (!isRenaming) handleClickFile(node);
					}}
					onKeyDown={(e) => {
						if (isRenaming) return;
						if (e.key === "F2" && !node.protected && !node.hotInject) {
							e.preventDefault();
							setRenaming({ relPath: node.relPath, nodeKind: "file", value: node.name });
						} else if (e.key === "Enter" || e.key === " ") {
							e.preventDefault();
							handleClickFile(node);
						}
					}}
					onContextMenu={(e) => {
						e.preventDefault();
						e.stopPropagation();
						setContextMenu({ node, x: e.clientX, y: e.clientY });
					}}
					title={node.relPath}
				>
					{renderFileNodeIcon(node, isSelected)}
					{isRenaming ? (
						<input
							ref={renameInputRef}
							className="fe-rename-input"
							value={renaming.value}
							onClick={(e) => e.stopPropagation()}
							onChange={(e) => setRenaming((prev) => (prev ? { ...prev, value: e.target.value } : null))}
							onBlur={() => void submitRename()}
							onKeyDown={(e) => {
								e.stopPropagation();
								if (e.key === "Enter") {
									e.preventDefault();
									void submitRename();
								} else if (e.key === "Escape") {
									e.preventDefault();
									renameSubmittingRef.current = true;
									setRenaming(null);
								}
							}}
						/>
					) : (
						<span className="proj-label">{node.name}</span>
					)}
					{!isRenaming && (
						<>
							{node.hotInject && (
								<span className="proj-hot-badge" title={t("常驻热注入文档")}>
									{t("常驻")}
								</span>
							)}
							<span className="proj-file-size">{formatFsBytes(node.sizeBytes)}</span>
							<span className="proj-hover-acts" onClick={(e) => e.stopPropagation()}>
								{activeScope && (
									<button
										type="button"
										className="proj-mini-btn"
										title={t("引用到对话")}
										aria-label={t("引用到对话")}
										onClick={() => onQuoteRef(activeScope, node.relPath, "file", diskPathOf(node))}
									>
										<IconQuoteRef size={11.5} />
									</button>
								)}
							</span>
						</>
					)}
				</div>
			);
		});

	return (
		<div className="panel-body rc-panel-body up-list-pane proj-panel-body">
			<input
				ref={fileInputRef}
				type="file"
				multiple
				hidden
				onChange={(e) => {
					if (e.target.files?.length) {
						void uploadFilesTo(e.target.files, uploadDir);
					}
					e.target.value = "";
				}}
			/>

			{/* 顶部项目信息与作用域切换 */}
			<div className="proj-head-card">
				<div className="proj-head-top">
					<div className="proj-head-titles">
						<div className="proj-head-name" title={activeScopeLabel || currentCardName || t("项目资产")}>
							{resolvedTab === "card"
								? currentCardName || t("本卡目录")
								: currentProjectName || currentCardName || t("项目资产")}
						</div>
						<div className="proj-head-sub">
							{currentCardName && resolvedTab === "project" && currentProjectName && (
								<span className="proj-head-card-name">{currentCardName}</span>
							)}
							{hasProjectScope && resolvedTab === "project" && (
								<span className={`proj-mode-tag ${effectiveMode === "agent" ? "agent" : ""}`}>
									{effectiveMode === "agent" ? t("写作") : t("扮演")}
								</span>
							)}
							{activeScope && (
								<span className="proj-head-stats">
									{t("{dirs} 个文件夹 · {files} 个文件", { dirs: stats.dirs, files: stats.files })}
								</span>
							)}
						</div>
					</div>
				</div>

				{hasCardScope && (
					<div className="proj-scope-pills" role="tablist" aria-label={t("资产范围")}>
						<button
							type="button"
							role="tab"
							aria-selected={resolvedTab === "project"}
							disabled={!hasProjectScope}
							className={`proj-scope-pill ${resolvedTab === "project" ? "active" : ""}`}
							title={hasProjectScope ? t("查看当前项目文件夹") : t("当前会话未归属到具体项目")}
							onClick={() => setScopeTab("project")}
						>
							{t("当前项目")}
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={resolvedTab === "card"}
							className={`proj-scope-pill ${resolvedTab === "card" ? "active" : ""}`}
							title={t("查看当前角色卡目录文件")}
							onClick={() => setScopeTab("card")}
						>
							{t("本卡目录")}
						</button>
					</div>
				)}
			</div>

			{!activeScope ? (
				<div className="proj-empty-panel">
					<IconFolder size={28} className="proj-empty-ico" />
					<div className="proj-empty-title">{t("当前尚未进入项目文件夹")}</div>
					<div className="proj-empty-desc">
						{t("进入任意角色卡的扮演或写作项目后，这里会直接平铺该项目的大纲、设定、正文与记忆文件。")}
					</div>
					{onOpenCardsOverview && (
						<button type="button" className="rc-btn primary" onClick={onOpenCardsOverview}>
							{t("打开角色卡列表")}
						</button>
					)}
				</div>
			) : (
				<>
					{/* 搜索 + 文件快捷动作栏 */}
					<div className="proj-tools">
						<div className="up-search-box up-search-box-full">
							<IconSearch size={13} className="up-search-ico" />
							<input
								className="up-search-input"
								value={search}
								onChange={(e) => setSearch(e.target.value)}
								placeholder={t("筛选文件名或路径…")}
								aria-label={t("筛选文件名或路径…")}
							/>
							{search && (
								<button
									type="button"
									className="lore-search-clear"
									aria-label={t("清空搜索")}
									onClick={() => setSearch("")}
								>
									<IconClose size={12} />
								</button>
							)}
						</div>
						<div className="proj-action-row">
							<button
								type="button"
								className="proj-act-btn"
								disabled={busy}
								onClick={() => openCreateIn("", "file")}
							>
								<IconPlus size={12} /> {t("文件")}
							</button>
							<button
								type="button"
								className="proj-act-btn"
								disabled={busy}
								onClick={() => openCreateIn("", "dir")}
							>
								<IconFolder size={12} /> {t("文件夹")}
							</button>
							<button
								type="button"
								className="proj-act-btn"
								disabled={busy}
								onClick={() => triggerUpload("")}
							>
								<IconUpload size={12} /> {t("导入")}
							</button>
							<span className="proj-act-spacer" />
							{allDirPaths.length > 0 && (
								<button
									type="button"
									className="proj-act-btn proj-act-ghost"
									onClick={toggleExpandAll}
									title={allExpanded ? t("收起全部文件夹") : t("展开全部文件夹")}
								>
									{allExpanded ? t("收起") : t("展开")}
								</button>
							)}
							<button
								type="button"
								className="proj-act-icon-btn fs-open-os-btn"
								title={t("在系统文件管理器中打开")}
								aria-label={t("在系统文件管理器中打开")}
								onClick={() => void openInOs()}
							>
								<IconFolderOpen size={13.5} />
							</button>
						</div>
					</div>

					{/* 0 缩进真实文件树（整片支持拖拽上传） */}
					<div
						className={`proj-tree-scroll ${dragOverDir === "" ? "drop-active" : ""}`}
						onDragOver={(e) => {
							e.preventDefault();
							setDragOverDir("");
						}}
						onDragLeave={(e) => {
							if (e.currentTarget === e.target) setDragOverDir(null);
						}}
						onDrop={(e) => {
							e.preventDefault();
							setDragOverDir(null);
							if (e.dataTransfer.files?.length) {
								void uploadFilesTo(e.dataTransfer.files, "");
							}
						}}
					>
						{renderInlineCreateRow("", 0)}

						{loading && tree.length === 0 ? (
							<div className="proj-empty-tree">{t("读取中…")}</div>
						) : visibleTree.length === 0 ? (
							<div className="proj-empty-tree">
								<div>{q ? t("没有匹配的文件") : t("项目文件夹还是空的")}</div>
								{!q && (
									<div className="proj-empty-tree-sub">
										{t("可直接拖入本地文件，或点上方按钮新建大纲、设定与章节。")}
									</div>
								)}
							</div>
						) : (
							<div className="proj-tree-list">{renderNodes(visibleTree, 0)}</div>
						)}
					</div>
				</>
			)}

			{/* 右键上下文菜单 */}
			{contextMenu && activeScope && (
				<div
					ref={menuRef}
					className="fe-ctx-menu"
					style={{ left: menuPos?.left ?? contextMenu.x, top: menuPos?.top ?? contextMenu.y }}
					onClick={(e) => e.stopPropagation()}
				>
					{contextMenu.node.kind === "directory" ? (
						<>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const node = contextMenu.node;
									setContextMenu(null);
									onSelectFile({
										scope: activeScope,
										scopeLabel: activeScopeLabel,
										relPath: node.relPath,
										kind: "directory",
									});
								}}
							>
								<IconFolderOpen size={13} /> {t("以画廊打开")}
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const rel = contextMenu.node.relPath;
									setContextMenu(null);
									openCreateIn(rel, "file");
								}}
							>
								<IconPlus size={13} /> {t("新建文件")}
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const rel = contextMenu.node.relPath;
									setContextMenu(null);
									openCreateIn(rel, "dir");
								}}
							>
								<IconFolder size={13} /> {t("新建子文件夹")}
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const rel = contextMenu.node.relPath;
									setContextMenu(null);
									triggerUpload(rel);
								}}
							>
								<IconUpload size={13} /> {t("导入文件")}
							</button>
							<div className="fe-ctx-sep" />
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const node = contextMenu.node;
									setContextMenu(null);
									onQuoteRef(activeScope, node.relPath, "directory", diskPathOf(node));
								}}
							>
								<IconQuoteRef size={13} /> {t("引用到对话")}
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const node = contextMenu.node;
									setContextMenu(null);
									void copyPath(node);
								}}
							>
								<IconCopy size={13} /> {t("复制相对路径")}
							</button>
							{!contextMenu.node.protected && (
								<button
									type="button"
									className="fe-ctx-item"
									onClick={() => {
										const node = contextMenu.node;
										setContextMenu(null);
										setRenaming({ relPath: node.relPath, nodeKind: "directory", value: node.name });
									}}
								>
									<IconPencil size={13} /> {t("重命名")}
								</button>
							)}
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const rel = contextMenu.node.relPath;
									setContextMenu(null);
									void openInOs(rel);
								}}
							>
								<IconFolderOpen size={13} /> {t("在资源管理器中打开")}
							</button>
							{!contextMenu.node.protected && (
								<>
									<div className="fe-ctx-sep" />
									<button
										type="button"
										className="fe-ctx-item danger"
										onClick={() => {
											const node = contextMenu.node;
											setContextMenu(null);
											void handleDeleteNode(node);
										}}
									>
										<IconTrash size={13} /> {t("删除文件夹")}
									</button>
								</>
							)}
						</>
					) : (
						<>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const node = contextMenu.node;
									setContextMenu(null);
									onSelectFile({
										scope: activeScope,
										scopeLabel: activeScopeLabel,
										relPath: node.relPath,
										kind: "file",
									});
								}}
							>
								<IconDoc size={13} /> {t("打开查看")}
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const node = contextMenu.node;
									setContextMenu(null);
									onQuoteRef(activeScope, node.relPath, "file", diskPathOf(node));
								}}
							>
								<IconQuoteRef size={13} /> {t("引用到对话")}
							</button>
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const node = contextMenu.node;
									setContextMenu(null);
									void copyPath(node);
								}}
							>
								<IconCopy size={13} /> {t("复制相对路径")}
							</button>
							{!contextMenu.node.protected && !contextMenu.node.hotInject && (
								<button
									type="button"
									className="fe-ctx-item"
									onClick={() => {
										const node = contextMenu.node;
										setContextMenu(null);
										setRenaming({ relPath: node.relPath, nodeKind: "file", value: node.name });
									}}
								>
									<IconPencil size={13} /> {t("重命名")}
								</button>
							)}
							<button
								type="button"
								className="fe-ctx-item"
								onClick={() => {
									const rel = contextMenu.node.relPath;
									setContextMenu(null);
									void openInOs(rel);
								}}
							>
								<IconFolderOpen size={13} /> {t("在资源管理器中定位")}
							</button>
							{!contextMenu.node.hotInject && !contextMenu.node.protected && (
								<>
									<div className="fe-ctx-sep" />
									<button
										type="button"
										className="fe-ctx-item danger"
										onClick={() => {
											const node = contextMenu.node;
											setContextMenu(null);
											void handleDeleteNode(node);
										}}
									>
										<IconTrash size={13} /> {t("删除")}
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
