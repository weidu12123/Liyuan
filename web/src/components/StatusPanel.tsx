/**
 * 戏境状态栏面板（右侧分栏）：
 * 与左侧扮演正文完全平级、浑然一体的剧情设定总览。
 * 杜绝细碎气泡与悬浮框，采用优雅的文人长卷章节排版。
 */

import { useMemo, useState } from "react";
import { apiPost, apiPut, type StatePatchResult } from "../api.ts";
import type { WorldState } from "../wire.ts";
import { IconChevronDown, IconChevronRight, IconRefresh, IconTrash } from "./icons.tsx";
import { ConfirmButton, useAction } from "./kit.tsx";
import { RosterPanel } from "./RosterPanel.tsx";
import { Editable, isEmptyState } from "./StatusStrip.tsx";
import { t } from "../i18n/index.ts";

export interface StatusPanelProps {
	state: WorldState | null;
	toast: (level: "info" | "warning" | "error", text: string) => void;
	initialTab?: "status" | "roster";
}

function flattenMvuTree(tree: Record<string, unknown>, prefix = ""): Array<{ path: string; value: unknown }> {
	const rows: Array<{ path: string; value: unknown }> = [];
	for (const [k, v] of Object.entries(tree)) {
		if (k === "$meta" || k.startsWith("__")) continue;
		const path = prefix ? `${prefix}.${k}` : k;
		if (v !== null && typeof v === "object" && !Array.isArray(v)) {
			const keys = Object.keys(v as Record<string, unknown>).filter((ck) => ck !== "$meta" && !ck.startsWith("__"));
			if (keys.length > 0) {
				rows.push(...flattenMvuTree(v as Record<string, unknown>, path));
				continue;
			}
		}
		rows.push({ path, value: v });
	}
	return rows;
}

function formatMvuValue(v: unknown): string {
	if (typeof v === "string") return v;
	if (typeof v === "number" || typeof v === "boolean") return String(v);
	if (v === null || v === undefined) return "";
	try {
		return JSON.stringify(v);
	} catch {
		return String(v);
	}
}

function parseMvuInput(raw: string, prev: unknown): unknown {
	const trimmed = raw.trim();
	if (typeof prev === "number") {
		const n = Number(trimmed);
		if (trimmed !== "" && Number.isFinite(n)) return n;
	}
	if (typeof prev === "boolean") {
		if (trimmed === "true") return true;
		if (trimmed === "false") return false;
	}
	if (trimmed === "true") return true;
	if (trimmed === "false") return false;
	if (trimmed !== "" && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
		const n = Number(trimmed);
		if (Number.isFinite(n)) return n;
	}
	if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
		try {
			return JSON.parse(trimmed);
		} catch {
			/* fall through as string */
		}
	}
	return raw;
}

export function StatusPanel({ state, toast, initialTab = "status" }: StatusPanelProps) {
	const { busy, run } = useAction(toast);
	const [activeTab, setActiveTab] = useState<"status" | "roster">(initialTab);
	const [mvuOpen, setMvuOpen] = useState(true);
	const [newMvuPath, setNewMvuPath] = useState("");
	const [newMvuVal, setNewMvuVal] = useState("");

	const patch = (p: Record<string, unknown>) =>
		run(async () => {
			const r = await apiPut<StatePatchResult>("/api/state", { patch: p });
			for (const w of r.warnings) toast("warning", w);
		});

	const refresh = () =>
		run(async () => {
			const r = await apiPost<{ kind: string; applied?: string[]; reason?: string; error?: string }>("/api/state/refresh", {});
			if (r.kind === "applied") {
				toast("info", t("状态栏已更新（{n} 项变更）", { n: r.applied?.length ?? 0 }));
			} else if (r.kind === "failed") {
				toast("error", t("状态更新失败：{error}", { error: r.error ?? "" }));
			} else if (r.kind === "stale") {
				toast("warning", t("状态更新已丢弃（期间切换了分支）"));
			} else if (r.reason === "empty-patch") {
				toast("info", t("当前状态已是最新，无需更新"));
			} else if (r.reason === "busy") {
				toast("info", t("正在演出中，稍后再更新状态"));
			} else {
				toast("info", t("尚无可供分析的正文"));
			}
		});

	const num = (v: string, fallback: number): number => {
		const n = Number(v);
		return Number.isFinite(n) ? n : fallback;
	};

	const empty = !state || isEmptyState(state);
	const characters = Object.entries(state?.characters ?? {});
	const flags = Object.entries(state?.flags ?? {});
	const inventory = state?.inventory ?? [];
	const plotThreads = state?.plot_threads ?? [];
	const mvuRows = useMemo(
		() => (state?.mvu && typeof state.mvu === "object" ? flattenMvuTree(state.mvu as Record<string, unknown>) : []),
		[state?.mvu],
	);
	const rosterTotal = useMemo(() => {
		const r = state?.roster;
		if (!r) return 0;
		return (
			Object.keys(r.characters ?? {}).length +
			Object.keys(r.places ?? {}).length +
			Object.keys(r.items ?? {}).length +
			Object.keys(r.events ?? {}).length
		);
	}, [state?.roster]);

	const addMvuVar = () => {
		const p = newMvuPath.trim();
		if (!p) return;
		const parsed = parseMvuInput(newMvuVal, undefined);
		setNewMvuPath("");
		setNewMvuVal("");
		void patch({ mvu_patch: { [p]: parsed } });
	};

	return (
		<div className="status-panel">
			<div className="preset-tabs" role="tablist" style={{ marginBottom: 10 }}>
				<button
					type="button"
					role="tab"
					aria-selected={activeTab === "status"}
					className={`preset-tab ${activeTab === "status" ? "active" : ""}`}
					onClick={() => setActiveTab("status")}
				>
					{t("状态 & MVU")}
					{mvuRows.length > 0 && <span className="preset-tab-count">{mvuRows.length}</span>}
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={activeTab === "roster"}
					className={`preset-tab ${activeTab === "roster" ? "active" : ""}`}
					onClick={() => setActiveTab("roster")}
				>
					{t("登场名录")}
					{rosterTotal > 0 && <span className="preset-tab-count">{rosterTotal}</span>}
				</button>
			</div>

			{activeTab === "roster" ? (
				<RosterPanel state={state} toast={toast} />
			) : (
				<>
			{empty && (
				<div className="sp-empty-banner">
					{t("随剧情展开，时间、地点、登场人物与随身行囊将由场记自动登记入册。")}
				</div>
			)}

			{/* ── 戏境时空 ── */}
			<section className="sp-section">
				<div className="sp-section-head">
					<span className="sp-section-title">{t("戏境时空")}</span>
					<button
						type="button"
						className="sp-refresh-btn"
						disabled={busy}
						onClick={refresh}
						title={t("基于最新剧情重新运行一轮场记以更新状态栏")}
					>
						<IconRefresh size={12} />
						<span>{busy ? t("更新中…") : t("手动更新")}</span>
					</button>
				</div>
				<div className="sp-section-body">
					<div className="sp-kv-row">
						<span className="sp-kv-key">{t("纪年时间")}</span>
						<span className="sp-kv-val">
							<Editable value={state?.time ?? ""} placeholder={t("（随剧情自动推进）")} onSave={(v) => patch({ time: v })} />
						</span>
					</div>
					<div className="sp-kv-row">
						<span className="sp-kv-key">{t("当前地点")}</span>
						<span className="sp-kv-val">
							<Editable value={state?.location ?? ""} placeholder={t("（当前场景所在）")} onSave={(v) => patch({ location: v })} />
						</span>
					</div>
				</div>
			</section>

			{/* ── 登场人物与羁绊 ── */}
			<section className="sp-section">
				<div className="sp-section-head">
					<span className="sp-section-title">{t("登场人物羁绊")}</span>
					{characters.length > 0 && <span className="sp-section-badge">{t("{n} 人在案", { n: characters.length })}</span>}
				</div>
				<div className="sp-section-body">
					{characters.length === 0 ? (
						<div className="sp-empty-hint">{t("暂无登场人物记录（随对话自然浮现）")}</div>
					) : (
						<div className="sp-char-stream">
							{characters.map(([name, c]) => (
								<div key={name} className="sp-char-entry">
									<div className="sp-char-meta-row">
										<span className="sp-char-name">{name}</span>
										<div className="sp-char-affinity-group">
											<span className="sp-char-affinity-label">{t("好感")}</span>
											<Editable
												value={String(c.affinity)}
												onSave={(v) => patch({ characters: { [name]: { affinity: num(v, c.affinity) } } })}
											/>
										</div>
										<ConfirmButton
											title={t("移除「{name}」的状态记录", { name })}
											aria-label={t("移除角色记录")}
											confirmText={t("移除")}
											onConfirm={() => patch({ characters: { [name]: null } })}
										>
											<IconTrash size={12} />
										</ConfirmButton>
									</div>
									<div className="affinity-bar" aria-hidden="true">
										<div className="affinity-mid" />
										<div
											className={`affinity-fill ${c.affinity < 0 ? "neg" : ""}`}
											style={
												c.affinity >= 0
													? { left: "50%", width: `${Math.min(50, (c.affinity / 100) * 50)}%` }
													: { right: "50%", width: `${Math.min(50, (-c.affinity / 100) * 50)}%` }
											}
										/>
									</div>
									<div className="sp-char-desc-row">
										<span className="sp-desc-tag">{t("状态")}</span>
										<span className="sp-desc-text">
											<Editable value={c.status} placeholder={t("（当前神态/动作）")} onSave={(v) => patch({ characters: { [name]: { status: v } } })} />
										</span>
									</div>
									<div className="sp-char-desc-row">
										<span className="sp-desc-tag">{t("现处")}</span>
										<span className="sp-desc-text">
											<Editable
												value={c.at ?? ""}
												placeholder={t("（所在地）")}
												onSave={(v) => patch({ characters: { [name]: { at: v } } })}
											/>
										</span>
									</div>
									<div className="sp-char-desc-row sp-notes-row">
										<span className="sp-desc-tag">{t("心境")}</span>
										<span className="sp-desc-text sp-notes-text">
											<Editable value={c.notes ?? ""} placeholder={t("（心境与暗线）")} onSave={(v) => patch({ characters: { [name]: { notes: v } } })} />
										</span>
									</div>
								</div>
							))}
						</div>
					)}
				</div>
			</section>

			{/* ── 随身行囊 ── */}
			<section className="sp-section">
				<div className="sp-section-head">
					<span className="sp-section-title">{t("随身物品")}</span>
				</div>
				<div className="sp-section-body">
					<div className="sp-kv-row">
						<span className="sp-kv-key">{t("行囊持有")}</span>
						<span className="sp-kv-val">
							<Editable
								value={inventory.join("、")}
								placeholder={t("（无随身器物）")}
								onSave={(v) => patch({ inventory: v.split(/[、,，]/).map((s) => s.trim()).filter(Boolean) })}
							/>
						</span>
					</div>
				</div>
			</section>

			{/* ── 剧情主线与备忘 ── */}
			<section className="sp-section">
				<div className="sp-section-head">
					<span className="sp-section-title">{t("剧情风云线")}</span>
				</div>
				<div className="sp-section-body">
					<Editable
						multiline
						value={plotThreads.join("\n")}
						placeholder={t("（暂无活跃主支线，每行一条）")}
						onSave={(v) => patch({ plot_threads: v.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) })}
					/>
				</div>
			</section>

			{/* ── 世态标记 ── */}
			{flags.length > 0 && (
				<section className="sp-section">
					<div className="sp-section-head">
						<span className="sp-section-title">{t("世态标记")}</span>
					</div>
					<div className="sp-section-body">
						{flags.map(([k, v]) => (
							<div key={k} className="sp-kv-row">
								<span className="sp-kv-key">{k}</span>
								<span className="sp-kv-val">
									<Editable value={v} onSave={(nv) => patch({ flags: { [k]: nv } })} />
									<ConfirmButton title={t("删除标记「{k}」", { k })} aria-label={t("删除标记")} confirmText={t("删除")} onConfirm={() => patch({ flags: { [k]: null } })}>
										<IconTrash size={12} />
									</ConfirmButton>
								</span>
							</div>
						))}
					</div>
				</section>
			)}

			{/* ── MVU 状态变量（0 条时也保留折叠区块，便于随时新增第 1 条变量） ── */}
			<section className="sp-section">
				<div className="sp-section-head">
					<button
						type="button"
						className="sp-section-title"
						style={{ background: "none", border: 0, padding: 0, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 4 }}
						aria-expanded={mvuOpen}
						onClick={() => setMvuOpen((v) => !v)}
					>
						{mvuOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
						<span>{t("MVU 变量")}</span>
					</button>
					<span className="sp-section-badge">{t("{n} 项", { n: mvuRows.length })}</span>
				</div>
				{mvuOpen && (
					<div className="sp-section-body">
						{mvuRows.map((row) => (
							<div key={row.path} className="sp-kv-row">
								<span className="sp-kv-key" title={row.path} style={{ wordBreak: "break-all" }}>
									{row.path}
								</span>
								<span className="sp-kv-val">
									<Editable
										value={formatMvuValue(row.value)}
										placeholder={t("（空）")}
										onSave={(nv) => patch({ mvu_patch: { [row.path]: parseMvuInput(nv, row.value) } })}
									/>
									<ConfirmButton
										title={t("删除变量「{k}」", { k: row.path })}
										aria-label={t("删除变量")}
										confirmText={t("删除")}
										disabled={busy}
										onConfirm={() => patch({ mvu_delete: [row.path] })}
									>
										<IconTrash size={12} />
									</ConfirmButton>
								</span>
							</div>
						))}
						<div className="panel-row" style={{ marginTop: 6, gap: 4 }}>
							<input
								className="panel-search"
								style={{ flex: 1, minWidth: 0 }}
								placeholder={t("变量路径（如 角色.体力）")}
								value={newMvuPath}
								disabled={busy}
								onChange={(e) => setNewMvuPath(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") addMvuVar();
								}}
							/>
							<input
								className="panel-search"
								style={{ width: 92 }}
								placeholder={t("值")}
								value={newMvuVal}
								disabled={busy}
								onChange={(e) => setNewMvuVal(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter") addMvuVar();
								}}
							/>
							<button type="button" className="act" disabled={busy || !newMvuPath.trim()} onClick={addMvuVar}>
								{t("添加")}
							</button>
						</div>
					</div>
				)}
			</section>

			<div className="sp-footer-hint">
				{t("数据随剧情自动归卷；点铅笔可随时勘校，改动随当前世界线分支留存与回退。")}
			</div>
				</>
			)}
		</div>
	);
}
