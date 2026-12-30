/**
 * skill 库写入/删除（skill 编辑器后端，8/12 收缩定案）。
 *
 * 写的就是 scanSkillFiles 读的 `skills/<目录>/SKILL.md`——编辑器产物=引擎消费物，
 * 同一份文件：保存后下一拍装载（loadStageMaterials 每拍现读）即进 L1 索引/skill_read
 * 货架。不存在第二套"面板专用"存储。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getUiLocale } from "../i18n/index.ts";
import { ensureShippedAssetsSkills } from "../paths.ts";
import { scanSkillFiles, stageSkillRoot, type SkillGuardTarget } from "./materials.ts";

export type StageSkillMode = "roleplay" | "agent" | "authoring";
export type StageSkillGuard = SkillGuardTarget;
export type SkillReferencesPatch = Record<string, string | null>;

/** frontmatter 值与目录名都压成单行（解析器按行读，换行会截断语义） */
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

/** 目录名卫生：拒绝路径穿越/隐藏目录/Windows 非法字符。名称可中文。 */
export function sanitizeSkillDir(name: string): string | null {
	const d = oneLine(name);
	if (!d || d.includes("/") || d.includes("\\") || d.includes("..") || d.startsWith(".")) return null;
	if (/[<>:"|?*]/.test(d)) return null;
	return d;
}

/** 规范化并校验技能包内附属文件相对路径（拒绝路径穿越、隐藏段、绝对路径与 SKILL.md） */
export function sanitizeSkillReferencePath(rawPath: string): string | null {
	const norm = rawPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
	if (!norm || norm.includes(":") || norm.includes("\0")) return null;
	if (norm.toLowerCase() === "skill.md") return null;
	const segs = norm.split("/");
	for (const seg of segs) {
		if (!seg || seg === "." || seg === ".." || seg.startsWith(".") || /[<>:"|?*]/.test(seg)) {
			return null;
		}
	}
	return segs.join("/");
}

/** 列出技能目录下除 SKILL.md 外的全部附属参考文件（相对路径，POSIX 分隔） */
export function listSkillReferenceFiles(folder: string): string[] {
	if (!existsSync(folder)) return [];
	let rootReal = "";
	try {
		rootReal = realpathSync(folder);
	} catch {
		return [];
	}
	const out: string[] = [];
	const walk = (absDir: string, prefix: string) => {
		for (const ent of readdirSync(absDir, { withFileTypes: true })) {
			if (ent.name.startsWith(".")) continue;
			const full = join(absDir, ent.name);
			const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
			if (!prefix && ent.name.toLowerCase() === "skill.md") continue;
			try {
				const real = realpathSync(full);
				const check = relative(rootReal, real);
				if (isAbsolute(check) || check.startsWith("..")) continue;
			} catch {
				continue;
			}
			if (ent.isDirectory()) walk(full, rel);
			else if (ent.isFile()) out.push(rel);
		}
	};
	walk(folder, "");
	out.sort((a, b) => a.localeCompare(b));
	return out;
}

/** 批量写入或删除技能包内附属参考文件（string 写入、null 删除） */
export function applySkillReferences(folder: string, references: SkillReferencesPatch): void {
	const entries = Object.entries(references);
	if (entries.length === 0) return;
	mkdirSync(folder, { recursive: true });
	const folderReal = realpathSync(folder);
	for (const [rawRel, content] of entries) {
		const normRel = sanitizeSkillReferencePath(rawRel);
		if (!normRel) throw new Error(`技能参考文件路径非法：${rawRel}`);
		const target = resolve(folderReal, normRel);
		const relCheck = relative(folderReal, target);
		if (isAbsolute(relCheck) || relCheck.startsWith("..")) {
			throw new Error(`技能参考文件路径越界：${rawRel}`);
		}
		if (existsSync(target)) {
			const realCheck = relative(folderReal, realpathSync(target));
			if (isAbsolute(realCheck) || realCheck.startsWith("..")) {
				throw new Error(`技能参考文件路径越界：${rawRel}`);
			}
		}
		if (content === null) {
			if (existsSync(target) && statSync(target).isFile()) {
				rmSync(target, { force: true });
			}
			continue;
		}
		if (typeof content !== "string") {
			throw new Error(`技能参考文件内容必须为字符串或 null：${rawRel}`);
		}
		mkdirSync(resolve(target, ".."), { recursive: true });
		writeFileSync(target, content, "utf8");
	}
}

export interface StageSkillInput {
	/** 已有 skill 的存储目录（编辑）；缺省=新建，目录取名称 */
	dir?: string;
	name: string;
	description: string;
	body: string;
	/** 对模型隐身开关；不给＝沿用文件里现有的值（改正文的调用方不必知道有这个键） */
	disabled?: boolean;
	/** 可见模式（roleplay / agent / authoring）；不给＝沿用现值，null＝清除限制（全模式可见） */
	mode?: StageSkillMode | null;
	/** 写前守卫标记（如 "new-story" / "rp-beat"）；不给＝沿用现值，null＝清除 */
	guard?: StageSkillGuard | null;
	/** 包内附属参考文件（相对路径 → 文本内容；null 表示删除该参考文件） */
	references?: SkillReferencesPatch;
	scope?: "global" | "card";
}

/** 保存（新建或覆盖已有目录）。返回实际存储目录名。 */
export function saveStageSkill(cwd: string, input: StageSkillInput): { dir: string } {
	const name = oneLine(input.name);
	const description = oneLine(input.description);
	if (!name) throw new Error("skill 名称为空");
	if (!description) throw new Error("简要说明为空（模型靠它决定何时读这个 skill）");
	if (!input.body.trim()) throw new Error("正文为空");
	const dir = sanitizeSkillDir(input.dir ?? name);
	if (!dir) throw new Error("名称/目录含路径字符，无法作为存储目录");
	const existing = input.dir
		? scanSkillFiles(cwd, !!input.scope, "all").filter(
				(s) => s.dir === dir && (input.scope ? s.scope === input.scope : s.scope === "global" || s.scope === "card"),
			)
		: [];
	if (existing.length > 1) throw new Error("同目录名存在于多份技能，请指定 scope。");
	const root = existing[0]?.root ?? stageSkillRoot(cwd, input.scope);
	const folder = join(root, dir);
	if (existsSync(folder)) {
		const rel = relative(realpathSync(root), realpathSync(folder));
		if (isAbsolute(rel) || rel.startsWith("..")) throw new Error("技能目录不能指向包外。");
	}
	const file = join(folder, "SKILL.md");
	if (!input.dir) {
		// 新建流：不吞占已有目录（同名 skill 或非 skill 目录都拒绝，改判去编辑流）
		if (existsSync(file)) throw new Error(`已有同名 skill「${dir}」，请换名或编辑原条目`);
		if (existsSync(folder)) throw new Error(`目录 skills/${dir} 已被占用（不是 skill）`);
	}
	// 整文件重写，故未点名 disabled / mode / guard 时先把现值读回来——否则改一次正文就把用户配好的标记抹掉了。
	// 读回走 scanSkillFiles（frontmatter 只有那一个解析器），不另写一份。
	const disabled = input.disabled ?? existing[0]?.disableModelInvocation ?? false;
	const mode = input.mode === undefined ? existing[0]?.mode : (input.mode ?? undefined);
	const guard = input.guard === undefined ? existing[0]?.guard : (input.guard ?? undefined);
	mkdirSync(folder, { recursive: true });
	const text = [
		"---",
		`name: ${name}`,
		`description: ${description}`,
		...(mode ? [`mode: ${mode}`] : []),
		...(guard ? [`guard: ${guard}`] : []),
		...(disabled ? ["disable-model-invocation: true"] : []),
		"---",
		"",
		input.body.trim(),
		"",
	].join("\n");
	writeFileSync(file, text, "utf8");
	if (input.references) {
		applySkillReferences(folder, input.references);
	}
	return { dir };
}

/** 删除整个 skill 目录（含 references/ 等附件）。只认有 SKILL.md 的目录。 */
export function deleteStageSkill(cwd: string, dirName: string, scope?: "global" | "card"): void {
	const dir = sanitizeSkillDir(dirName);
	if (!dir) throw new Error("非法目录名");
	const existing = scanSkillFiles(cwd, !!scope, "all").filter(
		(s) => s.dir === dir && (scope ? s.scope === scope : s.scope === "global" || s.scope === "card"),
	);
	if (existing.length !== 1) throw new Error("skill 不存在或目录名有歧义。");
	const root = existing[0].root!;
	const folder = join(root, dir);
	const rel = relative(realpathSync(root), realpathSync(folder));
	if (isAbsolute(rel) || rel.startsWith("..")) throw new Error("技能目录不能指向包外。");
	if (!existsSync(join(folder, "SKILL.md"))) throw new Error(`skill「${dir}」不存在`);
	rmSync(folder, { recursive: true, force: true });
}

function shippedSkillDir(dirName: string): string | null {
	const dir = sanitizeSkillDir(dirName);
	if (!dir) return null;
	const productRoot = fileURLToPath(new URL("../..", import.meta.url));
	ensureShippedAssetsSkills(productRoot);
	const root = join(productRoot, "assets", "skills");
	const candidate = join(root, dir);
	if (!existsSync(join(candidate, "SKILL.md"))) return null;
	return candidate;
}

/** 判断该技能目录是否存在随仓内置默认模板（用于节点 2「恢复默认」按钮） */
export function hasBuiltinSkillDefault(dirName: string): boolean {
	return shippedSkillDir(dirName) !== null;
}

function copySkillTreeExact(fromDir: string, toDir: string, isRoot = true): void {
	mkdirSync(toDir, { recursive: true });
	const srcNames = new Set<string>();
	for (const ent of readdirSync(fromDir, { withFileTypes: true })) {
		if (ent.name.startsWith(".")) continue;
		if (isRoot && ent.isFile() && ent.name.toLowerCase() === "skill.en.md") continue;
		srcNames.add(ent.name);
		const src = join(fromDir, ent.name);
		const dst = join(toDir, ent.name);
		if (ent.isDirectory()) copySkillTreeExact(src, dst, false);
		else if (ent.isFile()) copyFileSync(src, dst);
	}
	for (const ent of readdirSync(toDir, { withFileTypes: true })) {
		if (ent.name.startsWith(".") || srcNames.has(ent.name)) continue;
		rmSync(join(toDir, ent.name), { recursive: true, force: true });
	}
	// 英文界面下若随仓模板带 SKILL.en.md，恢复默认直接落英文正本到活件 SKILL.md
	if (isRoot && getUiLocale() === "en") {
		const enSrc = join(fromDir, "SKILL.en.md");
		if (existsSync(enSrc)) {
			copyFileSync(enSrc, join(toDir, "SKILL.md"));
		}
	}
}

/** 将单个随仓内置技能恢复为出厂默认正文与参考文件，同时尽量保留其当前的启用/停用开关状态 */
export function resetStageSkillToBuiltin(
	cwd: string,
	dirName: string,
	scope?: "global" | "card",
): { dir: string } {
	const dir = sanitizeSkillDir(dirName);
	if (!dir) throw new Error("非法目录名");
	const srcDir = shippedSkillDir(dir);
	if (!srcDir) throw new Error(`skill「${dir}」没有内置默认模板`);
	const existing = scanSkillFiles(cwd, !!scope, "all").filter(
		(s) => s.dir === dir && (scope ? s.scope === scope : s.scope === "global" || s.scope === "card"),
	);
	const prevDisabled = existing.length === 1 ? existing[0]!.disableModelInvocation === true : undefined;
	const root = existing.length === 1 && existing[0]!.root ? existing[0]!.root : stageSkillRoot(cwd, scope ?? "global");
	const folder = join(root, dir);
	if (existsSync(folder)) {
		const rel = relative(realpathSync(root), realpathSync(folder));
		if (isAbsolute(rel) || rel.startsWith("..")) throw new Error("技能目录不能指向包外。");
	}
	copySkillTreeExact(srcDir, folder);
	// 若调用前有明确的启停状态，保持不意外切换（例如正在启用 rp-scene-analysis-user 时点恢复默认不应自动把它关掉）
	if (prevDisabled !== undefined) {
		const file = join(folder, "SKILL.md");
		const raw = readFileSync(file, "utf8");
		const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n[\s\S]*)?$/.exec(raw);
		if (m) {
			const fmLines = m[1].split(/\r?\n/).filter((l) => !/^\s*disable-model-invocation\s*:/i.test(l));
			if (prevDisabled) fmLines.push("disable-model-invocation: true");
			writeFileSync(file, `---\n${fmLines.join("\n")}\n---${m[2] ?? "\n"}`, "utf8");
		}
	}
	return { dir };
}
