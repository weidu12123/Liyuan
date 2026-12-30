/**
 * 通用大 JSON / JSONL 只读结构化查阅工具（`json_query`）。
 *
 * 复用 `src/json-explorer.ts` 的字节偏移索引、字段投影、解析后搜索与字符级分页，
 * 受现有 `sandbox.ts`（`NATIVE_TOOL_ACCESS` read 类）管辖，扮演 / 写作双模式共用。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { getUiLocale } from "../i18n/index.ts";
import { CARDS_ROOT, DIRS } from "../paths.ts";
import {
	getJsonNode,
	inspectJsonFile,
	searchJsonFile,
	sliceJsonFile,
	type JsonInspectResult,
	type JsonNodeResult,
	type JsonSearchResult,
	type JsonSliceResult,
} from "../json-explorer.ts";
import { compileStPresetPreview, isStPresetRaw, type StPresetCompilePreview } from "../preset-assemble.ts";
import type { KernelToolDef, KernelToolResult } from "./types.ts";

function formatBytesShort(n: number): string {
	if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
	if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${n} B`;
}

const ROOT_REL_PREFIXES_LOWER = new Set([
	CARDS_ROOT.toLowerCase(),
	"assets",
	"skills",
	"web",
	"src",
	".liyuan",
	".liyuan-skills",
	".liyuan-mcp.json",
	DIRS.uploads.toLowerCase(),
	DIRS.media.toLowerCase(),
	DIRS.global.toLowerCase(),
	"liyuan.config.json",
	"liyuan.agent.json",
	"liyuan-profiles",
]);

function resolveToolPath(rawPath: string, cwd: string, defaultDir?: string): string {
	const cleaned = rawPath.trim().replace(/^@/, "");
	if (isAbsolute(cleaned)) return cleaned;
	if (defaultDir) {
		const stripped = cleaned.replace(/^(?:\.[\\/]+|[\\/]+)/, "");
		const firstSeg = (stripped.split(/[\\/]/)[0] ?? "").toLowerCase();
		const fromDefault = resolve(defaultDir, cleaned);
		if (existsSync(fromDefault)) return fromDefault;
		// 与 sandboxTarget 保持完全一致：仅当首段显式命中根前缀（如 assets/、cards/）才解析到 cwd，
		// 严禁对普通相对路径（如 liyuan.agent.json.bak）回退到 cwd 穿透工作区沙箱。
		if (!firstSeg || !ROOT_REL_PREFIXES_LOWER.has(firstSeg)) {
			return fromDefault;
		}
	}
	return resolve(cwd, cleaned);
}

function formatInspectText(pathLabel: string, res: JsonInspectResult, en: boolean): string {
	const lines: string[] = [];
	if (res.format === "jsonl") {
		lines.push(
			en
				? `[JSONL Inspect] ${pathLabel} | ${formatBytesShort(res.sizeBytes)} | ${res.totalLines ?? 0} records (1-based line numbers)`
				: `【JSONL 结构】${pathLabel}｜${formatBytesShort(res.sizeBytes)}｜共 ${res.totalLines ?? 0} 条记录（行号从 1 开始）`,
		);
	} else {
		const countDesc =
			res.rootType === "array"
				? en
					? `array (${res.rootLength ?? 0} items)`
					: `数组（共 ${res.rootLength ?? 0} 项）`
				: res.rootType === "object"
					? en
						? `object (${res.rootLength ?? 0} keys)`
						: `对象（共 ${res.rootLength ?? 0} 个顶层键）`
					: res.rootType;
		lines.push(
			en
				? `[JSON Inspect] ${pathLabel} | ${formatBytesShort(res.sizeBytes)} | root: ${countDesc}`
				: `【JSON 结构】${pathLabel}｜${formatBytesShort(res.sizeBytes)}｜根类型：${countDesc}`,
		);
	}

	if (res.fieldStats && res.fieldStats.length > 0) {
		lines.push(
			en
				? `Fields (sampled ${res.sampleCount ?? 0} records):`
				: `字段分布（抽样 ${res.sampleCount ?? 0} 条）：`,
		);
		for (const f of res.fieldStats) {
			const flags: string[] = [];
			if (f.isMultiline) flags.push(en ? "multiline" : "多行");
			if (f.isComplex) flags.push(en ? "nested" : "嵌套/数组");
			const flagStr = flags.length ? ` [${flags.join(", ")}]` : "";
			lines.push(
				en
					? `- ${f.name}: ${f.types.join("|")} | present ${f.presenceCount}/${f.sampleCount} | avg ${f.avgChars} / max ${f.maxChars} chars${flagStr}`
					: `- ${f.name}：${f.types.join("|")}｜出现 ${f.presenceCount}/${f.sampleCount}｜平均 ${f.avgChars} / 最大 ${f.maxChars} 字${flagStr}`,
			);
		}
		lines.push(
			en
				? `Tip: use action="slice" with fields=[...] (and reverse=true for latest records) or action="search" to avoid large unneeded fields.`
				: `提示：可用 action="slice" 配合 fields=[...] 按需投影（加 reverse=true 可倒序看最新），或用 action="search" 精准检索。`,
		);
	} else if (res.topKeys && res.topKeys.length > 0) {
		lines.push(en ? "Top-level keys:" : "顶层键概览：");
		for (const k of res.topKeys) {
			const extra =
				k.type === "array"
					? `(${k.length ?? 0})`
					: k.type === "object"
						? `(${k.length ?? 0} keys)`
						: k.type === "string"
							? `(${k.chars ?? 0} chars)`
							: "";
			lines.push(`- ${k.path}: ${k.type}${extra} = ${k.preview.replace(/\r?\n/g, " ")}`);
		}
		if (res.topKeysTruncated) {
			lines.push(
				en
					? `...more top-level keys omitted; use action="get" with childOffset=100 to continue.`
					: `…其余顶层键已省略，可用 action="get" 加 childOffset=100 继续浏览。`,
			);
		}
	}
	if (res.isStPreset) {
		lines.push(
			en
				? `Detected SillyTavern preset structure (prompts + prompt_order). Prefer action="compile_preset" directly to read the compiled effective prompt for currently enabled switches (pass includeDetails=true if you also need the full switch list or regex rules), instead of traversing raw JSON.`
				: `提示：识别为酒馆预设结构（prompts + prompt_order），请直接改用 action="compile_preset" 读取按当前开关编译后的纯净提示词（需查看全部开关清单或附带正则明细时再加 includeDetails=true），无需逐条翻原始 JSON。`,
		);
	}
	return lines.join("\n");
}

function formatRegexPlacement(placement: number[], en: boolean): string {
	if (!placement.length) return en ? "unspecified" : "未指定";
	const map: Record<number, [string, string]> = {
		1: ["用户输入", "user"],
		2: ["AI输出", "ai"],
		3: ["斜杠命令", "slash"],
		5: ["世界书", "lore"],
		6: ["推理", "reasoning"],
	};
	return placement.map((n) => (map[n] ? map[n][en ? 1 : 0] : `#${n}`)).join("/");
}

function clipInline(text: string, max: number): string {
	const single = text.replace(/\r?\n/g, "\\n");
	return single.length > max ? `${single.slice(0, max)}…` : single;
}

function formatCompiledPresetText(
	pathLabel: string,
	preview: StPresetCompilePreview,
	charOffset: number,
	charLimit: number,
	includeDetails: boolean,
	en: boolean,
): string {
	const lines: string[] = [];
	const s = preview.stats;
	lines.push(
		en
			? `[Compiled Preset] ${pathLabel} | ${formatBytesShort(s.rawBytes)} -> ${s.compiledChars} chars (${s.ratioPercent}%) | active ${s.activeBlocks} / disabled ${s.disabledBlocks} / empty ${s.emptyBlocks}`
			: `【预设编译净稿】${pathLabel}｜${formatBytesShort(s.rawBytes)} → ${s.compiledChars} 字（有效占比 ${s.ratioPercent}%）｜生效 ${s.activeBlocks} 块 / 关闭 ${s.disabledBlocks} 块 / 零字 ${s.emptyBlocks} 块`,
	);
	const samplerEntries = Object.entries(preview.samplers);
	if (samplerEntries.length > 0 && charOffset === 0) {
		const kv = samplerEntries.map(([k, v]) => `${k}=${v}`).join(", ");
		lines.push(en ? `Samplers: ${kv}` : `采样参数：${kv}`);
	}
	const enabledRegex = preview.regexScripts.filter((r) => !r.disabled);
	if (enabledRegex.length > 0 && charOffset === 0) {
		const names = enabledRegex
			.slice(0, 8)
			.map((r) => `${r.name}(${formatRegexPlacement(r.placement, en)})`)
			.join(en ? ", " : "、");
		const more = enabledRegex.length > 8 ? ` (+${enabledRegex.length - 8})` : "";
		lines.push(
			en
				? `Enabled regex scripts (${enabledRegex.length}): ${names}${more}`
				: `启用中的附带正则（${enabledRegex.length} 条）：${names}${more}`,
		);
	}
	if (preview.prefill.length > 0 && charOffset === 0) {
		const prefillNames = preview.prefill.map((p) => p.name || p.id).join(en ? ", " : "、");
		lines.push(
			en
				? `Trailing assistant prefill blocks omitted from compiled text (${preview.prefill.length}): ${prefillNames}`
				: `已按规则剥离末尾连续 assistant 预填块（${preview.prefill.length} 块）：${prefillNames}`,
		);
	}
	if (!includeDetails && charOffset === 0 && (s.disabledBlocks > 0 || preview.regexScripts.length > 0)) {
		lines.push(
			en
				? `Tip: pass includeDetails=true to also inspect the full prompt_order switch list (including disabled blocks) and regex script details.`
				: `提示：如需盘点全部 prompt_order 开关清单（含已关闭模块 ID）或查看附带正则规则明细，可传 includeDetails=true。`,
		);
	}

	if (includeDetails) {
		const nonMarkers = preview.entries.filter((e) => !e.marker);
		const cappedEntries = nonMarkers.slice(0, 120);
		lines.push(
			en
				? `--- Switch Catalog (${cappedEntries.length}/${nonMarkers.length} non-marker entries) ---`
				: `--- 开关目录（展示 ${cappedEntries.length}/${nonMarkers.length} 条非标记模块）---`,
		);
		for (const e of cappedEntries) {
			const tag =
				e.status === "active"
					? "ON"
					: e.status === "disabled"
						? "OFF"
						: e.status === "empty"
							? "EMPTY"
							: "MISSING";
			const loc =
				e.depth !== undefined
					? `depth@${e.depth}`
					: e.channel === "system"
						? "before"
						: "after";
			const charsDesc = e.status === "active" ? `${e.compiledChars}c` : `raw:${e.rawChars}c`;
			lines.push(`- [${tag}] ${e.id} | ${e.name || e.id} | ${loc}/${e.role} | ${charsDesc}`);
		}
		if (nonMarkers.length > cappedEntries.length) {
			lines.push(
				en
					? `...${nonMarkers.length - cappedEntries.length} more entries omitted`
					: `…其余 ${nonMarkers.length - cappedEntries.length} 条已省略`,
			);
		}
		if (preview.regexScripts.length > 0) {
			const cappedRegex = preview.regexScripts.slice(0, 30);
			lines.push(
				en
					? `--- Regex Scripts (${cappedRegex.length}/${preview.regexScripts.length}) ---`
					: `--- 附带正则明细（展示 ${cappedRegex.length}/${preview.regexScripts.length} 条）---`,
			);
			for (const r of cappedRegex) {
				const st = r.disabled ? "OFF" : "ON";
				const flags = [
					r.markdownOnly ? (en ? "display-only" : "仅渲染") : "",
					r.promptOnly ? (en ? "prompt-only" : "仅提示词") : "",
				]
					.filter(Boolean)
					.join(",");
				const scope = formatRegexPlacement(r.placement, en);
				const flagPart = flags ? ` [${flags}]` : "";
				lines.push(
					`- [${st}] ${r.name} | ${scope}${flagPart} | find: ${clipInline(r.findRegex, 140)} => replace: ${clipInline(r.replaceString, 140)}`,
				);
			}
		}
	}

	const total = preview.compiledText.length;
	const rawLimit = Math.trunc(charLimit);
	if (rawLimit <= 0) {
		lines.push(
			en
				? `--- Compiled Text omitted (charLimit=0; total ${total} chars) ---`
				: `--- 已按 charLimit=0 跳过编译净稿正文（全文共 ${total} 字）---`,
		);
		return lines.join("\n");
	}
	const start = Math.max(0, Math.min(total, Math.trunc(charOffset)));
	const cap = Math.max(100, Math.min(48_000, rawLimit));
	const slice = preview.compiledText.slice(start, start + cap);
	const end = start + slice.length;
	lines.push(
		en
			? `--- Compiled Text (chars ${start}-${end} of ${total}) ---`
			: `--- 编译净稿正文（第 ${start}-${end} 字 / 共 ${total} 字）---`,
	);
	lines.push(
		slice ||
			(start >= total && total > 0
				? en
					? "(Reached end of compiled text)"
					: "（已到达编译净稿末尾）"
				: en
					? "(Empty compiled prompt — check enabled switches)"
					: "（编译净稿为空——请检查预设开关状态）"),
	);
	if (end < total) {
		lines.push(
			en
				? `[More compiled text available; continue with action="compile_preset" and charOffset=${end}]`
				: `【编译净稿下文未完，可用 action="compile_preset" 配合 charOffset=${end} 继续读取】`,
		);
	}
	return lines.join("\n");
}

function formatSliceText(pathLabel: string, res: JsonSliceResult, en: boolean): string {
	const lines: string[] = [];
	const orderLabel = res.reverse ? (en ? "reverse" : "倒序") : en ? "forward" : "正序";
	lines.push(
		en
			? `[${res.format.toUpperCase()} Slice] ${pathLabel}${res.targetPath ? ` @ ${res.targetPath}` : ""} | ${orderLabel} | offset=${res.offset}, returned=${res.returned}/${res.total}`
			: `【${res.format.toUpperCase()} 分页】${pathLabel}${res.targetPath ? ` @ ${res.targetPath}` : ""}｜${orderLabel}｜offset=${res.offset}，返回 ${res.returned}/${res.total} 条`,
	);

	for (const item of res.items) {
		const header =
			item.line !== undefined
				? en
					? `--- Line #${item.line} ---`
					: `--- 第 ${item.line} 行 ---`
				: `--- ${item.path} ---`;
		lines.push(header);
		if (item.parseError) {
			lines.push(en ? `[ParseError: ${item.parseError}] ${String(item.value)}` : `【解析异常：${item.parseError}】${String(item.value)}`);
			continue;
		}
		if (item.value && typeof item.value === "object" && !Array.isArray(item.value)) {
			for (const [k, v] of Object.entries(item.value as Record<string, unknown>)) {
				const truncTotal = item.truncatedFields?.[k];
				const valStr = typeof v === "string" ? v : JSON.stringify(v);
				const suffix =
					truncTotal !== undefined
						? en
							? ` [truncated, total ${truncTotal} chars]`
							: ` [已截断，全文共 ${truncTotal} 字]`
						: "";
				if (typeof v === "string" && v.includes("\n")) {
					lines.push(`${k}:${suffix}\n${valStr}`);
				} else {
					lines.push(`${k}: ${valStr}${suffix}`);
				}
			}
		} else {
			lines.push(typeof item.value === "string" ? item.value : JSON.stringify(item.value));
		}
	}

	if (res.hasMore && res.nextOffset !== undefined) {
		const reason = res.budgetStopped ? (en ? " (size budget reached)" : "（触及单次输出字符上限）") : "";
		lines.push(
			en
				? `[More records available${reason}; continue with offset=${res.nextOffset}]`
				: `【后续仍有记录${reason}，可用 offset=${res.nextOffset} 继续翻页】`,
		);
	}
	return lines.join("\n");
}

function formatSearchText(pathLabel: string, res: JsonSearchResult, en: boolean): string {
	const lines: string[] = [];
	lines.push(
		en
			? `[${res.format.toUpperCase()} Search] ${pathLabel} | query="${res.query}" | returned=${res.returned} (scanned ${res.scanned}/${res.total})`
			: `【${res.format.toUpperCase()} 检索】${pathLabel}｜关键词="${res.query}"｜命中 ${res.returned} 条（已扫描 ${res.scanned}/${res.total}）`,
	);
	if (res.matches.length === 0) {
		lines.push(en ? "No matches found." : "未找到匹配内容。");
		return lines.join("\n");
	}
	for (const m of res.matches) {
		const loc = m.line !== undefined ? (en ? `Line #${m.line} (${m.path})` : `第 ${m.line} 行 (${m.path})`) : m.path;
		const metaStr = m.meta
			? ` | ${Object.entries(m.meta)
					.map(([k, v]) => `${k}=${v}`)
					.join(", ")}`
			: "";
		lines.push(`- ${loc}${metaStr}\n  ${m.snippet.replace(/\n/g, "\n  ")}`);
	}
	if (res.hasMore && res.nextOffset !== undefined) {
		lines.push(
			en
				? `[More matches available; continue with offset=${res.nextOffset}]`
				: `【仍有更多命中，可用 offset=${res.nextOffset} 继续查看】`,
		);
	}
	return lines.join("\n");
}

function formatNodeText(pathLabel: string, res: JsonNodeResult, en: boolean): string {
	const loc =
		res.line !== undefined
			? `${pathLabel} #${res.line}${res.path ? `.${res.path}` : ""}`
			: `${pathLabel}${res.path ? ` @ ${res.path}` : ""}`;
	const lines: string[] = [];
	if (res.parseError) {
		lines.push(en ? `[ParseError at ${loc}: ${res.parseError}]` : `【${loc} 解析异常：${res.parseError}】`);
	}
	if (res.type === "string") {
		const start = res.charOffset ?? 0;
		const end = start + (res.text?.length ?? 0);
		lines.push(
			en
				? `[JSON String] ${loc} | chars ${start}-${end} of ${res.totalChars ?? 0}`
				: `【文本节点】${loc}｜第 ${start}-${end} 字（共 ${res.totalChars ?? 0} 字）`,
		);
		lines.push(res.text ?? "");
		if (res.hasMore && res.nextCharOffset !== undefined) {
			lines.push(
				en
					? `[More text available; continue with charOffset=${res.nextCharOffset}]`
					: `【下文未完，可用 charOffset=${res.nextCharOffset} 继续读取】`,
			);
		}
		return lines.join("\n");
	}
	if (res.type === "array" || res.type === "object") {
		const start = res.childOffset ?? 0;
		const count = res.children?.length ?? 0;
		lines.push(
			en
				? `[JSON ${res.type}] ${loc} | showing ${start}-${start + count} of ${res.totalChildren ?? 0}`
				: `【${res.type === "array" ? "数组" : "对象"}节点】${loc}｜展示 ${start}-${start + count} / 共 ${res.totalChildren ?? 0} 项`,
		);
		for (const c of res.children ?? []) {
			const extra =
				c.type === "array"
					? `(${c.length ?? 0})`
					: c.type === "object"
						? `(${c.length ?? 0} keys)`
						: c.type === "string"
							? `(${c.chars ?? 0} chars)`
							: "";
			lines.push(`- ${c.path}: ${c.type}${extra} = ${c.preview.replace(/\r?\n/g, " ")}`);
		}
		if (res.hasMore && res.nextChildOffset !== undefined) {
			lines.push(
				en
					? `[More children available; continue with childOffset=${res.nextChildOffset}]`
					: `【更多子项可用 childOffset=${res.nextChildOffset} 继续查看】`,
			);
		}
		return lines.join("\n");
	}
	lines.push(`[JSON ${res.type}] ${loc} = ${String(res.value)}`);
	return lines.join("\n");
}

export function createJsonQueryKernelTool(opts: { cwd: string; defaultDir?: string }): KernelToolDef {
	const en = getUiLocale() === "en";
	return {
		name: "json_query",
		access: "read",
		description: en
			? "Read-only structured query & preset-compile tool for large JSON/JSONL files without hitting line-size limits. For SillyTavern preset JSONs (prompts + prompt_order), ALWAYS prefer action='compile_preset' first to read the clean prompt compiled from currently enabled switches + macros/EJS (with section headers, samplers, charOffset/charLimit pagination, and optional includeDetails=true for the full switch catalog & regex rules). For chat logs, large worldbooks, or checking raw/disabled fields, use inspect (schema & sizes), slice (paginated records with fields projection & reverse), search (parsed keyword/regex search), or get (exact node/path read)."
			: "大型 JSON / JSONL 与酒馆预设的只读结构化查阅工具（不触发 50KB 单行截断）。查阅含 prompts + prompt_order 的酒馆预设 .json 时，首选 action='compile_preset' 直接读取按当前开关与宏/EJS 拼接出的带块边界纯净提示词（含采样参数，支持 charOffset/charLimit 分页，传 includeDetails=true 可附带全部开关目录与附带正则明细）；查阅酒馆聊天记录、大型世界书或按需回查原始/已关闭字段时，使用 inspect（结构与字段大小分布）、slice（分页与 fields 投影）、search（JSON 解析后检索）或 get（按路径/行号直取节点）。", // i18n-ignore：模型工具描述
		parameters: {
			type: "object",
			properties: {
				path: {
					type: "string",
					description: en ? "Path to the .json or .jsonl file (relative to workspace or absolute)" : "目标 .json / .jsonl 文件路径（相对工作区或绝对路径）", // i18n-ignore
				},
				action: {
					type: "string",
					enum: ["compile_preset", "inspect", "slice", "search", "get"],
					description: en
						? "Query action: compile_preset (preferred for SillyTavern preset JSONs) | inspect | slice | search | get"
						: "查询动作：compile_preset（酒馆预设 .json 首选，读取拼接净稿）| inspect（看结构）| slice（分页）| search（检索）| get（直取节点）", // i18n-ignore
				},
				offset: {
					type: "number",
					description: en ? "Pagination offset (1-based line for JSONL slice; 0-based index for JSON slice & search)" : "分页起点（JSONL slice 为 1-based 行号；JSON slice 与 search 为 0-based 偏移）", // i18n-ignore
				},
				limit: {
					type: "number",
					description: en ? "Max items/matches to return (default 20)" : "单次返回条数上限（默认 20）", // i18n-ignore
				},
				reverse: {
					type: "boolean",
					description: en ? "For slice: read backwards from the end (e.g. latest records first)" : "slice 专用：true 表示从末尾倒序读取（如先看最新几条）", // i18n-ignore
				},
				fields: {
					type: "array",
					items: { type: "string" },
					description: en ? "Optional field allowlist for slice/search/get to omit large unneeded fields" : "可选字段白名单（仅返回或仅搜索指定字段，跳过大块冗余数组）", // i18n-ignore
				},
				query: {
					type: "string",
					description: en ? "Search keyword or regular expression (required when action='search')" : "检索关键词或正则（action='search' 必填）", // i18n-ignore
				},
				regex: {
					type: "boolean",
					description: en ? "Treat query as regular expression (default false)" : "是否按正则匹配（默认 false）", // i18n-ignore
				},
				caseSensitive: {
					type: "boolean",
					description: en ? "Case-sensitive search (default false)" : "是否区分大小写（默认 false）", // i18n-ignore
				},
				line: {
					type: "number",
					description: en ? "1-based record line number in a JSONL file (for action='get')" : "JSONL 记录的 1-based 行号（action='get' 用）", // i18n-ignore
				},
				nodePath: {
					type: "string",
					description: en ? "Dot/bracket path inside JSON document or JSONL record (e.g. data.entries[0].content)" : "JSON 文档或 JSONL 记录内的节点路径（如 data.entries[0].content）", // i18n-ignore
				},
				charOffset: {
					type: "number",
					description: en
						? "Character start offset for long text in action='get' or action='compile_preset'"
						: "action='get' 或 action='compile_preset' 读取超长文本时的起始字符偏移", // i18n-ignore
				},
				charLimit: {
					type: "number",
					description: en
						? "Max characters returned for action='get' (default 12000) or action='compile_preset' (default 24000; pass 0 with includeDetails=true to inspect catalog/regex only without repeating compiled text)"
						: "读取文本的字符上限（action='get' 默认 12000；action='compile_preset' 默认 24000，配合 includeDetails=true 传 0 可仅看开关目录与正则明细而不重复输出正文）", // i18n-ignore
				},
				includeDetails: {
					type: "boolean",
					description: en
						? "For action='compile_preset': when true, also include the full prompt_order switch catalog (including disabled block IDs) and regex script details (default false)"
						: "action='compile_preset' 专用：true 时附带完整 prompt_order 开关目录（含已关闭模块 ID/名）与附带正则规则明细（默认 false）", // i18n-ignore
				},
				childOffset: {
					type: "number",
					description: en ? "Child pagination start index for array/object nodes in action='get'" : "action='get' 浏览数组/对象子项的起始偏移", // i18n-ignore
				},
				childLimit: {
					type: "number",
					description: en ? "Max child entries for array/object nodes in action='get' (default 50)" : "action='get' 单次返回子项数（默认 50）", // i18n-ignore
				},
				maxValueChars: {
					type: "number",
					description: en ? "Per-field string truncation cap for action='slice' (default 1200)" : "action='slice' 单字段字符截断上限（默认 1200）", // i18n-ignore
				},
			},
			required: ["path", "action"],
		},
		async execute(_id, input): Promise<KernelToolResult> {
			const curEn = getUiLocale() === "en";
			const rawPath = typeof input.path === "string" ? input.path.trim() : "";
			const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
			if (!rawPath) {
				return {
					content: [{ type: "text", text: curEn ? "Missing required parameter: path" : "缺少必填参数：path" }],
					isError: true,
				};
			}
			const absPath = resolveToolPath(rawPath, opts.cwd, opts.defaultDir);
			const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
			const fields = Array.isArray(input.fields)
				? input.fields.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
				: undefined;
			const nodePath = typeof input.nodePath === "string" ? input.nodePath : undefined;

			try {
				let text = "";
				if (action === "inspect") {
					text = formatInspectText(rawPath, inspectJsonFile(absPath), curEn);
				} else if (action === "slice") {
					text = formatSliceText(
						rawPath,
						sliceJsonFile(absPath, {
							path: nodePath,
							offset: num(input.offset),
							limit: num(input.limit),
							reverse: input.reverse === true,
							fields,
							maxValueChars: num(input.maxValueChars),
							maxTotalChars: 24_000,
						}),
						curEn,
					);
				} else if (action === "search") {
					const query = typeof input.query === "string" ? input.query : "";
					text = formatSearchText(
						rawPath,
						searchJsonFile(absPath, {
							query,
							regex: input.regex === true,
							caseSensitive: input.caseSensitive === true,
							fields,
							path: nodePath,
							offset: num(input.offset),
							limit: num(input.limit),
						}),
						curEn,
					);
				} else if (action === "get") {
					text = formatNodeText(
						rawPath,
						getJsonNode(absPath, {
							line: num(input.line),
							path: nodePath,
							fields,
							charOffset: num(input.charOffset),
							charLimit: num(input.charLimit),
							childOffset: num(input.childOffset),
							childLimit: num(input.childLimit),
						}),
						curEn,
					);
				} else if (action === "compile_preset") {
					if (!existsSync(absPath)) {
						throw new Error(curEn ? `File not found: ${rawPath}` : `文件不存在：${rawPath}`);
					}
					const st = statSync(absPath);
					const raw = JSON.parse(readFileSync(absPath, "utf8")) as unknown;
					if (!isStPresetRaw(raw)) {
						return {
							content: [
								{
									type: "text",
									text: curEn
										? `File "${rawPath}" does not match SillyTavern preset structure (prompts + prompt_order). Use inspect/slice/get instead.`
										: `文件「${rawPath}」不是酒馆预设结构（缺少 prompts / prompt_order），请改用 inspect / slice / get 查阅。`,
								},
							],
							isError: true,
						};
					}
					const preview = await compileStPresetPreview(raw, { rawBytes: st.size });
					text = formatCompiledPresetText(
						rawPath,
						preview,
						num(input.charOffset) ?? 0,
						num(input.charLimit) ?? 24_000,
						input.includeDetails === true,
						curEn,
					);
				} else {
					return {
						content: [
							{
								type: "text",
								text: curEn
									? `Unsupported action "${action}". Expected one of: inspect, slice, search, get, compile_preset.`
									: `不支持的动作「${action}」，请传 inspect / slice / search / get / compile_preset 之一。`,
							},
						],
						isError: true,
					};
				}
				return { content: [{ type: "text", text }] };
			} catch (err) {
				return {
					content: [
						{
							type: "text",
							text: curEn
								? `json_query error: ${err instanceof Error ? err.message : String(err)}`
								: `json_query 失败：${err instanceof Error ? err.message : String(err)}`,
						},
					],
					isError: true,
				};
			}
		},
	};
}
