/**
 * 世界书板块（360px 世界书目录 → 右扩 420px 具体世界书内容 / 新建世界书）：
 * - LorebookPanel：360px 世界书目录（复用 .up-list / .up-row-card 卡片规范；已挂载置顶高亮、
 *   搜索、全局排序同步、拖拽/按钮导入、新建、显式挂载/卸下、锁定为当前卡专属、导出合并、
 *   删除进回收站，底部折叠收纳回收站与资料快照；点击卡片向右展开该世界书内容，再点收起）；
 * - LorebookDetailPane：420px 具体世界书内容与条目管理 / 新建世界书界面（既可作为目录右侧扩出副栏，
 *   也可由左栏点击具体世界书或「＋」直接跳过目录独立展开）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	apiDelete,
	apiGet,
	apiGetCacheClear,
	apiPost,
	apiPut,
	downloadJson,
	normalizeActiveLorebooks,
	type LorebookFileInfo,
	type LorebookResponse,
	type LorebooksResponse,
	type LoreEntryPatchBody,
	type LoreEntryView,
	type LoreSearchHit,
} from "../api.ts";
import {
	bumpWatchPanels,
	ConfirmButton,
	Field,
	PanelStatus,
	Toggle,
	useAction,
	usePanelData,
} from "./kit.tsx";
import {
	IconCheck,
	IconChevronDown,
	IconChevronLeft,
	IconChevronRight,
	IconClose,
	IconDownload,
	IconLorebook,
	IconPlus,
	IconSearch,
	IconTrash,
	IconUploads,
} from "./icons.tsx";
import { sortAssetItems, useAssetSort } from "../assetSort.ts";
import { t } from "../i18n/index.ts";

export type LoreEditTarget =
	| { kind: "book"; path: string; name?: string }
	| { kind: "new" };

export function isSameLoreTarget(a: LoreEditTarget | null, b: LoreEditTarget | null): boolean {
	if (!a || !b) return false;
	if (a.kind !== b.kind) return false;
	if (a.kind === "new") return true;
	return a.path === (b as { kind: "book"; path: string }).path;
}

export function loreNameFromPath(path: string): string {
	return path.replace(/\\/g, "/").split("/").pop()?.replace(/\.json$/i, "") || path;
}

type LoreSort = "book" | "name" | "chars" | "order";
type LoreEntryFilter = "all" | "constant" | "keyed" | "disabled";

function parseKeyLine(s: string): string[] {
	return s
		.split(/[,，、\n]+/)
		.map((k) => k.trim())
		.filter(Boolean);
}

/** 状态灯：蓝=常驻 · 绿=关键词 · 灰=停用 */
function LoreLight({
	constant,
	enabled,
	onClick,
	disabled,
}: {
	constant: boolean;
	enabled: boolean;
	onClick?: () => void;
	disabled?: boolean;
}) {
	const kind = !enabled ? "off" : constant ? "blue" : "green";
	const title = !enabled
		? t("已停用（开关打开后：蓝灯=常驻 / 绿灯=关键词）")
		: constant
			? t("蓝灯 · 常驻（每轮注入，点击改为绿灯关键词）")
			: t("绿灯 · 关键词触发（命中 key 才注入，点击改为蓝灯常驻）");
	return (
		<button
			type="button"
			className={`lore-light lore-light-${kind}`}
			title={title}
			aria-label={title}
			disabled={disabled || !onClick}
			onClick={(ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				onClick?.();
			}}
		/>
	);
}

function EntryRow({
	e,
	busy,
	expandTick,
	expanded,
	onToggle,
	onPatch,
	onDelete,
	onOpenDetail,
}: {
	e: LoreEntryView;
	busy: boolean;
	expandTick: number;
	expanded: boolean;
	onToggle: (fingerprint: string, enabled: boolean) => void;
	onPatch: (body: LoreEntryPatchBody, doneText?: string) => void;
	onDelete: (fingerprint: string) => void;
	onOpenDetail?: (e: LoreEntryView) => void;
}) {
	const [open, setOpen] = useState(false);
	const [editing, setEditing] = useState(false);
	const [full, setFull] = useState<string | null>(null);
	const [draftComment, setDraftComment] = useState(e.comment);
	const [draftOrder, setDraftOrder] = useState(String(e.order));
	const [draftConstant, setDraftConstant] = useState(e.constant);
	const [draftSelective, setDraftSelective] = useState(e.selective);
	const [draftKeys, setDraftKeys] = useState(e.keys.join("、"));
	const [draftSec, setDraftSec] = useState(e.secondaryKeys.join("、"));
	const [draftContent, setDraftContent] = useState("");

	useEffect(() => setOpen(expanded), [expandTick, expanded]);

	useEffect(() => {
		if (editing) return;
		setDraftComment(e.comment);
		setDraftOrder(String(e.order));
		setDraftConstant(e.constant);
		setDraftSelective(e.selective);
		setDraftKeys(e.keys.join("、"));
		setDraftSec(e.secondaryKeys.join("、"));
	}, [e, editing]);

	const loadFull = async () => {
		if (full !== null) return full;
		try {
			const r = await apiGet<{ content: string }>(`/api/lorebook/entry?fp=${encodeURIComponent(e.fingerprint)}`);
			setFull(r.content);
			return r.content;
		} catch {
			setFull(e.preview);
			return e.preview;
		}
	};

	useEffect(() => {
		if (open) void loadFull();
		// eslint-disable-next-line react-hooks/exhaustive-deps -- 展开时惰性取全文
	}, [open]);

	const startEdit = async () => {
		const content = await loadFull();
		setDraftContent(content);
		setDraftComment(e.comment);
		setDraftOrder(String(e.order));
		setDraftConstant(e.constant);
		setDraftSelective(e.selective);
		setDraftKeys(e.keys.join("、"));
		setDraftSec(e.secondaryKeys.join("、"));
		setEditing(true);
		setOpen(true);
	};

	const saveEdit = () => {
		const order = Number.parseInt(draftOrder, 10);
		const keys = parseKeyLine(draftKeys);
		const secondaryKeys = parseKeyLine(draftSec);
		onPatch(
			{
				fingerprint: e.fingerprint,
				comment: draftComment,
				order: Number.isFinite(order) ? order : e.order,
				constant: draftConstant,
				selective: draftSelective && secondaryKeys.length > 0,
				keys,
				secondaryKeys,
				content: draftContent,
			},
			t("条目已保存"),
		);
		setEditing(false);
		setFull(draftContent);
	};

	const flipLight = () => {
		if (!e.enabled) return;
		onPatch(
			{ fingerprint: e.fingerprint, constant: !e.constant },
			e.constant ? t("已改为绿灯（关键词触发）") : t("已改为蓝灯（常驻）"),
		);
	};

	return (
		<div className={`lore-item ${e.enabled ? "" : "off"}`}>
			<div className="lore-head">
				<LoreLight constant={e.constant} enabled={e.enabled} disabled={busy} onClick={e.enabled ? flipLight : undefined} />
				<details open={open} onToggle={(ev) => setOpen((ev.target as HTMLDetailsElement).open)}>
					<summary>
						<span className="lore-title">{e.comment || e.keys[0] || t("（未命名）")}</span>
						{e.selective && e.secondaryKeys.length > 0 && (
							<span className="chip chip-selective" title={t("次要关键词也需命中（selective）")}>
								AND
							</span>
						)}
						<span className="lore-meta">{t("{n} 字", { n: e.chars })}</span>
						<button
							type="button"
							className="drawer-btn lore-detail-btn"
							title={t("详情")}
							onClick={(ev) => {
								ev.preventDefault();
								ev.stopPropagation();
								const isMobile = typeof window !== "undefined" && window.innerWidth < 1000;
								if (isMobile) {
									setOpen((v) => !v);
								} else {
									onOpenDetail?.(e);
								}
							}}
						>
							{t("详情")}
						</button>
					</summary>

					{!editing && (
						<>
							{e.keys.length > 0 && <div className="lore-keys">{t("关键词：{keys}", { keys: e.keys.join(t("、")) })}</div>}
							{e.secondaryKeys.length > 0 && <div className="lore-keys">{t("次要：{keys}", { keys: e.secondaryKeys.join(t("、")) })}</div>}
							{e.constant && <div className="lore-keys">{t("类型：蓝灯常驻（不扫关键词）")}</div>}
							{!e.constant && (
								<div className="lore-keys">
									{t("类型：绿灯关键词")}
									{e.keys.length === 0 ? t("（无 key，不会触发）") : ""}
								</div>
							)}
							<div className="longtext">{full ?? e.preview}</div>
							<div className="panel-row" style={{ marginTop: 6 }}>
								<button type="button" className="drawer-btn" disabled={busy} onClick={() => void startEdit()}>
									{t("编辑")}
								</button>
								<ConfirmButton disabled={busy} confirmText={t("确认删除")} onConfirm={() => onDelete(e.fingerprint)}>
									{t("删除")}
								</ConfirmButton>
							</div>
						</>
					)}

					{editing && (
						<div className="lore-edit" onClick={(ev) => ev.stopPropagation()}>
							<Field label={t("标题（comment）")}>
								<input className="panel-search" value={draftComment} onChange={(ev) => setDraftComment(ev.target.value)} />
							</Field>
							<div className="panel-row lore-edit-row">
								<Field label={t("优先级 order")} hint={t("越小越靠前")}>
									<input
										className="panel-search lore-order-input"
										type="number"
										min={0}
										max={9999}
										value={draftOrder}
										onChange={(ev) => setDraftOrder(ev.target.value)}
									/>
								</Field>
								<Field label={t("类型")}>
									<select
										className="panel-search"
										value={draftConstant ? "constant" : "keyed"}
										onChange={(ev) => setDraftConstant(ev.target.value === "constant")}
									>
										<option value="constant">{t("蓝灯 · 常驻")}</option>
										<option value="keyed">{t("绿灯 · 关键词")}</option>
									</select>
								</Field>
							</div>
							{!draftConstant && (
								<>
									<Field label={t("主关键词")} hint={t("逗号 / 顿号分隔")}>
										<input
											className="panel-search"
											value={draftKeys}
											onChange={(ev) => setDraftKeys(ev.target.value)}
											placeholder={t("如：南京、某角色")}
										/>
									</Field>
									<Field label={t("次要关键词")} hint={t("可选；勾选 AND 后需同时命中")}>
										<input className="panel-search" value={draftSec} onChange={(ev) => setDraftSec(ev.target.value)} />
									</Field>
									<label className="lore-check">
										<input
											type="checkbox"
											checked={draftSelective}
											onChange={(ev) => setDraftSelective(ev.target.checked)}
											disabled={parseKeyLine(draftSec).length === 0}
										/>
										{t("次要也要命中（selective / AND）")}
									</label>
								</>
							)}
							{draftConstant && (
								<div className="field-hint">{t("常驻条目不依赖关键词；仍可保留 key 供检索测试与 lorebook_search。")}</div>
							)}
							{draftConstant && (
								<Field label={t("关键词（可选，供检索）")}>
									<input className="panel-search" value={draftKeys} onChange={(ev) => setDraftKeys(ev.target.value)} />
								</Field>
							)}
							<Field label={t("正文")}>
								<textarea
									className="panel-search lore-content-edit"
									rows={8}
									value={draftContent}
									onChange={(ev) => setDraftContent(ev.target.value)}
								/>
							</Field>
							<div className="panel-row">
								<button type="button" className="drawer-btn save-btn" disabled={busy} onClick={saveEdit}>
									{t("保存")}
								</button>
								<button type="button" className="drawer-btn" disabled={busy} onClick={() => setEditing(false)}>
									{t("取消")}
								</button>
							</div>
						</div>
					)}
				</details>
				<Toggle
					checked={e.enabled}
					disabled={busy}
					title={e.enabled ? t("停用该条目") : t("启用该条目")}
					onChange={(v) => onToggle(e.fingerprint, v)}
				/>
			</div>
		</div>
	);
}

interface TrashItemView {
	file: string;
	from: string;
	name: string;
	ts: number;
	size: number;
	present: boolean;
}

interface VaultCheckpointView {
	id: string;
	ts: number;
	reason: string;
	files: number;
	changed: { added: string[]; modified: string[]; renamed: Array<[string, string]>; removed: string[] };
}

const REASON_LABEL: Record<string, string> = {
	startup: "启动", // i18n-ignore：用时 t()
	timer: "定时", // i18n-ignore：用时 t()
	api: "改动后", // i18n-ignore：用时 t()
};

function fmtWhen(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 折叠式回收站与资料快照（不占目录首屏空间，需要还原或写回时展开） */
function ProtectSection({ toast }: { toast: (level: "info" | "warning" | "error", text: string) => void }) {
	const [open, setOpen] = useState(false);
	const trash = usePanelData(() => apiGet<{ items: TrashItemView[] }>("/api/assets/trash"), {
		cacheKey: "/api/assets/trash",
		watchAgent: true,
	});
	const vault = usePanelData(() => apiGet<{ checkpoints: VaultCheckpointView[]; keep: number }>("/api/assets/vault"), {
		cacheKey: "/api/assets/vault",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);
	const [snaps, setSnaps] = useState(false);
	const items = trash.data?.items ?? [];
	const checkpoints = vault.data?.checkpoints ?? [];

	const refreshAll = () => {
		apiGetCacheClear("/api/assets/trash");
		apiGetCacheClear("/api/assets/vault");
		apiGetCacheClear("/api/lorebooks");
		trash.reload();
		vault.reload();
		bumpWatchPanels();
	};

	const restore = (file: string) =>
		run(async () => {
			await apiPost("/api/assets/trash/restore", { file });
			refreshAll();
		}, t("已还原"));

	const purge = (file: string) =>
		run(async () => {
			await apiPost("/api/assets/trash/purge", { file });
			trash.reload();
		}, t("已真删"));

	const purgeAll = () =>
		run(async () => {
			await apiPost("/api/assets/trash/purge", { all: true });
			trash.reload();
		}, t("回收站已清空"));

	const rollback = (id: string) =>
		run(async () => {
			await apiPost("/api/assets/vault/restore", { id });
			refreshAll();
		}, t("已按快照写回"));

	const changeText = (c: VaultCheckpointView["changed"]) =>
		[
			c.added.length ? t("新增 {n}", { n: c.added.length }) : "",
			c.modified.length ? t("修改 {n}", { n: c.modified.length }) : "",
			c.renamed.length ? t("改名 {n}", { n: c.renamed.length }) : "",
			c.removed.length ? t("删除 {n}", { n: c.removed.length }) : "",
		]
			.filter(Boolean)
			.join(" · ") || t("无改动");

	return (
		<div className="lore-protect-box">
			<button
				type="button"
				className={`lore-protect-trigger ${open ? "open" : ""}`}
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
			>
				<span className="lore-protect-chev">
					{open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
				</span>
				<span className="lore-protect-title">{t("回收站与资料快照")}</span>
				<span className="ch-count-pill">{t("{n} 个文件", { n: items.length })}</span>
			</button>

			{open && (
				<div className="lore-protect-body">
					<div className="field-hint">
						{t("删掉的世界书 / 预设 / 卡先移到这里（项目里 assets/.回收站/），可以还原；「清空」才是真删。")}
					</div>
					<PanelStatus loading={trash.loading} error={trash.error} hasData={!!trash.data} />
					{trash.data && items.length === 0 && <div className="sp-empty">{t("回收站是空的。")}</div>}
					{items.map((it) => (
						<div key={it.file} className="book-item-wrap">
							<div className="book-row">
								<span className="book-name">{it.name}</span>
								<button type="button" className="act" disabled={busy || !it.present} onClick={() => restore(it.file)}>
									{t("还原")}
								</button>
								<ConfirmButton disabled={busy} confirmText={t("确认真删")} onConfirm={() => purge(it.file)}>
									{t("真删")}
								</ConfirmButton>
							</div>
							<div className="lore-keys">
								{fmtWhen(it.ts)} · {fmtBytes(it.size)} · {it.from}
							</div>
						</div>
					))}
					{items.length > 0 && (
						<div className="panel-row">
							<ConfirmButton disabled={busy} confirmText={t("确认清空")} onConfirm={purgeAll}>
								{t("清空回收站")}
							</ConfirmButton>
						</div>
					)}
					<div className="panel-row">
						<button type="button" className="drawer-btn" onClick={() => setSnaps((v) => !v)}>
							{snaps ? t("收起资料快照") : t("资料快照（可写回）")}
						</button>
					</div>
					{snaps && (
						<>
							<div className="field-hint">
								{t("每 10 分钟、以及每次改动素材之后各记一条（保留最近 {n} 条）。出事了挑一条整体写回——比该条多出来的文件进回收站，不硬删。", { n: vault.data?.keep ?? 50 })}
							</div>
							<PanelStatus loading={vault.loading} error={vault.error} hasData={!!vault.data} />
							{vault.data && checkpoints.length === 0 && <div className="sp-empty">{t("还没有快照。")}</div>}
							{checkpoints.map((c) => (
								<div key={c.id} className="book-item-wrap">
									<div className="book-row">
										<span className="book-name">{fmtWhen(c.ts)}</span>
										<ConfirmButton disabled={busy} confirmText={t("确认写回")} onConfirm={() => rollback(c.id)}>
											{t("写回")}
										</ConfirmButton>
									</div>
									<div className="lore-keys">
										{c.reason.startsWith("restore:") ? t("写回之后") : REASON_LABEL[c.reason] ? t(REASON_LABEL[c.reason]) : c.reason}
										{" · "}
										{t("{n} 个文件", { n: c.files })}
										{" · "}
										{changeText(c.changed)}
									</div>
								</div>
							))}
						</>
					)}
				</div>
			)}
		</div>
	);
}

// ---------- 左侧 360px 世界书目录 ----------

export function LorebookPanel({
	toast,
	editorTarget = null,
	onOpenEditor,
}: {
	toast: (level: "info" | "warning" | "error", text: string) => void;
	editorTarget?: LoreEditTarget | null;
	onOpenEditor?: (target: LoreEditTarget | null) => void;
}) {
	const { data, error, loading, reload } = usePanelData(() => apiGet<LorebooksResponse>("/api/lorebooks"), {
		cacheKey: "/api/lorebooks",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);
	const [query, setQuery] = useState("");
	const [importing, setImporting] = useState(false);
	const [confirmDelPath, setConfirmDelPath] = useState<string | null>(null);
	const fileRef = useRef<HTMLInputElement>(null);
	const [assetSort] = useAssetSort();

	const active = useMemo(() => normalizeActiveLorebooks(data?.active ?? null), [data?.active]);
	const activeSet = useMemo(() => new Set(active), [active]);
	const lockedForCard = Boolean(data?.lockedForCard);
	const viewingPath = editorTarget?.kind === "book" ? editorTarget.path : null;

	// 导入配套世界书后自动聚焦到目标书
	useEffect(() => {
		if (!data?.books.length) return;
		let focus: string | null = null;
		try {
			focus = sessionStorage.getItem("liyuan.lore.focus");
			if (focus) sessionStorage.removeItem("liyuan.lore.focus");
		} catch {
			/* ignore */
		}
		if (focus) {
			const hit = data.books.find((b) => b.path === focus);
			if (hit) onOpenEditor?.({ kind: "book", path: hit.path, name: hit.name });
		}
	}, [data, onOpenEditor]);

	useEffect(() => {
		if (!confirmDelPath) return;
		const timer = setTimeout(() => setConfirmDelPath(null), 3500);
		return () => clearTimeout(timer);
	}, [confirmDelPath]);

	const sortedBooks = useMemo(() => {
		const list = data?.books ?? [];
		const q = query.trim().toLowerCase();
		const filtered = q
			? list.filter((b) => b.name.toLowerCase().includes(q) || b.path.toLowerCase().includes(q))
			: list;
		return sortAssetItems(filtered, assetSort, {
			isActive: (b) => activeSet.has(b.path),
			lastUsedAt: (b) => b.lastUsedAt ?? 0,
			mtimeMs: (b) => b.mtimeMs ?? 0,
			name: (b) => b.name,
		});
	}, [data?.books, query, assetSort, activeSet]);

	const syncBooks = () => {
		apiGetCacheClear("/api/lorebooks");
		reload();
		bumpWatchPanels();
	};

	const toggleMount = (book: LorebookFileInfo) =>
		run(async () => {
			const wasMounted = activeSet.has(book.path);
			await apiPost("/api/lorebooks/select", { path: book.path });
			syncBooks();
			toast("info", wasMounted ? t("已卸下：{name}", { name: book.name }) : t("已挂载：{name}", { name: book.name }));
		});

	const clearAll = () =>
		run(async () => {
			await apiPost("/api/lorebooks/select", { paths: [] });
			syncBooks();
		}, t("已卸下全部世界书"));

	const toggleLockToCard = () =>
		run(async () => {
			const next = !lockedForCard;
			await apiPost("/api/lorebooks/select", { lockToCard: next });
			syncBooks();
			toast("info", next ? t("已锁定为当前角色卡专属世界书") : t("已解除当前角色卡的世界书锁定"));
		});

	const removeBook = (book: LorebookFileInfo) =>
		run(async () => {
			await apiDelete(`/api/lorebooks?path=${encodeURIComponent(book.path)}`);
			setConfirmDelPath(null);
			if (viewingPath === book.path) onOpenEditor?.(null);
			syncBooks();
		}, t("已删除"));

	const exportMerged = async () => {
		try {
			const r = await apiGet<{ name: string; json: unknown }>("/api/lorebook/export");
			downloadJson(`${r.name}.json`, r.json);
			toast("info", t("已导出会话合并世界书（全部挂载书 + agent 补充）"));
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		}
	};

	const doImportFiles = async (files: FileList | File[]) => {
		const list = Array.from(files).filter((f) => /\.json$/i.test(f.name) || f.type === "application/json");
		if (list.length === 0) {
			toast("warning", t("请拖入或选择世界书 JSON 文件"));
			return;
		}
		setImporting(true);
		try {
			let lastOpened: { path: string; name: string } | null = null;
			for (const file of list) {
				try {
					const json = JSON.parse(await file.text()) as unknown;
					const baseName = file.name.replace(/\.json$/i, "");
					const r = await apiPost<{ path: string; entryCount: number }>(
						`/api/lorebooks/import?name=${encodeURIComponent(baseName)}`,
						json,
					);
					toast("info", t("已导入「{name}」（{n} 条）", { name: baseName, n: r.entryCount }));
					lastOpened = { path: r.path, name: baseName };
				} catch (e) {
					toast("error", t("「{name}」导入失败：{err}", { name: file.name, err: e instanceof Error ? e.message : String(e) }));
				}
			}
			syncBooks();
			if (lastOpened) {
				onOpenEditor?.({ kind: "book", path: lastOpened.path, name: lastOpened.name });
			}
		} finally {
			setImporting(false);
			if (fileRef.current) fileRef.current.value = "";
		}
	};

	return (
		<div
			className="panel-body rc-panel-body up-list-pane"
			onDragOver={(e) => e.preventDefault()}
			onDrop={(e) => {
				e.preventDefault();
				if (e.dataTransfer.files.length > 0) void doImportFiles(e.dataTransfer.files);
			}}
		>
			<PanelStatus loading={loading} error={error} hasData={!!data} />
			{data && (
				<>
					<div className="up-shelf-head">
						<span className="up-shelf-title">{t("世界书（{n}）", { n: data.books.length })}</span>
						<span className="card-shelf-acts">
							<button
								type="button"
								className="rc-btn"
								disabled={importing || busy}
								onClick={() => fileRef.current?.click()}
							>
								<IconUploads size={12} />
								<span>{importing ? t("导入中…") : t("导入")}</span>
							</button>
							<button
								type="button"
								className={`rc-btn rc-btn-primary ${editorTarget?.kind === "new" ? "active" : ""}`}
								onClick={() => onOpenEditor?.(editorTarget?.kind === "new" ? null : { kind: "new" })}
							>
								<IconPlus size={12} />
								<span>{t("新建")}</span>
							</button>
						</span>
						<input
							ref={fileRef}
							type="file"
							accept=".json,application/json"
							multiple
							hidden
							onChange={(e) => {
								if (e.target.files?.length) void doImportFiles(e.target.files);
							}}
						/>
					</div>

					{data.books.length > 0 && (
						<div className="up-search-box up-search-box-full">
							<IconSearch size={13} />
							<input
								className="up-search-input"
								placeholder={t("筛选世界书…")}
								value={query}
								onChange={(e) => setQuery(e.target.value)}
							/>
						</div>
					)}

					{/* 挂载概况与全局动作 */}
					<div className="lore-dir-toolbar">
						<div className="lore-dir-summary">
							<span className={`lore-dir-status ${active.length > 0 ? "on" : ""}`}>
								{active.length > 0 ? t("会话已挂 {n} 本", { n: active.length }) : t("当前未挂载")}
							</span>
							{(active.length > 0 || lockedForCard) && (
								<button
									type="button"
									className={`lore-lock-chip ${lockedForCard ? "on" : ""}`}
									disabled={busy}
									title={lockedForCard ? t("已锁定为当前卡专属，点击解除") : t("将当前已挂载世界书锁定给当前角色卡")}
									onClick={() => void toggleLockToCard()}
								>
									{lockedForCard ? t("已锁当前卡") : t("锁给当前卡")}
								</button>
							)}
						</div>
						<div className="lore-dir-acts">
							{active.length > 0 && (
								<button type="button" className="act" disabled={busy} onClick={() => void clearAll()}>
									{t("全部卸下")}
								</button>
							)}
							<button
								type="button"
								className="act"
								disabled={busy}
								title={t("导出会话里全部挂载书+补充")}
								onClick={() => void exportMerged()}
							>
								{t("导出合并")}
							</button>
						</div>
					</div>

					{sortedBooks.length === 0 ? (
						<div className="up-empty-state">
							{query.trim()
								? t("没有匹配的世界书")
								: t("还没有世界书——点击右上角「新建」，或直接拖入 JSON 文件导入")}
						</div>
					) : (
						<div className="up-list">
							{sortedBooks.map((b) => {
								const mounted = activeSet.has(b.path);
								const isViewing = viewingPath === b.path;
								const canDelete = b.path.startsWith("assets/lorebooks/");
								const isConfirmingDel = confirmDelPath === b.path;
								const isExternal = !canDelete;
								return (
									<div
										key={b.path}
										className={`up-row-card lore-dir-row ${mounted ? "active" : ""} ${isViewing ? "editing" : ""}`}
										role="button"
										tabIndex={0}
										onClick={() =>
											onOpenEditor?.(isViewing ? null : { kind: "book", path: b.path, name: b.name })
										}
										onKeyDown={(e) => {
											if (e.key === "Enter" || e.key === " ") {
												e.preventDefault();
												onOpenEditor?.(isViewing ? null : { kind: "book", path: b.path, name: b.name });
											}
										}}
									>
										<span className={`lore-book-seal ${mounted ? "mounted" : ""}`} aria-hidden="true">
											<IconLorebook size={15} />
										</span>
										<div className="up-row-meta">
											<div className="up-row-head">
												<span className="up-row-name" title={b.name}>
													{b.name}
												</span>
												{mounted && <span className="up-badge up-badge-accent">{t("已挂载")}</span>}
											</div>
											<span className="up-row-bio" title={b.path}>
												{t("{n} 条条目", { n: b.entryCount })}
												{isExternal ? ` · ${b.path}` : ""}
											</span>
										</div>
										<div className="up-row-acts" onClick={(e) => e.stopPropagation()}>
											<button
												type="button"
												className={`up-pick-btn ${mounted ? "lore-unmount-btn" : ""}`}
												disabled={busy}
												title={mounted ? t("卸下（不进会话）") : t("挂载（进会话）")}
												onClick={() => void toggleMount(b)}
											>
												{mounted ? t("卸下") : t("挂载")}
											</button>
											{canDelete &&
												(isConfirmingDel ? (
													<button
														type="button"
														className="up-pick-btn lore-del-confirm-btn"
														disabled={busy}
														onClick={() => void removeBook(b)}
													>
														{t("确认删")}
													</button>
												) : (
													<button
														type="button"
														className="rc-mini-icon rc-mini-del"
														disabled={busy}
														title={t("删除世界书")}
														aria-label={t("删除世界书")}
														onClick={() => setConfirmDelPath(b.path)}
													>
														<IconTrash size={11.5} />
													</button>
												))}
										</div>
									</div>
								);
							})}
						</div>
					)}

					<ProtectSection toast={toast} />
				</>
			)}
		</div>
	);
}

// ---------- 右扩 / 直达 420px 世界书内容与新建栏 ----------

export function LorebookDetailPane({
	target,
	standalone = false,
	onClose,
	onCreated,
	onOpenEntryDetail,
	toast,
}: {
	target: LoreEditTarget;
	standalone?: boolean;
	onClose: () => void;
	onCreated?: (bookPath: string, name?: string) => void;
	onOpenEntryDetail?: (entry: LoreEntryView, scopePath: string, bookName?: string) => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const isNew = target.kind === "new";
	const bookPath = target.kind === "book" ? target.path : null;
	const { busy, run } = useAction(toast);

	// 书单数据（用于获取挂载态与校验书是否仍存在）
	const booksRes = usePanelData(() => apiGet<LorebooksResponse>("/api/lorebooks"), {
		cacheKey: "/api/lorebooks",
		watchAgent: true,
	});
	const activePaths = useMemo(() => normalizeActiveLorebooks(booksRes.data?.active ?? null), [booksRes.data?.active]);
	const activeSet = useMemo(() => new Set(activePaths), [activePaths]);
	const bookInfo = useMemo(
		() => (bookPath ? booksRes.data?.books.find((b) => b.path === bookPath) : undefined),
		[booksRes.data?.books, bookPath],
	);
	const mounted = Boolean(bookPath && activeSet.has(bookPath));

	const pendingCreatedPathRef = useRef<string | null>(null);
	useEffect(() => {
		if (!bookPath || !booksRes.data) return;
		if (booksRes.data.books.some((b) => b.path === bookPath)) {
			if (pendingCreatedPathRef.current === bookPath) pendingCreatedPathRef.current = null;
			return;
		}
		if (pendingCreatedPathRef.current === bookPath) return;
		onClose();
	}, [bookPath, booksRes.data, onClose]);

	// 新建世界书表单状态
	const [newName, setNewName] = useState("");
	const [newMount, setNewMount] = useState(true);
	const [newFirstTitle, setNewFirstTitle] = useState("");
	const [newFirstContent, setNewFirstContent] = useState("");
	const [importing, setImporting] = useState(false);
	const importRef = useRef<HTMLInputElement>(null);
	const canCreate = newName.trim().length > 0 && newFirstContent.trim().length > 0;

	useEffect(() => {
		if (isNew) {
			setNewName("");
			setNewMount(true);
			setNewFirstTitle("");
			setNewFirstContent("");
		}
	}, [isNew]);

	// 具体世界书条目数据
	const entriesUrl = bookPath ? `/api/lorebook?path=${encodeURIComponent(bookPath)}` : null;
	const loadEntries = useCallback((): Promise<LorebookResponse> => {
		if (entriesUrl) return apiGet<LorebookResponse>(entriesUrl);
		return Promise.resolve({
			lorebookPath: null,
			lorebookPaths: [],
			viewPath: null,
			viewSource: null,
			viewName: null,
			total: 0,
			entries: [],
		});
	}, [entriesUrl]);

	const entriesRes = usePanelData(loadEntries, {
		cacheKey: entriesUrl ?? "__lore_new__",
		watchAgent: true,
	});

	// 换书重置视图态
	const [query, setQuery] = useState("");
	const [hits, setHits] = useState<LoreSearchHit[] | null>(null);
	const [searching, setSearching] = useState(false);
	const [entryFilter, setEntryFilter] = useState<LoreEntryFilter>("all");
	const [sort, setSort] = useState<LoreSort>("order");
	const [expandTick, setExpandTick] = useState(0);
	const [expanded, setExpanded] = useState(false);
	const [limit, setLimit] = useState(40);

	// 新增条目表单
	const [adding, setAdding] = useState(false);
	const [newComment, setNewComment] = useState("");
	const [newKeys, setNewKeys] = useState("");
	const [newContent, setNewContent] = useState("");
	const [newConstant, setNewConstant] = useState(false);
	const [newOrder, setNewOrder] = useState("100");

	useEffect(() => {
		setLimit(40);
		setQuery("");
		setHits(null);
		setEntryFilter("all");
		setExpanded(false);
		setAdding(false);
		setNewComment("");
		setNewKeys("");
		setNewContent("");
		setNewConstant(false);
		setNewOrder("100");
	}, [bookPath]);

	const syncAll = () => {
		apiGetCacheClear("/api/lorebooks");
		if (entriesUrl) apiGetCacheClear(entriesUrl);
		booksRes.reload();
		entriesRes.reload();
		bumpWatchPanels();
	};

	const doCreateBook = () =>
		run(async () => {
			const name = newName.trim();
			const content = newFirstContent.trim();
			if (!name) throw new Error(t("请先填书名"));
			if (!content) throw new Error(t("请写第一条条目的正文"));
			const r = await apiPost<{ path: string; didMount: boolean }>("/api/lorebooks", {
				name,
				mount: newMount,
				first: { title: newFirstTitle.trim() || name, content },
			});
			pendingCreatedPathRef.current = r.path;
			apiGetCacheClear("/api/lorebooks");
			booksRes.reload();
			bumpWatchPanels();
			onCreated?.(r.path, name);
		});

	const doQuickImport = async (file: File) => {
		setImporting(true);
		try {
			const json = JSON.parse(await file.text()) as unknown;
			const baseName = file.name.replace(/\.json$/i, "");
			const r = await apiPost<{ path: string; entryCount: number }>(
				`/api/lorebooks/import?name=${encodeURIComponent(baseName)}`,
				json,
			);
			pendingCreatedPathRef.current = r.path;
			toast("info", t("已导入「{name}」（{n} 条）", { name: baseName, n: r.entryCount }));
			apiGetCacheClear("/api/lorebooks");
			booksRes.reload();
			bumpWatchPanels();
			onCreated?.(r.path, baseName);
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setImporting(false);
			if (importRef.current) importRef.current.value = "";
		}
	};

	const bookTitle =
		entriesRes.data?.viewName ||
		bookInfo?.name ||
		(target.kind === "book" ? target.name || loreNameFromPath(target.path) : t("世界书"));
	const headerTitle = isNew ? t("新建世界书") : bookTitle;

	const toggleMountThis = () => {
		if (!bookPath) return;
		run(async () => {
			const wasMounted = mounted;
			await apiPost("/api/lorebooks/select", { path: bookPath });
			syncAll();
			toast("info", wasMounted ? t("已卸下：{name}", { name: bookTitle }) : t("已挂载：{name}", { name: bookTitle }));
		});
	};

	const exportThisBook = async () => {
		if (!bookPath) return;
		try {
			const r = await apiGet<{ name: string; json: unknown }>(`/api/lorebook/export?path=${encodeURIComponent(bookPath)}`);
			downloadJson(`${r.name}.json`, r.json);
			toast("info", t("已导出「{name}」", { name: r.name }));
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		}
	};

	const deleteThisBook = () => {
		if (!bookPath) return;
		run(async () => {
			await apiDelete(`/api/lorebooks?path=${encodeURIComponent(bookPath)}`);
			apiGetCacheClear("/api/lorebooks");
			bumpWatchPanels();
			onClose();
		}, t("已删除"));
	};

	const doSearchSession = async () => {
		const q = query.trim();
		if (!q) {
			setHits(null);
			return;
		}
		setSearching(true);
		try {
			const r = await apiGet<{ hits: LoreSearchHit[] }>(`/api/lorebook/search?q=${encodeURIComponent(q)}`);
			setHits(r.hits);
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setSearching(false);
		}
	};

	const toggleEntry = (fingerprint: string, enabled: boolean) =>
		run(async () => {
			await apiPost("/api/lorebook/toggle", { fingerprint, enabled });
			syncAll();
		});

	const patchEntry = (body: LoreEntryPatchBody, doneText?: string) =>
		run(async () => {
			await apiPut("/api/lorebook/entry", { ...body, ...(bookPath ? { path: bookPath } : {}) });
			syncAll();
		}, doneText);

	const removeEntry = (fingerprint: string) => {
		if (!bookPath) return;
		run(async () => {
			await apiDelete(`/api/lorebook/entry?fp=${encodeURIComponent(fingerprint)}&path=${encodeURIComponent(bookPath)}`);
			syncAll();
		}, t("条目已删除"));
	};

	const resetAddForm = () => {
		setAdding(false);
		setNewComment("");
		setNewKeys("");
		setNewContent("");
		setNewConstant(false);
		setNewOrder("100");
	};

	const addEntry = () => {
		if (!bookPath) return;
		run(async () => {
			const order = Number.parseInt(newOrder, 10);
			const r = await apiPost<{ duplicate?: boolean }>("/api/lorebook/entry", {
				path: bookPath,
				comment: newComment.trim(),
				content: newContent,
				keys: parseKeyLine(newKeys),
				constant: newConstant,
				order: Number.isFinite(order) ? order : 100,
			});
			resetAddForm();
			syncAll();
			if (r.duplicate) toast("warning", t("正文与本书已有条目重复，未重复写入"));
		}, t("条目已添加"));
	};

	const entryStats = useMemo(() => {
		const list = entriesRes.data?.entries ?? [];
		let constantCount = 0;
		let keyedCount = 0;
		let disabledCount = 0;
		for (const e of list) {
			if (!e.enabled) disabledCount += 1;
			else if (e.constant) constantCount += 1;
			else keyedCount += 1;
		}
		return { total: list.length, constantCount, keyedCount, disabledCount };
	}, [entriesRes.data?.entries]);

	const filteredEntries = useMemo(() => {
		const list = entriesRes.data?.entries ?? [];
		const q = query.trim().toLowerCase();
		const out = list.filter((e) => {
			if (entryFilter === "constant" && (!e.enabled || !e.constant)) return false;
			if (entryFilter === "keyed" && (!e.enabled || e.constant)) return false;
			if (entryFilter === "disabled" && e.enabled) return false;
			if (!q) return true;
			return (
				e.comment.toLowerCase().includes(q) ||
				e.keys.some((k) => k.toLowerCase().includes(q)) ||
				e.preview.toLowerCase().includes(q)
			);
		});
		if (sort === "name") {
			out.sort((a, b) => (a.comment || a.keys[0] || "").localeCompare(b.comment || b.keys[0] || ""));
		} else if (sort === "chars") {
			out.sort((a, b) => b.chars - a.chars);
		} else if (sort === "order") {
			out.sort((a, b) => a.order - b.order || (a.comment || "").localeCompare(b.comment || ""));
		}
		return out;
	}, [entriesRes.data?.entries, query, entryFilter, sort]);

	const canDeleteBook = Boolean(bookPath && bookPath.startsWith("assets/lorebooks/"));

	const content = (
		<div className="panel-body rc-panel-body up-editor-body">
			{isNew ? (
				<div className="up-create-form">
					<Field label={t("书名")} hint={t("文件名同名；建完可直接加条目")}>
						<input
							className="panel-search"
							autoFocus
							value={newName}
							placeholder={t("例：主世界设定")}
							onChange={(e) => setNewName(e.target.value)}
						/>
					</Field>
					<label className="lore-check">
						<input type="checkbox" checked={newMount} onChange={(e) => setNewMount(e.target.checked)} />
						{t("建完挂进本会话")}
					</label>
					<Field label={t("第一条条目")} hint={t("必填——空书挂不上，也不会出现在书单里")}>
						<input
							className="panel-search"
							value={newFirstTitle}
							placeholder={t("标题，留空用书名")}
							onChange={(e) => setNewFirstTitle(e.target.value)}
						/>
					</Field>
					<Field label={t("正文")}>
						<textarea
							className="panel-search lore-content-edit"
							rows={6}
							value={newFirstContent}
							placeholder={t("第一条的正文内容（必填）")}
							onChange={(e) => setNewFirstContent(e.target.value)}
						/>
					</Field>
					<div className="panel-row" style={{ gap: 8 }}>
						<button
							type="button"
							className="rc-btn rc-btn-primary"
							disabled={busy || !canCreate}
							onClick={() => void doCreateBook()}
						>
							{t("创建世界书")}
						</button>
						<button
							type="button"
							className="rc-btn"
							disabled={importing || busy}
							onClick={() => importRef.current?.click()}
						>
							<IconUploads size={12} />
							<span>{importing ? t("导入中…") : t("导入世界书 JSON")}</span>
						</button>
						<input
							ref={importRef}
							type="file"
							accept=".json,application/json"
							hidden
							onChange={(e) => {
								const f = e.target.files?.[0];
								if (f) void doQuickImport(f);
							}}
						/>
					</div>
				</div>
			) : (
				bookPath && (
					<div className="lore-detail-root">
						{/* 顶部单书头卡 */}
						<div className="lore-book-hero">
							<div className="lore-book-hero-top">
								<span className={`lore-book-seal lore-book-seal-lg ${mounted ? "mounted" : ""}`} aria-hidden="true">
									<IconLorebook size={18} />
								</span>
								<div className="lore-book-hero-info">
									<div className="up-row-head">
										<span className="ch-hero-name" title={bookTitle}>
											{bookTitle}
										</span>
										{mounted ? (
											<span className="up-badge up-badge-accent">{t("已挂载")}</span>
										) : (
											<span className="up-badge">{t("未挂载")}</span>
										)}
									</div>
									<div className="lore-book-stats">
										<span>{t("共 {n} 条", { n: entryStats.total })}</span>
										<span>·</span>
										<span className="lore-stat-item">
											<span className="lore-light lore-light-blue lore-light-inline" />
											{entryStats.constantCount}
										</span>
										<span className="lore-stat-item">
											<span className="lore-light lore-light-green lore-light-inline" />
											{entryStats.keyedCount}
										</span>
										{entryStats.disabledCount > 0 && (
											<span className="lore-stat-item">
												<span className="lore-light lore-light-off lore-light-inline" />
												{entryStats.disabledCount}
											</span>
										)}
									</div>
								</div>
							</div>

							<div className="lore-hero-acts">
								<button
									type="button"
									className={`rc-btn ${mounted ? "" : "rc-btn-primary"}`}
									disabled={busy}
									onClick={() => void toggleMountThis()}
								>
									{mounted && <IconCheck size={12} />}
									<span>{mounted ? t("卸下") : t("挂载")}</span>
								</button>
								<button
									type="button"
									className={`rc-btn ${adding ? "active" : ""}`}
									disabled={busy}
									onClick={() => setAdding((v) => !v)}
								>
									<IconPlus size={12} />
									<span>{t("新增条目")}</span>
								</button>
								<button
									type="button"
									className="rc-btn"
									disabled={busy}
									title={t("导出此世界书 JSON")}
									onClick={() => void exportThisBook()}
								>
									<IconDownload size={12} />
									<span>{t("导出")}</span>
								</button>
								{canDeleteBook && (
									<ConfirmButton disabled={busy} confirmText={t("确认删除")} onConfirm={deleteThisBook}>
										{t("删除")}
									</ConfirmButton>
								)}
							</div>
						</div>

						{/* 内联新增条目表单 */}
						{adding && (
							<div className="lore-edit lore-add-form">
								<div className="field-hint">{t("写进「{name}」。关键词留空会自动按标题生成。", { name: bookTitle })}</div>
								<Field label={t("标题")}>
									<input
										className="panel-search"
										placeholder={t("如：南阳城 · 宵禁")}
										value={newComment}
										autoFocus
										onChange={(ev) => setNewComment(ev.target.value)}
									/>
								</Field>
								<div className="panel-row lore-edit-row">
									<Field label={t("类型")}>
										<select
											className="panel-search"
											value={newConstant ? "constant" : "keyed"}
											onChange={(ev) => setNewConstant(ev.target.value === "constant")}
										>
											<option value="keyed">{t("绿灯 · 关键词")}</option>
											<option value="constant">{t("蓝灯 · 常驻")}</option>
										</select>
									</Field>
									<Field label={t("优先级 order")} hint={t("越小越靠前")}>
										<input
											className="panel-search lore-order-input"
											type="number"
											min={0}
											max={9999}
											value={newOrder}
											onChange={(ev) => setNewOrder(ev.target.value)}
										/>
									</Field>
								</div>
								<Field
									label={t("关键词")}
									hint={newConstant ? t("常驻条目不靠关键词触发；填了可供检索") : t("逗号 / 顿号分隔；留空则按标题生成")}
								>
									<input
										className="panel-search"
										value={newKeys}
										onChange={(ev) => setNewKeys(ev.target.value)}
										placeholder={t("如：南阳、宵禁")}
									/>
								</Field>
								<Field label={t("正文")}>
									<textarea
										className="panel-search lore-content-edit"
										rows={7}
										placeholder={t("这条设定的具体内容…")}
										value={newContent}
										onChange={(ev) => setNewContent(ev.target.value)}
									/>
								</Field>
								<div className="panel-row">
									<button
										type="button"
										className="drawer-btn save-btn"
										disabled={busy || !newComment.trim() || !newContent.trim()}
										onClick={addEntry}
									>
										{t("添加")}
									</button>
									<button type="button" className="drawer-btn" disabled={busy} onClick={resetAddForm}>
										{t("取消")}
									</button>
								</div>
							</div>
						)}

						{/* 过滤当前书 + 回车测会话合并检索 */}
						<div className="up-search-box up-search-box-full">
							<IconSearch size={13} />
							<input
								className="up-search-input"
								placeholder={t("过滤当前书条目 / 回车测会话检索…")}
								value={query}
								onChange={(e) => {
									const v = e.target.value;
									setQuery(v);
									if (!v.trim()) setHits(null);
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										void doSearchSession();
									}
								}}
							/>
							{query && (
								<button
									type="button"
									className="lore-search-clear"
									title={t("清空")}
									aria-label={t("清空")}
									onClick={() => {
										setQuery("");
										setHits(null);
									}}
								>
									<IconClose size={12} />
								</button>
							)}
						</div>

						{(searching || hits !== null) && (
							<div className="lore-hits-card">
								<div className="lore-hits-head">
									<span>{t("检索测试")}</span>
									<button type="button" className="act" onClick={() => setHits(null)}>
										{t("关闭")}
									</button>
								</div>
								{searching ? (
									<div className="sp-empty">{t("检索中…")}</div>
								) : hits && hits.length === 0 ? (
									<div className="sp-empty">{t("无命中——这个说法模型也检索不到。")}</div>
								) : (
									<div className="lore-hits">
										{(hits ?? []).map((h, i) => (
											<details key={i} className="lore-hit">
												<summary>
													{h.comment || h.keys[0]}
													<span className="lore-meta">score {h.score}</span>
												</summary>
												<div className="longtext">{h.preview}</div>
											</details>
										))}
									</div>
								)}
							</div>
						)}

						{/* 状态筛选胶囊 + 排序与全展 */}
						<div className="lore-filter-stack">
							<div className="ch-mode-pills lore-mode-pills" role="tablist" aria-label={t("条目筛选")}>
								<button
									type="button"
									role="tab"
									aria-selected={entryFilter === "all"}
									className={`ch-mode-pill ${entryFilter === "all" ? "active" : ""}`}
									onClick={() => setEntryFilter("all")}
								>
									{t("全部")} ({entryStats.total})
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={entryFilter === "constant"}
									className={`ch-mode-pill ${entryFilter === "constant" ? "active" : ""}`}
									onClick={() => setEntryFilter("constant")}
								>
									{t("常驻")} ({entryStats.constantCount})
								</button>
								<button
									type="button"
									role="tab"
									aria-selected={entryFilter === "keyed"}
									className={`ch-mode-pill ${entryFilter === "keyed" ? "active" : ""}`}
									onClick={() => setEntryFilter("keyed")}
								>
									{t("关键词")} ({entryStats.keyedCount})
								</button>
								{entryStats.disabledCount > 0 && (
									<button
										type="button"
										role="tab"
										aria-selected={entryFilter === "disabled"}
										className={`ch-mode-pill ${entryFilter === "disabled" ? "active" : ""}`}
										onClick={() => setEntryFilter("disabled")}
									>
										{t("停用")} ({entryStats.disabledCount})
									</button>
								)}
							</div>

							<div className="panel-row list-toolbar">
								<select
									className="panel-search"
									value={sort}
									onChange={(e) => setSort(e.target.value as LoreSort)}
									aria-label={t("排序")}
								>
									<option value="order">{t("优先级 order")}</option>
									<option value="book">{t("书内顺序")}</option>
									<option value="name">{t("按标题")}</option>
									<option value="chars">{t("按字数")}</option>
								</select>
								<button
									type="button"
									className="drawer-btn"
									onClick={() => {
										setExpanded((v) => !v);
										setExpandTick((n) => n + 1);
									}}
								>
									{expanded ? t("全部收起") : t("全部展开")}
								</button>
							</div>
						</div>

						{/* 条目清单 */}
						<PanelStatus loading={entriesRes.loading} error={entriesRes.error} hasData={!!entriesRes.data} />
						{entriesRes.data && (
							<div className="lore-entries-list">
								{filteredEntries.length === 0 ? (
									<div className="up-empty-state">{t("此书无匹配条目。")}</div>
								) : (
									filteredEntries.slice(0, limit).map((e) => (
										<EntryRow
											key={e.fingerprint}
											e={e}
											busy={busy}
											expandTick={expandTick}
											expanded={expanded}
											onToggle={toggleEntry}
											onPatch={patchEntry}
											onDelete={removeEntry}
											onOpenDetail={
												onOpenEntryDetail
													? (entry) => onOpenEntryDetail(entry, bookPath, bookTitle)
													: undefined
											}
										/>
									))
								)}
								{filteredEntries.length > limit && (
									<button type="button" className="drawer-btn" onClick={() => setLimit((n) => n + 40)}>
										{t("显示更多（还有 {n} 条）", { n: filteredEntries.length - limit })}
									</button>
								)}
							</div>
						)}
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
					<IconLorebook size={15} />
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
