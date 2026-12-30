/**
 * 输出后处理——**策略引擎**，不靠无穷标签白名单。
 *
 * 对照酒馆源码(SillyTavern public/script.js:1753 messageFormatting + chats.js)：
 * - 酒馆**没有**任何标签名单。sanitize config 全文只有 `MESSAGE_SANITIZE` 与
 *   `ADD_TAGS:['custom-style']`（它给自己搬 CSS 的内部管道），无 ALLOWED_TAGS。
 * - 自定义标签（`<state1>` `<catsay>` `<状态面板>`）经 DOMPurify 默认白名单**必被剥、
 *   内容保留**——custom-element 逃生门要求标签名含短横线且配 tagNameCheck，两条都不满足。
 *   `chats.js:1943` 那个 `HTMLUnknownElement → <br>` hook 正是「标签马上要被剥、先救换行」的证据。
 * - 状态栏之所以是界面，全靠**作者写的 markdownOnly 正则**把自定义标签换成标准 HTML
 *   （`script.js:1809`）。作者不写正则，`<state1>` 在酒馆里永远是裸文字。
 *
 * 所以梨园对齐酒馆的做法是：**未知标签一律 unwrap**（剥壳留内容），渲染交给作者的正则
 * （src/cardfront.ts 读卡与预设的 regex_scripts → src/cardSkin.ts 执行）。
 *
 * | 策略 | 显示 | 送模历史 | 判定 |
 * |------|------|----------|------|
 * | **fold** | 进思维链折叠，正文去掉 | 整块删除 | 名称像思考/草稿/分析，或预设自动发现 |
 * | **strip** | 标签+内容都隐去 | 整块删除 | 名称像系统提示回显或协议标签 |
 * | **unwrap** | 去掉标签、**内容当正文渲染** | 去掉标签留内容 | **默认**——所有未识别标签 |
 *
 * 8/15：**panel 策略整体退场**。它原本把「名字像状态栏」的标签留给前端画梨园自制灰框——
 * 那是酒馆从来不做的事，而它存在的唯一原因是梨园没读预设自带的 regex_scripts（导入期
 * 连 extensions 一起丢了），只好拿名单猜自己扔掉的数据。实测两份主流复杂预设共 53 条
 * 作者正则里，提到 status/state1/catsay/options 的有 **0 条**——名单猜的名字作者没写过。
 *
 * **所有上屏通道**必须走 prepareDisplayText（先皮肤正则，再策略）：
 * 禁止 unwrap 先于作者正则，否则 <stateN> 等标记被拆掉，正则永远打空。
 */

import type { DisplayRule } from "./cardfront.ts";
import { hasDepthLimits, rulesAtDepth } from "./cardfront.ts";
import { applySkinKeepingBody } from "./cardSkin.ts";
import { findFencedHtmlBlock } from "./htmlMarkup.ts";
import { mountMvuPanel } from "./mvu.ts";

type TagPolicy = "fold" | "strip" | "unwrap" | "keep";

/**
 * 「内容不是正文文字」的 HTML 元素——对它们做 unwrap **在语义上就是错的**。
 *
 * unwrap 的含义是「标签不是显示标记，但它的内容是正文」。这个前提对未知标签成立
 * （`<state1>血量80</state1>` → 血量80，正是浏览器对未知元素的原生行为，酒馆就靠它，
 * 所以酒馆零标签名单）；但对下面这些元素**按 HTML 规范就不成立**：`<style>` 的内容是
 * 样式表、`<script>` 的内容是代码，浏览器绝不会把它们当文字显示出来。
 *
 * 8/25 实锤：作者界面被 unwrap 剥壳后，CSS 与 JS 当散文印进了故事
 * （16376 字界面 → 13725 字裸文本）。根因就是把一个前提不成立的变换照做了。
 *
 * 这不是「名单」那类物（铁律三）：这些名字不是卡作者/预设作者发明的措辞，而是 HTML 规范里的
 * 元素名——一个封闭、稳定、梨园既不发明也不必追的外部协议（浏览器判定同名的这一套叫
 * HTMLUnknownElement，判据完全一致）。没见过的卡不需要往里加任何一行就是对的。
 */
const HTML_NON_PROSE_TAGS = new Set([
	"html",
	"head",
	"body",
	"style",
	"script",
	"title",
	"meta",
	"link",
	"base",
	"template",
	"noscript",
]);

/** HTML5 void 非正文元素（无闭合标签，禁止按悬挂块吞到文末逃逸过滤） */
const HTML_VOID_NON_PROSE_TAGS = new Set(["meta", "link", "base"]);

/** 是不是「内容不是正文文字」的 HTML 元素（见 HTML_NON_PROSE_TAGS） */
function isHtmlNonProseTag(tag: string): boolean {
	return HTML_NON_PROSE_TAGS.has(tag.trim().toLowerCase());
}

/** 标签名：字母/中文起头，允许数字 _ - . 与中文（兼容 <haurki准则> <draft_notes>） */
const TAG_NAME = String.raw`[A-Za-z_\u4e00-\u9fff][\w\u4e00-\u9fff.\-~]*`;

/** 开标签（非闭合、非注释、非 DOCTYPE） */
const OPEN_TAG_RE = new RegExp(`<(${TAG_NAME})(\\s[^>]*)?>`, "g");

// —— 名称模式（类，不是枚举每一个标签）——
/** 思考 / 草稿 / 分析 → 折叠 */
const FOLD_NAME_RE =
	/^(?:thinking|think|thoughts?|draft(?:_?notes)?|reasoning|reason(?:ing)?|analysis|analy[sz]e|descriptive_?analysis|cot|chain_?of_?thought|scaffold|memo|notes?|推演|思考|思维|草稿|分析|笔记|备忘|内心推演)$/i;
/** 系统提示 / 协议回显标签 → 整块扔掉 */
const STRIP_NAME_RE = /^(?:haurki|haurki准则|jailbreak|system_?prompt|oai_?system|anti_?reject)$/i;

/**
 * 「只在送模历史整块剥、显示层照常」的标签（小写）。
 *
 * 预设格式栈（w2g/catsay/UpdateVariable…）是**用户要看的产出**，
 * 但留在历史里会成为往拍模仿源，故本 Set 只影响 cleanAssistantText，不影响显示层。
 *
 * 内置基线 + 运行时追加：内置项不随 resetDisplayTagExtras 清空——
 * 扩展与 server 各持一份模块实例（jiti 二象性），靠注册会漏在其中一侧。
 */
const HISTORY_STRIP_BUILTIN = ["w2g", "catsay", "updatevariable", "jsonpatch", "analysis", "draftnotes", "wfeeling"];
const historyOnlyStrip = new Set<string>(HISTORY_STRIP_BUILTIN);

export function resetDisplayTagExtras(): void {
	// 内置格式栈保底，只清运行时追加项
	historyOnlyStrip.clear();
	for (const t of HISTORY_STRIP_BUILTIN) historyOnlyStrip.add(t);
}

/** 注册「历史剥、显示留」标签——不影响 classifyTag 的显示判定 */
export function addHistoryStripTags(tags: Iterable<string>): void {
	for (const t of tags) {
		const n = normalizeTagName(t);
		if (n) historyOnlyStrip.add(n);
	}
}

/**
 * 从预设/卡自带的 `regex_scripts` 自动发现「对 AI 隐藏并清空」的标签名（纯数据驱动，零作者词表）：
 * 仅提取未禁用、作用于 AI 输出（placement=2）、标为 promptOnly、replaceString 为空且无 maxDepth 限定的
 * `<tag>` / `<(tag1|tag2)>` 清空类规则，供 `cleanAssistantText` 剥除作者非正文附页/思维块。
 */
export function extractHistoryStripTagsFromRegexScripts(scripts: unknown[]): string[] {
	if (!Array.isArray(scripts)) return [];
	const out = new Set<string>();
	for (const item of scripts) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		if (r.disabled === true || r.promptOnly !== true) continue;
		if (typeof r.replaceString === "string" && r.replaceString.trim() !== "") continue;
		if (typeof r.maxDepth === "number" && Number.isFinite(r.maxDepth)) continue;
		const placement = Array.isArray(r.placement) ? r.placement : [];
		if (!placement.includes(2)) continue;
		const rawRe = typeof r.findRegex === "string" ? r.findRegex : "";
		if (!rawRe) continue;

		// 匹配常见单标签或分组标签：<tag> / <(a|b)> / <\/(think_?fox~?)>
		for (const m of rawRe.matchAll(/<(?:\\?\/)?\(?([A-Za-z_一-鿿][\w一-鿿.\-|?~]*)\)?/g)) {
			const group = m[1] ?? "";
			for (const part of group.split("|")) {
				const rawPart = part.replace(/[*+()\\]/g, "").trim();
				const base = rawPart.replace(/\?/g, "");
				const variants = rawPart.endsWith("~?") ? [base, base.slice(0, -1)] : [base];
				for (const v of variants) {
					if (v.length >= 2 && !isHtmlNonProseTag(v) && !/^(?:content|body|game|story|text|narrative)$/i.test(v)) {
						out.add(v);
					}
				}
			}
		}
	}
	return [...out];
}

/** 该标签是否「只在历史剥」 */
function isHistoryStripTag(tag: string): boolean {
	const raw = tag.trim();
	const norm = normalizeTagName(raw);
	return historyOnlyStrip.has(norm) || historyOnlyStrip.has(raw.toLowerCase());
}

function normalizeTagName(tag: string): string {
	return tag.trim().toLowerCase().replace(/_/g, "");
}

/** 名称 → 策略（先 HTML 非正文，再模式，默认 unwrap） */
export function classifyTag(tag: string): TagPolicy {
	const raw = tag.trim();
	const norm = normalizeTagName(raw);
	if (!norm) return "unwrap";
	// HTML 规范里「内容不是正文」的元素：原样留着交给浏览器，绝不剥壳（见 HTML_NON_PROSE_TAGS）
	if (isHtmlNonProseTag(raw)) return "keep";
	// 模式匹配用「去下划线」与原文各试一次
	if (FOLD_NAME_RE.test(raw) || FOLD_NAME_RE.test(norm)) return "fold";
	if (STRIP_NAME_RE.test(raw) || STRIP_NAME_RE.test(norm)) return "strip";
	return "unwrap";
}

export interface TaggedBlock {
	tag: string;
	policy: TagPolicy;
	body: string;
	/** 含开闭标签的原文切片 */
	raw: string;
	start: number;
	end: number;
	/** 无闭合、吃到文末 */
	hanging: boolean;
}

/** 扫描全文顶层成对/悬挂标签（不解析嵌套树，按出现顺序） */
export function scanTaggedBlocks(text: string): TaggedBlock[] {
	const blocks: TaggedBlock[] = [];
	if (!text) return blocks;
	OPEN_TAG_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	const opens: Array<{ tag: string; openStart: number; openEnd: number }> = [];
	while ((m = OPEN_TAG_RE.exec(text)) !== null) {
		// 跳过闭合误匹配（OPEN 已不含 /）
		opens.push({ tag: m[1], openStart: m.index, openEnd: m.index + m[0].length });
	}
	// 贪心：每个开标签找其后第一个同名闭合；已被前块覆盖的跳过
	let cursor = 0;
	for (const o of opens) {
		if (o.openStart < cursor) continue;
		if (HTML_VOID_NON_PROSE_TAGS.has(o.tag.toLowerCase())) {
			blocks.push({
				tag: o.tag,
				policy: classifyTag(o.tag),
				body: "",
				raw: text.slice(o.openStart, o.openEnd),
				start: o.openStart,
				end: o.openEnd,
				hanging: false,
			});
			cursor = o.openEnd;
			continue;
		}
		const closeRe = new RegExp(`</${escapeReg(o.tag)}\\s*>`, "i");
		const rest = text.slice(o.openEnd);
		const cm = closeRe.exec(rest);
		if (cm && cm.index >= 0) {
			const body = rest.slice(0, cm.index);
			const end = o.openEnd + cm.index + cm[0].length;
			blocks.push({
				tag: o.tag,
				policy: classifyTag(o.tag),
				body,
				raw: text.slice(o.openStart, end),
				start: o.openStart,
				end,
				hanging: false,
			});
			cursor = end;
		} else {
			// 悬挂：从开标签吃到文末（仅当这是最后一个未覆盖开标签）
			blocks.push({
				tag: o.tag,
				policy: classifyTag(o.tag),
				body: text.slice(o.openEnd),
				raw: text.slice(o.openStart),
				start: o.openStart,
				end: text.length,
				hanging: true,
			});
			cursor = text.length;
			break;
		}
	}
	return blocks;
}

const escapeReg = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function tidyWhitespace(text: string): string {
	return text
		.replace(/[ \t]+$/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * 按策略改写全文（多轮至稳定，处理「外壳 unwrap 后内层 thinking 才暴露」）。
 * - fold/strip：删除整块（fold 的 body 另收集）
 * - unwrap：只留 body
 */
function applyPolicies(
	text: string,
	opts: { collectFold: boolean; stripHistoryOnly?: boolean },
): { text: string; foldParts: string[] } {
	const foldParts: string[] = [];
	/** keep 块的暂存：占位后续轮次不再扫描作者产物（见下方 changed 处的说明） */
	const kept: string[] = [];
	const keepToken = (i: number) => `${i}`;
	let t = text;
	for (let pass = 0; pass < 8; pass++) {
		const blocks = scanTaggedBlocks(t);
		if (blocks.length === 0) break;
		let out = "";
		let cursor = 0;
		let changed = false;
		for (const b of blocks) {
			if (b.start > cursor) out += t.slice(cursor, b.start);
			// 「历史剥、显示留」：只在历史路径整块扔，显示路径按原策略走
			const policy = opts.stripHistoryOnly && isHistoryStripTag(b.tag) ? "strip" : b.policy;
			if (policy === "keep") {
				// 显示侧：原样交给浏览器（不剥壳、不进内层扫描——里面是作者的东西）。
				// **换成占位符**而不是直接回填原文：作者界面动辄十几 KB，且 JS 字符串里满是
				// `<div …>` 字样会被当成开标签，留在文本里会让后续每一轮重扫一遍
				// （实测整套测试 2.2s → 55s）。占位后下一轮就没有块可扫，当轮即收敛。
				// 送模侧沿用旧行为（本刀只改显示侧，不动 token 账）。
				if (opts.stripHistoryOnly) {
					out += b.body;
				} else {
					out += keepToken(kept.length);
					kept.push(b.raw);
				}
				changed = true;
			} else if (policy === "fold") {
				const body = b.body.trim();
				if (opts.collectFold && body) foldParts.push(body);
				changed = true;
			} else if (policy === "strip") {
				changed = true;
			} else {
				// unwrap：内容进正文（内层标签下轮再处理）
				out += b.body;
				changed = true;
			}
			cursor = b.end;
		}
		if (cursor < t.length) out += t.slice(cursor);
		t = out;
		if (!changed) break;
	}
	// 还原 keep 块（占位符互不嵌套；倒序只为与 stash 顺序一致）
	for (let i = kept.length - 1; i >= 0; i--) {
		t = t.split(keepToken(i)).join(kept[i]!);
	}
	return { text: t, foldParts };
}

/** 历史送模：fold/strip 整块扔；unwrap 拆包留内容；格式栈标签（catsay 等）另行整块剥 */
export function cleanAssistantText(text: string): string {
	let t = applyPolicies(text, { collectFold: false, stripHistoryOnly: true }).text;
	// HTML 注释（导演旁注，兼容 HTML5 非标准 --!> 闭合）
	t = t.replace(/<!--[\s\S]*?--!?>/g, "");
	return tidyWhitespace(t);
}

/**
 * 显示层：fold→思维链另抽；strip 扔；其余 unwrap。
 * 另：HTML 注释、单独成行的「### 正文」类分隔。
 *
 * 标签 unwrap 后留下的 ```…``` 围栏**故意保留**：前端 markdown 渲染成代码块，
 * 与正文区分（Options 卡等）；不在服务端剥掉。
 *
 * **注意**：卡显示正则（stateN→HTML 等）必须在本函数**之前**应用
 * （见 prepareDisplayText），否则 unwrap 会先拆掉正则要匹配的标记。
 */
export function displayAssistantText(text: string): string {
	let t = applyPolicies(text, { collectFold: false }).text;
	t = t.replace(/<!--[\s\S]*?--!?>/g, "");
	t = t.replace(/^\s*#{1,6}\s*正文\s*$/gim, "");
	t = t.replace(/^\s*#{1,6}\s*(thinking|draft|notes?|思维|草稿)\s*$/gim, "");
	// 残留空标签行（作者正则更早一步已跑过；到这里还剩的就是没人认领的裸标签，剥掉）。
	// **例外**：HTML 规范里内容不是正文的元素（`<head>`/`<style>`/`<script>`…）。它们单独成行
	// 是界面的常态，删掉这一行就等于把 CSS/JS 的壳拆了、内容裸奔上屏——8/25 的第二刀。
	// `/?>`：自闭合写法也算残留标签。原先 `<foo />`（有空格）被清掉、`<foo/>`（无空格）却当文字
	// 印上屏，这个区别毫无道理——浏览器对未知元素两种都渲染成空（酒馆零标签名单就是靠这个）。
	// 8/26 实证：depth 限定把面板规则筛掉后，开场白里作者手写的 `<StatusPlaceHolderImpl/>`
	// 就这么以源码形态出现在屏幕上（`<br/>` 同病，而 `<br>` 早就被清）。
	t = t.replace(new RegExp(`^\\s*</?(${TAG_NAME})(\\s[^>]*)?/?>\\s*$`, "gim"), (m, tag: string) =>
		isHtmlNonProseTag(tag) ? m : "",
	);
	return tidyWhitespace(t);
}

/** wire / 显示管线注入的一档皮肤 */
export type DisplaySkin = {
	rules: DisplayRule[];
	charName: string;
	userName: string;
	/**
	 * 梨园已接管本卡的 MVU 树，**且本条是最新一条**——显示侧据此补挂面板挂载点
	 * （见 src/mvu.ts 的 mountMvuPanel：MVU 插件干的那一步在梨园没有主人）。
	 * 由调用方置位（server/main.ts 看 state.mvu），并由 skinAtDepth 在非最新的深度上清掉。
	 */
	mvu?: boolean;
};

/**
 * 皮肤按消息深度收窄(酒馆 depth：0＝最新)。
 * 没有深度限定 / 没有 skin 时原样返回同一个对象——不制造无谓的新引用。
 *
 * 顺带把 `mvu` 收窄到 depth 0：面板读的是**当前**那棵树，画到历史消息上就是对历史撒谎
 * （酒馆的 MVU 每条消息各存一份快照，梨园只持有当前一棵）。
 */
export function skinAtDepth(skin: DisplaySkin | null | undefined, depth: number): DisplaySkin | null {
	if (!skin?.rules?.length) return skin ?? null;
	const rules = hasDepthLimits(skin.rules) ? rulesAtDepth(skin.rules, depth) : skin.rules;
	const mvu = skin.mvu === true && depth === 0;
	if (rules === skin.rules && mvu === (skin.mvu === true)) return skin;
	return { ...skin, rules, mvu };
}

/**
 * 皮肤产物是否已是 HTML 界面载荷——此后禁止再跑标签 unwrap（会撕碎 div/script）。
 */
export function isHtmlDisplayPayload(text: string): boolean {
	if (!text) return false;
	if (isFullPageHtmlPayload(text)) return true;
	// 皮肤包的大块 styled div（部分社区皮肤包的状态栏等）
	if (/<div\b[^>]*\bstyle\s*=/i.test(text) && /<\/div>/i.test(text) && text.length > 60) return true;
	return false;
}

/** 整页 HTML（doctype/html/head/body 文档或围栏 HTML 块）——只有这种才允许跳过全部显示层策略 */
function isFullPageHtmlPayload(text: string): boolean {
	if (!text) return false;
	const t = text.trim();
	// 围栏 HTML 块（与前端 htmlEmbed 共用 findFencedHtmlBlock，不再用非贪婪正则在嵌套围栏处截断）
	if (findFencedHtmlBlock(text)) return true;
	// 裸整页
	const head = t.slice(0, 80).toLowerCase();
	if (head.startsWith("<!doctype html") || head.startsWith("<html")) return true;
	// 裸整页 / 省壳文档 + 短前言（容忍【开场 · 卡名】等前置文本）
	if (/(?:^|\n)[ \t]*(?:<!doctype\s+html|<html[\s>])/i.test(text) && /<\/html\s*>/i.test(text)) return true;
	if (/(?:^|\n)[ \t]*<(?:head|body)(?=[\s>])/i.test(text) && /<\/body\s*>/i.test(text)) return true;
	return false;
}

/** 占位符：私用区字符包裹序号，正常文本不可能撞车 */
const skinDivToken = (i: number) => `${i}`;

/**
 * 把皮肤产出的 styled div 块（含嵌套）换成占位符暂存，避免被标签策略撕碎；
 * 过滤完成后按占位符原样还原。不成对的残块原样留下不保护。
 */
function protectSkinDivs(text: string, stash: string[]): string {
	const startRe = /<div\b[^>]*\b(?:style|class)\s*=/gi;
	let out = "";
	let i = 0;
	for (;;) {
		startRe.lastIndex = i;
		const m = startRe.exec(text);
		if (!m) {
			out += text.slice(i);
			break;
		}
		out += text.slice(i, m.index);
		const tokenRe = /<div\b|<\/div\s*>/gi;
		tokenRe.lastIndex = m.index + 1;
		let depth = 1;
		let end = -1;
		let tk: RegExpExecArray | null;
		while ((tk = tokenRe.exec(text))) {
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
			out += text.slice(m.index);
			break;
		}
		out += skinDivToken(stash.length);
		stash.push(text.slice(m.index, end));
		i = end;
	}
	return out;
}

/**
 * 保护标准 HTML 折叠块 `<details>...</details>`（如无正则卡的原生折叠状态栏）：
 * - 带自定义 `style=`/`class=`/`<script>`/`<style>`/`<div>`/`<table>` 的皮肤折叠块原样暂存交给前端 HtmlFrame；
 * - 纯内容折叠块保留外层 `<details>` 与 `<summary>`，内部未知自定义外壳（如 `<StatusBlock>`）顺手走
 *   `displayAssistantText` 剥净标签只留清晰文本，前端即可渲染为原生精致折卡而不拆散摊平。
 */
function sanitizePlainDetailsBlock(raw: string): string {
	const styledOrComplex =
		raw.includes("\uE000") ||
		/<(script|style|div|table|section|article|iframe|svg|canvas|button|form)\b/i.test(raw) ||
		/\b(?:style|class|on[a-z]+)\s*=/i.test(raw);
	if (styledOrComplex) return raw;
	const openMatch = /^<details\b([^>]*)>/i.exec(raw);
	const closeMatch = /<\/details\s*>$/i.exec(raw);
	if (!openMatch || !closeMatch) return raw;
	const attrs = openMatch[1] ?? "";
	const inner = raw.slice(openMatch[0].length, raw.length - closeMatch[0].length);
	const sumMatch = /<summary\b[^>]*>([\s\S]*?)<\/summary\s*>/i.exec(inner);
	let summaryHtml = "";
	let bodyRaw = inner;
	if (sumMatch) {
		const cleanSum = displayAssistantText(sumMatch[1] ?? "").replace(/\s+/g, " ").trim();
		summaryHtml = `<summary>${cleanSum}</summary>`;
		bodyRaw = `${inner.slice(0, sumMatch.index)}\n${inner.slice(sumMatch.index + sumMatch[0].length)}`;
	}
	const cleanBody = displayAssistantText(bodyRaw).trim();
	const parts = [summaryHtml, cleanBody].filter(Boolean).join("\n");
	return `<details${attrs}>\n${parts}\n</details>`;
}

function protectDetailsBlocks(text: string, stash: string[]): string {
	const startRe = /<details\b[^>]*>/gi;
	let out = "";
	let i = 0;
	for (;;) {
		startRe.lastIndex = i;
		const m = startRe.exec(text);
		if (!m) {
			out += text.slice(i);
			break;
		}
		out += text.slice(i, m.index);
		const tokenRe = /<details\b[^>]*>|<\/details\s*>/gi;
		tokenRe.lastIndex = m.index + m[0].length;
		let depth = 1;
		let end = -1;
		let tk: RegExpExecArray | null;
		while ((tk = tokenRe.exec(text))) {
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
			out += text.slice(m.index);
			break;
		}
		const block = sanitizePlainDetailsBlock(text.slice(m.index, end));
		// 确保还原时位于独立行，供前端 splitTopLevelBlocks 准确认领
		const needLeadNl = out.length > 0 && !out.endsWith("\n");
		const nextChar = text[end];
		const needTrailNl = nextChar !== undefined && nextChar !== "\n" && nextChar !== "\r";
		out += `${needLeadNl ? "\n" : ""}${skinDivToken(stash.length)}${needTrailNl ? "\n" : ""}`;
		stash.push(block);
		i = end;
	}
	return out;
}

/**
 * 上屏正文唯一入口（wire narrative/greeting/import）：
 * 1) **先** apply 卡显示正则（标记仍在）
 * 2) **纯**整页 HTML 载荷（前后无叙事）→ 原样交出（前端 HtmlFrame）
 * 3) 整页 HTML / 皮肤 div / 原生 `<details>` 顺序占位保护后照常过滤（thinking/注释不得漏网），再统一还原
 * 4) 其余 displayAssistantText（fold/strip/unwrap）
 */
export function prepareDisplayText(text: string, skin?: DisplaySkin | null): string {
	if (!text) return "";
	let t = text;
	if (skin?.rules?.length) {
		// MVU 面板挂载点：卡声明了它、正文里没有、且本卡的树归梨园管（最新一条）→ 补一个。
		// 必须在皮肤正则**之前**，它就是给正则吃的。
		if (skin.mvu) t = mountMvuPanel(t, skin.rules);
		t = applySkinKeepingBody(t, skin.rules, { charName: skin.charName, userName: skin.userName });
	}
	// 整段就是界面（前后无叙事）：原样交出，不拆
	if (isFullPageHtmlPayload(t) && isBareFullPagePayload(t)) {
		return t;
	}
	const stash: string[] = [];
	let protectedText = t;
	if (isFullPageHtmlPayload(protectedText)) {
		protectedText = protectFullPageBlocks(protectedText, stash);
	}
	// 先保护 <details> 再保护独立带样式 <div>，防止 protectSkinDivs 先把 <details> 内部 <div style=...> 换成占位符导致误判为纯内容折卡
	if (/<details\b/i.test(protectedText) && /<\/details\s*>/i.test(protectedText)) {
		protectedText = protectDetailsBlocks(protectedText, stash);
	}
	if (/<div\b[^>]*\b(?:style|class)\s*=/i.test(protectedText) && /<\/div>/i.test(protectedText)) {
		protectedText = protectSkinDivs(protectedText, stash);
	}
	let cleaned = displayAssistantText(protectedText);
	for (let i = stash.length - 1; i >= 0; i--) {
		cleaned = cleaned.split(skinDivToken(i)).join(stash[i]!);
	}
	return cleaned;
}

/** 整段（trim 后）恰好就是整页 HTML / 围栏整页，前后无叙事——才允许跳过全部策略 */
function isBareFullPagePayload(text: string): boolean {
	const t = text.trim();
	const head = t.slice(0, 80).toLowerCase();
	// 裸整页：doctype/html 开头且 </html> 收尾
	if ((head.startsWith("<!doctype html") || head.startsWith("<html")) && /<\/html\s*>\s*$/i.test(t)) return true;
	// 省壳裸文档：<head>/<body> 开头且 </body> 收尾
	if (/^<(?:head|body)(?=[\s>])/i.test(head) && /<\/body\s*>\s*$/i.test(t)) return true;
	// 围栏整页：复用 findFencedHtmlBlock，容忍完整 HTML 文档内部含嵌套 ``` 围栏
	const fenced = findFencedHtmlBlock(t);
	if (fenced && fenced.start === 0 && fenced.end === t.length) return true;
	return false;
}

/**
 * 把「围栏 HTML / 整页 HTML」块换成占位符暂存，避免被标签策略撕碎；过滤后按占位符还原。
 * 与前端 htmlEmbed 共用 findFencedHtmlBlock，杜绝嵌套围栏被非贪婪正则提前截断。
 */
function protectFullPageBlocks(text: string, stash: string[]): string {
	// 1. 围栏 HTML 块按 findFencedHtmlBlock 逐段占位（完整文档会跨越内部嵌套 ``` 直至 </html>）
	let out = "";
	let cursor = 0;
	for (;;) {
		const hit = findFencedHtmlBlock(text, cursor);
		if (!hit) {
			out += text.slice(cursor);
			break;
		}
		out += text.slice(cursor, hit.start);
		const token = skinDivToken(stash.length);
		stash.push(text.slice(hit.start, hit.end));
		out += token;
		cursor = hit.end;
	}
	// 2. 裸整页段（无围栏）：<!doctype …</html>
	out = out.replace(/<!doctype\s+html[\s\S]*?<\/html\s*>/gi, (m) => {
		const token = skinDivToken(stash.length);
		stash.push(m);
		return token;
	});
	// 3. 裸整页段：直接 `<html>` 开头、没写 doctype
	out = out.replace(/<html[\s>][\s\S]*?<\/html\s*>/gi, (m) => {
		const token = skinDivToken(stash.length);
		stash.push(m);
		return token;
	});
	// 4. 省壳裸文档：`<head>...</body>` 或 `<body>...</body>`（如无围栏远程加载器）
	out = out.replace(/(?:^|\n)([ \t]*<(?:head|body)(?=[\s>])[\s\S]*?<\/body\s*>)/gi, (whole, body: string) => {
		const lead = whole.slice(0, whole.length - body.length);
		const token = skinDivToken(stash.length);
		stash.push(body);
		return `${lead}${token}`;
	});
	return out;
}

/**
 * 抽出应进 UI「思维链」折叠的内容（fold 策略块）。
 */
export function extractScaffoldThinking(text: string): string {
	const { foldParts } = applyPolicies(text, { collectFold: true });
	return foldParts
		.join("\n\n---\n\n")
		.replace(new RegExp(`^\\s*</?(${TAG_NAME})(\\s[^>]*)?>\\s*$`, "gim"), "")
		.trim();
}

