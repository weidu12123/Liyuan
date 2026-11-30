/**
 * 角色卡板块（360px 角色卡列表 → 右扩 420px 角色卡历史记录）：
 * - CardPanel：360px 角色卡汇总列表（复用真实 .up-list / .up-row-card 卡片规范；当前使用卡置顶高亮、搜索、排序、
 *   列表/网格切换、收藏、导入、新建、删除、显式「选择」切卡；点击任意卡片向右展开该卡历史记录，再点收起）；
 * - CardHistoryPane：420px 角色卡历史记录与新建会话界面（展示该卡全部扮演/写作项目与历史会话，支持一键新建扮演/写作项目、
 *   项目内新建会话、点击直进任意历史会话，顶部提供切卡与直达写卡平台入口）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	apiDelete,
	apiGet,
	apiGetCacheClear,
	apiPost,
	apiPostFile,
	fsCardChats,
	importCard,
	type CardLibItem,
	type CardResponse,
	type CardsResponse,
	type ExplorerChatEntry,
} from "../api.ts";
import {
	IconChevronDown,
	IconChevronLeft,
	IconChevronRight,
	IconClose,
	IconDownload,
	IconEdit,
	IconFolder,
	IconGrid,
	IconList,
	IconPlus,
	IconSearch,
	IconSessions,
	IconStar,
	IconTrash,
	IconUpload,
	IconUploads,
} from "./icons.tsx";
import {
	bumpWatchPanels,
	Field,
	PanelStatus,
	useAction,
	usePanelData,
	useWatchPanelsTick,
} from "./kit.tsx";
import { sortAssetItems, useAssetSort, type AssetSortMode } from "../assetSort.ts";
import { t } from "../i18n/index.ts";

export type CardEditTarget =
	| { kind: "history"; path: string }
	| { kind: "new" };

export function isSameCardTarget(a: CardEditTarget | null, b: CardEditTarget | null): boolean {
	if (!a || !b) return false;
	if (a.kind !== b.kind) return false;
	if (a.kind === "new") return true;
	return a.path === (b as { kind: "history"; path: string }).path;
}

type CardView = "grid" | "list";

const cardImgUrl = (path: string) => `/api/cards/image?path=${encodeURIComponent(path)}`;

function cardSealChar(name: string): string {
	const cleaned = (name || "").replace(/^[《「『【（(\[“"'·\s]+/, "");
	return (cleaned || name || "？").slice(0, 1);
}

function cardFolderFromPath(p: string): string | null {
	const clean = p.replace(/\\/g, "/").replace(/^\.\//, "");
	if (!clean.startsWith("cards/")) return null;
	return clean.slice("cards/".length).split("/")[0] || null;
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

/** 刚导入、尚未回答「是否挂载内嵌世界书」的卡路径 */
const LORE_PENDING_KEY = "liyuan.cards.lorePending";

function getLorePending(): Set<string> {
	try {
		const raw = JSON.parse(localStorage.getItem(LORE_PENDING_KEY) || "[]") as unknown;
		return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
	} catch {
		return new Set();
	}
}

function setLorePending(paths: Set<string>) {
	try {
		localStorage.setItem(LORE_PENDING_KEY, JSON.stringify([...paths]));
	} catch {
		/* ignore */
	}
}

function markLorePending(path: string) {
	const s = getLorePending();
	s.add(path);
	setLorePending(s);
}

function clearLorePending(path: string) {
	const s = getLorePending();
	if (!s.has(path)) return;
	s.delete(path);
	setLorePending(s);
}

function isLorePending(path: string) {
	return getLorePending().has(path);
}

interface LorePromptItem {
	cardName: string;
	cardPath: string;
	entryCount: number;
	isCurrent?: boolean;
}

interface LorePrompt {
	items: LorePromptItem[];
}

// ---------- 左侧 360px 角色卡汇总列表 ----------

function CardRowItem({
	c,
	current,
	viewing,
	view,
	busy,
	onOpenHistory,
	onOpenStudio,
	onFav,
	onDelete,
}: {
	c: CardLibItem;
	current: boolean;
	viewing: boolean;
	view: CardView;
	busy: boolean;
	onOpenHistory: (c: CardLibItem) => void;
	onOpenStudio: (c: CardLibItem) => void;
	onFav: (c: CardLibItem) => void;
	onDelete: (c: CardLibItem) => void;
}) {
	if (view === "grid") {
		return (
			<div
				className={`card-item card-item-grid ${current ? "current" : ""} ${viewing ? "viewing" : ""} ${c.fav ? "fav" : ""}`}
			>
				<button
					type="button"
					className="card-pick"
					disabled={busy}
					title={t("查看「{name}」历史记录", { name: c.name })}
					onClick={() => onOpenHistory(c)}
				>
					{c.isPng || c.hasCover ? (
						<img className="card-thumb" src={cardImgUrl(c.path)} alt={c.name} loading="lazy" />
					) : (
						<span className="card-thumb card-thumb-json">{cardSealChar(c.name)}</span>
					)}
					<span className="card-name" title={c.name}>
						{c.name}
					</span>
				</button>
				<button
					type="button"
					className={`card-fav ${c.fav ? "on" : ""}`}
					title={c.fav ? t("取消收藏") : t("收藏并置顶")}
					aria-label={c.fav ? t("取消收藏") : t("收藏")}
					onClick={(e) => {
						e.stopPropagation();
						onFav(c);
					}}
				>
					<IconStar size={14} filled={c.fav} />
				</button>
				<button
					type="button"
					className="card-grid-select-btn"
					disabled={busy}
					title={t("打开写卡平台")}
					onClick={(e) => {
						e.stopPropagation();
						onOpenStudio(c);
					}}
				>
					{t("详情")}
				</button>
				<button
					type="button"
					className="card-del"
					disabled={busy}
					title={t("删除角色卡「{name}」", { name: c.name })}
					aria-label={t("删除「{name}」", { name: c.name })}
					onClick={(e) => {
						e.stopPropagation();
						onDelete(c);
					}}
				>
					<IconTrash size={13} />
				</button>
			</div>
		);
	}

	const subtitle =
		c.tags.length > 0
			? c.tags.slice(0, 3).join(" · ")
			: c.isPng || c.hasCover
				? "PNG"
				: "JSON";

	return (
		<div
			className={`up-row-card card-lib-row ${current ? "active" : ""} ${viewing ? "editing" : ""}`}
			role="button"
			tabIndex={0}
			onClick={() => onOpenHistory(c)}
			onKeyDown={(e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onOpenHistory(c);
				}
			}}
		>
			{c.isPng || c.hasCover ? (
				<img className="card-row-thumb" src={cardImgUrl(c.path)} alt="" loading="lazy" />
			) : (
				<span className="card-row-thumb card-row-seal">{cardSealChar(c.name)}</span>
			)}
			<div className="up-row-meta">
				<div className="up-row-head">
					<span className="up-row-name" title={c.name}>
						{c.name}
					</span>
					{current && <span className="up-badge up-badge-accent">{t("当前使用")}</span>}
				</div>
				<span className="up-row-bio" title={c.path}>
					{subtitle}
				</span>
			</div>
			<div className="up-row-acts" onClick={(e) => e.stopPropagation()}>
				<button
					type="button"
					className={`card-fav-inline ${c.fav ? "on" : ""}`}
					title={c.fav ? t("取消收藏") : t("收藏并置顶")}
					aria-label={c.fav ? t("取消收藏") : t("收藏")}
					onClick={() => onFav(c)}
				>
					<IconStar size={13} filled={c.fav} />
				</button>
				<button
					type="button"
					className="up-pick-btn"
					disabled={busy}
					title={t("打开写卡平台")}
					onClick={() => onOpenStudio(c)}
				>
					{t("详情")}
				</button>
				<button
					type="button"
					className="rc-mini-icon rc-mini-del"
					disabled={busy}
					title={t("删除角色卡")}
					aria-label={t("删除角色卡")}
					onClick={() => onDelete(c)}
				>
					<IconTrash size={11.5} />
				</button>
			</div>
		</div>
	);
}

export function CardPanel({
	toast,
	editorTarget = null,
	onOpenEditor,
	onOpenStudio,
	onGoHome,
	onCardLibraryChanged,
}: {
	toast: (level: "info" | "warning" | "error", text: string) => void;
	editorTarget?: CardEditTarget | null;
	onOpenEditor?: (target: CardEditTarget | null) => void;
	onOpenStudio?: (cardPath: string) => void;
	onGoHome?: () => void;
	onCardLibraryChanged?: () => void;
}) {
	const lib = usePanelData(() => apiGet<CardsResponse>("/api/cards"), {
		cacheKey: "/api/cards",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);
	const [lorePrompt, setLorePrompt] = useState<LorePrompt | null>(null);
	const [importLore, setImportLore] = useState(true);
	const [deletePrompt, setDeletePrompt] = useState<CardLibItem | null>(null);
	const [delLore, setDelLore] = useState(false);
	const [delData, setDelData] = useState(false);

	const [query, setQuery] = useState("");
	const [assetSort, setAssetSort] = useAssetSort();
	const [view, setView] = useState<CardView>(() => {
		try {
			return localStorage.getItem("liyuan.cards.view") === "grid" ? "grid" : "list";
		} catch {
			return "list";
		}
	});
	const fileRef = useRef<HTMLInputElement>(null);
	const [importing, setImporting] = useState(false);
	const [pathInput, setPathInput] = useState("");

	const openLorePrompt = (items: LorePromptItem[]) => {
		setImportLore(true);
		setLorePrompt({ items });
	};

	const setViewP = (v: CardView) => {
		setView(v);
		try {
			localStorage.setItem("liyuan.cards.view", v);
		} catch {
			/* ignore */
		}
	};

	const effectiveCurrent = lib.data?.current ?? null;
	const viewingPath = editorTarget?.kind === "history" ? editorTarget.path : null;

	const shown = useMemo(() => {
		const q = query.trim().toLowerCase();
		const list = (lib.data?.cards ?? []).filter(
			(c) => !q || c.name.toLowerCase().includes(q) || c.tags.some((tg) => tg.toLowerCase().includes(q)),
		);
		return sortAssetItems(list, assetSort, {
			isActive: (c) => c.path === effectiveCurrent,
			isFav: (c) => c.fav,
			lastUsedAt: (c) => c.lastUsedAt ?? 0,
			mtimeMs: (c) => c.mtimeMs,
			name: (c) => c.name,
		});
	}, [lib.data, effectiveCurrent, query, assetSort]);

	const toggleHistory = (c: CardLibItem) => {
		const target: CardEditTarget = { kind: "history", path: c.path };
		if (isSameCardTarget(editorTarget, target)) {
			onOpenEditor?.(null);
		} else {
			onOpenEditor?.(target);
		}
	};

	const switchByPath = (p: string) =>
		run(async () => {
			const r = await apiPost<{ name: string; path: string; embeddedLoreCount: number }>("/api/card/switch", {
				card: p,
				switchSession: true,
			});
			apiGetCacheClear("/api/cards");
			apiGetCacheClear("/api/card");
			lib.reload();
			bumpWatchPanels();
			onCardLibraryChanged?.();
			const finalPath = r.path ?? p;
			onOpenEditor?.({ kind: "history", path: finalPath });
			if (r.embeddedLoreCount > 0 && isLorePending(finalPath)) {
				openLorePrompt([
					{ cardName: r.name, cardPath: finalPath, entryCount: r.embeddedLoreCount, isCurrent: true },
				]);
			}
		});

	const fav = (c: CardLibItem) =>
		run(async () => {
			await apiPost("/api/cards/fav", { path: c.path, fav: !c.fav });
			apiGetCacheClear("/api/cards");
			lib.reload();
			bumpWatchPanels();
		});

	const askDelete = (c: CardLibItem) => {
		setDelLore(false);
		setDelData(false);
		setDeletePrompt(c);
	};

	const confirmDelete = () =>
		run(async () => {
			if (!deletePrompt) return;
			const c = deletePrompt;
			const wasCurrent = c.path === effectiveCurrent;
			const qs = `path=${encodeURIComponent(c.path)}${delLore ? "&lore=1" : ""}${delData ? "&data=1" : ""}`;
			await apiDelete<{ ok: boolean; switchedTo: string | null }>(`/api/cards?${qs}`);
			setDeletePrompt(null);
			clearLorePending(c.path);
			if (viewingPath === c.path) onOpenEditor?.(null);
			apiGetCacheClear("/api/cards");
			apiGetCacheClear("/api/card");
			lib.reload();
			bumpWatchPanels();
			onCardLibraryChanged?.();
			if (wasCurrent) onGoHome?.();
		}, delData ? t("已删除「{name}」", { name: deletePrompt?.name ?? "" }) : t("已删除「{name}」（数据保留，重新导入可续玩）", { name: deletePrompt?.name ?? "" }));

	const skipLoreImport = () => {
		if (lorePrompt) {
			for (const it of lorePrompt.items) clearLorePending(it.cardPath);
		}
		setLorePrompt(null);
	};

	const confirmLoreImport = (mountCurrent: boolean) =>
		run(async () => {
			if (!lorePrompt || lorePrompt.items.length === 0) return;
			const items = lorePrompt.items;
			// 与弹窗按钮文案一致：优先挂当前卡，否则挂多卡列表中最后一张（即按钮点名挂载的那张）
			const mountTargetPath = items.find((it) => it.isCurrent)?.cardPath ?? items[items.length - 1]?.cardPath;
			const r = await apiPost<{
				ok: true;
				results?: Array<{ path: string; entryCount: number; name: string; mounted: boolean }>;
			}>("/api/card/import-embedded-lore", {
				cards: items.map((it) => ({
					card: it.cardPath,
					mount: mountCurrent && it.cardPath === mountTargetPath,
				})),
			});
			for (const it of items) clearLorePending(it.cardPath);
			setLorePrompt(null);
			bumpWatchPanels();
			const mountedItem = r.results?.find((x) => x.mounted);
			if (mountedItem?.path) {
				try {
					sessionStorage.setItem("liyuan.lore.focus", mountedItem.path);
				} catch {
					/* ignore */
				}
			}
		}, mountCurrent ? t("配套世界书已导入并加入挂载") : t("配套世界书已导入（未挂载）"));

	const doImport = async (files: FileList | File[]) => {
		setImporting(true);
		try {
			let last: { name: string; path: string; embeddedLoreCount: number } | null = null;
			const withLore: LorePromptItem[] = [];
			for (const f of Array.from(files)) {
				try {
					const r = await importCard(f);
					toast("info", t("已导入「{name}」", { name: r.name }));
					if ((r.embeddedLoreCount ?? 0) > 0) {
						markLorePending(r.path);
						withLore.push({
							cardName: r.name,
							cardPath: r.path,
							entryCount: r.embeddedLoreCount!,
						});
					}
					last = {
						name: r.name,
						path: r.path,
						embeddedLoreCount: r.embeddedLoreCount ?? 0,
					};
				} catch (e) {
					toast("error", t("「{name}」导入失败：{err}", { name: f.name, err: e instanceof Error ? e.message : String(e) }));
				}
			}
			apiGetCacheClear("/api/cards");
			lib.reload();
			bumpWatchPanels();
			onCardLibraryChanged?.();
			if (last) {
				onOpenEditor?.({ kind: "history", path: last.path });
				if (withLore.length > 0) {
					openLorePrompt(
						withLore.map((it) => ({
							...it,
							isCurrent: it.cardPath === effectiveCurrent,
						})),
					);
				}
			}
		} finally {
			setImporting(false);
			if (fileRef.current) fileRef.current.value = "";
		}
	};

	const loreModal = lorePrompt && lorePrompt.items.length > 0 && (() => {
		const items = lorePrompt.items;
		const totalEntries = items.reduce((sum, it) => sum + it.entryCount, 0);
		const currentItem = items.find((it) => it.isCurrent) ?? items[items.length - 1];

		return (
			<div className="card-lore-modal" role="dialog" aria-modal="true" aria-labelledby="card-lore-title">
				<div className="card-lore-dialog">
					<button
						type="button"
						className="icon-btn card-lore-x"
						title={t("关闭")}
						aria-label={t("关闭")}
						onClick={skipLoreImport}
					>
						<IconClose size={18} />
					</button>
					<h3 id="card-lore-title">{t("配套世界书")}</h3>
					{items.length === 1 ? (
						<p>
							{t("角色卡「{name}」打包了配套世界书 {n} 条。", { name: items[0].cardName, n: items[0].entryCount })}
							<br />
							{t("世界书导入后可在世界书面板管理，也可随时挂载到对话。")}
						</p>
					) : (
						<p>
							{t("本次导入有 {cards} 张角色卡包含配套世界书（共 {entries} 条）：", { cards: items.length, entries: totalEntries })}
							<br />
							<span style={{ fontSize: "12.5px", color: "var(--text-soft)" }}>
								{items.map((it) => t("「{name}」（{n} 条）", { name: it.cardName, n: it.entryCount })).join(t("、"))}
							</span>
						</p>
					)}

					<label className="card-del-opt" style={{ margin: "14px 0 16px" }}>
						<input
							type="checkbox"
							checked={importLore}
							onChange={(e) => setImportLore(e.target.checked)}
						/>
						<span>{items.length > 1 ? t("导入配套世界书（{books} 本，共 {entries} 条）", { books: items.length, entries: totalEntries }) : t("导入配套世界书")}</span>
					</label>

					<div className="panel-row card-lore-actions">
						{importLore ? (
							<>
								<button
									type="button"
									className="drawer-btn save-btn"
									disabled={busy}
									onClick={() => void confirmLoreImport(true)}
								>
									{items.length > 1
										? t("全部导入，并挂载「{name}」", { name: currentItem.cardName })
										: t("导入并挂载")}
								</button>
								<button
									type="button"
									className="drawer-btn"
									disabled={busy}
									onClick={() => void confirmLoreImport(false)}
								>
									{t("导入但暂不挂载")}
								</button>
							</>
						) : (
							<button
								type="button"
								className="drawer-btn"
								disabled={busy}
								onClick={skipLoreImport}
							>
								{t("不导入世界书")}
							</button>
						)}
					</div>
				</div>
			</div>
		);
	})();

	const deleteModal = deletePrompt && (
		<div className="card-lore-modal" role="dialog" aria-modal="true" aria-labelledby="card-del-title">
			<div className="card-lore-dialog">
				<button
					type="button"
					className="icon-btn card-lore-x"
					title={t("取消")}
					aria-label={t("关闭")}
					onClick={() => setDeletePrompt(null)}
				>
					<IconClose size={18} />
				</button>
				<h3 id="card-del-title">{t("删除角色卡「{name}」？", { name: deletePrompt.name })}</h3>
				<p>
					{deletePrompt.path === effectiveCurrent
						? t("卡片文件将从卡库移除；这是当前对话中的卡，删除后将回到主页。")
						: t("卡片文件将从卡库移除。")}
				</p>
				<label className="card-del-opt">
					<input type="checkbox" checked={delLore} onChange={(e) => setDelLore(e.target.checked)} />
					{t("同时删除配套世界书（以这张卡命名导入的书）")}
				</label>
				<label className="card-del-opt">
					<input type="checkbox" checked={delData} onChange={(e) => setDelData(e.target.checked)} />
					{t("同时删除相关数据（该卡全部会话记录与补充设定）")}
				</label>
				<p className="field-hint">{t("不勾「相关数据」时数据保留在本机：日后重新导入同一张卡，会话与设定无缝衔接。")}</p>
				<div className="panel-row card-lore-actions">
					<button type="button" className="drawer-btn save-btn" disabled={busy} onClick={() => void confirmDelete()}>
						{t("删除")}
					</button>
					<button type="button" className="drawer-btn" disabled={busy} onClick={() => setDeletePrompt(null)}>
						{t("取消")}
					</button>
				</div>
			</div>
		</div>
	);

	return (
		<div
			className="panel-body rc-panel-body up-list-pane"
			onDragOver={(e) => e.preventDefault()}
			onDrop={(e) => {
				e.preventDefault();
				if (e.dataTransfer.files.length > 0) void doImport(e.dataTransfer.files);
			}}
		>
			{loreModal}
			{deleteModal}
			<PanelStatus loading={lib.loading} error={lib.error} hasData={!!lib.data} />
			{lib.data && (
				<>
					<div className="up-shelf-head">
						<span className="up-shelf-title">{t("角色卡（{n}）", { n: lib.data.cards.length })}</span>
						<span className="card-shelf-acts">
							<button
								type="button"
								className="rc-btn"
								disabled={importing}
								onClick={() => fileRef.current?.click()}
							>
								<IconUploads size={12} />
								<span>{importing ? t("导入中…") : t("导入卡")}</span>
							</button>
							<button
								type="button"
								className={`rc-btn rc-btn-primary ${editorTarget?.kind === "new" ? "active" : ""}`}
								onClick={() => onOpenEditor?.(editorTarget?.kind === "new" ? null : { kind: "new" })}
							>
								<IconPlus size={12} />
								<span>{t("新建卡")}</span>
							</button>
						</span>
						<input
							ref={fileRef}
							type="file"
							accept=".png,.json"
							multiple
							hidden
							onChange={(e) => {
								if (e.target.files?.length) void doImport(e.target.files);
							}}
						/>
					</div>

					<div className="up-search-box up-search-box-full">
						<IconSearch size={13} />
						<input
							className="up-search-input"
							placeholder={t("搜索卡名 / 标签…")}
							value={query}
							onChange={(e) => setQuery(e.target.value)}
						/>
					</div>

					<div className="card-list-toolbar">
						<select
							className="panel-search card-sort-select"
							value={assetSort}
							onChange={(e) => {
								const next = e.target.value as AssetSortMode;
								void setAssetSort(next).catch((err) =>
									toast("error", err instanceof Error ? err.message : String(err)),
								);
							}}
							aria-label={t("排序方式")}
						>
							<option value="recent-used">{t("最近使用")}</option>
							<option value="recent-modified">{t("最近修改")}</option>
							<option value="name">{t("按名称")}</option>
						</select>
						<button
							type="button"
							className="rc-btn"
							title={view === "grid" ? t("切换到列表视图") : t("切换到网格视图")}
							aria-label={t("切换视图")}
							onClick={() => setViewP(view === "grid" ? "list" : "grid")}
						>
							{view === "grid" ? <IconList size={13.5} /> : <IconGrid size={13.5} />}
						</button>
					</div>

					{shown.length === 0 ? (
						<div className="up-empty-state">{t("没有匹配的卡。把 PNG/JSON 角色卡拖进面板即可导入。")}</div>
					) : (
						<div className={view === "grid" ? "card-grid" : "up-list"}>
							{shown.map((c) => (
								<CardRowItem
									key={c.path}
									c={c}
									current={c.path === effectiveCurrent}
									viewing={viewingPath === c.path}
									view={view}
									busy={busy}
									onOpenHistory={toggleHistory}
									onOpenStudio={(item) => onOpenStudio?.(item.path)}
									onFav={fav}
									onDelete={askDelete}
								/>
							))}
						</div>
					)}

					<div className="field-hint">{t("点击角色卡查看历史记录与新建会话，点「详情」打开写卡平台。")}</div>

					<details className="legacy-group">
						<summary>{t("按路径换卡（卡库扫不到的位置）")}</summary>
						<Field label={t("角色卡路径（.png / .json，相对 app/ 或绝对路径）")}>
							<input
								className="panel-search"
								placeholder="assets/cards/xxx.png"
								value={pathInput}
								onChange={(e) => setPathInput(e.target.value)}
							/>
						</Field>
						<button
							type="button"
							className="drawer-btn"
							disabled={busy || !pathInput.trim()}
							onClick={() => {
								void switchByPath(pathInput.trim());
								setPathInput("");
							}}
						>
							{t("切换角色卡")}
						</button>
					</details>
				</>
			)}
		</div>
	);
}

// ---------- 右侧 420px 角色卡历史记录 / 新建角色卡 ----------

export function CardHistoryPane({
	target,
	standalone = false,
	currentSessionPath = null,
	onClose,
	onCreated,
	onOpenStudio,
	onSwitchCard,
	onEnterChat,
	onOpenSession,
	onNewProject,
	onNewSessionInChat,
	onCardLibraryChanged,
	toast,
}: {
	target: CardEditTarget;
	standalone?: boolean;
	currentSessionPath?: string | null;
	onClose: () => void;
	onCreated?: (cardPath: string) => void;
	onOpenStudio: (cardPath: string) => void;
	onSwitchCard?: (cardPath: string) => Promise<void> | void;
	onEnterChat?: () => void;
	onOpenSession: (sessionPath: string, cardPath?: string) => Promise<void> | void;
	onNewProject: (mode: "rp" | "agent", cardPath?: string) => Promise<void> | void;
	onNewSessionInChat: (chatId: string, cardPath?: string) => Promise<void> | void;
	onCardLibraryChanged?: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const panelTick = useWatchPanelsTick();
	const { busy, run } = useAction(toast);
	const isNew = target.kind === "new";
	const cardPath = target.kind === "history" ? target.path : null;

	// 新建卡表单
	const [newCardName, setNewCardName] = useState("");
	const [newFirstMes, setNewFirstMes] = useState("");
	const [newDesc, setNewDesc] = useState("");
	const [importing, setImporting] = useState(false);
	const importRef = useRef<HTMLInputElement>(null);
	const chatZipInputRef = useRef<HTMLInputElement>(null);
	const canCreateCard = newCardName.trim().length > 0 && newFirstMes.trim().length > 0;

	// 卡元数据
	const lib = usePanelData(() => apiGet<CardsResponse>("/api/cards"), {
		cacheKey: "/api/cards",
		watchAgent: true,
	});
	const cardUrl = cardPath ? `/api/card?path=${encodeURIComponent(cardPath)}` : null;
	const cardMeta = usePanelData(
		() => (cardUrl ? apiGet<CardResponse>(cardUrl) : Promise.resolve(null as unknown as CardResponse)),
		{ cacheKey: cardUrl ?? "__card_new__", watchAgent: true },
	);
	const libItem = useMemo(
		() => (cardPath ? lib.data?.cards.find((c) => c.path === cardPath) : undefined),
		[lib.data, cardPath],
	);
	const isCurrent = Boolean(cardPath && (cardMeta.data?.isCurrent ?? lib.data?.current === cardPath));

	// 历史记录扫描（跨卡免切换）
	const folder = cardPath ? cardFolderFromPath(cardPath) : null;
	const [chatsLoading, setChatsLoading] = useState(false);
	const [cardChats, setCardChats] = useState<{
		rpChats: ExplorerChatEntry[];
		agentChats: ExplorerChatEntry[];
	} | null>(null);
	const [modeFilter, setModeFilter] = useState<"all" | "rp" | "agent">("all");
	const [sessQuery, setSessQuery] = useState("");
	const [collapsedProj, setCollapsedProj] = useState<Record<string, boolean>>({});

	const loadCardChats = useCallback(async () => {
		if (!folder) {
			setCardChats(null);
			return;
		}
		setChatsLoading(true);
		try {
			apiGetCacheClear(`/api/fs/card-chats?card=${encodeURIComponent(folder)}`);
			const r = await fsCardChats(folder);
			setCardChats({ rpChats: r.rpChats, agentChats: r.agentChats });
		} catch {
			setCardChats({ rpChats: [], agentChats: [] });
		} finally {
			setChatsLoading(false);
		}
	}, [folder]);

	useEffect(() => {
		setModeFilter("all");
		setSessQuery("");
		setCollapsedProj({});
	}, [cardPath]);

	useEffect(() => {
		if (!isNew && folder) void loadCardChats();
		else setCardChats(null);
	}, [isNew, folder, panelTick, loadCardChats]);

	const counts = useMemo(() => {
		const rp = (cardChats?.rpChats ?? []).reduce((acc, c) => acc + c.sessions.length, 0);
		const agent = (cardChats?.agentChats ?? []).reduce((acc, c) => acc + c.sessions.length, 0);
		return { rp, agent, total: rp + agent };
	}, [cardChats]);

	const filterProjects = useCallback(
		(list: ExplorerChatEntry[]) => {
			const q = sessQuery.trim().toLowerCase();
			if (!q) return list;
			return list
				.map((proj) => {
					const projHit = proj.name.toLowerCase().includes(q);
					const matchedSessions = projHit
						? proj.sessions
						: proj.sessions.filter(
								(s) =>
									(s.name || "").toLowerCase().includes(q) ||
									(s.firstMessage || "").toLowerCase().includes(q),
							);
					if (!projHit && matchedSessions.length === 0) return null;
					return { ...proj, sessions: matchedSessions };
				})
				.filter((x): x is ExplorerChatEntry => x !== null);
		},
		[sessQuery],
	);

	const filteredRp = useMemo(() => filterProjects(cardChats?.rpChats ?? []), [cardChats, filterProjects]);
	const filteredAgent = useMemo(() => filterProjects(cardChats?.agentChats ?? []), [cardChats, filterProjects]);

	const doCreateCard = () =>
		run(async () => {
			const name = newCardName.trim();
			const firstMes = newFirstMes.trim();
			if (!name) throw new Error(t("请先填卡名"));
			if (!firstMes) throw new Error(t("请写开场白——新会话的首条消息"));
			const made = await apiPost<{ name: string; path: string }>("/api/cards", {
				name,
				firstMes,
				...(newDesc.trim() ? { description: newDesc.trim() } : {}),
			});
			setNewCardName("");
			setNewFirstMes("");
			setNewDesc("");
			apiGetCacheClear("/api/cards");
			bumpWatchPanels();
			onCardLibraryChanged?.();
			toast("info", t("已创建角色卡「{name}」", { name: made.name }));
			onCreated?.(made.path);
		});

	const doQuickImport = async (files: FileList | File[]) => {
		setImporting(true);
		try {
			let lastPath: string | null = null;
			const withLore: Array<{ card: string; name: string; count: number }> = [];
			for (const f of Array.from(files)) {
				try {
					const r = await importCard(f);
					toast("info", t("已导入「{name}」", { name: r.name }));
					if ((r.embeddedLoreCount ?? 0) > 0) {
						withLore.push({ card: r.path, name: r.name, count: r.embeddedLoreCount! });
					}
					lastPath = r.path;
				} catch (e) {
					toast("error", t("「{name}」导入失败：{err}", { name: f.name, err: e instanceof Error ? e.message : String(e) }));
				}
			}
			if (withLore.length > 0) {
				const summary = withLore.map((x) => t("{name}（{n} 条）", { name: x.name, n: x.count })).join(" / ");
				const ok = window.confirm(
					t("检测到角色卡自带配套世界书：{summary}。\n是否立即导入到世界书库？", { summary }),
				);
				if (ok) {
					try {
						await apiPost("/api/card/import-embedded-lore", {
							cards: withLore.map((x) => ({ card: x.card, mount: false })),
						});
						toast("info", t("配套世界书已导入（未挂载）"));
					} catch (e) {
						toast("error", e instanceof Error ? e.message : String(e));
					}
				}
			}
			apiGetCacheClear("/api/cards");
			bumpWatchPanels();
			onCardLibraryChanged?.();
			if (lastPath) onCreated?.(lastPath);
		} finally {
			setImporting(false);
			if (importRef.current) importRef.current.value = "";
		}
	};

	const renderProjectGroup = (mode: "rp" | "agent", list: ExplorerChatEntry[]) => {
		const title = mode === "agent" ? t("写作对话") : t("扮演对话");
		const totalInGroup = list.reduce((acc, c) => acc + c.sessions.length, 0);
		return (
			<div className="ch-group">
				<div className="ch-group-head">
					<span className="ch-group-title">
						<IconSessions size={13.5} />
						<span>{title}</span>
						<span className="ch-count-pill">{totalInGroup}</span>
					</span>
					<button
						type="button"
						className="rc-btn ch-group-new"
						disabled={busy}
						onClick={() => cardPath && void onNewProject(mode, cardPath)}
					>
						<IconPlus size={11.5} />
						<span>{mode === "agent" ? t("新建写作") : t("新建扮演")}</span>
					</button>
				</div>
				{list.length === 0 ? (
					<div className="ch-group-empty">
						{sessQuery.trim() ? t("没有匹配的历史会话") : t("暂无记录，点击上方按钮新建")}
					</div>
				) : (
					<div className="ch-proj-list">
						{list.map((proj) => {
							const collapsed = Boolean(collapsedProj[proj.id]);
							return (
								<div key={proj.id} className="ch-proj-card">
									<div
										className="ch-proj-head"
										role="button"
										tabIndex={0}
										onClick={() =>
											setCollapsedProj((prev) => ({ ...prev, [proj.id]: !prev[proj.id] }))
										}
										onKeyDown={(e) => {
											if (e.key === "Enter" || e.key === " ") {
												e.preventDefault();
												setCollapsedProj((prev) => ({ ...prev, [proj.id]: !prev[proj.id] }));
											}
										}}
									>
										<span className="ch-proj-chev">
											{collapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
										</span>
										<IconFolder size={13} className="ch-proj-ico" />
										<span className="ch-proj-name" title={proj.name}>
											{proj.name}
										</span>
										<span className="ch-count-pill">{proj.sessions.length}</span>
										{folder && (
											<a
												className="story-icon-btn ch-proj-exp"
												href={`/api/chats/export?chatId=${encodeURIComponent(proj.id)}&card=${encodeURIComponent(folder)}`}
												download
												title={t("导出此项目 (.zip)")}
												onClick={(e) => e.stopPropagation()}
											>
												<IconDownload size={12} />
											</a>
										)}
										<button
											type="button"
											className="up-pick-btn ch-proj-add"
											disabled={busy}
											title={t("在此项目新建会话")}
											onClick={(e) => {
												e.stopPropagation();
												if (cardPath) void onNewSessionInChat(proj.id, cardPath);
											}}
										>
											{t("＋ 新会话")}
										</button>
									</div>
									{!collapsed && (
										<div className="ch-sess-list">
											{proj.sessions.length === 0 ? (
												<div className="ch-group-empty">{t("暂无会话")}</div>
											) : (
												proj.sessions.map((s) => {
													const isCurSess = currentSessionPath === s.path;
													const titleText = s.name || s.firstMessage || t("新会话");
													return (
														<button
															key={s.path}
															type="button"
															className={`ch-sess-row ${isCurSess ? "active" : ""}`}
															onClick={() =>
																void onOpenSession(s.path, isCurrent ? undefined : cardPath ?? undefined)
															}
															title={titleText}
														>
															<span className={`fe-sess-dot ${isCurSess ? "on" : ""}`} />
															<span className="ch-sess-title">{titleText}</span>
															{isCurSess && <span className="up-badge up-badge-accent">{t("当前")}</span>}
															{s.modified > 0 && (
																<span className="ch-sess-time">{timeAgoShort(s.modified)}</span>
															)}
														</button>
													);
												})
											)}
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}
			</div>
		);
	};

	const cardName = cardMeta.data?.name || libItem?.name || t("角色卡历史记录");
	const headerTitle = isNew ? t("新建角色卡") : cardName;
	const briefDesc = (cardMeta.data?.description || "").trim();

	const content = (
		<div className="panel-body rc-panel-body up-editor-body">
			{isNew ? (
				<div className="up-create-form">
					<Field label={t("卡名")} hint={t("也是文件名；建完不会自动切换当前对话")}>
						<input
							className="panel-search"
							autoFocus
							value={newCardName}
							placeholder={t("例：青梧")}
							onChange={(e) => setNewCardName(e.target.value)}
						/>
					</Field>
					<Field label={t("开场白")} hint={t("必填——新会话的首条消息，没有它开不了场")}>
						<textarea
							className="panel-search ta"
							rows={5}
							value={newFirstMes}
							placeholder={t("她抬头看了你一眼，把茶碗往你那边推了推。")}
							onChange={(e) => setNewFirstMes(e.target.value)}
						/>
					</Field>
					<Field label={t("描述（选填）")} hint={t("其余设定建完后可在写卡平台继续完善")}>
						<textarea
							className="panel-search ta"
							rows={4}
							value={newDesc}
							placeholder={t("外貌、身份、背景…")}
							onChange={(e) => setNewDesc(e.target.value)}
						/>
					</Field>
					<div className="panel-row" style={{ gap: 8 }}>
						<button
							type="button"
							className="rc-btn rc-btn-primary"
							disabled={busy || !canCreateCard}
							onClick={() => void doCreateCard()}
						>
							{t("创建角色卡")}
						</button>
						<button
							type="button"
							className="rc-btn"
							disabled={importing}
							onClick={() => importRef.current?.click()}
						>
							<IconUploads size={12} />
							<span>{importing ? t("导入中…") : t("直接导入 PNG / JSON")}</span>
						</button>
						<input
							ref={importRef}
							type="file"
							accept=".png,.json"
							multiple
							hidden
							onChange={(e) => {
								if (e.target.files?.length) void doQuickImport(e.target.files);
							}}
						/>
					</div>
				</div>
			) : (
				cardPath && (
					<div className="ch-root">
						{/* 顶部精简角色卡头卡 */}
						<div className="ch-hero">
							{libItem?.isPng || libItem?.hasCover || cardMeta.data?.hasCover ? (
								<img className="ch-hero-cover" src={cardImgUrl(cardPath)} alt={cardName} />
							) : (
								<div className="ch-hero-cover ch-hero-seal">{cardSealChar(cardName)}</div>
							)}
							<div className="ch-hero-info">
								<div className="up-row-head">
									<span className="ch-hero-name" title={cardName}>{cardName}</span>
									{isCurrent && <span className="up-badge up-badge-accent">{t("当前使用")}</span>}
								</div>
								{briefDesc ? (
									<div className="ch-hero-desc" title={briefDesc}>{briefDesc}</div>
								) : (
									<div className="ch-hero-desc empty">{cardPath}</div>
								)}
								<div className="ch-hero-actions">
									{isCurrent ? (
										<button type="button" className="rc-btn" onClick={() => onEnterChat?.()}>
											<IconSessions size={12} />
											<span>{t("进入对话")}</span>
										</button>
									) : onSwitchCard ? (
										<button
											type="button"
											className="rc-btn rc-btn-primary"
											disabled={busy}
											onClick={() => void run(async () => { await onSwitchCard(cardPath); })}
										>
											<IconSessions size={12} />
											<span>{t("切换为此卡")}</span>
										</button>
									) : null}
									<button
										type="button"
										className="rc-btn"
										onClick={() => onOpenStudio(cardPath)}
										title={t("打开写卡平台（00–09 全板块编辑）")}
									>
										<IconEdit size={12} />
										<span>{t("写卡平台")}</span>
									</button>
									{folder && (
										<button
											type="button"
											className="rc-btn ch-import-zip-btn"
											disabled={busy}
											title={t("导入导出的梨园项目包 (.zip)")}
											onClick={() => chatZipInputRef.current?.click()}
										>
											<IconUpload size={12} />
											<span>{t("导入项目")}</span>
										</button>
									)}
								</div>
							</div>
						</div>

						{/* 主新建动作条 */}
						<div className="ch-new-bar">
							<input
								ref={chatZipInputRef}
								type="file"
								accept=".zip,application/zip"
								hidden
								onChange={(e) => {
									const f = e.target.files?.[0];
									e.target.value = "";
									if (!f || !folder) return;
									void run(async () => {
										const r = await apiPostFile<{ chatId: string; fileCount: number }>(
											`/api/chats/import?card=${encodeURIComponent(folder)}`,
											f,
										);
										await loadCardChats();
										onCardLibraryChanged?.();
										toast("info", t("已导入项目（{n} 个会话）", { n: r.fileCount }));
									});
								}}
							/>
							<button
								type="button"
								className="rc-btn rc-btn-primary ch-new-btn"
								disabled={busy}
								onClick={() => void onNewProject("rp", cardPath)}
							>
								<IconPlus size={13} />
								<span>{t("新建扮演对话")}</span>
							</button>
							<button
								type="button"
								className="rc-btn ch-new-btn"
								disabled={busy}
								onClick={() => void onNewProject("agent", cardPath)}
							>
								<IconPlus size={13} />
								<span>{t("新建写作对话")}</span>
							</button>
						</div>

						{/* 筛选与搜索 */}
						{folder && (
							<div className="ch-filter-row">
								<div className="ch-mode-pills" role="tablist" aria-label={t("历史记录筛选")}>
									<button
										type="button"
										role="tab"
										aria-selected={modeFilter === "all"}
										className={`ch-mode-pill ${modeFilter === "all" ? "active" : ""}`}
										onClick={() => setModeFilter("all")}
									>
										{t("全部")} ({counts.total})
									</button>
									<button
										type="button"
										role="tab"
										aria-selected={modeFilter === "rp"}
										className={`ch-mode-pill ${modeFilter === "rp" ? "active" : ""}`}
										onClick={() => setModeFilter("rp")}
									>
										{t("扮演")} ({counts.rp})
									</button>
									<button
										type="button"
										role="tab"
										aria-selected={modeFilter === "agent"}
										className={`ch-mode-pill ${modeFilter === "agent" ? "active" : ""}`}
										onClick={() => setModeFilter("agent")}
									>
										{t("写作")} ({counts.agent})
									</button>
								</div>
								{counts.total > 4 && (
									<div className="up-search-box up-search-box-full">
										<IconSearch size={13} />
										<input
											className="up-search-input"
											placeholder={t("搜索历史会话…")}
											value={sessQuery}
											onChange={(e) => setSessQuery(e.target.value)}
										/>
									</div>
								)}
							</div>
						)}

						{/* 历史记录主体 */}
						<div className="ch-body">
							{!folder ? (
								<div className="up-empty-state">
									{t("这张卡还没有建立过对话记录，点击上方按钮即可新建扮演或写作对话。")}
								</div>
							) : chatsLoading && !cardChats ? (
								<div className="up-empty-state">{t("读取中…")}</div>
							) : (
								<>
									{(modeFilter === "all" || modeFilter === "rp") && renderProjectGroup("rp", filteredRp)}
									{(modeFilter === "all" || modeFilter === "agent") && renderProjectGroup("agent", filteredAgent)}
								</>
							)}
						</div>
					</div>
				)
			)}
		</div>
	);

	if (standalone) return content;

	return (
		<aside className="rc-lore-picker conn-editor-sub" aria-label={headerTitle}>
			<div className="panel-head rc-lore-picker-head">
				<span className="panel-head-title">
					<button type="button" className="subpane-mobile-back" onClick={onClose} title={t("返回")} aria-label={t("返回")}>
						<IconChevronLeft size={16} />
					</button>
					<IconSessions size={15} />
					<span>{headerTitle}</span>
				</span>
				<span className="panel-head-actions">
					<button type="button" className="icon-btn" onClick={onClose} title={t("关闭")} aria-label={t("关闭")}>
						<IconClose size={15} />
					</button>
				</span>
			</div>
			{content}
		</aside>
	);
}
