/**
 * V3 共享世界书库（assets/lorebooks/）L2 紧凑目录 + L3 单书详情、分页阅读与母本编辑：
 *
 * - LorebookPanel（L2 360px）：
 *   1) 整栏拖放导入 .json 世界书（平时零占位），单行工具条（导入 JSON / 新建）；
 *   2) 搜索（书名 / 磁盘文件名 / 来源卡，修复 b.folder 缺失崩溃）+ 筛选胶囊（全部 / 明文 / JSON / 卡导入）+ 排序下拉；
 *   3) 紧凑列表行：同名重复书自动展示磁盘文件名加以区分，hover 提供快捷「拷入当前工作区」图标。
 *
 * - LorebookDetailPane（L3 420px，套统一 `conn-editor-sub` 壳层）：
 *   1) 完整书名、来源与路径概览 + 整本拷入 / 导出 ST JSON / JSON 一键转为明文目录 / 移入素材回收站；
 *   2) 灯态筛选（全部 / 常驻 / 触发 / 停用）+ 延迟搜索（防 1,700+ 条大书输入卡顿）+ 批量勾选拷入 + 目录书新建条目；
 *   3) 40 条渐进分页渲染，每条支持点击展开完整正文，目录书条目支持进入 `LoreEntryEditor` 编辑母本。
 */

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
	apiGetCacheClear,
	convertLibraryLorebookToDirApi,
	copyLibraryLorebookToWorkspaceApi,
	deleteLibraryLorebookApi,
	exportLibraryLorebookUrl,
	fetchLibraryLorebookEntries,
	fetchLibraryLorebooks,
	formatFsBytes,
	importLibraryLorebookApi,
	saveWorkspaceLoreEntry,
	type FsScope,
	type LibraryLoreBookItem,
	type WorkspaceLoreEntryDoc,
} from "../api.ts";
import { bumpWatchPanels, ConfirmButton, PanelStatus, useAction, usePanelData } from "./kit.tsx";
import { LoreEntryEditor } from "./LoreEntryEditor.tsx";
import {
	IconCheck,
	IconChevronLeft,
	IconChevronRight,
	IconClose,
	IconCopy,
	IconDownload,
	IconEdit,
	IconFolder,
	IconLorebook,
	IconPlus,
	IconSearch,
	IconTrash,
	IconUploads,
} from "./icons.tsx";
import { t } from "../i18n/index.ts";
import "./WorkspaceV3.css";

export type LoreEditTarget =
	| { kind: "book"; path: string; name?: string }
	| { kind: "new" };

type LoreLibFilter = "all" | "dir" | "json" | "card";
type LoreLibSort = "modified" | "entries" | "name" | "size";
type EntryLampFilter = "all" | "constant" | "trigger" | "off";

export function loreNameFromPath(path: string): string {
	return path.replace(/\\/g, "/").split("/").pop()?.replace(/\.json$/i, "") || path;
}

function sourceBadgeLabel(book: { isDir?: boolean; source?: string; sourceName?: string }): string {
	if (book.source === "card-import") {
		return book.sourceName ? t("来自卡导入 · {name}", { name: book.sourceName }) : t("来自卡导入");
	}
	if (book.source === "user") return t("共享库自建");
	return book.isDir ? t("明文目录") : t("ST JSON");
}

function sanitizeFileSlug(raw: string): string {
	return raw
		.trim()
		.replace(/[\\/:*?"<>|]+/g, "-")
		.replace(/\s+/g, "-")
		.slice(0, 48);
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

const LOREBOOK_LIB_SCOPE: FsScope = { kind: "library", lib: "lorebooks" };

// ============================================================================
// L2 世界书仓库目录（360px）
// ============================================================================

export function LorebookPanel({
	toast,
	editorTarget = null,
	onOpenEditor,
}: {
	toast: (level: "info" | "warning" | "error", text: string) => void;
	editorTarget?: LoreEditTarget | null;
	onOpenEditor?: (target: LoreEditTarget | null) => void;
}) {
	const lib = usePanelData(() => fetchLibraryLorebooks(), {
		cacheKey: "/api/library/lorebooks",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);
	const fileRef = useRef<HTMLInputElement>(null);
	const dragDepthRef = useRef(0);

	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState<LoreLibFilter>("all");
	const [sortBy, setSortBy] = useState<LoreLibSort>("modified");
	const [dragging, setDragging] = useState(false);

	const books = lib.data?.books ?? [];
	const viewingPath = editorTarget?.kind === "book" ? editorTarget.path : null;

	// 统计同名书，便于列表行自动露出磁盘文件名加以区分
	const dupNameSet = useMemo(() => {
		const map = new Map<string, number>();
		for (const b of books) map.set(b.name, (map.get(b.name) ?? 0) + 1);
		const dups = new Set<string>();
		for (const [k, n] of map) if (n > 1) dups.add(k);
		return dups;
	}, [books]);

	const counts = useMemo(() => {
		let dir = 0;
		let json = 0;
		let card = 0;
		for (const b of books) {
			if (b.isDir) dir += 1;
			else json += 1;
			if (b.source === "card-import") card += 1;
		}
		return { all: books.length, dir, json, card };
	}, [books]);

	const visibleBooks = useMemo(() => {
		const q = query.trim().toLowerCase();
		const list = books.filter((b) => {
			if (filter === "dir" && !b.isDir) return false;
			if (filter === "json" && b.isDir) return false;
			if (filter === "card" && b.source !== "card-import") return false;
			if (!q) return true;
			const diskName = b.folder || b.id || "";
			return (
				b.name.toLowerCase().includes(q) ||
				diskName.toLowerCase().includes(q) ||
				(b.sourceName ?? "").toLowerCase().includes(q)
			);
		});
		const sorted = list.slice();
		sorted.sort((a, b) => {
			if (sortBy === "entries") return b.entryCount - a.entryCount || a.name.localeCompare(b.name, "zh-Hans-CN");
			if (sortBy === "name") return a.name.localeCompare(b.name, "zh-Hans-CN");
			if (sortBy === "size") return (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0) || b.entryCount - a.entryCount;
			return b.modified - a.modified || a.name.localeCompare(b.name, "zh-Hans-CN");
		});
		return sorted;
	}, [books, query, filter, sortBy]);

	const refresh = () => {
		apiGetCacheClear("/api/library/lorebooks");
		apiGetCacheClear("/api/fs");
		lib.reload();
		bumpWatchPanels();
	};

	const handleImportFiles = async (files: FileList | File[]) => {
		const list = [...files].filter((f) => /\.json$/i.test(f.name));
		if (list.length === 0) {
			toast("warning", t("请选择 .json 格式的世界书文件"));
			return;
		}
		await run(async () => {
			let lastCreated: { path: string; name: string } | null = null;
			for (const f of list) {
				const text = await f.text();
				const res = await importLibraryLorebookApi(f.name, text);
				lastCreated = { path: `assets/lorebooks/${res.folder}`, name: res.name };
			}
			refresh();
			if (lastCreated) onOpenEditor?.({ kind: "book", path: lastCreated.path, name: lastCreated.name });
		}, t("已导入到共享世界书库"));
	};

	const handleCopyBook = (book: LibraryLoreBookItem) =>
		run(async () => {
			const res = await copyLibraryLorebookToWorkspaceApi({ bookPath: book.relPath });
			if (res.skippedDuplicate) {
				toast(
					"warning",
					t("本工作区已包含相同世界书「{name}」（lore/{folder}/），已跳过重复复制", {
						name: res.duplicateOf?.name || res.bookName,
						folder: res.duplicateOf?.folder || res.folder,
					}),
				);
				return;
			}
			apiGetCacheClear("/api/fs");
			apiGetCacheClear("/api/workspace");
			bumpWatchPanels();
			toast(
				"info",
				t("已复制到当前工作区 lore/{folder}/（共 {n} 条）", {
					folder: res.folder,
					n: res.entryCount,
				}),
			);
		});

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
				if (e.dataTransfer.files.length > 0) void handleImportFiles(e.dataTransfer.files);
			}}
		>
			{dragging && (
				<div className="v3-cardlib-drop-banner">
					<IconUploads size={14} />
					<span>{t("松开鼠标导入世界书（.json）")}</span>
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
					<IconUploads size={12.5} /> {t("导入 JSON")}
				</button>
				<button
					type="button"
					className={`ws-pill-btn ${editorTarget?.kind === "new" ? "primary-soft" : ""}`}
					disabled={busy}
					onClick={() => onOpenEditor?.({ kind: "new" })}
				>
					<IconPlus size={12.5} /> {t("新建世界书")}
				</button>
				<input
					ref={fileRef}
					type="file"
					accept=".json"
					multiple
					style={{ display: "none" }}
					onChange={(e) => {
						if (e.target.files && e.target.files.length > 0) void handleImportFiles(e.target.files);
						e.target.value = "";
					}}
				/>
			</div>

			{/* 搜索栏 */}
			<div className="up-search-bar v3-drawer-search">
				<IconSearch size={13} />
				<input
					type="search"
					value={query}
					onChange={(e) => setQuery(e.target.value)}
					placeholder={t("搜索共享世界书名称、文件名或来源卡…")}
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
						aria-selected={filter === "dir"}
						className={`v3-cardlib-pill ${filter === "dir" ? "active" : ""}`}
						onClick={() => setFilter("dir")}
					>
						{t("明文")} <em>{counts.dir}</em>
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={filter === "json"}
						className={`v3-cardlib-pill ${filter === "json" ? "active" : ""}`}
						onClick={() => setFilter("json")}
					>
						JSON <em>{counts.json}</em>
					</button>
					{counts.card > 0 && (
						<button
							type="button"
							role="tab"
							aria-selected={filter === "card"}
							className={`v3-cardlib-pill ${filter === "card" ? "active" : ""}`}
							onClick={() => setFilter("card")}
						>
							{t("卡导入")} <em>{counts.card}</em>
						</button>
					)}
				</div>
				<select
					className="v3-cardlib-sort"
					aria-label={t("排序方式")}
					value={sortBy}
					onChange={(e) => setSortBy(e.target.value as LoreLibSort)}
				>
					<option value="modified">{t("最近修改")}</option>
					<option value="entries">{t("条目数")}</option>
					<option value="name">{t("按名称")}</option>
					<option value="size">{t("文件大小")}</option>
				</select>
			</div>

			<div className="v3-drawer-scroll v3-cardlib-scroll">
				<PanelStatus loading={lib.loading} error={lib.error} hasData={!!lib.data} />

				{lib.data && visibleBooks.length === 0 && (
					<div className="sp-empty">
						{books.length === 0
							? t("共享世界书库还是空的，导入一张带世界书的角色卡或拖入 ST 世界书 JSON 即可。")
							: t("没有匹配的共享世界书。")}
					</div>
				)}

				<div className="v3-cardlib-list">
					{visibleBooks.map((book) => {
						const isActive = viewingPath === book.relPath;
						const diskName = book.folder || book.id || "";
						const diskStem = diskName.replace(/\.json$/i, "");
						const showDiskHint = dupNameSet.has(book.name) || (diskStem && diskStem !== book.name);
						return (
							<div
								key={book.relPath}
								role="button"
								tabIndex={0}
								className={`v3-cardlib-row v3-lorelib-row ${isActive ? "active" : ""}`}
								onClick={() =>
									onOpenEditor?.({ kind: "book", path: book.relPath, name: book.name })
								}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										onOpenEditor?.({ kind: "book", path: book.relPath, name: book.name });
									}
								}}
							>
								<div className={`v3-lorelib-ico ${book.isDir ? "is-dir" : ""}`} aria-hidden="true">
									{book.isDir ? <IconFolder size={15} /> : <IconLorebook size={15} />}
								</div>

								<div className="v3-cardlib-info">
									<div className="v3-cardlib-title-line">
										<span className="v3-cardlib-name" title={book.name}>
											{book.name}
										</span>
									</div>
									<div className="v3-cardlib-meta-line">
										<span>{t("{n} 条", { n: book.entryCount })}</span>
										{typeof book.constantCount === "number" && book.constantCount > 0 && (
											<>
												<i>·</i>
												<span>{t("常驻 {n}", { n: book.constantCount })}</span>
											</>
										)}
										{typeof book.sizeBytes === "number" && book.sizeBytes > 0 && (
											<>
												<i>·</i>
												<span>{formatFsBytes(book.sizeBytes)}</span>
											</>
										)}
										<i>·</i>
										<span>{book.isDir ? t("明文") : "JSON"}</span>
									</div>
									{(showDiskHint || book.source === "card-import") && (
										<div className="v3-lorelib-sub-hint">
											{book.source === "card-import" && (
												<span className="v3-cardlib-ws-chip linked">
													{sourceBadgeLabel(book)}
												</span>
											)}
											{showDiskHint && (
												<code className="v3-lorelib-disk" title={diskName}>
													{diskName}
												</code>
											)}
										</div>
									)}
								</div>

								<div className="v3-cardlib-row-end">
									<button
										type="button"
										className="v3-cardlib-quick-unpack"
										title={t("复制到当前工作区")}
										aria-label={t("复制到当前工作区")}
										disabled={busy}
										onClick={(e) => {
											e.stopPropagation();
											void handleCopyBook(book);
										}}
									>
										<IconCopy size={12.5} />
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
// L3 共享世界书详情、条目分页阅读与母本编辑（420px）
// ============================================================================

export function LorebookDetailPane({
	target,
	onClose,
	onCreated,
	onSelectBook,
	toast,
}: {
	target: LoreEditTarget;
	onClose: () => void;
	onCreated?: (path: string, name?: string) => void;
	onSelectBook?: (path: string, name?: string) => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const [newName, setNewName] = useState("");
	const [newTitle, setNewTitle] = useState("");
	const [newKeys, setNewKeys] = useState("");
	const [newContent, setNewContent] = useState("");

	const [loading, setLoading] = useState(false);
	const [isDir, setIsDir] = useState(false);
	const [bookMeta, setBookMeta] = useState<Record<string, unknown>>({});
	const [entries, setEntries] = useState<WorkspaceLoreEntryDoc[]>([]);
	const [query, setQuery] = useState("");
	const deferredQuery = useDeferredValue(query);
	const [lampFilter, setLampFilter] = useState<EntryLampFilter>("all");
	const [renderLimit, setRenderLimit] = useState(40);
	const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
	const [selectedUids, setSelectedUids] = useState<Set<string>>(new Set());
	const [editingRelPath, setEditingRelPath] = useState<string | null>(null);
	const [editRev, setEditRev] = useState(0);
	const [creatingEntry, setCreatingEntry] = useState(false);
	const [newEntryTitle, setNewEntryTitle] = useState("");

	const bookPath = target.kind === "book" ? target.path : "";
	const shellCls = "conn-editor-sub subpane-wrap v3-card-detail-pane";

	const refreshLibraryList = () => {
		apiGetCacheClear("/api/library/lorebooks");
		apiGetCacheClear("/api/fs");
		bumpWatchPanels();
	};

	const loadBook = useCallback(async () => {
		if (!bookPath) return;
		setLoading(true);
		try {
			apiGetCacheClear("/api/library/lorebooks/entries");
			const res = await fetchLibraryLorebookEntries(bookPath);
			setIsDir(res.isDir);
			setBookMeta(res.meta ?? {});
			setEntries(res.entries ?? []);
			setSelectedUids(new Set());
			setExpandedKeys(new Set());
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [bookPath, toast]);

	useEffect(() => {
		setEditingRelPath(null);
		setCreatingEntry(false);
		setNewEntryTitle("");
		setQuery("");
		setLampFilter("all");
		setRenderLimit(40);
		if (target.kind === "book") void loadBook();
	}, [target, loadBook]);

	const lampCounts = useMemo(() => {
		let constant = 0;
		let trigger = 0;
		let off = 0;
		for (const e of entries) {
			if (!e.enabled) off += 1;
			else if (e.constant) constant += 1;
			else trigger += 1;
		}
		return { all: entries.length, constant, trigger, off };
	}, [entries]);

	const filteredEntries = useMemo(() => {
		const q = deferredQuery.trim().toLowerCase();
		return entries.filter((e) => {
			if (lampFilter === "constant" && (!e.enabled || !e.constant)) return false;
			if (lampFilter === "trigger" && (!e.enabled || e.constant)) return false;
			if (lampFilter === "off" && e.enabled) return false;
			if (!q) return true;
			return (
				e.title.toLowerCase().includes(q) ||
				e.keys.some((k) => k.toLowerCase().includes(q)) ||
				e.content.toLowerCase().includes(q)
			);
		});
	}, [entries, deferredQuery, lampFilter]);

	useEffect(() => {
		setRenderLimit(40);
	}, [deferredQuery, lampFilter]);

	if (target.kind === "new") {
		const handleCreate = () =>
			run(async () => {
				if (!newName.trim()) throw new Error(t("请填写世界书名称"));
				const stub = {
					name: newName.trim(),
					entries: newContent.trim()
						? [
								{
									id: 1,
									comment: newTitle.trim() || newName.trim(),
									keys: newKeys
										.split(/[,，\n]/)
										.map((s) => s.trim())
										.filter(Boolean),
									content: newContent,
									enabled: true,
									constant: !newKeys.trim(),
									insertion_order: 100,
									position: "before_char",
								},
							]
						: [],
				};
				const res = await importLibraryLorebookApi(newName.trim(), JSON.stringify(stub));
				refreshLibraryList();
				onCreated?.(`assets/lorebooks/${res.folder}`, res.name);
			}, t("已新建共享世界书"));

		return (
			<div className={shellCls}>
				<div className="subpane-head">
					<button type="button" className="subpane-mobile-back" onClick={onClose} aria-label={t("返回")}>
						<IconChevronLeft size={16} />
					</button>
					<strong>{t("新建共享世界书")}</strong>
					<button type="button" className="icon-act" onClick={onClose} aria-label={t("关闭")}>
						<IconClose size={15} />
					</button>
				</div>
				<div className="v3-card-detail-scroll">
					<div className="ws-modal-field">
						<label>{t("世界书名称")}</label>
						<input
							type="text"
							value={newName}
							onChange={(e) => setNewName(e.target.value)}
							placeholder={t("例：修真界通用地理志")}
						/>
					</div>
					<div className="ws-modal-field">
						<label>{t("首条条目名称（可选）")}</label>
						<input type="text" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
					</div>
					<div className="ws-modal-field">
						<label>{t("关键词（逗号分隔，留空则常驻）")}</label>
						<input type="text" value={newKeys} onChange={(e) => setNewKeys(e.target.value)} />
					</div>
					<div className="ws-modal-field">
						<label>{t("首条正文（可选）")}</label>
						<textarea rows={6} value={newContent} onChange={(e) => setNewContent(e.target.value)} />
					</div>
					<button
						type="button"
						className="drawer-btn spv2-modal-ok"
						disabled={busy || !newName.trim()}
						onClick={() => void handleCreate()}
					>
						{t("创建到共享世界书库")}
					</button>
				</div>
			</div>
		);
	}

	const bookRelFolder = bookPath.replace(/^assets\/lorebooks\//i, "");
	const displayBookName =
		(typeof bookMeta.name === "string" && bookMeta.name.trim()) ||
		target.name ||
		loreNameFromPath(bookPath);

	if (editingRelPath) {
		return (
			<div className={shellCls}>
				<div className="subpane-head">
					<button
						type="button"
						className="subpane-mobile-back"
						style={{ display: "inline-flex" }}
						onClick={() => setEditingRelPath(null)}
						aria-label={t("返回条目列表")}
					>
						<IconChevronLeft size={16} />
					</button>
					<strong title={editingRelPath}>{editingRelPath.split("/").pop()}</strong>
					<button type="button" className="icon-act" onClick={onClose} aria-label={t("关闭")}>
						<IconClose size={15} />
					</button>
				</div>
				<LoreEntryEditor
					scope={LOREBOOK_LIB_SCOPE}
					relPath={editingRelPath}
					revisionKey={editRev}
					onSaved={() => {
						setEditRev((n) => n + 1);
						refreshLibraryList();
						void loadBook();
					}}
					onDeleted={() => {
						setEditingRelPath(null);
						refreshLibraryList();
						void loadBook();
					}}
					toast={toast}
				/>
			</div>
		);
	}

	const toggleUid = (uid: string) => {
		setSelectedUids((prev) => {
			const next = new Set(prev);
			if (next.has(uid)) next.delete(uid);
			else next.add(uid);
			return next;
		});
	};

	const toggleExpand = (key: string) => {
		setExpandedKeys((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const selectAllFiltered = () => {
		setSelectedUids((prev) => {
			const next = new Set(prev);
			filteredEntries.forEach((e, idx) => next.add(String(e.uid ?? idx)));
			return next;
		});
	};

	const copyToWorkspace = (onlySelected: boolean) =>
		run(async () => {
			const res = await copyLibraryLorebookToWorkspaceApi({
				bookPath,
				...(onlySelected && selectedUids.size > 0 ? { selectedUids: [...selectedUids] } : {}),
			});
			if (res.skippedDuplicate) {
				toast(
					"warning",
					t("本工作区已包含相同世界书「{name}」（lore/{folder}/），已跳过重复复制", {
						name: res.duplicateOf?.name || res.bookName,
						folder: res.duplicateOf?.folder || res.folder,
					}),
				);
				return;
			}
			apiGetCacheClear("/api/fs");
			apiGetCacheClear("/api/workspace");
			bumpWatchPanels();
			toast(
				"info",
				t("已复制到当前工作区 lore/{folder}/（共 {n} 条）", {
					folder: res.folder,
					n: res.entryCount,
				}),
			);
		});

	const handleConvertToDir = () =>
		run(async () => {
			const res = await convertLibraryLorebookToDirApi(bookPath, false);
			refreshLibraryList();
			onSelectBook?.(res.relPath, res.name);
			toast(
				"info",
				t("已转为 V3 明文目录（{n} 条，原 JSON 已移入素材回收站）", { n: res.entryCount }),
			);
		});

	const handleTrashBook = () =>
		run(async () => {
			const res = await deleteLibraryLorebookApi(bookPath);
			refreshLibraryList();
			onClose();
			toast(
				"info",
				res.trashed
					? t("已移入素材回收站（可随时还原，已复制到各工作区的副本不受影响）")
					: t("已从共享库删除（不影响已复制到各工作区的副本）"),
			);
		});

	const handleCreateEntry = async (e: React.FormEvent) => {
		e.preventDefault();
		const title = newEntryTitle.trim();
		if (!title || !isDir) return;
		const existingFiles = new Set(entries.map((it) => (it.file ?? "").toLowerCase()).filter(Boolean));
		const baseSlug = sanitizeFileSlug(title) || `entry-${entries.length + 1}`;
		let seq = entries.length + 1;
		let fileName = `${pad2(seq)}-${baseSlug}.md`;
		while (existingFiles.has(fileName.toLowerCase())) {
			seq += 1;
			fileName = `${pad2(seq)}-${baseSlug}.md`;
		}
		const relPath = `${bookRelFolder}/${fileName}`;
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
			await saveWorkspaceLoreEntry(LOREBOOK_LIB_SCOPE, relPath, doc);
			setCreatingEntry(false);
			setNewEntryTitle("");
			refreshLibraryList();
			await loadBook();
			setEditingRelPath(relPath);
		}, t("已新建世界书条目"));
	};

	const visibleEntries = filteredEntries.slice(0, renderLimit);

	return (
		<div className={shellCls}>
			<div className="subpane-head">
				<button type="button" className="subpane-mobile-back" onClick={onClose} aria-label={t("返回")}>
					<IconChevronLeft size={16} />
				</button>
				<strong title={displayBookName}>{displayBookName}</strong>
				<button type="button" className="icon-act" onClick={onClose} aria-label={t("关闭")}>
					<IconClose size={15} />
				</button>
			</div>

			<div className="v3-card-detail-scroll">
				{/* 顶部书本概览 */}
				<div className="v3-lore-detail-hero">
					<h4 className="v3-card-detail-title">{displayBookName}</h4>
					<div className="v3-card-detail-meta">
						{typeof bookMeta.source === "string" && bookMeta.source ? (
							<>
								<span className="v3-badge accent">
									{sourceBadgeLabel({
										isDir,
										source: bookMeta.source,
										sourceName: typeof bookMeta.sourceName === "string" ? bookMeta.sourceName : undefined,
									})}
								</span>
								<span className="v3-badge">{isDir ? t("明文目录") : "JSON"}</span>
							</>
						) : (
							<span className="v3-badge accent">{isDir ? t("明文目录") : t("ST JSON")}</span>
						)}
						<span>{t("共 {n} 条", { n: entries.length })}</span>
					</div>
					<code className="v3-card-detail-file" title={bookPath}>
						{bookPath}
					</code>
				</div>

				{/* 主操作条 */}
				<div className="v3-card-detail-actions">
					<button
						type="button"
						className="ws-pill-btn primary"
						disabled={busy}
						onClick={() => void copyToWorkspace(false)}
					>
						<IconCheck size={12} /> {t("复制整本到当前工作区")}
					</button>
					<a
						className="ws-pill-btn"
						href={exportLibraryLorebookUrl(bookPath)}
						download
					>
						<IconDownload size={12} /> {t("导出 JSON")}
					</a>
					{isDir ? (
						<button
							type="button"
							className="ws-pill-btn"
							disabled={busy}
							onClick={() => setCreatingEntry((v) => !v)}
						>
							<IconPlus size={12} /> {t("新建条目")}
						</button>
					) : (
						<button
							type="button"
							className="ws-pill-btn"
							disabled={busy}
							title={t("无损转为 V3 明文目录书，解锁在线编辑母本与新建条目")}
							onClick={() => void handleConvertToDir()}
						>
							<IconFolder size={12} /> {t("转为明文目录")}
						</button>
					)}
					<ConfirmButton
						className="ws-pill-btn danger"
						disabled={busy}
						confirmText={t("确认移入回收站")}
						onConfirm={handleTrashBook}
						title={t("移入素材回收站（可随时还原，不影响已复制到工作区的副本）")}
					>
						<IconTrash size={12} /> {t("移入回收站")}
					</ConfirmButton>
				</div>

				{/* 目录书内联新建条目 */}
				{isDir && creatingEntry && (
					<form className="v3-drawer-inline-form v3-lore-detail-newform" onSubmit={(e) => void handleCreateEntry(e)}>
						<input
							className="panel-search"
							autoFocus
							value={newEntryTitle}
							onChange={(e) => setNewEntryTitle(e.target.value)}
							placeholder={t("输入新条目标题…")}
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

				{/* 灯态筛选条 */}
				<div className="v3-drawer-lamp-bar v3-lore-detail-lamps">
					<button
						type="button"
						className={`v3-lamp-filter-btn ${lampFilter === "all" ? "active" : ""}`}
						onClick={() => setLampFilter("all")}
					>
						{t("全部")} <em>{lampCounts.all}</em>
					</button>
					<button
						type="button"
						className={`v3-lamp-filter-btn constant ${lampFilter === "constant" ? "active" : ""}`}
						onClick={() => setLampFilter("constant")}
					>
						<i className="v3-lamp-dot constant" />
						{t("常驻")} <em>{lampCounts.constant}</em>
					</button>
					<button
						type="button"
						className={`v3-lamp-filter-btn trigger ${lampFilter === "trigger" ? "active" : ""}`}
						onClick={() => setLampFilter("trigger")}
					>
						<i className="v3-lamp-dot trigger" />
						{t("触发")} <em>{lampCounts.trigger}</em>
					</button>
					<button
						type="button"
						className={`v3-lamp-filter-btn off ${lampFilter === "off" ? "active" : ""}`}
						onClick={() => setLampFilter("off")}
					>
						{t("停用")} <em>{lampCounts.off}</em>
					</button>
				</div>

				{/* 条目搜索框 */}
				<div className="up-search-bar v3-card-detail-search">
					<IconSearch size={13} />
					<input
						type="search"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("筛选条目名称、关键词或正文…")}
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

				{/* 批量勾选工具条 */}
				{entries.length > 0 && (
					<div className="v3-lore-select-bar">
						<div className="v3-lore-select-left">
							<button
								type="button"
								className="v3-lore-link-btn"
								disabled={filteredEntries.length === 0}
								onClick={selectAllFiltered}
							>
								{t("全选当前（{n}）", { n: filteredEntries.length })}
							</button>
							{selectedUids.size > 0 && (
								<button
									type="button"
									className="v3-lore-link-btn"
									onClick={() => setSelectedUids(new Set())}
								>
									{t("清空勾选")}
								</button>
							)}
						</div>
						{selectedUids.size > 0 && (
							<button
								type="button"
								className="ws-pill-btn primary-soft"
								disabled={busy}
								onClick={() => void copyToWorkspace(true)}
							>
								{t("仅复制已选（{n} 条）", { n: selectedUids.size })}
							</button>
						)}
					</div>
				)}

				{loading && <div className="sp-empty">{t("读取条目中…")}</div>}
				{!loading && filteredEntries.length === 0 && (
					<div className="v3-card-detail-empty">
						{entries.length === 0 ? t("暂无条目。") : t("没有符合筛选条件的条目。")}
					</div>
				)}

				{/* 渐进分页条目列表（默认 40 条，防 1,700+ 条卡顿） */}
				<div className="v3-lore-entries-list">
					{visibleEntries.map((ent, idx) => {
						const uidStr = String(ent.uid ?? idx);
						const rowKey = `${uidStr}-${idx}`;
						const checked = selectedUids.has(uidStr);
						const expanded = expandedKeys.has(rowKey);
						const lampKind = !ent.enabled ? "off" : ent.constant ? "constant" : "trigger";
						const hasLongBody = (ent.content ?? "").length > 110 || (ent.content ?? "").includes("\n");
						return (
							<div key={rowKey} className={`v3-lore-entry-card ${checked ? "selected" : ""}`}>
								<div className="v3-lore-entry-head">
									<input
										type="checkbox"
										className="v3-lore-entry-chk"
										checked={checked}
										onChange={() => toggleUid(uidStr)}
									/>
									<i className={`v3-lamp-dot ${lampKind}`} />
									<strong
										className="v3-lore-entry-title"
										title={ent.title || t("未命名条目")}
										onClick={() => toggleExpand(rowKey)}
									>
										{ent.title || t("未命名条目")}
									</strong>
									<span className="v3-card-lore-chars">
										{t("{n} 字", { n: (ent.content ?? "").length })}
									</span>
									{isDir && ent.file && (
										<button
											type="button"
											className="v3-lore-entry-edit"
											title={t("编辑共享库母本")}
											aria-label={t("编辑共享库母本")}
											onClick={() => setEditingRelPath(`${bookRelFolder}/${ent.file}`)}
										>
											<IconEdit size={12} />
										</button>
									)}
								</div>

								{ent.keys.length > 0 && (
									<div className="v3-lore-entry-keys">{ent.keys.join(" · ")}</div>
								)}

								{ent.content && (
									<div
										className={`v3-lore-entry-body ${expanded ? "expanded" : ""}`}
										onClick={() => {
											if (hasLongBody) toggleExpand(rowKey);
										}}
									>
										{ent.content}
									</div>
								)}

								{hasLongBody && (
									<button
										type="button"
										className="v3-card-detail-more"
										onClick={() => toggleExpand(rowKey)}
									>
										{expanded ? t("收起") : t("展开全文")}
									</button>
								)}
							</div>
						);
					})}
				</div>

				{filteredEntries.length > renderLimit && (
					<button
						type="button"
						className="ws-pill-btn v3-card-expand-btn"
						onClick={() => setRenderLimit((n) => n + 60)}
					>
						{t("继续加载其余 {n} 条", { n: filteredEntries.length - renderLimit })}
					</button>
				)}
			</div>
		</div>
	);
}
