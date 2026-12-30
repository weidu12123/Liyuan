/**
 * 世界状态拆分：
 * - StatusStrip：输入框上方，一行生效摘要（时间·地点），点开可编辑
 * - SessionStatsBar：输入框下方，消息数 / token / 上下文占用（不计费）
 */

import { useEffect, useRef, useState } from "react";
import type { WireStats, WorldState } from "../wire.ts";
import { IconChevronDown, IconPencil } from "./icons.tsx";
import { t } from "../i18n/index.ts";

/** 行内编辑：点击铅笔→输入框（回车保存 / Esc 取消） */
export function Editable({
	value,
	placeholder,
	onSave,
	multiline,
}: {
	value: string;
	placeholder?: string;
	onSave: (v: string) => void;
	multiline?: boolean;
}) {
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(value);
	const ref = useRef<HTMLInputElement | HTMLTextAreaElement>(null);
	// 仅在刚进入编辑态时初始化草稿并聚焦，避免后台 state 推送覆盖用户正在输入的内容
	useEffect(() => {
		if (editing) {
			setDraft(value);
			ref.current?.focus();
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [editing]);
	if (!editing) {
		return (
			<span className="editable">
				<span className={value ? "" : "editable-empty"}>{value || placeholder || t("（未记录）")}</span>
				<button type="button" className="act edit-pen" title={t("编辑")} aria-label={t("编辑")} onClick={() => setEditing(true)}>
					<IconPencil size={12} />
				</button>
			</span>
		);
	}
	const commit = () => {
		setEditing(false);
		if (draft !== value) onSave(draft);
	};
	const keyHandler = (e: React.KeyboardEvent) => {
		if (e.key === "Enter" && (!multiline || !e.shiftKey)) {
			e.preventDefault();
			commit();
		}
		if (e.key === "Escape") setEditing(false);
	};
	return multiline ? (
		<textarea
			ref={ref as React.RefObject<HTMLTextAreaElement>}
			className="panel-search ta"
			rows={3}
			value={draft}
			onChange={(e) => setDraft(e.target.value)}
			onKeyDown={keyHandler}
			onBlur={commit}
		/>
	) : (
		<input
			ref={ref as React.RefObject<HTMLInputElement>}
			className="panel-search rename-input"
			value={draft}
			onChange={(e) => setDraft(e.target.value)}
			onKeyDown={keyHandler}
			onBlur={commit}
		/>
	);
}

export const isEmptyState = (s: WorldState) =>
	!s.time &&
	!s.location &&
	Object.keys(s.characters).length === 0 &&
	s.inventory.length === 0 &&
	Object.keys(s.flags).length === 0 &&
	s.plot_threads.length === 0 &&
	(!s.mvu || Object.keys(s.mvu).length === 0);


const fmtK = (n: number) => {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
	if (n >= 10_000) return `${Math.round(n / 1000)}k`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
};

/** 输入框下方：会话用量（无费用）＋压缩进行中（引擎 compaction 帧驱动，带计时） */
export function SessionStatsBar({ stats, compacting }: { stats: WireStats | null; compacting?: { detail: string; since: number } | null }) {
	const [, tick] = useState(0);
	useEffect(() => {
		if (!compacting) return;
		const h = setInterval(() => tick((n) => n + 1), 1000);
		return () => clearInterval(h);
	}, [compacting?.since]);
	const secs = compacting ? Math.max(0, Math.round((Date.now() - compacting.since) / 1000)) : 0;
	const compactLine = compacting ? (
		<span className="stats-compacting" title={compacting.detail}>
			<span className="stats-compacting-dot" aria-hidden="true" />
			{t("压缩中 {secs}s", { secs })}
		</span>
	) : null;
	if (!stats) return compactLine ? <div className="session-stats-bar">{compactLine}</div> : null;
	const msgs = stats.userMessages + stats.assistantMessages;
	const win = stats.contextWindow && stats.contextWindow > 0 ? stats.contextWindow : null;
	const used = typeof stats.contextTokens === "number" && stats.contextTokens >= 0 ? stats.contextTokens : null;
	// 累计 = 本分支各轮 input+output+cache 相加（每轮都会重发 system，会比「上下文」大很多）
	// 上下文 = 上一轮请求的 prompt 侧占用（不含生成输出）；压缩刚发生的那一拍是引擎按压掉的份额折算的值
	const ctxLabel =
		stats.contextPercent !== null
			? win
				? t("上下文 {pct}%（{used} / {win}）", { pct: Math.round(stats.contextPercent), used: used != null ? fmtK(used) : "?", win: fmtK(win) })
				: t("上下文 {pct}%", { pct: Math.round(stats.contextPercent) })
			: null;
	const parts = [
		t("{n} 条消息", { n: msgs }),
		t("累计 {tokens}", { tokens: fmtK(stats.totalTokens) }),
		ctxLabel,
	].filter(Boolean);
	const title = [
		t("累计：本会话各轮请求 token 相加（每轮重发 system+历史，数字会远大于单次上下文）"),
		win
			? t("上下文：上一轮装进模型窗口的 prompt 量 / 窗口 {win}（不含回复输出；连接面板可改窗口）", { win: fmtK(win) })
			: t("上下文：当前窗口占用"),
	].join("\n");
	return (
		<div className="session-stats-bar" title={title}>
			{parts.join(" · ")}
			{compactLine}
		</div>
	);
}

/** 输入框上方：生效的世界状态（一行摘要，点击展开右侧局内状态栏） */
export function StatusStrip({
	state,
	onOpenPanel,
	active = false,
}: {
	state: WorldState | null;
	toast?: (level: "info" | "warning" | "error", text: string) => void;
	onOpenPanel?: () => void;
	active?: boolean;
}) {
	const empty = !state || isEmptyState(state);
	if (empty && !active) return null;
	const summary = empty
		? t("局内状态")
		: [state.time, state.location].filter(Boolean).join(" · ") || t("局内状态");

	return (
		<div className={`status-strip ${active ? "open" : ""}`}>
			<button type="button" className="status-strip-bar" onClick={onOpenPanel} aria-expanded={active}>
				<span className={`status-strip-text ${empty ? "faint" : ""}`}>{summary}</span>
				<IconChevronDown size={14} className={`strip-caret ${active ? "up" : ""}`} />
			</button>
		</div>
	);
}
