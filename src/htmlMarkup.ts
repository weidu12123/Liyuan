/**
 * 「这段内容是不是标记语言」——显示链上**唯一**的一处判据。
 *
 * 由来（8/25 一张实卡的开场白）：同一个问题此前有四处各自为政的判断，且都以
 * 「有没有 `<!doctype>` / `<html>` / ` ```html ` 语言标记」为准：
 *   1) postprocess.isFullPageHtmlPayload —— 决定 unwrap 放不放行
 *   2) postprocess.protectFullPageBlocks —— 决定整页块要不要占位保护
 *   3) htmlEmbed.findFencedHtmlDocument —— 决定前端认不认领成一帧
 *   4) htmlEmbed 末尾的 isUiRoot 复核
 * 作者的状态栏界面是一份**省掉 `<html>` 外壳**的文档（根标签 `<head>`、收尾只到
 * `</body>`、裸围栏无语言标记），四处判据全部落空 ⇒ 服务端 unwrap 把
 * `<head>/<style>/<body>/<script>` 连壳剥掉、只留 CSS 与 JS 当正文上屏
 * （实测 16376 字皮肤产物 → 13725 字裸文本）。
 *
 * 四处平行、互相追赶正是「名单」那类事故的形状，所以这里**不再按标签名列举**：
 * 只问语法——`<` 紧跟标签名／doctype／注释。根标签叫什么与「这是不是界面」无关，
 * 于是换成 `<head>`、`<meta>`、`<table>`、注释起头的下一张卡不会再复现同一个坑。
 */

/** 首个非空即标记语言起点：`<!--`、`<!doctype `、或 `<` + 标签名 */
const MARKUP_ROOT_RE = /^<(?:!--|!doctype\s|[a-z][\w:-]*(?=[\s>/]))/i;

/** 完整 HTML 文档起点：`<!doctype html` 或 `<html` */
const FULL_HTML_DOC_START_RE = /^<(?:!doctype\s+html\b|html(?=[\s>]))/i;

/** 省壳 HTML 文档起点：`<head>` 或 `<body>` */
const SHELL_HTML_DOC_START_RE = /^<(?:head|body)(?=[\s>])/i;

/** 标准 HTML 结构/样式/脚本闭合标签（用于裸围栏无语言标记时区分 HTML 与自定义状态标签） */
const STANDARD_HTML_CLOSE_RE =
	/<\/(?:html|head|body|div|section|article|table|figure|details|style|script|svg|main|aside|header|footer|nav|form|iframe|template)\s*>/i;

/** 去掉前导空白后，是不是以标记语言开头 */
export function startsWithMarkup(text: string): boolean {
	if (!text) return false;
	return MARKUP_ROOT_RE.test(text.trimStart());
}

/**
 * 一个围栏块（含开闭围栏）里装的是不是一份 HTML 界面。
 *
 * 只认「开围栏之后第一个非空字符起是标记语言」；语言标记写不写、写什么都不影响
 * （作者常写裸 ``` ）。非标记语言的普通代码块／选项块因此照旧不算界面。
 */
export function fencedBlockHoldsMarkup(block: string): boolean {
	if (!block) return false;
	// 跳过开围栏那一行（```lang\n），取其后内容
	const m = /^```[^\n`]*\r?\n/.exec(block.trimStart());
	if (!m) return false;
	return startsWithMarkup(block.trimStart().slice(m[0].length));
}

export interface FencedHtmlMatch {
	/** 围栏内部的 HTML 原文（已 trim） */
	html: string;
	/** 围栏语言标记（如 ""、"html"、"html scripts"） */
	lang: string;
	/** 开围栏 ``` 在原文中的起始下标 */
	start: number;
	/** 闭围栏 ``` 之后的结束下标 */
	end: number;
}

/**
 * 统计字符串中 `</html>` 的出现次数及末次结束位置。
 * 用于区分「恰好一份完整文档」与「文档尚未结束就撞到内部嵌套 ```」。
 */
function countHtmlCloses(body: string): { count: number; lastEnd: number } {
	const re = /<\/html\s*>/gi;
	let m: RegExpExecArray | null;
	let count = 0;
	let lastEnd = -1;
	while ((m = re.exec(body)) !== null) {
		count++;
		lastEnd = m.index + m[0].length;
	}
	return { count, lastEnd };
}

/**
 * 从文本中定位下一段「围栏包裹的 HTML 文档或标准 HTML 块」（前后端共用单一信源）。
 *
 * 闭合规则：
 * 1. `<!doctype html>` / `<html>` 开头的完整文档：**必须**在出现 `</html>` 之后才能闭合，
 *    文档内部任何字面量或嵌套子围栏（如插图正则塞入的 ```html\n<img>\n```）绝不提前截断；
 *    优先取首个「恰好一份完整文档（唯一 </html> 且其后仅空白）」的闭合，保证连续多份状态栏各自独立。
 * 2. `<body>` / `<head>` 省壳文档：不受 200 字长度限制（兼容 100 字左右的远程 `$('body').load(...)` 加载器），
 *    需等到对应 `</body>`（或 `<head>` 无 body 时 `</head>`）之后闭合。
 * 3. 其他 HTML 片段：写明 `html` 语言标记时任意长度均可认领；无语言标记的裸围栏要求含标准 HTML 闭合标签，
 *    避免误吞纯文本或 `<StatusBlock>` 类自定义状态标签。
 */
export function findFencedHtmlBlock(text: string, fromIndex = 0): FencedHtmlMatch | null {
	if (!text || fromIndex >= text.length) return null;
	const openRe = /(^|\n)([ \t]*```([^\n`]*)\r?\n)/g;
	openRe.lastIndex = Math.max(0, fromIndex);
	let om: RegExpExecArray | null;
	while ((om = openRe.exec(text)) !== null) {
		const fenceStart = om.index + om[1].length;
		const openTok = om[2];
		const lang = (om[3] ?? "").trim();
		const isExplicitHtmlLang = /^html\b/i.test(lang) || /^(?:html\s*\+?\s*(?:scripts?|js))$/i.test(lang);
		if (lang && !isExplicitHtmlLang) continue;

		const contentStart = fenceStart + openTok.length;
		const probe = text.slice(contentStart, contentStart + 256).trimStart();
		if (!startsWithMarkup(probe)) continue;
		const probeNoComments = probe.replace(/^(?:<!--[\s\S]*?--!?>\s*)+/, "");

		const isFullDoc = FULL_HTML_DOC_START_RE.test(probeNoComments);
		const isBodyShell = /^<body(?=[\s>])/i.test(probeNoComments);
		const isHeadShell = /^<head(?=[\s>])/i.test(probeNoComments);
		const isShellDoc = SHELL_HTML_DOC_START_RE.test(probeNoComments);
		const rest = text.slice(contentStart);

		const closeRe = /\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/g;
		let cm: RegExpExecArray | null;
		let firstValidClose = -1;
		let firstValidEnd = -1;
		let lastValidClose = -1;
		let lastValidEnd = -1;

		while ((cm = closeRe.exec(rest)) !== null) {
			const body = rest.slice(0, cm.index);
			if (isFullDoc) {
				const { count, lastEnd } = countHtmlCloses(body);
				if (count === 0) continue;
				lastValidClose = cm.index;
				lastValidEnd = cm.index + cm[0].length;
				if (firstValidClose < 0 && count === 1 && body.slice(lastEnd).trim() === "") {
					firstValidClose = cm.index;
					firstValidEnd = cm.index + cm[0].length;
				}
				continue;
			}
			if (isBodyShell) {
				if (!/<\/body\s*>/i.test(body)) continue;
				lastValidClose = cm.index;
				lastValidEnd = cm.index + cm[0].length;
				if (firstValidClose < 0 && /<\/body\s*>\s*$/i.test(body)) {
					firstValidClose = cm.index;
					firstValidEnd = cm.index + cm[0].length;
				}
				continue;
			}
			if (isHeadShell) {
				const hasBodyClose = /<\/body\s*>/i.test(body);
				const hasHeadClose = /<\/head\s*>/i.test(body);
				if (!hasBodyClose && !hasHeadClose) continue;
				// 有 <body 开标签时，必须等到 </body> 才算结束
				if (/<body(?=[\s>])/i.test(body) && !hasBodyClose) continue;
				lastValidClose = cm.index;
				lastValidEnd = cm.index + cm[0].length;
				if (firstValidClose < 0 && (/<\/body\s*>\s*$/i.test(body) || (!/<body(?=[\s>])/i.test(body) && /<\/head\s*>\s*$/i.test(body)))) {
					firstValidClose = cm.index;
					firstValidEnd = cm.index + cm[0].length;
				}
				continue;
			}
			// 非整页文档的 HTML 片段：裸围栏要求包含标准 HTML 闭合标签；显式 ```html 允许任意合法标记片段
			if (!isExplicitHtmlLang && !STANDARD_HTML_CLOSE_RE.test(body)) continue;
			firstValidClose = cm.index;
			firstValidEnd = cm.index + cm[0].length;
			break;
		}

		const bestClose = firstValidClose >= 0 ? firstValidClose : lastValidClose;
		const bestEnd = firstValidClose >= 0 ? firstValidEnd : lastValidEnd;
		if (bestClose < 0) continue;
		const rawBody = rest.slice(0, bestClose);
		const html = (rawBody.charCodeAt(0) === 0xfeff ? rawBody.slice(1) : rawBody).trim();
		if (!html) continue;
		// 复核：完整文档、省壳文档、显式 ```html 块、或裸围栏标准 HTML 块均合法
		if (!isFullDoc && !isShellDoc && !isExplicitHtmlLang && !STANDARD_HTML_CLOSE_RE.test(html)) continue;
		return {
			html,
			lang,
			start: fenceStart,
			end: contentStart + bestEnd,
		};
	}
	return null;
}
