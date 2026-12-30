/**
 * V3 角色卡库（原包库，assets/cards/）与 L3 原包详情 / 新建 / 版本历史子栏：
 *
 * - CardPanel（L2 360px）：紧凑型角色卡原包目录：
 *   1) 整栏拖放导入 .png/.json 原包，单行顶栏 + 可折叠「导入选项」；
 *   2) 搜索 + 状态筛选（全部 / 已开档 / 未开档 / 含世界书）+ 多维排序（最近活跃 / 名称 / 工作区数 / 最近导入 / 大小）；
 *   3) 紧凑原包行：剥离卡数据 chunk 的轻量封面缩略图 + 完整可读元信息 + 关联工作区数徽标 + 快捷开档入口，
 *      彻底移除铺在列表里的几十个关联按钮墙与旧式居中 Modal 弹窗。
 *
 * - CardHistoryPane（L3 420px）：统一承载三类右侧子栏：
 *   1) `archive`：角色卡原包详情（大封面、完整卡名/作者/标签、原地内嵌「解压为新工作区」表单、导出、移入回收站、
 *      折叠式关联工作区管理、人设/开场白预览、自带世界书目录预览）；
 *   2) `new`：新建空白工作区；
 *   3) `history`：工作区版本历史（.liyuan/repo/）与分范围恢复。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	apiGetCacheClear,
	cardArchiveCoverUrl,
	createWorkspaceApi,
	deleteLibraryCardApi,
	fetchLibraryCardDetail,
	fetchLibraryCards,
	fetchWorkspaceHistory,
	fetchWorkspaceHistoryDiff,
	fetchWorkspaces,
	formatFsBytes,
	fsRawUrl,
	importLibraryCardApi,
	restoreWorkspaceHistoryApi,
	switchWorkspaceApi,
	type LibraryCardArchiveDetail,
	type LibraryCardArchiveItem,
	type WorkspaceCheckpointInfo,
	type WorkspaceHistoryDiffFile,
} from "../api.ts";
import { bumpWatchPanels, ConfirmButton, PanelStatus, useAction, usePanelData } from "./kit.tsx";
import {
	IconBookText,
	IconChevronLeft,
	IconChevronRight,
	IconClose,
	IconDownload,
	IconEdit,
	IconFolder,
	IconLorebook,
	IconPlus,
	IconSearch,
	IconSettings,
	IconTrash,
	IconUploads,
} from "./icons.tsx";
import { t } from "../i18n/index.ts";
import "./WorkspaceV3.css";

export type CardEditTarget =
	| { kind: "archive"; path: string; name?: string; openUnpack?: boolean }
	| { kind: "history"; path: string; name?: string }
	| { kind: "new" };

type LibraryFilter = "all" | "linked" | "unlinked" | "lore";
type LibrarySort = "active" | "name" | "workspaces" | "imported" | "size";

function fmtTime(ms: number): string {
	const d = new Date(ms);
	if (Number.isNaN(d.getTime())) return String(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtShortDate(ms: number): string {
	const d = new Date(ms);
	if (Number.isNaN(d.getTime())) return "";
	const now = new Date();
	const p = (n: number) => String(n).padStart(2, "0");
	if (d.getFullYear() === now.getFullYear()) {
		return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
	}
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function latestActivityOf(card: LibraryCardArchiveItem): number {
	let best = card.modified;
	for (const ws of card.linkedWorkspaces) {
		if (ws.modified > best) best = ws.modified;
	}
	return best;
}

function monoMark(name: string): string {
	const clean = (name || "?").replace(/^[【《「『（(\s]+/, "").trim();
	return (clean || name || "?").slice(0, 2);
}

// ============================================================================
// L2 角色卡库（360px 紧凑列表）
// ============================================================================

export function CardPanel({
	toast,
	activeTarget,
	onOpenEditor,
	onCardLibraryChanged,
	onWorkspaceSwitched,
}: {
	toast: (level: "info" | "warning" | "error", text: string) => void;
	activeTarget?: CardEditTarget | null;
	onOpenEditor?: (target: CardEditTarget | null) => void;
	onOpenStudio?: (cardPath: string) => void;
	onCardLibraryChanged?: () => void;
	onWorkspaceSwitched?: (wsId: string) => void;
}) {
	const lib = usePanelData(() => fetchLibraryCards(), {
		cacheKey: "/api/library/cards",
		watchAgent: true,
	});
	const wsList = usePanelData(() => fetchWorkspaces(), {
		cacheKey: "/api/workspaces",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);
	const fileRef = useRef<HTMLInputElement>(null);
	const dragDepthRef = useRef(0);

	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<LibraryFilter>("all");
	const [sortBy, setSortBy] = useState<LibrarySort>("active");
	const [dragging, setDragging] = useState(false);
	const [showImportOpts, setShowImportOpts] = useState(false);
	const [createWsOnImport, setCreateWsOnImport] = useState(true);
	const [mountLoreOnImport, setMountLoreOnImport] = useState(true);

	const cards = lib.data?.cards ?? [];
	const currentWsId = wsList.data?.currentWorkspaceId ?? null;
	const activeArchivePath = activeTarget?.kind === "archive" ? activeTarget.path : null;

	const counts = useMemo(() => {
		let linked = 0;
		let unlinked = 0;
		let lore = 0;
		for (const c of cards) {
			if (c.linkedWorkspaces.length > 0) linked += 1;
			else unlinked += 1;
			if (c.hasEmbeddedLore) lore += 1;
		}
		return { all: cards.length, linked, unlinked, lore };
	}, [cards]);

	const visibleCards = useMemo(() => {
		const q = query.trim().toLowerCase();
		const list = cards.filter((c) => {
			if (filter === "linked" && c.linkedWorkspaces.length === 0) return false;
			if (filter === "unlinked" && c.linkedWorkspaces.length > 0) return false;
			if (filter === "lore" && !c.hasEmbeddedLore) return false;
			if (!q) return true;
			return (
				c.name.toLowerCase().includes(q) ||
				c.fileName.toLowerCase().includes(q) ||
				(c.creator ?? "").toLowerCase().includes(q) ||
				c.tags.some((tg) => tg.toLowerCase().includes(q))
			);
		});
		const sorted = list.slice();
		sorted.sort((a, b) => {
			if (sortBy === "name") return a.name.localeCompare(b.name, "zh-Hans-CN");
			if (sortBy === "workspaces") {
				return b.linkedWorkspaces.length - a.linkedWorkspaces.length || latestActivityOf(b) - latestActivityOf(a);
			}
			if (sortBy === "imported") return b.modified - a.modified || a.name.localeCompare(b.name, "zh-Hans-CN");
			if (sortBy === "size") return b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name, "zh-Hans-CN");
			// active：当前正在玩的工作区所属原包置顶，其余按最新活跃时间倒序
			const aCur = currentWsId && a.linkedWorkspaces.some((w) => w.id === currentWsId) ? 1 : 0;
			const bCur = currentWsId && b.linkedWorkspaces.some((w) => w.id === currentWsId) ? 1 : 0;
			if (aCur !== bCur) return bCur - aCur;
			return latestActivityOf(b) - latestActivityOf(a) || a.name.localeCompare(b.name, "zh-Hans-CN");
		});
		return sorted;
	}, [cards, query, filter, sortBy, currentWsId]);

	const refreshAll = () => {
		apiGetCacheClear("/api/library/cards");
		apiGetCacheClear("/api/library/lorebooks");
		apiGetCacheClear("/api/workspaces");
		lib.reload();
		wsList.reload();
		bumpWatchPanels();
		onCardLibraryChanged?.();
	};

	const handleFiles = async (files: FileList | File[]) => {
		const list = [...files].filter((f) => /\.(png|json)$/i.test(f.name));
		if (list.length === 0) {
			toast("warning", t("请选择 .png 或 .json 格式的角色卡文件"));
			return;
		}
		await run(async () => {
			let lastArchivedLore: { folder: string; entryCount: number } | null = null;
			let lastArchivePath = "";
			let lastCardName = "";
			let lastSwitchedWsId = "";
			let importedCount = 0;
			for (let i = 0; i < list.length; i++) {
				const f = list[i]!;
				const isLast = i === list.length - 1;
				const willSwitch = createWsOnImport && isLast;
				const res = await importLibraryCardApi(f, {
					createWorkspace: createWsOnImport,
					mountEmbeddedLore: mountLoreOnImport,
					switch: willSwitch,
				});
				importedCount += 1;
				lastArchivePath = res.archiveRelPath;
				lastCardName = res.cardName;
				if (willSwitch && res.workspace?.id) {
					lastSwitchedWsId = res.workspace.id;
				}
				if (res.archivedLoreBook) {
					lastArchivedLore = {
						folder: res.archivedLoreBook.folder,
						entryCount: res.archivedLoreBook.entryCount,
					};
				}
			}
			refreshAll();
			if (lastSwitchedWsId) {
				onWorkspaceSwitched?.(lastSwitchedWsId);
			} else if (lastArchivePath && !createWsOnImport) {
				onOpenEditor?.({ kind: "archive", path: lastArchivePath, name: lastCardName });
			}
			if (lastArchivedLore) {
				toast(
					"info",
					t("已导入 {n} 张角色卡；自带世界书「{book}」（{count} 条）已自动复制进共享世界书库", {
						n: importedCount,
						book: lastArchivedLore.folder,
						count: lastArchivedLore.entryCount,
					}),
				);
			} else {
				toast("info", t("已导入 {n} 张角色卡原包", { n: importedCount }));
			}
		});
	};

	return (
		<div
			className={`v3-cardlib-shell ${dragging ? "dragging" : ""}`}
			onDragEnter={(e) => {
				e.preventDefault();
				dragDepthRef.current += 1;
				setDragging(true);
			}}
			onDragOver={(e) => {
				e.preventDefault();
			}}
			onDragLeave={(e) => {
				e.preventDefault();
				dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
				if (dragDepthRef.current === 0) setDragging(false);
			}}
			onDrop={(e) => {
				e.preventDefault();
				dragDepthRef.current = 0;
				setDragging(false);
				if (e.dataTransfer.files.length > 0) void handleFiles(e.dataTransfer.files);
			}}
		>
			{dragging && (
				<div className="v3-cardlib-drop-banner">
					<IconUploads size={14} />
					<span>{t("松开鼠标导入角色卡原包（.png / .json）")}</span>
				</div>
			)}

			{/* 顶部紧凑单行工具条 */}
			<div className="v3-drawer-toolbar">
				<button
					type="button"
					className="ws-pill-btn primary"
					disabled={busy}
					onClick={() => fileRef.current?.click()}
				>
					<IconUploads size={12.5} /> {t("导入原包")}
				</button>
				<button
					type="button"
					className={`ws-pill-btn ${activeTarget?.kind === "new" ? "primary-soft" : ""}`}
					disabled={busy}
					onClick={() => onOpenEditor?.({ kind: "new" })}
				>
					<IconPlus size={12.5} /> {t("新建空白")}
				</button>
				<button
					type="button"
					className={`ws-pill-btn v3-cardlib-opt-btn ${showImportOpts ? "active" : ""}`}
					aria-expanded={showImportOpts}
					title={t("设置拖入/导入角色卡时的默认行为")}
					onClick={() => setShowImportOpts((v) => !v)}
				>
					<IconSettings size={12} /> {t("选项")}
				</button>
				<input
					ref={fileRef}
					type="file"
					accept=".png,.json"
					multiple
					style={{ display: "none" }}
					onChange={(e) => {
						if (e.target.files && e.target.files.length > 0) void handleFiles(e.target.files);
						e.target.value = "";
					}}
				/>
			</div>

			{showImportOpts && (
				<div className="v3-cardlib-import-opts">
					<label className="v3-cardlib-check">
						<input
							type="checkbox"
							checked={createWsOnImport}
							onChange={(e) => setCreateWsOnImport(e.target.checked)}
						/>
						<span>{t("导入后立即解压为新工作区并切换")}</span>
					</label>
					{createWsOnImport && (
						<label className="v3-cardlib-check">
							<input
								type="checkbox"
								checked={mountLoreOnImport}
								onChange={(e) => setMountLoreOnImport(e.target.checked)}
							/>
							<span>{t("同时挂载卡自带世界书到工作区")}</span>
						</label>
					)}
					<div className="v3-cardlib-opt-hint">
						{t("提示：可直接将 .png / .json 角色卡文件拖到此列表任意位置导入。")}
					</div>
				</div>
			)}

			{/* 搜索栏 */}
			<div className="up-search-bar v3-drawer-search">
				<IconSearch size={13} />
				<input
					type="search"
					value={query}
					onChange={(e) => setQuery(e.target.value)}
					placeholder={t("搜索原包卡名、作者或标签…")}
				/>
				{query && (
					<button
						type="button"
						className="v3-search-clear"
						aria-label={t("清空搜索")}
						onClick={() => setQuery("")}
					>
						<IconClose size={12} />
					</button>
				)}
			</div>

			{/* 筛选胶囊 + 排序下拉 */}
			<div className="v3-cardlib-filterbar">
				<div className="v3-cardlib-filters" role="tablist">
					<button
						type="button"
						role="tab"
						aria-selected={filter === "all"}
						className={`v3-cardlib-pill ${filter === "all" ? "active" : ""}`}
						onClick={() => setFilter("all")}
					>
						{t("全部")} <em>{counts.all}</em>
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={filter === "linked"}
						className={`v3-cardlib-pill ${filter === "linked" ? "active" : ""}`}
						onClick={() => setFilter("linked")}
					>
						{t("已开档")} <em>{counts.linked}</em>
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={filter === "unlinked"}
						className={`v3-cardlib-pill ${filter === "unlinked" ? "active" : ""}`}
						onClick={() => setFilter("unlinked")}
					>
						{t("未开档")} <em>{counts.unlinked}</em>
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={filter === "lore"}
						className={`v3-cardlib-pill ${filter === "lore" ? "active" : ""}`}
						onClick={() => setFilter("lore")}
					>
						{t("含书")} <em>{counts.lore}</em>
					</button>
				</div>
				<select
					className="v3-cardlib-sort"
					aria-label={t("排序方式")}
					value={sortBy}
					onChange={(e) => setSortBy(e.target.value as LibrarySort)}
				>
					<option value="active">{t("最近活跃")}</option>
					<option value="workspaces">{t("工作区数")}</option>
					<option value="name">{t("按名称")}</option>
					<option value="imported">{t("最近导入")}</option>
					<option value="size">{t("文件大小")}</option>
				</select>
			</div>

			<div className="v3-drawer-scroll v3-cardlib-scroll">
				<PanelStatus loading={lib.loading} error={lib.error} hasData={!!lib.data} />

				{lib.data && visibleCards.length === 0 && (
					<div className="sp-empty">
						{cards.length === 0
							? t("原包库还是空的，拖入 .png / .json 角色卡即可归档并解压为工作区。")
							: t("没有匹配的角色卡原包。")}
					</div>
				)}

				<div className="v3-cardlib-list">
					{visibleCards.map((card) => {
						const isActive = activeArchivePath === card.path;
						const isCurrentCard =
							currentWsId !== null && card.linkedWorkspaces.some((w) => w.id === currentWsId);
						const wsCount = card.linkedWorkspaces.length;
						return (
							<div
								key={card.path}
								role="button"
								tabIndex={0}
								className={`v3-cardlib-row ${isActive ? "active" : ""}`}
								onClick={() =>
									onOpenEditor?.({ kind: "archive", path: card.path, name: card.name })
								}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										onOpenEditor?.({ kind: "archive", path: card.path, name: card.name });
									}
								}}
							>
								{card.hasCover ? (
									<img
										className="v3-cardlib-thumb"
										src={cardArchiveCoverUrl(card.path)}
										alt={card.name}
										loading="lazy"
										decoding="async"
									/>
								) : (
									<div className="v3-cardlib-thumb v3-lib-thumb-mono" aria-hidden="true">
										{monoMark(card.name)}
									</div>
								)}

								<div className="v3-cardlib-info">
									<div className="v3-cardlib-title-line">
										<span className="v3-cardlib-name" title={card.name}>
											{card.name}
										</span>
										{isCurrentCard && <span className="v3-cardlib-cur-tag">{t("在玩")}</span>}
									</div>
									<div className="v3-cardlib-meta-line">
										<span>{card.ext.slice(1).toUpperCase()}</span>
										<i>·</i>
										<span>{formatFsBytes(card.sizeBytes)}</span>
										{card.hasEmbeddedLore && (
											<>
												<i>·</i>
												<span>{t("{n} 条书", { n: card.embeddedLoreCount })}</span>
											</>
										)}
									</div>
									<div className="v3-cardlib-tags-line">
										<span className={`v3-cardlib-ws-chip ${wsCount > 0 ? "linked" : ""}`}>
											{wsCount > 0
												? t("{n} 个工作区", { n: wsCount })
												: t("未开档")}
										</span>
										{card.tags.slice(0, 2).map((tg) => (
											<span key={tg} className="v3-cardlib-mini-tag" title={tg}>
												{tg}
											</span>
										))}
										{card.tags.length > 2 && (
											<span className="v3-cardlib-mini-tag">+{card.tags.length - 2}</span>
										)}
									</div>
								</div>

								<div className="v3-cardlib-row-end">
									<button
										type="button"
										className="v3-cardlib-quick-unpack"
										title={t("解压为新工作区")}
										aria-label={t("解压为新工作区")}
										disabled={busy}
										onClick={(e) => {
											e.stopPropagation();
											onOpenEditor?.({
												kind: "archive",
												path: card.path,
												name: card.name,
												openUnpack: true,
											});
										}}
									>
										<IconPlus size={13} />
									</button>
									<span className="v3-cardlib-chev" aria-hidden="true">
										<IconChevronRight size={13} />
									</span>
								</div>
							</div>
						);
					})}
				</div>
			</div>
		</div>
	);
}

// ============================================================================
// L3 原包详情与开档子栏（420px）
// ============================================================================

type ArchiveDetailTab = "workspaces" | "profile" | "lore";

function PreviewTextBlock({ label, text, extra }: { label: string; text: string; extra?: string }) {
	const [expanded, setExpanded] = useState(false);
	const trimmed = text.trim();
	if (!trimmed) return null;
	const long = trimmed.length > 420;
	const shown = long && !expanded ? `${trimmed.slice(0, 420)}…` : trimmed;
	return (
		<div className="v3-card-detail-block">
			<div className="v3-card-detail-block-head">
				<strong>{label}</strong>
				<span>
					{extra ? `${extra} · ` : ""}
					{t("{n} 字", { n: trimmed.length })}
				</span>
			</div>
			<div className="v3-card-detail-block-body">{shown}</div>
			{long && (
				<button
					type="button"
					className="v3-card-detail-more"
					onClick={() => setExpanded((v) => !v)}
				>
					{expanded ? t("收起") : t("展开全文")}
				</button>
			)}
		</div>
	);
}

function CardArchiveDetailPane({
	path,
	fallbackName,
	openUnpackInitially,
	standalone,
	currentWorkspaceId,
	onClose,
	onOpenStudio,
	onCardLibraryChanged,
	onWorkspaceSwitched,
	toast,
}: {
	path: string;
	fallbackName?: string;
	openUnpackInitially?: boolean;
	standalone: boolean;
	currentWorkspaceId?: string | null;
	onClose: () => void;
	onOpenStudio?: (cardPath: string) => void;
	onCardLibraryChanged?: () => void;
	onWorkspaceSwitched?: (wsId: string) => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const [detail, setDetail] = useState<LibraryCardArchiveDetail | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [tab, setTab] = useState<ArchiveDetailTab>("workspaces");

	// 原地内嵌解压表单（彻底取代居中 Modal）
	const [unpackOpen, setUnpackOpen] = useState(Boolean(openUnpackInitially));
	const [unpackName, setUnpackName] = useState("");
	const [unpackMode, setUnpackMode] = useState<"roleplay" | "agent">("roleplay");
	const [unpackMountLore, setUnpackMountLore] = useState(true);

	// 关联工作区折叠与筛选
	const [wsQuery, setWsQuery] = useState("");
	const [wsExpanded, setWsExpanded] = useState(false);

	// 自带世界书筛选与分页
	const [loreQuery, setLoreQuery] = useState("");
	const [loreLimit, setLoreLimit] = useState(40);

	const load = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			apiGetCacheClear("/api/library/cards/detail");
			const res = await fetchLibraryCardDetail(path);
			setDetail(res.card);
			setUnpackName(res.card.name);
			setUnpackMountLore(res.card.embeddedLore.count > 0);
			setTab(res.card.linkedWorkspaces.length > 0 ? "workspaces" : "profile");
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [path]);

	useEffect(() => {
		setUnpackOpen(Boolean(openUnpackInitially));
		setWsQuery("");
		setWsExpanded(false);
		setLoreQuery("");
		setLoreLimit(40);
		void load();
	}, [load, openUnpackInitially]);

	const refreshLibrary = () => {
		apiGetCacheClear("/api/library/cards");
		apiGetCacheClear("/api/library/cards/detail");
		apiGetCacheClear("/api/workspaces");
		bumpWatchPanels();
		onCardLibraryChanged?.();
	};

	const handleUnpack = () =>
		run(async () => {
			if (!detail) return;
			const res = await createWorkspaceApi({
				action: "from-archive",
				archivePath: detail.path,
				name: unpackName.trim() || detail.name,
				mode: unpackMode,
				mountEmbeddedLore: unpackMountLore,
				switch: true,
			});
			setUnpackOpen(false);
			refreshLibrary();
			if (onWorkspaceSwitched) {
				onWorkspaceSwitched(res.workspace.id);
			} else {
				await load();
			}
		}, t("已解压为新工作区并切换"));

	const handleSwitchWs = (wsId: string) =>
		run(async () => {
			await switchWorkspaceApi(wsId);
			refreshLibrary();
			onWorkspaceSwitched?.(wsId);
		}, t("已切换工作区"));

	const handleTrashArchive = () =>
		run(async () => {
			if (!detail) return;
			const res = await deleteLibraryCardApi(detail.path);
			refreshLibrary();
			onClose();
			toast(
				"info",
				res.trashed
					? t("已移入素材回收站（可随时还原，已解压的工作区不受影响）")
					: t("已删除原包（已解压的工作区不受影响）"),
			);
		});

	const filteredWorkspaces = useMemo(() => {
		const list = detail?.linkedWorkspaces ?? [];
		const q = wsQuery.trim().toLowerCase();
		const matched = q
			? list.filter((w) => w.name.toLowerCase().includes(q) || w.id.toLowerCase().includes(q))
			: list.slice();
		// 当前正在玩的工作区置顶，避免淹没在大量历史支线后面
		if (currentWorkspaceId) {
			matched.sort((a, b) => {
				const ac = a.id === currentWorkspaceId ? 1 : 0;
				const bc = b.id === currentWorkspaceId ? 1 : 0;
				return bc - ac || b.modified - a.modified;
			});
		}
		return matched;
	}, [detail, wsQuery, currentWorkspaceId]);

	const visibleWorkspaces =
		wsExpanded || wsQuery.trim() ? filteredWorkspaces : filteredWorkspaces.slice(0, 6);

	const filteredLore = useMemo(() => {
		const list = detail?.embeddedLore.entries ?? [];
		const q = loreQuery.trim().toLowerCase();
		if (!q) return list;
		return list.filter(
			(e) =>
				e.title.toLowerCase().includes(q) ||
				e.keys.some((k) => k.toLowerCase().includes(q)),
		);
	}, [detail, loreQuery]);

	const loreStats = useMemo(() => {
		const list = detail?.embeddedLore.entries ?? [];
		let constant = 0;
		let off = 0;
		for (const e of list) {
			if (!e.enabled) off += 1;
			else if (e.constant) constant += 1;
		}
		return { total: list.length, constant, trigger: list.length - constant - off, off };
	}, [detail]);

	return (
		<div
			className={`${standalone ? "" : "conn-editor-sub "}subpane-wrap v3-card-detail-pane`}
			data-standalone={standalone ? "1" : undefined}
		>
			{!standalone && (
				<div className="subpane-head">
					<button type="button" className="subpane-mobile-back" onClick={onClose} aria-label={t("返回")}>
						<IconChevronLeft size={16} />
					</button>
					<strong title={detail?.name || fallbackName || path}>
						{detail?.name || fallbackName || t("角色卡详情")}
					</strong>
					<button type="button" className="icon-act" onClick={onClose} aria-label={t("关闭")}>
						<IconClose size={15} />
					</button>
				</div>
			)}

			<div className="v3-card-detail-scroll">
				{loading && !detail && <div className="sp-empty">{t("读取角色卡原包详情中…")}</div>}
				{error && <div className="sp-empty">{error}</div>}

				{detail && (
					<>
						{/* Hero 封面与身份卡 */}
						<div className="v3-card-detail-hero">
							{detail.hasCover ? (
								<img
									className="v3-card-detail-cover"
									src={cardArchiveCoverUrl(detail.path)}
									alt={detail.name}
								/>
							) : (
								<div className="v3-card-detail-cover v3-lib-thumb-mono" aria-hidden="true">
									{monoMark(detail.name)}
								</div>
							)}
							<div className="v3-card-detail-id">
								<h4 className="v3-card-detail-title">{detail.name}</h4>
								<div className="v3-card-detail-meta">
									<span className="v3-badge">{detail.ext.slice(1).toUpperCase()}</span>
									<span>{formatFsBytes(detail.sizeBytes)}</span>
									{detail.characterVersion && <span>v{detail.characterVersion}</span>}
								</div>
								{detail.creator && (
									<div className="v3-card-detail-creator">
										{t("作者：{name}", { name: detail.creator })}
									</div>
								)}
								<div className="v3-card-detail-file" title={detail.fileName}>
									{detail.fileName} · {fmtShortDate(detail.modified)}
								</div>
								{detail.tags.length > 0 && (
									<div className="v3-card-detail-tags">
										{detail.tags.map((tg) => (
											<span key={tg} className="v3-badge">
												{tg}
											</span>
										))}
									</div>
								)}
							</div>
						</div>

						{/* 主操作条（原地展开开档，无弹窗） */}
						<div className="v3-card-detail-actions">
							<button
								type="button"
								className="ws-pill-btn primary"
								disabled={busy}
								onClick={() => setUnpackOpen((v) => !v)}
							>
								<IconPlus size={12.5} /> {t("解压为新工作区")}
							</button>
							<a
								className="ws-pill-btn"
								href={fsRawUrl({ kind: "library", lib: "cards" }, detail.fileName)}
								download={detail.fileName}
							>
								<IconDownload size={12} /> {t("导出原包")}
							</a>
							<ConfirmButton
								className="ws-pill-btn danger"
								disabled={busy}
								confirmText={t("确认移入回收站")}
								onConfirm={handleTrashArchive}
								title={t("将此原包移入素材回收站（不影响已解压的工作区）")}
							>
								<IconTrash size={12} /> {t("移入回收站")}
							</ConfirmButton>
						</div>

						{/* 原地内嵌解压表单 */}
						{unpackOpen && (
							<div className="v3-card-unpack-box">
								<div className="ws-modal-field">
									<label>{t("新工作区名称")}</label>
									<input
										type="text"
										value={unpackName}
										onChange={(e) => setUnpackName(e.target.value)}
										placeholder={detail.name}
									/>
								</div>
								<div className="ws-modal-field">
									<label>{t("默认进入模式（随时可切换）")}</label>
									<div className="v3-card-mode-seg" role="radiogroup">
										<button
											type="button"
											role="radio"
											aria-checked={unpackMode === "roleplay"}
											className={`v3-seg-btn ${unpackMode === "roleplay" ? "active" : ""}`}
											onClick={() => setUnpackMode("roleplay")}
										>
											{t("扮演模式")}
										</button>
										<button
											type="button"
											role="radio"
											aria-checked={unpackMode === "agent"}
											className={`v3-seg-btn ${unpackMode === "agent" ? "active" : ""}`}
											onClick={() => setUnpackMode("agent")}
										>
											{t("写作模式")}
										</button>
									</div>
								</div>
								{detail.embeddedLore.count > 0 && (
									<label className="v3-cardlib-check">
										<input
											type="checkbox"
											checked={unpackMountLore}
											onChange={(e) => setUnpackMountLore(e.target.checked)}
										/>
										<span>
											{t("同时挂载自带世界书（{n} 条）到 lore/card/", {
												n: detail.embeddedLore.count,
											})}
										</span>
									</label>
								)}
								<div className="v3-card-unpack-foot">
									<button
										type="button"
										className="ws-pill-btn primary"
										disabled={busy}
										onClick={() => void handleUnpack()}
									>
										{t("创建并切换")}
									</button>
									<button
										type="button"
										className="ws-pill-btn"
										onClick={() => setUnpackOpen(false)}
									>
										{t("取消")}
									</button>
								</div>
							</div>
						)}

						{/* 三段式按需 Tab */}
						<div className="v3-card-detail-tabs" role="tablist">
							<button
								type="button"
								role="tab"
								aria-selected={tab === "workspaces"}
								className={`v3-card-detail-tab ${tab === "workspaces" ? "active" : ""}`}
								onClick={() => setTab("workspaces")}
							>
								<IconFolder size={12.5} />
								<span>{t("关联工作区")}</span>
								<em>{detail.linkedWorkspaces.length}</em>
							</button>
							<button
								type="button"
								role="tab"
								aria-selected={tab === "profile"}
								className={`v3-card-detail-tab ${tab === "profile" ? "active" : ""}`}
								onClick={() => setTab("profile")}
							>
								<IconBookText size={12.5} />
								<span>{t("设定预览")}</span>
							</button>
							{detail.embeddedLore.count > 0 && (
								<button
									type="button"
									role="tab"
									aria-selected={tab === "lore"}
									className={`v3-card-detail-tab ${tab === "lore" ? "active" : ""}`}
									onClick={() => setTab("lore")}
								>
									<IconLorebook size={12.5} />
									<span>{t("自带世界书")}</span>
									<em>{detail.embeddedLore.count}</em>
								</button>
							)}
						</div>

						{/* Tab 1：关联工作区（折叠 + 筛选 + 清晰语义） */}
						{tab === "workspaces" && (
							<div className="v3-card-detail-section">
								{detail.linkedWorkspaces.length === 0 ? (
									<div className="v3-card-detail-empty">
										{t("此原包还没有解压过工作区，点击上方「解压为新工作区」即可开档游玩。")}
									</div>
								) : (
									<>
										{detail.linkedWorkspaces.length > 6 && (
											<div className="up-search-bar v3-card-detail-search">
												<IconSearch size={12.5} />
												<input
													type="search"
													value={wsQuery}
													onChange={(e) => setWsQuery(e.target.value)}
													placeholder={t("筛选此卡的 {n} 个工作区…", {
														n: detail.linkedWorkspaces.length,
													})}
												/>
											</div>
										)}
										<div className="v3-card-ws-list">
											{visibleWorkspaces.map((ws) => {
												const isCur = ws.id === currentWorkspaceId;
												return (
													<div
														key={ws.id}
														className={`v3-card-ws-row ${isCur ? "current" : ""}`}
													>
														<button
															type="button"
															className="v3-card-ws-main"
															disabled={busy || isCur}
															onClick={() => void handleSwitchWs(ws.id)}
															title={
																isCur
																	? t("当前正在使用的工作区")
																	: t("点击切换到此工作区")
															}
														>
															<div className="v3-card-ws-name-line">
																<span className="v3-card-ws-name">{ws.name}</span>
																{isCur && (
																	<span className="v3-cardlib-cur-tag">
																		{t("当前")}
																	</span>
																)}
															</div>
															<div className="v3-card-ws-sub">
																<span>
																	{ws.mode === "agent" ? t("写作") : t("扮演")}
																</span>
																{typeof ws.sessionCount === "number" && (
																	<>
																		<i>·</i>
																		<span>
																			{t("{n} 会话", { n: ws.sessionCount })}
																		</span>
																	</>
																)}
																<i>·</i>
																<span>{fmtShortDate(ws.modified)}</span>
															</div>
														</button>
														{isCur && onOpenStudio && (
															<button
																type="button"
																className="ws-pill-btn v3-card-ws-edit"
																onClick={() => onOpenStudio(`cards/${ws.id}`)}
																title={t("打开当前工作区的卡表单视图")}
															>
																<IconEdit size={11.5} /> {t("卡表单")}
															</button>
														)}
													</div>
												);
											})}
										</div>
										{!wsQuery.trim() && filteredWorkspaces.length > 6 && (
											<button
												type="button"
												className="ws-pill-btn v3-card-expand-btn"
												onClick={() => setWsExpanded((v) => !v)}
											>
												{wsExpanded
													? t("收起工作区列表")
													: t("展开其余 {n} 个工作区", {
															n: filteredWorkspaces.length - 6,
														})}
											</button>
										)}
										{wsQuery.trim() && filteredWorkspaces.length === 0 && (
											<div className="v3-card-detail-empty">{t("没有匹配的关联工作区。")}</div>
										)}
									</>
								)}
							</div>
						)}

						{/* Tab 2：设定与开场白预览 */}
						{tab === "profile" && (
							<div className="v3-card-detail-section">
								<PreviewTextBlock label={t("角色简介")} text={detail.description} />
								<PreviewTextBlock label={t("性格特征")} text={detail.personality} />
								<PreviewTextBlock label={t("故事场景")} text={detail.scenario} />
								<PreviewTextBlock
									label={t("默认开场白")}
									text={detail.firstMes}
									extra={
										detail.alternateGreetingsCount > 0
											? t("另含 {n} 条备选", { n: detail.alternateGreetingsCount })
											: undefined
									}
								/>
								<PreviewTextBlock label={t("创作者备注")} text={detail.creatorNotes} />
								{!detail.description.trim() &&
									!detail.personality.trim() &&
									!detail.scenario.trim() &&
									!detail.firstMes.trim() &&
									!detail.creatorNotes.trim() && (
										<div className="v3-card-detail-empty">
											{t("此角色卡原包没有可预览的文字设定。")}
										</div>
									)}
							</div>
						)}

						{/* Tab 3：自带世界书目录预览 */}
						{tab === "lore" && detail.embeddedLore.count > 0 && (
							<div className="v3-card-detail-section">
								<div className="v3-card-lore-head">
									<strong>{detail.embeddedLore.name}</strong>
									<span>
										{t("常驻 {c} · 触发 {g} · 停用 {o}", {
											c: loreStats.constant,
											g: loreStats.trigger,
											o: loreStats.off,
										})}
									</span>
								</div>
								{detail.embeddedLore.count > 12 && (
									<div className="up-search-bar v3-card-detail-search">
										<IconSearch size={12.5} />
										<input
											type="search"
											value={loreQuery}
											onChange={(e) => {
												setLoreQuery(e.target.value);
												setLoreLimit(40);
											}}
											placeholder={t("筛选条目标题或关键词…")}
										/>
									</div>
								)}
								<div className="v3-card-lore-list">
									{filteredLore.slice(0, loreLimit).map((entry, idx) => {
										const dot = !entry.enabled
											? "off"
											: entry.constant
												? "constant"
												: "trigger";
										return (
											<div key={`${entry.uid}-${idx}`} className="v3-card-lore-row">
												<i className={`v3-lamp-dot ${dot}`} />
												<div className="v3-card-lore-main">
													<div className="v3-card-lore-title">{entry.title}</div>
													{entry.keys.length > 0 && (
														<div className="v3-card-lore-keys">
															{entry.keys.slice(0, 4).join(" / ")}
														</div>
													)}
												</div>
												<span className="v3-card-lore-chars">
													{t("{n} 字", { n: entry.chars })}
												</span>
											</div>
										);
									})}
								</div>
								{filteredLore.length > loreLimit && (
									<button
										type="button"
										className="ws-pill-btn v3-card-expand-btn"
										onClick={() => setLoreLimit((n) => n + 80)}
									>
										{t("继续加载其余 {n} 条", { n: filteredLore.length - loreLimit })}
									</button>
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
// L3 角色卡右侧子栏总入口（archive 详情 / new 空白工作区 / history 版本历史）
// ============================================================================

export function CardHistoryPane({
	target,
	standalone = false,
	currentWorkspaceId,
	onClose,
	onCreated,
	onOpenStudio,
	onCardLibraryChanged,
	onWorkspaceSwitched,
	toast,
}: {
	target: CardEditTarget;
	standalone?: boolean;
	currentWorkspaceId?: string | null;
	onClose: () => void;
	onCreated?: (cardPath: string) => void;
	onOpenStudio?: (cardPath: string) => void;
	onCardLibraryChanged?: () => void;
	onWorkspaceSwitched?: (wsId: string) => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const [name, setName] = useState("");
	const [mode, setMode] = useState<"roleplay" | "agent">("roleplay");
	const [desc, setDesc] = useState("");
	const [firstMes, setFirstMes] = useState("");

	const wsIdFromTarget =
		target.kind === "history"
			? target.path.replace(/^cards\//i, "").replace(/\/.*$/, "")
			: undefined;

	const [checkpoints, setCheckpoints] = useState<WorkspaceCheckpointInfo[]>([]);
	const [histWsId, setHistWsId] = useState<string>("");
	const [loadingHist, setLoadingHist] = useState(false);
	const [expandedDiffId, setExpandedDiffId] = useState<string | null>(null);
	const [diffMap, setDiffMap] = useState<Record<string, WorkspaceHistoryDiffFile[]>>({});
	const [diffLoadingId, setDiffLoadingId] = useState<string | null>(null);

	useEffect(() => {
		if (target.kind !== "history") return;
		let alive = true;
		setLoadingHist(true);
		fetchWorkspaceHistory(wsIdFromTarget || undefined)
			.then((res) => {
				if (!alive) return;
				setCheckpoints(res.checkpoints ?? []);
				setHistWsId(res.workspaceId);
			})
			.catch((e) => {
				if (alive) toast("error", e instanceof Error ? e.message : String(e));
			})
			.finally(() => {
				if (alive) setLoadingHist(false);
			});
		return () => {
			alive = false;
		};
	}, [target, wsIdFromTarget, toast]);

	if (target.kind === "archive") {
		return (
			<CardArchiveDetailPane
				path={target.path}
				fallbackName={target.name}
				openUnpackInitially={target.openUnpack}
				standalone={standalone}
				currentWorkspaceId={currentWorkspaceId}
				onClose={onClose}
				onOpenStudio={onOpenStudio}
				onCardLibraryChanged={onCardLibraryChanged}
				onWorkspaceSwitched={onWorkspaceSwitched}
				toast={toast}
			/>
		);
	}

	if (target.kind === "new") {
		const handleCreate = () =>
			run(async () => {
				if (!name.trim()) throw new Error(t("请填写角色卡名称"));
				const res = await createWorkspaceApi({
					action: "blank",
					name: name.trim(),
					mode,
					description: desc,
					firstMes,
					switch: true,
				});
				apiGetCacheClear("/api/workspaces");
				bumpWatchPanels();
				onCardLibraryChanged?.();
				if (onWorkspaceSwitched) {
					onWorkspaceSwitched(res.workspace.id);
				} else {
					onCreated?.(`cards/${res.workspace.id}`);
					onOpenStudio?.(`cards/${res.workspace.id}`);
				}
			}, t("已新建空白工作区并切换"));

		return (
			<div
				className={`${standalone ? "" : "conn-editor-sub "}subpane-wrap`}
				data-standalone={standalone ? "1" : undefined}
			>
				{!standalone && (
					<div className="subpane-head">
						<button type="button" className="subpane-mobile-back" onClick={onClose} aria-label={t("返回")}>
							<IconChevronLeft size={16} />
						</button>
						<strong>{t("新建空白工作区")}</strong>
						<button type="button" className="icon-act" onClick={onClose} aria-label={t("关闭")}>
							<IconClose size={15} />
						</button>
					</div>
				)}
				<div className="v3-lib-wrap">
					<div className="field-hint">
						{t("直接创建一个可编辑的明文工作区；完善设定后随时可在工作区里打包归档回角色卡库。")}
					</div>
					<div className="ws-modal-field">
						<label>{t("角色名称")}</label>
						<input
							type="text"
							value={name}
							onChange={(e) => setName(e.target.value)}
							placeholder={t("例：林清霜")}
						/>
					</div>
					<div className="ws-modal-field">
						<label>{t("默认进入模式（随时可切换）")}</label>
						<select value={mode} onChange={(e) => setMode(e.target.value as "roleplay" | "agent")}>
							<option value="roleplay">{t("扮演模式（Roleplay）")}</option>
							<option value="agent">{t("写作/协作模式（Agent）")}</option>
						</select>
					</div>
					<div className="ws-modal-field">
						<label>{t("核心设定（可选）")}</label>
						<textarea rows={4} value={desc} onChange={(e) => setDesc(e.target.value)} />
					</div>
					<div className="ws-modal-field">
						<label>{t("开场白（可选）")}</label>
						<textarea rows={4} value={firstMes} onChange={(e) => setFirstMes(e.target.value)} />
					</div>
					<button
						type="button"
						className="drawer-btn spv2-modal-ok"
						disabled={busy || !name.trim()}
						onClick={() => void handleCreate()}
					>
						{t("创建工作区并进入表单视图")}
					</button>
				</div>
			</div>
		);
	}

	const handleToggleDiff = async (cpId: string) => {
		if (expandedDiffId === cpId) {
			setExpandedDiffId(null);
			return;
		}
		setExpandedDiffId(cpId);
		if (!histWsId || diffMap[cpId]) return;
		setDiffLoadingId(cpId);
		try {
			const r = await fetchWorkspaceHistoryDiff(histWsId, cpId, "all");
			setDiffMap((prev) => ({ ...prev, [cpId]: r.files ?? [] }));
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		} finally {
			setDiffLoadingId(null);
		}
	};

	const handleRestore = (cpId: string, scope: "card" | "story" | "all") =>
		run(async () => {
			if (!histWsId) return;
			await restoreWorkspaceHistoryApi(histWsId, cpId, { scope });
			const refreshed = await fetchWorkspaceHistory(histWsId);
			setCheckpoints(refreshed.checkpoints ?? []);
			bumpWatchPanels();
			onCardLibraryChanged?.();
		}, scope === "card" ? t("已仅恢复设定与界面（正文不受影响）") : scope === "story" ? t("已仅恢复正文章节") : t("已恢复全部工作区文件"));

	return (
		<div
			className={`${standalone ? "" : "conn-editor-sub "}subpane-wrap`}
			data-standalone={standalone ? "1" : undefined}
		>
			{!standalone && (
				<div className="subpane-head">
					<button type="button" className="subpane-mobile-back" onClick={onClose} aria-label={t("返回")}>
						<IconChevronLeft size={16} />
					</button>
					<strong>{t("工作区版本历史")}</strong>
					<button type="button" className="icon-act" onClick={onClose} aria-label={t("关闭")}>
						<IconClose size={15} />
					</button>
				</div>
			)}
			<div className="v3-lib-wrap">
				<div className="field-hint">
					{t("扮演、写作与手动编辑统一记录于此；支持分范围恢复，回滚设定与界面绝不误删正文。")}
				</div>
				{loadingHist && <div className="sp-empty">{t("读取检查点中…")}</div>}
				{!loadingHist && checkpoints.length === 0 && (
					<div className="sp-empty">{t("当前工作区尚无历史检查点。")}</div>
				)}
				{checkpoints.map((cp, idx) => (
					<div key={cp.id} className="v3-lib-card">
						<div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "center" }}>
							<strong style={{ fontSize: 12.5 }}>{cp.message || cp.id}</strong>
							<span className="v3-badge">{t("{n} 个文件", { n: cp.fileCount })}</span>
						</div>
						<div className="v3-lib-sub">
							<span>{fmtTime(cp.at)}</span>
							{cp.hasStoryChanges && <span className="v3-badge">{t("正文")}</span>}
							{cp.hasCardChanges && <span className="v3-badge">{t("设定与界面")}</span>}
						</div>
						<div className="v3-lib-actions">
							<button
								type="button"
								className={`ws-pill-btn ${expandedDiffId === cp.id ? "primary" : ""}`}
								disabled={diffLoadingId === cp.id}
								onClick={() => void handleToggleDiff(cp.id)}
							>
								{expandedDiffId === cp.id ? t("收起变更") : t("查看变更")}
							</button>
							{cp.hasStoryChanges && (
								<ConfirmButton
									className="ws-pill-btn"
									disabled={busy || idx === 0}
									confirmText={t("确认仅恢复正文")}
									onConfirm={() => handleRestore(cp.id, "story")}
								>
									{t("仅恢复正文")}
								</ConfirmButton>
							)}
							<ConfirmButton
								className="ws-pill-btn"
								disabled={busy || idx === 0}
								confirmText={t("确认仅回滚设定")}
								onConfirm={() => handleRestore(cp.id, "card")}
							>
								{t("仅恢复设定与界面")}
							</ConfirmButton>
							<ConfirmButton
								className="ws-pill-btn danger"
								disabled={busy || idx === 0}
								confirmText={t("确认恢复全部文件")}
								onConfirm={() => handleRestore(cp.id, "all")}
							>
								{t("恢复全部文件")}
							</ConfirmButton>
						</div>
						{expandedDiffId === cp.id && (
							<div className="v3-hist-diff-box">
								{diffLoadingId === cp.id ? (
									<div className="v3-empty-hint">{t("读取差异中…")}</div>
								) : (diffMap[cp.id]?.length ?? 0) === 0 ? (
									<div className="v3-empty-hint">{t("相比当前状态无文件差异。")}</div>
								) : (
									(diffMap[cp.id] ?? []).map((f) => (
										<div key={f.name} className="v3-hist-diff-file">
											<div className="v3-hist-diff-path">
												<span>{f.from ? `${f.from} → ${f.name}` : f.name}</span>
												<span className="v3-badge">
													{f.kind === "added"
														? t("新增")
														: f.kind === "removed"
															? t("删除")
															: f.kind === "renamed"
																? t("改名")
																: t("修改")}
												</span>
											</div>
											{f.binary ? (
												<div className="v3-empty-hint">{t("（二进制文件变更）")}</div>
											) : (
												<pre className="v3-hist-diff-pre">
													{f.hunks
														.slice(0, 80)
														.map((h) =>
															h.kind === "add"
																? `+ ${h.text}`
																: h.kind === "del"
																	? `- ${h.text}`
																	: h.kind === "gap"
																		? "…"
																		: `  ${h.text}`,
														)
														.join("\n")}
												</pre>
											)}
										</div>
									))
								)}
							</div>
						)}
					</div>
				))}
			</div>
		</div>
	);
}
