/**
 * 台上素材装载（PLAN-RP-HARNESS M1）。
 *
 * 每拍开演前从磁盘现读：配置 / 角色卡 / 世界书 / 预设（宏求值）。
 * 引擎每回合调用一次——改卡、改预设、挂书即时生效，没有热重载缝隙。
 * 顺带刷新显示层折叠标签注册表（server 侧单实例，与扩展无共享）。
 *
 * 本模块只读盘、不写盘、零 pi 依赖。
 */

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { getUiLocale } from "../i18n/index.ts";
import { resolveCardSpace } from "../cardspace.ts";

import { loadCardFile, readCardRawJson } from "../card.ts";
import { displayRules, promptRules, extractRegexScripts, type DisplayRule } from "../cardfront.ts";
import {
	applyDisabledLore,
	constantEntries,
	loadLorebookFile,
	mergeEntries,
	mountedLorebookPaths,
	setMountedLorebooks,
} from "../lorebook.ts";
import { addHistoryStripTags, extractHistoryStripTagsFromRegexScripts, resetDisplayTagExtras } from "../postprocess.ts";
import { stripProtocolEntries, type ProtocolDrop } from "../protocol-detect.ts";
import { applyDeclarations, declarationPathFor, readDeclaration } from "../lorebook-declare.ts";
import { agentRulesPath, globalRulesPath, readUserRules, type UserRules } from "../user-rules.ts";
import { renderForModel, renderSkillBodyForModel } from "../prompt-entries.ts";
import { stripMvuRuleEntries } from "../mvu.ts";
import { extractAuthorScripts } from "../authorScripts.ts";
import { isBuiltinSkillDefaultRaw, PERSONAS_FILE, resolveConfigPath, shippedSkillRaw } from "../paths.ts";
import { loadPersonas, personaForCard } from "../personas.ts";
import { DEFAULT_CONFIG, type CharacterCard, type LorebookEntry, type RpConfig } from "../types.ts";
import { resolveWorkspace, workspaceContentStamp } from "../workspace.ts";
import { readWorkspaceCardData } from "../workspace-codec.ts";
import type { ConstantLoreMode, WorkspaceInfo } from "../workspace-types.ts";

export type StageAgentRole = "roleplay" | "agent";

/** 蓝灯自动模式（auto）的静态直注安全阀字数上限：中小卡全量直注零漏设，超肥蓝灯自动将超出条目转目录索引按需 read */
export const DEFAULT_CONSTANT_LORE_AUTO_LIMIT = 32_000;

export interface ExplicitBoundPersona {
	name: string;
	persona: string;
}

export interface ConstantLorePartition {
	mode: ConstantLoreMode;
	/** 直接静态注入系统提示词与执笔冷背景的蓝灯条目 */
	inline: LorebookEntry[];
	/** 因超预算或切至 index 模式而降级为目录索引、由模型按需 read 的蓝灯条目 */
	indexed: LorebookEntry[];
	/** 全部生效蓝灯条目的总字符数 */
	totalChars: number;
	/** 静态直注部分字符数 */
	inlineChars: number;
}

export interface StageMaterials {
	config: RpConfig;
	card: CharacterCard;
	cardAuthorScripts: ReturnType<typeof extractAuthorScripts>;
	/** 已挂载世界书 + 补充设定集 overlay，禁用项与外部插件协议条目已剔除 */
	entries: LorebookEntry[];
	/** 全量原始世界书条目池（含 enabled:false 及卡内嵌 character_book 条目，供提示词模板 getwi 按标题拉取） */
	allLoreEntries?: LorebookEntry[];
	/** 卡档案原始文本（供提示词模板按节解析 @@if 与 <% ... %>） */
	cardAgentsRaw?: string;
	/** skill 一等素材位（扮演槽位兼容别名）：全局 → 工作区两级合并 */
	skillFiles: SkillFile[];
	/** 双 Agent 严格隔离的可见技能清单（roleplay / agent） */
	skillFilesByRole?: Record<StageAgentRole, SkillFile[]>;
	/** M-C2：被判死的外部插件协议条目（世界书通道 H 类退场） */
	protocolDrops: ProtocolDrop[];
	/** 全局系统提示词两槽（APPEND_SYSTEM.md / AGENT_APPEND_SYSTEM.md），每拍现读；不再读工作区根目录规则 */
	userRules: UserRules;
	/** 已废弃（保留空串兼容旧接口类型） */
	cardAgents: string;
	/** 送模侧作者正则（promptOnly/破坏性，预设+卡）——rebuildHistory 应用，剥「作者不想让模型看」的块 */
	promptRules: DisplayRule[];
	/** 显示侧作者正则（角色卡自身美化/状态栏正则）——供后台旁路按需补全原卡前端标签 */
	cardDisplayRules: DisplayRule[];
	/** V3 明文工作区目录绝对路径（旧单文件卡为 undefined） */
	workspaceDir?: string;
	/** 蓝灯世界书注入策略（来自工作区 workspace.json，缺省 "auto"） */
	constantLoreMode?: ConstantLoreMode;
	/** 当前生效的用户角色人设（所见即所得：工作区显式覆盖 → 卡/工作区锁定 → 全局当前选中身份；空白人设时为 undefined） */
	explicitPersona?: ExplicitBoundPersona;
}

const resolvePath = (cwd: string, p: string): string => (isAbsolute(p) ? p : join(cwd, p));

/** 读配置（含旧字段迁移）；文件缺失/损坏回落默认 */
export function loadStageConfig(cwd: string): RpConfig {
	const configPath = resolveConfigPath(cwd);
	let raw: RpConfig = { ...DEFAULT_CONFIG };
	if (existsSync(configPath)) {
		try {
			raw = { ...DEFAULT_CONFIG, ...(JSON.parse(readFileSync(configPath, "utf8")) as Partial<RpConfig>) };
		} catch {
			raw = { ...DEFAULT_CONFIG };
		}
	}
	return setMountedLorebooks(raw, mountedLorebookPaths(raw));
}

/** frontmatter `guard` 取值：声明该 skill 在特定写入/演出动作前的轻守卫语义（数据驱动，不硬编码技能名） */
export type SkillGuardTarget = "new-story" | "rp-beat";

/** skill 文件（agentskills.io 布局：skills/<name>/SKILL.md，frontmatter name+description 必填） */
export interface SkillFile {
	name: string;
	/** 模型判断「何时该读这条」的唯一依据；随 skill_read 工具描述送达 */
	description: string;
	body: string;
	/** 存储目录名（skills/<dir>/SKILL.md；编辑器按它定位文件，通常与 name 一致） */
	dir?: string;
	root?: string;
	scope?: "global" | "card";
	shadowed?: boolean;
	/** 被覆盖时，生效方的作用域 */
	shadowedBy?: "global" | "card";
	/** frontmatter `disable-model-invocation: true`：对模型隐身（不上 skill_read 清单，也读不到正文）。
	 *  与办事笔记（src/skills.ts）同一个键、同一个语义；编辑器仍列出它，只有送模那一侧滤掉。 */
	disableModelInvocation?: boolean;
	/** frontmatter `mode`：`authoring`/`agent` 仅写作模式可见；`roleplay` 仅扮演模式可见；缺省全模式可见 */
	mode?: "roleplay" | "agent" | "authoring";
	/** frontmatter `guard: new-story`：声明本技能为新建 story/ 正文前的守卫技能（由 novel-delay-guard 执行 Two-Try 兜底） */
	guard?: SkillGuardTarget;
}

/**
 * 扫描 skills/ 目录（M-R2 §4.C）。frontmatter 缺 name/description 的包跳过（不猜）；
 * 解析是死板的数据读取——内容全部署名归包作者，harness 零改写。
 */
function resolveActiveWorkspace(cwd: string, config: RpConfig): WorkspaceInfo | null {
	if (config.workspace) {
		const hit = resolveWorkspace(cwd, config.workspace);
		if (hit) return hit;
	}
	if (config.card) {
		const hit = resolveWorkspace(cwd, config.card);
		if (hit) return hit;
	}
	return null;
}

export function stageSkillRoot(cwd: string, scope?: "global" | "card"): string {
	if (scope === "global") return join(cwd, "skills");
	const cfg = loadStageConfig(cwd);
	const ws = resolveActiveWorkspace(cwd, cfg);
	if (ws) {
		if (existsSync(ws.paths.skillsDir)) return ws.paths.skillsDir;
		const legacy = join(ws.dir, "技能");
		return existsSync(legacy) ? legacy : ws.paths.skillsDir;
	}
	const card = resolveCardSpace(cwd, cfg.card);
	if (scope === "card" && !card) throw new Error("当前没有卡级技能目录。");
	return card ? join(card.dir, "技能") : join(cwd, "skills");
}

function scanSkillRoot(root: string, scope: "global" | "card"): SkillFile[] {
	if (!existsSync(root)) return [];
	const out: SkillFile[] = [];
	for (const dir of readdirSync(root, { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const file = join(root, dir.name, "SKILL.md");
		if (!existsSync(file)) continue;
		let raw = "";
		try {
			const rel = relative(realpathSync(root), realpathSync(file));
			if (isAbsolute(rel) || rel.startsWith("..")) continue;
			raw = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		// frontmatter: --- fence, key: value lines (no regex; line-based)
		const parseSkillRaw = (text: string): { meta: Map<string, string>; body: string } | null => {
			const lines = text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
			if ((lines[0] ?? "").trim() !== "---") return null;
			const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
			if (end < 0) return null;
			const m = new Map<string, string>();
			for (const line of lines.slice(1, end)) {
				const colon = line.indexOf(":");
				if (colon > 0) m.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
			}
			return { meta: m, body: lines.slice(end + 1).join("\n").trim() };
		};
		const diskParsed = parseSkillRaw(raw);
		if (!diskParsed) continue;
		const diskDisabled = diskParsed.meta.get("disable-model-invocation") === "true";

		// 与节点 1/3 的 readLocalizedGlobalSlot 1:1 对称：
		// 若全局内置技能仍等于未手改的随仓默认正本（中/英/历史版），自动按当前界面语言投影对应语言正本，同时严格保留磁盘开关状态
		let effectiveParsed = diskParsed;
		if (scope === "global" && isBuiltinSkillDefaultRaw(dir.name, raw)) {
			const localizedRaw = shippedSkillRaw(dir.name, getUiLocale());
			if (localizedRaw) {
				const locParsed = parseSkillRaw(localizedRaw);
				if (locParsed) effectiveParsed = locParsed;
			}
		}

		const { meta, body } = effectiveParsed;
		const name = meta.get("name") ?? "";
		const description = meta.get("description") ?? "";
		if (!name || !description) continue;
		const rawMode = meta.get("mode");
		const parsedMode = rawMode === "roleplay" || rawMode === "agent" || rawMode === "authoring" ? rawMode : undefined;
		const rawGuard = meta.get("guard");
		const parsedGuard: SkillGuardTarget | undefined =
			rawGuard === "new-story" || rawGuard === "rp-beat" ? rawGuard : undefined;
		out.push({
			name,
			description: description.slice(0, 1024),
			body,
			dir: dir.name,
			root, scope,
			...(diskDisabled ? { disableModelInvocation: true } : {}),
			...(parsedMode ? { mode: parsedMode } : {}),
			...(parsedGuard ? { guard: parsedGuard } : {}),
		});
	}
	return out;
}

export function scanSkillFiles(
	cwd: string,
	includeShadowed = false,
	_role: StageAgentRole | "all" = "roleplay",
	opts?: { standalone?: boolean },
): SkillFile[] {
	const standalone = opts?.standalone === true;
	const global = stageSkillRoot(cwd, "global");
	const active = standalone ? global : stageSkillRoot(cwd);
	const globalSkills = scanSkillRoot(global, "global");
	const cardSkills = !standalone && active !== global ? scanSkillRoot(active, "card") : [];

	const all = [...globalSkills, ...cardSkills];
	const effective = new Map(all.map((s) => [s.name, s]));
	return includeShadowed
		? all.map((s) => {
				const winner = effective.get(s.name);
				const shadowed = winner !== s;
				return {
					...s,
					shadowed,
					...(shadowed && winner?.scope ? { shadowedBy: winner.scope } : {}),
				};
			})
		: [...effective.values()];
}

export function readStageSkill(
	cwd: string,
	name: string,
	file = "SKILL.md",
	start = 0,
	end?: number,
	role: StageAgentRole = "roleplay",
	opts?: { standalone?: boolean },
): string | undefined {
	const skill = modelVisibleSkillFiles(cwd, role, opts).find((s) => s.name === name);
	if (!skill?.root || !skill.dir) return undefined;
	const base = realpathSync(join(skill.root, skill.dir));
	if (isAbsolute(file) || file.includes("\\") || file.includes(":")) throw new Error("skill 引用必须是包内相对路径。");
	const absolute = realpathSync(resolve(base, file));
	const rel = relative(base, absolute);
	if (isAbsolute(rel) || rel.startsWith("..")) throw new Error("skill 引用超出包目录。");
	const content = file.toLowerCase() === "skill.md" ? renderSkillBodyForModel(skill.body) : readFileSync(absolute, "utf8");
	const to = end ?? content.length;
	if (!Number.isInteger(start) || !Number.isInteger(to) || start < 0 || to < start || to > content.length) throw new Error("skill 读取范围无效。");
	return JSON.stringify({ name, scope: skill.scope, file, start, end: to, total: content.length, content: content.slice(start, to) });
}

/** 送模那一侧看得见的 skill：关掉的整条不存在（不进 skill_read 清单，也读不到正文）。
 *  编辑器与管理工具照旧走 scanSkillFiles，要能看见关掉的那些才改得动。 */
export function modelVisibleSkillFiles(
	cwd: string,
	role: StageAgentRole = "roleplay",
	opts?: { standalone?: boolean },
): SkillFile[] {
	return scanSkillFiles(cwd, false, role, opts).filter((s) => {
		if (s.disableModelInvocation) return false;
		// 无工作区独立会话定位为纯通用 Agent，过滤掉带创作/扮演节点 2 守卫的推演技能（如 scene-character-analysis / rp-scene-analysis）
		if (opts?.standalone && s.guard) return false;
		if (role === "roleplay") return s.mode !== "authoring" && s.mode !== "agent";
		return s.mode !== "roleplay";
	});
}

function modelVisibleSkillsByRole(cwd: string, opts?: { standalone?: boolean }): Record<StageAgentRole, SkillFile[]> {
	return {
		roleplay: modelVisibleSkillFiles(cwd, "roleplay", opts),
		agent: modelVisibleSkillFiles(cwd, "agent", opts),
	};
}

/** 装载一拍所需全部素材；卡缺失/损坏时抛错（引擎转告用户，不演） */
/**
 * 素材缓存（8/22）：按输入文件的 (mtime, size) 指纹缓存解析结果。
 *
 * **为什么值得**：本函数是「每拍现读」的——引擎里 7 个调用点（装配 1 处，
 * 外加每个工具依赖闭包各 1 处：searchLore / listLore / overlayOf / readCard / getSkill）。
 * 最贵的一步是整读并解析大型第三方预设：实测 5.1 MB 预设单次全量 ~27ms，
 * 一拍跑满 20 轮光这一件就 500ms+。会话「打开一次、新建一次」各触发一次全量装载，
 * 用户实测「加载太频繁」。
 *
 * **键**：全部输入文件的 (mtime, size)。文件新建/删除也算（不存在记 `-`），
 * 所以 `lorebook_write` 落 overlay、面板改预设、编辑器存 skill 都会在下一次调用时
 * 自动看到新内容——**没有任何调用方需要记得手动失效**（手动失效的通道必然被忘掉）。
 *
 * ⚠ 两条不进缓存：
 * 1. `resetDisplayTagExtras()` / `addHistoryStripTags()` 改的是 postprocess 的模块级注册表，
 *    扩展侧 session_start 也会重置它——**命中缓存时照样执行**，否则显示层标签随缓存漂移。
 * 2. `skillFiles` 每次现扫（scanSkillFiles ~0.4ms），skill 编辑器存盘立刻可见。
 *
 * ⚠ 不变量：**返回的对象不许被调用方原地改**（现在没人改：constantEntries/withAliases
 * 都是 map/filter 出新数组）。要改先复制。
 */
interface MaterialsCacheEntry {
	stamp: string;
	value: StageMaterials;
	regexStripTags: string[];
}
const materialsCache = new Map<string, MaterialsCacheEntry>();

/** 单文件指纹；不存在记 `-`（否则「删掉」会被当成「没变」） */
function fileStamp(abs: string): string {
	try {
		const s = statSync(abs);
		return `${s.mtimeMs}:${s.size}`;
	} catch {
		return "-";
	}
}

/** 全部输入文件指纹（V3 工作区走目录级快速指纹 < 2ms） */
function inputStamp(cwd: string, config: RpConfig, ws: WorkspaceInfo | null, standalone = false): string {
	const parts = [fileStamp(resolveConfigPath(cwd))];
	if (standalone) {
		parts.push("mode:standalone");
	} else {
		if (ws) {
			parts.push(`ws:${ws.id}:${workspaceContentStamp(ws.dir)}:${fileStamp(ws.paths.metaFile)}`);
		} else {
			parts.push(fileStamp(resolvePath(cwd, config.card)));
			for (const rel of mountedLorebookPaths(config)) {
				const abs = resolvePath(cwd, rel);
				parts.push(fileStamp(abs), fileStamp(declarationPathFor(abs)));
			}
		}
		parts.push(fileStamp(join(cwd, PERSONAS_FILE)));
	}
	parts.push(globalRulesPath() ? fileStamp(globalRulesPath()) : "-");
	parts.push(fileStamp(agentRulesPath()));
	parts.push(`ui:${getUiLocale()}`);
	return parts.join("|");
}

export function loadStageMaterials(cwd: string, opts?: { standalone?: boolean }): StageMaterials {
	const standalone = opts?.standalone === true;
	const config = loadStageConfig(cwd);
	const ws = standalone ? null : resolveActiveWorkspace(cwd, config);
	const cacheKey = `${cwd}::${standalone ? "standalone" : "workspace"}`;

	const cached = materialsCache.get(cacheKey) ?? null;
	if (cached) {
		const stamp = inputStamp(cwd, config, ws, standalone);
		if (stamp === cached.stamp) {
			resetDisplayTagExtras();
			if (cached.regexStripTags.length > 0) addHistoryStripTags(cached.regexStripTags);
			const skillFilesByRole = modelVisibleSkillsByRole(cwd, { standalone });
			return {
				...cached.value,
				skillFiles: standalone ? skillFilesByRole.agent : skillFilesByRole.roleplay,
				skillFilesByRole,
			};
		}
	}

	if (standalone) {
		resetDisplayTagExtras();
		const rawRules = readUserRules("");
		const skillFilesByRole = modelVisibleSkillsByRole(cwd, { standalone: true });
		const materials: StageMaterials = {
			config: { ...config, workspace: undefined },
			card: {
				name: getUiLocale() === "en" ? "Liyuan Agent" : "梨园助手",
				description: "",
				personality: "",
				scenario: "",
				firstMes: "",
				mesExample: "",
				systemPrompt: "",
				postHistoryInstructions: "",
				creatorNotes: "",
				alternateGreetings: [],
				tags: [],
				book: [],
			},
			cardAuthorScripts: [],
			entries: [],
			allLoreEntries: [],
			cardAgentsRaw: "",
			skillFiles: skillFilesByRole.agent,
			skillFilesByRole,
			protocolDrops: [],
			userRules: {
				global: renderForModel(rawRules.global),
				agent: renderForModel(rawRules.agent),
				card: "",
			},
			cardAgents: "",
			promptRules: [],
			cardDisplayRules: [],
		};
		materialsCache.set(cacheKey, {
			stamp: inputStamp(cwd, config, null, true),
			value: materials,
			regexStripTags: [],
		});
		return materials;
	}

	let card: CharacterCard;
	let cardRegexScripts: unknown[];
	let cardAuthorScripts: ReturnType<typeof extractAuthorScripts>;
	let entries: LorebookEntry[];
	let allLoreEntries: LorebookEntry[];
	let protocolDrops: ProtocolDrop[] = [];

	if (ws) {
		// V3 工作区：直读明文目录（零 PNG 解析、世界书 100% 自包含于 lore/）
		const wsData = readWorkspaceCardData(ws.dir, config.userName);
		card = wsData.card;
		cardRegexScripts = wsData.rawRegexScripts;
		cardAuthorScripts = wsData.authorScripts;
		allLoreEntries = wsData.loreEntries;

		// 1) 应用世界书条目自带的外部协议 declare 声明过滤（防 <UpdateVariable> 等协议蓝灯条泄漏进 systemPrompt）
		const declaredDrops: ProtocolDrop[] = [];
		const afterDeclare = wsData.loreEntries.map((entry) => {
			const decl = (entry as LorebookEntry & {
				declare?: { family?: string; label?: string; signals?: string[] };
			}).declare;
			if (entry.enabled && decl) {
				declaredDrops.push({
					title: entry.comment || entry.keys?.[0] || `uid${entry.uid}`,
					channel: "lorebook",
					chars: entry.content.length,
					family: decl.family || "protocol",
					label: decl.label || "外部协议条目（declare 停用）",
					signals: Array.isArray(decl.signals) ? decl.signals : ["declare"],
				});
				return { ...entry, enabled: false };
			}
			return entry;
		});

		// 2) 剥离归属场记的 MVU 变量更新规则条目与外部冲突协议（如酒馆 XML 强制格式/COT 模板）
		const mvuFiltered = stripMvuRuleEntries(afterDeclare);
		const protoFiltered = stripProtocolEntries(mvuFiltered.entries, "lorebook");
		entries = protoFiltered.entries;
		protocolDrops = [
			...declaredDrops,
			...mvuFiltered.dropped.map((d) => ({
				title: d.title,
				channel: "lorebook" as const,
				chars: d.chars,
				family: "mvu",
				label: "MVU 变量更新规则（归属：场记）",
				signals: ["own:mvu-rules"],
			})),
			...protoFiltered.dropped,
		];
	} else {
		const cardAbs = resolvePath(cwd, config.card);
		card = loadCardFile(cardAbs);
		cardRegexScripts = (() => {
			try {
				return extractRegexScripts(readCardRawJson(cardAbs).raw);
			} catch {
				return [];
			}
		})();
		cardAuthorScripts = (() => {
			try {
				return extractAuthorScripts(readCardRawJson(cardAbs).raw, "card");
			} catch {
				return [];
			}
		})();

		const fileGroups: LorebookEntry[][] = [];
		const rawFileGroups: LorebookEntry[][] = [];
		const declarationDrops: ProtocolDrop[] = [];
		for (const rel of mountedLorebookPaths(config)) {
			const abs = resolvePath(cwd, rel);
			if (!existsSync(abs)) continue;
			const loaded = loadLorebookFile(abs);
			rawFileGroups.push(loaded);
			const declared = applyDeclarations(loaded, readDeclaration(abs));
			declarationDrops.push(...declared.dropped);
			fileGroups.push(declared.entries);
		}
		const fileEntries = mergeEntries(...fileGroups);
		const disabledApplied = applyDisabledLore(fileEntries, config.disabledLore);
		const mvuFiltered = stripMvuRuleEntries(disabledApplied);
		entries = mvuFiltered.entries;
		allLoreEntries = mergeEntries(...rawFileGroups, card.book ?? []);
		protocolDrops = [
			...declarationDrops,
			...mvuFiltered.dropped.map((d) => ({
				title: d.title,
				channel: "lorebook" as const,
				chars: d.chars,
				family: "mvu",
				label: "MVU 变量更新规则（归属：场记）",
				signals: ["own:mvu-rules"],
			})),
		];
	}

	const allRegexScripts = [...cardRegexScripts];

	resetDisplayTagExtras();
	const regexStripTags = allRegexScripts.length > 0 ? extractHistoryStripTagsFromRegexScripts(allRegexScripts) : [];
	if (regexStripTags.length > 0) {
		addHistoryStripTags(regexStripTags);
	}

	const rawRules = readUserRules("");
	// 以 .liyuan-personas.json 为权威真源解析当前生效身份（优先级：工作区显式覆盖 → 工作区/卡锁定 → 全局 current → config 兜底），
	// 彻底消除 liyuan.config.json 镜像失步，且让扮演与写作双模式「界面所选即模型所见」。
	const personaStore = loadPersonas(cwd);
	const activeStorePersona = personaForCard(personaStore, config.card, ws?.id, ws?.meta.legacyCardRef);
	const resolvedUserName =
		(ws?.meta.userName !== undefined
			? ws.meta.userName
			: (activeStorePersona?.name ?? config.userName)
		).trim() || config.userName;
	const resolvedUserPersona =
		ws?.meta.userPersona !== undefined
			? ws.meta.userPersona
			: activeStorePersona !== null
				? activeStorePersona.persona
				: (config.userPersona ?? "");

	const effectiveConfig: RpConfig = ws
		? {
				...config,
				workspace: ws.id,
				userName: resolvedUserName,
				userPersona: resolvedUserPersona,
				...(ws.meta.greeting !== undefined ? { greeting: ws.meta.greeting } : {}),
				...(ws.meta.greetingIndex !== undefined ? { greetingIndex: ws.meta.greetingIndex } : {}),
			}
		: {
				...config,
				userName: resolvedUserName,
				userPersona: resolvedUserPersona,
			};

	const rawConstantMode = ws?.meta.constantLoreMode;
	const constantLoreMode: ConstantLoreMode =
		rawConstantMode === "inline" || rawConstantMode === "index" || rawConstantMode === "auto"
			? rawConstantMode
			: "auto";

	let explicitPersona: ExplicitBoundPersona | undefined;
	if (resolvedUserPersona.trim()) {
		explicitPersona = {
			name: resolvedUserName || (getUiLocale() === "en" ? "Protagonist" : "主角"),
			persona: resolvedUserPersona.trim(),
		};
	}

	const skillFilesByRole = modelVisibleSkillsByRole(cwd);
	const materials: StageMaterials = {
		config: effectiveConfig,
		card,
		cardAuthorScripts,
		entries,
		allLoreEntries,
		cardAgentsRaw: "",
		skillFiles: skillFilesByRole.roleplay,
		skillFilesByRole,
		protocolDrops,
		userRules: {
			global: renderForModel(rawRules.global),
			agent: renderForModel(rawRules.agent),
			card: "",
		},
		cardAgents: "",
		promptRules: promptRules(allRegexScripts),
		cardDisplayRules: displayRules(allRegexScripts).map((r) => ({ ...r, origin: "card" as const })),
		...(ws ? { workspaceDir: ws.dir } : {}),
		constantLoreMode,
		...(explicitPersona ? { explicitPersona } : {}),
	};

	materialsCache.set(cacheKey, {
		stamp: inputStamp(cwd, config, ws, false),
		value: materials,
		regexStripTags,
	});
	return materials;
}

/** 常驻世界书条目（enabled+constant，按 order 排序）——system prompt 素材 */
export function constantLoreOf(m: StageMaterials): LorebookEntry[] {
	return constantEntries(m.entries);
}

/**
 * 按工作区 `constantLoreMode` 将生效蓝灯世界书切分为「静态直注」与「按需目录索引」两组：
 * - `inline`：全部静态直注（无字数上限）；
 * - `index`：全部转目录索引，不占系统提示词正文，由模型按需 `read`；
 * - `auto`（默认）：总字数 ≤ `autoBudgetChars`（默认 32k）全量直注；超出时按 `order` 优先装满预算，
 *   其余整条落入目录索引（绝不半截腰斩单条正文），让主循环按场景 `read` 并自动共享给执笔。
 */
export function partitionConstantLore(
	entries: readonly LorebookEntry[],
	mode: ConstantLoreMode = "auto",
	autoBudgetChars = DEFAULT_CONSTANT_LORE_AUTO_LIMIT,
): ConstantLorePartition {
	const nonEmpty = entries.filter((e) => (e.content ?? "").trim().length > 0);
	const totalChars = nonEmpty.reduce((sum, e) => sum + (e.content ?? "").trim().length, 0);
	if (mode === "inline") {
		return { mode, inline: [...nonEmpty], indexed: [], totalChars, inlineChars: totalChars };
	}
	if (mode === "index") {
		return { mode, inline: [], indexed: [...nonEmpty], totalChars, inlineChars: 0 };
	}
	if (totalChars <= autoBudgetChars) {
		return { mode, inline: [...nonEmpty], indexed: [], totalChars, inlineChars: totalChars };
	}
	const inline: LorebookEntry[] = [];
	const indexed: LorebookEntry[] = [];
	let inlineChars = 0;
	for (const e of nonEmpty) {
		const len = (e.content ?? "").trim().length;
		if (inlineChars + len <= autoBudgetChars) {
			inline.push(e);
			inlineChars += len;
		} else {
			indexed.push(e);
		}
	}
	return { mode, inline, indexed, totalChars, inlineChars };
}
