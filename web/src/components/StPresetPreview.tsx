/**
 * 酒馆预设编译预览与无损开关拨盘（复原并承接旧版 preset-assemble + preset-doc 闭环）：
 * - 左栏：按 prompt_order 真实顺序呈现所有块，支持防抖无损写回 prompt_order[].enabled（绝不损毁原 JSON 其余字段）；
 * - 右栏：实时展示酒馆引擎（宏 + EJS）按当前开关编译后的纯净提示词、采样与变量终态、以及附带正则清单；
 * - 单一事实源：你在左栏拨完开关落盘后，直接 `@引用` 让模型用 `json_query(compile_preset)` 读取的就是这份编译净稿。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	apiGetCacheClear,
	formatFsBytes,
	fsPresetBlockRaw,
	fsPresetCompile,
	fsPresetPatchToggles,
	type FsScope,
	type StPresetCompilePiece,
	type StPresetCompilePreview,
	type StPresetOrderEntryView,
} from "../api.ts";
import { t } from "../i18n/index.ts";
import { IconClose, IconCopy, IconDownload, IconSearch } from "./icons.tsx";
import { copyTextSafe } from "./JsonExplorerView.tsx";

const ROLE_SHORT: Record<string, string> = {
	system: "SYS",
	user: "USR",
	assistant: "AST",
};

function placementLabels(placement: number[]): string[] {
	const out: string[] = [];
	for (const p of placement) {
		if (p === 1) out.push(t("用户输入"));
		else if (p === 2) out.push(t("AI 回复"));
		else if (p === 3) out.push(t("斜杠命令"));
		else if (p === 5) out.push(t("世界书"));
		else if (p === 6) out.push(t("思考"));
		else out.push(`#${p}`);
	}
	return out;
}

function downloadTextFile(filename: string, text: string): void {
	const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	a.remove();
	window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function StPresetPreview({
	scope,
	relPath,
	revisionKey,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	revisionKey: number;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [data, setData] = useState<StPresetCompilePreview | null>(null);
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const [entryFilter, setEntryFilter] = useState<"all" | "active" | "disabled">("all");
	const [entryQuery, setEntryQuery] = useState("");
	const [rightTab, setRightTab] = useState<"compiled" | "meta" | "regex">("compiled");
	const [compiledView, setCompiledView] = useState<"cards" | "full">("cards");
	const [textQuery, setTextQuery] = useState("");
	const [selectedId, setSelectedId] = useState<string | null>(null);

	const [rawInspect, setRawInspect] = useState<{
		id: string;
		name: string;
		enabled: boolean;
		role: string;
		loading: boolean;
		content: string;
	} | null>(null);

	const pendingTogglesRef = useRef<Map<string, boolean>>(new Map());
	const flushTimerRef = useRef<number | null>(null);
	const loadSeqRef = useRef(0);
	const scopeRef = useRef(scope);
	const pathRef = useRef(relPath);
	scopeRef.current = scope;
	pathRef.current = relPath;

	const loadCompiled = useCallback(() => {
		const seq = ++loadSeqRef.current;
		setLoading(true);
		setError(null);
		apiGetCacheClear("/api/fs/preset-compile");
		void fsPresetCompile(scope, relPath)
			.then((res) => {
				if (loadSeqRef.current !== seq) return;
				setData(res);
			})
			.catch((err) => {
				if (loadSeqRef.current !== seq) return;
				setError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (loadSeqRef.current === seq) setLoading(false);
			});
	}, [scope, relPath]);

	// 仅在切换文件时重置筛选词与未提交开关队列；同文件 revisionKey 刷新（如自身拨开关触发 fs_changed）保留筛选与队列
	useEffect(() => {
		setSelectedId(null);
		setRawInspect(null);
		setEntryQuery("");
		setTextQuery("");
		pendingTogglesRef.current.clear();
		if (flushTimerRef.current !== null) {
			window.clearTimeout(flushTimerRef.current);
			flushTimerRef.current = null;
		}
	}, [loadCompiled]);

	useEffect(() => {
		if (pendingTogglesRef.current.size > 0) return;
		loadCompiled();
	}, [loadCompiled, revisionKey]);

	useEffect(() => {
		return () => {
			if (flushTimerRef.current !== null) {
				window.clearTimeout(flushTimerRef.current);
				flushTimerRef.current = null;
			}
			// 卸载时若有防抖队列内尚未提交的开关改动，立即后台落盘避免丢操作
			if (pendingTogglesRef.current.size > 0) {
				const batch = [...pendingTogglesRef.current.entries()].map(([id, enabled]) => ({ id, enabled }));
				pendingTogglesRef.current.clear();
				void fsPresetPatchToggles(scopeRef.current, pathRef.current, batch)
					.then(() => {
						apiGetCacheClear("/api/fs/preset-compile");
						apiGetCacheClear("/api/fs/json-query");
					})
					.catch(() => {
						/* 卸载后静默忽略 */
					});
			}
		};
	}, []);

	const flushPendingToggles = useCallback(async () => {
		if (pendingTogglesRef.current.size === 0) return;
		const reqScope = scopeRef.current;
		const reqPath = pathRef.current;
		const reqSeq = loadSeqRef.current;
		const batch = [...pendingTogglesRef.current.entries()].map(([id, enabled]) => ({ id, enabled }));
		pendingTogglesRef.current.clear();
		setSaving(true);
		try {
			const res = await fsPresetPatchToggles(reqScope, reqPath, batch);
			apiGetCacheClear("/api/fs/preset-compile");
			apiGetCacheClear("/api/fs/json-query");
			if (reqSeq !== loadSeqRef.current || pathRef.current !== reqPath) return;
			setData(res);
			setRawInspect((prev) => {
				if (!prev) return null;
				const latest = res.entries.find((e) => e.id === prev.id);
				if (!latest || latest.status === "active") return null;
				return { ...prev, enabled: latest.enabled };
			});
		} catch (err) {
			if (reqSeq !== loadSeqRef.current || pathRef.current !== reqPath) return;
			toast("error", err instanceof Error ? err.message : String(err));
			loadCompiled();
		} finally {
			if (reqSeq === loadSeqRef.current && pathRef.current === reqPath) {
				setSaving(false);
				if (pendingTogglesRef.current.size > 0) {
					void flushPendingToggles();
				}
			}
		}
	}, [loadCompiled, toast]);

	const handleToggleEntry = (entry: StPresetOrderEntryView, nextEnabled: boolean) => {
		setData((prev) => {
			if (!prev) return prev;
			return {
				...prev,
				entries: prev.entries.map((e) => (e.id === entry.id ? { ...e, enabled: nextEnabled } : e)),
			};
		});
		pendingTogglesRef.current.set(entry.id, nextEnabled);
		if (flushTimerRef.current !== null) window.clearTimeout(flushTimerRef.current);
		flushTimerRef.current = window.setTimeout(() => {
			flushTimerRef.current = null;
			void flushPendingToggles();
		}, 240);
	};

	const handleSelectEntry = (entry: StPresetOrderEntryView) => {
		setSelectedId(entry.id);
		if (entry.marker) return;
		if (entry.status === "active") {
			setRawInspect(null);
			setRightTab("compiled");
			setCompiledView("cards");
			window.requestAnimationFrame(() => {
				const el = document.querySelector(`[data-stp-piece-id="${CSS.escape(entry.id)}"]`);
				el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
			});
			return;
		}
		// 关闭块或零字壳：按需拉取原文供确认是否需要打开开关
		setRawInspect({
			id: entry.id,
			name: entry.name,
			enabled: entry.enabled,
			role: entry.role,
			loading: true,
			content: "",
		});
		const reqPath = relPath;
		const reqSeq = loadSeqRef.current;
		void fsPresetBlockRaw(scope, relPath, entry.id)
			.then((res) => {
				if (reqSeq !== loadSeqRef.current || pathRef.current !== reqPath) return;
				setRawInspect((cur) =>
					cur && cur.id === entry.id
						? { ...cur, loading: false, content: res.block.content ?? "" }
						: cur,
				);
			})
			.catch((err) => {
				if (reqSeq !== loadSeqRef.current || pathRef.current !== reqPath) return;
				toast("error", err instanceof Error ? err.message : String(err));
				setRawInspect(null);
			});
	};

	const filteredEntries = useMemo(() => {
		if (!data) return [];
		const kw = entryQuery.trim().toLowerCase();
		return data.entries.filter((e) => {
			if (entryFilter === "active" && e.status !== "active" && !(e.marker && e.id === "chatHistory")) return false;
			if (entryFilter === "disabled" && e.status !== "disabled") return false;
			if (!kw) return true;
			return e.name.toLowerCase().includes(kw) || e.id.toLowerCase().includes(kw);
		});
	}, [data, entryFilter, entryQuery]);

	const filterPieces = useCallback(
		(list: StPresetCompilePiece[]): StPresetCompilePiece[] => {
			const kw = textQuery.trim().toLowerCase();
			if (!kw) return list;
			return list.filter(
				(p) =>
					p.name.toLowerCase().includes(kw) ||
					p.id.toLowerCase().includes(kw) ||
					p.text.toLowerCase().includes(kw),
			);
		},
		[textQuery],
	);

	const visibleBefore = useMemo(() => filterPieces(data?.before ?? []), [data, filterPieces]);
	const visibleDepth = useMemo(() => filterPieces(data?.depth ?? []), [data, filterPieces]);
	const visibleAfter = useMemo(() => filterPieces(data?.after ?? []), [data, filterPieces]);

	const handleExportMd = () => {
		if (!data) return;
		const base = relPath.split("/").pop()?.replace(/\.json$/i, "") || "preset";
		downloadTextFile(`${base}-compiled.md`, data.compiledText);
		toast("info", t("已导出编译净稿"));
	};

	if (loading && !data) {
		return <div className="fs-empty-state">{t("正在按酒馆引擎编译预设净稿…")}</div>;
	}
	if (error && !data) {
		return (
			<div className="v3-json-error-box">
				<div className="v3-json-error-title">{t("预设编译预览失败")}</div>
				<div className="v3-json-error-msg">{error}</div>
			</div>
		);
	}
	if (!data) return null;

	const stats = data.stats;
	const samplerEntries = Object.entries(data.samplers);
	const varEntries = Object.entries(data.vars);
	const globalVarEntries = Object.entries(data.globalVars);

	const renderPieceCard = (p: StPresetCompilePiece, sectionPrefix: string) => {
		const isSel = selectedId === p.id;
		return (
			<article
				key={`${sectionPrefix}:${p.id}`}
				data-stp-piece-id={p.id}
				className={`v3-stp-piece${isSel ? " selected" : ""}`}
			>
				<header className="v3-stp-piece-head">
					<span className={`v3-stp-role role-${p.role}`}>{ROLE_SHORT[p.role] ?? p.role}</span>
					<strong className="v3-stp-piece-title">{p.name || p.id}</strong>
					{p.depth !== undefined && <span className="v3-stp-tag depth">depth@{p.depth}</span>}
					<span className="v3-stp-piece-chars">{t("{n} 字", { n: p.chars })}</span>
					<button
						type="button"
						className="v3-stp-icon-btn"
						title={t("复制此块")}
						onClick={() => copyTextSafe(p.text, toast)}
					>
						<IconCopy size={12} />
					</button>
				</header>
				<pre className="v3-stp-prose">{p.text}</pre>
			</article>
		);
	};

	return (
		<div className="v3-stp-root">
			<div className="v3-stp-summary-bar">
				<div className="v3-stp-stats">
					<span className="v3-stp-stat-strong">
						{t("{raw} → {compiled} 字（{pct}%）", {
							raw: formatFsBytes(stats.rawBytes),
							compiled: stats.compiledChars.toLocaleString(),
							pct: stats.ratioPercent,
						})}
					</span>
					<span className="v3-stp-stat-pill on">{t("生效 {n}", { n: stats.activeBlocks })}</span>
					<span className="v3-stp-stat-pill off">{t("关闭 {n}", { n: stats.disabledBlocks })}</span>
					{stats.emptyBlocks > 0 && (
						<span className="v3-stp-stat-pill">{t("零字壳 {n}", { n: stats.emptyBlocks })}</span>
					)}
					{saving && <span className="v3-stp-saving">{t("正在保存开关并重编…")}</span>}
				</div>
				<div className="v3-stp-acts">
					<button
						type="button"
						className="drawer-btn"
						disabled={!data.compiledText}
						onClick={() => copyTextSafe(data.compiledText, toast)}
					>
						<IconCopy size={13} /> {t("复制净稿")}
					</button>
					<button
						type="button"
						className="drawer-btn"
						disabled={!data.compiledText}
						onClick={handleExportMd}
					>
						<IconDownload size={13} /> {t("导出 .md")}
					</button>
				</div>
			</div>

			<div className="v3-stp-layout">
				<aside className="v3-stp-left">
					<div className="v3-stp-left-head">
						<div className="v3-stp-filter-tabs">
							<button
								type="button"
								className={`v3-stp-ftab ${entryFilter === "all" ? "active" : ""}`}
								onClick={() => setEntryFilter("all")}
							>
								{t("全部")} <em>{stats.totalEntries}</em>
							</button>
							<button
								type="button"
								className={`v3-stp-ftab ${entryFilter === "active" ? "active" : ""}`}
								onClick={() => setEntryFilter("active")}
							>
								{t("生效")} <em>{stats.activeBlocks}</em>
							</button>
							<button
								type="button"
								className={`v3-stp-ftab ${entryFilter === "disabled" ? "active" : ""}`}
								onClick={() => setEntryFilter("disabled")}
							>
								{t("关闭")} <em>{stats.disabledBlocks}</em>
							</button>
						</div>
						<div className="v3-stp-search">
							<IconSearch size={13} />
							<input
								type="text"
								value={entryQuery}
								onChange={(e) => setEntryQuery(e.target.value)}
								placeholder={t("筛选预设条目…")}
							/>
							{entryQuery && (
								<button type="button" className="v3-stp-clear" onClick={() => setEntryQuery("")}>
									<IconClose size={11} />
								</button>
							)}
						</div>
					</div>

					<div className="v3-stp-list">
						{filteredEntries.map((entry) => {
							if (entry.marker && entry.id === "chatHistory") {
								return (
									<div key={entry.id} className="v3-stp-history-divider">
										<span>{t("对话历史（chatHistory）")}</span>
									</div>
								);
							}
							const isSel = selectedId === entry.id;
							return (
								<div
									key={entry.id}
									className={`v3-stp-row status-${entry.status}${isSel ? " selected" : ""}`}
									onClick={() => handleSelectEntry(entry)}
								>
									<label
										className="v3-stp-switch"
										title={entry.enabled ? t("点击关闭此块（自动写回原预设）") : t("点击启用此块（自动写回原预设）")}
										onClick={(e) => e.stopPropagation()}
									>
										<input
											type="checkbox"
											checked={entry.enabled}
											onChange={(e) => handleToggleEntry(entry, e.target.checked)}
										/>
										<span className="v3-stp-slider" />
									</label>
									<div className="v3-stp-row-main">
										<div className="v3-stp-row-title">{entry.name}</div>
										<div className="v3-stp-row-meta">
											{entry.marker ? (
												<span className="v3-stp-tag marker">{t("槽位")}</span>
											) : (
												<span className={`v3-stp-role role-${entry.role}`}>{ROLE_SHORT[entry.role] ?? entry.role}</span>
											)}
											{entry.depth !== undefined && <span className="v3-stp-tag depth">@{entry.depth}</span>}
											{entry.status === "empty" && <span className="v3-stp-tag empty">{t("零字壳")}</span>}
											{entry.status === "active" ? (
												<span className="v3-stp-chars">{t("{n} 字", { n: entry.compiledChars })}</span>
											) : !entry.marker && entry.rawChars > 0 ? (
												<span className="v3-stp-chars muted">{t("原文 {n} 字", { n: entry.rawChars })}</span>
											) : null}
										</div>
									</div>
								</div>
							);
						})}
						{filteredEntries.length === 0 && (
							<div className="v3-stp-empty-hint">{t("没有匹配的预设条目")}</div>
						)}
					</div>
				</aside>

				<section className="v3-stp-right">
					<div className="v3-stp-right-head">
						<div className="v3-seg-group">
							<button
								type="button"
								className={`v3-seg-btn ${rightTab === "compiled" ? "active" : ""}`}
								onClick={() => setRightTab("compiled")}
							>
								{t("编译净稿")}
							</button>
							<button
								type="button"
								className={`v3-seg-btn ${rightTab === "meta" ? "active" : ""}`}
								onClick={() => setRightTab("meta")}
							>
								{t("采样与变量")}
							</button>
							<button
								type="button"
								className={`v3-seg-btn ${rightTab === "regex" ? "active" : ""}`}
								onClick={() => setRightTab("regex")}
							>
								{t("附带正则")} ({stats.regexCount})
							</button>
						</div>

						{rightTab === "compiled" && (
							<div className="v3-stp-right-tools">
								<div className="v3-stp-search compact">
									<IconSearch size={12} />
									<input
										type="text"
										value={textQuery}
										onChange={(e) => setTextQuery(e.target.value)}
										placeholder={t("过滤净稿内容…")}
									/>
									{textQuery && (
										<button type="button" className="v3-stp-clear" onClick={() => setTextQuery("")}>
											<IconClose size={11} />
										</button>
									)}
								</div>
								<div className="v3-seg-group">
									<button
										type="button"
										className={`v3-seg-btn ${compiledView === "cards" ? "active" : ""}`}
										onClick={() => setCompiledView("cards")}
									>
										{t("分块")}
									</button>
									<button
										type="button"
										className={`v3-seg-btn ${compiledView === "full" ? "active" : ""}`}
										onClick={() => setCompiledView("full")}
									>
										{t("全文")}
									</button>
								</div>
							</div>
						)}
					</div>

					{rightTab === "compiled" && rawInspect && (
						<div className="v3-stp-raw-drawer">
							<div className="v3-stp-raw-head">
								<div>
									<span className="v3-stp-tag off">
										{rawInspect.enabled ? t("零字壳原文") : t("已关闭原文")}
									</span>
									<strong>{rawInspect.name}</strong>
								</div>
								<div className="v3-stp-raw-acts">
									{!rawInspect.enabled && (
										<button
											type="button"
											className="drawer-btn primary"
											onClick={() => {
												const entry = data.entries.find((e) => e.id === rawInspect.id);
												if (entry) handleToggleEntry(entry, true);
											}}
										>
											{t("启用此块")}
										</button>
									)}
									<button type="button" className="v3-stp-icon-btn" onClick={() => setRawInspect(null)}>
										<IconClose size={13} />
									</button>
								</div>
							</div>
							{rawInspect.loading ? (
								<div className="v3-stp-empty-hint">{t("正在读取原文…")}</div>
							) : (
								<pre className="v3-stp-prose">{rawInspect.content || t("（空内容）")}</pre>
							)}
						</div>
					)}

					<div className="v3-stp-right-body">
						{rightTab === "compiled" ? (
							compiledView === "full" ? (
								<pre className="v3-stp-full-doc">
									{data.compiledText || t("当前开关组合下未编译出有效正文")}
								</pre>
							) : (
								<div className="v3-stp-sections">
									{visibleBefore.length > 0 && (
										<div className="v3-stp-section">
											<div className="v3-stp-section-title">
												{t("历史前（System / 设定前置）")} · {visibleBefore.length}
											</div>
											{visibleBefore.map((p) => renderPieceCard(p, "before"))}
										</div>
									)}
									{visibleDepth.length > 0 && (
										<div className="v3-stp-section">
											<div className="v3-stp-section-title">
												{t("对话内深度注入")} · {visibleDepth.length}
											</div>
											{visibleDepth.map((p) => renderPieceCard(p, "depth"))}
										</div>
									)}
									{visibleAfter.length > 0 && (
										<div className="v3-stp-section">
											<div className="v3-stp-section-title">
												{t("历史后（Post-History）")} · {visibleAfter.length}
											</div>
											{visibleAfter.map((p) => renderPieceCard(p, "after"))}
										</div>
									)}
									{visibleBefore.length === 0 && visibleDepth.length === 0 && visibleAfter.length === 0 && (
										<div className="v3-stp-empty-hint">
											{textQuery.trim()
												? t("编译净稿中未找到匹配内容")
												: t("当前开关组合下未编译出有效正文")}
										</div>
									)}
									{data.prefill.length > 0 && !textQuery.trim() && (
										<details className="v3-stp-prefill-note">
											<summary>
												{t("已剥离末尾连续 assistant 预填位（{n} 块，不混入净稿）", {
													n: data.prefill.length,
												})}
											</summary>
											<div className="v3-stp-prefill-list">
												{data.prefill.map((p) => renderPieceCard(p, "prefill"))}
											</div>
										</details>
									)}
								</div>
							)
						) : rightTab === "meta" ? (
							<div className="v3-stp-meta-wrap">
								<div className="v3-stp-meta-card">
									<h4>{t("采样参数")}</h4>
									{samplerEntries.length > 0 ? (
										<div className="v3-stp-kv-grid">
											{samplerEntries.map(([k, v]) => (
												<div key={k} className="v3-stp-kv">
													<span className="v3-stp-k">{k}</span>
													<strong className="v3-stp-v">{v}</strong>
												</div>
											))}
										</div>
									) : (
										<div className="v3-stp-empty-hint">{t("未检测到采样参数")}</div>
									)}
								</div>

								<div className="v3-stp-meta-card">
									<h4>{t("宏 / EJS 终态局部变量")} ({varEntries.length})</h4>
									{varEntries.length > 0 ? (
										<div className="v3-stp-var-list">
											{varEntries.map(([k, v]) => (
												<div key={k} className="v3-stp-var-row">
													<code>{k}</code>
													<span>{v || t("（空）")}</span>
												</div>
											))}
										</div>
									) : (
										<div className="v3-stp-empty-hint">{t("本次编译未产生局部变量")}</div>
									)}
								</div>

								{globalVarEntries.length > 0 && (
									<div className="v3-stp-meta-card">
										<h4>{t("宏 / EJS 终态全局变量")} ({globalVarEntries.length})</h4>
										<div className="v3-stp-var-list">
											{globalVarEntries.map(([k, v]) => (
												<div key={k} className="v3-stp-var-row">
													<code>{k}</code>
													<span>{v || t("（空）")}</span>
												</div>
											))}
										</div>
									</div>
								)}

								{data.unsupported.length > 0 && (
									<div className="v3-stp-meta-card">
										<h4>{t("原样保留的扩展宏（{n}）", { n: data.unsupported.length })}</h4>
										<div className="v3-stp-tag-cloud">
											{data.unsupported.map((m) => (
												<span key={m} className="v3-stp-tag">{`{{${m}}}`}</span>
											))}
										</div>
									</div>
								)}
							</div>
						) : (
							<div className="v3-stp-regex-list">
								{data.regexScripts.length === 0 ? (
									<div className="v3-stp-empty-hint">{t("此预设未附带 regex_scripts")}</div>
								) : (
									data.regexScripts.map((r) => (
										<details key={r.id} className={`v3-stp-regex-card${r.disabled ? " is-disabled" : ""}`}>
											<summary>
												<span className={`v3-stp-dot ${r.disabled ? "off" : "on"}`} />
												<strong className="v3-stp-regex-name">{r.name}</strong>
												<div className="v3-stp-regex-tags">
													{placementLabels(r.placement).map((lb, idx) => (
														<span key={idx} className="v3-stp-tag">{lb}</span>
													))}
													{r.promptOnly && <span className="v3-stp-tag depth">{t("仅提示词")}</span>}
													{r.markdownOnly && <span className="v3-stp-tag">{t("仅显示")}</span>}
													{r.disabled && <span className="v3-stp-tag off">{t("已关闭")}</span>}
												</div>
											</summary>
											<div className="v3-stp-regex-body">
												<div className="v3-stp-regex-field">
													<span>{t("匹配正则")}</span>
													<pre>{r.findRegex || t("（空）")}</pre>
												</div>
												<div className="v3-stp-regex-field">
													<span>{t("替换为")}</span>
													<pre>{r.replaceString || t("（置空删除）")}</pre>
												</div>
											</div>
										</details>
									))
								)}
							</div>
						)}
					</div>
				</section>
			</div>
		</div>
	);
}
