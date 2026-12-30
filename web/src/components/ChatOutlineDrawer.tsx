/**
 * 对话楼层目录与离线多格式导出抽屉（GitHub Issue #24）。
 * 支持按楼层浏览与检索当前对话、一键跳转高亮对应气泡，以及导出带目录的单文件离线 HTML / TXT / MD / 项目 ZIP。
 */
import { useMemo, useState } from "react";

import { t } from "../i18n/index.ts";
import { IconClose, IconDownload, IconList, IconSearch } from "./icons.tsx";

export interface ChatOutlineFloor {
	floor: number;
	role: "user" | "assistant";
	speaker: string;
	preview: string;
	chars: number;
}

function stripPreviewText(raw: string, maxLen = 44): string {
	const cleaned = raw
		.replace(/（附件：[^\n）]+）\s*$/g, "")
		.replace(/<!--[\s\S]*?--!?>/g, "")
		.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/[#>*_`~[\]]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return "…";
	return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export function extractOutlineFloors(
	blocks: Array<{ kind: string; floor?: number; msg?: { channel?: string; role?: string; name?: string; text?: string; backstage?: boolean } }>,
	charName: string,
	userName: string,
): ChatOutlineFloor[] {
	const out: ChatOutlineFloor[] = [];
	for (const b of blocks) {
		if (b.kind !== "one" || !b.msg || b.floor === undefined) continue;
		const m = b.msg;
		if (m.backstage) continue;
		if (m.channel !== "user" && m.channel !== "narrative" && m.channel !== "greeting" && m.channel !== "authoring") continue;
		const isUser = m.channel === "user";
		const text = (m.text ?? "").trim();
		if (!text) continue;
		out.push({
			floor: b.floor,
			role: isUser ? "user" : "assistant",
			speaker: m.name?.trim() || (isUser ? userName || t("你") : charName || "AI"),
			preview: stripPreviewText(text),
			chars: text.length,
		});
	}
	return out;
}

export function ChatOutlineDrawer({
	floors,
	workspaceId,
	chatId,
	onJump,
	onClose,
}: {
	floors: ChatOutlineFloor[];
	workspaceId?: string | null;
	chatId?: string | null;
	onJump: (floor: number) => void;
	onClose: () => void;
}) {
	const [query, setQuery] = useState("");
	const [roleFilter, setRoleFilter] = useState<"all" | "assistant" | "user">("all");
	const [activeFloor, setActiveFloor] = useState<number | null>(null);

	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		return floors.filter((f) => {
			if (roleFilter !== "all" && f.role !== roleFilter) return false;
			if (!q) return true;
			return `#${f.floor}`.includes(q) || f.speaker.toLowerCase().includes(q) || f.preview.toLowerCase().includes(q);
		});
	}, [floors, query, roleFilter]);

	const triggerDownload = (url: string) => {
		const a = document.createElement("a");
		a.href = url;
		a.download = "";
		document.body.appendChild(a);
		a.click();
		a.remove();
	};

	return (
		<>
			<div className="chat-toc-backdrop" onClick={onClose} aria-hidden="true" />
			<aside className="chat-toc-drawer" aria-label={t("对话目录")}>
			<div className="chat-toc-head">
				<span className="chat-toc-head-title">
					<IconList size={14} />
					<span>{t("对话目录")}</span>
					<span className="story-toc-count">{floors.length}</span>
				</span>
				<button type="button" className="story-icon-btn" onClick={onClose} title={t("收起目录")} aria-label={t("收起目录")}>
					<IconClose size={14} />
				</button>
			</div>

			{/* 离线导出栏置顶在筛选上方，彻底避开舞台右下角悬浮球遮挡 */}
			<div className="chat-toc-top-export">
				<div className="chat-toc-foot-label">
					<IconDownload size={12} />
					<span>{t("离线导出当前对话")}</span>
				</div>
				<div className="chat-toc-export-row">
					<button
						type="button"
						className="rc-btn rc-btn-primary chat-toc-exp-btn"
						disabled={floors.length === 0}
						title={t("导出为带目录与深浅色阅读器的单文件 HTML（离线可直接打开）")}
						onClick={() => triggerDownload("/api/session/export?format=html")}
					>
						{t("离线 HTML")}
					</button>
					<button
						type="button"
						className="rc-btn chat-toc-exp-btn"
						disabled={floors.length === 0}
						title={t("导出为干净纯文本 TXT")}
						onClick={() => triggerDownload("/api/session/export?format=txt")}
					>
						TXT
					</button>
					<button
						type="button"
						className="rc-btn chat-toc-exp-btn"
						disabled={floors.length === 0}
						title={t("导出为带目录锚点的 Markdown")}
						onClick={() => triggerDownload("/api/session/export?format=md")}
					>
						MD
					</button>
					{(workspaceId || chatId) && (
						<button
							type="button"
							className="rc-btn chat-toc-exp-btn"
							title={workspaceId ? t("导出工作区迁移包 (.liyuan-ws.zip)") : t("导出整个对话项目归档 (.zip)")}
							onClick={() => {
								if (workspaceId) triggerDownload(`/api/workspaces/export?workspaceId=${encodeURIComponent(workspaceId)}`);
								else if (chatId) triggerDownload(`/api/chats/export?chatId=${encodeURIComponent(chatId)}`);
							}}
						>
							ZIP
						</button>
					)}
				</div>
			</div>

			<div className="chat-toc-filters">
				<div className="story-seg" role="tablist">
					<button
						type="button"
						className={`story-seg-btn ${roleFilter === "all" ? "active" : ""}`}
						onClick={() => setRoleFilter("all")}
					>
						{t("全部")}
					</button>
					<button
						type="button"
						className={`story-seg-btn ${roleFilter === "assistant" ? "active" : ""}`}
						onClick={() => setRoleFilter("assistant")}
					>
						{t("角色")}
					</button>
					<button
						type="button"
						className={`story-seg-btn ${roleFilter === "user" ? "active" : ""}`}
						onClick={() => setRoleFilter("user")}
					>
						{t("我")}
					</button>
				</div>
				<div className="story-toc-search">
					<IconSearch size={12} />
					<input
						type="search"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("搜索楼层或内容…")}
					/>
				</div>
			</div>

			<div className="chat-toc-list">
				{filtered.length === 0 ? (
					<div className="story-toc-empty">{floors.length === 0 ? t("当前会话还没有消息楼层") : t("无匹配楼层")}</div>
				) : (
					filtered.map((f) => (
						<button
							key={f.floor}
							type="button"
							className={`chat-toc-item ${f.role === "user" ? "is-user" : "is-char"} ${activeFloor === f.floor ? "active" : ""}`}
							onClick={() => {
								setActiveFloor(f.floor);
								onJump(f.floor);
							}}
						>
							<div className="chat-toc-item-top">
								<span className="chat-toc-floor">#{f.floor}</span>
								<span className="chat-toc-speaker">{f.speaker}</span>
								<span className="chat-toc-chars">{t("{n} 字", { n: f.chars })}</span>
							</div>
							<div className="chat-toc-preview">{f.preview}</div>
						</button>
					))
				)}
			</div>
		</aside>
		</>
	);
}
