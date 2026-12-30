/**
 * 聊天区消息渲染：ST 式文档流（名字行 + 正文，无左右对齐）+ 过程条。
 *
 * D10 显示层纪律：narrative/thinking 文本原样呈现，排版（*动作*斜体、"对白"着色）
 * 只是 CSS 级装饰，不改写任何字符；前端绝不生成正文。
 * 过程条是元信息层（agent 工作过程），与正文明确区隔。
 */

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { attachmentUrl, splitAttachments } from "../attachments.ts";
import { applySkinKeepingBody } from "../cardSkin.ts";
import { isFullInterface } from "../htmlEmbed.ts";
import { splitRichContentParts, alreadyDisplayHtml, type SkinMacros } from "../richContentParts.ts";
import { splitMarkdownParts, splitRpInline, type MdListItem } from "../markdown.ts";
import type { AskAnswerItem, AskQuestionItem, PlanStepItem, WireActivity, WireChoice, WireMsg } from "../wire.ts";
import { lineDiff } from "../diff.ts";
import {
	estimateTokens,
	extractLatestPlan,
	extractThinkingPreview,
	formatTokenCount,
	groupTimelineSegments,
	pairToolActivities,
	splitRoleplayTimeline,
	summarizeProcessGroup,
	type PairedToolEntry,
	type TurnSegment,
} from "../timeline.ts";
import { useThrottledValue, useTicker } from "../hooks/useThrottledValue.ts";
import { HtmlFrame } from "./HtmlFrame.tsx";
import { MermaidBlock } from "./MermaidBlock.tsx";
import { t } from "../i18n/index.ts";

/** 一档卡皮肤：显示向规则 + 宏名（Task 7 由 App 注入） */
export type SkinProp = SkinMacros;
import {
	IconChevronLeft,
	IconChevronRight,
	IconCopy,
	IconEdit,
	IconPencil,
	IconPin,
	IconRedo,
	IconRefresh,
	IconSpeaker,
	IconTrash,
	IconUndo,
} from "./icons.tsx";

/** 点击页内放大的图片（lightbox）：点图开遮罩、点遮罩或 Esc 关闭；不跳新窗口 */
export function ZoomImg({ src, alt, title }: { src: string; alt: string; title?: string }) {
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setOpen(false);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open]);
	return (
		<>
			<img src={src} alt={alt} title={title} loading="lazy" className="zoomable" onClick={() => setOpen(true)} />
			{open && (
				<div className="lightbox" onClick={() => setOpen(false)}>
					<img src={src} alt={alt} />
				</div>
			)}
		</>
	);
}

/** 本地消息：wire 消息 + 客户端挂载的当轮过程活动（v0 不持久化，刷新即失） */
export interface ChatMsg extends WireMsg {
	activities?: WireActivity[];
	/**
	 * 回合时间线（思考/工具/正文按发生顺序）。存在时取代 thinking+activities+text
	 * 的三分区渲染；历史重放/旧消息无此字段，走 segmentsFromLegacy 兜底。
	 * 与 activities 同样是客户端态，不持久化。
	 */
	segments?: TurnSegment[];
}

/** 工具的中文显示名：值经 toolLabel() 用时再翻（英文在 i18n/en/messages.ts） */
export const TOOL_LABELS: Record<string, string> = {
	world_state_get: "核对账本", // i18n-ignore
	world_state_update: "记下变化", // i18n-ignore
	show_image: "展示插图", // i18n-ignore
	show_audio: "展示音频", // i18n-ignore
	show_video: "展示视频", // i18n-ignore
	show_html: "嵌入界面", // i18n-ignore
	tts: "配音", // i18n-ignore
	skill_read: "查阅技能", // i18n-ignore
	skill_save: "沉淀技能", // i18n-ignore
	panel_write: "更新面板", // i18n-ignore
	panel_read: "查看面板", // i18n-ignore
	panel_close: "收起面板", // i18n-ignore
	ask_director: "请你定夺", // i18n-ignore
	ask: "请你定夺", // i18n-ignore
	update_plan: "任务清单", // i18n-ignore
	screenshot: "截取画面", // i18n-ignore
	worldline_list: "查阅世界线", // i18n-ignore
	worldline_store: "存档世界线", // i18n-ignore
	bash: "执行命令", // i18n-ignore
	read: "查阅", // i18n-ignore
	write: "写入", // i18n-ignore
	story_compose: "脱壳执笔", // i18n-ignore
	stage_perform: "脱壳演出", // i18n-ignore
	edit: "改写", // i18n-ignore
	grep: "检索文件", // i18n-ignore
	find: "查找文件", // i18n-ignore
	ls: "列目录", // i18n-ignore
	json_query: "查阅 JSON", // i18n-ignore
	story_read: "查阅剧情", // i18n-ignore
	lorebook_search: "检索设定", // i18n-ignore
	lorebook_read: "查阅设定", // i18n-ignore
	lorebook_list: "世界书目录", // i18n-ignore
	lorebook_write: "写入设定", // i18n-ignore
	memory_search: "检索记忆", // i18n-ignore
	memory_read: "查阅记忆", // i18n-ignore
	memory_write: "记录记忆", // i18n-ignore
	memory_update: "更新记忆", // i18n-ignore
	memory_delete: "删除记忆", // i18n-ignore
	draft_write: "起草正文", // i18n-ignore
	draft_append: "续写正文", // i18n-ignore
	draft_edit: "润色稿件", // i18n-ignore
	draft_search: "检索稿件", // i18n-ignore
	draft_seal: "封笔定稿", // i18n-ignore
	previous_draft_read: "回看上拍", // i18n-ignore
	previous_draft_edit: "修订上拍", // i18n-ignore
	project_control: "项目控制", // i18n-ignore
	card_overview: "卡全貌", // i18n-ignore
	card_check: "体检角色卡", // i18n-ignore
	card_preview: "预览角色卡", // i18n-ignore
	card_list: "列角色卡", // i18n-ignore
	card_create: "新建角色卡", // i18n-ignore
};

export const toolLabel = (name: string) => {
	if (TOOL_LABELS[name]) return t(TOOL_LABELS[name]);
	// MCP：mcp__server__tool → MCP · tool
	if (name.startsWith("mcp__")) {
		const rest = name.slice("mcp__".length);
		const i = rest.indexOf("__");
		const tool = i >= 0 ? rest.slice(i + 2) : rest;
		return tool ? `MCP · ${tool}` : name;
	}
	return name;
};

/** 原始 JSON 参数不应出现在过程条主文案里 */
function looksLikeRawArgs(detail: string): boolean {
	const t = detail.trim();
	if (!t) return false;
	return (t.startsWith("{") || t.startsWith("[")) && /"\w+"\s*:/.test(t);
}

/** 粗体内部若包裹 `` `代码` ``，保留等宽代码胶囊而不露反引号 */
function renderInlineCodeOnly(text: string) {
	if (!text.includes("`")) return text;
	return text.split(/(`[^`\n]+`)/g).map((p, i) =>
		p.startsWith("`") && p.endsWith("`") && p.length > 2 ? (
			<code key={i} className="msg-md-inline-code">
				{p.slice(1, -1)}
			</code>
		) : (
			<span key={i}>{p}</span>
		),
	);
}

/** RP / 讨论行内排版：`` `代码` ``、**粗体**、~~删除线~~、外链、*动作*斜体、"对白"/“对白”/「对白」着色。 */
function renderRp(text: string) {
	return splitRpInline(text).map((t, i) => {
		if (t.kind === "code") {
			return (
				<code key={i} className="msg-md-inline-code">
					{t.text}
				</code>
			);
		}
		if (t.kind === "strong") return <strong key={i}>{renderInlineCodeOnly(t.text)}</strong>;
		if (t.kind === "em") return <em key={i}>{t.text}</em>;
		if (t.kind === "del") return <del key={i} className="msg-md-del">{t.text}</del>;
		if (t.kind === "link") {
			return (
				<a key={i} className="msg-md-link" href={t.href} target="_blank" rel="noopener noreferrer">
					{t.text}
				</a>
			);
		}
		if (t.kind === "quote") return <span key={i} className="q">{t.text}</span>;
		return <span key={i}>{t.text}</span>;
	});
}

interface NestedListNode {
	item: MdListItem;
	children: NestedListNode[];
}

/** 将带 depth 的扁平列表项收成真正的嵌套树，保证有序/无序混排编号完全准确 */
function buildListTree(items: MdListItem[]): NestedListNode[] {
	const roots: NestedListNode[] = [];
	const stack: NestedListNode[] = [];
	for (const item of items) {
		const node: NestedListNode = { item, children: [] };
		while (stack.length > 0 && stack[stack.length - 1]!.item.depth >= item.depth) {
			stack.pop();
		}
		if (stack.length === 0) roots.push(node);
		else stack[stack.length - 1]!.children.push(node);
		stack.push(node);
	}
	return roots;
}

function renderListNodes(nodes: NestedListNode[], ordered: boolean, start?: number, depth = 0) {
	const Tag = ordered ? "ol" : "ul";
	return (
		<Tag
			className={`msg-md-list ${ordered ? "msg-md-ol" : "msg-md-ul"}${depth > 0 ? " msg-md-sublist" : ""}`}
			start={ordered && start ? start : undefined}
		>
			{nodes.map((node, idx) => (
				<li key={idx}>
					{node.item.text.split("\n").map((line, k, arr) => (
						<span key={k}>
							{renderRp(line)}
							{k < arr.length - 1 && <br />}
						</span>
					))}
					{node.children.length > 0 &&
						renderListNodes(node.children, node.children[0]!.item.ordered, undefined, depth + 1)}
				</li>
			))}
		</Tag>
	);
}
/** 纯文本段：空行分段 + 行内 RP 装饰 */
function TextBlocks({ text }: { text: string }) {
	const t = text.replace(/^\n+/, "").replace(/\n+$/, "");
	if (!t) return null;
	return (
		<>
			{t.split(/\n{2,}/).map((para, i) => (
				<p key={i}>
					{para.split("\n").map((line, j, arr) => (
						<span key={j}>
							{renderRp(line)}
							{j < arr.length - 1 && <br />}
						</span>
					))}
				</p>
			))}
		</>
	);
}

/**
 * 正文与讨论段落：支持代码块、标题、列表、分割线、表格、引用块、选项列表与行内排版。
 * 讨论区（写作模式）与扮演正文共用同一纯 React 渲染路径（零 innerHTML）。
 */
export function Paragraphs({ text }: { text: string }) {
	const parts = splitMarkdownParts(text);
	return (
		<>
			{parts.map((p, i) => {
				if (p.kind === "code") {
					if (p.lang.toLowerCase() === "mermaid") return <MermaidBlock key={i} code={p.code} />;
					return (
						<pre key={i} className="msg-md-code" data-lang={p.lang || undefined}>
							<code>{p.code}</code>
						</pre>
					);
				}
				if (p.kind === "heading") {
					const cls = `msg-md-h msg-md-h${p.level}`;
					if (p.level === 1) return <h2 key={i} className={cls}>{renderRp(p.text)}</h2>;
					if (p.level === 2) return <h3 key={i} className={cls}>{renderRp(p.text)}</h3>;
					if (p.level === 3) return <h4 key={i} className={cls}>{renderRp(p.text)}</h4>;
					return <h5 key={i} className={cls}>{renderRp(p.text)}</h5>;
				}
				if (p.kind === "hr") {
					return <hr key={i} className="msg-md-hr" />;
				}
				if (p.kind === "list") {
					return <div key={i} className="msg-md-list-wrap">{renderListNodes(buildListTree(p.items), p.ordered, p.start)}</div>;
				}
				if (p.kind === "table") {
					return (
						<div key={i} className="msg-md-tablewrap">
							<table className="msg-md-table">
								<thead>
									<tr>
										{p.header.map((h, j) => (
											<th key={j}>{renderRp(h)}</th>
										))}
									</tr>
								</thead>
								<tbody>
									{p.rows.map((row, j) => (
										<tr key={j}>
											{row.map((cell, k) => (
												<td key={k}>{renderRp(cell)}</td>
											))}
										</tr>
									))}
								</tbody>
							</table>
						</div>
					);
				}
				if (p.kind === "blockquote") {
					return (
						<blockquote key={i} className="msg-md-quote">
							{p.lines.map((line, j, arr) => (
								<span key={j}>
									{renderRp(line)}
									{j < arr.length - 1 && <br />}
								</span>
							))}
						</blockquote>
					);
				}
				if (p.kind === "options") {
					return (
						<ul key={i} className="msg-options">
							{p.items.map((it) => (
								<li key={it.key}>
									<span className="msg-option-key">{it.key}</span>
									<span className="msg-option-text">{renderRp(it.text)}</span>
								</li>
							))}
						</ul>
					);
				}
				return <TextBlocks key={i} text={p.text} />;
			})}
		</>
	);
}

/**
 * 正文渲染（真路径 = splitRichContentParts）：
 * 作者正则皮肤 → HTML 块（seamless 帧）→ 其余 RP 排版。
 * 状态栏是作者正则产出的 HTML，走 html 分支；梨园不再按标签名抠「统一状态卡」。
 */
export function RichContent({ text, skin, messageId, live }: { text: string; skin?: SkinProp | null; messageId?: number; live?: boolean }) {
	// 缓存切分（8/19）：每次重渲染都重跑一遍作者正则＋HTML 切分是白花钱——
	// 流式期间父组件每个增量都会重渲染整列消息，未缓存时全列消息逐条重跑
	const parts = useMemo(() => splitRichContentParts(text, skin, live ? { live: true } : undefined), [text, skin, live]);
	const first = parts[0];
	if (parts.length === 1 && first.kind === "text") {
		return <Paragraphs text={first.text} />;
	}
	return (
		<>
			{parts.map((p, i) => {
				// 纯内容原生 <details>（如无正则卡状态栏折卡）：直接原生渲染，贴合主题零留白
				if (p.kind === "details") {
					return (
						<details key={i} className="rp-card-details" open={p.open || undefined}>
							<summary className="rp-card-details-summary">{p.summary || t("展开详情")}</summary>
							{p.body && (
								<div className="rp-card-details-body">
									<Paragraphs text={p.body} />
								</div>
							)}
						</details>
					);
				}
				// 皮肤/正文内嵌 HTML：无痕 seamless；对折叠/短静态片段允许贴合真实高度避免底部空白
				if (p.kind === "html") {
					const compact = /^<details\b/i.test(p.html.trim());
					return (
						<HtmlFrame
							key={i}
							html={p.html}
							scripts={p.scripts}
							seamless
							minHeight={compact ? 36 : 120}
							messageId={messageId}
						/>
					);
				}
				if (p.kind === "text" && p.text.trim()) return <Paragraphs key={i} text={p.text} />;
				return null;
			})}
		</>
	);
}

/**
 * 模型思维链：**默认折叠**，摘要只给「思考中…／已思考 · 12K tokens」。
 *
 * 思考是过程不是成品——展开态会把正文挤到屏外，最终态该干净。
 * 生成中也不自动展开（旧行为 live=true 强制 open）：想看的人点开，
 * 折叠态的 token 数已经说明它在动。defaultOpen 只留给中断残稿
 * （正文未流出时思维链是唯一线索）。
 */
export function ThinkingBlock({ text, live, defaultOpen }: { text: string; live?: boolean; defaultOpen?: boolean }) {
	const shownText = useThrottledValue(text, Boolean(live));
	const tokens = formatTokenCount(estimateTokens(shownText));
	const preview = useMemo(() => extractThinkingPreview(shownText, 56, Boolean(live)), [shownText, live]);
	return (
		<details className="thinking" open={defaultOpen ? true : undefined}>
			<summary className={live ? "pulse" : undefined}>
				<span className="thinking-label">{live ? t("思考中") : t("已思考")}</span>
				{shownText.trim() && <span className="thinking-count">{tokens} tokens</span>}
				{preview && <span className="thinking-preview">{preview}</span>}
			</summary>
			<div className="thinking-body">
				<Paragraphs text={shownText} />
			</div>
		</details>
	);
}

/** 单行合并工具步骤项：一次调用 = 一行（状态图标 + 工具中文徽标 + 清晰对象名；仅报错时显错，写文件保留 diff） */
function PairedToolRow({ entry, live }: { entry: PairedToolEntry; live?: boolean }) {
	if (entry.kind === "note") {
		return <li className="tool-step-note">{entry.detail}</li>;
	}
	const effectiveStatus = entry.status === "running" && !live ? "done" : entry.status;
	const label = toolLabel(entry.name);
	const human = entry.detail && !looksLikeRawArgs(entry.detail) ? entry.detail : "";
	const file = entry.change?.path.split(/[\\/]/).pop() ?? "";
	const mainText = entry.change
		? human || file
		: human || (effectiveStatus === "running" ? t("进行中…") : "");
	return (
		<li className={`tool-step-row is-${effectiveStatus}`}>
			<div className="tool-step-main">
				<span className="tool-step-status" aria-hidden="true">
					{effectiveStatus === "done" ? "✓" : effectiveStatus === "error" ? "✗" : ""}
				</span>
				<span className="tool-step-badge">{label}</span>
				{mainText && (
					<span className={`tool-step-text${effectiveStatus === "running" && !human ? " is-muted" : ""}`}>
						{mainText}
					</span>
				)}
			</div>
			{effectiveStatus === "error" && entry.errorDetail && (
				<div className="tool-step-err">{entry.errorDetail}</div>
			)}
			{entry.change && <FileChangeView change={entry.change} />}
		</li>
	);
}

/**
 * 一段工具步骤（单行合并清单，零套娃折叠）：
 * 将配对的 tool_start / tool_end 归并为一行干净状态，彻底消除原始 JSON / frontmatter 裸奔。
 */
export function ToolSegment({ activities, live }: { activities: WireActivity[]; live?: boolean }) {
	const entries = useMemo(() => pairToolActivities(activities), [activities]);
	if (entries.length === 0) return null;
	return (
		<ul className="tool-steps-list">
			{entries.map((entry, i) => (
				<PairedToolRow key={i} entry={entry} live={live} />
			))}
		</ul>
	);
}

/**
 * 回合时间线渲染（8/09 两层折叠）：
 *
 * **定稿态（live=false）**——成品优先：正文段（稿段+尾巴）连续平铺，全部思考与
 * 工具段收进末尾**一个**「本轮历程」折叠（第二层汇总折叠）。过程不删除——点开
 * 历程按原时序看完整思考与调用；历程内思考默认展开（用户点开历程就是要读它）。
 * 旧的按时序平铺会把正文切碎——续写段与前一段之间隔着 ask/重拟/思考一长串。
 *
 * **扮演中（live=true）**——跟读优先：正文段平铺（故事在长），正文之间连续的
 * 思考/工具段聚成「扮演中」折叠组（第一层），只占一行、轮次间距收紧；最新一组
 * 默认展开（正在动的过程可跟读），出新正文段后自动收起。
 */
/** 文本段节流包装器（仅在流式末尾段开启渲染节流，历史定稿零开销直通） */
function TimelineTextBlock({
	text,
	plain,
	skin,
	messageId,
	live,
}: {
	text: string;
	plain?: boolean;
	skin?: SkinProp | null;
	messageId?: number;
	live?: boolean;
}) {
	const shown = useThrottledValue(text, Boolean(live));
	return plain ? (
		<Paragraphs text={shown} />
	) : (
		<RichContent text={shown} skin={skin} messageId={messageId} live={live} />
	);
}

/**
 * 受控过程组折叠器（紧凑过程折叠风格）：
 * - 进行中默认展开，结束瞬间（active: true → false）若用户未手动点过则自动收成单行语义胶囊；
 * - 150ms 实时标题驻留防抖，避免快速连续工具调用时标题闪烁；
 * - 左轨限高滚动，展开长思考与大工具链时不把上下文正文挤飞。
 */
function ProcessGroupFold({
	segs,
	active,
	roleplay = false,
	defaultCollapsed = false,
}: {
	segs: TurnSegment[];
	active: boolean;
	roleplay?: boolean;
	defaultCollapsed?: boolean;
}) {
	const [open, setOpen] = useState<boolean>(() => active && !defaultCollapsed);
	const userToggledRef = useRef(false);
	const prevActiveRef = useRef(active);
	const mountedAtRef = useRef<number>(Date.now());

	useEffect(() => {
		const prev = prevActiveRef.current;
		prevActiveRef.current = active;
		if (userToggledRef.current) return;
		if (active && !prev && !defaultCollapsed) {
			setOpen(true);
		} else if (!active && prev) {
			setOpen(false);
		}
	}, [active, defaultCollapsed]);

	const summary = useMemo(() => summarizeProcessGroup(segs, active, roleplay), [segs, active, roleplay]);
	const [shownTitle, setShownTitle] = useState<string>(summary.title);
	const titleChangedAtRef = useRef<number>(Date.now());

	useEffect(() => {
		if (!active) {
			setShownTitle(summary.title);
			return;
		}
		const now = Date.now();
		const remain = 150 - (now - titleChangedAtRef.current);
		if (remain <= 0) {
			titleChangedAtRef.current = now;
			setShownTitle(summary.title);
			return;
		}
		const id = window.setTimeout(() => {
			titleChangedAtRef.current = Date.now();
			setShownTitle(summary.title);
		}, remain);
		return () => window.clearTimeout(id);
	}, [summary.title, active]);

	// 仅在活动态挂载 1s 计时器
	const tick = useTicker(active, 1000);
	const elapsedSec = useMemo(() => {
		if (active) {
			const base = summary.startedAt ?? mountedAtRef.current;
			return Math.max(0, Math.round((Date.now() - base) / 1000));
		}
		return summary.durationSec;
	}, [active, summary.startedAt, summary.durationSec, tick]);

	const handleToggle = () => {
		userToggledRef.current = true;
		setOpen((v) => !v);
	};

	const singleThinkingOnly = !active && segs.length === 1 && segs[0]?.kind === "thinking";
	const metaParts: string[] = [];
	if (summary.thinks > 0) metaParts.push(t("思考 {n} 段", { n: summary.thinks }));
	if (summary.calls > 0) metaParts.push(t("{n} 步", { n: summary.calls }));
	if (elapsedSec !== null && elapsedSec >= 1) metaParts.push(`${elapsedSec}s`);

	return (
		<div className={`turn-group-fold${active ? " is-active" : ""}${open ? " is-open" : ""}${summary.hasError ? " has-error" : ""}`}>
			<button
				type="button"
				className="turn-group-summary"
				aria-expanded={open}
				onClick={handleToggle}
			>
				<span className="turn-group-dot" aria-hidden="true" />
				<span className={`turn-group-title${active ? " turn-group-shimmer" : ""}`}>{shownTitle}</span>
				{!open && summary.detail && <span className="turn-group-detail">{summary.detail}</span>}
				{metaParts.length > 0 && <span className="turn-group-meta">{metaParts.join(" · ")}</span>}
				<span className="turn-group-chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
			</button>
			{open && (
				<div className="turn-group-body">
					{segs.map((seg, i) => {
						const isLast = active && i === segs.length - 1;
						if (seg.kind === "thinking") {
							return <ThinkingBlock key={i} text={seg.text} live={isLast} defaultOpen={singleThinkingOnly} />;
						}
						if (seg.kind === "tool") {
							return <ToolSegment key={i} activities={seg.activities} live={isLast} />;
						}
						return null;
					})}
				</div>
			)}
		</div>
	);
}

/** 实时任务进度勾选卡（极薄透传 update_plan 快照，紧凑清单风格） */
function PlanStepsCard({ steps, live }: { steps: PlanStepItem[]; live?: boolean }) {
	const total = steps.length;
	const doneCount = steps.filter((s) => s.status === "done" || s.status === "skipped").length;
	const allSettled = total > 0 && doneCount === total;
	const [open, setOpen] = useState<boolean>(() => Boolean(live || !allSettled));
	const userToggledRef = useRef(false);
	const prevLiveRef = useRef(Boolean(live));

	useEffect(() => {
		const prev = prevLiveRef.current;
		prevLiveRef.current = Boolean(live);
		if (userToggledRef.current) return;
		if (live) {
			setOpen(true);
		} else if (prev && !live && allSettled) {
			setOpen(false);
		}
	}, [live, allSettled]);

	const activeStep = steps.find((s) => s.status === "in_progress");
	return (
		<div className={`plan-card${live ? " is-live" : ""}${allSettled ? " is-all-done" : ""}`}>
			<button
				type="button"
				className="plan-card-head"
				aria-expanded={open}
				onClick={() => {
					userToggledRef.current = true;
					setOpen((v) => !v);
				}}
			>
				<span className={`plan-head-dot${live && !allSettled ? " pulse" : ""}`} aria-hidden="true">
					{allSettled ? "✓" : ""}
				</span>
				<span className="plan-card-title">
					{allSettled
						? t("任务清单 · 已完成")
						: activeStep
							? activeStep.title
							: t("任务清单")}
				</span>
				<span className="plan-card-count">
					{doneCount}/{total}
				</span>
				<span className="plan-card-chevron" aria-hidden="true">
					{open ? "▾" : "▸"}
				</span>
			</button>
			{open && (
				<ul className="plan-step-list">
					{steps.map((step, i) => (
						<li key={i} className={`plan-step-item is-${step.status}`}>
							<span className="plan-step-icon" aria-hidden="true">
								{step.status === "done"
									? "✓"
									: step.status === "in_progress"
										? "●"
										: step.status === "skipped"
											? "—"
											: "○"}
							</span>
							<span className="plan-step-title">{step.title}</span>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

/**
 * 扮演模式「演前筹备」受控容器（DeepSeek / 写作同款交错流 + 开演自动收拢）：
 * - 筹备进行中（active && !hasProse）：敞开以交错流自然平铺「步骤一/二/三幕后备忘 ↔ 思考折叠 ↔ 单行查证步骤 ↔ 任务清单」；
 * - 开演吐正文瞬间（hasProse: false → true）或定稿回看：只要用户未手动锁定展开，自动收拢成正文上方一行轻胶囊；
 * - 点开胶囊可随时完整回看本拍交错式幕后推演历程，零套娃折叠、零内滚黑洞。
 */
function RoleplayPrepFold({
	segs,
	active,
	hasProse,
	defaultCollapsed = false,
}: {
	segs: TurnSegment[];
	active: boolean;
	hasProse: boolean;
	defaultCollapsed?: boolean;
}) {
	const preparing = active && !hasProse;
	const [open, setOpen] = useState<boolean>(() => preparing && !defaultCollapsed);
	const userToggledRef = useRef(false);
	const prevPreparingRef = useRef(preparing);
	const mountedAtRef = useRef<number>(Date.now());

	useEffect(() => {
		const prev = prevPreparingRef.current;
		prevPreparingRef.current = preparing;
		if (userToggledRef.current) return;
		if (preparing && !prev && !defaultCollapsed) {
			setOpen(true);
		} else if (!preparing && prev) {
			setOpen(false);
		}
	}, [preparing, defaultCollapsed]);

	const summary = useMemo(() => summarizeProcessGroup(segs, preparing, true), [segs, preparing]);
	const groups = useMemo(() => groupTimelineSegments(segs, { extractChoices: true }), [segs]);
	const latestPlan = useMemo(() => extractLatestPlan(segs), [segs]);

	const [shownPhase, setShownPhase] = useState<string>(summary.title);
	const phaseChangedAtRef = useRef<number>(Date.now());
	useEffect(() => {
		if (!preparing) {
			setShownPhase(summary.title);
			return;
		}
		const now = Date.now();
		const remain = 150 - (now - phaseChangedAtRef.current);
		if (remain <= 0) {
			phaseChangedAtRef.current = now;
			setShownPhase(summary.title);
			return;
		}
		const id = window.setTimeout(() => {
			phaseChangedAtRef.current = Date.now();
			setShownPhase(summary.title);
		}, remain);
		return () => window.clearTimeout(id);
	}, [summary.title, preparing]);

	const tick = useTicker(preparing, 1000);
	const elapsedSec = useMemo(() => {
		if (preparing) {
			const base = summary.startedAt ?? mountedAtRef.current;
			return Math.max(0, Math.round((Date.now() - base) / 1000));
		}
		return summary.durationSec;
	}, [preparing, summary.startedAt, summary.durationSec, tick]);

	const memoCount = useMemo(() => groups.filter((g) => g.kind === "text").length, [groups]);
	const metaParts: string[] = [];
	if (summary.thinks > 0) metaParts.push(t("思考 {n} 段", { n: summary.thinks }));
	if (summary.calls > 0) metaParts.push(t("{n} 步", { n: summary.calls }));
	if (elapsedSec !== null && elapsedSec >= 1) metaParts.push(`${elapsedSec}s`);

	const headline = preparing
		? t("演前筹备 · {phase}", { phase: shownPhase })
		: t("演前筹备");
	const collapsedDetail =
		!open
			? summary.detail ||
				(memoCount > 0
					? extractThinkingPreview(
							groups.find((g): g is Extract<typeof g, { kind: "text" }> => g.kind === "text")?.seg.text ?? "",
							48,
							false,
						)
					: "")
			: "";

	return (
		<div className={`turn-group-fold rp-prep-fold${preparing ? " is-active" : " is-settled"}${open ? " is-open" : ""}${summary.hasError ? " has-error" : ""}`}>
			<button
				type="button"
				className="turn-group-summary rp-prep-summary"
				aria-expanded={open}
				onClick={() => {
					userToggledRef.current = true;
					setOpen((v) => !v);
				}}
			>
				<span className="turn-group-dot rp-prep-dot" aria-hidden="true">
					{!preparing && !summary.hasError ? "✓" : ""}
				</span>
				<span className={`turn-group-title${preparing ? " turn-group-shimmer" : ""}`}>{headline}</span>
				{collapsedDetail && <span className="turn-group-detail">{collapsedDetail}</span>}
				{metaParts.length > 0 && <span className="turn-group-meta">{metaParts.join(" · ")}</span>}
				<span className="turn-group-chevron" aria-hidden="true">{open ? "▾" : "▸"}</span>
			</button>
			{open && (
				<div className="turn-group-body rp-prep-body">
					{groups.map((g, gi) => {
						const isLastGroup = preparing && gi === groups.length - 1;
						if (g.kind === "text") {
							return (
								<div key={gi} className="rp-prep-memo">
									<TimelineTextBlock text={g.seg.text} plain live={isLastGroup} />
								</div>
							);
						}
						if (g.kind === "choice") {
							return <ChoiceCard key={gi} choice={g.choice} compact />;
						}
						return (
							<div key={gi} className="rp-prep-step-group">
								{g.segs.map((seg, si) => {
									const isLastSeg = isLastGroup && si === g.segs.length - 1;
									if (seg.kind === "thinking") {
										return <ThinkingBlock key={si} text={seg.text} live={isLastSeg} />;
									}
									if (seg.kind === "tool") {
										return <ToolSegment key={si} activities={seg.activities} live={isLastSeg} />;
									}
									return null;
								})}
							</div>
						);
					})}
					{latestPlan && <PlanStepsCard steps={latestPlan} live={preparing} />}
				</div>
			)}
		</div>
	);
}

/**
 * 回合时间线渲染（双轨布局）：
 *
 * - **layout="interleaved"（写作模式与戏外 OOC）**：无论流式态还是定稿重放态，都严格按
 *   发生顺序交替呈现「说明正文块 ↔ 受控过程折叠组」，不塌缩中间播报，过程组完成后自动收成单行语义胶囊；
 * - **layout="prose"（扮演模式与 StoryPane 演前筹备，默认）**：
 *   - 演前筹备期（尚未流式产出 draft=true 正文）：上方敞开以交错流展示「意图剥离/揣测/点将备忘 ↔ 单行查证步骤 ↔ 任务清单」；
 *   - 开演吐正文或定稿态：幕后筹备自动收拢为正文上方一行轻胶囊，下方无缝呈现纯净剧情正文与卡皮肤。
 */
export function TurnTimeline({
	segments,
	skin,
	live,
	plain,
	layout = "prose",
	prepOnly = false,
	messageId,
}: {
	segments: TurnSegment[];
	skin?: SkinProp | null;
	live?: boolean;
	/** Authoring code remains text; it never mounts a live card runtime iframe. */
	plain?: boolean;
	/** interleaved = 写作/助手交错流（定稿不塌缩中间说明）；prose = 扮演双阶段（筹备交错平铺 → 开演自动收拢，默认） */
	layout?: "interleaved" | "prose";
	/** 仅渲染演前筹备胶囊（供 StoryPane 历史章顶回看，跳过已落盘章体的正文段） */
	prepOnly?: boolean;
	messageId?: number;
}) {
	const { prepSegs, proseSegs, hasProse } = useMemo(
		() =>
			layout === "interleaved"
				? { prepSegs: [] as TurnSegment[], proseSegs: [] as Array<{ kind: "text"; text: string; draft?: boolean }>, hasProse: false }
				: splitRoleplayTimeline(segments, { live, prepOnly }),
		[layout, segments, live, prepOnly],
	);

	if (layout === "interleaved") {
		const groups = groupTimelineSegments(segments, { extractChoices: true });
		const latestPlan = extractLatestPlan(segments);
		return (
			<div className="turn-timeline-interleaved">
				{groups.map((g, gi) => {
					const isLastGroup = gi === groups.length - 1;
					if (g.kind === "text") {
						return (
							<div key={gi} className="interleaved-text-block">
								<TimelineTextBlock
									text={g.seg.text}
									plain={plain}
									skin={skin}
									messageId={messageId}
									live={Boolean(live && isLastGroup)}
								/>
							</div>
						);
					}
					if (g.kind === "choice") {
						return <ChoiceCard key={gi} choice={g.choice} compact />;
					}
					return <ProcessGroupFold key={gi} segs={g.segs} active={Boolean(live && isLastGroup)} roleplay={false} />;
				})}
				{latestPlan && <PlanStepsCard steps={latestPlan} live={live} />}
			</div>
		);
	}

	return (
		<>
			{prepSegs.length > 0 && (
				<RoleplayPrepFold
					segs={prepSegs}
					active={Boolean(live)}
					hasProse={hasProse || prepOnly}
					defaultCollapsed={!live || hasProse || prepOnly}
				/>
			)}
			{!prepOnly &&
				proseSegs.map((seg, i) => (
					<TimelineTextBlock
						key={i}
						text={seg.text}
						plain={plain}
						skin={skin}
						messageId={messageId}
						live={Boolean(live && i === proseSegs.length - 1)}
					/>
				))}
		</>
	);
}

/** 原生 edit / write 的回显：像 coding agent 改代码那样按行红绿铺开；write 只列内容行（都是新增） */
function FileChangeView({ change }: { change: NonNullable<WireActivity["change"]> }) {
	const blocks = change.edits
		? change.edits.map((e) => lineDiff(e.old, e.new))
		: [(change.content ?? "").split("\n").map((text) => ({ op: "+" as const, text }))];
	const isWrite = !change.edits;
	return (
		<details className="ta-change" open={!isWrite}>
			<summary>{isWrite ? t("写入整文件 · {n} 字", { n: (change.content ?? "").length }) : t("{n} 处替换", { n: change.edits!.length })}</summary>
			{blocks.map((lines, i) => (
				<pre key={i} className="ta-change-pre">
					{lines.map((l, j) => (
						<span key={j} className={`ta-change-line ${l.op === "+" ? "add" : l.op === "-" ? "del" : "ctx"}`}>{l.op} {l.text}{"\n"}</span>
					))}
				</pre>
			))}
		</details>
	);
}

/** 过程条（收尾态）：整轮步骤收进一个折叠（codex 式过程-成品分离，成品平铺在外） */
export function ActivityBar({ activities }: { activities: WireActivity[] }) {
	const entries = useMemo(() => pairToolActivities(activities), [activities]);
	if (entries.length === 0) return null;
	const steps = entries.filter((e) => e.kind === "call" || e.kind === "note").length;
	return (
		<details className="turn-activity">
			<summary>
				{t("过程")}
				{steps > 0 && t(" · {n} 步", { n: steps })}
			</summary>
			<ul className="tool-steps-list">
				{entries.map((entry, i) => (
					<PairedToolRow key={i} entry={entry} live={false} />
				))}
			</ul>
		</details>
	);
}

/** 戏外中间步骤（正文+活动，折叠区内使用） */
function BackstageStep({ msg }: { msg: ChatMsg }) {
	return (
		<div className="bs-step">
			{msg.thinking && <ThinkingBlock text={msg.thinking} />}
			<RichContent text={msg.text} />
			{msg.activities && msg.activities.length > 0 && <ActivityBar activities={msg.activities} />}
		</div>
	);
}

/**
 * 戏外轮分组（codex 式过程-成品分离，2026-07-10 用户定调）：
 * 同一轮的中间步骤全部折进「过程」，只露最终报告；最终报告本身可折叠——
 * 最新一轮默认展开，翻历史时旧轮默认收起。
 */
export function BackstageGroup({
	msgs,
	fallbackName,
	open,
	avatarUrl,
}: {
	msgs: ChatMsg[];
	fallbackName: string;
	open: boolean;
	avatarUrl?: string | null;
}) {
	const final = msgs[msgs.length - 1];
	const mid = msgs.slice(0, -1);
	const toolCount = msgs.reduce((n, m) => n + (m.activities?.filter((a) => a.kind === "tool_start").length ?? 0), 0);
	const name = final.name || fallbackName;
	return (
		<div className="msg msg-backstage">
			<div className="msg-head">
				<MsgAvatar src={avatarUrl} name={name} kind="char" />
				<span className="msg-name">{name}</span>
				<span className="chip chip-backstage">{t("助手")}</span>
			</div>
			{mid.length > 0 && (
				<details className="turn-activity">
					<summary>
						{t("过程 · 中间步骤 ×{n}", { n: mid.length })}
						{toolCount > 0 && t(" · 工具调用 ×{n}", { n: toolCount })}
					</summary>
					{mid.map((m, i) => (
						<BackstageStep key={i} msg={m} />
					))}
				</details>
			)}
			<details className="bs-final" open={open}>
				<summary>{open ? t("回复") : t("回复：{line}", { line: firstLine(final.text) })}</summary>
				{final.thinking && <ThinkingBlock text={final.thinking} />}
				<RichContent text={final.text} />
				{final.activities && final.activities.length > 0 && <ActivityBar activities={final.activities} />}
			</details>
		</div>
	);
}

const firstLine = (text: string) => {
	const line = text.split("\n").find((l) => l.trim()) ?? "";
	return line.length > 60 ? `${line.slice(0, 60)}…` : line;
};

/** 规范化任意 WireChoice（兼容旧单题 question/options 与新版多题 questions[]） */
function normalizeWireQuestions(choice: WireChoice): AskQuestionItem[] {
	if (Array.isArray(choice.questions) && choice.questions.length > 0) {
		return choice.questions;
	}
	return [
		{
			question: choice.question,
			options: (choice.options ?? []).map((raw) => {
				const trimmed = String(raw ?? "").trim();
				const recRe = /\s*(?:\((?:recommended|推荐)\)|（(?:推荐|recommended)）)\s*$/i;
				const recPre = /^\s*(?:\((?:recommended|推荐)\)|（(?:推荐|recommended)）)\s*/i;
				const recommended = recRe.test(trimmed) || recPre.test(trimmed);
				const label = trimmed.replace(recRe, "").replace(recPre, "").trim() || trimmed;
				return { label, ...(recommended ? { recommended: true } : {}) };
			}),
			...(choice.placeholder ? { placeholder: choice.placeholder } : {}),
		},
	];
}

function summarizeClientAnswers(answers: AskAnswerItem[]): string {
	if (answers.length === 0) return "";
	if (answers.length === 1) {
		const a = answers[0]!;
		const parts = [...a.selected, ...(a.customText?.trim() ? [a.customText.trim()] : [])];
		return parts.join("、");
	}
	return answers
		.map((a, idx) => {
			const parts = [...a.selected, ...(a.customText?.trim() ? [a.customText.trim()] : [])];
			return `${idx + 1}. ${a.question} → ${parts.join("、")}`;
		})
		.join("\n");
}

interface DraftAnswerState {
	selected: string[];
	custom: string;
}

/**
 * 决策选择卡（结构化多题交互，支持 1–4 题、单选/多选、推荐徽标与自由输入）：
 * - live（onReply 传入且未决）：单题单选支持一点即交；多选或多题支持步进切换与全量提交；
 * - 留痕（choice.answer / choice.answers / choice.stopped，或无 onReply）：紧凑只读卡片，保留每一题的拍板结果。
 */
export function ChoiceCard({
	choice,
	onReply,
	compact,
}: {
	choice: WireChoice;
	onReply?: (r: { value?: string; answers?: AskAnswerItem[]; stop?: boolean }) => void;
	compact?: boolean;
}) {
	const questions = useMemo(() => normalizeWireQuestions(choice), [choice]);
	const total = questions.length;
	const isMultiQuestion = total > 1;
	const [activeIdx, setActiveIdx] = useState(0);
	const [drafts, setDrafts] = useState<DraftAnswerState[]>(() =>
		questions.map(() => ({ selected: [], custom: "" })),
	);
	const [submitted, setSubmitted] = useState(false);

	useEffect(() => {
		setSubmitted(false);
		setActiveIdx(0);
		setDrafts(questions.map(() => ({ selected: [], custom: "" })));
	}, [choice.id, choice.answer, choice.stopped, total]);

	const resolved =
		choice.answer !== undefined ||
		(Array.isArray(choice.answers) && choice.answers.length > 0) ||
		choice.stopped === true;
	const live = !!onReply && !resolved && !submitted;

	const sendOnce = (payload: { value?: string; answers?: AskAnswerItem[]; stop?: boolean }) => {
		if (!live) return;
		setSubmitted(true);
		onReply?.(payload);
	};

	const isQuestionAnswered = (idx: number): boolean => {
		const d = drafts[idx];
		if (!d) return false;
		return d.selected.length > 0 || d.custom.trim().length > 0;
	};
	const answeredCount = questions.reduce((acc, _q, idx) => acc + (isQuestionAnswered(idx) ? 1 : 0), 0);

	const submitDrafts = (nextDrafts: DraftAnswerState[]) => {
		const answers: AskAnswerItem[] = questions.map((q, idx) => {
			const d = nextDrafts[idx] ?? { selected: [], custom: "" };
			const customText = d.custom.trim();
			return {
				question: q.question,
				...(q.multiSelect ? { multiSelect: true } : {}),
				selected: d.selected,
				...(customText ? { customText } : {}),
			};
		});
		const value = summarizeClientAnswers(answers);
		if (!value) return;
		sendOnce({ value, answers });
	};

	const safeIdx = Math.min(activeIdx, Math.max(0, total - 1));
	const curQ = questions[safeIdx] ?? questions[0]!;
	const curDraft = drafts[safeIdx] ?? { selected: [], custom: "" };
	const curMulti = curQ.multiSelect === true;

	const updateCurDraft = (updater: (prev: DraftAnswerState) => DraftAnswerState): DraftAnswerState[] => {
		const next = drafts.map((d, i) => (i === safeIdx ? updater(d) : d));
		setDrafts(next);
		return next;
	};

	const handleOptionClick = (label: string) => {
		if (!live) return;
		if (curMulti) {
			updateCurDraft((prev) => ({
				...prev,
				selected: prev.selected.includes(label)
					? prev.selected.filter((x) => x !== label)
					: [...prev.selected, label],
			}));
			return;
		}
		// 单题单选：极速直点即提交（零多余点击）
		if (!isMultiQuestion) {
			const ans: AskAnswerItem = { question: curQ.question, selected: [label] };
			sendOnce({ value: label, answers: [ans] });
			return;
		}
		// 多题中的单选题：记录选项，若还有下一题且下一题未答则顺滑切到下一题
		const next = updateCurDraft(() => ({ selected: [label], custom: "" }));
		if (safeIdx < total - 1) {
			const nextUnanswered = questions.findIndex((_q, i) => i > safeIdx && !(next[i]?.selected.length || next[i]?.custom.trim()));
			if (nextUnanswered >= 0) setActiveIdx(nextUnanswered);
		}
	};

	// -------- 已决只读留痕态（紧凑、完整、亮出每一题的选择） --------
	if (!live) {
		const resolvedAnswers: AskAnswerItem[] =
			Array.isArray(choice.answers) && choice.answers.length > 0
				? choice.answers
				: choice.answer !== undefined
					? [{ question: curQ.question, ...(curQ.multiSelect ? { multiSelect: true } : {}), selected: [choice.answer] }]
					: [];

		return (
			<div className={`choice-card choice-done ${compact ? "choice-compact" : ""}`}>
				<div className="choice-done-head">
					<span className="choice-done-badge">{t("决策留痕")}</span>
					{choice.stopped ? (
						<span className="choice-stopped">{t("已停止本回合")}</span>
					) : resolvedAnswers.length === 0 ? (
						<span className="choice-answered">{t("已应答")}</span>
					) : null}
				</div>
				{choice.stopped ? (
					<div className="choice-done-q">{curQ.question}</div>
				) : (
					<div className="choice-done-list">
						{resolvedAnswers.map((a, idx) => {
							const chips = [...a.selected];
							const custom = a.customText?.trim();
							return (
								<div key={idx} className="choice-done-row">
									<div className="choice-done-q">
										{resolvedAnswers.length > 1 && <span className="choice-done-num">{idx + 1}.</span>}
										<span>{a.question}</span>
										{a.multiSelect && <span className="choice-mode-tag">{t("可多选")}</span>}
									</div>
									<div className="choice-done-picks">
										{chips.map((c, ci) => (
											<span key={ci} className="choice-done-chip">
												<span className="choice-done-check" aria-hidden="true">✓</span>
												{c}
											</span>
										))}
										{custom && (
											<span className="choice-done-chip choice-done-chip-custom">
												{chips.length === 0 && resolvedAnswers.length === 1 && !choice.options.includes(custom)
													? t("你的回答：{answer}", { answer: custom })
													: custom}
											</span>
										)}
										{chips.length === 0 && !custom && (
											<span className="choice-answered">{t("已选择")}</span>
										)}
									</div>
								</div>
							);
						})}
					</div>
				)}
			</div>
		);
	}

	// -------- 实时交互态（单题单选 / 多选 / 多题步进表单） --------
	const canSubmitSingleCustom = !isMultiQuestion && !curMulti && curDraft.custom.trim().length > 0;
	const canSubmitMulti = !isMultiQuestion && curMulti && (curDraft.selected.length > 0 || curDraft.custom.trim().length > 0);
	const canSubmitAll = isMultiQuestion && answeredCount === total;

	return (
		<div className={`choice-card ${isMultiQuestion ? "choice-multi-q" : ""}`}>
			{isMultiQuestion && (
				<div className="choice-stepper">
					<div className="choice-stepper-meta">
						<span className="choice-stepper-count">{t("问题 {cur} / {total}", { cur: safeIdx + 1, total })}</span>
						<span className="choice-stepper-done">{t("已答 {done}/{total}", { done: answeredCount, total })}</span>
					</div>
					<div className="choice-stepper-tabs" role="tablist">
						{questions.map((q, idx) => {
							const done = isQuestionAnswered(idx);
							const active = idx === safeIdx;
							return (
								<button
									key={idx}
									type="button"
									role="tab"
									aria-selected={active}
									className={`choice-step-pill ${active ? "active" : ""} ${done ? "done" : ""}`}
									onClick={() => setActiveIdx(idx)}
									title={q.question}
								>
									{done ? "✓" : idx + 1}
								</button>
							);
						})}
					</div>
				</div>
			)}

			<div className="choice-q-row">
				<div className="choice-q">{curQ.question}</div>
				{curQ.options.length > 0 && (
					<span className={`choice-mode-tag ${curMulti ? "is-multi" : ""}`}>
						{curMulti ? t("可多选") : t("单选")}
					</span>
				)}
			</div>

			{curQ.options.length > 0 && (
				<div className="choice-options">
					{curQ.options.map((opt, i) => {
						const picked = curDraft.selected.includes(opt.label);
						return (
							<button
								key={i}
								type="button"
								className={`choice-opt ${picked ? "picked" : ""} ${curMulti ? "choice-opt-multi" : ""}`}
								onClick={() => handleOptionClick(opt.label)}
							>
								<span className={`choice-idx ${curMulti ? "choice-checkbox" : ""}`}>
									{curMulti ? (picked ? "✓" : "") : i + 1}
								</span>
								<span className="choice-opt-body">
									<span className="choice-opt-head">
										<span className="choice-opt-label">{opt.label}</span>
										{opt.recommended && <span className="choice-rec-tag">{t("推荐")}</span>}
									</span>
									{opt.description && <span className="choice-opt-desc">{opt.description}</span>}
								</span>
							</button>
						);
					})}
				</div>
			)}

			<div className="choice-custom">
				<input
					type="text"
					value={curDraft.custom}
					placeholder={
						curQ.placeholder ??
						(curMulti || isMultiQuestion ? t("其他，或补充说明…") : t("或自己写一个…"))
					}
					onChange={(e) => {
						const val = e.target.value;
						updateCurDraft((prev) => ({
							// 单选题开始自由输入时，清除已勾选的预设选项以免语义冲突
							selected: !curMulti && val.trim() ? [] : prev.selected,
							custom: val,
						}));
					}}
					onKeyDown={(e) => {
						if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
						e.preventDefault();
						if (!isMultiQuestion && !curMulti && curDraft.custom.trim()) {
							const txt = curDraft.custom.trim();
							sendOnce({ value: txt, answers: [{ question: curQ.question, selected: [], customText: txt }] });
						} else if (!isMultiQuestion && curMulti && canSubmitMulti) {
							submitDrafts(drafts);
						} else if (isMultiQuestion) {
							if (safeIdx < total - 1) setActiveIdx(safeIdx + 1);
							else if (canSubmitAll) submitDrafts(drafts);
						}
					}}
				/>
				{!isMultiQuestion && !curMulti && (
					<>
						<button
							type="button"
							className="choice-send"
							disabled={!canSubmitSingleCustom}
							onClick={() => {
								const txt = curDraft.custom.trim();
								if (txt) sendOnce({ value: txt, answers: [{ question: curQ.question, selected: [], customText: txt }] });
							}}
						>
							{t("提交")}
						</button>
						<button
							type="button"
							className="choice-stop"
							onClick={() => sendOnce({ stop: true })}
							title={t("停止本回合，收回主导权")}
						>
							{t("停止")}
						</button>
					</>
				)}
			</div>

			{(curMulti || isMultiQuestion) && (
				<div className="choice-footer">
					<div className="choice-footer-left">
						{isMultiQuestion && safeIdx > 0 && (
							<button type="button" className="choice-nav-btn" onClick={() => setActiveIdx(safeIdx - 1)}>
								{t("上一题")}
							</button>
						)}
						{curMulti && curDraft.selected.length > 0 && (
							<span className="choice-picked-count">{t("已选择 {n} 项", { n: curDraft.selected.length })}</span>
						)}
					</div>
					<div className="choice-footer-right">
						<button
							type="button"
							className="choice-stop"
							onClick={() => sendOnce({ stop: true })}
							title={t("停止本回合，收回主导权")}
						>
							{t("停止")}
						</button>
						{isMultiQuestion && safeIdx < total - 1 && (
							<button type="button" className="choice-nav-btn choice-nav-next" onClick={() => setActiveIdx(safeIdx + 1)}>
								{t("下一题")}
							</button>
						)}
						{isMultiQuestion ? (
							<button
								type="button"
								className="choice-send"
								disabled={!canSubmitAll}
								onClick={() => submitDrafts(drafts)}
							>
								{t("提交全部（{done}/{total}）", { done: answeredCount, total })}
							</button>
						) : (
							<button
								type="button"
								className="choice-send"
								disabled={!canSubmitMulti}
								onClick={() => submitDrafts(drafts)}
							>
								{t("提交回答")}
							</button>
						)}
					</div>
				</div>
			)}
		</div>
	);
}

/** 消息头像：有图用图，否则字首圆形 */
export function MsgAvatar({
	src,
	name,
	kind = "char",
}: {
	src?: string | null;
	name: string;
	kind?: "user" | "char";
}) {
	const letter = (name || "？").trim().slice(0, 1) || "？";
	if (src) {
		return (
			<span className={`msg-avatar msg-avatar-${kind} has-img`} aria-hidden="true">
				<img src={src} alt="" />
			</span>
		);
	}
	return (
		<span className={`msg-avatar msg-avatar-${kind}`} aria-hidden="true">
			{letter}
		</span>
	);
}

export interface BubbleEditState {
	draft: string;
	/** 用户改稿后点「重新生成」；agent 改稿后点「重新生成」= 采用改写 / 再生成 */
	onChange: (v: string) => void;
	onCancel: () => void;
	onSubmit: () => void;
	/** 提交按钮文案旁注 */
	submitLabel?: string;
}

/** ST 式回复变体：左右箭头；在末条点右 = 再生成（保留旧变体） */
export interface BubbleSwipe {
	index: number;
	total: number;
	onPrev: () => void;
	onNext: () => void;
}

export interface BubbleProps {
	msg: ChatMsg;
	floor?: number;
	fallbackName: string;
	/** 角色卡立绘 / 用户身份头像 URL */
	avatarUrl?: string | null;
	/** 尾部操作 */
	onReroll?: () => void;
	onEdit?: () => void;
	/** 回退到本条之前（含本条之后的剧情） */
	onRewind?: () => void;
	/** 删除本轮 / 删除最后角色回复 */
	onDelete?: () => void;
	onCopy?: (text: string) => void;
	/** 在当前剧情点存档（世界线钉） */
	onStore?: () => void;
	/** 为这段正文文生音 */
	onTts?: (text: string) => void;
	ttsBusy?: boolean;
	/** 开场白切换（仅会话未开聊时） */
	greetingSwitch?: { index: number; total: number; onPrev: () => void; onNext: () => void };
	/** 角色回复变体（ST 箭头；与 greetingSwitch 可同时存在于不同消息） */
	swipe?: BubbleSwipe;
	/** 本条正处于编辑：正文区变输入框，下方「放弃 / 重新生成」 */
	edit?: BubbleEditState;
	/** 一档卡皮肤（显示层；缺省 null=与旧行为一致） */
	skin?: SkinProp | null;
	/** agent 模式：检查点卡片点击 → 默认跳到刚写的章节正文；点「看改动」进历史 Diff */
	onChapter?: (checkpointId: string, preferredFile?: string, openHistory?: boolean) => void;
	/** 讨论/独立会话气泡标题覆写（缺省按 mode 显示写作/工作） */
	authorName?: string;
}

export const Bubble = memo(function Bubble({
	msg,
	floor,
	fallbackName,
	avatarUrl,
	authorName,
	onReroll,
	onEdit,
	onRewind,
	onDelete,
	onCopy,
	onStore,
	onTts,
	ttsBusy,
	greetingSwitch,
	swipe,
	edit,
	skin,
	onChapter,
}: BubbleProps) {
	// 整楼界面判定在顶部 memo：仅当正文/皮肤/编辑态变化时计算，避免输入框每次击键全列表重跑皮肤正则
	const isNarrativeLike = msg.channel === "narrative" || msg.channel === "greeting";
	const stage = useMemo(() => {
		if (!isNarrativeLike || edit) return false;
		const skinned =
			skin && skin.rules.length > 0 && !alreadyDisplayHtml(msg.text)
				? applySkinKeepingBody(msg.text, skin.rules, skin)
				: msg.text;
		return isFullInterface(skinned);
	}, [isNarrativeLike, edit, msg.text, skin]);
	if (msg.channel === "info") {
		return <div className="info-line">{msg.text}</div>;
	}
	if (msg.channel === "chapter") {
		// agent 模式：一轮的稿子改动（检查点）留痕成一张内联卡片：主点击直跳最新改动章节正文，右侧可看 Diff
		const c = msg.checkpoint;
		const ch = c?.changed;
		const firstStoryFile = ch
			? [...ch.added, ...ch.modified, ...ch.renamed.map(([, to]) => to)].find((n) => n.endsWith(".md"))
			: undefined;
		const parts = ch ? [
			...ch.added.map((n) => t("新增 {name}", { name: n })), ...ch.modified.map((n) => t("修改 {name}", { name: n })),
			...ch.renamed.map(([a, b]) => t("改名 {from}→{to}", { from: a, to: b })), ...ch.removed.map((n) => t("删除 {name}", { name: n })),
		] : [];
		return (
			<div className="chapter-card-row" style={{ display: "inline-flex", alignItems: "center", gap: 6, maxWidth: "100%" }}>
				<button
					type="button"
					className={`chapter-card ${c?.author === "user" ? "chapter-card-edit" : ""}`}
					onClick={() => c && onChapter?.(c.id, firstStoryFile, !firstStoryFile)}
					disabled={!onChapter}
					title={firstStoryFile ? t("点击直接阅读「{name}」正文", { name: firstStoryFile }) : t("点击查看版本改动")}
				>
					<span className="chapter-card-kind">{c?.restoredFrom ? t("恢复") : c?.author === "user" ? t("手改") : t("改稿")}</span>
					<span className="chapter-card-text">{parts.join(t("、")) || msg.text}</span>
				</button>
				{firstStoryFile && onChapter && c && (
					<button
						type="button"
						className="act"
						onClick={() => onChapter(c.id, firstStoryFile, true)}
						title={t("在历史中对比本次改动 Diff")}
					>
						{t("看改动")}
					</button>
				)}
			</div>
		);
	}
	if (msg.channel === "compaction") {
		// 压缩记录：一次压缩的留痕（压了什么、摘要全文可展开）。
		// 摘要原本只落在会话树的自定义条目里，界面看不见——用户报「压完那份摘要我看不见」。
		const c = msg.compaction;
		if (!c) return null;
		const n = (v: number | undefined) => (typeof v === "number" ? v.toLocaleString() : "—");
		const what =
			c.kind === "discussion"
				? t("{turns} 轮 · {chars} 字 → 摘要 {summary} 字", { turns: n(c.turns), chars: n(c.chars), summary: c.summary.length.toLocaleString() })
				: t("{turns} 章 · {chars} 字 → 摘要 {summary} 字", { turns: n(c.covered ?? c.turns), chars: n(c.chars), summary: c.summary.length.toLocaleString() });
		return (
			<details className="compaction-card">
				<summary>
					<span className="compaction-card-kind">{c.kind === "discussion" ? t("讨论") : t("前情提要")}</span>
					<span className="compaction-card-text">{what}</span>
				</summary>
				<pre className="compaction-card-body">{c.summary}</pre>
			</details>
		);
	}
	if (msg.channel === "choice") {
		// 留痕的决策选择卡（重放）：置灰只读，标注结果（D10：岔路口是剧情资产）
		return msg.choice ? <ChoiceCard choice={msg.choice} /> : null;
	}
	if (msg.channel === "image") {
		// 插图（agent 经 show_image 交付）：舞台美术，与正文明确区隔（D10 合规：元信息层）
		return (
			<figure className="msg-image">
				<ZoomImg src={msg.src ?? ""} alt={msg.text || t("插图")} />
				{msg.text && <figcaption>{msg.text}</figcaption>}
			</figure>
		);
	}
	if (msg.channel === "audio") {
		// 音频（show_audio / tts / 气泡配音）：元交付，可播放
		return (
			<figure className="msg-audio">
				<audio controls preload="metadata" src={msg.src ?? ""}>
					{t("你的浏览器不支持音频播放")}
				</audio>
				{msg.text && <figcaption>{msg.text}</figcaption>}
			</figure>
		);
	}
	if (msg.channel === "video") {
		// 视频（show_video）：舞台美术，与正文区隔（D10）
		return (
			<figure className="msg-video">
				<video controls preload="metadata" playsInline src={msg.src ?? ""}>
					{t("你的浏览器不支持视频播放")}
				</video>
				{msg.text && <figcaption>{msg.text}</figcaption>}
			</figure>
		);
	}
	if (msg.channel === "html") {
		// 对话流 HTML 底座（show_html）：agent 调试通道，保持非 seamless
		if (!msg.html?.trim()) return null;
		return <HtmlFrame html={msg.html} title={msg.text} scripts={msg.scripts === true} />;
	}
	if (msg.channel === "authoring") {
		const hasActions = !!(onReroll || onEdit || onRewind || onDelete || onCopy || onStore);
		const authorLabel = authorName || (msg.mode === "agent" ? t("写作") : t("工作"));
		return (
			<div className="msg msg-authoring" data-floor={floor !== undefined ? String(floor) : undefined}>
				<div className="msg-head">
					<MsgAvatar src={avatarUrl} name={fallbackName || authorLabel} kind="char" />
					<span className="msg-name msg-name-char">{authorLabel}</span>
					{msg.unfinished && <span className="chip chip-unfinished">{t("已停止")}</span>}
					{floor !== undefined && <span className="floor">#{floor}</span>}
				</div>
				{msg.segments?.length || msg.timeline?.length ? (
					<TurnTimeline segments={msg.segments ?? msg.timeline!} plain layout="interleaved" />
				) : (
					<>
						{msg.thinking && <ThinkingBlock text={msg.thinking} />}
						<Paragraphs text={msg.text} />
					</>
				)}
				{hasActions && (
					<div className="msg-actions">
						{onReroll && (
							<button className="act" onClick={onReroll} title={t("重新生成本轮回复")}>
								<IconRefresh size={13} /> {t("重试")}
							</button>
						)}
						{onRewind && (
							<button className="act" onClick={onRewind} title={t("文件和讨论一起回退到该轮之前")}>
								<IconUndo size={13} /> {t("回退")}
							</button>
						)}
						{onStore && (
							<button className="act" onClick={onStore} title={t("保存当前检查点快照")}>
								<IconPin size={13} /> {t("存档")}
							</button>
						)}
						{onDelete && (
							<button className="act" onClick={onDelete} title={t("删除本轮讨论回复")}>
								<IconTrash size={13} /> {t("删除")}
							</button>
						)}
						{onCopy && (
							<button className="act" onClick={() => onCopy(msg.text)} title={t("复制正文")}>
								<IconCopy size={13} /> {t("复制")}
							</button>
						)}
					</div>
				)}
			</div>
		);
	}
	if (msg.channel === "backstage") {
		// 戏外回复（OOC 协作 / 助手答疑）：有时间线时直接走写作同款交错流，零角色卡皮肤
		const name = msg.name || fallbackName;
		const bsTimeline = msg.segments?.length ? msg.segments : msg.timeline?.length ? msg.timeline : null;
		return (
			<div className="msg msg-backstage">
				<div className="msg-head">
					<MsgAvatar src={avatarUrl} name={name} kind="char" />
					<span className="msg-name">{name}</span>
					<span className="chip chip-backstage">{t("助手")}</span>
				</div>
				{bsTimeline ? (
					<TurnTimeline segments={bsTimeline} plain layout="interleaved" />
				) : (
					<>
						{msg.thinking && <ThinkingBlock text={msg.thinking} />}
						<Paragraphs text={msg.text} />
						{msg.activities && msg.activities.length > 0 && <ActivityBar activities={msg.activities} />}
					</>
				)}
			</div>
		);
	}
	if (msg.channel === "import") {
		return (
			<details className="import-block">
				<summary>{t("导入的聊天记录（点开查看）")}</summary>
				<RichContent text={msg.text} skin={skin} />
			</details>
		);
	}
	const isUser = msg.channel === "user";
	// 用户消息尾行的附件（附件随消息模型）：图片直接进对话显示，文件显示名+类型
	const { body, attachments } = isUser ? splitAttachments(msg.text) : { body: msg.text, attachments: [] };
	const name = msg.name || fallbackName;
	const editing = !!edit;
	/**
	 * 回合时间线：agent 回复才有（用户消息无过程），编辑态退回纯文本框。
	 * 有多于一段时才按时间线渲染——单段正文走旧路径可保留整楼界面判定。
	 */
	const timeline = !isUser && !editing && msg.segments && msg.segments.length > 1 ? msg.segments : null;
	const msgIndex = floor !== undefined ? floor - 1 : undefined;
	return (
		<div
			className={`msg mes ${isUser ? "msg-user" : "msg-char"} ${isUser && msg.backstage ? "msg-user-backstage" : ""} ${editing ? "msg-editing" : ""} ${stage ? "msg-stage" : ""}`}
			data-floor={floor !== undefined ? String(floor) : undefined}
			data-mesid={msgIndex !== undefined ? String(msgIndex) : undefined}
			data-message-id={msgIndex}
			{...(msgIndex !== undefined ? ({ mesid: String(msgIndex) } as Record<string, string>) : {})}
		>
			{/* 导演备注（PLAN-DIRECTOR-NOTE）：本条回复生成时随行的戏外指示——只作显示，
			   渲染成用户气泡下的小气泡；模型看不见，切变体时跟着变（记录在变体上）。 */}
			{!isUser && !editing && msg.notes && msg.notes.length > 0 && (
				<div className="msg-notes">
					{msg.notes.map((n, i) => (
						<div key={i} className="msg-note" title={t("备注：生成这一拍时随行的戏外指示，不进入剧情历史")}>
							<IconPencil size={11} />
							<span className="msg-note-text">{n}</span>
						</div>
					))}
				</div>
			)}
			{!stage && (
				<div className="msg-head">
					<MsgAvatar src={avatarUrl} name={name} kind={isUser ? "user" : "char"} />
					<span className={`msg-name ${isUser ? "" : "msg-name-char"}`}>{name}</span>
					{msg.mode === "authoring" && <span className="chip">{t("工作")}</span>}
					{msg.channel === "greeting" && <span className="chip">{t("开场白")}</span>}
					{!isUser && msg.unfinished && (
						<span className="chip chip-unfinished" title={t("生成被中断；发送「继续」可接着写")}>
							{t("未完成")}
						</span>
					)}
					{editing && <span className="chip chip-edit">{t("编辑中")}</span>}
					{floor !== undefined && <span className="floor">#{floor}</span>}
				</div>
			)}
			{/* 有时间线时思考内联在时间线里（按发生顺序）；旧消息才走顶部固定块 */}
			{!timeline && msg.thinking && !editing && (
				<ThinkingBlock text={msg.thinking} defaultOpen={msg.unfinished === true} />
			)}
			{editing ? (
				<div className="msg-edit-box">
					<textarea
						className="msg-edit-ta"
						value={edit.draft}
						onChange={(e) => edit.onChange(e.target.value)}
						rows={Math.min(16, Math.max(4, edit.draft.split("\n").length + 1))}
						autoFocus
						onKeyDown={(e) => {
							if (e.key === "Escape") {
								e.preventDefault();
								edit.onCancel();
							}
						}}
					/>
					<div className="msg-edit-actions">
						<button type="button" className="drawer-btn" onClick={edit.onCancel}>
							{t("放弃")}
						</button>
						<button
							type="button"
							className="drawer-btn save-btn"
							disabled={!edit.draft.trim()}
							onClick={edit.onSubmit}
							title={edit.submitLabel ?? t("确认修改")}
						>
							{edit.submitLabel ?? (isUser ? t("重新生成") : t("保存修改"))}
						</button>
					</div>
				</div>
			) : (
				<>
					{/* 时间线态：思考/工具/正文按发生顺序依次上屏（codex 式）。
					    附件仍取自正文尾行，故正文用时间线渲染、附件另挂。 */}
					<div className="mes_text">
						{timeline ? (
							<TurnTimeline segments={timeline} skin={skin} messageId={msgIndex} />
						) : (
							body && (isUser ? <Paragraphs text={body} /> : <RichContent text={body} skin={skin} messageId={msgIndex} />)
						)}
					</div>
					{attachments.length > 0 && (
						<div className="msg-attach">
							{attachments.map((a) =>
								a.image ? (
									<span key={a.file} className="msg-attach-img">
										<ZoomImg src={attachmentUrl(a)} alt={a.label} title={a.file} />
									</span>
								) : (
									a.directory || !attachmentUrl(a) ? (
										<span key={a.file} className="file-chip" title={a.file}>
											<span className="file-ext">{a.directory ? "DIR" : (a.name.split(".").pop() ?? "?").toUpperCase()}</span>
											{a.label}
										</span>
									) : <a key={a.file} href={attachmentUrl(a)} target="_blank" rel="noreferrer" className="file-chip" title={a.file}>
										<span className="file-ext">{(a.name.split(".").pop() ?? "?").toUpperCase()}</span>
										{a.label}
									</a>
								),
							)}
						</div>
					)}
					{/* 时间线态的工具步骤已内联在各自发生位置，不再末端重挂一份 */}
					{!timeline && msg.activities && msg.activities.length > 0 && <ActivityBar activities={msg.activities} />}
					{(onReroll || onEdit || onRewind || onDelete || onCopy || onStore || onTts || greetingSwitch || swipe) && (
						<div className="msg-actions">
							{/* 开场白快速切换：不进详情页 */}
							{greetingSwitch && (
								<span className="msg-variant-switch msg-greeting-switch" title={t("切换备选开场白（无需打开角色卡详情）")}>
									<button
										type="button"
										className="msg-variant-btn"
										onClick={greetingSwitch.onPrev}
										disabled={greetingSwitch.total <= 1}
										aria-label={t("上一条开场白")}
									>
										<IconChevronLeft size={16} />
									</button>
									<span className="msg-variant-idx">
										{t("开场 {i}/{n}", { i: greetingSwitch.index + 1, n: greetingSwitch.total })}
									</span>
									<button
										type="button"
										className="msg-variant-btn"
										onClick={greetingSwitch.onNext}
										disabled={greetingSwitch.total <= 1}
										aria-label={t("下一条开场白")}
									>
										<IconChevronRight size={16} />
									</button>
								</span>
							)}
							{/* ST 式回复变体：‹ n/m ›；末条点右 = 再生成，旧变体保留，仅当前进上下文，不写世界线 */}
							{swipe && (
								<span className="msg-variant-switch msg-swipe-switch" title={t("回复变体：仅当前选中进入模型；点右在末条时再生成")}>
									<button
										type="button"
										className="msg-variant-btn"
										onClick={swipe.onPrev}
										disabled={swipe.total > 0 && swipe.index <= 0}
										aria-label={t("上一条变体")}
									>
										<IconChevronLeft size={16} />
									</button>
									<span className="msg-variant-idx">
										{swipe.total > 0 ? `${swipe.index + 1}/${swipe.total}` : "1/1"}
									</span>
									<button
										type="button"
										className="msg-variant-btn msg-variant-btn-gen"
										onClick={swipe.onNext}
										aria-label={
											swipe.total === 0 || swipe.index >= swipe.total - 1
												? t("生成新变体")
												: t("下一条变体")
										}
										title={
											swipe.total === 0 || swipe.index >= swipe.total - 1
												? t("生成新回复（原回复保留为变体）")
												: t("下一条变体")
										}
									>
										<IconChevronRight size={16} />
									</button>
								</span>
							)}
							{onRewind && (
								<button className="act" onClick={onRewind} title={t("回退到此条之前（之后的剧情进会话树旁支）")}>
									<IconUndo size={13} /> {t("回退")}
								</button>
							)}
							{onReroll && (
								<button className="act" onClick={onReroll} title={t("再生成一条变体（原回复保留；等同末条点右箭头）")}>
									<IconRedo size={13} /> {t("生成")}
								</button>
							)}
							{onEdit && (
								<button className="act" onClick={onEdit} title={t("在本条内修改文案")}>
									<IconEdit size={13} /> {t("修改")}
								</button>
							)}
							{onDelete && (
								<button className="act" onClick={onDelete} title={t("删除本轮或最后角色回复")}>
									<IconTrash size={13} /> {t("删除")}
								</button>
							)}
							{onCopy && (
								<button className="act" onClick={() => onCopy(msg.text)} title={t("复制正文")}>
									<IconCopy size={13} /> {t("复制")}
								</button>
							)}
							{onStore && (
								<button className="act" onClick={onStore} title={t("在当前剧情点存档（世界线节点）")}>
									<IconPin size={13} /> {t("存档")}
								</button>
							)}
							{onTts && (
								<button
									className="act"
									disabled={ttsBusy || !msg.text.trim()}
									onClick={() => onTts(msg.text)}
									title={t("文生音：为这段正文生成语音并显示播放器")}
								>
									<IconSpeaker size={13} /> {ttsBusy ? t("配音中…") : t("配音")}
								</button>
							)}
						</div>
					)}
				</>
			)}
		</div>
	);
});
