/**
 * 小说章节一键拼接多格式导出 & 扮演对话离线目录导出（纯函数模块，供 CLI / REST / 单测同源调用）。
 *
 * 支持：
 * 1. 写作（小说）模式导出：txt（纯文本清洗拼接）、md（Markdown 拼接）、html（带可折叠目录与阅读排版控制的单文件离线阅读器）、zip（分章原稿 + 全文拼接 txt）。
 * 2. 扮演模式对话导出（Issue #24）：html（带楼层目录与搜索的单文件离线对话阅读器）、txt（小说体剧本归档）、md（带目录锚点的 Markdown 归档）。
 */

import type { DisplayRule } from "./cardfront.ts";
import { findFencedHtmlBlock } from "./htmlMarkup.ts";
import { getUiLocale } from "./i18n/index.ts";
import { compileDisplayRuleRegex, isBlockFrontendRule } from "./stage/card-front-addon.ts";
import { chapterTitle } from "./stage/story-history.ts";
import { buildZipBuffer } from "./ziplite.ts";

export type NovelExportFormat = "txt" | "md" | "html" | "zip";
export type ChatExportFormat = "html" | "txt" | "md";

export interface NovelChapterInput {
	/** 磁盘文件名（如 001-初雪.md） */
	name: string;
	/** 展示章名（缺省由 chapterTitle(name) 推导） */
	title?: string;
	/** 原始 Markdown 文本 */
	text: string;
	/** 经过皮肤处理后的展示文本（可选；缺省用 text） */
	display?: string;
	/** 修改时间戳（可选） */
	mtime?: number;
}

export interface ExportArtifact {
	format: string;
	mime: string;
	ext: string;
	fileName: string;
	data: Buffer;
}

export interface ChatTurnInput {
	/** 楼层号（从 1 开始，或 0 表示开场白） */
	floor: number;
	role: "user" | "assistant";
	speaker: string;
	text: string;
	timestamp?: number;
}

/** 将外部导入的任意文件名（如 .txt / .md）规范化为合法的 正文/*.md 章文件名 */
export function normalizeChapterFileName(rawName: string, indexPrefix?: number): string {
	const base = rawName
		.trim()
		.replace(/^.*[\\/]/, "")
		.replace(/\.(?:txt|md|markdown)$/i, "")
		.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
		.replace(/^\.+/, "")
		.trim();
	const safeStem = base || "未命名章节";
	const hasOrder = /^\d{1,4}[\-_. ]/.test(safeStem);
	const stem = indexPrefix !== undefined && !hasOrder
		? `${String(indexPrefix).padStart(3, "0")}-${safeStem}`
		: safeStem;
	return `${stem}.md`;
}

/** 安全清洗下载文件名 */
export function sanitizeExportBaseName(raw: string, fallback = "liyuan-export"): string {
	const cleaned = raw
		.trim()
		.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
		.replace(/\s+/g, " ")
		.replace(/^\.+|\.+$/g, "")
		.trim();
	return cleaned || fallback;
}

function escapeHtml(raw: string): string {
	return raw
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * 导出小说前剥离角色卡前端展示块与隐藏注释，保证导出稿为 100% 纯净小说正文（绝不改动磁盘 story/*.md）：
 * 1) 若提供当前卡显示正则，先按数据驱动移除正文内命中块级前端正则的状态栏/选项框/卡片原文；
 * 2) 移除 HTML 注释（兼容 HTML5 `--!>`）、`<style>`/`<script>`、围栏/裸整页 HTML 与 `<details>` 折叠状态块。
 */
export function stripCardFrontendForExport(
	src: string,
	opts?: {
		displayRules?: ReadonlyArray<DisplayRule>;
		macros?: { charName: string; userName: string };
	},
): string {
	let text = src.replace(/\r\n/g, "\n");
	if (opts?.displayRules?.length) {
		const macros = opts.macros ?? { charName: "", userName: "" };
		for (const rule of opts.displayRules) {
			if (!isBlockFrontendRule(rule)) continue;
			const baseRe = compileDisplayRuleRegex(rule, macros);
			if (!baseRe) continue;
			try {
				const globalRe = new RegExp(baseRe.source, baseRe.flags.includes("g") ? baseRe.flags : `${baseRe.flags}g`);
				text = text.replace(globalRe, "");
			} catch {
				/* 单条坏正则跳过 */
			}
		}
	}
	// 移除围栏 HTML 文档块（与展示层共用 findFencedHtmlBlock）
	for (let pass = 0; pass < 128; pass++) {
		const hit = findFencedHtmlBlock(text);
		if (!hit) break;
		text = `${text.slice(0, hit.start)}\n${text.slice(hit.end)}`;
	}
	// 移除裸整页 HTML 文档及省壳 <head>/<body>
	text = text.replace(/<!doctype\s+html[\s\S]*?<\/html\s*>/gi, "");
	text = text.replace(/<html[\s>][\s\S]*?<\/html\s*>/gi, "");
	text = text.replace(/<head[\s>][\s\S]*?<\/head\s*>/gi, "");
	text = text.replace(/<body[\s>][\s\S]*?<\/body\s*>/gi, "");
	// 移除 HTML 注释（含 --!>）与 <style>/<script>
	text = text.replace(/<!--[\s\S]*?--!?>/g, "");
	text = text.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
	// 移除顶层成对 <details>...</details>（游标前进：遇到单个未闭合块跳过继续扫，不漏后续合法块）
	text = stripPairedBlockTag(text, /<details\b[^>]*>/gi, /<details\b[^>]*>|<\/details\s*>/gi);
	// 移除独立占行且带内联 style= 的块级状态栏 <div>...</div>（不误删正文行内普通 <div class=...> 批注）
	text = stripPairedBlockTag(
		text,
		/(?:^|\n)[ \t]*<div\b[^>]*\bstyle\s*=/gi,
		/<div\b[^>]*>|<\/div\s*>/gi,
	);
	return text.replace(/\n{3,}/g, "\n\n").trim();
}

function stripPairedBlockTag(src: string, startRe: RegExp, tokenRe: RegExp): string {
	let out = "";
	let cursor = 0;
	for (let guard = 0; guard < 256; guard++) {
		startRe.lastIndex = cursor;
		const start = startRe.exec(src);
		if (!start) {
			out += src.slice(cursor);
			break;
		}
		const openEnd = src.indexOf(">", start.index);
		if (openEnd < 0) {
			out += src.slice(cursor);
			break;
		}
		tokenRe.lastIndex = openEnd + 1;
		let depth = 1;
		let end = -1;
		let tk: RegExpExecArray | null;
		while ((tk = tokenRe.exec(src))) {
			if (tk[0].toLowerCase().startsWith("</")) {
				depth--;
				if (depth === 0) {
					end = tokenRe.lastIndex;
					break;
				}
			} else {
				depth++;
			}
		}
		if (end < 0) {
			// 未闭合：保留该开标签并推进游标，继续清后续正常闭合块
			out += src.slice(cursor, openEnd + 1);
			cursor = openEnd + 1;
			continue;
		}
		out += `${src.slice(cursor, start.index)}\n`;
		cursor = end;
	}
	return out;
}

/** 将 Markdown / 富文本剥离为适合网文阅读器与 TXT 分享的干净纯文本 */
export function markdownToPlainNovelText(src: string, stripDuplicateTitle?: string): string {
	let text = stripCardFrontendForExport(src);
	// 移除代码块围栏行但保留内部文字
	text = text.replace(/^```[^\n]*\n([\s\S]*?)^```\s*$/gm, "$1");
	// 移除剩余 HTML 标签（将 <br> / </p> 转为换行）
	text = text.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|h[1-6]|li|blockquote)>/gi, "\n");
	text = text.replace(/<[^>]+>/g, "");
	// HTML 实体常见还原
	text = text
		.replace(/&nbsp;/gi, " ")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'")
		.replace(/&amp;/gi, "&");
	const lines = text.split("\n");
	// 若首行标题与章标题重复，去重避免 TXT 里连出两遍标题
	let skippedFirstHeading = false;
	const normTitle = stripDuplicateTitle?.replace(/[\s#*_《》「」【】\-—:：·.\d]/g, "").toLowerCase() ?? "";
	const outLines: string[] = [];
	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!skippedFirstHeading && trimmed) {
			if (/^#{1,4}\s+/.test(trimmed)) {
				const headingBody = trimmed.replace(/^#{1,4}\s+/, "").trim();
				const normHead = headingBody.replace(/[\s#*_《》「」【】\-—:：·.\d]/g, "").toLowerCase();
				skippedFirstHeading = true;
				if (!normTitle || normHead === normTitle || headingBody === stripDuplicateTitle) {
					continue;
				}
			}
			skippedFirstHeading = true;
		}
		// 清洗行内常见 Markdown 标记
		let clean = rawLine
			.replace(/^#{1,6}\s+/, "")
			.replace(/^>\s?/, "")
			.replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
			.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
			.replace(/\*\*([^*]+)\*\*/g, "$1")
			.replace(/__([^_]+)__/g, "$1")
			.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1");
		if (/^\s*(?:---|\*\*\*|___)\s*$/.test(clean)) {
			clean = "────────";
		}
		outLines.push(clean.replace(/\s+$/g, ""));
	}
	return outLines
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** 轻量无依赖 Markdown → 安全 HTML 渲染（专用于离线独立 HTML 阅读器） */
export function renderOfflineMarkdownHtml(src: string, stripDuplicateTitle?: string): string {
	const normalized = src.replace(/\r\n/g, "\n").trim();
	if (!normalized) return "";
	const lines = normalized.split("\n");
	const html: string[] = [];
	let inCode = false;
	let codeBuf: string[] = [];
	let paraBuf: string[] = [];
	let quoteBuf: string[] = [];
	let skippedFirstHeading = false;
	const normTitle = stripDuplicateTitle?.replace(/[\s#*_《》「」【】\-—:：·.\d]/g, "").toLowerCase() ?? "";

	const inlineFmt = (s: string): string => {
		let escaped = escapeHtml(s);
		escaped = escaped.replace(/`([^`]+)`/g, "<code>$1</code>");
		escaped = escaped.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
		escaped = escaped.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
		escaped = escaped.replace(/「([^」]+)」/g, "<span class=\"dlg\">「$1」</span>");
		escaped = escaped.replace(/“([^”]+)”/g, "<span class=\"dlg\">“$1”</span>");
		return escaped;
	};

	const flushPara = () => {
		if (!paraBuf.length) return;
		const joined = paraBuf.map((l) => inlineFmt(l.trim())).join("<br>");
		html.push(`<p>${joined}</p>`);
		paraBuf = [];
	};
	const flushQuote = () => {
		if (!quoteBuf.length) return;
		html.push(`<blockquote>${quoteBuf.map((l) => `<p>${inlineFmt(l)}</p>`).join("")}</blockquote>`);
		quoteBuf = [];
	};

	for (const line of lines) {
		if (/^```/.test(line.trim())) {
			flushPara();
			flushQuote();
			if (!inCode) {
				inCode = true;
				codeBuf = [];
			} else {
				html.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
				inCode = false;
				codeBuf = [];
			}
			continue;
		}
		if (inCode) {
			codeBuf.push(line);
			continue;
		}
		const trimmed = line.trim();
		if (!trimmed) {
			flushPara();
			flushQuote();
			continue;
		}
		if (!skippedFirstHeading) {
			skippedFirstHeading = true;
			const hm = /^#{1,3}\s+(.+)$/.exec(trimmed);
			if (hm) {
				const hText = hm[1]!.trim();
				const normHead = hText.replace(/[\s#*_《》「」【】\-—:：·.\d]/g, "").toLowerCase();
				if (normTitle && (normHead === normTitle || hText === stripDuplicateTitle)) {
					continue;
				}
			}
		}
		if (/^(?:---|\*\*\*|___)$/.test(trimmed)) {
			flushPara();
			flushQuote();
			html.push("<hr>");
			continue;
		}
		const hMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
		if (hMatch) {
			flushPara();
			flushQuote();
			const lvl = Math.min(4, hMatch[1]!.length + 1);
			html.push(`<h${lvl}>${inlineFmt(hMatch[2]!.trim())}</h${lvl}>`);
			continue;
		}
		if (trimmed.startsWith(">")) {
			flushPara();
			quoteBuf.push(trimmed.replace(/^>\s?/, ""));
			continue;
		}
		flushQuote();
		paraBuf.push(line);
	}
	if (inCode && codeBuf.length) {
		html.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
	}
	flushPara();
	flushQuote();
	return html.join("\n");
}

/** 提取一段对话楼层用于目录展示的简短首句摘要 */
export function summarizeTurnForToc(text: string, maxChars = 34): string {
	const plain = markdownToPlainNovelText(text)
		.split("\n")
		.map((s) => s.trim())
		.find((s) => s.length > 0 && s !== "────────") ?? "";
	if (!plain) return "…";
	return plain.length > maxChars ? `${plain.slice(0, maxChars)}…` : plain;
}

/** 构建独立离线 HTML 阅读器外壳（小说与扮演对话共用） */
function buildStandaloneReaderHtml(opts: {
	lang: "zh" | "en";
	docTitle: string;
	subtitle: string;
	mode: "novel" | "chat";
	tocItems: Array<{ id: string; badge: string; title: string; meta?: string; role?: string }>;
	sectionsHtml: string;
}): string {
	const en = opts.lang === "en";
	const lblToc = en ? "Contents" : "目录";
	const lblSearch = en ? "Filter chapters…" : (opts.mode === "novel" ? "搜索章节…" : "搜索楼层内容…");
	const lblContinuous = en ? "All" : "连读";
	const lblPaged = en ? "Paged" : "分章";
	const lblPrev = en ? "← Prev" : "← 上一章";
	const lblNext = en ? "Next →" : "下一章 →";
	const lblSerif = en ? "Serif" : "宋体";
	const lblSans = en ? "Sans" : "黑体";
	const lblTheme = en ? "Theme" : "昼/夜";

	const tocHtml = opts.tocItems
		.map(
			(it, idx) =>
				`<button type="button" class="toc-item${idx === 0 ? " active" : ""}" data-target="${escapeHtml(it.id)}" data-idx="${idx}" data-role="${escapeHtml(it.role ?? "")}">` +
				`<span class="toc-badge">${escapeHtml(it.badge)}</span>` +
				`<span class="toc-title">${escapeHtml(it.title)}</span>` +
				(it.meta ? `<span class="toc-meta">${escapeHtml(it.meta)}</span>` : "") +
				`</button>`,
		)
		.join("\n");

	return `<!DOCTYPE html>
<html lang="${en ? "en" : "zh-CN"}" data-theme="light" data-font="serif">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(opts.docTitle)}</title>
<style>
:root {
  --bg: #f8f5f0;
  --surface: #fdfbf8;
  --surface-2: #f1ece4;
  --text: #26221f;
  --text-soft: #787068;
  --accent: #c84b31;
  --accent-soft: rgba(200, 75, 49, 0.11);
  --border: rgba(38, 34, 31, 0.11);
  --user-bg: rgba(200, 75, 49, 0.06);
  --font-size: 17px;
  --line-height: 1.95;
}
html[data-theme="dark"] {
  --bg: #151312;
  --surface: #1d1a18;
  --surface-2: #272320;
  --text: #e8e2da;
  --text-soft: #9c938a;
  --accent: #e2684e;
  --accent-soft: rgba(226, 104, 78, 0.15);
  --border: rgba(255, 255, 255, 0.1);
  --user-bg: rgba(226, 104, 78, 0.09);
  color-scheme: dark;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text); font-family: "Noto Serif SC", "Source Han Serif SC", "Songti SC", Georgia, serif; }
html[data-font="sans"], html[data-font="sans"] body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
.app { display: flex; height: 100vh; overflow: hidden; }
.sidebar { width: 280px; flex: 0 0 280px; background: var(--surface); border-right: 1px solid var(--border); display: flex; flex-direction: column; transition: margin-left .2s ease, transform .2s ease; z-index: 20; }
.app.toc-closed .sidebar { margin-left: -280px; }
.sb-head { padding: 14px 16px 10px; border-bottom: 1px solid var(--border); }
.sb-book { font-weight: 700; font-size: 15px; line-height: 1.35; margin-bottom: 4px; word-break: break-word; }
.sb-sub { font-size: 12px; color: var(--text-soft); }
.sb-search { padding: 8px 12px; border-bottom: 1px solid var(--border); }
.sb-search input { width: 100%; padding: 6px 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font-size: 12.5px; outline: none; }
.sb-search input:focus { border-color: var(--accent); }
.toc-list { flex: 1; overflow-y: auto; padding: 6px 8px 18px; }
.toc-item { width: 100%; display: flex; align-items: center; gap: 8px; padding: 8px 10px; border: none; border-left: 2px solid transparent; border-radius: 6px; background: transparent; color: var(--text); text-align: left; cursor: pointer; font-size: 13px; margin-bottom: 2px; font-family: inherit; }
.toc-item:hover { background: var(--surface-2); }
.toc-item.active { background: var(--accent-soft); color: var(--accent); border-left-color: var(--accent); font-weight: 600; }
.toc-badge { font-size: 11px; color: var(--text-soft); font-variant-numeric: tabular-nums; flex: 0 0 auto; min-width: 24px; }
.toc-item.active .toc-badge { color: var(--accent); }
.toc-title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.toc-meta { font-size: 11px; color: var(--text-soft); flex: 0 0 auto; }
.main { flex: 1; display: flex; flex-direction: column; min-width: 0; height: 100%; }
.topbar { height: 46px; flex: 0 0 46px; padding: 0 18px; background: var(--surface); border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 8px; }
.tb-title { font-size: 13.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-right: auto; }
.btn { height: 28px; padding: 0 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font-size: 12px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; font-family: inherit; }
.btn:hover { border-color: var(--accent); color: var(--accent); }
.btn.active { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }
.reader { flex: 1; overflow-y: auto; padding: 36px 24px 90px; scroll-behavior: smooth; }
.paper { max-width: 740px; margin: 0 auto; }
.book-banner { text-align: center; padding: 18px 0 34px; margin-bottom: 32px; border-bottom: 1px solid var(--border); }
.book-banner h1 { margin: 0 0 8px; font-size: 26px; letter-spacing: 0.02em; }
.book-banner .meta { font-size: 13px; color: var(--text-soft); }
.chapter { margin-bottom: 56px; padding-bottom: 32px; border-bottom: 1px dashed var(--border); font-size: var(--font-size); line-height: var(--line-height); }
.chapter:last-child { border-bottom: none; }
.chapter.hidden-page { display: none; }
.ch-head { margin: 0 0 22px; }
.ch-kicker { font-size: 12px; color: var(--accent); font-weight: 600; letter-spacing: 0.06em; margin-bottom: 4px; }
.ch-title { margin: 0; font-size: 22px; line-height: 1.35; }
.ch-meta { font-size: 12px; color: var(--text-soft); margin-top: 6px; }
.chapter p { margin: 0 0 1.05em; text-indent: ${opts.mode === "novel" ? "2em" : "0"}; word-break: break-word; }
.chapter blockquote { margin: 1em 0; padding: 8px 16px; border-left: 3px solid var(--accent); background: var(--surface-2); border-radius: 0 6px 6px 0; }
.chapter blockquote p { text-indent: 0; margin: 0.35em 0; }
.chapter pre { padding: 12px 14px; background: var(--surface-2); border-radius: 8px; overflow-x: auto; font-size: 13px; line-height: 1.55; }
.chapter hr { border: none; border-top: 1px solid var(--border); margin: 24px auto; width: 40%; }
.turn-card { margin-bottom: 22px; padding: 16px 20px; border-radius: 12px; background: var(--surface); border: 1px solid var(--border); font-size: var(--font-size); line-height: var(--line-height); }
.turn-card.turn-user { background: var(--user-bg); }
.turn-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; font-size: 12.5px; color: var(--text-soft); }
.turn-floor { font-weight: 700; color: var(--accent); font-variant-numeric: tabular-nums; }
.turn-speaker { font-weight: 600; color: var(--text); }
.turn-card p { margin: 0 0 0.9em; text-indent: 0; }
.turn-card p:last-child { margin-bottom: 0; }
.pager { display: none; justify-content: center; gap: 12px; margin-top: 28px; padding-top: 18px; border-top: 1px solid var(--border); }
.app.paged-mode .pager { display: flex; }
.app.paged-mode .book-banner { display: none; }
.backdrop { display: none; }
@media (max-width: 760px) {
  .sidebar { position: fixed; left: 0; top: 0; bottom: 0; box-shadow: 0 10px 30px rgba(0,0,0,.22); }
  .app.toc-closed .sidebar { transform: translateX(-100%); margin-left: 0; }
  .app:not(.toc-closed) .backdrop { display: block; position: fixed; inset: 0; background: rgba(0,0,0,.35); z-index: 15; }
  .reader { padding: 22px 16px 72px; }
}
</style>
</head>
<body>
<div class="app" id="app">
  <div class="backdrop" id="backdrop"></div>
  <aside class="sidebar" aria-label="${escapeHtml(lblToc)}">
    <div class="sb-head">
      <div class="sb-book">${escapeHtml(opts.docTitle)}</div>
      <div class="sb-sub">${escapeHtml(opts.subtitle)}</div>
    </div>
    <div class="sb-search">
      <input type="search" id="tocSearch" placeholder="${escapeHtml(lblSearch)}">
    </div>
    <div class="toc-list" id="tocList">
${tocHtml}
    </div>
  </aside>
  <div class="main">
    <header class="topbar">
      <button type="button" class="btn active" id="btnToc">${escapeHtml(lblToc)}</button>
      <div class="tb-title" id="topTitle">${escapeHtml(opts.docTitle)}</div>
      ${opts.mode === "novel" ? `<button type="button" class="btn" id="btnMode" data-paged="0">${escapeHtml(lblPaged)}</button>` : ""}
      <button type="button" class="btn" id="btnFont">${escapeHtml(lblSans)}</button>
      <button type="button" class="btn" id="btnDec">A-</button>
      <button type="button" class="btn" id="btnInc">A+</button>
      <button type="button" class="btn" id="btnTheme">${escapeHtml(lblTheme)}</button>
    </header>
    <main class="reader" id="reader">
      <div class="paper">
        <div class="book-banner">
          <h1>${escapeHtml(opts.docTitle)}</h1>
          <div class="meta">${escapeHtml(opts.subtitle)}</div>
        </div>
${opts.sectionsHtml}
        ${opts.mode === "novel" ? `<div class="pager"><button type="button" class="btn" id="btnPrev">${escapeHtml(lblPrev)}</button><button type="button" class="btn" id="btnNext">${escapeHtml(lblNext)}</button></div>` : ""}
      </div>
    </main>
  </div>
</div>
<script>
(function(){
  var app = document.getElementById('app');
  var reader = document.getElementById('reader');
  var items = Array.prototype.slice.call(document.querySelectorAll('.toc-item'));
  var sections = Array.prototype.slice.call(document.querySelectorAll('[data-sec]'));
  var curIdx = 0;
  var paged = false;
  var fontSize = 17;
  if (window.innerWidth <= 760) app.classList.add('toc-closed');
  function setActive(idx) {
    if (idx < 0 || idx >= items.length) return;
    curIdx = idx;
    items.forEach(function(b, i){ b.classList.toggle('active', i === idx); });
    if (paged) {
      sections.forEach(function(s, i){ s.classList.toggle('hidden-page', i !== idx); });
      reader.scrollTop = 0;
      var prev = document.getElementById('btnPrev'), next = document.getElementById('btnNext');
      if (prev) prev.disabled = idx <= 0;
      if (next) next.disabled = idx >= sections.length - 1;
    }
  }
  document.getElementById('btnToc').onclick = function() {
    var closed = app.classList.toggle('toc-closed');
    this.classList.toggle('active', !closed);
  };
  document.getElementById('backdrop').onclick = function() {
    app.classList.add('toc-closed');
    document.getElementById('btnToc').classList.remove('active');
  };
  items.forEach(function(btn, idx) {
    btn.onclick = function() {
      setActive(idx);
      if (!paged) {
        var el = document.getElementById(btn.getAttribute('data-target'));
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      if (window.innerWidth <= 760) app.classList.add('toc-closed');
    };
  });
  var search = document.getElementById('tocSearch');
  if (search) search.oninput = function() {
    var q = this.value.trim().toLowerCase();
    items.forEach(function(b) {
      b.style.display = (!q || b.textContent.toLowerCase().indexOf(q) >= 0) ? '' : 'none';
    });
  };
  var btnMode = document.getElementById('btnMode');
  if (btnMode) btnMode.onclick = function() {
    paged = !paged;
    app.classList.toggle('paged-mode', paged);
    this.textContent = paged ? ${JSON.stringify(lblContinuous)} : ${JSON.stringify(lblPaged)};
    this.classList.toggle('active', paged);
    if (!paged) sections.forEach(function(s){ s.classList.remove('hidden-page'); });
    setActive(curIdx);
  };
  var prevBtn = document.getElementById('btnPrev'), nextBtn = document.getElementById('btnNext');
  if (prevBtn) prevBtn.onclick = function(){ setActive(curIdx - 1); };
  if (nextBtn) nextBtn.onclick = function(){ setActive(curIdx + 1); };
  document.getElementById('btnDec').onclick = function(){ fontSize = Math.max(13, fontSize - 1); document.documentElement.style.setProperty('--font-size', fontSize + 'px'); };
  document.getElementById('btnInc').onclick = function(){ fontSize = Math.min(24, fontSize + 1); document.documentElement.style.setProperty('--font-size', fontSize + 'px'); };
  document.getElementById('btnFont').onclick = function(){
    var root = document.documentElement;
    var next = root.getAttribute('data-font') === 'serif' ? 'sans' : 'serif';
    root.setAttribute('data-font', next);
    this.textContent = next === 'serif' ? ${JSON.stringify(lblSans)} : ${JSON.stringify(lblSerif)};
  };
  document.getElementById('btnTheme').onclick = function(){
    var root = document.documentElement;
    root.setAttribute('data-theme', root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  };
  reader.addEventListener('scroll', function(){
    if (paged || !sections.length) return;
    var top = reader.scrollTop + 90;
    var best = 0;
    for (var i = 0; i < sections.length; i++) {
      if (sections[i].offsetTop <= top) best = i; else break;
    }
    if (best !== curIdx) {
      curIdx = best;
      items.forEach(function(b, i){ b.classList.toggle('active', i === best); });
    }
  }, { passive: true });
})();
</script>
</body>
</html>`;
}

/** 写作模式：一键拼接导出全部或选定章节（txt / md / html / zip） */
export function exportNovelManuscript(opts: {
	bookTitle: string;
	author?: string;
	chapters: NovelChapterInput[];
	format: NovelExportFormat;
	lang?: "zh" | "en";
}): ExportArtifact {
	const lang = opts.lang ?? (getUiLocale() === "en" ? "en" : "zh");
	const en = lang === "en";
	const bookTitle = opts.bookTitle.trim() || (en ? "Untitled Manuscript" : "未命名作品");
	const safeBase = sanitizeExportBaseName(bookTitle, "novel");
	const chapters = opts.chapters.map((c, idx) => {
		const resolvedTitle = (c.title?.trim() || chapterTitle(c.name)).trim();
		const bodySrc = c.display?.trim() ? c.display : c.text;
		return {
			...c,
			index: idx + 1,
			resolvedTitle,
			plain: markdownToPlainNovelText(bodySrc, resolvedTitle),
			chars: c.text.length,
		};
	});
	const totalChars = chapters.reduce((s, c) => s + c.chars, 0);

	const buildMergedTxt = (): string => {
		const header = en
			? `《${bookTitle}》\n${opts.author ? `Author: ${opts.author}\n` : ""}Chapters: ${chapters.length} · Total Chars: ${totalChars}\n${"=".repeat(36)}`
			: `《${bookTitle}》\n${opts.author ? `角色 / 作者：${opts.author}\n` : ""}共 ${chapters.length} 章 · ${totalChars} 字\n${"═".repeat(28)}`;
		if (!chapters.length) return `${header}\n`;
		const blocks = chapters.map((c) => {
			const heading = en ? `Chapter ${c.index}: ${c.resolvedTitle}` : `第 ${c.index} 章  ${c.resolvedTitle}`;
			return `${heading}\n\n${c.plain}`;
		});
		return `${header}\n\n\n${blocks.join("\n\n\n")}\n`;
	};

	if (opts.format === "txt") {
		const txt = buildMergedTxt();
		return {
			format: "txt",
			mime: "text/plain; charset=utf-8",
			ext: "txt",
			fileName: `${safeBase}.txt`,
			data: Buffer.from(txt, "utf8"),
		};
	}

	if (opts.format === "md") {
		const head = `# ${bookTitle}\n\n> ${en ? `${chapters.length} chapters · ${totalChars} chars` : `共 ${chapters.length} 章 · ${totalChars} 字`}\n`;
		const parts = chapters.map((c) => {
			const raw = c.text.replace(/\r\n/g, "\n").trim();
			const startsWithHeading = /^#{1,3}\s+/.test(raw);
			const prefix = startsWithHeading ? "" : `## ${en ? `Chapter ${c.index}: ` : `第 ${c.index} 章 `}${c.resolvedTitle}\n\n`;
			return `${prefix}${raw}`;
		});
		const md = `${head}\n${parts.join("\n\n---\n\n")}\n`;
		return {
			format: "md",
			mime: "text/markdown; charset=utf-8",
			ext: "md",
			fileName: `${safeBase}.md`,
			data: Buffer.from(md, "utf8"),
		};
	}

	if (opts.format === "zip") {
		const entries: Array<{ name: string; data: Buffer }> = [];
		for (const c of chapters) {
			entries.push({ name: `chapters/${c.name}`, data: Buffer.from(c.text, "utf8") });
		}
		entries.push({
			name: `${safeBase}-${en ? "merged" : "全文拼接"}.txt`,
			data: Buffer.from(buildMergedTxt(), "utf8"),
		});
		return {
			format: "zip",
			mime: "application/zip",
			ext: "zip",
			fileName: `${safeBase}-chapters.zip`,
			data: buildZipBuffer(entries),
		};
	}

	// format === "html"：单文件离线小说阅读器
	const subtitle = en
		? `${chapters.length} chapters · ${totalChars} chars${opts.author ? ` · ${opts.author}` : ""}`
		: `共 ${chapters.length} 章 · ${totalChars} 字${opts.author ? ` · ${opts.author}` : ""}`;
	const tocItems = chapters.map((c) => ({
		id: `ch-${c.index}`,
		badge: String(c.index).padStart(2, "0"),
		title: c.resolvedTitle,
		meta: en ? `${c.chars}c` : `${c.chars}字`,
	}));
	const sectionsHtml = chapters
		.map((c) => {
			const kicker = en ? `CHAPTER ${c.index}` : `第 ${c.index} 章`;
			const bodyHtml = renderOfflineMarkdownHtml(c.display?.trim() ? c.display : c.text, c.resolvedTitle);
			return `<article class="chapter" id="ch-${c.index}" data-sec="${c.index}">
  <header class="ch-head">
    <div class="ch-kicker">${escapeHtml(kicker)}</div>
    <h2 class="ch-title">${escapeHtml(c.resolvedTitle)}</h2>
    <div class="ch-meta">${escapeHtml(en ? `${c.chars} chars · ${c.name}` : `${c.chars} 字 · ${c.name}`)}</div>
  </header>
  <div class="ch-body">${bodyHtml}</div>
</article>`;
		})
		.join("\n");

	const html = buildStandaloneReaderHtml({
		lang,
		docTitle: bookTitle,
		subtitle,
		mode: "novel",
		tocItems,
		sectionsHtml,
	});
	return {
		format: "html",
		mime: "text/html; charset=utf-8",
		ext: "html",
		fileName: `${safeBase}.html`,
		data: Buffer.from(html, "utf8"),
	};
}

/** 扮演模式：将对话楼层导出为带目录单文件 HTML / TXT / MD（Issue #24） */
export function exportChatTranscript(opts: {
	title: string;
	charName: string;
	userName: string;
	turns: ChatTurnInput[];
	format: ChatExportFormat;
	lang?: "zh" | "en";
}): ExportArtifact {
	const lang = opts.lang ?? (getUiLocale() === "en" ? "en" : "zh");
	const en = lang === "en";
	const docTitle = opts.title.trim() || opts.charName.trim() || (en ? "Roleplay Transcript" : "剧情对话记录");
	const safeBase = sanitizeExportBaseName(docTitle, "transcript");
	const turns = opts.turns.filter((t) => t.text.trim().length > 0);
	const totalChars = turns.reduce((n, t) => n + t.text.length, 0);

	if (opts.format === "txt") {
		const head = en
			? `《${docTitle}》\nCharacter: ${opts.charName} · Player: ${opts.userName} · Floors: ${turns.length} · Chars: ${totalChars}\n${"=".repeat(36)}`
			: `《${docTitle}》\n角色：${opts.charName} · 玩家：${opts.userName} · 共 ${turns.length} 层 · ${totalChars} 字\n${"═".repeat(28)}`;
		const body = turns
			.map((t) => {
				const plain = markdownToPlainNovelText(t.text);
				return `[#${t.floor}] ${t.speaker}\n\n${plain}`;
			})
			.join("\n\n────────────────────────────────\n\n");
		return {
			format: "txt",
			mime: "text/plain; charset=utf-8",
			ext: "txt",
			fileName: `${safeBase}.txt`,
			data: Buffer.from(`${head}\n\n${body}\n`, "utf8"),
		};
	}

	if (opts.format === "md") {
		const head = `# ${docTitle}\n\n> ${en ? `${opts.charName} & ${opts.userName} · ${turns.length} floors · ${totalChars} chars` : `${opts.charName} & ${opts.userName} · 共 ${turns.length} 层 · ${totalChars} 字`}\n`;
		const toc = turns
			.map((t) => `- [#${t.floor} ${t.speaker}：${summarizeTurnForToc(t.text, 28)}](#floor-${t.floor})`)
			.join("\n");
		const body = turns
			.map((t) => `<a id="floor-${t.floor}"></a>\n\n## #${t.floor} · ${t.speaker}\n\n${t.text.trim()}`)
			.join("\n\n---\n\n");
		return {
			format: "md",
			mime: "text/markdown; charset=utf-8",
			ext: "md",
			fileName: `${safeBase}.md`,
			data: Buffer.from(`${head}\n## ${en ? "Contents" : "目录"}\n\n${toc}\n\n---\n\n${body}\n`, "utf8"),
		};
	}

	const subtitle = en
		? `${opts.charName} · ${turns.length} floors · ${totalChars} chars`
		: `${opts.charName} · 共 ${turns.length} 层 · ${totalChars} 字`;
	const tocItems = turns.map((t) => ({
		id: `floor-${t.floor}`,
		badge: `#${t.floor}`,
		title: `${t.speaker}：${summarizeTurnForToc(t.text, 24)}`,
		role: t.role,
	}));
	const sectionsHtml = turns
		.map((t) => {
			const bodyHtml = renderOfflineMarkdownHtml(t.text);
			return `<section class="turn-card ${t.role === "user" ? "turn-user" : "turn-assistant"}" id="floor-${t.floor}" data-sec="${t.floor}">
  <div class="turn-head">
    <span class="turn-floor">#${t.floor}</span>
    <span class="turn-speaker">${escapeHtml(t.speaker)}</span>
  </div>
  <div class="turn-body">${bodyHtml}</div>
</section>`;
		})
		.join("\n");

	const html = buildStandaloneReaderHtml({
		lang,
		docTitle,
		subtitle,
		mode: "chat",
		tocItems,
		sectionsHtml,
	});
	return {
		format: "html",
		mime: "text/html; charset=utf-8",
		ext: "html",
		fileName: `${safeBase}.html`,
		data: Buffer.from(html, "utf8"),
	};
}
