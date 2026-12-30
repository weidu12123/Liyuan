/**
 * 写作（小说）模式中间阅读器与章节管理视图（docs/PLAN-NOVEL-READER-AND-EXPORT.md）。
 *
 * 核心能力：
 * 1. 点击展开的独立侧边章节目录栏（支持检索、新建章、内联重命名调序、单章导出、单章删除）；
 * 2. 小说阅读器双视图（分章沉浸翻页 / 整本连读）+ 阅读排版设置（字号、行距、版心宽度、衬线/无衬线字体）；
 * 3. 外部章节导入与删旧章闭环（支持导入 .txt/.md，自定义章文件名并勾选删除被替换的旧章，单次原子提交写入历史并通知 Agent）；
 * 4. 一键拼接多格式导出（整本或选定章节导出为 .txt 纯文本、带目录单文件离线 .html、.md、分章 .zip 及完整项目 .zip）。
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { downloadWorkspaceArchive } from "../api.ts";
import { t } from "../i18n/index.ts";
import type { WireCheckpoint, WireStoryBeatMeta, WireStoryFile } from "../wire.ts";
import type { TurnSegment } from "../timeline.ts";
import {
	IconCheck,
	IconChevronDown,
	IconChevronLeft,
	IconChevronRight,
	IconClose,
	IconCopy,
	IconDoc,
	IconDownload,
	IconEdit,
	IconList,
	IconPencil,
	IconPlus,
	IconRefresh,
	IconSave,
	IconSearch,
	IconSpeaker,
	IconTrash,
	IconUndo,
	IconUpload,
} from "./icons.tsx";
import { RichContent, ThinkingBlock, TurnTimeline, type SkinProp } from "./Messages.tsx";

/** text＝原文（编辑框用）；display＝服务端按扮演同一条链上过皮肤的上屏正文 */
export type StoryFileView = WireStoryFile & {
	text: string;
	display: string;
	/** 扮演模式：本拍顶部玩家沉浸发言原文（已剥离 Markdown 引文前缀） */
	userLead?: string;
	/** 扮演模式：玩家发言显示名 */
	userSpeaker?: string;
	/** 扮演模式：绑定到该章节的会话树元数据（swipe / timeline / notes / greetingPick / isLatest） */
	beatMeta?: WireStoryBeatMeta;
};
export interface StoryDiffFile {
	kind: "added" | "modified" | "renamed" | "removed";
	name: string;
	from?: string;
	hunks: Array<{ op: " " | "-" | "+"; text: string }>;
	binary?: boolean;
	sizeBefore?: number;
	sizeAfter?: number;
}

export interface StoryBatchPayload {
	upserts?: Array<{ name: string; text: string }>;
	renames?: Array<{ from: string; to: string }>;
	deletes?: string[];
	message?: string;
}

interface ReaderPrefs {
	mode: "paged" | "scroll";
	fontSize: 14 | 16 | 18 | 20;
	lineHeight: "compact" | "normal" | "relaxed";
	width: "standard" | "wide" | "full";
	fontFamily: "serif" | "sans";
	tocOpen: boolean;
}

const PREFS_KEY_AGENT = "liyuan.novelReaderPrefs.v1";
const PREFS_KEY_ROLEPLAY = "liyuan.rpReaderPrefs.v1";

function defaultPrefsFor(mode: "agent" | "roleplay"): ReaderPrefs {
	return {
		mode: mode === "roleplay" ? "scroll" : "paged",
		fontSize: 16,
		lineHeight: "normal",
		width: "standard",
		fontFamily: "serif",
		tocOpen: false,
	};
}

function loadReaderPrefs(mode: "agent" | "roleplay"): ReaderPrefs {
	const fallback = defaultPrefsFor(mode);
	const key = mode === "roleplay" ? PREFS_KEY_ROLEPLAY : PREFS_KEY_AGENT;
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return fallback;
		const p = JSON.parse(raw) as Partial<ReaderPrefs>;
		return {
			mode: p.mode === "scroll" || p.mode === "paged" ? p.mode : fallback.mode,
			fontSize: p.fontSize === 14 || p.fontSize === 18 || p.fontSize === 20 ? p.fontSize : 16,
			lineHeight: p.lineHeight === "compact" || p.lineHeight === "relaxed" ? p.lineHeight : "normal",
			width: p.width === "wide" || p.width === "full" ? p.width : "standard",
			fontFamily: p.fontFamily === "sans" ? "sans" : "serif",
			tocOpen: typeof p.tocOpen === "boolean" ? p.tocOpen : false,
		};
	} catch {
		return fallback;
	}
}

function saveReaderPrefs(mode: "agent" | "roleplay", next: ReaderPrefs): void {
	const key = mode === "roleplay" ? PREFS_KEY_ROLEPLAY : PREFS_KEY_AGENT;
	try {
		localStorage.setItem(key, JSON.stringify(next));
	} catch {
		/* ignore */
	}
}

function toSafeChapterMdName(raw: string, seq?: number): string {
	const stem = raw
		.trim()
		.replace(/^.*[\\/]/, "")
		.replace(/\.(?:txt|md|markdown)$/i, "")
		.replace(/[\\/:*?"<>|]+/g, "-")
		.replace(/^\.+/, "")
		.trim() || t("未命名章节");
	const hasSeq = /^\d{1,4}[\-_. ]/.test(stem);
	const withSeq = seq !== undefined && !hasSeq ? `${String(seq).padStart(3, "0")}-${stem}` : stem;
	return `${withSeq}.md`;
}

function stripLeadingMarkdownH1(src: string): string {
	return src.replace(/^\s*#\s+[^\r\n]+(?:\r?\n)+/, "");
}

function triggerUrlDownload(url: string): void {
	const a = document.createElement("a");
	a.href = url;
	a.download = "";
	document.body.appendChild(a);
	a.click();
	a.remove();
}

function FileEditor({
	file,
	busy,
	onSave,
	onCancel,
}: {
	file: StoryFileView;
	busy: boolean;
	onSave: (text: string) => Promise<void>;
	onCancel: () => void;
}) {
	const [text, setText] = useState(file.text);
	const [saving, setSaving] = useState(false);
	const ref = useRef<HTMLTextAreaElement>(null);
	useEffect(() => {
		ref.current?.focus();
	}, []);
	const dirty = text !== file.text;
	return (
		<div className="story-editor">
			<textarea
				ref={ref}
				className="story-editor-text"
				value={text}
				onChange={(e) => setText(e.target.value)}
				onKeyDown={(e) => {
					if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
						e.preventDefault();
						if (!saving && !busy && dirty && text.trim()) {
							setSaving(true);
							void onSave(text).finally(() => setSaving(false));
						}
					}
				}}
				spellCheck={false}
			/>
			<div className="story-editor-row">
				<span className="story-editor-meta">
					{t("{n} 字", { n: text.length })}
					{dirty ? t(" · 未保存") : ""}
				</span>
				<button
					type="button"
					className="drawer-btn"
					onClick={() => {
						if (dirty && !window.confirm(t("当前章节有未保存的修改，确定放弃吗？"))) return;
						onCancel();
					}}
					disabled={saving}
				>
					{t("取消")}
				</button>
				<button
					type="button"
					className="drawer-btn spv2-modal-ok"
					disabled={saving || busy || !dirty || !text.trim()}
					onClick={async () => {
						setSaving(true);
						try {
							await onSave(text);
						} finally {
							setSaving(false);
						}
					}}
				>
					{t("保存")}
				</button>
			</div>
		</div>
	);
}

const fmtTime = (ms: number) => {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const changeSummary = (c: WireCheckpoint["changed"]): string => {
	const parts: string[] = [];
	if (c.added.length) parts.push(t("新增 {n}", { n: c.added.length }));
	if (c.modified.length) parts.push(t("修改 {n}", { n: c.modified.length }));
	if (c.renamed.length) parts.push(t("改名 {n}", { n: c.renamed.length }));
	if (c.removed.length) parts.push(t("删除 {n}", { n: c.removed.length }));
	return parts.join(" · ") || t("无改动");
};

const actorLabel = (cp: WireCheckpoint): string => {
	switch (cp.actor) {
		case "roleplay":
			return t("扮演");
		case "agent":
		case "btw":
			return t("写作");
		case "worldline":
			return t("世界线");
		case "system":
			return t("系统");
		case "user":
			return t("你");
		default:
			return cp.author === "user" ? t("你") : cp.author === "roleplay" ? t("扮演") : t("写作");
	}
};

function HistoryList({
	checkpoints,
	busy,
	allowBothRestore = true,
	focusCheckpointId,
	focusTick,
	loadDiff,
	onRestore,
}: {
	checkpoints: WireCheckpoint[];
	busy: boolean;
	allowBothRestore?: boolean;
	focusCheckpointId?: string;
	focusTick?: number;
	loadDiff: (id: string, scope?: "story" | "card" | "all") => Promise<StoryDiffFile[]>;
	onRestore: (cp: WireCheckpoint, scope: "files" | "both", repoScope?: "story" | "card" | "all") => void;
}) {
	const hasUnifiedMeta = checkpoints.some((c) => c.actor !== undefined || c.hasCardChanges !== undefined);
	const [scopeFilter, setScopeFilter] = useState<"story" | "card" | "all">("story");
	const [openId, setOpenId] = useState<string | null>(null);
	const [diff, setDiff] = useState<{ key: string; files: StoryDiffFile[]; error?: string } | null>(null);

	useEffect(() => {
		if (!focusCheckpointId) return;
		const hit = checkpoints.find((c) => c.id === focusCheckpointId);
		if (hit && hasUnifiedMeta) {
			if (scopeFilter === "story" && hit.hasStoryChanges === false) setScopeFilter(hit.hasCardChanges ? "card" : "all");
			else if (scopeFilter === "card" && hit.hasCardChanges !== true) setScopeFilter(hit.hasStoryChanges !== false ? "story" : "all");
		}
		setOpenId(focusCheckpointId);
	}, [focusCheckpointId, focusTick]);

	const effectiveFilter: "story" | "card" | "all" = hasUnifiedMeta ? scopeFilter : "story";
	const filtered = useMemo(() => {
		if (!hasUnifiedMeta || effectiveFilter === "all") return checkpoints;
		if (effectiveFilter === "story") return checkpoints.filter((c) => c.hasStoryChanges !== false);
		return checkpoints.filter((c) => c.hasCardChanges === true);
	}, [checkpoints, hasUnifiedMeta, effectiveFilter]);

	const storyCount = useMemo(
		() => (hasUnifiedMeta ? checkpoints.filter((c) => c.hasStoryChanges !== false).length : checkpoints.length),
		[checkpoints, hasUnifiedMeta],
	);
	const cardCount = useMemo(
		() => (hasUnifiedMeta ? checkpoints.filter((c) => c.hasCardChanges === true).length : 0),
		[checkpoints, hasUnifiedMeta],
	);

	const diffKey = openId ? `${openId}:${effectiveFilter}` : "";
	useEffect(() => {
		if (!openId) return;
		let live = true;
		const reqScope = effectiveFilter;
		const key = `${openId}:${reqScope}`;
		void loadDiff(openId, hasUnifiedMeta ? reqScope : undefined)
			.then((files) => {
				if (live) setDiff({ key, files });
			})
			.catch((err) => {
				if (live) setDiff({ key, files: [], error: err instanceof Error ? err.message : String(err) });
			});
		return () => {
			live = false;
		};
	}, [openId, effectiveFilter, hasUnifiedMeta, loadDiff]);

	const switchFilter = (next: "story" | "card" | "all") => {
		setScopeFilter(next);
		setOpenId(null);
	};

	if (!checkpoints.length) {
		return <div className="story-empty">{t("还没有版本历史记录。扮演推进、写作改稿或你手动编辑，都会自动记录在同一时间线上。")}</div>;
	}
	const latestAll = checkpoints[checkpoints.length - 1]!;
	return (
		<div className="story-history-wrap">
			{hasUnifiedMeta && (
				<div className="story-history-filter" role="tablist" aria-label={t("版本历史筛选")}>
					<button
						type="button"
						role="tab"
						aria-selected={effectiveFilter === "story"}
						className={`story-hf-pill ${effectiveFilter === "story" ? "active" : ""}`}
						onClick={() => switchFilter("story")}
					>
						{t("正文")} <span className="story-hf-n">{storyCount}</span>
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={effectiveFilter === "card"}
						className={`story-hf-pill ${effectiveFilter === "card" ? "active" : ""}`}
						onClick={() => switchFilter("card")}
					>
						{t("设定与界面")} <span className="story-hf-n">{cardCount}</span>
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={effectiveFilter === "all"}
						className={`story-hf-pill ${effectiveFilter === "all" ? "active" : ""}`}
						onClick={() => switchFilter("all")}
					>
						{t("全部")} <span className="story-hf-n">{checkpoints.length}</span>
					</button>
				</div>
			)}
			{filtered.length === 0 ? (
				<div className="story-empty">{t("当前筛选下尚无版本记录，可切换上方筛选查看其他文件变动。")}</div>
			) : (
				<ol className="story-history">
					{[...filtered].reverse().map((cp) => {
						const summaryTarget =
							effectiveFilter === "story"
								? cp.changed
								: effectiveFilter === "card"
									? (cp.cardChanged ?? cp.allChanged ?? cp.changed)
									: (cp.allChanged ?? cp.changed);
						const isLatest = cp.id === latestAll.id;
						return (
							<li key={cp.id} className={`story-cp ${cp.author === "user" ? "story-cp-user" : ""} ${openId === cp.id ? "story-cp-open" : ""}`}>
								<button type="button" className="story-cp-head" onClick={() => setOpenId(openId === cp.id ? null : cp.id)}>
									<span className="story-cp-time">{fmtTime(cp.ts)}</span>
									<span className="story-cp-author">{actorLabel(cp)}</span>
									<span className="story-cp-msg">
										{hasUnifiedMeta && cp.hasStoryChanges && cp.hasCardChanges && (
											<span className="story-cp-scope-tag">{t("正文+设定")}</span>
										)}
										{hasUnifiedMeta && !cp.hasStoryChanges && cp.hasCardChanges && (
											<span className="story-cp-scope-tag">{t("设定")}</span>
										)}
										{cp.message}
									</span>
									<span className="story-cp-sum">{changeSummary(summaryTarget)}</span>
								</button>
								{openId === cp.id && (
									<div className="story-cp-body">
										{diff?.key !== diffKey ? (
											<div className="story-cp-loading">{t("读取中…")}</div>
										) : diff.error ? (
											<div className="story-cp-loading">{t("读取改动失败：{err}", { err: diff.error })}</div>
										) : diff.files.length === 0 ? (
											<div className="story-cp-loading">{t("无文件改动")}</div>
										) : (
											diff.files.map((f) => (
												<details key={f.name} className={`story-diff story-diff-${f.kind}`} open={f.kind !== "removed" && !f.binary}>
													<summary>
														<span className="story-diff-kind">
															{f.kind === "added" ? t("新增") : f.kind === "modified" ? t("修改") : f.kind === "renamed" ? t("改名") : t("删除")}
														</span>
														{f.from ? `${f.from} → ${f.name}` : f.name}
														{f.binary && (
															<span className="story-cp-sum" style={{ marginLeft: 8 }}>
																{t("二进制文件（{a} → {b} 字节）", { a: f.sizeBefore ?? 0, b: f.sizeAfter ?? 0 })}
															</span>
														)}
													</summary>
													{!f.binary && f.hunks.length > 0 && (
														<pre className="story-diff-pre">
															{f.hunks
																.filter((h) => (f.kind === "modified" ? true : h.op !== " "))
																.map((h, i) => (
																	<span key={i} className={`story-diff-line story-diff-${h.op === "+" ? "add" : h.op === "-" ? "del" : "ctx"}`}>
																		{h.op} {h.text}
																		{"\n"}
																	</span>
																))}
														</pre>
													)}
												</details>
											))
										)}
										<div className="story-cp-acts">
											{(!hasUnifiedMeta || effectiveFilter === "story" || cp.hasStoryChanges) && (
												<button
													type="button"
													className="story-act"
													disabled={busy || isLatest}
													title={t("仅将正文章节恢复到此版本，不触碰角色设定与界面文件")}
													onClick={() => onRestore(cp, "files", "story")}
												>
													{t("仅恢复正文")}
												</button>
											)}
											{hasUnifiedMeta && (effectiveFilter === "card" || cp.hasCardChanges) && (
												<button
													type="button"
													className="story-act"
													disabled={busy || isLatest}
													title={t("仅将角色设定、世界书与界面恢复到此版本，绝不影响任何正文章节")}
													onClick={() => onRestore(cp, "files", "card")}
												>
													{t("仅恢复设定与界面")}
												</button>
											)}
											{hasUnifiedMeta && (effectiveFilter === "all" || (cp.hasStoryChanges && cp.hasCardChanges)) && (
												<button
													type="button"
													className="story-act"
													disabled={busy || isLatest}
													title={t("同时将正文、设定与界面全部文件恢复到此版本；讨论不变")}
													onClick={() => onRestore(cp, "files", "all")}
												>
													{t("恢复全部文件")}
												</button>
											)}
											{allowBothRestore && cp.turnId && (
												<button
													type="button"
													className="story-act"
													disabled={busy}
													title={t("文件回到这轮输入之前，讨论也截到那句输入之前")}
													onClick={() => onRestore(cp, "both", "all")}
												>
													{t("文件和对话一起回到这轮之前")}
												</button>
											)}
										</div>
									</div>
								)}
							</li>
						);
					})}
				</ol>
			)}
		</div>
	);
}

function ExportNovelModal({
	files,
	activeFile,
	defaultBookTitle,
	chatId,
	workspaceId,
	onClose,
}: {
	files: StoryFileView[];
	activeFile: string | null;
	defaultBookTitle: string;
	chatId?: string | null;
	workspaceId?: string | null;
	onClose: () => void;
}) {
	const [format, setFormat] = useState<"txt" | "html" | "md" | "zip">("txt");
	const [scope, setScope] = useState<"all" | "selected">("all");
	const [selected, setSelected] = useState<Set<string>>(() => new Set(activeFile ? [activeFile] : files.map((f) => f.name)));
	const [bookTitle, setBookTitle] = useState(defaultBookTitle);

	const toggleFile = (name: string) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	};

	const targetCount = scope === "all" ? files.length : selected.size;
	const targetChars = files
		.filter((f) => scope === "all" || selected.has(f.name))
		.reduce((sum, f) => sum + f.chars, 0);

	const handleExport = () => {
		if (targetCount === 0) return;
		const params = new URLSearchParams({ format });
		if (bookTitle.trim()) params.set("title", bookTitle.trim());
		if (scope === "selected") {
			const ordered = files.filter((f) => selected.has(f.name)).map((f) => f.name);
			params.set("files", ordered.join(","));
		}
		triggerUrlDownload(`/api/story/export?${params.toString()}`);
		onClose();
	};

	return (
		<div className="story-modal-backdrop" onClick={onClose}>
			<div className="story-modal" role="dialog" aria-modal="true" aria-label={t("导出小说与章节")} onClick={(e) => e.stopPropagation()}>
				<div className="story-modal-head">
					<span className="story-modal-title">{t("一键拼接与章节导出")}</span>
					<button type="button" className="story-icon-btn" onClick={onClose} aria-label={t("关闭")}>
						<IconClose size={15} />
					</button>
				</div>

				<div className="story-modal-body">
					<label className="story-field">
						<span className="story-field-label">{t("作品书名（用于导出文件名与书头）")}</span>
						<input
							type="text"
							className="story-input"
							value={bookTitle}
							onChange={(e) => setBookTitle(e.target.value)}
							placeholder={t("输入作品名称…")}
						/>
					</label>

					<div className="story-field">
						<span className="story-field-label">{t("选择导出格式")}</span>
						<div className="story-fmt-grid">
							<button
								type="button"
								className={`story-fmt-card ${format === "txt" ? "active" : ""}`}
								onClick={() => setFormat("txt")}
							>
								<span className="story-fmt-ext">TXT</span>
								<span className="story-fmt-name">{t("纯文本一键拼接")}</span>
								<span className="story-fmt-desc">{t("自动清洗标签符号，适合阅读器导入与外部精修")}</span>
							</button>
							<button
								type="button"
								className={`story-fmt-card ${format === "html" ? "active" : ""}`}
								onClick={() => setFormat("html")}
							>
								<span className="story-fmt-ext">HTML</span>
								<span className="story-fmt-name">{t("带目录离线阅读页")}</span>
								<span className="story-fmt-desc">{t("单文件内置章节目录、搜索、字号与昼夜切换")}</span>
							</button>
							<button
								type="button"
								className={`story-fmt-card ${format === "md" ? "active" : ""}`}
								onClick={() => setFormat("md")}
							>
								<span className="story-fmt-ext">MD</span>
								<span className="story-fmt-name">{t("Markdown 原稿拼接")}</span>
								<span className="story-fmt-desc">{t("保留完整 Markdown 排版合并为单份文档")}</span>
							</button>
							<button
								type="button"
								className={`story-fmt-card ${format === "zip" ? "active" : ""}`}
								onClick={() => setFormat("zip")}
							>
								<span className="story-fmt-ext">ZIP</span>
								<span className="story-fmt-name">{t("分章原稿压缩包")}</span>
								<span className="story-fmt-desc">{t("内含每章独立 .md 文件与一份全文拼接 TXT")}</span>
							</button>
						</div>
					</div>

					<div className="story-field">
						<div className="story-field-row">
							<span className="story-field-label">{t("导出范围")}</span>
							<div className="story-seg">
								<button
									type="button"
									className={`story-seg-btn ${scope === "all" ? "active" : ""}`}
									onClick={() => setScope("all")}
								>
									{t("整本全部（{n} 章）", { n: files.length })}
								</button>
								<button
									type="button"
									className={`story-seg-btn ${scope === "selected" ? "active" : ""}`}
									onClick={() => setScope("selected")}
								>
									{t("勾选章节")}
								</button>
							</div>
						</div>
						{scope === "selected" && (
							<div className="story-pick-list">
								<div className="story-pick-bar">
									<button type="button" className="story-link-btn" onClick={() => setSelected(new Set(files.map((f) => f.name)))}>
										{t("全选")}
									</button>
									{activeFile && (
										<button type="button" className="story-link-btn" onClick={() => setSelected(new Set([activeFile]))}>
											{t("仅选当前章")}
										</button>
									)}
									<button type="button" className="story-link-btn" onClick={() => setSelected(new Set())}>
										{t("清空")}
									</button>
								</div>
								{files.map((f, idx) => (
									<label key={f.name} className="story-pick-row">
										<input type="checkbox" checked={selected.has(f.name)} onChange={() => toggleFile(f.name)} />
										<span className="story-pick-seq">{String(idx + 1).padStart(2, "0")}</span>
										<span className="story-pick-title">{f.title}</span>
										<span className="story-pick-meta">{t("{n} 字", { n: f.chars })}</span>
									</label>
								))}
							</div>
						)}
					</div>
				</div>

				<div className="story-modal-foot">
					{workspaceId ? (
						<button
							type="button"
							className="story-link-btn"
							title={t("打包当前工作区全部文件、正文章节、双模式会话记录、世界状态、前情摘要与记忆，适合跨设备完整迁移。")}
							onClick={() => {
								void downloadWorkspaceArchive(workspaceId, { fallbackName: bookTitle || defaultBookTitle });
								onClose();
							}}
						>
							{t("导出整工作区 (.zip)")}
						</button>
					) : chatId ? (
						<button
							type="button"
							className="story-link-btn"
							title={t("连同讨论会话、记忆、历史快照完整打包为可重新导入的梨园项目包")}
							onClick={() => {
								triggerUrlDownload(`/api/chats/export?chatId=${encodeURIComponent(chatId)}`);
								onClose();
							}}
						>
							{t("导出完整项目包 (.zip)")}
						</button>
					) : (
						<span />
					)}
					<div className="story-modal-foot-right">
						<span className="story-modal-stat">{t("共 {n} 章 · {chars} 字", { n: targetCount, chars: targetChars })}</span>
						<button type="button" className="drawer-btn" onClick={onClose}>
							{t("取消")}
						</button>
						<button type="button" className="drawer-btn spv2-modal-ok" disabled={targetCount === 0} onClick={handleExport}>
							<IconDownload size={13} />
							<span>{t("立即导出")}</span>
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}

interface PendingImportDraft {
	id: string;
	sourceName: string;
	targetName: string;
	text: string;
}

function ImportChaptersModal({
	existingFiles,
	activeFile,
	busy,
	onSubmit,
	onClose,
}: {
	existingFiles: StoryFileView[];
	activeFile: string | null;
	busy: boolean;
	onSubmit: (payload: StoryBatchPayload) => Promise<void>;
	onClose: () => void;
}) {
	const [drafts, setDrafts] = useState<PendingImportDraft[]>([]);
	const [deleteOld, setDeleteOld] = useState<Set<string>>(() => new Set());
	const [note, setNote] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const fileInputRef = useRef<HTMLInputElement>(null);

	const existingSet = useMemo(() => new Set(existingFiles.map((f) => f.name)), [existingFiles]);
	const targetSet = useMemo(() => new Set(drafts.map((d) => toSafeChapterMdName(d.targetName))), [drafts]);

	const ingestFiles = async (fileList: FileList | null) => {
		if (!fileList || fileList.length === 0) return;
		const baseSeq = existingFiles.length + drafts.length + 1;
		const loaded: PendingImportDraft[] = [];
		for (let i = 0; i < fileList.length; i++) {
			const f = fileList[i]!;
			const text = await f.text();
			const rawStem = f.name.replace(/\.(?:txt|md|markdown)$/i, "");
			// 若现有章节中已有同名章（如导出 002-夜雨.txt 改完导回），默认直接匹配原章文件名以便覆盖或替换
			const matchedExisting = existingFiles.find(
				(ef) => ef.name.toLowerCase() === `${rawStem.toLowerCase()}.md` || ef.title === rawStem,
			);
			const targetName = matchedExisting ? matchedExisting.name : toSafeChapterMdName(f.name, baseSeq + i);
			loaded.push({
				id: `${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
				sourceName: f.name,
				targetName,
				text,
			});
		}
		setDrafts((prev) => [...prev, ...loaded]);
	};

	const toggleDeleteOld = (name: string) => {
		setDeleteOld((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	};

	const handleConfirm = async () => {
		if (drafts.length === 0 && deleteOld.size === 0) return;
		setSubmitting(true);
		try {
			const upserts = drafts.map((d) => ({
				name: toSafeChapterMdName(d.targetName),
				text: d.text,
			}));
			const upsertNames = new Set(upserts.map((u) => u.name));
			// 若某旧章既在删除列表又在同名覆盖列表，按覆盖处理避免误删刚写入的内容
			const deletes = [...deleteOld].filter((n) => !upsertNames.has(n));
			await onSubmit({
				upserts,
				deletes,
				message: note.trim() || undefined,
			});
			onClose();
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<div className="story-modal-backdrop" onClick={onClose}>
			<div className="story-modal" role="dialog" aria-modal="true" aria-label={t("导入章节与替换旧章")} onClick={(e) => e.stopPropagation()}>
				<div className="story-modal-head">
					<span className="story-modal-title">{t("导入外部章节 / 替换旧章")}</span>
					<button type="button" className="story-icon-btn" onClick={onClose} aria-label={t("关闭")}>
						<IconClose size={15} />
					</button>
				</div>

				<div className="story-modal-body">
					<input
						ref={fileInputRef}
						type="file"
						accept=".txt,.md,.markdown,text/plain,text/markdown"
						multiple
						hidden
						onChange={(e) => {
							void ingestFiles(e.target.files);
							e.target.value = "";
						}}
					/>
					<div
						className="story-dropzone"
						onClick={() => fileInputRef.current?.click()}
						onDragOver={(e) => e.preventDefault()}
						onDrop={(e) => {
							e.preventDefault();
							void ingestFiles(e.dataTransfer.files);
						}}
					>
						<IconUpload size={18} />
						<div className="story-dropzone-main">{t("点击选择或拖拽 .txt / .md 章节文件到这里")}</div>
						<div className="story-dropzone-sub">{t("支持一次导入单章或多章；所有增改删操作都会记入历史检查点并自动告知 agent")}</div>
					</div>

					{drafts.length > 0 && (
						<div className="story-field">
							<span className="story-field-label">{t("待导入章节（可修改保存文件名，按字典序排列章节）")}</span>
							<div className="story-import-list">
								{drafts.map((d) => {
									const finalName = toSafeChapterMdName(d.targetName);
									const willOverwrite = existingSet.has(finalName);
									return (
										<div key={d.id} className="story-import-row">
											<IconDoc size={14} />
											<input
												type="text"
												className="story-input story-import-name"
												value={d.targetName}
												onChange={(e) =>
													setDrafts((prev) => prev.map((x) => (x.id === d.id ? { ...x, targetName: e.target.value } : x)))
												}
											/>
											<span className={`story-import-tag ${willOverwrite ? "overwrite" : "new"}`}>
												{willOverwrite ? t("覆盖同名章") : t("新章节")}
											</span>
											<span className="story-pick-meta">{t("{n} 字", { n: d.text.length })}</span>
											<button
												type="button"
												className="story-icon-btn"
												onClick={() => setDrafts((prev) => prev.filter((x) => x.id !== d.id))}
												title={t("移除")}
											>
												<IconClose size={13} />
											</button>
										</div>
									);
								})}
							</div>
						</div>
					)}

					{existingFiles.length > 0 && (
						<div className="story-field">
							<div className="story-field-row">
								<span className="story-field-label">{t("顺便删除被替换的旧章节（可选）")}</span>
								{activeFile && !targetSet.has(activeFile) && (
									<button
										type="button"
										className="story-link-btn"
										onClick={() => toggleDeleteOld(activeFile)}
									>
										{deleteOld.has(activeFile) ? t("取消勾选当前章") : t("勾选当前章（{name}）", { name: activeFile })}
									</button>
								)}
							</div>
							<div className="story-pick-list story-pick-list-compact">
								{existingFiles.map((f, idx) => {
									const overwritten = targetSet.has(f.name);
									return (
										<label key={f.name} className={`story-pick-row ${overwritten ? "is-muted" : ""}`}>
											<input
												type="checkbox"
												disabled={overwritten}
												checked={!overwritten && deleteOld.has(f.name)}
												onChange={() => toggleDeleteOld(f.name)}
											/>
											<span className="story-pick-seq">{String(idx + 1).padStart(2, "0")}</span>
											<span className="story-pick-title">{f.title}</span>
											<span className="story-pick-file">{f.name}</span>
											{overwritten && <span className="story-import-tag overwrite">{t("直接覆盖")}</span>}
										</label>
									);
								})}
							</div>
						</div>
					)}

					<label className="story-field">
						<span className="story-field-label">{t("操作说明（选填，将写入历史记录并让 agent 知晓）")}</span>
						<input
							type="text"
							className="story-input"
							value={note}
							onChange={(e) => setNote(e.target.value)}
							placeholder={t("例如：在外部精修了第二章对白并替换旧稿…")}
						/>
					</label>
				</div>

				<div className="story-modal-foot">
					<span className="story-modal-stat">
						{t("导入 {inCount} 章 · 删除旧章 {delCount} 章", { inCount: drafts.length, delCount: deleteOld.size })}
					</span>
					<div className="story-modal-foot-right">
						<button type="button" className="drawer-btn" onClick={onClose} disabled={submitting}>
							{t("取消")}
						</button>
						<button
							type="button"
							className="drawer-btn spv2-modal-ok"
							disabled={submitting || busy || (drafts.length === 0 && deleteOld.size === 0)}
							onClick={() => void handleConfirm()}
						>
							<IconCheck size={13} />
							<span>{t("确认应用")}</span>
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}

export interface StoryRoleplayLiveTurn {
	charName: string;
	userName: string;
	pendingUserText?: string;
	segments: TurnSegment[];
	liveSkin?: SkinProp | null;
	thinkingLive?: boolean;
	toolNote?: string | null;
	hasStreamText?: boolean;
	hasStreamThinking?: boolean;
}

export interface StoryRoleplayLeftover {
	charName: string;
	userName?: string;
	pendingUserText?: string;
	text: string;
	thinking?: string;
	segments?: TurnSegment[];
	liveSkin?: SkinProp | null;
}

export interface StoryRoleplayActions {
	onSwipe?: (dir: "prev" | "next" | "new") => void;
	onGreetingSwitch?: (dir: "prev" | "next") => void;
	onStore?: () => void;
	onRewindLatest?: () => void;
	onDropLatestReply?: () => void;
	onEditLatestReply?: (newReplyText: string) => void;
	onEditLatestUser?: (newUserText: string) => void;
	onRetryLeftover?: () => void;
	onDismissLeftover?: () => void;
	onTts?: (text: string) => void;
	ttsBusy?: boolean;
	onCopy?: (text: string) => void;
}

export function StoryPane({
	mode = "agent",
	files,
	checkpoints,
	skin,
	focus,
	busy,
	bookTitle,
	chatId,
	workspaceId,
	onBack,
	chatCollapsed,
	onToggleChat,
	onEdit,
	onBatch,
	loadDiff,
	onRestore,
	roleplayLive,
	roleplayLeftover,
	roleplayActions,
	afterContent,
}: {
	/** 渲染模式：agent（写作双栏左侧）| roleplay（扮演单栏小说阅读器） */
	mode?: "agent" | "roleplay";
	/** null＝正文还在拉取 */
	files: StoryFileView[] | null;
	checkpoints: WireCheckpoint[];
	/** 一档卡皮肤（与扮演气泡同一份） */
	skin: SkinProp | null;
	/** 讨论区检查点卡片点击：优先定位新章正文，或切到历史并展开 diff */
	focus: { file?: string; checkpointId?: string; openHistory?: boolean; tick: number } | null;
	/** 生成中：编辑/恢复不可用 */
	busy: boolean;
	/** 默认书名（项目名或角色卡名） */
	bookTitle?: string;
	/** 当前子项目 id（用于完整项目 zip 导出） */
	chatId?: string | null;
	/** 当前 V3 工作区 id（用于整工作区迁移包 .liyuan-ws.zip 导出） */
	workspaceId?: string | null;
	/** 手机：滑回讨论那一页（仅写作双栏） */
	onBack?: () => void;
	/** 桌面：讨论栏收起/展开（仅写作双栏） */
	chatCollapsed?: boolean;
	onToggleChat?: () => void;
	/** 用户直接改稿（写文件并落检查点） */
	onEdit: (file: StoryFileView, text: string) => Promise<void>;
	/** 用户批量操作章节（新建/改名/删章/外部导入替换） */
	onBatch: (payload: StoryBatchPayload) => Promise<void>;
	loadDiff: (id: string, scope?: "story" | "card" | "all") => Promise<StoryDiffFile[]>;
	onRestore: (cp: WireCheckpoint, scope: "files" | "both", repoScope?: "story" | "card" | "all") => void;
	/** 扮演模式正在流式生成新一拍时的实时预览 */
	roleplayLive?: StoryRoleplayLiveTurn | null;
	/** 扮演模式中止或出错未落盘时的残稿留痕 */
	roleplayLeftover?: StoryRoleplayLeftover | null;
	/** 扮演模式最新章/开场白专属操作（swipe / 重 roll / 存档 / 回退 / TTS） */
	roleplayActions?: StoryRoleplayActions;
	/** 挂载在正文画布底部的扩展区（承载 DraftPanel / 选择卡等） */
	afterContent?: ReactNode;
}) {
	const isRoleplay = mode === "roleplay";
	const seen = useRef<Set<string> | null>(null);
	const paneRef = useRef<HTMLDivElement>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const atBottomRef = useRef(true);
	const [atBottom, setAtBottom] = useState(true);
	const [prefs, setPrefs] = useState<ReaderPrefs>(() => loadReaderPrefs(mode));
	useEffect(() => {
		setPrefs(loadReaderPrefs(mode));
	}, [mode]);
	const [narrowPane, setNarrowPane] = useState(false);
	const [activeChapter, setActiveChapter] = useState<string | null>(null);
	const [editing, setEditing] = useState<string | null>(null);
	const [editingUserLead, setEditingUserLead] = useState<{ file: string; draft: string } | null>(null);
	const [tab, setTab] = useState<"text" | "history">("text");
	const [tocSearch, setTocSearch] = useState("");
	const [prefsOpen, setPrefsOpen] = useState(false);
	const [exportOpen, setExportOpen] = useState(false);
	const [importOpen, setImportOpen] = useState(false);
	const [creatingChapter, setCreatingChapter] = useState(false);
	const [newChapterName, setNewChapterName] = useState("");
	const [renamingFile, setRenamingFile] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [confirmDeleteFile, setConfirmDeleteFile] = useState<string | null>(null);

	const updatePrefs = (patch: Partial<ReaderPrefs>) => {
		setPrefs((prev) => {
			const next = { ...prev, ...patch };
			saveReaderPrefs(mode, next);
			return next;
		});
	};

	useEffect(() => {
		const el = paneRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver((entries) => {
			const w = entries[0]?.contentRect.width ?? el.clientWidth;
			setNarrowPane(w > 0 && w < 680);
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	const fileId = (name: string) => `story-f-${encodeURIComponent(name)}`;
	const scrollTo = (id: string, smooth = true) => {
		document.getElementById(id)?.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
	};

	// 保持 activeChapter 始终指向合法章节（扮演模式首次进入默认落到最新一拍）
	useEffect(() => {
		if (!files || files.length === 0) {
			setActiveChapter(null);
			return;
		}
		if (!activeChapter || !files.some((f) => f.name === activeChapter)) {
			const initial = isRoleplay ? files[files.length - 1]! : files[0]!;
			setActiveChapter(initial.name);
		}
	}, [files, activeChapter, isRoleplay]);

	// 扮演模式开始流式生成时，仅在开拍瞬间切到末拍；流式输出过程中尊重玩家上翻自由，处于底部时自动跟随
	const prevLiveRef = useRef(false);
	useEffect(() => {
		const isLive = Boolean(isRoleplay && roleplayLive);
		const justStarted = isLive && !prevLiveRef.current;
		prevLiveRef.current = isLive;
		if (!isLive) return;
		if (justStarted) {
			if (tab !== "text") setTab("text");
			if (files && files.length > 0 && prefs.mode === "paged") {
				const lastName = files[files.length - 1]!.name;
				if (activeChapter !== lastName) setActiveChapter(lastName);
			}
			atBottomRef.current = true;
			setAtBottom(true);
		}
		if (atBottomRef.current) {
			requestAnimationFrame(() => {
				const el = bodyRef.current;
				if (el) el.scrollTo({ top: el.scrollHeight, behavior: justStarted ? "smooth" : "auto" });
			});
		}
	}, [isRoleplay, Boolean(roleplayLive), roleplayLive?.segments.length, roleplayLive?.hasStreamText, tab, files, prefs.mode, activeChapter]);

	useEffect(() => {
		const el = bodyRef.current;
		if (!isRoleplay || !roleplayLive || !el || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => {
			if (atBottomRef.current) el.scrollTop = el.scrollHeight;
		});
		for (const child of Array.from(el.children)) ro.observe(child);
		return () => ro.disconnect();
	}, [isRoleplay, Boolean(roleplayLive), files?.length]);

	useEffect(() => {
		if (!focus) return;
		if (focus.file && !focus.openHistory) {
			setTab("text");
			setActiveChapter(focus.file);
			requestAnimationFrame(() => {
				if (prefs.mode === "paged") bodyRef.current?.scrollTo({ top: 0 });
				else scrollTo(fileId(focus.file!));
			});
		} else if (focus.checkpointId) {
			setTab("history");
		}
	}, [focus, prefs.mode]);

	// 新出现的章节自动跳转到它（含从 0 章落成第 1 章的首拍场景；仅首次挂载初始化集合不误滚）
	useEffect(() => {
		if (!files) return;
		const prev = seen.current;
		const nextSet = new Set(files.map((f) => f.name));
		seen.current = nextSet;
		if (prev !== null) {
			const fresh = files.filter((f) => !prev.has(f.name));
			const last = fresh.at(-1);
			if (last && tab === "text") {
				setActiveChapter(last.name);
				requestAnimationFrame(() => {
					if (prefs.mode === "paged") bodyRef.current?.scrollTo({ top: 0, behavior: "smooth" });
					else scrollTo(fileId(last.name));
				});
			}
		}
		if (editing && !files.some((f) => f.name === editing)) setEditing(null);
	}, [files, editing, tab, prefs.mode]);

	const selectChapter = (name: string) => {
		setTab("text");
		setActiveChapter(name);
		if (narrowPane) updatePrefs({ tocOpen: false });
		requestAnimationFrame(() => {
			if (prefs.mode === "paged") {
				bodyRef.current?.scrollTo({ top: 0, behavior: "smooth" });
			} else {
				scrollTo(fileId(name));
			}
		});
	};

	const activeIdx = useMemo(() => {
		if (!files || !files.length) return -1;
		const idx = files.findIndex((f) => f.name === activeChapter);
		return idx >= 0 ? idx : 0;
	}, [files, activeChapter]);

	const currentFile = files && activeIdx >= 0 ? files[activeIdx] ?? null : null;
	const prevFile = files && activeIdx > 0 ? files[activeIdx - 1] ?? null : null;
	const nextFile = files && activeIdx >= 0 && activeIdx < files.length - 1 ? files[activeIdx + 1] ?? null : null;

	const filteredToc = useMemo(() => {
		if (!files) return [];
		const q = tocSearch.trim().toLowerCase();
		if (!q) return files.map((f, idx) => ({ file: f, idx }));
		return files
			.map((f, idx) => ({ file: f, idx }))
			.filter(({ file }) => file.title.toLowerCase().includes(q) || file.name.toLowerCase().includes(q));
	}, [files, tocSearch]);

	const visibleChapters = useMemo(() => {
		if (!files) return [];
		if (prefs.mode === "paged") {
			return currentFile ? [{ file: currentFile, idx: activeIdx }] : [];
		}
		return files.map((file, idx) => ({ file, idx }));
	}, [files, prefs.mode, currentFile, activeIdx]);

	const handleBodyScroll = () => {
		const el = bodyRef.current;
		if (!el) return;
		const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
		atBottomRef.current = nearBottom;
		setAtBottom((cur) => (cur === nearBottom ? cur : nearBottom));
		if (prefs.mode !== "scroll" || !files || files.length < 2) return;
		const containerTop = el.getBoundingClientRect().top;
		let best = files[0]!.name;
		for (const f of files) {
			const node = document.getElementById(fileId(f.name));
			if (!node) continue;
			if (node.getBoundingClientRect().top - containerTop <= 100) best = f.name;
			else break;
		}
		if (best !== activeChapter) setActiveChapter(best);
	};

	const handleCreateChapter = async () => {
		const seq = (files?.length ?? 0) + 1;
		const targetName = toSafeChapterMdName(newChapterName || t("第{n}章", { n: seq }), seq);
		const title = targetName.replace(/\.md$/i, "").replace(/^[\d.\-_ ]+/, "") || targetName.replace(/\.md$/i, "");
		await onBatch({
			upserts: [{ name: targetName, text: `# ${title}\n\n` }],
			message: t("手动新建章节 {name}", { name: targetName }),
		});
		setCreatingChapter(false);
		setNewChapterName("");
		setActiveChapter(targetName);
		setEditing(targetName);
	};

	const handleCommitRename = async (fromName: string) => {
		const toName = toSafeChapterMdName(renameDraft);
		setRenamingFile(null);
		if (!toName || toName === fromName) return;
		await onBatch({
			renames: [{ from: fromName, to: toName }],
			message: t("重命名章节 {from} → {to}", { from: fromName, to: toName }),
		});
		if (activeChapter === fromName) setActiveChapter(toName);
	};

	const handleDeleteChapter = async (name: string) => {
		setConfirmDeleteFile(null);
		await onBatch({
			deletes: [name],
			message: t("手动删除章节 {name}", { name }),
		});
	};

	const exportSingleChapterTxt = (name: string, title: string) => {
		const params = new URLSearchParams({ format: "txt", files: name, title });
		triggerUrlDownload(`/api/story/export?${params.toString()}`);
	};

	const totalChars = files?.reduce((n, f) => n + f.chars, 0) ?? 0;
	const lineHeightVal = prefs.lineHeight === "compact" ? 1.72 : prefs.lineHeight === "relaxed" ? 2.2 : 1.96;
	const maxWidthVal = prefs.width === "full" ? "100%" : prefs.width === "wide" ? "880px" : "700px";

	return (
		<div
			ref={paneRef}
			className={`story-pane-inner ${prefs.fontFamily === "serif" ? "story-font-serif" : "story-font-sans"} ${narrowPane ? "story-pane-narrow" : ""}`}
			style={
				{
					"--story-fs": `${prefs.fontSize}px`,
					"--story-lh": String(lineHeightVal),
					"--story-mw": maxWidthVal,
				} as React.CSSProperties
			}
		>
			{/* 顶部控制栏（38px 与右侧讨论栏顶标行平齐） */}
			<div className="story-head">
				{!isRoleplay && onBack && (
					<button type="button" className="story-back" onClick={onBack} aria-label={t("回到讨论")}>
						<IconChevronLeft size={13} />
						<span>{t("讨论")}</span>
					</button>
				)}

				<button
					type="button"
					className={`story-toc-trigger ${prefs.tocOpen ? "active" : ""}`}
					onClick={() => {
						if (tab !== "text") setTab("text");
						setPrefsOpen(false);
						updatePrefs({ tocOpen: !prefs.tocOpen });
					}}
					aria-expanded={prefs.tocOpen}
					title={prefs.tocOpen ? t("收起章节目录") : t("展开章节目录")}
				>
					<IconList size={14} />
					<span>{t("目录")}</span>
					{files && files.length > 0 && <span className="story-toc-count">{files.length}</span>}
				</button>

				<span className="story-head-crumb" title={currentFile ? `${currentFile.title} (${currentFile.name})` : undefined}>
					{tab === "history"
						? t("修改与检查点历史")
						: !files
							? t("读取中…")
							: prefs.mode === "paged" && currentFile
								? `${activeIdx + 1}/${files.length} · ${currentFile.title}`
								: t("{n} 章 · {chars} 字", { n: files.length, chars: totalChars })}
				</span>

				<div className="story-head-tools">
					{tab === "text" && files && files.length > 0 && (
						<span className="story-seg story-head-mode-seg" role="group" aria-label={t("阅读模式")}>
							<button
								type="button"
								className={`story-seg-btn ${prefs.mode === "paged" ? "active" : ""}`}
								onClick={() => updatePrefs({ mode: "paged" })}
								title={t("单章沉浸翻页阅读")}
							>
								{t("分章")}
							</button>
							<button
								type="button"
								className={`story-seg-btn ${prefs.mode === "scroll" ? "active" : ""}`}
								onClick={() => updatePrefs({ mode: "scroll" })}
								title={t("整本上下连续滚动")}
							>
								{t("连读")}
							</button>
						</span>
					)}

					{tab === "text" && (
						<div className="story-pop-anchor">
							<button
								type="button"
								className={`story-tool-btn ${prefsOpen ? "active" : ""}`}
								onClick={() => setPrefsOpen((v) => !v)}
								title={t("阅读字号、行距与版心设置")}
							>
								Aa
							</button>
							{prefsOpen && (
								<>
									<div className="tb-new-backdrop" onClick={() => setPrefsOpen(false)} />
									<div className="story-prefs-pop" role="dialog" aria-label={t("阅读设置")}>
										<div className="story-pref-row story-pref-mode-row">
											<span className="story-pref-lbl">{t("阅读模式")}</span>
											<div className="story-seg">
												<button
													type="button"
													className={`story-seg-btn ${prefs.mode === "paged" ? "active" : ""}`}
													onClick={() => updatePrefs({ mode: "paged" })}
												>
													{t("分章")}
												</button>
												<button
													type="button"
													className={`story-seg-btn ${prefs.mode === "scroll" ? "active" : ""}`}
													onClick={() => updatePrefs({ mode: "scroll" })}
												>
													{t("连读")}
												</button>
											</div>
										</div>
										<div className="story-pref-row">
											<span className="story-pref-lbl">{t("字号")}</span>
											<div className="story-seg">
												{([14, 16, 18, 20] as const).map((sz) => (
													<button
														key={sz}
														type="button"
														className={`story-seg-btn ${prefs.fontSize === sz ? "active" : ""}`}
														onClick={() => updatePrefs({ fontSize: sz })}
													>
														{sz}
													</button>
												))}
											</div>
										</div>
										<div className="story-pref-row">
											<span className="story-pref-lbl">{t("行距")}</span>
											<div className="story-seg">
												<button
													type="button"
													className={`story-seg-btn ${prefs.lineHeight === "compact" ? "active" : ""}`}
													onClick={() => updatePrefs({ lineHeight: "compact" })}
												>
													{t("紧凑")}
												</button>
												<button
													type="button"
													className={`story-seg-btn ${prefs.lineHeight === "normal" ? "active" : ""}`}
													onClick={() => updatePrefs({ lineHeight: "normal" })}
												>
													{t("标准")}
												</button>
												<button
													type="button"
													className={`story-seg-btn ${prefs.lineHeight === "relaxed" ? "active" : ""}`}
													onClick={() => updatePrefs({ lineHeight: "relaxed" })}
												>
													{t("舒朗")}
												</button>
											</div>
										</div>
										<div className="story-pref-row">
											<span className="story-pref-lbl">{t("页宽")}</span>
											<div className="story-seg">
												<button
													type="button"
													className={`story-seg-btn ${prefs.width === "standard" ? "active" : ""}`}
													onClick={() => updatePrefs({ width: "standard" })}
												>
													{t("适中")}
												</button>
												<button
													type="button"
													className={`story-seg-btn ${prefs.width === "wide" ? "active" : ""}`}
													onClick={() => updatePrefs({ width: "wide" })}
												>
													{t("宽幅")}
												</button>
												<button
													type="button"
													className={`story-seg-btn ${prefs.width === "full" ? "active" : ""}`}
													onClick={() => updatePrefs({ width: "full" })}
												>
													{t("满幅")}
												</button>
											</div>
										</div>
										<div className="story-pref-row">
											<span className="story-pref-lbl">{t("字体")}</span>
											<div className="story-seg">
												<button
													type="button"
													className={`story-seg-btn ${prefs.fontFamily === "serif" ? "active" : ""}`}
													onClick={() => updatePrefs({ fontFamily: "serif" })}
												>
													{t("宋体")}
												</button>
												<button
													type="button"
													className={`story-seg-btn ${prefs.fontFamily === "sans" ? "active" : ""}`}
													onClick={() => updatePrefs({ fontFamily: "sans" })}
												>
													{t("黑体")}
												</button>
											</div>
										</div>
									</div>
								</>
							)}
						</div>
					)}

					<button
						type="button"
						className="story-tool-btn"
						disabled={busy}
						onClick={() => {
							setPrefsOpen(false);
							setImportOpen(true);
						}}
						title={t("导入外部 .txt / .md 章节，或替换删除旧章")}
					>
						<IconUpload size={13} />
						<span className="story-tool-txt">{t("导入")}</span>
					</button>

					<button
						type="button"
						className="story-tool-btn"
						disabled={!files || files.length === 0}
						onClick={() => {
							setPrefsOpen(false);
							setExportOpen(true);
						}}
						title={t("一键拼接导出整本小说（TXT / 离线 HTML / MD / ZIP）")}
					>
						<IconDownload size={13} />
						<span className="story-tool-txt">{t("导出")}</span>
					</button>

					<span className="story-tabs" role="tablist">
						<button
							type="button"
							role="tab"
							aria-selected={tab === "text"}
							className={`story-tab ${tab === "text" ? "story-tab-on" : ""}`}
							onClick={() => setTab("text")}
						>
							{t("正文")}
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={tab === "history"}
							className={`story-tab ${tab === "history" ? "story-tab-on" : ""}`}
							onClick={() => setTab("history")}
						>
							{t("历史")}
							{checkpoints.length ? ` ${checkpoints.length}` : ""}
						</button>
					</span>

					{!isRoleplay && onToggleChat && (
						<button
							type="button"
							className="story-chat-toggle"
							onClick={onToggleChat}
							aria-expanded={!chatCollapsed}
							title={chatCollapsed ? t("展开讨论") : t("收起讨论")}
							aria-label={chatCollapsed ? t("展开讨论") : t("收起讨论")}
						>
							{chatCollapsed ? <IconChevronLeft size={15} /> : <IconChevronRight size={15} />}
						</button>
					)}
				</div>
			</div>

			{tab === "history" ? (
				<div className="story-body">
					<HistoryList
						checkpoints={checkpoints}
						busy={busy}
						allowBothRestore={!isRoleplay}
						focusCheckpointId={focus?.checkpointId}
						focusTick={focus?.tick}
						loadDiff={loadDiff}
						onRestore={onRestore}
					/>
				</div>
			) : (
				<div className="story-workspace">
					{/* 点击展开的章节目录侧栏 */}
					{prefs.tocOpen && (
						<>
							{narrowPane && <div className="story-toc-backdrop" onClick={() => updatePrefs({ tocOpen: false })} />}
							<aside className="story-toc-drawer" aria-label={t("章节目录")}>
								<div className="story-toc-head">
									<div className="story-toc-head-left">
										<span className="story-toc-head-title">{t("章节目录")}</span>
										<span className="story-toc-head-sub">{t("{n} 章 · {chars} 字", { n: files?.length ?? 0, chars: totalChars })}</span>
									</div>
									<div className="story-toc-head-acts">
										<button
											type="button"
											className="story-icon-btn"
											disabled={busy}
											onClick={() => {
												setCreatingChapter((v) => !v);
												setNewChapterName("");
											}}
											title={t("新建章节")}
										>
											<IconPlus size={14} />
										</button>
										<button
											type="button"
											className="story-icon-btn"
											onClick={() => updatePrefs({ tocOpen: false })}
											title={t("收起目录")}
										>
											<IconClose size={14} />
										</button>
									</div>
								</div>

								{creatingChapter && (
									<div className="story-toc-create">
										<input
											type="text"
											className="story-input"
											autoFocus
											value={newChapterName}
											onChange={(e) => setNewChapterName(e.target.value)}
											placeholder={t("输入新章标题…")}
											onKeyDown={(e) => {
												if (e.key === "Enter") void handleCreateChapter();
												else if (e.key === "Escape") setCreatingChapter(false);
											}}
										/>
										<button type="button" className="rc-btn rc-btn-primary" disabled={busy} onClick={() => void handleCreateChapter()}>
											{t("创建")}
										</button>
									</div>
								)}

								{files && files.length >= 3 && (
									<div className="story-toc-search-wrap">
										<div className="story-toc-search">
											<IconSearch size={12} />
											<input
												type="search"
												value={tocSearch}
												onChange={(e) => setTocSearch(e.target.value)}
												placeholder={t("搜索章节…")}
											/>
										</div>
									</div>
								)}

								<div className="story-toc-list">
									{!files || files.length === 0 ? (
										<div className="story-toc-empty">{t("暂无章节")}</div>
									) : filteredToc.length === 0 ? (
										<div className="story-toc-empty">{t("无匹配章节")}</div>
									) : (
										filteredToc.map(({ file: f, idx }) => {
											const isCur = f.name === currentFile?.name;
											if (renamingFile === f.name) {
												return (
													<div key={f.name} className="story-toc-rename">
														<input
															type="text"
															className="story-input"
															autoFocus
															value={renameDraft}
															onChange={(e) => setRenameDraft(e.target.value)}
															onKeyDown={(e) => {
																if (e.key === "Enter") void handleCommitRename(f.name);
																else if (e.key === "Escape") setRenamingFile(null);
															}}
														/>
														<button type="button" className="story-icon-btn" onClick={() => void handleCommitRename(f.name)} title={t("确定")}>
															<IconCheck size={13} />
														</button>
														<button type="button" className="story-icon-btn" onClick={() => setRenamingFile(null)} title={t("取消")}>
															<IconClose size={13} />
														</button>
													</div>
												);
											}
											if (confirmDeleteFile === f.name) {
												return (
													<div key={f.name} className="story-toc-del-confirm">
														<span>{t("删除「{title}」？", { title: f.title })}</span>
														<button type="button" className="story-del-yes" disabled={busy} onClick={() => void handleDeleteChapter(f.name)}>
															{t("删除")}
														</button>
														<button type="button" className="story-link-btn" onClick={() => setConfirmDeleteFile(null)}>
															{t("取消")}
														</button>
													</div>
												);
											}
											return (
												<div key={f.name} className={`story-toc-row ${isCur ? "active" : ""}`}>
													<button type="button" className="story-toc-row-main" onClick={() => selectChapter(f.name)} title={f.name}>
														<span className="story-toc-seq">{String(idx + 1).padStart(2, "0")}</span>
														<span className="story-toc-name">{f.title}</span>
														<span className="story-toc-chars">{f.chars}</span>
													</button>
													<div className="story-toc-row-acts">
														<button
															type="button"
															className="story-row-ico"
															disabled={busy}
															title={t("重命名 / 调整章节序号")}
															onClick={(e) => {
																e.stopPropagation();
																setRenamingFile(f.name);
																setRenameDraft(f.name.replace(/\.md$/i, ""));
															}}
														>
															<IconPencil size={12} />
														</button>
														<button
															type="button"
															className="story-row-ico"
															title={t("单独导出本章 (.txt)")}
															onClick={(e) => {
																e.stopPropagation();
																exportSingleChapterTxt(f.name, f.title);
															}}
														>
															<IconDownload size={12} />
														</button>
														<button
															type="button"
															className="story-row-ico danger"
															disabled={busy}
															title={t("删除本章")}
															onClick={(e) => {
																e.stopPropagation();
																setConfirmDeleteFile(f.name);
															}}
														>
															<IconTrash size={12} />
														</button>
													</div>
												</div>
											);
										})
									)}
								</div>
							</aside>
						</>
					)}

					{/* 小说正文阅读画布 */}
					<div ref={bodyRef} className="story-body" onScroll={handleBodyScroll}>
						{files && files.length === 0 && !roleplayLive && (
							<div className="story-empty-box">
								<div className="story-empty-title">{t("还没有正文章节")}</div>
								<div className="story-empty-sub">
									{isRoleplay
										? t("在下方输入框发言即可开始扮演并自动落成正文章节，也可以手动新建或导入已有章节。")
										: t("可以在右侧与 agent 讨论大纲并让它动笔，也可以直接手动新建或导入外部写好的章节。")}
								</div>
								<div className="story-empty-acts">
									<button
										type="button"
										className="rc-btn rc-btn-primary"
										disabled={busy}
										onClick={() => {
											updatePrefs({ tocOpen: true });
											setCreatingChapter(true);
										}}
									>
										<IconPlus size={13} />
										<span>{t("新建第一章")}</span>
									</button>
									<button type="button" className="rc-btn" disabled={busy} onClick={() => setImportOpen(true)}>
										<IconUpload size={13} />
										<span>{t("导入章节 (.txt / .md)")}</span>
									</button>
								</div>
							</div>
						)}

						{visibleChapters.map(({ file: f, idx }) => {
							const meta = f.beatMeta;
							const isLastChapter = Boolean(files && idx === files.length - 1);
							const onlyGreeting = Boolean(files && files.length === 1 && meta?.isGreeting);
							const rawMetaTimeline = (meta?.timeline ?? []) as TurnSegment[];
							const hasDraftInMeta = rawMetaTimeline.some((s) => s.kind === "text" && s.draft === true);
							const processSegs = rawMetaTimeline.filter((s) =>
								hasDraftInMeta ? !(s.kind === "text" && s.draft === true) : s.kind !== "text",
							);
							return (
							<article key={f.name} id={fileId(f.name)} data-story-file={f.name} data-mesid={meta?.messageId ?? idx} className="story-chapter">
								<header className="story-chapter-header">
									<div className="story-chapter-kicker">
										<span className="story-chapter-seq">{t("第 {n} 章", { n: idx + 1 })}</span>
										<span className="story-chapter-dot">·</span>
										<span className="story-chapter-file-chip" title={f.name}>{f.name}</span>
										<span className="story-chapter-dot">·</span>
										<span>{t("{n} 字", { n: f.chars })}</span>
										{f.mtime > 0 && (
											<>
												<span className="story-chapter-dot">·</span>
												<span>{fmtTime(f.mtime)}</span>
											</>
										)}
										{meta?.unfinished && <span className="story-unfinished-tag">{t("未完成")}</span>}
									</div>
									<div className="story-chapter-title-row">
										<h2 className="story-chapter-title">{f.title}</h2>
										<div className="story-chapter-acts">
											<button
												type="button"
												className="story-act"
												disabled={busy || editing !== null}
												onClick={() => setEditing(f.name)}
											>
												<IconEdit size={11} />
												<span>{t("编辑")}</span>
											</button>
											<button
												type="button"
												className="story-act"
												title={t("把本章单独导出为 .txt，方便外部精修后再导回替换")}
												onClick={() => exportSingleChapterTxt(f.name, f.title)}
											>
												<IconDownload size={11} />
												<span>{t("导出本章")}</span>
											</button>
											{isRoleplay && meta?.isLatest && roleplayActions?.onRewindLatest ? (
												<button
													type="button"
													className="story-act danger-hover"
													disabled={busy || editing !== null}
													title={t("回退删除本轮对话（同步清理会话树与本拍正文）")}
													onClick={roleplayActions.onRewindLatest}
												>
													<IconTrash size={11} />
													<span>{t("删除本拍")}</span>
												</button>
											) : confirmDeleteFile === f.name ? (
												<span className="story-inline-del">
													<button type="button" className="story-act danger" disabled={busy} onClick={() => void handleDeleteChapter(f.name)}>
														{t("确认删除")}
													</button>
													<button type="button" className="story-act" onClick={() => setConfirmDeleteFile(null)}>
														{t("取消")}
													</button>
												</span>
											) : (
												<button
													type="button"
													className="story-act danger-hover"
													disabled={busy || editing !== null}
													onClick={() => setConfirmDeleteFile(f.name)}
												>
													<IconTrash size={11} />
													<span>{t("删除")}</span>
												</button>
											)}
										</div>
									</div>
								</header>

								{editing === f.name ? (
									<FileEditor
										file={
											isRoleplay && (meta?.isLatest || onlyGreeting) && roleplayActions?.onEditLatestReply
												? {
														...f,
														text: f.userLead
															? f.text.replace(/^(?:>[^\n]*\n)+\s*\n?/, "")
															: f.text,
													}
												: f
										}
										busy={busy}
										onSave={async (text) => {
											if (isRoleplay && (meta?.isLatest || onlyGreeting) && roleplayActions?.onEditLatestReply) {
												roleplayActions.onEditLatestReply(text);
											} else {
												await onEdit(f, text);
											}
											setEditing(null);
										}}
										onCancel={() => setEditing(null)}
									/>
								) : (
									<div className="story-chapter-prose">
										{editingUserLead?.file === f.name ? (
											<div className="story-editor" style={{ marginBottom: 12 }}>
												<textarea
													className="story-editor-text"
													rows={4}
													value={editingUserLead.draft}
													onChange={(e) => setEditingUserLead({ file: f.name, draft: e.target.value })}
													autoFocus
												/>
												<div className="story-editor-row">
													<span className="story-editor-meta">{t("修改上一句发言并重新生成本拍")}</span>
													<button type="button" className="drawer-btn" onClick={() => setEditingUserLead(null)}>
														{t("取消")}
													</button>
													<button
														type="button"
														className="drawer-btn spv2-modal-ok"
														disabled={busy || !editingUserLead.draft.trim()}
														onClick={() => {
															const next = editingUserLead.draft.trim();
															if (!next) return;
															setEditingUserLead(null);
															roleplayActions?.onEditLatestUser?.(next);
														}}
													>
														{t("重新生成")}
													</button>
												</div>
											</div>
										) : f.userLead ? (
											<blockquote className="story-player-lead">
												{f.userSpeaker && <span className="story-player-speaker">{f.userSpeaker}</span>}
												<div className="story-player-text">{f.userLead}</div>
											</blockquote>
										) : null}
										{isRoleplay && meta?.notes && meta.notes.length > 0 && (
											<div className="story-beat-notes">
												{meta.notes.map((n, ni) => (
													<div key={ni} className="story-beat-note-chip">
														<IconPencil size={11} />
														<span>{n}</span>
													</div>
												))}
											</div>
										)}
										{isRoleplay && processSegs.length > 0 ? (
											<div className="story-beat-timeline">
												<TurnTimeline segments={processSegs} plain prepOnly />
											</div>
										) : isRoleplay && meta?.thinking ? (
											<div className="story-beat-timeline">
												<ThinkingBlock text={meta.thinking} />
											</div>
										) : null}
										<RichContent text={stripLeadingMarkdownH1(f.display)} skin={skin} messageId={meta?.messageId} />
									</div>
								)}

								{/* 扮演模式章尾交互条：末拍/唯一开场展示完整操作，其余历史拍保留复制与朗读 */}
								{isRoleplay && editing !== f.name && !busy && roleplayActions && (
									<div className="story-rp-bar">
										{onlyGreeting && meta?.greetingPick && meta.greetingPick.total > 1 && roleplayActions.onGreetingSwitch && (
											<span className="story-rp-swipe">
												<button
													type="button"
													className="story-act"
													onClick={() => roleplayActions.onGreetingSwitch!("prev")}
													title={t("上一条开场白")}
												>
													<IconChevronLeft size={12} />
												</button>
												<span className="story-rp-swipe-idx">
													{meta.greetingPick.index + 1}/{meta.greetingPick.total}
												</span>
												<button
													type="button"
													className="story-act"
													onClick={() => roleplayActions.onGreetingSwitch!("next")}
													title={t("下一条开场白")}
												>
													<IconChevronRight size={12} />
												</button>
											</span>
										)}
										{!onlyGreeting && meta?.isLatest && roleplayActions.onSwipe && (
											<span className="story-rp-swipe">
												<button
													type="button"
													className="story-act"
													disabled={(meta.swipe?.index ?? 0) <= 0}
													onClick={() => roleplayActions.onSwipe!("prev")}
													title={t("上一条变体")}
												>
													<IconChevronLeft size={12} />
												</button>
												<span className="story-rp-swipe-idx">
													{(meta.swipe?.index ?? 0) + 1}/{Math.max(1, meta.swipe?.total ?? 1)}
												</span>
												<button
													type="button"
													className="story-act"
													onClick={() => roleplayActions.onSwipe!("next")}
													title={t("下一条变体（末条时重新生成）")}
												>
													<IconChevronRight size={12} />
												</button>
												<button
													type="button"
													className="story-act"
													onClick={() => roleplayActions.onSwipe!("new")}
													title={t("重新生成本拍")}
												>
													<IconRefresh size={11} />
													<span>{t("重 roll")}</span>
												</button>
											</span>
										)}
										{!onlyGreeting && meta?.isLatest && f.userLead && roleplayActions.onEditLatestUser && (
											<button
												type="button"
												className="story-act"
												onClick={() => setEditingUserLead({ file: f.name, draft: f.userLead || "" })}
												title={t("修改上一句玩家发言并重新生成本拍")}
											>
												<IconPencil size={11} />
												<span>{t("改我发言")}</span>
											</button>
										)}
										{!onlyGreeting && meta?.isLatest && roleplayActions.onDropLatestReply && (
											<button
												type="button"
												className="story-act"
												onClick={roleplayActions.onDropLatestReply}
												title={t("仅删除这条 AI 回复（保留我的发言）")}
											>
												<IconTrash size={11} />
												<span>{t("删回复")}</span>
											</button>
										)}
										{(meta?.isLatest || (isLastChapter && !meta?.isGreeting) || onlyGreeting) && roleplayActions.onStore && (
											<button type="button" className="story-act" onClick={roleplayActions.onStore} title={t("在世界线钉一个存档点")}>
												<IconSave size={11} />
												<span>{t("存档")}</span>
											</button>
										)}
										{!onlyGreeting && meta?.isLatest && roleplayActions.onRewindLatest && (
											<button type="button" className="story-act" onClick={roleplayActions.onRewindLatest} title={t("回退到本拍之前")}>
												<IconUndo size={11} />
												<span>{t("回退")}</span>
											</button>
										)}
										{roleplayActions.onTts && (
											<button
												type="button"
												className="story-act"
												disabled={roleplayActions.ttsBusy}
												onClick={() => {
													const plainForTts = (f.display || f.text)
														.replace(/<!doctype\s+html[\s\S]*?<\/html\s*>/gi, "")
														.replace(/<html[\s>][\s\S]*?<\/html\s*>/gi, "")
														.replace(/<(style|script|details)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
														.replace(/<!--[\s\S]*?--!?>/g, "")
														.replace(/<[^>]+>/g, " ")
														.replace(/\s+/g, " ")
														.trim();
													roleplayActions.onTts!(plainForTts || f.text);
												}}
												title={t("语音朗读本章")}
											>
												<IconSpeaker size={11} />
												<span>{t("朗读")}</span>
											</button>
										)}
										{roleplayActions.onCopy && (
											<button
												type="button"
												className="story-act"
												onClick={() => roleplayActions.onCopy!(f.text)}
												title={t("复制本章原文")}
											>
												<IconCopy size={11} />
												<span>{t("复制")}</span>
											</button>
										)}
									</div>
								)}

								{prefs.mode === "paged" && editing !== f.name && files && files.length > 0 && (
									<nav className="story-pager" aria-label={t("章节翻页")}>
										<button
											type="button"
											className="story-pager-btn"
											disabled={!prevFile}
											onClick={() => prevFile && selectChapter(prevFile.name)}
										>
											<span className="story-pager-dir">{t("← 上一章")}</span>
											<span className="story-pager-name">{prevFile ? prevFile.title : t("已是第一章")}</span>
										</button>
										<button
											type="button"
											className="story-pager-toc"
											onClick={() => updatePrefs({ tocOpen: !prefs.tocOpen })}
										>
											<IconList size={13} />
											<span>
												{t("目录")} ({idx + 1}/{files.length})
											</span>
										</button>
										<button
											type="button"
											className="story-pager-btn align-right"
											disabled={!nextFile}
											onClick={() => nextFile && selectChapter(nextFile.name)}
										>
											<span className="story-pager-dir">{t("下一章 →")}</span>
											<span className="story-pager-name">{nextFile ? nextFile.title : t("已是最新章")}</span>
										</button>
									</nav>
								)}
							</article>
						);
						})}

						{/* 扮演模式实时流式生成拍：直接长在小说阅读器末尾 */}
						{isRoleplay && roleplayLive && (
							<article className="story-chapter story-chapter-live">
								<header className="story-chapter-header">
									<div className="story-chapter-kicker">
										<span className="story-chapter-seq">{roleplayLive.charName}</span>
										<span className="story-chapter-dot">·</span>
										<span className="msg-live-tag">{t("生成中")}</span>
									</div>
								</header>
								<div className="story-chapter-prose">
									{roleplayLive.pendingUserText && (
										<blockquote className="story-player-lead">
											{roleplayLive.userName && <span className="story-player-speaker">{roleplayLive.userName}</span>}
											<div className="story-player-text">{roleplayLive.pendingUserText}</div>
										</blockquote>
									)}
									{roleplayLive.segments.length > 0 ? (
										<TurnTimeline segments={roleplayLive.segments} skin={roleplayLive.liveSkin} live />
									) : (
										<div className="info-line pulse" style={{ margin: "0.4rem 0 0" }}>
											{`${roleplayLive.charName} ${roleplayLive.thinkingLive ? t("正在思考…") : t("工作中…")}`}
										</div>
									)}
									{roleplayLive.toolNote && (roleplayLive.segments.length === 0 || /组装|参数|重试/.test(roleplayLive.toolNote)) && (
										<div className="info-line pulse" style={{ margin: "0.4rem 0 0" }}>
											{roleplayLive.toolNote}
										</div>
									)}
									{(roleplayLive.hasStreamText || roleplayLive.hasStreamThinking) && <span className="caret" />}
								</div>
							</article>
						)}

						{/* 扮演模式中止/报错残稿留痕：绝不让玩家刚发的话和半截思考/正文凭空蒸发 */}
						{isRoleplay && !roleplayLive && roleplayLeftover && (
							<article className="story-chapter story-chapter-live">
								<header className="story-chapter-header">
									<div className="story-chapter-kicker">
										<span className="story-chapter-seq">{roleplayLeftover.charName}</span>
										<span className="story-chapter-dot">·</span>
										<span className="story-unfinished-tag">{t("已停止 / 未落盘")}</span>
									</div>
								</header>
								<div className="story-chapter-prose">
									{roleplayLeftover.pendingUserText && (
										<blockquote className="story-player-lead">
											{roleplayLeftover.userName && <span className="story-player-speaker">{roleplayLeftover.userName}</span>}
											<div className="story-player-text">{roleplayLeftover.pendingUserText}</div>
										</blockquote>
									)}
									{roleplayLeftover.segments && roleplayLeftover.segments.length > 0 ? (
										<TurnTimeline segments={roleplayLeftover.segments} skin={roleplayLeftover.liveSkin} />
									) : (
										<>
											{roleplayLeftover.thinking && <ThinkingBlock text={roleplayLeftover.thinking} defaultOpen />}
											{roleplayLeftover.text && <RichContent text={roleplayLeftover.text} skin={roleplayLeftover.liveSkin ?? skin} />}
										</>
									)}
								</div>
								{!busy && roleplayActions && (
									<div className="story-rp-bar">
										{roleplayActions.onRetryLeftover && (
											<button type="button" className="story-act" onClick={roleplayActions.onRetryLeftover}>
												<IconRefresh size={11} />
												<span>{t("重试本拍")}</span>
											</button>
										)}
										{roleplayActions.onDismissLeftover && (
											<button type="button" className="story-act" onClick={roleplayActions.onDismissLeftover}>
												<IconClose size={11} />
												<span>{t("收起残稿")}</span>
											</button>
										)}
									</div>
								)}
							</article>
						)}

						{afterContent && <div className="story-after-slot">{afterContent}</div>}
					</div>
					{isRoleplay && !atBottom && (
						<button
							type="button"
							className="jump-bottom"
							onClick={() => {
								const el = bodyRef.current;
								if (el) {
									atBottomRef.current = true;
									setAtBottom(true);
									el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
								}
							}}
							title={t("回到最新")}
							aria-label={t("回到最新")}
						>
							<IconChevronDown size={17} />
						</button>
					)}
				</div>
			)}

			{exportOpen && files && typeof document !== "undefined" &&
				createPortal(
					<ExportNovelModal
						files={files}
						activeFile={currentFile?.name ?? null}
						defaultBookTitle={bookTitle || t("未命名作品")}
						chatId={chatId}
						workspaceId={workspaceId}
						onClose={() => setExportOpen(false)}
					/>,
					document.body,
				)}

			{importOpen && typeof document !== "undefined" &&
				createPortal(
					<ImportChaptersModal
						existingFiles={files ?? []}
						activeFile={currentFile?.name ?? null}
						busy={busy}
						onSubmit={onBatch}
						onClose={() => setImportOpen(false)}
					/>,
					document.body,
				)}
		</div>
	);
}
