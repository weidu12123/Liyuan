/**
 * 对话流 HTML 底座：从正文中切出 ```html 代码块 / 整页文档 / 顶层标准容器块，供 Messages 渲染。
 * 卡皮肤产物（div 等）在此切成 html 段进无痕帧；自定义状态标签不在此列。
 *
 * 围栏 HTML 文档与服务端 src/postprocess.ts 共用 src/htmlMarkup.ts 中的 findFencedHtmlBlock，
 * 避免前后端判据漂移导致嵌套围栏截断或短远程加载器漏检。
 */

export type TextPart =
	| { kind: "text"; text: string }
	| { kind: "html"; html: string; /** 围栏标记 scripts / +js 时为 true */ scripts: boolean };

import { findFencedHtmlBlock } from "../../src/htmlMarkup.ts";

/** 标准容器标签白名单:皮肤/界面产物以它们开头;自定义标签(状态栏族)绝不在此列 */
const BLOCK_TAGS = /^(div|section|article|table|figure|details|style)$/i;

/** 文档内是否含可执行脚本（决定 HtmlFrame scripts 沙箱） */
export function htmlLooksInteractive(html: string): boolean {
	return /<script[\s>]/i.test(html) || /\bon[a-z]+\s*=/i.test(html);
}

/**
 * 从文本中定位「围栏包裹的 HTML 文档/界面」（与服务端 src/postprocess.ts 共用 findFencedHtmlBlock）。
 */
export function findFencedHtmlDocument(
	text: string,
): { html: string; scripts: boolean; start: number; end: number } | null {
	const found = findFencedHtmlBlock(text);
	if (!found) return null;
	const scripts = htmlLooksInteractive(found.html) || /\bscripts?\b|\bjs\b|\+/i.test(found.lang);
	return {
		html: found.html,
		scripts,
		start: found.start,
		end: found.end,
	};
}

/** 整段 trim 后恰为围栏 HTML 文档时返回（兼容旧调用） */
export function claimFencedHtmlDocument(text: string): { html: string; scripts: boolean } | null {
	const t = text.trim();
	const found = findFencedHtmlDocument(t);
	if (!found) return null;
	const pre = t.slice(0, found.start).trim();
	const post = t.slice(found.end).trim();
	if (pre || post) return null;
	return { html: found.html, scripts: found.scripts };
}

/** 在纯文本段中切出行首起始、深度配平的标准 HTML 块 */
function splitTopLevelBlocks(text: string): TextPart[] {
	const openRe = /^[ \t]*<(\w+)(\s[^>]*)?>/gm;
	const parts: TextPart[] = [];
	let last = 0;
	let m: RegExpExecArray | null;
	while ((m = openRe.exec(text)) !== null) {
		const tag = m[1];
		if (!BLOCK_TAGS.test(tag)) continue;
		const tagRe = new RegExp(`<(/?)${tag}(?:\\s[^>]*)?>`, "gi");
		tagRe.lastIndex = m.index;
		let depth = 0;
		let end = -1;
		let t: RegExpExecArray | null;
		while ((t = tagRe.exec(text)) !== null) {
			depth += t[1] ? -1 : 1;
			if (depth === 0) {
				end = t.index + t[0].length;
				break;
			}
		}
		if (end < 0) continue;
		const before = text.slice(last, m.index);
		if (before.trim()) parts.push({ kind: "text", text: before });
		const blockHtml = text.slice(m.index, end).trim();
		parts.push({ kind: "html", html: blockHtml, scripts: htmlLooksInteractive(blockHtml) });
		last = end;
		openRe.lastIndex = end;
	}
	if (parts.length === 0) return [{ kind: "text", text }];
	const rest = text.slice(last);
	if (rest.trim()) parts.push({ kind: "text", text: rest });
	return parts;
}

/**
 * 拆分围栏 HTML / 裸整页与省壳文档 / 顶层标准容器块。
 * 未闭合的围栏当普通文本；连续多份独立文档各自成帧。
 */
export function splitHtmlParts(text: string): TextPart[] {
	if (!text) return [];
	const found = findFencedHtmlDocument(text);
	if (found) {
		const parts: TextPart[] = [];
		const pre = text.slice(0, found.start);
		if (pre.trim()) parts.push(...splitHtmlParts(pre));
		parts.push({ kind: "html", html: found.html, scripts: found.scripts });
		const post = text.slice(found.end);
		if (post.trim()) parts.push(...splitHtmlParts(post));
		return parts;
	}
	if (looksLikeHtmlDocument(text.trim())) {
		const html = text.trim();
		return [{ kind: "html", html, scripts: htmlLooksInteractive(html) }];
	}
	const bare = findBareHtmlDocument(text);
	if (bare) {
		const parts: TextPart[] = [];
		const pre = text.slice(0, bare.start);
		if (pre.trim()) parts.push(...splitTopLevelBlocks(pre));
		parts.push({ kind: "html", html: bare.html, scripts: htmlLooksInteractive(bare.html) });
		const post = text.slice(bare.end);
		if (post.trim()) parts.push(...splitHtmlParts(post));
		return parts;
	}
	const re = /```html(?:\s*\+?\s*(?:scripts?|js))?[ \t]*\r?\n([\s\S]*?)```/gi;
	const parts: TextPart[] = [];
	let last = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		if (m.index > last) {
			const chunk = text.slice(last, m.index);
			if (chunk) parts.push({ kind: "text", text: chunk });
		}
		const fence = m[0].slice(0, m[0].indexOf("\n") >= 0 ? m[0].indexOf("\n") : 8);
		const raw = m[1];
		const html = (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).trim();
		const scripts = /\bscripts?\b|\bjs\b|\+/i.test(fence) || htmlLooksInteractive(html);
		if (html) parts.push({ kind: "html", html, scripts });
		last = m.index + m[0].length;
	}
	if (last < text.length) {
		const rest = text.slice(last);
		if (rest) parts.push({ kind: "text", text: rest });
	}
	const base = parts.length > 0 ? parts : [{ kind: "text", text } as TextPart];
	return base.flatMap((p) => (p.kind === "text" ? splitTopLevelBlocks(p.text) : [p]));
}

/** 粗判：整段以 doctype/html 开头的文档 */
export function looksLikeHtmlDocument(text: string): boolean {
	const t = text.trimStart().slice(0, 200).toLowerCase();
	return t.startsWith("<!doctype html") || t.startsWith("<html");
}

/**
 * 行首起的一份完整裸 HTML 文档（无围栏），允许前面有短前言。
 * 支持 `<!doctype html>...</html>`、`<html>...</html>`、以及省壳 `<head>...</body>` / `<body>...</body>`
 * （如无围栏远程加载器 `<body><script>$('body').load(...)</script></body>`）。
 */
function findBareHtmlDocument(text: string): { html: string; start: number; end: number } | null {
	const m =
		/(?:^|\n)[ \t]*(<!doctype\s+html\b[\s\S]*?<\/html\s*>|<html[\s>][\s\S]*?<\/html\s*>|<head[\s>][\s\S]*?<\/body\s*>|<body[\s>][\s\S]*?<\/body\s*>)/i.exec(
			text,
		);
	if (!m?.[1]) return null;
	const start = m.index + m[0].indexOf(m[1]);
	return { html: m[1], start, end: start + m[1].length };
}

/**
 * 整条消息就是一个界面——整楼模式(spec §4 落位 1)。
 * 允许仅有短前缀（如【开场 · 卡名】），主体为围栏/裸 HTML 文档。
 */
export function isFullInterface(text: string): boolean {
	const found = findFencedHtmlDocument(text);
	if (found) {
		const pre = text.slice(0, found.start).trim();
		const post = text.slice(found.end).trim();
		if (post) return false;
		if (!pre) return true;
		return pre.length <= 80 && !pre.includes("```") && !looksLikeHtmlDocument(pre);
	}
	if (looksLikeHtmlDocument(text.trim())) return true;
	const parts = splitHtmlParts(text);
	return parts.length === 1 && parts[0].kind === "html";
}
