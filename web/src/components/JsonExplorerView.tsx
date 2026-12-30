/**
 * 通用大 JSON / JSONL（NDJSON）结构化只读浏览器（零新增三方依赖，全作用域通用）。
 *
 * - 后端共用 `src/json-explorer.ts`（`GET /api/fs/json-query`），彻底突破 512KB 普通文本截断；
 * - JSONL：默认记录卡片流（分页 + 正/倒序 + 服务端搜索 + 自动推导字段显隐 + 长文自然段排版 + 复杂字段内联懒展开）；
 * - JSON：默认按需分块可折叠树（超过 50 项按 `[0..49]` 分块懒取 + 全树搜索定位 + 长文自然段阅读块）；
 * - 右上角可一键切回原 `DocEditorView`「源码」视图（小文件照旧支持编辑与 Ctrl+S 保存）。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
	apiGetCacheClear,
	formatFsBytes,
	fsDelete,
	fsJsonQuery,
	type FsScope,
	type JsonFieldStat,
	type JsonInspectResult,
	type JsonNodeChildSummary,
	type JsonNodeResult,
	type JsonSearchMatch,
	type JsonSearchResult,
	type JsonSliceItem,
	type JsonSliceResult,
} from "../api.ts";
import { getFsDisplayMeta } from "../fsDisplay.ts";
import { t } from "../i18n/index.ts";
import {
	IconChevronDown,
	IconChevronLeft,
	IconChevronRight,
	IconClose,
	IconCopy,
	IconQuoteRef,
	IconSearch,
	IconTrash,
} from "./icons.tsx";
import { JsonCollectionReader, JsonCollectionTable, JsonDocumentReader } from "./JsonDocReader.tsx";
import { StPresetPreview } from "./StPresetPreview.tsx";
import { ConfirmButton, useAction } from "./kit.tsx";

const TREE_CHUNK_SIZE = 50;

function isPlainObj(v: unknown): v is Record<string, unknown> {
	return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function isShortScalar(v: unknown): boolean {
	if (typeof v === "boolean" || typeof v === "number" || v === null) return true;
	if (typeof v === "string") return !v.includes("\n") && v.length <= 48;
	return false;
}

export function copyTextSafe(text: string, toast: (level: "info" | "warning" | "error", msg: string) => void): void {
	if (navigator.clipboard?.writeText) {
		void navigator.clipboard.writeText(text).then(
			() => toast("info", t("已复制到剪贴板")),
			() => toast("warning", t("复制失败")),
		);
	} else {
		toast("warning", t("当前环境不支持剪贴板复制"));
	}
}

function scopeKeyOf(scope: FsScope): string {
	if (scope.kind === "uploads") return "uploads";
	if (scope.kind === "workspace") return `workspace:${scope.workspace}`;
	return `library:${scope.lib}`;
}

export function JsonExplorerView({
	scope,
	relPath,
	isProtected = false,
	revisionKey,
	busy = false,
	onQuoteRef,
	onDeleted,
	toast,
	renderRawEditor,
}: {
	scope: FsScope;
	relPath: string;
	isProtected?: boolean;
	revisionKey: number;
	busy?: boolean;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onDeleted: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
	renderRawEditor: () => ReactNode;
}) {
	const { busy: acting, run } = useAction(toast);
	const [viewMode, setViewMode] = useState<"preset" | "reader" | "table" | "tree" | "raw">("reader");
	const [activeTarget, setActiveTarget] = useState<string>("document");
	const [focusItemPath, setFocusItemPath] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [inspect, setInspect] = useState<JsonInspectResult | null>(null);
	const [inspectKey, setInspectKey] = useState("");
	const [parseError, setParseError] = useState<string | null>(null);
	const display = getFsDisplayMeta(scope, relPath, "file");
	const scopeSig = scopeKeyOf(scope);
	const fileKey = `${scopeSig}:${relPath}`;
	const loadSeqRef = useRef(0);
	const initializedFileRef = useRef("");

	// 切换文件时立即清空旧 inspect 归属并回到阅读模式，彻底避免拿上一份文件的集合路径去查新文件报 400
	useEffect(() => {
		setViewMode("reader");
		setFocusItemPath(null);
		setInspect(null);
		setInspectKey("");
		setActiveTarget("document");
		initializedFileRef.current = "";
	}, [fileKey]);

	const isRawMode = viewMode === "raw";

	useEffect(() => {
		if (isRawMode) return;
		const seq = ++loadSeqRef.current;
		setLoading(true);
		setParseError(null);
		apiGetCacheClear("/api/fs/json-query");
		void fsJsonQuery<JsonInspectResult>(scope, relPath, { action: "inspect" })
			.then((res) => {
				if (loadSeqRef.current !== seq) return;
				if (initializedFileRef.current !== fileKey) {
					initializedFileRef.current = fileKey;
					const cols = res.collections ?? [];
					if (res.format === "json" && res.isStPreset) {
						setViewMode("preset");
						setActiveTarget(cols[0]?.path ?? "document");
					} else if (res.format === "json" && res.defaultView === "collection" && cols.length > 0) {
						setActiveTarget(cols[0]!.path);
					} else {
						setActiveTarget("document");
					}
				}
				setInspect(res);
				setInspectKey(fileKey);
			})
			.catch((err) => {
				if (loadSeqRef.current !== seq) return;
				setInspect(null);
				setInspectKey("");
				setParseError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (loadSeqRef.current === seq) setLoading(false);
			});
	}, [fileKey, scope, relPath, revisionKey, isRawMode]);

	const currentInspect = inspect && inspectKey === fileKey ? inspect : null;
	const collections = currentInspect?.collections ?? [];
	const activeCollection = useMemo(() => {
		if (!currentInspect || currentInspect.format !== "json" || activeTarget === "document") return null;
		return collections.find((c) => c.path === activeTarget) ?? null;
	}, [currentInspect, collections, activeTarget]);

	const formatBadge = useMemo(() => {
		if (!currentInspect) return "";
		if (currentInspect.format === "jsonl") {
			return t("JSONL · {n} 条 · {size}", {
				n: currentInspect.totalLines ?? 0,
				size: formatFsBytes(currentInspect.sizeBytes),
			});
		}
		if (activeCollection) {
			return t("JSON · {n} 条记录 · {size}", {
				n: activeCollection.count,
				size: formatFsBytes(currentInspect.sizeBytes),
			});
		}
		const typeLabel =
			currentInspect.rootType === "array"
				? t("数组 {n} 项", { n: currentInspect.rootLength ?? 0 })
				: currentInspect.rootType === "object"
					? t("对象 {n} 键", { n: currentInspect.rootLength ?? 0 })
					: currentInspect.rootType;
		return t("JSON · {type} · {size}", {
			type: typeLabel,
			size: formatFsBytes(currentInspect.sizeBytes),
		});
	}, [currentInspect, activeCollection]);

	const handleDelete = () =>
		run(async () => {
			await fsDelete(scope, relPath);
			onDeleted();
		}, t("已删除"));

	// 源码模式直接交回原 DocEditorView，顶栏保留一键切回「阅读视图」按钮
	if (viewMode === "raw") {
		return (
			<div className="v3-json-raw-wrap">
				<div className="v3-json-raw-banner">
					<span>{t("当前处于源码视图（大文件可能按 512 KB 截断）")}</span>
					<button
						type="button"
						className="ws-pill-btn primary"
						onClick={() => setViewMode(currentInspect?.isStPreset ? "preset" : "reader")}
					>
						{currentInspect?.isStPreset ? t("切回编译预览") : t("切回阅读视图")}
					</button>
				</div>
				<div className="v3-json-raw-inner">{renderRawEditor()}</div>
			</div>
		);
	}

	const isJsonDoc = currentInspect?.format === "json";
	const isStPreset = Boolean(isJsonDoc && currentInspect?.isStPreset);
	const showScopeBar = isJsonDoc && collections.length > 0 && (viewMode === "reader" || viewMode === "table");
	const hasDocOverview = isJsonDoc && currentInspect.rootType === "object" && !collections.some((c) => c.path === "");

	return (
		<div className="fs-viewer-body v3-json-viewer">
			<div className="fs-toolbar">
				<div className="fs-toolbar-meta">
					<strong>{display.label}</strong>
					{formatBadge && <span className="v3-badge">{formatBadge}</span>}
				</div>
				<div className="fs-toolbar-acts">
					<div className="v3-seg-group">
						{isJsonDoc ? (
							<>
								{isStPreset && (
									<button
										type="button"
										className={`v3-seg-btn ${viewMode === "preset" ? "active" : ""}`}
										onClick={() => setViewMode("preset")}
									>
										{t("编译预览")}
									</button>
								)}
								<button
									type="button"
									className={`v3-seg-btn ${viewMode === "reader" ? "active" : ""}`}
									onClick={() => setViewMode("reader")}
								>
									{t("阅读")}
								</button>
								{activeCollection && (
									<button
										type="button"
										className={`v3-seg-btn ${viewMode === "table" ? "active" : ""}`}
										onClick={() => setViewMode("table")}
									>
										{t("表格")}
									</button>
								)}
								<button
									type="button"
									className={`v3-seg-btn ${viewMode === "tree" ? "active" : ""}`}
									onClick={() => setViewMode("tree")}
								>
									{t("结构树")}
								</button>
								<button
									type="button"
									className="v3-seg-btn"
									onClick={() => setViewMode("raw")}
								>
									{t("源码")}
								</button>
							</>
						) : (
							<>
								<button
									type="button"
									className="v3-seg-btn active"
									onClick={() => setViewMode("reader")}
								>
									{t("结构浏览")}
								</button>
								<button
									type="button"
									className="v3-seg-btn"
									onClick={() => setViewMode("raw")}
								>
									{t("源码")}
								</button>
							</>
						)}
					</div>
					<button type="button" className="drawer-btn" onClick={() => onQuoteRef(scope, relPath, "file")}>
						<IconQuoteRef size={13} /> {t("引用")}
					</button>
					{!isProtected && (
						<ConfirmButton
							className="drawer-btn danger"
							disabled={busy || acting}
							confirmText={t("确认删除")}
							onConfirm={handleDelete}
						>
							<IconTrash size={13} />
						</ConfirmButton>
					)}
				</div>
			</div>

			{showScopeBar && (
				<div className="v3-json-scope-bar">
					<span className="v3-json-fields-label">{t("视图内容：")}</span>
					{collections.map((c) => {
						const isOn = activeTarget === c.path;
						return (
							<button
								key={c.path || "__root_col__"}
								type="button"
								className={`v3-json-scope-pill ${isOn ? "active" : ""}`}
								onClick={() => setActiveTarget(c.path)}
							>
								<span>{c.path || t("全部记录")}</span>
								<em>{c.count}</em>
							</button>
						);
					})}
					{hasDocOverview && (
						<button
							type="button"
							className={`v3-json-scope-pill ${activeTarget === "document" ? "active" : ""}`}
							onClick={() => {
								setActiveTarget("document");
								if (viewMode === "table") setViewMode("reader");
							}}
						>
							<span>{t("文档属性")}</span>
							<em>{currentInspect.rootLength ?? 0}</em>
						</button>
					)}
				</div>
			)}

			{loading || !currentInspect && !parseError ? (
				<div className="fs-empty-state">{t("正在解析文件结构…")}</div>
			) : parseError ? (
				<div className="v3-json-error-box">
					<div className="v3-json-error-title">{t("无法按 JSON / JSONL 结构解析此文件")}</div>
					<div className="v3-json-error-msg">{parseError}</div>
					<button type="button" className="drawer-btn primary" onClick={() => setViewMode("raw")}>
						{t("切到源码查看或修复")}
					</button>
				</div>
			) : currentInspect?.format === "jsonl" ? (
				<JsonlCardStream
					scope={scope}
					relPath={relPath}
					inspect={currentInspect}
					revisionKey={revisionKey}
					toast={toast}
				/>
			) : currentInspect ? (
				viewMode === "preset" && isStPreset ? (
					<StPresetPreview
						scope={scope}
						relPath={relPath}
						revisionKey={revisionKey}
						toast={toast}
					/>
				) : viewMode === "tree" ? (
					<JsonTreeExplorer
						scope={scope}
						relPath={relPath}
						inspect={currentInspect}
						revisionKey={revisionKey}
						toast={toast}
					/>
				) : viewMode === "table" && activeCollection ? (
					<JsonCollectionTable
						scope={scope}
						relPath={relPath}
						collection={activeCollection}
						revisionKey={revisionKey}
						onOpenItem={(itemPath) => {
							setFocusItemPath(itemPath);
							setViewMode("reader");
						}}
						toast={toast}
					/>
				) : activeCollection ? (
					<JsonCollectionReader
						scope={scope}
						relPath={relPath}
						collection={activeCollection}
						revisionKey={revisionKey}
						focusItemPath={focusItemPath}
						onClearFocusPath={() => setFocusItemPath(null)}
						toast={toast}
					/>
				) : (
					<JsonDocumentReader
						scope={scope}
						relPath={relPath}
						revisionKey={revisionKey}
						onOpenCollection={(colPath) => {
							setActiveTarget(colPath);
							setViewMode("reader");
						}}
						toast={toast}
					/>
				)
			) : null}
		</div>
	);
}

// ============================================================================
// 1. JSONL 记录卡片流视图（分页 + 正/倒序 + 服务端搜索 + 动态字段开关 + 懒展开）
// ============================================================================

function JsonlCardStream({
	scope,
	relPath,
	inspect,
	revisionKey,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	inspect: JsonInspectResult;
	revisionKey: number;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const total = inspect.totalLines ?? 0;
	const fieldStats: JsonFieldStat[] = inspect.fieldStats ?? [];
	const [pageSize, setPageSize] = useState(20);
	const [page, setPage] = useState(1);
	const [pageJumpInput, setPageJumpInput] = useState("1");
	const [reverse, setReverse] = useState(false);
	const [highlightLine, setHighlightLine] = useState<number | null>(null);

	// 通用默认可见字段：默认隐藏嵌套数组/对象大字段（单条卡片底部仍可点开懒加载）
	const defaultVisibleFields = useMemo(() => {
		const simple = fieldStats.filter((f) => !f.isComplex).map((f) => f.name);
		if (simple.length > 0) return simple;
		return fieldStats.map((f) => f.name);
	}, [fieldStats]);

	const [visibleFields, setVisibleFields] = useState<string[]>(defaultVisibleFields);
	useEffect(() => {
		setVisibleFields(defaultVisibleFields);
		setPage(1);
		setPageJumpInput("1");
		setReverse(false);
		setHighlightLine(null);
	}, [relPath, defaultVisibleFields]);

	// 切片结果
	const [sliceRes, setSliceRes] = useState<JsonSliceResult | null>(null);
	const [sliceLoading, setSliceLoading] = useState(false);

	// 搜索状态
	const [queryInput, setQueryInput] = useState("");
	const [activeQuery, setActiveQuery] = useState("");
	const [searchRegex, setSearchRegex] = useState(false);
	const [searchCase, setSearchCase] = useState(false);
	const [searchOffset, setSearchOffset] = useState(0);
	const [searchRes, setSearchRes] = useState<JsonSearchResult | null>(null);
	const [searchLoading, setSearchLoading] = useState(false);

	// 单条超长字符串「展开全文」缓存：key = `${line}:${field}`
	const [expandedTexts, setExpandedTexts] = useState<Record<string, { text: string; loading?: boolean }>>({});
	// 单条折叠大字段内联树展开态：key = `${line}:${field}`
	const [expandedComplex, setExpandedComplex] = useState<Record<string, boolean>>({});

	const totalPages = Math.max(1, Math.ceil(total / pageSize));
	const safePage = Math.min(page, totalPages);

	useEffect(() => {
		setPageJumpInput(String(safePage));
	}, [safePage]);

	// 拉取当前页记录
	useEffect(() => {
		if (activeQuery) return;
		let alive = true;
		setSliceLoading(true);
		const offset = (safePage - 1) * pageSize + 1;
		void fsJsonQuery<JsonSliceResult>(scope, relPath, {
			action: "slice",
			offset,
			limit: pageSize,
			reverse,
			maxValueChars: 6000,
			collapseComplex: true,
		})
			.then((res) => {
				if (alive) setSliceRes(res);
			})
			.catch((err) => {
				if (alive) toast("error", err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (alive) setSliceLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [scope, relPath, revisionKey, safePage, pageSize, reverse, activeQuery, toast]);

	// 拉取搜索命中
	useEffect(() => {
		if (!activeQuery) {
			setSearchRes(null);
			return;
		}
		let alive = true;
		setSearchLoading(true);
		void fsJsonQuery<JsonSearchResult>(scope, relPath, {
			action: "search",
			q: activeQuery,
			regex: searchRegex,
			caseSensitive: searchCase,
			offset: searchOffset,
			limit: 25,
		})
			.then((res) => {
				if (alive) setSearchRes(res);
			})
			.catch((err) => {
				if (alive) toast("error", err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (alive) setSearchLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [scope, relPath, revisionKey, activeQuery, searchRegex, searchCase, searchOffset, toast]);

	// 定位高亮行加载完毕后自动滚入视口中央
	useEffect(() => {
		if (highlightLine === null || sliceLoading || activeQuery) return;
		const el = document.querySelector(`[data-json-line="${highlightLine}"]`);
		if (el instanceof HTMLElement) {
			el.scrollIntoView({ behavior: "instant", block: "center" });
		}
	}, [highlightLine, sliceLoading, sliceRes, activeQuery]);

	const visibleSet = useMemo(() => new Set(visibleFields), [visibleFields]);
	const complexFieldNames = useMemo(() => new Set(fieldStats.filter((f) => f.isComplex).map((f) => f.name)), [fieldStats]);

	const toggleField = (name: string) => {
		setVisibleFields((prev) => (prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name]));
	};

	const runSearch = () => {
		const q = queryInput.trim();
		setSearchOffset(0);
		setActiveQuery(q);
	};

	const clearSearch = () => {
		setQueryInput("");
		setActiveQuery("");
		setSearchOffset(0);
		setSearchRes(null);
	};

	const jumpToLine = (lineNum: number) => {
		if (total <= 0) return;
		const clamped = Math.max(1, Math.min(total, lineNum));
		const seqPos = reverse ? total - clamped + 1 : clamped;
		const targetPage = Math.max(1, Math.ceil(seqPos / pageSize));
		clearSearch();
		setPage(targetPage);
		setHighlightLine(clamped);
	};

	const expandFullFieldText = async (lineNum: number, fieldName: string) => {
		const key = `${lineNum}:${fieldName}`;
		if (expandedTexts[key]?.loading) return;
		setExpandedTexts((prev) => ({ ...prev, [key]: { text: "", loading: true } }));
		try {
			let acc = "";
			let charOffset = 0;
			let guard = 0;
			while (guard < 20) {
				guard += 1;
				const res = await fsJsonQuery<JsonNodeResult>(scope, relPath, {
					action: "get",
					line: lineNum,
					nodePath: fieldName,
					charOffset,
					charLimit: 32_000,
				});
				acc += res.text ?? "";
				if (!res.hasMore || res.nextCharOffset === undefined) break;
				charOffset = res.nextCharOffset;
			}
			setExpandedTexts((prev) => ({ ...prev, [key]: { text: acc, loading: false } }));
		} catch (err) {
			setExpandedTexts((prev) => {
				const copy = { ...prev };
				delete copy[key];
				return copy;
			});
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	return (
		<div className="v3-json-stream-wrap">
			{/* 控制条：搜索 + 正倒序 + 页大小 */}
			<div className="v3-json-controls">
				<div className="v3-json-search-box">
					<IconSearch size={13} />
					<input
						type="text"
						className="v3-json-search-input"
						value={queryInput}
						placeholder={t("全文搜索记录内容（回车检索）…")}
						onChange={(e) => setQueryInput(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") runSearch();
							else if (e.key === "Escape" && activeQuery) clearSearch();
						}}
					/>
					{queryInput && (
						<button type="button" className="v3-json-icon-mini" title={t("清空搜索")} onClick={clearSearch}>
							<IconClose size={12} />
						</button>
					)}
					<button
						type="button"
						className={`v3-json-flag-btn ${searchCase ? "active" : ""}`}
						title={t("区分大小写")}
						onClick={() => {
							setSearchCase((v) => !v);
							setSearchOffset(0);
						}}
					>
						Aa
					</button>
					<button
						type="button"
						className={`v3-json-flag-btn ${searchRegex ? "active" : ""}`}
						title={t("正则表达式")}
						onClick={() => {
							setSearchRegex((v) => !v);
							setSearchOffset(0);
						}}
					>
						.*
					</button>
					<button type="button" className="ws-pill-btn primary" onClick={runSearch}>
						{t("搜索")}
					</button>
				</div>

				{!activeQuery && (
					<div className="v3-json-order-group">
						<div className="v3-seg-group">
							<button
								type="button"
								className={`v3-seg-btn ${!reverse ? "active" : ""}`}
								onClick={() => {
									setReverse(false);
									setPage(1);
								}}
							>
								{t("正序")}
							</button>
							<button
								type="button"
								className={`v3-seg-btn ${reverse ? "active" : ""}`}
								onClick={() => {
									setReverse(true);
									setPage(1);
								}}
							>
								{t("倒序")}
							</button>
						</div>
						<select
							className="v3-json-pagesize"
							value={pageSize}
							aria-label={t("每页条数")}
							onChange={(e) => {
								setPageSize(Number(e.target.value));
								setPage(1);
							}}
						>
							<option value={10}>{t("10 条/页")}</option>
							<option value={20}>{t("20 条/页")}</option>
							<option value={50}>{t("50 条/页")}</option>
						</select>
					</div>
				)}
			</div>

			{/* 动态字段显隐 pill 栏 */}
			{!activeQuery && fieldStats.length > 0 && (
				<div className="v3-json-fields-bar">
					<span className="v3-json-fields-label">{t("字段：")}</span>
					{fieldStats.map((f) => {
						const on = visibleSet.has(f.name);
						return (
							<button
								key={f.name}
								type="button"
								className={`v3-json-field-pill ${on ? "on" : ""} ${f.isComplex ? "complex" : ""}`}
								title={t("{name}（类型：{types}，平均 {avg} 字）", {
									name: f.name,
									types: f.types.join("/"),
									avg: f.avgChars,
								})}
								onClick={() => toggleField(f.name)}
							>
								{f.name}
							</button>
						);
					})}
					<button
						type="button"
						className="v3-json-fields-reset"
						onClick={() =>
							setVisibleFields(
								visibleFields.length === fieldStats.length ? defaultVisibleFields : fieldStats.map((f) => f.name),
							)
						}
					>
						{visibleFields.length === fieldStats.length ? t("仅标量与文本") : t("全选")}
					</button>
				</div>
			)}

			{/* 主内容区：搜索结果 OR 分页卡片流 */}
			<div className="v3-json-cards-scroll">
				{activeQuery ? (
					searchLoading ? (
						<div className="fs-empty-state">{t("正在检索…")}</div>
					) : !searchRes || searchRes.matches.length === 0 ? (
						<div className="fs-empty-state">{t("未找到包含「{q}」的记录。", { q: activeQuery })}</div>
					) : (
						<>
							<div className="v3-json-search-summary">
								<span>
									{t("已展示 {n} 条命中（扫描 {scanned}/{total} 条）", {
										n: searchRes.returned,
										scanned: searchRes.scanned,
										total: searchRes.total,
									})}
								</span>
								<button type="button" className="ws-pill-btn" onClick={clearSearch}>
									{t("返回全部记录")}
								</button>
							</div>
							{searchRes.matches.map((m, idx) => (
								<div key={`${m.line}-${m.path}-${idx}`} className="v3-json-card v3-json-hit-card">
									<div className="v3-json-card-head">
										<span className="v3-json-line-badge">#{m.line}</span>
										<span className="v3-badge">{m.field}</span>
										{m.meta &&
											Object.entries(m.meta).map(([k, v]) => (
												<span key={k} className="v3-json-meta-chip">
													<em>{k}:</em> {String(v)}
												</span>
											))}
										<div className="v3-json-card-acts">
											{m.line !== undefined && (
												<button
													type="button"
													className="ws-pill-btn primary"
													onClick={() => jumpToLine(m.line!)}
												>
													{t("定位到该行")}
												</button>
											)}
										</div>
									</div>
									<div className="v3-json-text-body">{m.snippet}</div>
								</div>
							))}
							{(searchOffset > 0 || searchRes.hasMore) && (
								<div className="v3-json-pager">
									<button
										type="button"
										className="ws-pill-btn"
										disabled={searchOffset <= 0}
										onClick={() => setSearchOffset(Math.max(0, searchOffset - 25))}
									>
										{t("上一批命中")}
									</button>
									<button
										type="button"
										className="ws-pill-btn"
										disabled={!searchRes.hasMore}
										onClick={() => setSearchOffset(searchRes.nextOffset ?? searchOffset + 25)}
									>
										{t("下一批命中")}
									</button>
								</div>
							)}
						</>
					)
				) : sliceLoading ? (
					<div className="fs-empty-state">{t("正在读取本页记录…")}</div>
				) : !sliceRes || sliceRes.items.length === 0 ? (
					<div className="fs-empty-state">{t("文件暂无记录。")}</div>
				) : (
					sliceRes.items.map((item: JsonSliceItem) => {
						const ln = item.line ?? 0;
						const isHighlighted = highlightLine === ln;
						if (item.parseError) {
							return (
								<div key={ln} className={`v3-json-card parse-err ${isHighlighted ? "highlight" : ""}`}>
									<div className="v3-json-card-head">
										<span className="v3-json-line-badge">#{ln}</span>
										<span className="v3-badge accent">{t("语法异常行")}</span>
									</div>
									<div className="v3-json-error-msg">{item.parseError}</div>
									<pre className="v3-json-pre-mini">{String(item.value)}</pre>
								</div>
							);
						}
						if (!isPlainObj(item.value)) {
							return (
								<div key={ln} className={`v3-json-card ${isHighlighted ? "highlight" : ""}`}>
									<div className="v3-json-card-head">
										<span className="v3-json-line-badge">#{ln}</span>
									</div>
									<div className="v3-json-text-body">
										{typeof item.value === "string" ? item.value : JSON.stringify(item.value, null, 2)}
									</div>
								</div>
							);
						}

						const entries = Object.entries(item.value);
						const shortMetas: Array<[string, unknown]> = [];
						const textBodies: Array<[string, string]> = [];
						const complexEntries: Array<[string, string]> = [];

						for (const [k, v] of entries) {
							const collapsedDesc = item.collapsedFields?.[k];
							const isComplex = Boolean(collapsedDesc) || complexFieldNames.has(k) || (v !== null && typeof v === "object");
							if (isComplex) {
								complexEntries.push([k, collapsedDesc ?? (Array.isArray(v) ? `Array(${v.length})` : "Object")]);
								continue;
							}
							if (fieldStats.length > 0 && !visibleSet.has(k)) continue;
							if (typeof v === "string" && (v.includes("\n") || v.length > 48 || item.truncatedFields?.[k])) {
								textBodies.push([k, v]);
							} else if (isShortScalar(v)) {
								shortMetas.push([k, v]);
							} else {
								textBodies.push([k, String(v)]);
							}
						}

						return (
							<div key={ln} data-json-line={ln} className={`v3-json-card ${isHighlighted ? "highlight" : ""}`}>
								<div className="v3-json-card-head">
									<span className="v3-json-line-badge">#{ln}</span>
									<div className="v3-json-meta-row">
										{shortMetas.map(([k, v]) => (
											<span key={k} className="v3-json-meta-chip">
												<em>{k}:</em> {String(v)}
											</span>
										))}
									</div>
									<div className="v3-json-card-acts">
										<button
											type="button"
											className="v3-json-icon-mini"
											title={t("复制本条文本")}
											onClick={() => {
												const copyBody =
													textBodies.length > 0
														? textBodies.map(([, txt]) => txt).join("\n\n")
														: JSON.stringify(item.value, null, 2);
												copyTextSafe(copyBody, toast);
											}}
										>
											<IconCopy size={12} />
										</button>
									</div>
								</div>

								{textBodies.map(([k, txt]) => {
									const expKey = `${ln}:${k}`;
									const expanded = expandedTexts[expKey];
									const truncTotal = item.truncatedFields?.[k];
									const shownText = expanded && !expanded.loading ? expanded.text : txt;
									return (
										<div key={k} className="v3-json-text-block">
											<div className="v3-json-field-caption">
												<span>{k}</span>
												{truncTotal !== undefined && !expanded && (
													<span className="v3-json-trunc-hint">
														{t("共 {n} 字", { n: truncTotal })}
													</span>
												)}
											</div>
											<div className="v3-json-text-body">{shownText}</div>
											{truncTotal !== undefined && !expanded && (
												<button
													type="button"
													className="ws-pill-btn v3-json-expand-btn"
													onClick={() => void expandFullFieldText(ln, k)}
												>
													{t("展开全文（共 {n} 字）", { n: truncTotal })}
												</button>
											)}
											{expanded?.loading && (
												<span className="v3-json-trunc-hint">{t("加载全文中…")}</span>
											)}
										</div>
									);
								})}

								{complexEntries.length > 0 && (
									<div className="v3-json-complex-strip">
										{complexEntries.map(([k, desc]) => {
											const cKey = `${ln}:${k}`;
											const isOpen = expandedComplex[cKey] === true || visibleSet.has(k);
											return (
												<div key={k} className="v3-json-complex-item">
													<button
														type="button"
														className={`v3-json-complex-toggle ${isOpen ? "open" : ""}`}
														onClick={() =>
															setExpandedComplex((prev) => ({ ...prev, [cKey]: !isOpen }))
														}
													>
														{isOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
														<span>{k}</span>
														<em>{desc}</em>
													</button>
													{isOpen && (
														<div className="v3-json-inline-tree">
															<LazyJsonBranch
																scope={scope}
																relPath={relPath}
																line={ln}
																nodePath={k}
																depth={0}
																toast={toast}
															/>
														</div>
													)}
												</div>
											);
										})}
									</div>
								)}
							</div>
						);
					})
				)}
			</div>

			{/* 底部分页条 */}
			{!activeQuery && total > 0 && (
				<div className="v3-json-pager">
					<button
						type="button"
						className="ws-pill-btn"
						disabled={safePage <= 1}
						onClick={() => setPage(1)}
					>
						{t("首页")}
					</button>
					<button
						type="button"
						className="ws-pill-btn"
						disabled={safePage <= 1}
						onClick={() => setPage((p) => Math.max(1, p - 1))}
					>
						<IconChevronLeft size={12} /> {t("上一页")}
					</button>
					<form
						className="v3-json-page-jump"
						onSubmit={(e) => {
							e.preventDefault();
							const n = Number.parseInt(pageJumpInput, 10);
							if (Number.isFinite(n)) setPage(Math.max(1, Math.min(totalPages, n)));
						}}
					>
						<span>{t("第")}</span>
						<input
							type="text"
							inputMode="numeric"
							className="v3-json-page-input"
							value={pageJumpInput}
							onChange={(e) => setPageJumpInput(e.target.value)}
						/>
						<span>{t("/ {total} 页（共 {rows} 条）", { total: totalPages, rows: total })}</span>
					</form>
					<button
						type="button"
						className="ws-pill-btn"
						disabled={safePage >= totalPages}
						onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
					>
						{t("下一页")} <IconChevronRight size={12} />
					</button>
					<button
						type="button"
						className="ws-pill-btn"
						disabled={safePage >= totalPages}
						onClick={() => setPage(totalPages)}
					>
						{t("末页")}
					</button>
				</div>
			)}
		</div>
	);
}

// ============================================================================
// 2. JSON 懒分块可折叠树视图（[0..49] 分块 + 全树搜索 + 长文块展开 + 路径复制）
// ============================================================================

function JsonTreeExplorer({
	scope,
	relPath,
	inspect,
	revisionKey,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	inspect: JsonInspectResult;
	revisionKey: number;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [queryInput, setQueryInput] = useState("");
	const [activeQuery, setActiveQuery] = useState("");
	const [searchRegex, setSearchRegex] = useState(false);
	const [searchCase, setSearchCase] = useState(false);
	const [searchOffset, setSearchOffset] = useState(0);
	const [searchRes, setSearchRes] = useState<JsonSearchResult | null>(null);
	const [searchLoading, setSearchLoading] = useState(false);
	const [focusedNodePath, setFocusedNodePath] = useState<string | null>(null);
	const [focusedNodeRes, setFocusedNodeRes] = useState<JsonNodeResult | null>(null);

	useEffect(() => {
		setQueryInput("");
		setActiveQuery("");
		setSearchRes(null);
		setFocusedNodePath(null);
		setFocusedNodeRes(null);
	}, [relPath]);

	useEffect(() => {
		if (!activeQuery) {
			setSearchRes(null);
			return;
		}
		let alive = true;
		setSearchLoading(true);
		void fsJsonQuery<JsonSearchResult>(scope, relPath, {
			action: "search",
			q: activeQuery,
			regex: searchRegex,
			caseSensitive: searchCase,
			offset: searchOffset,
			limit: 30,
		})
			.then((res) => {
				if (alive) setSearchRes(res);
			})
			.catch((err) => {
				if (alive) toast("error", err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (alive) setSearchLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [scope, relPath, revisionKey, activeQuery, searchRegex, searchCase, searchOffset, toast]);

	const openHitPath = async (hitPath: string) => {
		setFocusedNodePath(hitPath);
		try {
			const res = await fsJsonQuery<JsonNodeResult>(scope, relPath, {
				action: "get",
				nodePath: hitPath,
				charOffset: 0,
				charLimit: 32_000,
			});
			setFocusedNodeRes(res);
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const runSearch = () => {
		setSearchOffset(0);
		setActiveQuery(queryInput.trim());
	};

	const clearSearch = () => {
		setQueryInput("");
		setActiveQuery("");
		setSearchOffset(0);
		setSearchRes(null);
		setFocusedNodePath(null);
		setFocusedNodeRes(null);
	};

	return (
		<div className="v3-json-stream-wrap">
			<div className="v3-json-controls">
				<div className="v3-json-search-box">
					<IconSearch size={13} />
					<input
						type="text"
						className="v3-json-search-input"
						value={queryInput}
						placeholder={t("搜索 JSON 键值内容（回车检索）…")}
						onChange={(e) => setQueryInput(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") runSearch();
							else if (e.key === "Escape" && activeQuery) clearSearch();
						}}
					/>
					{queryInput && (
						<button type="button" className="v3-json-icon-mini" title={t("清空搜索")} onClick={clearSearch}>
							<IconClose size={12} />
						</button>
					)}
					<button
						type="button"
						className={`v3-json-flag-btn ${searchCase ? "active" : ""}`}
						title={t("区分大小写")}
						onClick={() => setSearchCase((v) => !v)}
					>
						Aa
					</button>
					<button
						type="button"
						className={`v3-json-flag-btn ${searchRegex ? "active" : ""}`}
						title={t("正则表达式")}
						onClick={() => setSearchRegex((v) => !v)}
					>
						.*
					</button>
					<button type="button" className="ws-pill-btn primary" onClick={runSearch}>
						{t("搜索")}
					</button>
				</div>
			</div>

			<div className="v3-json-cards-scroll">
				{activeQuery ? (
					searchLoading ? (
						<div className="fs-empty-state">{t("正在检索…")}</div>
					) : !searchRes || searchRes.matches.length === 0 ? (
						<div className="fs-empty-state">{t("未找到包含「{q}」的节点。", { q: activeQuery })}</div>
					) : (
						<>
							<div className="v3-json-search-summary">
								<span>{t("找到 {n} 处匹配节点", { n: searchRes.returned })}</span>
								<button type="button" className="ws-pill-btn" onClick={clearSearch}>
									{t("返回结构树")}
								</button>
							</div>
							{focusedNodePath && focusedNodeRes && (
								<div className="v3-json-card highlight">
									<div className="v3-json-card-head">
										<code className="v3-json-path-code">{focusedNodePath}</code>
										<div className="v3-json-card-acts">
											<button
												type="button"
												className="ws-pill-btn"
												onClick={() => copyTextSafe(focusedNodePath, toast)}
											>
												{t("复制路径")}
											</button>
											<button
												type="button"
												className="v3-json-icon-mini"
												onClick={() => {
													setFocusedNodePath(null);
													setFocusedNodeRes(null);
												}}
											>
												<IconClose size={12} />
											</button>
										</div>
									</div>
									<div className="v3-json-text-body">
										{focusedNodeRes.type === "string"
											? focusedNodeRes.text
											: String(focusedNodeRes.value ?? "")}
									</div>
								</div>
							)}
							{searchRes.matches.map((m: JsonSearchMatch, idx) => (
								<div key={`${m.path}-${idx}`} className="v3-json-card v3-json-hit-card">
									<div className="v3-json-card-head">
										<code className="v3-json-path-code">{m.path}</code>
										<div className="v3-json-card-acts">
											<button
												type="button"
												className="ws-pill-btn"
												onClick={() => copyTextSafe(m.path, toast)}
											>
												{t("复制路径")}
											</button>
											<button
												type="button"
												className="ws-pill-btn primary"
												onClick={() => void openHitPath(m.path)}
											>
												{t("查看完整值")}
											</button>
										</div>
									</div>
									<div className="v3-json-text-body">{m.snippet}</div>
								</div>
							))}
							{(searchOffset > 0 || searchRes.hasMore) && (
								<div className="v3-json-pager">
									<button
										type="button"
										className="ws-pill-btn"
										disabled={searchOffset <= 0}
										onClick={() => setSearchOffset(Math.max(0, searchOffset - 30))}
									>
										{t("上一批命中")}
									</button>
									<button
										type="button"
										className="ws-pill-btn"
										disabled={!searchRes.hasMore}
										onClick={() => setSearchOffset(searchRes.nextOffset ?? searchOffset + 30)}
									>
										{t("下一批命中")}
									</button>
								</div>
							)}
						</>
					)
				) : inspect.rootType === "object" || inspect.rootType === "array" ? (
					<div className="v3-json-tree-root">
						<LazyJsonBranch
							scope={scope}
							relPath={relPath}
							nodePath=""
							depth={0}
							toast={toast}
							revisionKey={revisionKey}
						/>
					</div>
				) : (
					<LazyJsonStringLeaf scope={scope} relPath={relPath} nodePath="" toast={toast} />
				)}
			</div>
		</div>
	);
}

// ---------------- 通用懒分块树节点（供 JSON 主树与 JSONL 内联折叠大字段共用） ----------------

export function LazyJsonBranch({
	scope,
	relPath,
	line,
	nodePath,
	depth,
	toast,
	revisionKey = 0,
}: {
	scope: FsScope;
	relPath: string;
	line?: number;
	nodePath: string;
	depth: number;
	toast: (level: "info" | "warning" | "error", text: string) => void;
	revisionKey?: number;
}) {
	const [loading, setLoading] = useState(true);
	const [node, setNode] = useState<JsonNodeResult | null>(null);
	const [errMsg, setErrMsg] = useState<string | null>(null);
	const [openChunks, setOpenChunks] = useState<Record<number, boolean>>({ 0: true });

	useEffect(() => {
		let alive = true;
		setLoading(true);
		setErrMsg(null);
		void fsJsonQuery<JsonNodeResult>(scope, relPath, {
			action: "get",
			...(line !== undefined ? { line } : {}),
			nodePath,
			childOffset: 0,
			childLimit: TREE_CHUNK_SIZE,
			previewChars: 240,
		})
			.then((res) => {
				if (alive) setNode(res);
			})
			.catch((e) => {
				if (alive) setErrMsg(e instanceof Error ? e.message : String(e));
			})
			.finally(() => {
				if (alive) setLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [scope, relPath, line, nodePath, revisionKey]);

	if (loading) return <div className="v3-json-tree-hint">{t("读取节点中…")}</div>;
	if (errMsg) return <div className="v3-json-error-msg">{errMsg}</div>;
	if (!node) return null;

	const total = node.totalChildren ?? 0;
	if (total === 0) {
		return (
			<div className="v3-json-tree-hint">
				{node.type === "array" ? "[]" : "{}"}
			</div>
		);
	}

	// 不足单块（≤50 项）直接平铺渲染；超过 50 项按 [0..49] / [50..99] 分块按需懒加载
	if (total <= TREE_CHUNK_SIZE) {
		return (
			<div className="v3-json-tree-list">
				{(node.children ?? []).map((child) => (
					<JsonTreeRow
						key={String(child.key)}
						scope={scope}
						relPath={relPath}
						line={line}
						child={child}
						depth={depth}
						toast={toast}
					/>
				))}
			</div>
		);
	}

	const chunkCount = Math.ceil(total / TREE_CHUNK_SIZE);
	return (
		<div className="v3-json-tree-list">
			{Array.from({ length: chunkCount }, (_, cIdx) => {
				const start = cIdx * TREE_CHUNK_SIZE;
				const end = Math.min(total - 1, start + TREE_CHUNK_SIZE - 1);
				const isOpen = openChunks[cIdx] === true;
				return (
					<div key={cIdx} className="v3-json-chunk-group">
						<button
							type="button"
							className="v3-json-chunk-btn"
							onClick={() => setOpenChunks((prev) => ({ ...prev, [cIdx]: !isOpen }))}
						>
							{isOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
							<span>[{start}…{end}]</span>
							<em>{t("{n} 项", { n: end - start + 1 })}</em>
						</button>
						{isOpen && (
							<div className="v3-json-tree-indent">
								{cIdx === 0 && node.children ? (
									node.children.map((child) => (
										<JsonTreeRow
											key={String(child.key)}
											scope={scope}
											relPath={relPath}
											line={line}
											child={child}
											depth={depth + 1}
											toast={toast}
										/>
									))
								) : (
									<LazyJsonChunkSlice
										scope={scope}
										relPath={relPath}
										line={line}
										nodePath={nodePath}
										childOffset={start}
										depth={depth + 1}
										toast={toast}
									/>
								)}
							</div>
						)}
					</div>
				);
			})}
		</div>
	);
}

function LazyJsonChunkSlice({
	scope,
	relPath,
	line,
	nodePath,
	childOffset,
	depth,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	line?: number;
	nodePath: string;
	childOffset: number;
	depth: number;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [children, setChildren] = useState<JsonNodeChildSummary[] | null>(null);
	const [errMsg, setErrMsg] = useState<string | null>(null);

	useEffect(() => {
		let alive = true;
		void fsJsonQuery<JsonNodeResult>(scope, relPath, {
			action: "get",
			...(line !== undefined ? { line } : {}),
			nodePath,
			childOffset,
			childLimit: TREE_CHUNK_SIZE,
			previewChars: 240,
		})
			.then((res) => {
				if (alive) setChildren(res.children ?? []);
			})
			.catch((e) => {
				if (alive) setErrMsg(e instanceof Error ? e.message : String(e));
			});
		return () => {
			alive = false;
		};
	}, [scope, relPath, line, nodePath, childOffset]);

	if (errMsg) return <div className="v3-json-error-msg">{errMsg}</div>;
	if (!children) return <div className="v3-json-tree-hint">{t("读取分块中…")}</div>;
	return (
		<>
			{children.map((child) => (
				<JsonTreeRow
					key={String(child.key)}
					scope={scope}
					relPath={relPath}
					line={line}
					child={child}
					depth={depth}
					toast={toast}
				/>
			))}
		</>
	);
}

function JsonTreeRow({
	scope,
	relPath,
	line,
	child,
	depth,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	line?: number;
	child: JsonNodeChildSummary;
	depth: number;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const expandable =
		child.type === "array" ||
		child.type === "object" ||
		(child.type === "string" && (child.truncated || child.isMultiline || (child.chars ?? 0) > 80));

	const copyPathStr = line !== undefined ? `[${line}].${child.path}` : child.path;

	return (
		<div className="v3-json-row-wrap">
			<div className="v3-json-row">
				{expandable ? (
					<button
						type="button"
						className="v3-json-caret"
						aria-label={open ? t("收起") : t("展开")}
						onClick={() => setOpen((v) => !v)}
					>
						{open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
					</button>
				) : (
					<span className="v3-json-caret-spacer" />
				)}
				<span
					className={`v3-json-key ${expandable ? "clickable" : ""}`}
					onClick={() => expandable && setOpen((v) => !v)}
				>
					{typeof child.key === "number" ? `[${child.key}]` : child.key}
				</span>
				<span className="v3-json-colon">:</span>
				{child.type === "array" || child.type === "object" ? (
					<span className="v3-json-val complex" onClick={() => setOpen((v) => !v)}>
						{child.preview}
					</span>
				) : child.type === "string" ? (
					<span
						className={`v3-json-val str ${expandable ? "clickable" : ""}`}
						onClick={() => expandable && setOpen((v) => !v)}
					>
						{open ? t("（已展开 · {n} 字）", { n: child.chars ?? 0 }) : `"${child.preview.replace(/\r?\n/g, " ↵ ")}"`}
					</span>
				) : (
					<span className={`v3-json-val ${child.type}`}>{child.preview}</span>
				)}
				<button
					type="button"
					className="v3-json-row-copy"
					title={t("复制路径：{path}", { path: copyPathStr })}
					onClick={() => copyTextSafe(copyPathStr, toast)}
				>
					<IconCopy size={11} />
				</button>
			</div>

			{open && (
				<div className="v3-json-tree-indent">
					{child.type === "array" || child.type === "object" ? (
						<LazyJsonBranch
							scope={scope}
							relPath={relPath}
							line={line}
							nodePath={child.path}
							depth={depth + 1}
							toast={toast}
						/>
					) : child.type === "string" ? (
						<LazyJsonStringLeaf
							scope={scope}
							relPath={relPath}
							line={line}
							nodePath={child.path}
							toast={toast}
						/>
					) : null}
				</div>
			)}
		</div>
	);
}

export function LazyJsonStringLeaf({
	scope,
	relPath,
	line,
	nodePath,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	line?: number;
	nodePath: string;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [text, setText] = useState("");
	const [totalChars, setTotalChars] = useState(0);
	const [nextOffset, setNextOffset] = useState<number | undefined>(undefined);
	const [loading, setLoading] = useState(true);

	const fetchMore = useCallback(
		async (offset: number, append: boolean) => {
			setLoading(true);
			try {
				const res = await fsJsonQuery<JsonNodeResult>(scope, relPath, {
					action: "get",
					...(line !== undefined ? { line } : {}),
					nodePath,
					charOffset: offset,
					charLimit: 24_000,
				});
				setTotalChars(res.totalChars ?? (res.text?.length ?? 0));
				setText((prev) => (append ? prev + (res.text ?? "") : (res.text ?? "")));
				setNextOffset(res.hasMore ? res.nextCharOffset : undefined);
			} catch (e) {
				toast("error", e instanceof Error ? e.message : String(e));
			} finally {
				setLoading(false);
			}
		},
		[scope, relPath, line, nodePath, toast],
	);

	useEffect(() => {
		void fetchMore(0, false);
	}, [fetchMore]);

	return (
		<div className="v3-json-leaf-text">
			<div className="v3-json-text-body">{text}</div>
			<div className="v3-json-leaf-foot">
				<span>{t("已加载 {loaded} / {total} 字", { loaded: text.length, total: totalChars })}</span>
				<button type="button" className="ws-pill-btn" onClick={() => copyTextSafe(text, toast)}>
					{t("复制文本")}
				</button>
				{nextOffset !== undefined && (
					<button
						type="button"
						className="ws-pill-btn primary"
						disabled={loading}
						onClick={() => void fetchMore(nextOffset, true)}
					>
						{loading ? t("加载中…") : t("继续加载下文")}
					</button>
				)}
			</div>
		</div>
	);
}
