/**
 * 旁路补全角色卡前端（纯模块，零 pi 依赖，可独立单测）。
 *
 * 设计目标：
 * - 节点 3 执笔通道永远只输出 100% 纯净 Markdown 剧情正文，彻底脱离酒馆标签/状态栏负担；
 * - 若当前角色卡开启了卡皮肤，且包含需要特定结构标签块（如状态栏/选项卡/吐槽框）的显示向正则，
 *   但刚写好的纯正文里未出现这些标签，则由后台旁路模型（`sideModel`）在场记更新完最新状态之后，
 *   参照开场白/上一拍的作者标准范本与原卡格式规范填空产出前端标签块；
 * - 产出结果单独落盘为会话树自定义条目 `rp-front-addon`（绝不写进 `story/*.md`，绝不进入送模上下文），
 *   仅在展示层且皮肤开启时拼接走现成 `prepareDisplayText(..., skin)` + `<HtmlFrame>` 渲染；
 * - 产出结果必须通过原卡正则实测验证（至少命中 1 条缺失显示正则），否则静默丢弃，绝不把模型废话漏到正文下方。
 */

import type { DisplayRule } from "../cardfront.ts";
import { requiredLiteral } from "../cardSkin.ts";
import { getUiLocale, t } from "../i18n/index.ts";
import { formatMvuTree } from "../mvu.ts";
import type { CharacterCard, LorebookEntry, WorldState } from "../types.ts";

/** 会话树自定义条目类型：独立挂载每拍旁路产出的卡前端标签块（不进 LLM 送模历史，随分支自动隔离） */
export const FRONT_ADDON_ENTRY_TYPE = "rp-front-addon";

export interface CardFrontAddonRecord {
	/** 关联的扮演助手回复条目 ID（扮演气泡 / 分支投影匹配键） */
	entryId?: string;
	/** 关联的 story/*.md 文件名（扮演 & 写作统一阅读器匹配键） */
	storyFile?: string;
	/** 旁路模型产出的前端标签块原文（仅在展示层且开启皮肤时参与正则替换） */
	addon: string;
	/** 实测命中的角色卡显示正则名称 */
	matchedRules: string[];
	/** 产出时间戳（epoch ms；亦作 StoryPane 目录刷新指纹） */
	createdAt: number;
}

export interface CardFrontMacros {
	charName: string;
	userName: string;
}

const escapeReg = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function substRuleSourceMacros(rule: DisplayRule, macros: CardFrontMacros): string {
	if (!rule.substituteRegex) return rule.source;
	const forRegex = rule.substituteRegex === 2;
	const char = forRegex ? escapeReg(macros.charName) : macros.charName;
	const user = forRegex ? escapeReg(macros.userName) : macros.userName;
	return rule.source
		.replace(/\{\{\s*char\s*\}\}/gi, () => char)
		.replace(/\{\{\s*user\s*\}\}/gi, () => user);
}

/** 将一条 DisplayRule 编译为无状态（无 g 标志）正则，失败返回 null */
export function compileDisplayRuleRegex(rule: DisplayRule, macros: CardFrontMacros): RegExp | null {
	try {
		const src = substRuleSourceMacros(rule, macros);
		const flags = (rule.flags || "").replace(/g/g, "");
		return new RegExp(src, flags);
	} catch {
		return null;
	}
}

const HTML_UI_ELEMENT_RE =
	/<(div|section|table|details|summary|style|script|iframe|article|aside|header|footer|ul|ol|button|form|nav|main|figure|canvas|svg)\b/i;
const XML_TAG_SYNTAX_RE = /<\\?\/?[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff:-]*/;
const BLOCK_DELIM_SYNTAX_RE = /\\\[|\\\]|【|】|```|---|═══|━━━/;
const LITERAL_DELIM_RE = /[<>\[\]【】`]|---|===/;
const NON_UI_PURE_META_TAG_RE = /^[\s\\^]*<\\?\/?(?:think|thinking|thought|cot|reasoning|UpdateVariable|JSONPatch)\b/i;
const REPLACE_USES_CAPTURE_RE = /\$(?:\d+|&)|\{\{\s*match\s*\}\}/i;

/**
 * 判断一条显示向规则是否属于「依赖结构化前端标签块（如状态栏/选项栏/吐槽框/信笺）」的规则，
 * 排除纯删除清理规则（replace 为空）与普通行内排版规则（如引号染色、斜体修饰）。
 */
export function isBlockFrontendRule(rule: DisplayRule): boolean {
	if (!rule.replace || !rule.replace.trim()) return false;
	const hasHtmlUi = HTML_UI_ELEMENT_RE.test(rule.replace);
	if (!hasHtmlUi && NON_UI_PURE_META_TAG_RE.test(rule.source)) return false;
	const lit = requiredLiteral(rule.source);
	const hasBlockSyntax =
		XML_TAG_SYNTAX_RE.test(rule.source) ||
		BLOCK_DELIM_SYNTAX_RE.test(rule.source) ||
		Boolean(lit && LITERAL_DELIM_RE.test(lit));
	if (hasBlockSyntax) return true;
	return hasHtmlUi && Boolean(lit && lit.length >= 4);
}

/** 找出当前纯正文里尚未命中、需要旁路补全的结构化前端显示规则 */
export function findMissingBlockRules(
	rules: ReadonlyArray<DisplayRule> | undefined,
	bodyText: string,
	macros: CardFrontMacros,
): DisplayRule[] {
	if (!Array.isArray(rules) || rules.length === 0) return [];
	const missing: DisplayRule[] = [];
	for (const rule of rules) {
		if (!isBlockFrontendRule(rule)) continue;
		const re = compileDisplayRuleRegex(rule, macros);
		if (!re) continue;
		if (re.test(bodyText)) continue;
		missing.push(rule);
	}
	return missing;
}

export interface AuthorFrontExample {
	ruleName: string;
	sample: string;
}

const MAX_SINGLE_EXAMPLE_CHARS = 2_500;
const MAX_TOTAL_EXAMPLES_CHARS = 5_500;

/**
 * 用缺失的卡显示正则直接扫描开场白（firstMes + alternateGreetings），
 * 精准抠出卡作者亲手写的标准标签范本，供旁路模型照葫芦画瓢填空。
 */
export function extractAuthorFrontExamples(
	missingRules: ReadonlyArray<DisplayRule>,
	greetings: ReadonlyArray<string>,
	macros: CardFrontMacros,
): AuthorFrontExample[] {
	if (missingRules.length === 0 || greetings.length === 0) return [];
	const out: AuthorFrontExample[] = [];
	const seenSamples = new Set<string>();
	let totalChars = 0;

	for (const rule of missingRules) {
		if (totalChars >= MAX_TOTAL_EXAMPLES_CHARS) break;
		const re = compileDisplayRuleRegex(rule, macros);
		if (!re) continue;
		for (const g of greetings) {
			if (!g || !g.trim()) continue;
			const m = re.exec(g);
			if (!m || !m[0] || !m[0].trim()) continue;
			let sample = m[0].trim();
			if (sample.length > MAX_SINGLE_EXAMPLE_CHARS) {
				sample = `${sample.slice(0, 1600)}\n...\n${sample.slice(-700)}`;
			}
			if (seenSamples.has(sample)) break;
			seenSamples.add(sample);
			out.push({ ruleName: rule.name || rule.source.slice(0, 40), sample });
			totalChars += sample.length;
			break;
		}
	}
	return out;
}

/**
 * 若全部缺失规则都是「纯静态触发占位符」（replace 不引用任何 $n/{{match}} 捕获内容，如纯靠 JS 读 stat_data 的 MVU 状态栏）
 * 且在开场白里均已抠出作者标准触发串，则可直接零 LLM 调用复用静态触发串。
 */
export function tryResolveStaticFrontAddon(
	missingRules: ReadonlyArray<DisplayRule>,
	examples: ReadonlyArray<AuthorFrontExample>,
	macros: CardFrontMacros,
): { addon: string; matchedRules: string[] } | null {
	if (missingRules.length === 0 || examples.length === 0) return null;
	if (!missingRules.every((r) => !REPLACE_USES_CAPTURE_RE.test(r.replace))) return null;
	const combined = examples.map((e) => e.sample).join("\n\n").trim();
	if (!combined) return null;
	const verified = verifyFrontAddon(combined, missingRules, macros);
	if (!verified || verified.matchedRules.length < missingRules.length) return null;
	return verified;
}

/** 从缺失显示正则中提取用于检索世界书格式规范的关键信号词 */
function extractRuleKeywords(rules: ReadonlyArray<DisplayRule>): string[] {
	const kws = new Set<string>();
	for (const r of rules) {
		const lit = requiredLiteral(r.source);
		if (lit) {
			const cleaned = lit.replace(/^[<\[【/]+|[>\]】/]+$/g, "").trim();
			if (cleaned.length >= 2) kws.add(cleaned.toLowerCase());
		}
		for (const m of r.source.matchAll(/<\\?\/?([A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff-]{1,40})/g)) {
			if (m[1]) kws.add(m[1].toLowerCase());
		}
		const nameClean = (r.name || "").trim();
		if (nameClean.length >= 2 && nameClean.length <= 24) {
			kws.add(nameClean.toLowerCase());
		}
	}
	return [...kws];
}

const MAX_FORMAT_HINTS_CHARS = 4_000;
const PURE_MVU_PATCH_ENTRY_RE = /<\s*UpdateVariable\s*>|RFC\s*6902|JSON\s*Patch/i;

/**
 * 从全量世界书（含被主循环 protocol-detect 屏蔽的前端模板条目）与卡指令中，
 * 提取与缺失显示正则相关的格式规范段落，专供旁路模型参考（绝不污染主写文通道）。
 */
export function extractCardFrontFormatHints(
	missingRules: ReadonlyArray<DisplayRule>,
	allLoreEntries: ReadonlyArray<LorebookEntry> | undefined,
	card?: Pick<CharacterCard, "systemPrompt" | "postHistoryInstructions">,
): string {
	const keywords = extractRuleKeywords(missingRules);
	if (keywords.length === 0) return "";
	const ruleWantsMvuTag = missingRules.some((r) => /UpdateVariable|JSONPatch/i.test(r.source));

	const parts: string[] = [];
	let total = 0;

	const pushPart = (title: string, content: string) => {
		const trimmed = content.trim();
		if (!trimmed || total >= MAX_FORMAT_HINTS_CHARS) return;
		const remain = MAX_FORMAT_HINTS_CHARS - total;
		const clipped = trimmed.length > remain ? `${trimmed.slice(0, remain)}\n...` : trimmed;
		parts.push(`### ${title}\n${clipped}`);
		total += clipped.length;
	};

	const scoreText = (text: string): number => {
		const low = text.toLowerCase();
		let hits = 0;
		for (const kw of keywords) {
			if (low.includes(kw)) hits += 1;
		}
		return hits;
	};

	const scoredLore: Array<{ score: number; title: string; content: string }> = [];
	for (const e of allLoreEntries ?? []) {
		if (!e.content?.trim()) continue;
		if (!ruleWantsMvuTag && PURE_MVU_PATCH_ENTRY_RE.test(e.content)) continue;
		const title = e.comment || e.keys?.[0] || `uid${e.uid}`;
		const s = scoreText(`${title}\n${e.content}`);
		if (s > 0) scoredLore.push({ score: s, title, content: e.content });
	}
	scoredLore.sort((a, b) => b.score - a.score);
	for (const item of scoredLore) {
		pushPart(item.title, item.content);
	}

	if (card?.postHistoryInstructions && scoreText(card.postHistoryInstructions) > 0) {
		pushPart("post_history", card.postHistoryInstructions);
	}
	if (card?.systemPrompt && scoreText(card.systemPrompt) > 0) {
		pushPart("system_prompt", card.systemPrompt);
	}

	return parts.join("\n\n");
}

function summarizeWorldStateForFront(state: WorldState | undefined): string {
	if (!state) return "";
	const lines: string[] = [];
	if (state.time) lines.push(`时间：${state.time}`);
	if (state.location) lines.push(`地点：${state.location}`);
	const chars = Object.entries(state.characters ?? {});
	if (chars.length > 0) {
		lines.push("人物状态：");
		for (const [name, c] of chars.slice(0, 12)) {
			const segs: string[] = [];
			if (typeof c.affinity === "number") segs.push(`好感 ${c.affinity}`);
			if (c.status) segs.push(c.status);
			if (c.at) segs.push(`位于 ${c.at}`);
			if (c.notes) segs.push(c.notes);
			if (segs.length > 0) lines.push(`- ${name}：${segs.join("；")}`);
		}
	}
	if (Array.isArray(state.inventory) && state.inventory.length > 0) {
		lines.push(`物品：${state.inventory.slice(0, 15).join("、")}`);
	}
	const flags = Object.entries(state.flags ?? {});
	if (flags.length > 0) {
		lines.push(`状态标记：${flags.slice(0, 12).map(([k, v]) => `${k}=${v}`).join("；")}`);
	}
	if (state.mvu && typeof state.mvu === "object" && Object.keys(state.mvu).length > 0) {
		lines.push("\n【MVU 状态树最新值】\n" + formatMvuTree(state.mvu));
	}
	return lines.join("\n").trim();
}

export interface CardFrontAddonPromptInput {
	missingRules: ReadonlyArray<DisplayRule>;
	authorExamples: ReadonlyArray<AuthorFrontExample>;
	previousAddon?: string;
	formatHints?: string;
	state?: WorldState;
	userText: string;
	assistantText: string;
	macros: CardFrontMacros;
}

export function buildCardFrontAddonPrompt(input: CardFrontAddonPromptInput): { systemPrompt: string; userText: string } {
	const en = getUiLocale() === "en";
	const ruleLines = input.missingRules.map((r, i) => {
		const src = substRuleSourceMacros(r, input.macros);
		const flags = r.flags || "g";
		return `${i + 1}. ${r.name || "rule"} — /${src}/${flags}`;
	});

	const systemPrompt = en
		? `You are a card-frontend formatting sidecar. The story prose for this turn is already finalized in pure Markdown. Your ONLY job is to generate the card's frontend markup/status block(s) that belong at the end of this turn so the card's display regex rules can render its UI cleanly.

Rules:
- Strictly follow the exact tags, delimiters, field layout, and structure shown in [Previous Turn Frontend Block] or [Author Example from Greeting] so that the output matches the target regex rules listed below.
- Populate every value strictly from [Latest World State] and [This Turn's Story Prose] — never invent contradictions, never rewrite or repeat the story prose.
- Output ONLY the raw frontend block(s) themselves. Do NOT add commentary, explanations, apologies, or extra outer markdown code fences unless the target regex itself requires code fences.
- If none of the target frontend blocks apply to this turn, output an empty string.

Target display regex rules to satisfy:
${ruleLines.join("\n")}`
		: `你是角色卡前端呈现旁路助手。本拍的纯 Markdown 剧情正文已经定稿，你唯一的任务是按原卡前端正则所需的格式，补全本拍末尾的展示标签/状态栏块，供角色卡原生前端皮肤渲染。

铁律：
- 严格遵守【上一拍前端块】或【开场白作者范本】中的标签名、分隔符、字段结构与排版格式，确保输出能被下列目标正则精确匹配；
- 所有数值、时间、地点、状态与内容严格依据【最新世界状态】与【本拍定稿正文】如实更新，绝不编造矛盾事实，也绝不复述或续写剧情正文；
- 只输出前端标签块原文本身；严禁输出任何解释、说明、寒暄，也不要额外套外层 \`\`\` 代码围栏（除非目标正则本身就要求代码围栏）；
- 若本拍完全不适用上述前端块，直接输出空字符串。

待满足的角色卡显示正则：
${ruleLines.join("\n")}`;

	const sections: string[] = [];
	if (input.previousAddon?.trim()) {
		sections.push(
			en
				? `[Previous Turn Frontend Block (preserve this structure and update values)]\n${input.previousAddon.trim()}`
				: `【上一拍前端块（请严格沿用此结构并按本拍更新内容）】\n${input.previousAddon.trim()}`,
		);
	}
	if (input.authorExamples.length > 0) {
		const body = input.authorExamples.map((e) => `<!-- ${e.ruleName} -->\n${e.sample}`).join("\n\n");
		sections.push(
			en
				? `[Author Example from Greeting (exact regex-matching reference)]\n${body}`
				: `【开场白作者范本（100% 匹配原卡正则的标准格式参考）】\n${body}`,
		);
	}
	if (input.formatHints?.trim()) {
		sections.push(
			en
				? `[Card Author Format Notes]\n${input.formatHints.trim()}`
				: `【原卡作者前端格式说明】\n${input.formatHints.trim()}`,
		);
	}
	const stateText = summarizeWorldStateForFront(input.state);
	if (stateText) {
		sections.push(en ? `[Latest World State]\n${stateText}` : `【最新世界状态】\n${stateText}`);
	}
	const clippedStory =
		input.assistantText.length > 8_000
			? `${input.assistantText.slice(0, 3_000)}\n...\n${input.assistantText.slice(-4_500)}`
			: input.assistantText;
	sections.push(
		en
			? `[This Turn's Exchange]\n${input.userText.trim() ? `${input.macros.userName}: ${input.userText.trim()}\n\n` : ""}${clippedStory}`
			: `【本拍定稿正文】\n${input.userText.trim() ? `${input.macros.userName}：${input.userText.trim()}\n\n` : ""}${clippedStory}`,
	);

	return { systemPrompt, userText: sections.join("\n\n") };
}

function stripSingleOuterFence(text: string): string | null {
	const m = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(text.trim());
	return m ? m[1]!.trim() : null;
}

/** 实测校验旁路输出是否至少命中一条缺失显示正则；绝不放行未命中的裸文本污染界面 */
export function verifyFrontAddon(
	rawOutput: string,
	missingRules: ReadonlyArray<DisplayRule>,
	macros: CardFrontMacros,
): { addon: string; matchedRules: string[] } | null {
	const trimmed = rawOutput.trim();
	if (!trimmed) return null;

	const matchAgainst = (candidate: string): string[] => {
		const hits: string[] = [];
		for (const r of missingRules) {
			const re = compileDisplayRuleRegex(r, macros);
			if (re && re.test(candidate)) hits.push(r.name || r.source.slice(0, 40));
		}
		return hits;
	};

	const directHits = matchAgainst(trimmed);
	const unwrapped = stripSingleOuterFence(trimmed);
	if (unwrapped) {
		const unwrappedHits = matchAgainst(unwrapped);
		// 仅当目标正则本身依赖 ``` 围栏（原串命中数严格多于去壳后）时保留外层围栏，否则剥掉模型误套的多余代码围栏
		if (unwrappedHits.length > 0 && unwrappedHits.length >= directHits.length) {
			return { addon: unwrapped, matchedRules: unwrappedHits };
		}
	}
	if (directHits.length > 0) return { addon: trimmed, matchedRules: directHits };
	return null;
}

export interface CardFrontAddonRunDeps {
	sideText: (systemPrompt: string, userText: string) => Promise<string | { error: string }>;
	appendAddonEntry: (record: CardFrontAddonRecord) => void;
	getLeafId: () => string | null;
	onActivity?: (detail: string) => void;
}

export interface CardFrontAddonRunInput {
	entryId?: string;
	storyFile?: string;
	rules: ReadonlyArray<DisplayRule>;
	greetings: ReadonlyArray<string>;
	allLoreEntries?: ReadonlyArray<LorebookEntry>;
	card?: Pick<CharacterCard, "systemPrompt" | "postHistoryInstructions">;
	previousAddon?: string;
	state?: WorldState;
	userText: string;
	assistantText: string;
	macros: CardFrontMacros;
}

export type CardFrontAddonRunOutcome =
	| { kind: "skipped"; reason: string }
	| { kind: "stale" }
	| { kind: "failed"; error: string }
	| { kind: "applied"; record: CardFrontAddonRecord };

/** 执行单拍旁路卡前端标签补全（含静态触发直通、正则验真与分支叶守卫） */
export async function runCardFrontAddonTurn(
	deps: CardFrontAddonRunDeps,
	input: CardFrontAddonRunInput,
): Promise<CardFrontAddonRunOutcome> {
	if (!input.assistantText.trim()) return { kind: "skipped", reason: "no-text" };
	const missingRules = findMissingBlockRules(input.rules, input.assistantText, input.macros);
	if (missingRules.length === 0) return { kind: "skipped", reason: "no-missing-block-rules" };

	const leafBefore = deps.getLeafId();
	const authorExamples = extractAuthorFrontExamples(missingRules, input.greetings, input.macros);

	// 快捷路径：若所有缺失正则均为纯静态触发占位符（如纯 JS 读取 stat_data 的 MVU 状态栏），零模型调用直接复用范本
	const staticHit = tryResolveStaticFrontAddon(missingRules, authorExamples, input.macros);
	let verified: { addon: string; matchedRules: string[] } | null = staticHit;

	if (!verified) {
		const formatHints = extractCardFrontFormatHints(missingRules, input.allLoreEntries, input.card);
		const prompt = buildCardFrontAddonPrompt({
			missingRules,
			authorExamples,
			previousAddon: input.previousAddon,
			formatHints,
			state: input.state,
			userText: input.userText,
			assistantText: input.assistantText,
			macros: input.macros,
		});
		const resp = await deps.sideText(prompt.systemPrompt, prompt.userText);
		if (typeof resp !== "string") return { kind: "failed", error: resp.error };
		verified = verifyFrontAddon(resp, missingRules, input.macros);
		if (!verified) {
			return { kind: "skipped", reason: "unmatched-output" };
		}
	}

	// 叶守卫：调用期间若分支发生跳转/回退/重演，丢弃结果绝不串分支
	if (deps.getLeafId() !== leafBefore) {
		return { kind: "stale" };
	}

	const record: CardFrontAddonRecord = {
		...(input.entryId ? { entryId: input.entryId } : {}),
		...(input.storyFile ? { storyFile: input.storyFile } : {}),
		addon: verified.addon,
		matchedRules: verified.matchedRules,
		createdAt: Date.now(),
	};
	deps.appendAddonEntry(record);
	deps.onActivity?.(
		t("卡前端已补全（{rules}）", {
			rules: verified.matchedRules.slice(0, 3).join(t("、")),
		}),
	);
	return { kind: "applied", record };
}

export interface BranchFrontAddonIndex {
	byEntryId: Map<string, CardFrontAddonRecord>;
	byStoryFile: Map<string, CardFrontAddonRecord>;
	latest?: CardFrontAddonRecord;
}

/** 从会话当前分支提取所有旁路卡前端挂件记录（同键后者覆盖前者） */
export function extractBranchFrontAddons(
	branch: ReadonlyArray<{ type?: string; customType?: string; data?: unknown }>,
): BranchFrontAddonIndex {
	const byEntryId = new Map<string, CardFrontAddonRecord>();
	const byStoryFile = new Map<string, CardFrontAddonRecord>();
	let latest: CardFrontAddonRecord | undefined;
	for (const e of branch) {
		if (e?.type !== "custom" || e.customType !== FRONT_ADDON_ENTRY_TYPE) continue;
		const d = e.data as Partial<CardFrontAddonRecord> | undefined;
		if (!d || typeof d.addon !== "string" || !d.addon.trim()) continue;
		const rec: CardFrontAddonRecord = {
			...(typeof d.entryId === "string" && d.entryId ? { entryId: d.entryId } : {}),
			...(typeof d.storyFile === "string" && d.storyFile ? { storyFile: d.storyFile } : {}),
			addon: d.addon,
			matchedRules: Array.isArray(d.matchedRules) ? d.matchedRules.filter((x): x is string => typeof x === "string") : [],
			createdAt: typeof d.createdAt === "number" ? d.createdAt : 0,
		};
		if (rec.entryId) byEntryId.set(rec.entryId, rec);
		if (rec.storyFile) byStoryFile.set(rec.storyFile, rec);
		latest = rec;
	}
	return { byEntryId, byStoryFile, latest };
}

/** 仅在存在旁路前端块且启用展示皮肤时拼接至正文末尾，送入 prepareDisplayText；绝不改动原始正文文件 */
export function appendFrontAddonForDisplay(body: string, addon: string | undefined, skinActive: boolean): string {
	if (!skinActive || !addon || !addon.trim()) return body;
	if (!body.trim()) return addon.trim();
	return `${body.trimEnd()}\n\n${addon.trim()}`;
}
