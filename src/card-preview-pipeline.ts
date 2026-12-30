/**
 * 角色卡前端显示管线追踪器（纯函数、无 DOM，服务端无浏览器兜底与真预览共用）。
 *
 * 复用与正式显示层 100% 同源的规则：
 * applyMacros → mountMvuPanel → rulesAtDepth → 逐条正则匹配追踪 → 残留占位符/宏检测。
 */
import { applyMacros } from "./card-macros.ts";
import { expandSkinReplacement, requiredLiteral } from "./cardSkin.ts";
import { rulesAtDepth, type CardFrontSnapshot, type DisplayRule } from "./cardfront.ts";
import { mountMvuPanel } from "./mvu.ts";

export interface MatchedRuleTrace {
	name: string;
	source: "preset" | "card";
	hits: number;
}

export interface CardPreviewPipelineTrace {
	macrosReplaced: number;
	mvuPlaceholderMounted: boolean;
	rulesEvaluated: number;
	rulesMatched: MatchedRuleTrace[];
	rulesSkippedByDepth: string[];
	htmlDetected: boolean;
	residualPlaceholders: string[];
}

const escapeReg = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function substRuleMacros(text: string, macros: { charName: string; userName: string }, forRegex: boolean): string {
	const char = forRegex ? escapeReg(macros.charName) : macros.charName;
	const user = forRegex ? escapeReg(macros.userName) : macros.userName;
	return text.replace(/\{\{\s*char\s*\}\}/gi, () => char).replace(/\{\{\s*user\s*\}\}/gi, () => user);
}

const HTML_DETECT_RE = /```html\b|<!doctype\s+html|<html\b|<style\b|<script\b|<div\b|<table\b/i;

/**
 * 扫描最终渲染产物中的残留协议占位符与常见未展开宏：
 * 剥离 <script> / <style> 内部，避免把 JS/Vue/Handlebars 代码误判成残留宏。
 */
export function detectResidualTokens(renderedText: string): string[] {
	const found = new Set<string>();
	const outsideCode = renderedText
		.replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
		.replace(/<style\b[\s\S]*?<\/style\s*>/gi, "");

	if (/<StatusPlaceHolderImpl\s*\/>/i.test(outsideCode)) {
		found.add("<StatusPlaceHolderImpl/>");
	}
	const macroRe = /\{\{\s*(char|user|persona|scenario|description|personality|lastMessage|lastUserMessage|lastCharMessage)\s*\}\}/gi;
	for (const m of outsideCode.matchAll(macroRe)) {
		found.add(m[0]);
	}
	return [...found];
}

export function traceCardFrontPipeline(
	message: string,
	front: Pick<CardFrontSnapshot, "rules" | "charName" | "userName">,
	depth = 0,
): CardPreviewPipelineTrace {
	const macros = { charName: front.charName, userName: front.userName };
	const beforeMacros = message;
	const macroTokenMatches = beforeMacros.match(/\{\{\s*(?:char|user)\s*\}\}/gi)?.length ?? 0;
	const afterMacros = applyMacros(beforeMacros, macros);
	const macrosReplaced = afterMacros !== beforeMacros ? Math.max(1, macroTokenMatches) : 0;

	const mounted = mountMvuPanel(afterMacros, front.rules);
	const mvuPlaceholderMounted = mounted !== afterMacros;

	const activeRules = rulesAtDepth(front.rules, depth);
	const activeSet = new Set<DisplayRule>(activeRules);
	const rulesSkippedByDepth = front.rules
		.filter((r) => !activeSet.has(r))
		.map((r, i) => r.name || `规则#${i + 1}`);

	let out = mounted;
	let lower: string | null = null;
	const rulesMatched: MatchedRuleTrace[] = [];

	for (let idx = 0; idx < activeRules.length; idx++) {
		const r = activeRules[idx]!;
		try {
			const source = substRuleMacros(r.source, macros, r.substituteRegex !== 1);
			const lit = requiredLiteral(source);
			if (lit) {
				if (r.flags.includes("i")) {
					if (lower === null) lower = out.toLowerCase();
					if (!lower.includes(lit.toLowerCase())) continue;
				} else if (!out.includes(lit)) {
					continue;
				}
			}
			const re = new RegExp(source, r.flags);
			const template = substRuleMacros(r.replace, macros, false);
			let hits = 0;
			const before = out;
			out = out.replace(re, (match, ...args) => {
				hits++;
				const last = args[args.length - 1];
				const hasNamed = typeof last === "object" && last !== null;
				const captEnd = hasNamed ? args.length - 3 : args.length - 2;
				const captures = args.slice(0, Math.max(0, captEnd)) as Array<string | undefined>;
				return expandSkinReplacement(template, match, captures, r.trim);
			});
			if (hits > 0) {
				rulesMatched.push({
					name: r.name || `规则#${idx + 1}`,
					source: r.origin === "preset" ? "preset" : "card",
					hits,
				});
			}
			if (out !== before) lower = null;
		} catch {
			// 单条坏规则跳过，与 applyCardSkin 口径一致
		}
	}

	return {
		macrosReplaced,
		mvuPlaceholderMounted,
		rulesEvaluated: activeRules.length,
		rulesMatched,
		rulesSkippedByDepth,
		htmlDetected: HTML_DETECT_RE.test(out),
		residualPlaceholders: detectResidualTokens(out),
	};
}
