/**
 * 用户规矩（刀2，docs/PLAN-AGENT-SLOTS.md §七）：把「追加 system」这个 agent 能力
 * 还给用户。两级文件，stage 每拍现读（materials 指纹缓存）：
 *
 * - 全局：`<agentDir>/APPEND_SYSTEM.md`（路径与 pi 的同名槽位一致；RP 会话已退出
 *   pi 的原生 append 发现——单一主人是 stage，不双份、且改动下一拍即生效，
 *   不必像 pi 原生那样重启）。
 * - 卡级：`cards/<卡>/APPEND_SYSTEM.md`（只对这张卡生效，接在全局之后）。
 *
 * 纯函数 + 零模块级可变状态（jiti 二象性红线），可单测。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { getUiLocale, type UiLocale } from "./i18n/index.ts";
import {
	LEGACY_AGENT_APPEND_SYSTEMS,
	LEGACY_AGENT_WRITER_SYSTEMS,
	LEGACY_CARD_WORKSPACE_SYSTEMS,
	LEGACY_DRAFT_APPEND_SYSTEMS,
	LEGACY_RP_WRITER_SYSTEMS,
} from "./paths.ts";
import { parsePromptEntries, renderForModel } from "./prompt-entries.ts";

/** 用户规矩文件名（两级同名，对齐 pi 的 APPEND_SYSTEM.md 习惯） */
export const USER_RULES_FILE = "APPEND_SYSTEM.md";
/** agent 模式的全局追加槽：与 APPEND_SYSTEM.md 平级、二选一——扮演轮读前者，agent 轮读本文件 */
const AGENT_RULES_FILE = "AGENT_APPEND_SYSTEM.md";
/** 节点 3（动笔写正文）全局执笔规则槽：按模式隔离，供 stage_perform / story_compose 直接读入末尾热区 */
export const RP_WRITER_RULES_FILE = "RP_WRITER.md";
export const AGENT_WRITER_RULES_FILE = "AGENT_WRITER.md";

export type ShippedSlotName =
	| "SYSTEM.md"
	| "APPEND_SYSTEM.md"
	| "AGENT_APPEND_SYSTEM.md"
	| "RP_WRITER.md"
	| "AGENT_WRITER.md";

const EN_SLOT_FILE: Record<ShippedSlotName, string> = {
	"SYSTEM.md": "SYSTEM.en.md",
	"APPEND_SYSTEM.md": "APPEND_SYSTEM.en.md",
	"AGENT_APPEND_SYSTEM.md": "AGENT_APPEND_SYSTEM.en.md",
	"RP_WRITER.md": "RP_WRITER.en.md",
	"AGENT_WRITER.md": "AGENT_WRITER.en.md",
};

const normText = (s: string): string => s.replace(/\r\n/g, "\n").trim();

/** 读取随包内置提示词正本（按 locale 取中文或英文；缺英文文件时回落中文） */
export function shippedSlotPrompt(slot: ShippedSlotName, locale: UiLocale = getUiLocale()): string {
	const readAsset = (name: string): string => {
		try {
			return readFileSync(new URL(`../assets/${name}`, import.meta.url), "utf8");
		} catch {
			return "";
		}
	};
	if (locale === "en") {
		const enText = readAsset(EN_SLOT_FILE[slot]);
		if (enText.trim()) return enText;
	}
	return readAsset(slot);
}

function legacyShippedSlotSet(slot: ShippedSlotName): ReadonlySet<string> {
	if (slot === "SYSTEM.md") return LEGACY_CARD_WORKSPACE_SYSTEMS;
	if (slot === "AGENT_APPEND_SYSTEM.md") return LEGACY_AGENT_APPEND_SYSTEMS;
	if (slot === "APPEND_SYSTEM.md") return LEGACY_DRAFT_APPEND_SYSTEMS;
	if (slot === "RP_WRITER.md") return LEGACY_RP_WRITER_SYSTEMS;
	if (slot === "AGENT_WRITER.md") return LEGACY_AGENT_WRITER_SYSTEMS;
	return new Set();
}

/** 判断某段文本是否仍等于随包默认正本（当前或历史版本，中/英任一匹配即视为未手改） */
export function isShippedSlotDefault(slot: ShippedSlotName, content: string): boolean {
	const n = normText(content);
	if (!n) return false;
	const zh = normText(shippedSlotPrompt(slot, "zh"));
	if (zh && n === zh) return true;
	const en = normText(shippedSlotPrompt(slot, "en"));
	if (en && n === en) return true;
	return legacyShippedSlotSet(slot).has(n);
}

/**
 * 读取全局提示词槽位：
 * - 文件存在且已被用户手改 → 原样返回，绝不覆盖；
 * - 文件内容仍为未手改的随包默认正本（中或英）→ 自动按目标 locale 返回对应语言正本；
 * - 文件缺失 → 可选回落随包正本（fallbackToShipped 默认 false，与历史 readUserRules 行为兼容）。
 */
export function readLocalizedGlobalSlot(
	filePath: string,
	slot: ShippedSlotName,
	opts?: { locale?: UiLocale; fallbackToShipped?: boolean; fallbackOnEmpty?: boolean },
): string {
	const locale = opts?.locale ?? getUiLocale();
	if (existsSync(filePath)) {
		try {
			const raw = readFileSync(filePath, "utf-8");
			if (!raw.trim()) return opts?.fallbackOnEmpty ? shippedSlotPrompt(slot, locale) : raw;
			if (isShippedSlotDefault(slot, raw)) return shippedSlotPrompt(slot, locale);
			return raw;
		} catch {
			return opts?.fallbackToShipped ? shippedSlotPrompt(slot, locale) : "";
		}
	}
	return opts?.fallbackToShipped ? shippedSlotPrompt(slot, locale) : "";
}

/** agentDir：与 paths.ts preferLiyuanAgentHome 同一约定（启动时写 env；只认 LIYUAN_*，PI_* 不当输入） */
export function rulesAgentDir(): string {
	return process.env.LIYUAN_CODING_AGENT_DIR || join(homedir(), ".liyuan", "agent");
}

export function globalRulesPath(): string {
	return join(rulesAgentDir(), USER_RULES_FILE);
}

export function agentRulesPath(): string {
	return join(rulesAgentDir(), AGENT_RULES_FILE);
}

/** 节点 3 扮演模式动笔提示词槽位（`~/.liyuan/agent/RP_WRITER.md`） */
export function rpWriterRulesPath(): string {
	return join(rulesAgentDir(), RP_WRITER_RULES_FILE);
}

/** 节点 3 写作模式动笔提示词槽位（`~/.liyuan/agent/AGENT_WRITER.md`） */
export function agentWriterRulesPath(): string {
	return join(rulesAgentDir(), AGENT_WRITER_RULES_FILE);
}

/**
 * SYSTEM.md（刀1 播种的扮演骨架）：pi customPrompt 槽位，启动时装载缓存——
 * 与两级规矩文件（每拍现读）不同，改它要**重启梨园**才生效；清空/删除则退回
 * 随包骨架并每拍告警（roleplay.ts 兜底）。前端「全局系统提示词」编辑器用。
 */
export function systemPromptPath(): string {
	return join(rulesAgentDir(), "SYSTEM.md");
}

export function cardRulesPath(cardDir: string): string {
	return join(cardDir, USER_RULES_FILE);
}

export interface UserRules {
	global: string;
	/** agent 模式的全局追加（AGENT_APPEND_SYSTEM.md）；扮演轮不读 */
	agent: string;
	card: string;
}

export function readUserRules(cardDir: string): UserRules {
	const read = (p: string): string => {
		if (!existsSync(p)) return "";
		try {
			return readFileSync(p, "utf-8");
		} catch {
			return "";
		}
	};
	return {
		global: readLocalizedGlobalSlot(globalRulesPath(), "APPEND_SYSTEM.md"),
		agent: readLocalizedGlobalSlot(agentRulesPath(), "AGENT_APPEND_SYSTEM.md"),
		card: read(cardRulesPath(cardDir)),
	};
}

/**
 * 提取用户在全局系统提示词槽位（`~/.liyuan/agent/{SYSTEM,APPEND_SYSTEM,AGENT_APPEND_SYSTEM}.md`）中
 * **自己新增或改写的非默认条款**，剥离梨园自带的默认工程手册条目。
 *
 * 用途：动笔脱壳那一跳需要剥掉工程协作/目录/工具手册，但若用户在全局槽位里自己手加了破限或创作规矩，
 * 必须 100% 原样保留进动笔那一跳，绝不误杀。
 */
export function extractCustomGlobalSlotEntries(slot: ShippedSlotName, raw: string): string {
	const cleaned = renderForModel(raw);
	if (!cleaned.trim()) return "";
	if (isShippedSlotDefault(slot, raw) || isShippedSlotDefault(slot, cleaned)) return "";

	// 收集当前及历史随包中/英默认正本中每一节的规范化内容指纹（防止语言切换或版本升级误把默认工程条目当成用户手写）
	const defaultEntries = [
		...parsePromptEntries(renderForModel(shippedSlotPrompt(slot, "zh"))),
		...parsePromptEntries(renderForModel(shippedSlotPrompt(slot, "en"))),
		...[...legacyShippedSlotSet(slot)].flatMap((legacy) => parsePromptEntries(renderForModel(legacy))),
	].filter((e) => e.enabled);
	const defaultEntryBodies = new Set<string>();
	const defaultNamedPairs = new Set<string>();
	for (const d of defaultEntries) {
		const body = normText(d.content);
		if (body) defaultEntryBodies.add(body);
		defaultNamedPairs.add(`${normText(d.title)}::${body}`);
	}

	const kept: string[] = [];
	for (const entry of parsePromptEntries(raw)) {
		if (!entry.enabled) continue;
		const title = normText(entry.title);
		const body = normText(entry.content);
		if (!title && !body) continue;
		const key = `${title}::${body}`;
		if (defaultNamedPairs.has(key)) continue;
		if (!title && body && defaultEntryBodies.has(body)) continue;
		if (entry.name) {
			const hashes = "#".repeat(Math.max(1, Math.min(6, entry.level || 2)));
			kept.push(body ? `${hashes} ${entry.name}\n\n${body}` : `${hashes} ${entry.name}`);
		} else if (body) {
			kept.push(body);
		}
	}
	return kept.join("\n\n").trim();
}

/**
 * 读取用户在全局槽位（`SYSTEM.md` + 当前模式对应 `APPEND_SYSTEM.md` / `AGENT_APPEND_SYSTEM.md`）中
 * 手写新增或改写的全部非默认条款（供脱壳动笔那一跳保活用户全局破限与规矩）。
 */
export function readCustomGlobalRulesForMode(mode: "agent" | "roleplay", rawSystemOverride?: string): string {
	const readSafe = (p: string): string => {
		if (!existsSync(p)) return "";
		try {
			return readFileSync(p, "utf-8");
		} catch {
			return "";
		}
	};
	const sysRaw = rawSystemOverride !== undefined ? rawSystemOverride : readSafe(systemPromptPath());
	const modeSlot: ShippedSlotName = mode === "agent" ? "AGENT_APPEND_SYSTEM.md" : "APPEND_SYSTEM.md";
	const modeRaw = readSafe(mode === "agent" ? agentRulesPath() : globalRulesPath());
	return [
		extractCustomGlobalSlotEntries("SYSTEM.md", sysRaw),
		extractCustomGlobalSlotEntries(modeSlot, modeRaw),
	]
		.filter(Boolean)
		.join("\n\n")
		.trim();
}

/**
 * 读取节点 3（动笔写正文）当前模式已启用的执笔规则（剥离关闭条目与注释块）。
 * 文件不存在时回落随包默认正本（按当前界面语言自动切换），全关则返回空串。
 */
export function readWriterRulesForMode(mode: "agent" | "roleplay", locale?: UiLocale): string {
	const slot: ShippedSlotName = mode === "agent" ? "AGENT_WRITER.md" : "RP_WRITER.md";
	const filePath = mode === "agent" ? agentWriterRulesPath() : rpWriterRulesPath();
	const raw = readLocalizedGlobalSlot(filePath, slot, { locale, fallbackToShipped: true });
	return renderForModel(raw).trim();
}
