/**
 * 卡档案 AGENTS.md（刀3，docs/PLAN-AGENT-SLOTS.md §七）：卡的常驻内容住进
 * `cards/<卡>/AGENTS.md`——卡四字段、card.systemPrompt、蓝灯常驻、postHistoryInstructions。
 *
 * 两态一判据（文件存在与否）：
 * - **存在 ⇒ 文件为准**：装配把文件整段顶替卡 sections（marker 材料同步让位，不双份）；
 *   卡作者是谁不重要了——文件是给「扮演 agent」读的常驻说明，人能改、agent 能维护。
 * - **不存在 ⇒ 维持今天的投影**（per-slot 兜底 + 蓝灯段，遗留预设的 marker 归位照旧），
 *   编辑器用横幅告知「当前是自动投影」，生成按钮把投影全文发给助手整理成文件。
 *
 * `projectCardToAgents` 是**投影全文**（无视 filledMarkers 的完整渲染）——它不是装配的
 * 投影路径（那条留在 assemble.ts 一字不动），它服务两处：前端「对照投影」diff 的基准、
 * 助手生成 AGENTS.md 的素材（harness 负责提取数据，模型负责取舍判断——状态栏版式保留、
 * 插件协议指令剔除，判断落成看得见的文件，铁律三）。
 *
 * 纯函数 + 零模块级可变状态（jiti 二相性红线），可单测。
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CharacterCard, LorebookEntry, MacroContext, RpConfig } from "./types.ts";
import { applyMacros } from "./card.ts";
import { lorebookSourceSuffix, stripEntriesWhere, uniqueEntryName } from "./prompt-entries.ts";

/** 卡档案文件名（pi 生态通用名；住在卡文件夹根） */
export const CARD_AGENTS_FILE = "AGENTS.md";

export function cardAgentsPath(cardDir: string): string {
	return `${cardDir.replace(/[\\/]$/, "")}/${CARD_AGENTS_FILE}`;
}

export function projectCardToAgents(
	card: CharacterCard,
	constantLore: LorebookEntry[],
	config: RpConfig,
	opts: {
		/**
		 * 条目所属挂载书的标签（src/lorebook.ts bookOfEntries）。给了就把来源写进小节标题
		 * `## 标题（世界书·书名）`——档案建立后，条目引擎据此认来源、按挂载状态取舍。
		 */
		bookOf?: (entry: LorebookEntry) => string | undefined;
	} = {},
): string {
	const macro: MacroContext = { charName: card.name, userName: config.userName };
	const m = (s: string) => applyMacros(s, macro);
	const parts: string[] = [];

	parts.push(`# 你扮演的角色：${card.name}`);
	if (card.description) parts.push(m(card.description));
	if (card.personality) parts.push(`## 性格\n${m(card.personality)}`);
	if (card.scenario) parts.push(`## 当前场景\n${m(card.scenario)}`);
	if (card.mesExample) parts.push(`## 对白示例（仅供文风与语气参考，不是已发生的剧情）\n${m(card.mesExample)}`);
	if (card.systemPrompt) parts.push(`# 卡作者附加指令\n${m(card.systemPrompt)}`);

	if (constantLore.length > 0) {
		const used = new Set<string>();
		parts.push(
			`# 世界设定（常驻事实）\n${constantLore
				.map((e) => {
					const book = opts.bookOf?.(e);
					// 有来源书的条目必须有标题行——没有标题就没有条目，来源标注无处可挂
					const title = (e.comment || e.keys?.[0] || (book ? `条目 ${e.uid}` : "")).trim();
					if (book) {
						const entryText = `## ${uniqueEntryName(title, lorebookSourceSuffix(book), used)}\n${m(e.content)}`;
						return e.enabled === false ? `<!--\n${entryText}\n-->` : entryText;
					}
					const heading = title ? `## ${title}\n` : "";
					return `${heading}${m(e.content)}`;
				})
				.join("\n\n")}`,
		);
	}

	if (card.postHistoryInstructions) {
		parts.push(`# 卡作者末端指令\n${m(card.postHistoryInstructions)}`);
	}

	return parts.join("\n\n");
}

const LEGACY_ROLE_H1 = /^#\s+你扮演的角色[：:]/;
const LEGACY_ROLE_SUB_H2 = /^##\s+(?:性格|当前场景|对白示例(?:（[^）]*）)?)\s*$/;
const LEGACY_SYS_H1 = /^#\s+卡作者附加指令\s*$/;
const LEGACY_WORLD_H1 = /^#\s+世界设定(?:（常驻事实）)?\s*$/;
const LEGACY_POST_H1 = /^#\s+卡作者末端指令\s*$/;
const PRESET_H2_RE = /^##\s+.*（预设）\s*$/;

/**
 * 清洗从旧版 V2 迁移到 V3 工作区的 `AGENTS.md`：
 * 剥离旧 `projectCardToAgents` 生成的卡投影大节（`# 你扮演的角色：` / `# 卡作者附加指令` /
 * `# 世界设定（常驻事实）` / `# 卡作者末端指令`）以及所有 `（世界书·…）` 镜像条目，
 * 同时完整保留全部 `（预设）` 条目与用户手写规则。幂等纯函数。
 */
export function stripLegacyProjectionFromV3Agents(md: string): { text: string; changed: boolean } {
	if (!md) return { text: "", changed: false };
	const noLore = stripEntriesWhere(md, (e) => e.source?.kind === "lorebook");
	const lines = noLore.split(/\r?\n/);

	// 预扫描：记录非围栏代码块内最后一个旧投影一级标题的行号，
	// 以便区分「角色描述内部自带的 ## 小节（必须随角色大节剥离）」与「文末用户手写追加的 ## 小节（必须保留）」。
	let lastLegacyH1Line = -1;
	{
		let scanFence: { ch: string; len: number } | null = null;
		for (let j = 0; j < lines.length; j += 1) {
			const t = lines[j]!.trim();
			const fm = /^(`{3,}|~{3,})/.exec(t);
			if (fm) {
				const ch = fm[1]![0]!;
				const len = fm[1]!.length;
				if (!scanFence) scanFence = { ch, len };
				else if (scanFence.ch === ch && len >= scanFence.len && t.replace(new RegExp(`^${ch}+`), "").trim() === "") {
					scanFence = null;
				}
				continue;
			}
			if (scanFence) continue;
			if (
				t.startsWith("# ") &&
				!t.startsWith("##") &&
				(LEGACY_ROLE_H1.test(t) || LEGACY_SYS_H1.test(t) || LEGACY_WORLD_H1.test(t) || LEGACY_POST_H1.test(t))
			) {
				lastLegacyH1Line = j;
			}
		}
	}

	const out: string[] = [];
	let legacyKind: null | "role" | "sys" | "world" | "post" = null;
	let sawRoleBuiltInSub = false;
	let fence: { ch: string; len: number } | null = null;

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const trimmed = line.trim();

		// 围栏代码块追踪：围栏内任何 # / ## / <!-- 均视为普通正文，不触发大节切换
		const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
		if (fenceMatch) {
			const ch = fenceMatch[1]![0]!;
			const len = fenceMatch[1]!.length;
			if (!fence) {
				fence = { ch, len };
			} else if (fence.ch === ch && len >= fence.len && trimmed.replace(new RegExp(`^${ch}+`), "").trim() === "") {
				fence = null;
			}
			if (legacyKind === null) out.push(line);
			continue;
		}
		if (fence) {
			if (legacyKind === null) out.push(line);
			continue;
		}

		// 处理 HTML 注释块（被停用的条目形如 <!--\n## 标题（预设）\n...\n-->）
		if (trimmed.startsWith("<!--")) {
			let end = i;
			if (!trimmed.includes("-->")) {
				while (end + 1 < lines.length && !lines[end]!.includes("-->")) {
					end += 1;
				}
			}
			const blockLines = lines.slice(i, end + 1);
			// 找到注释内首行有效内容
			const firstInner = blockLines
				.map((l) => l.replace(/^<!--\s*/, "").replace(/\s*-->$/, "").trim())
				.find((l) => l.length > 0) ?? "";

			if (legacyKind !== null) {
				const isPresetComment = PRESET_H2_RE.test(firstInner);
				const isTrailingUserH2 =
					i > lastLegacyH1Line &&
					firstInner.startsWith("## ") &&
					((legacyKind === "role" && sawRoleBuiltInSub && !LEGACY_ROLE_SUB_H2.test(firstInner)) ||
						legacyKind === "sys" ||
						legacyKind === "post");
				if (isPresetComment || isTrailingUserH2) {
					legacyKind = null;
				}
			}
			if (legacyKind === null) {
				out.push(...blockLines);
			}
			i = end;
			continue;
		}

		// 一级标题切换大节
		if (trimmed.startsWith("# ") && !trimmed.startsWith("##")) {
			if (LEGACY_ROLE_H1.test(trimmed)) {
				legacyKind = "role";
				sawRoleBuiltInSub = false;
				continue;
			}
			if (LEGACY_SYS_H1.test(trimmed)) {
				legacyKind = "sys";
				continue;
			}
			if (LEGACY_WORLD_H1.test(trimmed)) {
				legacyKind = "world";
				continue;
			}
			if (LEGACY_POST_H1.test(trimmed)) {
				legacyKind = "post";
				continue;
			}
			// 其他一级标题属于用户自写大节，立即退出剥离态并保留
			legacyKind = null;
			out.push(line);
			continue;
		}

		// 二级标题在旧投影大节内：
		// 1) 遇到（预设）一律退出剥离并保留；
		// 2) role 大节中记录是否已进入三大内置小节（性格/当前场景/对白示例），避免 description 内部自带的 ## 提前打断剥离；
		// 3) 仅在最后一个旧投影大节尾部（sys/post 或已过内置小节的 role）遇到用户手写 ## 时退出剥离并保留。
		if (legacyKind !== null && trimmed.startsWith("## ")) {
			if (PRESET_H2_RE.test(trimmed)) {
				legacyKind = null;
			} else if (legacyKind === "role" && LEGACY_ROLE_SUB_H2.test(trimmed)) {
				sawRoleBuiltInSub = true;
			} else if (i > lastLegacyH1Line) {
				if ((legacyKind === "role" && sawRoleBuiltInSub) || legacyKind === "sys" || legacyKind === "post") {
					legacyKind = null;
				}
			}
		}

		if (legacyKind === null) {
			out.push(line);
		}
	}

	const cleaned = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
	const normalized = cleaned ? `${cleaned}\n` : "";
	const rawNormalized = md.replace(/\r\n/g, "\n");
	const changed = normalized !== rawNormalized && cleaned !== rawNormalized.trim();
	return { text: normalized, changed };
}

/**
 * 幂等清洗 V3 工作区中的旧投影与旧版 `（预设）` 寄生条目（覆盖 `AGENTS.md` 与 `APPEND_SYSTEM.md`）：
 * 若检测到旧投影、世界书镜像或旧 `（预设）` 条目，首次清洗前自动将原文备份至 `.liyuan/`，
 * 清洗后若为空则删除空壳文件，否则写回保留的用户手写条目。
 */
export function ensureV3AgentsSanitized(wsDir: string): boolean {
	let anyChanged = false;
	const agentsAbs = join(wsDir, CARD_AGENTS_FILE);
	if (existsSync(agentsAbs)) {
		try {
			const raw = readFileSync(agentsAbs, "utf8");
			const proj = stripLegacyProjectionFromV3Agents(raw);
			const noPreset = stripEntriesWhere(proj.text || raw, (e) => e.source?.kind === "preset").trim();
			const finalText = noPreset ? `${noPreset}\n` : "";
			if (proj.changed || finalText !== raw.replace(/\r\n/g, "\n")) {
				const backupAbs = join(wsDir, ".liyuan", "legacy-agents-backup.md");
				try {
					if (!existsSync(backupAbs)) {
						mkdirSync(join(wsDir, ".liyuan"), { recursive: true });
						writeFileSync(backupAbs, raw, "utf8");
					}
				} catch {
					/* ignore */
				}
				if (!finalText) {
					try { unlinkSync(agentsAbs); } catch { /* ignore */ }
				} else {
					writeFileSync(agentsAbs, finalText, "utf8");
				}
				anyChanged = true;
			}
		} catch {
			/* ignore */
		}
	}
	const appendAbs = join(wsDir, "APPEND_SYSTEM.md");
	if (existsSync(appendAbs)) {
		try {
			const raw = readFileSync(appendAbs, "utf8");
			const stripped = stripEntriesWhere(raw, (e) => e.source?.kind === "preset").trim();
			const finalText = stripped ? `${stripped}\n` : "";
			if (finalText !== raw.replace(/\r\n/g, "\n") && stripped !== raw.replace(/\r\n/g, "\n").trim()) {
				const backupAbs = join(wsDir, ".liyuan", "legacy-append-system-backup.md");
				try {
					if (!existsSync(backupAbs)) {
						mkdirSync(join(wsDir, ".liyuan"), { recursive: true });
						writeFileSync(backupAbs, raw, "utf8");
					}
				} catch {
					/* ignore */
				}
				if (!finalText) {
					try { unlinkSync(appendAbs); } catch { /* ignore */ }
				} else {
					writeFileSync(appendAbs, finalText, "utf8");
				}
				anyChanged = true;
			}
		} catch {
			/* ignore */
		}
	}
	return anyChanged;
}
