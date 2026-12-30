/**
 * 开场白装配（角色卡能力，非生成流程）。
 *
 * 统一真源：按工作区（优先）或全局配置的 greeting/greetingIndex 从非空开场白池取一条、
 * 跑 {{char}}/{{user}} 宏替换、加标题，并返回 UI 切换条所需的非空序位与总数。
 */

import { applyMacros } from "./card.ts";
import { getUiLocale } from "./i18n/index.ts";
import type { CharacterCard, RpConfig } from "./types.ts";

export interface GreetingWorkspaceMetaLike {
	greeting?: boolean;
	greetingIndex?: number;
	userName?: string;
}

export interface ResolvedGreeting {
	/** 组装后的开场白正文（含标题与宏替换） */
	text: string;
	/** 非空开场白池中的 0-based 序位（UI 角标用 index + 1） */
	index: number;
	/** 非空开场白总数 */
	total: number;
	/** 对应 [firstMes, ...alternateGreetings] 的全量下标 */
	fullIndex: number;
}

/**
 * 解析当前生效的开场白条目与角标元数据：
 * - V3 工作区传入 wsMeta 时，严格以 wsMeta.greeting / wsMeta.greetingIndex（缺省 0）为准，绝不串台继承别的工作区残留；
 * - 若选中槽位为空（例如 00-default.md 为空但 01-alt.md 有内容），自动回落到第一条非空开场白；
 * - 全部槽位为空或显式关闭开场白时返回 null。
 */
export function resolveGreetingSelection(
	card: CharacterCard,
	config: RpConfig,
	wsMeta?: GreetingWorkspaceMetaLike | null,
): ResolvedGreeting | null {
	const enabled = wsMeta?.greeting !== undefined ? wsMeta.greeting : config.greeting !== false;
	if (!enabled) return null;

	const fullPool = [card.firstMes, ...card.alternateGreetings].map((raw, fullIndex) => ({
		fullIndex,
		raw: typeof raw === "string" ? raw : "",
	}));
	const nonempty = fullPool.filter((x) => x.raw.trim().length > 0);
	if (nonempty.length === 0) return null;

	const wantFullIdx = wsMeta ? (wsMeta.greetingIndex ?? 0) : (config.greetingIndex ?? 0);
	let pos = nonempty.findIndex((x) => x.fullIndex === wantFullIdx);
	if (pos < 0) pos = 0;
	const picked = nonempty[pos]!;
	const userName = wsMeta?.userName?.trim() || config.userName;
	const head = getUiLocale() === "en" ? `[Opening · ${card.name}]` : `【开场 · ${card.name}】`;
	const text = `${head}\n${applyMacros(picked.raw, { charName: card.name, userName })}`;
	return {
		text,
		index: pos,
		total: nonempty.length,
		fullIndex: picked.fullIndex,
	};
}

/** 开场白正文（首条 firstMes 或用户选中的备选开场白；宏已替换） */
export function buildGreeting(
	card: CharacterCard,
	config: RpConfig,
	wsMeta?: GreetingWorkspaceMetaLike | null,
): string {
	const resolved = resolveGreetingSelection(
		card,
		{ ...config, greeting: true },
		wsMeta ? { ...wsMeta, greeting: true } : wsMeta,
	);
	if (resolved) return resolved.text;
	const head = getUiLocale() === "en" ? `[Opening · ${card.name}]` : `【开场 · ${card.name}】`;
	const userName = wsMeta?.userName?.trim() || config.userName;
	return `${head}\n${applyMacros(card.firstMes ?? "", { charName: card.name, userName })}`;
}
