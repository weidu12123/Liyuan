/**
 * 对话流轻量 markdown 切分（纯函数，可 node:test）。
 *
 * 不全量 CommonMark：覆盖讨论区与扮演流可读所需的完整子集，且不误伤小说正文。
 * - 围栏代码块 ``` / ```lang … ```
 * - GFM 管道表格（预设「角色表」、对照表等）
 * - 字母选项列表 A. B. C.（预设「他人推动」等，连续升序 ≥3 项才认，防误伤正文）
 * - 引用块（行首 `>`）、标题（`#`~`####`）、水平分割线（`---`）、无序/有序列表（含缩进嵌套）
 * - 行内：`` `代码` `` / `**粗体**` / `~~删除线~~` / 安全链接 / `*动作斜体*` / 对白着色（splitRpInline）
 *
 * Options 等标签在服务端 unwrap 后常留下无 lang 围栏；此处收成代码块，
 * 围栏字符本身不显示，块有独立底色与正文区分。
 */

export interface MdListItem {
	text: string;
	/** 缩进层级（0 起，每 2 空格或 1 Tab 进 1 级，上限 3） */
	depth: number;
	/** 该项自身是否有序（支持有序列表内嵌套无序子项，反之亦然） */
	ordered: boolean;
}

export type MdPart =
	| { kind: "text"; text: string }
	| { kind: "code"; lang: string; code: string }
	| { kind: "heading"; level: 1 | 2 | 3 | 4; text: string }
	| { kind: "hr" }
	| { kind: "list"; ordered: boolean; start?: number; items: MdListItem[] }
	| { kind: "table"; header: string[]; rows: string[][] }
	| { kind: "blockquote"; lines: string[] }
	| { kind: "options"; items: { key: string; text: string }[] };

/** 管道行 → 单元格（去首尾空管道；不处理转义 \| ——预设表格不用它） */
function splitCells(line: string): string[] {
	let t = line.trim();
	if (t.startsWith("|")) t = t.slice(1);
	if (t.endsWith("|")) t = t.slice(0, -1);
	return t.split("|").map((c) => c.trim());
}

/** 是否表头分隔行：| --- | :---: | …（至少一个 -，只含 - : | 空格） */
function isTableSeparator(line: string): boolean {
	const t = line.trim();
	if (!/^\|?[\s:|-]+\|?$/.test(t)) return false;
	if (!t.includes("-")) return false;
	// 每格都必须是 :?-+:? 形态
	return splitCells(t).every((c) => /^:?-+:?$/.test(c) && c.length > 0);
}

/** 选项行：A. / A、 / A．开头（半角句点/顿号/全角句点），键为单个大写字母 */
const OPTION_LINE_RE = /^\s*([A-Z])[.、．]\s*(\S.*)$/;

/** 行首 `>`（允许缩进与紧跟一个空格）——markdown 引用块 */
const QUOTE_LINE_RE = /^[ \t]{0,3}>[ \t]?/;

/** 标题行：# ~ #### 后必须跟空白，避免误伤 #标签 / #1 */
const HEADING_LINE_RE = /^[ \t]{0,3}(#{1,4})[ \t]+(.+?)[ \t]*#*$/;

/** 水平分割线：独占一行至少 3 个 - / * / _ */
const HR_LINE_RE = /^[ \t]{0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

/** 无序列表行：- / * / + 后跟至少一个空白与非空文本 */
const UL_LINE_RE = /^([ \t]*)([-*+])[ \t]+(\S.*)$/;

/** 有序列表行：数字 + ./） 后跟至少一个空白与非空文本 */
const OL_LINE_RE = /^([ \t]*)(\d+)[.)][ \t]+(\S.*)$/;

function indentWidth(raw: string): number {
	let w = 0;
	for (let i = 0; i < raw.length; i++) w += raw[i] === "\t" ? 2 : 1;
	return w;
}

function matchListLine(line: string): { ordered: boolean; indent: number; start?: number; text: string } | null {
	const u = UL_LINE_RE.exec(line);
	if (u) return { ordered: false, indent: indentWidth(u[1]), text: u[3].trim() };
	const o = OL_LINE_RE.exec(line);
	if (o) return { ordered: true, indent: indentWidth(o[1]), start: Number(o[2]), text: o[3].trim() };
	return null;
}

type LineRun =
	| { kind: "table"; start: number; end: number; header: string[]; rows: string[][] }
	| { kind: "blockquote"; start: number; end: number; lines: string[] }
	| { kind: "options"; start: number; end: number; items: { key: string; text: string }[] }
	| { kind: "heading"; start: number; end: number; level: 1 | 2 | 3 | 4; text: string }
	| { kind: "hr"; start: number; end: number }
	| { kind: "list"; start: number; end: number; ordered: boolean; listStart?: number; items: MdListItem[] };

/** 在行数组里找下一个结构块（从 from 行起）；找不到返回 null */
function findNextRun(lines: string[], from: number): LineRun | null {
	for (let i = from; i < lines.length; i++) {
		const line = lines[i];
		// 表格：本行含 | 且下一行是分隔行，且列数一致（≥2 列才算表，单列多是竖线装饰）
		if (i + 1 < lines.length && line.includes("|") && isTableSeparator(lines[i + 1])) {
			const header = splitCells(line);
			const sepCols = splitCells(lines[i + 1]).length;
			if (header.length >= 2 && header.length === sepCols) {
				const rows: string[][] = [];
				let j = i + 2;
				while (j < lines.length && lines[j].includes("|") && lines[j].trim() !== "") {
					const cells = splitCells(lines[j]);
					// 列数容错：截断/补空对齐表头
					rows.push(header.map((_, k) => cells[k] ?? ""));
					j++;
				}
				return { kind: "table", start: i, end: j, header, rows };
			}
		}
		// 选项列表：从 A 起严格升序，允许项间单空行，≥3 项
		const m = OPTION_LINE_RE.exec(line);
		if (m && m[1] === "A") {
			const items: { key: string; text: string }[] = [];
			let j = i;
			let expect = 65; // "A"
			while (j < lines.length) {
				const cur = lines[j];
				if (cur.trim() === "") {
					// 允许一个空行分组（截图形态：D 与 E 之间空行）；连续空行或其后非选项则止
					const nm = j + 1 < lines.length ? OPTION_LINE_RE.exec(lines[j + 1]) : null;
					if (nm && nm[1].charCodeAt(0) === expect) {
						j++;
						continue;
					}
					break;
				}
				const om = OPTION_LINE_RE.exec(cur);
				if (!om || om[1].charCodeAt(0) !== expect) break;
				items.push({ key: om[1], text: om[2].trim() });
				expect++;
				j++;
			}
			if (items.length >= 3) {
				return { kind: "options", start: i, end: j, items };
			}
		}
		// 引用块：连续的行首 `>`（放在表格/选项之后判，两者的既有行为逐字不变）。
		if (QUOTE_LINE_RE.test(line)) {
			const quoted: string[] = [];
			let j = i;
			while (j < lines.length && QUOTE_LINE_RE.test(lines[j])) {
				quoted.push(lines[j].replace(QUOTE_LINE_RE, ""));
				j++;
			}
			return { kind: "blockquote", start: i, end: j, lines: quoted };
		}
		// 标题：# ~ ####
		const hm = HEADING_LINE_RE.exec(line);
		if (hm) {
			const level = hm[1].length as 1 | 2 | 3 | 4;
			return { kind: "heading", start: i, end: i + 1, level, text: hm[2].trim() };
		}
		// 分割线：--- / *** / ___
		if (HR_LINE_RE.test(line)) {
			return { kind: "hr", start: i, end: i + 1 };
		}
		// 无序 / 有序列表（支持缩进子项、续行与项间单空行）
		const lm = matchListLine(line);
		if (lm) {
			const ordered = lm.ordered;
			const baseIndent = lm.indent;
			const listStart = lm.start;
			const items: MdListItem[] = [{ text: lm.text, depth: 0, ordered }];
			let j = i + 1;
			while (j < lines.length) {
				const cur = lines[j];
				if (cur.trim() === "") {
					const nextMatch = j + 1 < lines.length ? matchListLine(lines[j + 1]) : null;
					if (nextMatch && (nextMatch.indent > baseIndent || nextMatch.ordered === ordered)) {
						j++;
						continue;
					}
					break;
				}
				const nextItem = matchListLine(cur);
				if (nextItem) {
					const depth = Math.min(3, Math.max(0, Math.floor((nextItem.indent - baseIndent) / 2)));
					if (depth === 0 && nextItem.ordered !== ordered) break;
					items.push({ text: nextItem.text, depth, ordered: nextItem.ordered });
					j++;
					continue;
				}
				// 缩进续行（非新块标记）并入上一项
				const lead = /^([ \t]+)/.exec(cur);
				if (
					lead &&
					indentWidth(lead[1]) >= baseIndent + 2 &&
					!HEADING_LINE_RE.test(cur) &&
					!QUOTE_LINE_RE.test(cur) &&
					!HR_LINE_RE.test(cur)
				) {
					items[items.length - 1]!.text += `\n${cur.trim()}`;
					j++;
					continue;
				}
				break;
			}
			return { kind: "list", start: i, end: j, ordered, listStart, items };
		}
	}
	return null;
}

/** 在纯文本段内切出结构块（供 splitMarkdownParts 的 text 段二次细分） */
export function splitTextRuns(text: string): MdPart[] {
	if (!text) return [];
	const lines = text.split(/\r?\n/);
	const out: MdPart[] = [];
	let cursor = 0;
	for (;;) {
		const run = findNextRun(lines, cursor);
		if (!run) break;
		if (run.start > cursor) {
			const chunk = lines.slice(cursor, run.start).join("\n");
			if (chunk.trim()) out.push({ kind: "text", text: chunk });
		}
		if (run.kind === "table") {
			out.push({ kind: "table", header: run.header, rows: run.rows });
		} else if (run.kind === "blockquote") {
			out.push({ kind: "blockquote", lines: run.lines });
		} else if (run.kind === "heading") {
			out.push({ kind: "heading", level: run.level, text: run.text });
		} else if (run.kind === "hr") {
			out.push({ kind: "hr" });
		} else if (run.kind === "list") {
			out.push({
				kind: "list",
				ordered: run.ordered,
				...(run.listStart !== undefined && run.listStart !== 1 ? { start: run.listStart } : {}),
				items: run.items,
			});
		} else {
			out.push({ kind: "options", items: run.items });
		}
		cursor = run.end;
	}
	if (cursor < lines.length) {
		const rest = lines.slice(cursor).join("\n");
		if (rest.trim()) out.push({ kind: "text", text: rest });
	}
	return out.length > 0 ? out : [{ kind: "text", text }];
}

/**
 * 切出 markdown 围栏代码块；未闭合围栏当普通文本。
 * 仅认行首 ```（起点为 0 或前一字符为换行）。
 * 围栏外的文本段再细分表格/标题/列表/引用/选项块。
 */
export function splitMarkdownParts(text: string): MdPart[] {
	if (!text) return [];
	const re = /```([^\n`]*)\r?\n([\s\S]*?)\r?\n```[ \t]*/g;
	const parts: MdPart[] = [];
	const pushText = (t: string) => {
		if (t) parts.push(...splitTextRuns(t));
	};
	let last = 0;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		// 行首约束
		if (m.index > 0 && text[m.index - 1] !== "\n") {
			continue;
		}
		if (m.index > last) {
			pushText(text.slice(last, m.index));
		}
		parts.push({
			kind: "code",
			lang: (m[1] ?? "").trim(),
			code: (m[2] ?? "").replace(/\s+$/g, ""),
		});
		last = m.index + m[0].length;
		// 闭合后多余换行并入下一段起点，避免代码块后多一空段
		if (text[last] === "\r" && text[last + 1] === "\n") last += 2;
		else if (text[last] === "\n") last += 1;
		re.lastIndex = last;
	}
	if (last < text.length) {
		pushText(text.slice(last));
	}
	return parts.length > 0 ? parts : [{ kind: "text", text }];
}

export type InlineToken =
	| { kind: "plain"; text: string }
	| { kind: "code"; text: string }
	| { kind: "strong"; text: string }
	| { kind: "em"; text: string }
	| { kind: "del"; text: string }
	| { kind: "link"; text: string; href: string }
	| { kind: "quote"; text: string };

const INLINE_RE =
	/(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]\n]+\]\((?:https?:\/\/|mailto:)[^)\s]+\)|\*[^*\n]+\*|"[^"\n]+"|“[^”\n]+”|「[^」\n]+」)/g;

/**
 * 行内 RP/markdown 标记：`` `行内代码` ``（最优先，防内部引号/星号被误切）、
 * **粗体**（吃掉星号）、~~删除线~~、安全外链、[文字](url)、*动作*（斜体）、
 * "对白"/“对白”/「对白」（保留引号着色）。纯函数供 Messages.renderRp 与测试。
 */
export function splitRpInline(line: string): InlineToken[] {
	const parts = line.split(INLINE_RE);
	const out: InlineToken[] = [];
	for (const p of parts) {
		if (!p) continue;
		if (p.startsWith("`") && p.endsWith("`") && p.length > 2) {
			out.push({ kind: "code", text: p.slice(1, -1) });
		} else if (p.startsWith("**") && p.endsWith("**") && p.length > 4) {
			out.push({ kind: "strong", text: p.slice(2, -2) });
		} else if (p.startsWith("~~") && p.endsWith("~~") && p.length > 4) {
			out.push({ kind: "del", text: p.slice(2, -2) });
		} else if (p.startsWith("[") && p.endsWith(")")) {
			const lm = /^\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)$/.exec(p);
			if (lm) out.push({ kind: "link", text: lm[1], href: lm[2] });
			else out.push({ kind: "plain", text: p });
		} else if (p.startsWith("*") && p.endsWith("*") && p.length > 2) {
			out.push({ kind: "em", text: p.slice(1, -1) });
		} else if (/^["“「]/.test(p)) {
			out.push({ kind: "quote", text: p });
		} else {
			out.push({ kind: "plain", text: p });
		}
	}
	return out;
}
