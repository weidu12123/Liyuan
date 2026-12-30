/**
 * 三板块提示词方案快照（启动前加载 + 幕后推演 + 动笔写正文）。
 *
 * 设计铁律：
 * - 不新增第二套运行时预设解释壳；引擎每拍仍只直读真实文件（~/.liyuan/agent/*.md 与 skills/）。
 * - 每一份预设只是「当前模式下三板块真实文件的轻量快照」，存放在 `~/.liyuan/agent/prompt-presets/<id>.json`
 *   （完全隔离 `assets/presets/` 第三方酒馆预设素材库）。
 * - 切换预设或「初始化」时直接写回真实文件；对快照外多余的同模式用户全局技能只设 `disable-model-invocation: true`
 *   安全停用，绝不误删用户自建技能文件。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { getUiLocale } from "./i18n/index.ts";
import { ensureShippedAssetsSkills } from "./paths.ts";
import { parsePromptEntries } from "./prompt-entries.ts";
import { scanSkillFiles, stageSkillRoot } from "./stage/materials.ts";
import {
	applySkillReferences,
	listSkillReferenceFiles,
	sanitizeSkillDir,
	type StageSkillMode,
} from "./stage/skill-store.ts";
import {
	agentRulesPath,
	agentWriterRulesPath,
	globalRulesPath,
	readLocalizedGlobalSlot,
	rpWriterRulesPath,
	rulesAgentDir,
	shippedSlotPrompt,
	systemPromptPath,
} from "./user-rules.ts";

export type PromptPresetMode = "roleplay" | "agent";

export interface PromptPresetSkillSnapshot {
	dir: string;
	/** 完整 SKILL.md 文本（含 YAML frontmatter） */
	skillMd: string;
	/** 包内附属参考文件（相对路径 → 文本） */
	references?: Record<string, string>;
}

export interface PromptPresetSnapshot {
	version: 1;
	id: string;
	name: string;
	mode: PromptPresetMode;
	updatedAt: string;
	/** 节点 1：SYSTEM.md */
	system: string;
	/** 节点 1：APPEND_SYSTEM.md（扮演）或 AGENT_APPEND_SYSTEM.md（写作） */
	modeSystem: string;
	/** 节点 2：当前模式的全局推演技能快照（不含工程手册与工作区局部技能） */
	skills: PromptPresetSkillSnapshot[];
	/** 节点 3：RP_WRITER.md（扮演）或 AGENT_WRITER.md（写作） */
	writer: string;
}

export interface PromptPresetSummary {
	id: string;
	name: string;
	mode: PromptPresetMode;
	updatedAt: string;
	skillCount: number;
	enabledSkillCount: number;
	enabledWriterCount: number;
	totalWriterCount: number;
}

/** 纯工程参考手册不纳入三板块预设快照，也不被切换/初始化停用 */
const ENGINEERING_GUIDE_NAMES = new Set(["liyuan-guide", "card-authoring"]);

const ID_PATTERN = /^[a-zA-Z0-9_-]{1,80}$/;

const normText = (s: string): string => s.replace(/\r\n/g, "\n").trim();

function sanitizePresetId(id: string): string | null {
	const trimmed = id.trim();
	return ID_PATTERN.test(trimmed) ? trimmed : null;
}

function skillBelongsToMode(mode: PromptPresetMode, skillMode?: StageSkillMode): boolean {
	if (mode === "roleplay") return skillMode !== "authoring" && skillMode !== "agent";
	return skillMode !== "roleplay";
}

/** 仅匹配显式归属本模式的技能，避免单模式初始化/切换时误停跨模式通用的无 mode 技能 */
function skillExplicitlyForMode(mode: PromptPresetMode, skillMode?: StageSkillMode): boolean {
	if (mode === "roleplay") return skillMode === "roleplay";
	return skillMode === "agent" || skillMode === "authoring";
}

/** 原地仅打上 disable-model-invocation: true，不要求正文非空，避免半写入中断 */
function disableSkillFrontmatterInPlace(skillFile: string): boolean {
	if (!existsSync(skillFile)) return false;
	const raw = readFileSync(skillFile, "utf8");
	const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n[\s\S]*)?$/.exec(raw);
	if (!m) {
		writeFileSync(skillFile, `---\ndisable-model-invocation: true\n---\n${raw}`, "utf8");
		return true;
	}
	const fmLines = m[1].split(/\r?\n/);
	let replaced = false;
	const nextLines = fmLines.map((line) => {
		if (/^\s*disable-model-invocation\s*:/i.test(line)) {
			replaced = true;
			return "disable-model-invocation: true";
		}
		return line;
	});
	if (!replaced) nextLines.push("disable-model-invocation: true");
	const rest = m[2] ?? "\n";
	writeFileSync(skillFile, `---\n${nextLines.join("\n")}\n---${rest}`, "utf8");
	return true;
}

/** 按快照精确同步 references/：写入快照文件并删除快照中不存在的旧参考文件 */
function syncSkillReferencesExact(folder: string, refs?: Record<string, string>): void {
	const existing = listSkillReferenceFiles(folder);
	const wanted = refs ?? {};
	const patch: Record<string, string | null> = {};
	for (const rel of existing) {
		if (!Object.prototype.hasOwnProperty.call(wanted, rel)) {
			patch[rel] = null;
		}
	}
	for (const [rel, content] of Object.entries(wanted)) {
		patch[rel] = content;
	}
	if (Object.keys(patch).length > 0) {
		applySkillReferences(folder, patch);
	}
}

function parseSimpleFrontmatter(raw: string): { name?: string; mode?: StageSkillMode; disabled: boolean } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
	if (!m) return { disabled: false };
	let name: string | undefined;
	let mode: StageSkillMode | undefined;
	let disabled = false;
	for (const line of m[1].split(/\r?\n/)) {
		const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
		if (!kv) continue;
		const key = kv[1].toLowerCase();
		const val = kv[2].trim().replace(/^["']|["']$/g, "");
		if (key === "name") name = val;
		else if (key === "mode" && (val === "roleplay" || val === "agent" || val === "authoring")) mode = val;
		else if (key === "disable-model-invocation") disabled = val.toLowerCase() === "true";
	}
	return { name, mode, disabled };
}

export function promptPresetsDir(): string {
	return join(rulesAgentDir(), "prompt-presets");
}

function presetFilePath(id: string): string | null {
	const safe = sanitizePresetId(id);
	if (!safe) return null;
	return join(promptPresetsDir(), `${safe}.json`);
}

function summarizeSnapshot(snap: PromptPresetSnapshot): PromptPresetSummary {
	const writerEntries = parsePromptEntries(snap.writer ?? "");
	const enabledWriterCount = writerEntries.filter((e) => e.enabled).length;
	const enabledSkillCount = snap.skills.filter((s) => !parseSimpleFrontmatter(s.skillMd).disabled).length;
	return {
		id: snap.id,
		name: snap.name,
		mode: snap.mode,
		updatedAt: snap.updatedAt,
		skillCount: snap.skills.length,
		enabledSkillCount,
		enabledWriterCount,
		totalWriterCount: writerEntries.length,
	};
}

function readSnapshotFile(file: string): PromptPresetSnapshot | null {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PromptPresetSnapshot>;
		if (
			!parsed ||
			typeof parsed.id !== "string" ||
			typeof parsed.name !== "string" ||
			(parsed.mode !== "roleplay" && parsed.mode !== "agent") ||
			typeof parsed.system !== "string" ||
			typeof parsed.modeSystem !== "string" ||
			typeof parsed.writer !== "string" ||
			!Array.isArray(parsed.skills)
		) {
			return null;
		}
		return {
			version: 1,
			id: parsed.id,
			name: parsed.name,
			mode: parsed.mode,
			updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
			system: parsed.system,
			modeSystem: parsed.modeSystem,
			skills: parsed.skills.filter(
				(s): s is PromptPresetSkillSnapshot =>
					Boolean(s) && typeof s.dir === "string" && typeof s.skillMd === "string",
			),
			writer: parsed.writer,
		};
	} catch {
		return null;
	}
}

export function listPromptPresets(mode?: PromptPresetMode): PromptPresetSummary[] {
	const dir = promptPresetsDir();
	if (!existsSync(dir)) return [];
	const items: PromptPresetSummary[] = [];
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
		const snap = readSnapshotFile(join(dir, ent.name));
		if (!snap) continue;
		if (mode && snap.mode !== mode) continue;
		items.push(summarizeSnapshot(snap));
	}
	items.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || "") || a.name.localeCompare(b.name));
	return items;
}

export function getPromptPreset(id: string): PromptPresetSnapshot | null {
	const file = presetFilePath(id);
	if (!file || !existsSync(file)) return null;
	return readSnapshotFile(file);
}

function collectModeGlobalSkills(cwd: string, mode: PromptPresetMode): PromptPresetSkillSnapshot[] {
	const scanned = scanSkillFiles(cwd, false, "all").filter(
		(s) => s.scope === "global" && !ENGINEERING_GUIDE_NAMES.has(s.name) && skillBelongsToMode(mode, s.mode),
	);
	const out: PromptPresetSkillSnapshot[] = [];
	for (const sk of scanned) {
		if (!sk.root || !sk.dir) continue;
		const dir = sanitizeSkillDir(sk.dir);
		if (!dir) continue;
		const folder = join(sk.root, dir);
		const skillFile = join(folder, "SKILL.md");
		if (!existsSync(skillFile)) continue;
		const skillMd = readFileSync(skillFile, "utf8");
		const refPaths = listSkillReferenceFiles(folder);
		const references: Record<string, string> = {};
		for (const rel of refPaths) {
			try {
				references[rel] = readFileSync(join(folder, rel), "utf8");
			} catch {
				// 忽略单个不可读附属文件
			}
		}
		out.push({
			dir,
			skillMd,
			...(Object.keys(references).length > 0 ? { references } : {}),
		});
	}
	out.sort((a, b) => a.dir.localeCompare(b.dir));
	return out;
}

function disableExtraGlobalModeSkills(cwd: string, mode: PromptPresetMode, keepDirs: ReadonlySet<string>): string[] {
	const disabled: string[] = [];
	const scanned = scanSkillFiles(cwd, false, "all").filter(
		(s): s is typeof s & { root: string; dir: string } =>
			s.scope === "global" &&
			Boolean(s.root && s.dir) &&
			!ENGINEERING_GUIDE_NAMES.has(s.name) &&
			skillExplicitlyForMode(mode, s.mode) &&
			!keepDirs.has(s.dir!) &&
			!s.disableModelInvocation,
	);
	for (const sk of scanned) {
		const skillFile = join(sk.root, sk.dir, "SKILL.md");
		if (disableSkillFrontmatterInPlace(skillFile)) {
			disabled.push(sk.dir);
		}
	}
	return disabled;
}

export function savePromptPreset(
	cwd: string,
	input: { name: string; mode: PromptPresetMode; id?: string },
): { preset: PromptPresetSummary; overwritten: boolean } {
	const name = input.name.replace(/\s+/g, " ").trim();
	if (!name) throw new Error("请填写预设名称");
	if (name.length > 60) throw new Error("预设名称不能超过 60 个字");

	const existingList = listPromptPresets(input.mode);
	let targetId = input.id ? sanitizePresetId(input.id) : null;
	if (input.id && !targetId) throw new Error("预设 id 非法");
	let overwritten = false;
	if (targetId) {
		const existingAny = getPromptPreset(targetId);
		if (existingAny && existingAny.mode !== input.mode) {
			throw new Error("预设 id 属于另一模式，不能跨模式覆盖");
		}
		overwritten = Boolean(existingAny);
	} else {
		const sameName = existingList.find((p) => p.name === name);
		if (sameName) {
			targetId = sameName.id;
			overwritten = true;
		} else {
			targetId = `${input.mode}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
		}
	}

	const system = readLocalizedGlobalSlot(systemPromptPath(), "SYSTEM.md", {
		fallbackToShipped: true,
		fallbackOnEmpty: true,
	});
	const modeSystem =
		input.mode === "roleplay"
			? readLocalizedGlobalSlot(globalRulesPath(), "APPEND_SYSTEM.md", { fallbackToShipped: true })
			: readLocalizedGlobalSlot(agentRulesPath(), "AGENT_APPEND_SYSTEM.md", { fallbackToShipped: true });
	const writer =
		input.mode === "roleplay"
			? readLocalizedGlobalSlot(rpWriterRulesPath(), "RP_WRITER.md", { fallbackToShipped: true })
			: readLocalizedGlobalSlot(agentWriterRulesPath(), "AGENT_WRITER.md", { fallbackToShipped: true });
	const skills = collectModeGlobalSkills(cwd, input.mode);

	const snapshot: PromptPresetSnapshot = {
		version: 1,
		id: targetId,
		name,
		mode: input.mode,
		updatedAt: new Date().toISOString(),
		system,
		modeSystem,
		skills,
		writer,
	};

	const dir = promptPresetsDir();
	mkdirSync(dir, { recursive: true });
	const outPath = presetFilePath(targetId);
	if (!outPath) throw new Error("预设 id 非法");
	writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
	return { preset: summarizeSnapshot(snapshot), overwritten };
}

export function applyPromptPreset(
	cwd: string,
	id: string,
): { preset: PromptPresetSummary; systemChanged: boolean; disabledExtraSkills: string[] } {
	const snap = getPromptPreset(id);
	if (!snap) throw new Error("未找到指定预设");

	mkdirSync(rulesAgentDir(), { recursive: true });

	// 1. 节点 1：SYSTEM.md（仅在内容确有变化时才写盘，避免误报重启提醒）+ 模式底盘
	const sysPath = systemPromptPath();
	const currentSys = readLocalizedGlobalSlot(sysPath, "SYSTEM.md", {
		fallbackToShipped: true,
		fallbackOnEmpty: true,
	});
	const systemChanged = normText(currentSys) !== normText(snap.system);
	if (systemChanged || !existsSync(sysPath)) {
		writeFileSync(sysPath, snap.system, "utf8");
	}
	const modeSysPath = snap.mode === "roleplay" ? globalRulesPath() : agentRulesPath();
	writeFileSync(modeSysPath, snap.modeSystem, "utf8");

	// 2. 节点 3：当前模式动笔槽
	const writerPath = snap.mode === "roleplay" ? rpWriterRulesPath() : agentWriterRulesPath();
	writeFileSync(writerPath, snap.writer, "utf8");

	// 3. 节点 2：还原快照中的全局推演技能，精确同步 references/，并安全停用同模式多余全局技能（绝不删除）
	const globalSkillsRoot = stageSkillRoot(cwd, "global");
	mkdirSync(globalSkillsRoot, { recursive: true });
	const keepDirs = new Set<string>();
	for (const sk of snap.skills) {
		const dir = sanitizeSkillDir(sk.dir);
		if (!dir) continue;
		keepDirs.add(dir);
		const folder = join(globalSkillsRoot, dir);
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "SKILL.md"), sk.skillMd, "utf8");
		syncSkillReferencesExact(folder, sk.references);
	}
	const disabledExtraSkills = disableExtraGlobalModeSkills(cwd, snap.mode, keepDirs);

	return { preset: summarizeSnapshot(snap), systemChanged, disabledExtraSkills };
}

function copyTreeExact(fromDir: string, toDir: string, isRoot = true): void {
	mkdirSync(toDir, { recursive: true });
	const srcNames = new Set<string>();
	for (const ent of readdirSync(fromDir, { withFileTypes: true })) {
		if (ent.name.startsWith(".")) continue;
		if (isRoot && ent.isFile() && ent.name.toLowerCase() === "skill.en.md") continue;
		srcNames.add(ent.name);
		const src = join(fromDir, ent.name);
		const dst = join(toDir, ent.name);
		if (ent.isDirectory()) copyTreeExact(src, dst, false);
		else if (ent.isFile()) copyFileSync(src, dst);
	}
	for (const ent of readdirSync(toDir, { withFileTypes: true })) {
		if (ent.name.startsWith(".") || srcNames.has(ent.name)) continue;
		rmSync(join(toDir, ent.name), { recursive: true, force: true });
	}
	if (isRoot && getUiLocale() === "en") {
		const enSrc = join(fromDir, "SKILL.en.md");
		if (existsSync(enSrc)) {
			copyFileSync(enSrc, join(toDir, "SKILL.md"));
		}
	}
}

export function resetPromptModeToDefault(
	cwd: string,
	mode: PromptPresetMode,
): { mode: PromptPresetMode; systemChanged: boolean; restoredSkills: string[]; disabledExtraSkills: string[] } {
	mkdirSync(rulesAgentDir(), { recursive: true });

	// 1. 节点 1：SYSTEM.md（仅在内容变化时写盘）+ 模式底盘恢复随仓默认正本
	const sysPath = systemPromptPath();
	const defaultSys = shippedSlotPrompt("SYSTEM.md");
	const currentSys = readLocalizedGlobalSlot(sysPath, "SYSTEM.md", {
		fallbackToShipped: true,
		fallbackOnEmpty: true,
	});
	const systemChanged = normText(currentSys) !== normText(defaultSys);
	if (systemChanged || !existsSync(sysPath)) {
		writeFileSync(sysPath, defaultSys, "utf8");
	}
	if (mode === "roleplay") {
		writeFileSync(globalRulesPath(), shippedSlotPrompt("APPEND_SYSTEM.md"), "utf8");
		writeFileSync(rpWriterRulesPath(), shippedSlotPrompt("RP_WRITER.md"), "utf8");
	} else {
		writeFileSync(agentRulesPath(), shippedSlotPrompt("AGENT_APPEND_SYSTEM.md"), "utf8");
		writeFileSync(agentWriterRulesPath(), shippedSlotPrompt("AGENT_WRITER.md"), "utf8");
	}

	// 2. 节点 2：从随仓 assets/skills/ 恢复该模式的官方推演技能，多余用户自建同模式技能安全停用而不删除
	const productRoot = fileURLToPath(new URL("..", import.meta.url));
	ensureShippedAssetsSkills(productRoot);
	const shippedSkillsRoot = join(productRoot, "assets", "skills");
	const globalSkillsRoot = stageSkillRoot(cwd, "global");
	mkdirSync(globalSkillsRoot, { recursive: true });
	const restoredSkills: string[] = [];
	const keepDirs = new Set<string>();
	if (existsSync(shippedSkillsRoot)) {
		for (const ent of readdirSync(shippedSkillsRoot, { withFileTypes: true })) {
			if (!ent.isDirectory()) continue;
			const skillFile = join(shippedSkillsRoot, ent.name, "SKILL.md");
			if (!existsSync(skillFile)) continue;
			const meta = parseSimpleFrontmatter(readFileSync(skillFile, "utf8"));
			const skillName = meta.name || ent.name;
			if (ENGINEERING_GUIDE_NAMES.has(skillName)) continue;
			if (!skillBelongsToMode(mode, meta.mode)) continue;
			copyTreeExact(join(shippedSkillsRoot, ent.name), join(globalSkillsRoot, ent.name));
			restoredSkills.push(ent.name);
			keepDirs.add(ent.name);
		}
	}
	const disabledExtraSkills = disableExtraGlobalModeSkills(cwd, mode, keepDirs);

	return { mode, systemChanged, restoredSkills, disabledExtraSkills };
}

export function deletePromptPreset(id: string): boolean {
	const file = presetFilePath(id);
	if (!file || !existsSync(file)) return false;
	rmSync(file, { force: true });
	return true;
}
