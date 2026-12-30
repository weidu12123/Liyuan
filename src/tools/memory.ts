/**
 * 向量语义检索工具（memory_search）：
 * 仅负责语义召回压缩归档的早期剧情与外部导入向量库；
 * 项目明文笔记（<ws>/memory/*.md）由模型直接使用原生 read/grep/edit/write 维护。
 */

import { getUiLocale, t } from "../i18n/index.ts";
import { errText, strArg, type ToolResult, type ToolSpec } from "./registry.ts";

/** 命中条目的结构子集（与 stage 的 MemoryHitLike 同形，便于离线单测） */
export interface MemoryHitLike {
	text: string;
	ref?: string;
	version?: string;
	score?: number;
	meta?: { title?: string; fileName?: string; source?: string; scope?: string; nodeId?: string; chatId?: string };
}

export interface MemorySearchResult {
	hits: MemoryHitLike[];
	sources: Array<{ scope: string; status: "ok" | "disabled" | "unavailable" | "error"; error?: string }>;
}

export interface MemoryDocument extends MemoryHitLike {
	ref: string;
	version: string;
	relatedRefs?: string[];
	note?: string;
}

/** 列表条目的结构子集（供内存管理 REST/单测复用） */
export interface MemoryChunkLike {
	id: string;
	ref?: string;
	text: string;
	textLen?: number;
	createdAt?: string;
	meta?: { title?: string; fileName?: string; source?: string };
}

export interface MemoryDeps {
	/** 检索本对话向量记忆（合并剧情归档库与外部资料库，宿主已按 scope 绑定） */
	searchMemory: (query: string) => Promise<MemoryHitLike[] | MemorySearchResult>;
}

export const memorySearch: ToolSpec<MemoryDeps> = {
	name: "memory_search",
	domain: "memory",
	mode: "read",
	surfaces: ["stage", "extension"],
	label: "检索剧情记忆",
	description: (ctx) =>
		getUiLocale() === "en"
			? ctx.surface === "stage"
				? "Semantically search archived early-story memory and external vector stores for the current session. Use when recalling distant events that scrolled out of context (for workspace memory/*.md notes, use read/grep directly). Query in the story's language."
				: "Search the current story session's vector memory stores (archived prose, rolling summaries, imported docs) for inspection."
			: ctx.surface === "stage"
				? "语义检索当前会话的向量记忆库（压缩归档的早期剧情、滚动摘要、导入资料）。需要模糊召回已滑出上下文的远古细节时调用（工作区 memory/*.md 明文笔记请直接用 read/grep 查阅）。用剧情原文语言检索。"
				: "检索当前剧情对话的向量记忆库（剧情摘要、早期归档正文、导入资料），用于诊断「模型记得什么」。",
	parameters: () => ({
		type: "object",
		properties: {
			query: {
				type: "string",
				description:
					getUiLocale() === "en"
						? "Keywords or a one-sentence question about past events"
						: "关键词或一句话问题（关于过去发生的事）",
			},
		},
		required: ["query"],
	}),
	async run(args, deps, ctx): Promise<ToolResult> {
		const en = getUiLocale() === "en";
		const stage = ctx.surface === "stage";
		const query = strArg(args, "query");
		if (!query) return { text: en ? "Missing required parameter: query." : "缺少 query 参数。" };

		let hits: MemoryHitLike[] = [];
		let sourceReport: MemorySearchResult["sources"] = [];
		try {
			const result = await deps.searchMemory(query);
			hits = Array.isArray(result) ? result : result.hits;
			if (!Array.isArray(result)) sourceReport = result.sources;
		} catch (err) {
			return {
				isError: true,
				text: en
					? stage
						? `Story store search failed: ${errText(err)}. Continue writing from established facts.`
						: `Story store search failed: ${errText(err)}`
					: stage
						? `剧情库检索失败：${errText(err)}。按已知事实继续写。`
						: `剧情库检索失败：${errText(err)}`,
			};
		}

		if (hits.length === 0) {
			if (sourceReport.length) {
				return {
					text: JSON.stringify({ hits: [], sources: sourceReport }),
					isError: sourceReport.every((s) => s.status === "error" || s.status === "unavailable"),
					activity: t("查记忆「{q}」· 无命中", { q: query }),
				};
			}
			return {
				text: en
					? stage
						? "No hits in the story store (vector memory may be disabled, or this content has not been archived). Do not fabricate specific past details — keep them vague in prose or rely on established facts."
						: `(No memory hits for "${query}"; vector memory may be disabled or this content has not been stored yet.)`
					: stage
						? "剧情库无命中（可能未启用向量记忆，或该内容未被归档）。不要臆造当年的具体细节——正文里模糊化处理，或沿用已确立的事实。"
						: `（记忆库未命中「${query}」；也可能是向量记忆未启用，或该内容尚未入库。）`,
				activity: t("查剧情库「{q}」· 无命中", { q: query }),
			};
		}

		const text = hits
			.map((h, i) => {
				const tag = h.meta?.title || h.meta?.fileName || h.meta?.source || (en ? "Memory" : "记忆");
				if (en) {
					return `${i + 1}. [${tag}]${h.ref ? ` ref: ${h.ref}` : ""}${h.meta?.scope ? ` scope: ${h.meta.scope}` : ""}${h.meta?.chatId ? ` chat: ${h.meta.chatId}` : ""}${h.meta?.nodeId ? ` node: ${h.meta.nodeId}` : ""}\n${h.text}`;
				}
				return `${i + 1}. 〔${tag}〕${h.ref ? ` ref: ${h.ref}` : ""}${h.meta?.scope ? ` 来源范围: ${h.meta.scope}` : ""}${h.meta?.chatId ? ` 局: ${h.meta.chatId}` : ""}${h.meta?.nodeId ? ` 节点: ${h.meta.nodeId}` : ""}\n${h.text}`;
			})
			.join("\n\n");
		return {
			text: (sourceReport.length ? JSON.stringify({ sources: sourceReport }) + "\n\n" : "") + text,
			activity: t("查剧情库「{q}」· {n} 条", { q: query, n: hits.length }),
			details: { count: hits.length },
		};
	},
};

export const memoryTools: ToolSpec<MemoryDeps>[] = [memorySearch];
