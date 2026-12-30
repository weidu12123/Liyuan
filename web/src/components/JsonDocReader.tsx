/**
 * 通用 JSON 人类友好阅读器组件（零业务字段名特判）：
 *
 * 1. `JsonCollectionReader`：左目录列表 + 右长文阅读区（Master-Detail），支持服务端分页、正倒序、
 *    全文检索直达整条记录、自动推选标题/标签/长文正文、长文字符级展开与复杂子字段懒展开。
 * 2. `JsonCollectionTable`：面向同构集合的横向对比表格，支持动态开关列、行点击直达阅读详情。
 * 3. `JsonDocumentReader`：面向非集合 JSON 与集合外层文档属性的清晰排版（长文自然段卡片 + 标签胶囊 + 属性表）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	fsJsonQuery,
	type FsScope,
	type JsonDetectedCollection,
	type JsonFieldStat,
	type JsonNodeResult,
	type JsonOverviewField,
	type JsonOverviewResult,
	type JsonSearchMatch,
	type JsonSearchResult,
	type JsonSliceItem,
	type JsonSliceResult,
} from "../api.ts";
import { t } from "../i18n/index.ts";
import {
	IconChevronDown,
	IconChevronLeft,
	IconChevronRight,
	IconClose,
	IconCopy,
	IconSearch,
} from "./icons.tsx";
import { copyTextSafe, LazyJsonBranch } from "./JsonExplorerView.tsx";

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH_RE = /^[0-9a-f_-]{20,}$/i;

function isPlainObj(v: unknown): v is Record<string, unknown> {
	return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function extractShortTagArray(v: unknown): string[] | null {
	if (!Array.isArray(v) || v.length === 0 || v.length > 36) return null;
	const out: string[] = [];
	for (const item of v) {
		if (typeof item === "string") {
			const s = item.trim();
			if (!s || s.length > 56 || s.includes("\n")) return null;
			out.push(s);
		} else if (typeof item === "number" || typeof item === "boolean") {
			out.push(String(item));
		} else {
			return null;
		}
	}
	return out.length > 0 ? out : null;
}

function isLongProseString(s: string): boolean {
	return s.length >= 90 || (s.includes("\n") && s.length >= 24);
}

function formatScalarCompact(v: unknown): string {
	if (v === null) return "null";
	if (v === undefined) return "";
	if (typeof v === "boolean") return v ? "true" : "false";
	if (typeof v === "number") return String(v);
	if (typeof v === "string") return v.replace(/\r?\n/g, " ↵ ");
	if (Array.isArray(v)) {
		const tags = extractShortTagArray(v);
		if (tags) return tags.slice(0, 4).join(" · ") + (tags.length > 4 ? ` +${tags.length - 4}` : "");
		return `[${v.length}]`;
	}
	if (isPlainObj(v)) return `{${Object.keys(v).length}}`;
	return String(v);
}

/**
 * 纯数据结构特征推选最适合作为列表标题的短文本字段（零字段名硬编码）：
 * 优先：单行字符串 + 高非空率 + 高区分度（排除枚举值与 UUID/纯数字哈希）。
 */
function pickTitleField(fieldStats: JsonFieldStat[], items: JsonSliceItem[]): string | null {
	const candidates = fieldStats.filter(
		(f) =>
			!f.isComplex &&
			!f.isMultiline &&
			f.types.includes("string") &&
			f.avgChars >= 1 &&
			f.avgChars <= 96 &&
			f.presenceCount / Math.max(1, f.sampleCount) >= 0.35,
	);
	if (candidates.length === 0) return null;

	const objs = items.map((it) => it.value).filter(isPlainObj);
	let bestField: string | null = null;
	let bestScore = -Infinity;

	for (const f of candidates) {
		let score = (f.presenceCount / Math.max(1, f.sampleCount)) * 30;
		if (f.avgChars >= 2 && f.avgChars <= 42) score += 20;
		else if (f.avgChars > 60) score -= 10;

		if (objs.length > 0) {
			const nonEmpty: string[] = [];
			let uuidLike = 0;
			let slugLike = 0;
			let hasCjkOrSpace = 0;
			for (const o of objs) {
				const v = o[f.name];
				if (typeof v === "string") {
					const s = v.trim();
					if (s) {
						nonEmpty.push(s);
						if (UUID_LIKE_RE.test(s) || HEX_HASH_RE.test(s)) uuidLike += 1;
						else if (/^[a-z0-9_.-]+$/i.test(s) && !s.includes(" ")) slugLike += 1;
						if (/[\u4e00-\u9fff\s]/.test(s)) hasCjkOrSpace += 1;
					}
				}
			}
			const nonEmptyRatio = nonEmpty.length / objs.length;
			const uniqueRatio = nonEmpty.length > 0 ? new Set(nonEmpty).size / nonEmpty.length : 0;
			score += nonEmptyRatio * 40;
			// 高区分度更像标题，低区分度（如 3 种固定枚举值）降权
			if (objs.length >= 3 && uniqueRatio <= 0.25) score -= 35;
			else score += uniqueRatio * 35;
			if (nonEmpty.length > 0) {
				if (uuidLike / nonEmpty.length >= 0.5) score -= 55;
				if (slugLike / nonEmpty.length >= 0.8 && hasCjkOrSpace === 0) score -= 15;
				if (hasCjkOrSpace / nonEmpty.length >= 0.3) score += 18;
			}
		}

		if (score > bestScore) {
			bestScore = score;
			bestField = f.name;
		}
	}
	return bestField;
}

/** 纯数据结构特征推选长文正文候选字段（按平均字数降序） */
function pickProseFieldNames(fieldStats: JsonFieldStat[]): string[] {
	return fieldStats
		.filter((f) => !f.isComplex && f.types.includes("string") && (f.isMultiline || f.maxChars >= 80 || f.avgChars >= 48))
		.sort((a, b) => b.avgChars - a.avgChars || b.maxChars - a.maxChars)
		.map((f) => f.name);
}

/** 推选适合在目录列表里作副标展示的短标签数组或低基数状态字段 */
function pickListHintFields(fieldStats: JsonFieldStat[], titleField: string | null): string[] {
	const out: string[] = [];
	for (const f of fieldStats) {
		if (f.name === titleField) continue;
		if (f.types.length === 1 && f.types[0] === "boolean") {
			out.push(f.name);
		} else if (!f.isComplex && !f.isMultiline && f.types.includes("string") && f.avgChars <= 20) {
			out.push(f.name);
		}
		if (out.length >= 3) break;
	}
	return out;
}

function getItemBadgeLabel(item: JsonSliceItem): string {
	if (item.key !== undefined) return `#${item.key}`;
	if (item.index !== undefined) return `#${item.index + 1}`;
	if (item.line !== undefined) return `#${item.line}`;
	return item.path || "$";
}

function getItemTitle(item: JsonSliceItem, titleField: string | null): string {
	if (isPlainObj(item.value)) {
		if (titleField) {
			const v = item.value[titleField];
			if (typeof v === "string" && v.trim()) return v.trim();
		}
		// 兜底：挑本条中第一个非空短单行字符串
		for (const v of Object.values(item.value)) {
			if (typeof v === "string") {
				const s = v.trim();
				if (s && !s.includes("\n") && s.length <= 72 && !UUID_LIKE_RE.test(s)) return s;
			}
		}
	}
	return getItemBadgeLabel(item);
}

function getItemSnippet(item: JsonSliceItem, proseFields: string[], titleField: string | null): string {
	if (!isPlainObj(item.value)) {
		const s = formatScalarCompact(item.value);
		return s.length > 90 ? `${s.slice(0, 90)}…` : s;
	}
	for (const f of proseFields) {
		const v = item.value[f];
		if (typeof v === "string" && v.trim()) {
			const clean = v.trim().replace(/\s+/g, " ");
			return clean.length > 90 ? `${clean.slice(0, 90)}…` : clean;
		}
	}
	// 无长文本时，拼短标量或标签摘要
	const parts: string[] = [];
	for (const [k, v] of Object.entries(item.value)) {
		if (k === titleField) continue;
		const tags = extractShortTagArray(v);
		if (tags) {
			parts.push(tags.slice(0, 3).join(" / "));
			break;
		}
		if (typeof v === "string" && v.trim() && !UUID_LIKE_RE.test(v.trim())) {
			parts.push(v.trim().replace(/\s+/g, " ").slice(0, 56));
		}
		if (parts.length >= 2) break;
	}
	return parts.join(" · ");
}

function nodeChildrenToRecord(res: JsonNodeResult): {
	value: unknown;
	truncatedFields: Record<string, number>;
	collapsedFields: Record<string, string>;
} {
	if (res.type === "object" && res.children) {
		const obj: Record<string, unknown> = {};
		const truncatedFields: Record<string, number> = {};
		const collapsedFields: Record<string, string> = {};
		for (const c of res.children) {
			const k = String(c.key);
			if (c.type === "string") {
				obj[k] = c.value !== undefined ? c.value : c.preview;
				if (c.truncated && c.chars !== undefined) {
					truncatedFields[k] = c.chars;
				}
			} else if (c.type === "array" || c.type === "object") {
				obj[k] = c.preview;
				collapsedFields[k] = c.preview;
			} else {
				obj[k] = c.value;
			}
		}
		return { value: obj, truncatedFields, collapsedFields };
	}
	if (res.type === "string") {
		const truncatedFields: Record<string, number> = {};
		if (res.hasMore && res.totalChars) truncatedFields.$ = res.totalChars;
		return { value: res.text ?? "", truncatedFields, collapsedFields: {} };
	}
	return { value: res.value ?? null, truncatedFields: {}, collapsedFields: {} };
}

function buildChildNodePath(parentPath: string, key: string): string {
	if (/^[A-Za-z_$\u4e00-\u9fff][\w$\u4e00-\u9fff-]*$/.test(key)) {
		return parentPath ? `${parentPath}.${key}` : key;
	}
	return `${parentPath}[${JSON.stringify(key)}]`;
}

// ============================================================================
// 单条记录详情阅读面板（供集合 Master-Detail 与搜索命中直达共用）
// ============================================================================

function JsonRecordDetailPane({
	scope,
	relPath,
	item,
	titleField,
	proseFieldSet,
	loading = false,
	onMobileBack,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	item: JsonSliceItem | null;
	titleField: string | null;
	proseFieldSet: Set<string>;
	loading?: boolean;
	onMobileBack?: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [expandedTexts, setExpandedTexts] = useState<Record<string, { text: string; loading: boolean }>>({});
	const [expandedComplex, setExpandedComplex] = useState<Record<string, boolean>>({});
	const [showAllProps, setShowAllProps] = useState(false);

	useEffect(() => {
		setExpandedTexts({});
		setExpandedComplex({});
		setShowAllProps(false);
	}, [item?.path, relPath]);

	const expandFullText = async (fieldKey: string) => {
		if (!item) return;
		const fullPath = fieldKey === "$" ? item.path : buildChildNodePath(item.path, fieldKey);
		setExpandedTexts((prev) => ({ ...prev, [fieldKey]: { text: "", loading: true } }));
		try {
			let acc = "";
			let charOffset = 0;
			for (let guard = 0; guard < 40; guard++) {
				const res = await fsJsonQuery<JsonNodeResult>(scope, relPath, {
					action: "get",
					nodePath: fullPath,
					charOffset,
					charLimit: 32_000,
				});
				acc += res.text ?? "";
				if (!res.hasMore || res.nextCharOffset === undefined) break;
				charOffset = res.nextCharOffset;
			}
			setExpandedTexts((prev) => ({ ...prev, [fieldKey]: { text: acc, loading: false } }));
		} catch (err) {
			setExpandedTexts((prev) => {
				const copy = { ...prev };
				delete copy[fieldKey];
				return copy;
			});
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	if (loading) {
		return (
			<div className="v3-json-detail">
				<div className="fs-empty-state">{t("读取条目详情中…")}</div>
			</div>
		);
	}

	if (!item) {
		return (
			<div className="v3-json-detail">
				<div className="fs-empty-state">{t("从左侧选择一条记录即可阅读完整内容")}</div>
			</div>
		);
	}

	const title = getItemTitle(item, titleField);
	const badge = getItemBadgeLabel(item);
	const obj = isPlainObj(item.value) ? item.value : null;

	const tagFields: Array<{ key: string; tags: string[] }> = [];
	const proseEntries: Array<{ key: string; text: string; totalChars?: number }> = [];
	const nonEmptyProps: Array<{ key: string; value: unknown }> = [];
	const emptyProps: Array<{ key: string; value: unknown }> = [];
	const complexFields: Array<{ key: string; desc: string; path: string }> = [];

	if (obj) {
		for (const [k, v] of Object.entries(obj)) {
			const collapsedDesc = item.collapsedFields?.[k];
			if (collapsedDesc || (v && typeof v === "object")) {
				const tags = !collapsedDesc ? extractShortTagArray(v) : null;
				if (tags) {
					tagFields.push({ key: k, tags });
				} else {
					const desc =
						collapsedDesc ??
						(Array.isArray(v) ? `Array(${v.length})` : `Object(${Object.keys(v as object).length})`);
					complexFields.push({ key: k, desc, path: buildChildNodePath(item.path, k) });
				}
				continue;
			}
			if (typeof v === "string") {
				const truncTotal = item.truncatedFields?.[k];
				if (truncTotal !== undefined || proseFieldSet.has(k) || isLongProseString(v)) {
					if (v.length > 0 || truncTotal !== undefined) {
						proseEntries.push({ key: k, text: v, totalChars: truncTotal });
					} else {
						emptyProps.push({ key: k, value: v });
					}
				} else if (v.trim() === "") {
					emptyProps.push({ key: k, value: v });
				} else {
					nonEmptyProps.push({ key: k, value: v });
				}
				continue;
			}
			if (v === null || v === undefined || v === false) {
				emptyProps.push({ key: k, value: v });
			} else {
				nonEmptyProps.push({ key: k, value: v });
			}
		}
		// 正文块按字数降序排列，最重要的长文最先映入眼帘
		proseEntries.sort((a, b) => (b.totalChars ?? b.text.length) - (a.totalChars ?? a.text.length));
	}

	const primaryCopyText = proseEntries.length > 0
		? proseEntries.map((p) => (expandedTexts[p.key] && !expandedTexts[p.key]!.loading ? expandedTexts[p.key]!.text : p.text)).join("\n\n")
		: JSON.stringify(item.value, null, 2);

	const allProps = [...nonEmptyProps, ...emptyProps];
	const visibleProps = showAllProps ? allProps : nonEmptyProps.slice(0, 10);
	const hiddenPropsCount = allProps.length - visibleProps.length;

	return (
		<div className="v3-json-detail">
			<div className="v3-json-detail-head">
				<div className="v3-json-detail-title-row">
					{onMobileBack && (
						<button type="button" className="v3-json-mobile-back" onClick={onMobileBack}>
							<IconChevronLeft size={14} />
							<span>{t("目录")}</span>
						</button>
					)}
					<span className="v3-json-line-badge">{badge}</span>
					<h3 className="v3-json-detail-title" title={title}>{title}</h3>
				</div>
				<div className="v3-json-detail-acts">
					<code className="v3-json-path-code" title={item.path}>{item.path || "$"}</code>
					<button
						type="button"
						className="ws-pill-btn"
						title={t("复制节点路径")}
						onClick={() => copyTextSafe(item.path || "$", toast)}
					>
						<IconCopy size={11} /> {t("路径")}
					</button>
					<button
						type="button"
						className="ws-pill-btn"
						title={t("复制当前正文")}
						onClick={() => copyTextSafe(primaryCopyText, toast)}
					>
						<IconCopy size={11} /> {t("复制")}
					</button>
				</div>
			</div>

			<div className="v3-json-detail-scroll">
				{/* 1. 自动识别的短标签数组（关键词/标签胶囊，紧跟标题） */}
				{tagFields.length > 0 && (
					<div className="v3-json-tags-section">
						{tagFields.map((tf) => (
							<div key={tf.key} className="v3-json-tag-row">
								<span className="v3-json-tag-key">{tf.key}</span>
								<div className="v3-json-tag-list">
									{tf.tags.map((tag, idx) => (
										<span key={`${tf.key}-${idx}`} className="v3-json-tag-pill">
											{tag}
										</span>
									))}
								</div>
							</div>
						))}
					</div>
				)}

				{/* 2. 主长文阅读块（开屏即读，无需翻过几十个属性开关） */}
				{obj ? (
					proseEntries.length > 0 && (
						<div className="v3-json-prose-list">
							{proseEntries.map((pe) => {
								const exp = expandedTexts[pe.key];
								const displayText = exp && !exp.loading ? exp.text : pe.text;
								const isTrunc = pe.totalChars !== undefined && (!exp || exp.loading);
								const charCount = exp && !exp.loading ? exp.text.length : (pe.totalChars ?? pe.text.length);
								return (
									<section key={pe.key} className="v3-json-prose-block">
										<div className="v3-json-prose-head">
											<span className="v3-json-prose-key">{pe.key}</span>
											<div className="v3-json-prose-acts">
												<span className="v3-json-prose-count">{t("{n} 字", { n: charCount })}</span>
												<button
													type="button"
													className="v3-json-icon-mini"
													title={t("复制本段")}
													onClick={() => copyTextSafe(displayText, toast)}
												>
													<IconCopy size={12} />
												</button>
											</div>
										</div>
										<div className="v3-json-prose-body">{displayText}</div>
										{isTrunc && (
											<button
												type="button"
												className="v3-json-expand-btn"
												disabled={exp?.loading}
												onClick={() => void expandFullText(pe.key)}
											>
												{exp?.loading
													? t("加载全文中…")
													: t("展开全文（共 {n} 字）", { n: pe.totalChars ?? 0 })}
											</button>
										)}
									</section>
								);
							})}
						</div>
					)
				) : (
					<div className="v3-json-prose-block">
						<div className="v3-json-prose-body">
							{typeof item.value === "string" ? item.value : JSON.stringify(item.value, null, 2)}
						</div>
					</div>
				)}

				{/* 3. 标量属性紧凑网格（非空核心属性默认展示，其余一键展开） */}
				{allProps.length > 0 && (
					<section className="v3-json-props-section">
						<div className="v3-json-props-head">
							<span>{t("字段属性")}</span>
							{hiddenPropsCount > 0 && (
								<button
									type="button"
									className="v3-json-fields-reset"
									onClick={() => setShowAllProps((v) => !v)}
								>
									{showAllProps
										? t("仅看非空属性")
										: t("展开其余 {n} 项属性", { n: hiddenPropsCount })}
								</button>
							)}
						</div>
						<div className="v3-json-props-grid">
							{visibleProps.map((p) => {
								const isEmpty = p.value === "" || p.value === null || p.value === undefined;
								return (
									<div key={p.key} className={`v3-json-prop-cell ${isEmpty ? "muted" : ""}`}>
										<span className="v3-json-prop-k" title={p.key}>{p.key}</span>
										<span
											className={`v3-json-prop-v ${typeof p.value === "boolean" ? (p.value ? "bool-true" : "bool-false") : ""}`}
											title={formatScalarCompact(p.value)}
										>
											{isEmpty ? "—" : formatScalarCompact(p.value)}
										</span>
									</div>
								);
							})}
						</div>
					</section>
				)}

				{/* 4. 嵌套复杂对象/数组（按需懒展开，不丢任何深层数据） */}
				{complexFields.length > 0 && (
					<section className="v3-json-complex-section">
						<div className="v3-json-props-head">
							<span>{t("嵌套结构")}</span>
						</div>
						<div className="v3-json-complex-list">
							{complexFields.map((cf) => {
								const isOpen = Boolean(expandedComplex[cf.key]);
								return (
									<div key={cf.key} className="v3-json-inline-branch">
										<button
											type="button"
											className="v3-json-complex-toggle"
											onClick={() => setExpandedComplex((prev) => ({ ...prev, [cf.key]: !isOpen }))}
										>
											{isOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
											<span className="v3-json-complex-k">{cf.key}</span>
											<span className="v3-json-complex-desc">{cf.desc}</span>
										</button>
										{isOpen && (
											<div className="v3-json-inline-tree">
												<LazyJsonBranch
													scope={scope}
													relPath={relPath}
													nodePath={cf.path}
													depth={1}
													toast={toast}
												/>
											</div>
										)}
									</div>
								);
							})}
						</div>
					</section>
				)}
			</div>
		</div>
	);
}

// ============================================================================
// 1. 集合 Master-Detail 阅读视图（左目录 + 右正文 + 服务端搜索直达）
// ============================================================================

export function JsonCollectionReader({
	scope,
	relPath,
	collection,
	revisionKey,
	focusItemPath,
	onClearFocusPath,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	collection: JsonDetectedCollection;
	revisionKey: number;
	focusItemPath?: string | null;
	onClearFocusPath?: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [pageSize, setPageSize] = useState(30);
	const [page, setPage] = useState(1);
	const [reverse, setReverse] = useState(false);
	const [sliceRes, setSliceRes] = useState<JsonSliceResult | null>(null);
	const [sliceLoading, setSliceLoading] = useState(true);
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const [mobileShowDetail, setMobileShowDetail] = useState(false);

	// 服务端检索
	const [queryInput, setQueryInput] = useState("");
	const [activeQuery, setActiveQuery] = useState("");
	const [searchCase, setSearchCase] = useState(false);
	const [searchRegex, setSearchRegex] = useState(false);
	const [searchOffset, setSearchOffset] = useState(0);
	const [searchRes, setSearchRes] = useState<JsonSearchResult | null>(null);
	const [searchLoading, setSearchLoading] = useState(false);

	// 跨页直达记录（来自搜索点击或表格跳转）
	const [remoteItem, setRemoteItem] = useState<JsonSliceItem | null>(null);
	const [remoteLoading, setRemoteLoading] = useState(false);

	const colSig = `${relPath}::${collection.path}`;
	const prevColSigRef = useRef(colSig);

	useEffect(() => {
		if (prevColSigRef.current !== colSig) {
			prevColSigRef.current = colSig;
			setPage(1);
			setReverse(false);
			setSelectedPath(null);
			setMobileShowDetail(false);
			setQueryInput("");
			setActiveQuery("");
			setSearchOffset(0);
			setSearchRes(null);
			setRemoteItem(null);
		}
	}, [colSig]);

	const totalPages = Math.max(1, Math.ceil(collection.count / pageSize));
	const safePage = Math.min(page, totalPages);

	// 加载当前页记录（不折叠复杂字段以便展示短标签数组，单字段上限 8000 字）
	useEffect(() => {
		if (activeQuery) return;
		let alive = true;
		setSliceLoading(true);
		const offset = (safePage - 1) * pageSize;
		void fsJsonQuery<JsonSliceResult>(scope, relPath, {
			action: "slice",
			...(collection.path ? { nodePath: collection.path } : {}),
			offset,
			limit: pageSize,
			reverse,
			maxValueChars: 8000,
			collapseComplex: false,
		})
			.then((res) => {
				if (!alive) return;
				setSliceRes(res);
				setSelectedPath((prev) => {
					if (prev && res.items.some((it) => it.path === prev)) return prev;
					return res.items[0]?.path ?? null;
				});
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
	}, [scope, relPath, collection.path, revisionKey, safePage, pageSize, reverse, activeQuery, toast]);

	// 服务端检索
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
			...(collection.path ? { nodePath: collection.path } : {}),
			caseSensitive: searchCase,
			regex: searchRegex,
			offset: searchOffset,
			limit: 30,
		})
			.then((res) => {
				if (!alive) return;
				setSearchRes(res);
				const first = res.matches[0];
				if (first) {
					void loadRecordByPath(first.recordPath || first.path);
				} else {
					setRemoteItem(null);
				}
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
	}, [scope, relPath, collection.path, revisionKey, activeQuery, searchCase, searchRegex, searchOffset, toast]);

	const loadRecordByPath = useCallback(
		async (targetPath: string) => {
			setSelectedPath(targetPath);
			setRemoteLoading(true);
			try {
				const res = await fsJsonQuery<JsonNodeResult>(scope, relPath, {
					action: "get",
					nodePath: targetPath,
					childOffset: 0,
					childLimit: 120,
					previewChars: 8000,
				});
				const converted = nodeChildrenToRecord(res);
				const seg = targetPath.split(".").pop() ?? targetPath;
				setRemoteItem({
					key: seg.replace(/^.*\[["']?([^"'\]]+)["']?\]$/, "$1"),
					path: targetPath,
					value: converted.value,
					...(Object.keys(converted.truncatedFields).length > 0 ? { truncatedFields: converted.truncatedFields } : {}),
					...(Object.keys(converted.collapsedFields).length > 0 ? { collapsedFields: converted.collapsedFields } : {}),
				});
			} catch (err) {
				toast("error", err instanceof Error ? err.message : String(err));
			} finally {
				setRemoteLoading(false);
			}
		},
		[scope, relPath, toast],
	);

	// 响应外部跳转（如从表格视图点击某行直达阅读）
	useEffect(() => {
		if (!focusItemPath) return;
		const localHit = sliceRes?.items.find((it) => it.path === focusItemPath);
		if (localHit) {
			setSelectedPath(localHit.path);
			setRemoteItem(null);
			setMobileShowDetail(true);
		} else {
			setMobileShowDetail(true);
			void loadRecordByPath(focusItemPath);
		}
		onClearFocusPath?.();
	}, [focusItemPath, sliceRes, loadRecordByPath, onClearFocusPath]);

	const items = sliceRes?.items ?? [];
	const titleField = useMemo(() => pickTitleField(collection.fieldStats, items), [collection.fieldStats, items]);
	const proseFields = useMemo(() => pickProseFieldNames(collection.fieldStats), [collection.fieldStats]);
	const proseFieldSet = useMemo(() => new Set(proseFields), [proseFields]);
	const hintFields = useMemo(() => pickListHintFields(collection.fieldStats, titleField), [collection.fieldStats, titleField]);

	const activeItem = useMemo(() => {
		if (activeQuery) return remoteItem;
		const hit = items.find((it) => it.path === selectedPath);
		if (hit) return hit;
		if (remoteItem && remoteItem.path === selectedPath) return remoteItem;
		return items[0] ?? null;
	}, [activeQuery, remoteItem, items, selectedPath]);

	const runSearch = () => {
		setSearchOffset(0);
		setActiveQuery(queryInput.trim());
	};

	const clearSearch = () => {
		setQueryInput("");
		setActiveQuery("");
		setSearchOffset(0);
		setSearchRes(null);
		setRemoteItem(null);
	};

	const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
		if (activeQuery || items.length === 0) return;
		const curIdx = items.findIndex((it) => it.path === selectedPath);
		if (e.key === "ArrowDown") {
			e.preventDefault();
			const next = items[Math.min(items.length - 1, curIdx + 1)];
			if (next) {
				setSelectedPath(next.path);
				setRemoteItem(null);
			}
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			const prev = items[Math.max(0, curIdx - 1)];
			if (prev) {
				setSelectedPath(prev.path);
				setRemoteItem(null);
			}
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
						placeholder={t("搜索当前集合内任意标题或正文（回车检索）…")}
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
							<option value={20}>{t("20 条/页")}</option>
							<option value={30}>{t("30 条/页")}</option>
							<option value={50}>{t("50 条/页")}</option>
						</select>
					</div>
				)}
			</div>

			{/* 左右分栏 Master-Detail 主体 */}
			<div className={`v3-json-split ${mobileShowDetail ? "mobile-detail" : ""}`}>
				<div className="v3-json-master" tabIndex={0} onKeyDown={handleListKeyDown}>
					{activeQuery ? (
						<>
							<div className="v3-json-master-bar">
								<span>
									{searchLoading
										? t("检索中…")
										: t("命中 {n} 处", { n: searchRes?.returned ?? 0 })}
								</span>
								<button type="button" className="v3-json-fields-reset" onClick={clearSearch}>
									{t("返回目录")}
								</button>
							</div>
							<div className="v3-json-master-list">
								{searchLoading ? (
									<div className="v3-json-master-empty">{t("正在检索…")}</div>
								) : !searchRes || searchRes.matches.length === 0 ? (
									<div className="v3-json-master-empty">{t("未找到包含「{q}」的内容", { q: activeQuery })}</div>
								) : (
									searchRes.matches.map((m: JsonSearchMatch, idx) => {
										const targetPath = m.recordPath || m.path;
										const isActive = selectedPath === targetPath;
										const metaValues = m.meta ? Object.values(m.meta).map(String) : [];
										return (
											<button
												key={`${m.path}-${idx}`}
												type="button"
												className={`v3-json-master-item ${isActive ? "active" : ""}`}
												onClick={() => {
													setMobileShowDetail(true);
													void loadRecordByPath(targetPath);
												}}
											>
												<div className="v3-json-master-item-top">
													<span className="v3-json-master-title">
														{metaValues[0] || targetPath}
													</span>
													<span className="v3-json-master-badge">{m.field}</span>
												</div>
												<div className="v3-json-master-snippet">{m.snippet}</div>
											</button>
										);
									})
								)}
							</div>
							{searchRes && (searchOffset > 0 || searchRes.hasMore) && (
								<div className="v3-json-master-pager">
									<button
										type="button"
										className="ws-pill-btn"
										disabled={searchOffset <= 0}
										onClick={() => setSearchOffset(Math.max(0, searchOffset - 30))}
									>
										{t("上一批")}
									</button>
									<button
										type="button"
										className="ws-pill-btn"
										disabled={!searchRes.hasMore}
										onClick={() => setSearchOffset(searchRes.nextOffset ?? searchOffset + 30)}
									>
										{t("下一批")}
									</button>
								</div>
							)}
						</>
					) : (
						<>
							<div className="v3-json-master-bar">
								<span>{t("共 {n} 条", { n: collection.count })}</span>
								<span>
									{t("第 {cur}/{total} 页", { cur: safePage, total: totalPages })}
								</span>
							</div>
							<div className="v3-json-master-list">
								{sliceLoading && items.length === 0 ? (
									<div className="v3-json-master-empty">{t("读取目录中…")}</div>
								) : items.length === 0 ? (
									<div className="v3-json-master-empty">{t("暂无记录")}</div>
								) : (
									items.map((item) => {
										const title = getItemTitle(item, titleField);
										const snippet = getItemSnippet(item, proseFields, titleField);
										const badge = getItemBadgeLabel(item);
										const isActive = activeItem?.path === item.path;
										const obj = isPlainObj(item.value) ? item.value : null;
										const firstHint = obj
											? hintFields.find((hf) => typeof obj[hf] === "string" && String(obj[hf]).trim())
											: undefined;
										return (
											<button
												key={item.path}
												type="button"
												className={`v3-json-master-item ${isActive ? "active" : ""}`}
												onClick={() => {
													setSelectedPath(item.path);
													setRemoteItem(null);
													setMobileShowDetail(true);
												}}
											>
												<div className="v3-json-master-item-top">
													<span className="v3-json-master-idx">{badge}</span>
													<span className="v3-json-master-title" title={title}>{title}</span>
													{firstHint && obj && (
														<span className="v3-json-master-badge">{String(obj[firstHint])}</span>
													)}
												</div>
												{snippet && <div className="v3-json-master-snippet">{snippet}</div>}
											</button>
										);
									})
								)}
							</div>
							{totalPages > 1 && (
								<div className="v3-json-master-pager">
									<button
										type="button"
										className="ws-pill-btn"
										disabled={safePage <= 1 || sliceLoading}
										onClick={() => setPage((p) => Math.max(1, p - 1))}
									>
										<IconChevronLeft size={12} /> {t("上一页")}
									</button>
									<span className="v3-json-pager-stat">
										{safePage} / {totalPages}
									</span>
									<button
										type="button"
										className="ws-pill-btn"
										disabled={safePage >= totalPages || sliceLoading}
										onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
									>
										{t("下一页")} <IconChevronRight size={12} />
									</button>
								</div>
							)}
						</>
					)}
				</div>

				<JsonRecordDetailPane
					scope={scope}
					relPath={relPath}
					item={activeItem}
					titleField={titleField}
					proseFieldSet={proseFieldSet}
					loading={remoteLoading || (!activeQuery && sliceLoading && !activeItem)}
					onMobileBack={() => setMobileShowDetail(false)}
					toast={toast}
				/>
			</div>
		</div>
	);
}

// ============================================================================
// 2. 集合表格视图（横向扫览与对比，点行直达阅读详情）
// ============================================================================

export function JsonCollectionTable({
	scope,
	relPath,
	collection,
	revisionKey,
	onOpenItem,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	collection: JsonDetectedCollection;
	revisionKey: number;
	onOpenItem: (itemPath: string) => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [pageSize, setPageSize] = useState(30);
	const [page, setPage] = useState(1);
	const [reverse, setReverse] = useState(false);
	const [sliceRes, setSliceRes] = useState<JsonSliceResult | null>(null);
	const [loading, setLoading] = useState(true);

	const defaultCols = useMemo(() => {
		const simple = collection.fieldStats.filter((f) => !f.isComplex);
		const picked: string[] = [];
		// 先放短标题/标量，最多 5 列，再附 1 列主长文预览
		const prose = pickProseFieldNames(collection.fieldStats);
		const proseSet = new Set(prose);
		for (const f of simple) {
			if (!proseSet.has(f.name) && picked.length < 5) picked.push(f.name);
		}
		if (prose[0] && !picked.includes(prose[0])) picked.push(prose[0]);
		if (picked.length === 0) return collection.fieldStats.slice(0, 6).map((f) => f.name);
		return picked;
	}, [collection.fieldStats]);

	const [visibleCols, setVisibleCols] = useState<string[]>(defaultCols);
	useEffect(() => {
		setVisibleCols(defaultCols);
		setPage(1);
	}, [relPath, collection.path, defaultCols]);

	const totalPages = Math.max(1, Math.ceil(collection.count / pageSize));
	const safePage = Math.min(page, totalPages);

	useEffect(() => {
		let alive = true;
		setLoading(true);
		void fsJsonQuery<JsonSliceResult>(scope, relPath, {
			action: "slice",
			...(collection.path ? { nodePath: collection.path } : {}),
			offset: (safePage - 1) * pageSize,
			limit: pageSize,
			reverse,
			fields: visibleCols.length > 0 ? visibleCols : undefined,
			maxValueChars: 240,
			collapseComplex: true,
		})
			.then((res) => {
				if (alive) setSliceRes(res);
			})
			.catch((err) => {
				if (alive) toast("error", err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (alive) setLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [scope, relPath, collection.path, revisionKey, safePage, pageSize, reverse, visibleCols, toast]);

	const visibleSet = useMemo(() => new Set(visibleCols), [visibleCols]);
	const toggleCol = (name: string) => {
		setVisibleCols((prev) => {
			if (prev.includes(name)) {
				const next = prev.filter((x) => x !== name);
				return next.length > 0 ? next : prev;
			}
			return [...prev, name];
		});
	};

	const items = sliceRes?.items ?? [];

	return (
		<div className="v3-json-stream-wrap">
			<div className="v3-json-fields-bar">
				<span className="v3-json-fields-label">{t("显示列：")}</span>
				{collection.fieldStats.slice(0, 24).map((f) => {
					const on = visibleSet.has(f.name);
					return (
						<button
							key={f.name}
							type="button"
							className={`v3-json-field-pill ${on ? "on" : ""} ${f.isComplex ? "complex" : ""}`}
							onClick={() => toggleCol(f.name)}
						>
							{f.name}
						</button>
					);
				})}
				<div style={{ marginLeft: "auto", display: "inline-flex", gap: 6, alignItems: "center" }}>
					<button
						type="button"
						className="v3-json-fields-reset"
						onClick={() => setReverse((r) => !r)}
					>
						{reverse ? t("当前倒序") : t("当前正序")}
					</button>
					<select
						className="v3-json-pagesize"
						value={pageSize}
						aria-label={t("每页条数")}
						onChange={(e) => {
							setPageSize(Number(e.target.value));
							setPage(1);
						}}
					>
						<option value={20}>{t("20 条/页")}</option>
						<option value={30}>{t("30 条/页")}</option>
						<option value={50}>{t("50 条/页")}</option>
					</select>
				</div>
			</div>

			<div className="v3-json-table-scroll">
				{loading && items.length === 0 ? (
					<div className="fs-empty-state">{t("正在读取表格数据…")}</div>
				) : items.length === 0 ? (
					<div className="fs-empty-state">{t("暂无记录")}</div>
				) : (
					<table className="v3-json-table">
						<thead>
							<tr>
								<th className="v3-json-th-idx">#</th>
								{visibleCols.map((col) => (
									<th key={col}>{col}</th>
								))}
							</tr>
						</thead>
						<tbody>
							{items.map((item) => {
								const obj = isPlainObj(item.value) ? item.value : null;
								return (
									<tr
										key={item.path}
										className="v3-json-tr"
										title={t("点击在阅读视图中查看完整内容")}
										onClick={() => onOpenItem(item.path)}
									>
										<td className="v3-json-td-idx">{getItemBadgeLabel(item)}</td>
										{visibleCols.map((col) => {
											const val = obj ? obj[col] : undefined;
											const txt = formatScalarCompact(val);
											return (
												<td key={col} className={txt.length > 48 ? "v3-json-td-wide" : ""}>
													<div className="v3-json-cell-clamp" title={txt}>
														{txt || "—"}
													</div>
												</td>
											);
										})}
									</tr>
								);
							})}
						</tbody>
					</table>
				)}
			</div>

			{totalPages > 1 && (
				<div className="v3-json-pager">
					<button
						type="button"
						className="ws-pill-btn"
						disabled={safePage <= 1 || loading}
						onClick={() => setPage((p) => Math.max(1, p - 1))}
					>
						{t("上一页")}
					</button>
					<span className="v3-json-pager-stat">
						{t("第 {cur}/{total} 页 · 共 {rows} 条", {
							cur: safePage,
							total: totalPages,
							rows: collection.count,
						})}
					</span>
					<button
						type="button"
						className="ws-pill-btn"
						disabled={safePage >= totalPages || loading}
						onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
					>
						{t("下一页")}
					</button>
				</div>
			)}
		</div>
	);
}

// ============================================================================
// 3. 通用文档概览阅读器（角色卡 JSON / 配置文件 / 集合外层属性）
// ============================================================================

export function JsonDocumentReader({
	scope,
	relPath,
	revisionKey,
	onOpenCollection,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	revisionKey: number;
	onOpenCollection: (colPath: string) => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [loading, setLoading] = useState(true);
	const [overview, setOverview] = useState<JsonOverviewResult | null>(null);
	const [errMsg, setErrMsg] = useState<string | null>(null);
	const [expandedTexts, setExpandedTexts] = useState<Record<string, { text: string; loading: boolean }>>({});
	const [expandedBranches, setExpandedBranches] = useState<Record<string, boolean>>({});

	useEffect(() => {
		let alive = true;
		setLoading(true);
		setErrMsg(null);
		setExpandedTexts({});
		setExpandedBranches({});
		void fsJsonQuery<JsonOverviewResult>(scope, relPath, {
			action: "overview",
			maxValueChars: 4000,
		})
			.then((res) => {
				if (alive) setOverview(res);
			})
			.catch((err) => {
				if (alive) setErrMsg(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (alive) setLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [scope, relPath, revisionKey]);

	const expandFullField = async (fieldPath: string) => {
		setExpandedTexts((prev) => ({ ...prev, [fieldPath]: { text: "", loading: true } }));
		try {
			let acc = "";
			let charOffset = 0;
			for (let guard = 0; guard < 40; guard++) {
				const res = await fsJsonQuery<JsonNodeResult>(scope, relPath, {
					action: "get",
					nodePath: fieldPath,
					charOffset,
					charLimit: 32_000,
				});
				acc += res.text ?? "";
				if (!res.hasMore || res.nextCharOffset === undefined) break;
				charOffset = res.nextCharOffset;
			}
			setExpandedTexts((prev) => ({ ...prev, [fieldPath]: { text: acc, loading: false } }));
		} catch (err) {
			setExpandedTexts((prev) => {
				const copy = { ...prev };
				delete copy[fieldPath];
				return copy;
			});
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const groupedSections = useMemo(() => {
		if (!overview) return [];
		const map = new Map<string, JsonOverviewField[]>();
		for (const f of overview.fields) {
			const g = f.group ?? "";
			const list = map.get(g) ?? [];
			list.push(f);
			map.set(g, list);
		}
		return [...map.entries()];
	}, [overview]);

	if (loading) return <div className="fs-empty-state">{t("正在排版文档内容…")}</div>;
	if (errMsg) return <div className="v3-json-error-msg">{errMsg}</div>;
	if (!overview) return null;

	return (
		<div className="v3-json-doc-scroll">
			{/* 嵌套集合一键直达卡片（例如角色卡 JSON 里的 data.character_book.entries） */}
			{overview.collections.length > 0 && (
				<div className="v3-json-doc-cols">
					{overview.collections.map((c) => (
						<button
							key={c.path || "$"}
							type="button"
							className="v3-json-col-jump"
							onClick={() => onOpenCollection(c.path)}
						>
							<span className="v3-json-col-jump-main">
								<strong>{c.path || t("记录列表")}</strong>
								<em>{t("包含 {n} 条结构化记录，点击进入目录阅读", { n: c.count })}</em>
							</span>
							<IconChevronRight size={14} />
						</button>
					))}
				</div>
			)}

			{groupedSections.length === 0 ? (
				<div className="fs-empty-state">{t("当前层级暂无可直接阅读的字段，可切换到上方集合或结构树查看。")}</div>
			) : (
				groupedSections.map(([groupName, fields]) => {
					const isDocProse = (f: JsonOverviewField) =>
						f.type === "string" && typeof f.value === "string" && (f.truncated || f.isMultiline || f.value.length >= 28);
					const proseFields = fields.filter(isDocProse);
					const tagFields = fields.filter((f) => f.tags && f.tags.length > 0);
					const scalarFields = fields.filter(
						(f) =>
							!f.collectionPath &&
							!(f.tags && f.tags.length > 0) &&
							f.type !== "object" &&
							f.type !== "array" &&
							!isDocProse(f),
					);
					const complexFields = fields.filter(
						(f) => !f.collectionPath && !(f.tags && f.tags.length > 0) && (f.type === "object" || f.type === "array"),
					);

					return (
						<section key={groupName || "__root__"} className="v3-json-doc-section">
							{groupName && (
								<div className="v3-json-doc-group-title">
									<code>{groupName}</code>
								</div>
							)}

							{scalarFields.length > 0 && (
								<div className="v3-json-props-grid">
									{scalarFields.map((f) => {
										const empty = f.value === "" || f.value === null || f.value === undefined;
										return (
											<div key={f.path} className={`v3-json-prop-cell ${empty ? "muted" : ""}`}>
												<span className="v3-json-prop-k" title={f.path}>{f.key}</span>
												<span
													className={`v3-json-prop-v ${typeof f.value === "boolean" ? (f.value ? "bool-true" : "bool-false") : ""}`}
													title={formatScalarCompact(f.value)}
												>
													{empty ? "—" : formatScalarCompact(f.value)}
												</span>
											</div>
										);
									})}
								</div>
							)}

							{tagFields.length > 0 && (
								<div className="v3-json-tags-section">
									{tagFields.map((f) => (
										<div key={f.path} className="v3-json-tag-row">
											<span className="v3-json-tag-key">{f.key}</span>
											<div className="v3-json-tag-list">
												{f.tags!.map((tag, i) => (
													<span key={`${f.path}-${i}`} className="v3-json-tag-pill">
														{tag}
													</span>
												))}
											</div>
										</div>
									))}
								</div>
							)}

							{proseFields.length > 0 && (
								<div className="v3-json-prose-list">
									{proseFields.map((f) => {
										const exp = expandedTexts[f.path];
										const text = exp && !exp.loading ? exp.text : String(f.value ?? "");
										const isTrunc = Boolean(f.truncated) && (!exp || exp.loading);
										const count = exp && !exp.loading ? exp.text.length : (f.totalChars ?? text.length);
										return (
											<div key={f.path} className="v3-json-prose-block">
												<div className="v3-json-prose-head">
													<span className="v3-json-prose-key">{f.key}</span>
													<div className="v3-json-prose-acts">
														<span className="v3-json-prose-count">{t("{n} 字", { n: count })}</span>
														<button
															type="button"
															className="v3-json-icon-mini"
															title={t("复制路径")}
															onClick={() => copyTextSafe(f.path, toast)}
														>
															<code>#</code>
														</button>
														<button
															type="button"
															className="v3-json-icon-mini"
															title={t("复制本段")}
															onClick={() => copyTextSafe(text, toast)}
														>
															<IconCopy size={12} />
														</button>
													</div>
												</div>
												<div className="v3-json-prose-body">{text}</div>
												{isTrunc && (
													<button
														type="button"
														className="v3-json-expand-btn"
														disabled={exp?.loading}
														onClick={() => void expandFullField(f.path)}
													>
														{exp?.loading
															? t("加载全文中…")
															: t("展开全文（共 {n} 字）", { n: f.totalChars ?? 0 })}
													</button>
												)}
											</div>
										);
									})}
								</div>
							)}

							{complexFields.length > 0 && (
								<div className="v3-json-complex-list">
									{complexFields.map((cf) => {
										const open = Boolean(expandedBranches[cf.path]);
										return (
											<div key={cf.path} className="v3-json-inline-branch">
												<button
													type="button"
													className="v3-json-complex-toggle"
													onClick={() => setExpandedBranches((prev) => ({ ...prev, [cf.path]: !open }))}
												>
													{open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
													<span className="v3-json-complex-k">{cf.key}</span>
													<span className="v3-json-complex-desc">{cf.preview}</span>
												</button>
												{open && (
													<div className="v3-json-inline-tree">
														<LazyJsonBranch
															scope={scope}
															relPath={relPath}
															nodePath={cf.path}
															depth={1}
															toast={toast}
														/>
													</div>
												)}
											</div>
										);
									})}
								</div>
							)}
						</section>
					);
				})
			)}
		</div>
	);
}
