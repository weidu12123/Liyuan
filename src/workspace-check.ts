/**
 * V3 明文工作区静态体检与架构雷达图（替代旧 `card-tools-service.ts` 的只读诊断与校验能力）。
 *
 * 直接扫描工作区真实磁盘文件（不经过任何 `创作/` 影子草稿）：
 * 1. `checkWorkspaceIntegrity(workspaceDir)`：检查 `card.json`、全部 `lore/**\/*.md` Frontmatter、
 *    `ui/rules.json` 正则编译、`ui/*.html` 标签与内联 `<script>` 语法、`scripts/*.js` JS 语法。
 * 2. `buildWorkspaceOverview(cwd, workspaceDir, opts?)`：一页给出真实文件路径、世界书分组、
 *    前端渲染链路图（预设正则 + 卡正则 → HTML 模板 → `<StatusPlaceHolderImpl/>` → MVU 变量 → 脚本 → 外部 CDN）与按需写卡手册。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

import { insidePath } from "./paths.ts";
import { readJsonFile } from "./jsonio.ts";
import { readWorkspaceCardData, readWorkspaceRawRegexScripts } from "./workspace-codec.ts";
import { listWorkspaceLoreBooks, parseLoreMarkdown } from "./workspace-lore.ts";
import {
	PROFILE_SLOT_FILES,
	WS_CARD_FILE,
	WS_COVER_FILE,
	WS_GREETINGS_DIR,
	WS_META_DIR,
	WS_META_FILE,
	WS_SCRIPTS_DIR,
	WS_SCRIPTS_MANIFEST_FILE,
	WS_UI_DIR,
	WS_UI_RULES_FILE,
	type ScriptManifest,
	type UiRulesManifest,
	type WorkspaceMeta,
} from "./workspace-types.ts";

export interface WorkspaceCheckIssue {
	file: string;
	severity: "error" | "warning";
	message: string;
}

export interface WorkspaceCheckReport {
	ok: boolean;
	errors: WorkspaceCheckIssue[];
	warnings: WorkspaceCheckIssue[];
	checked: {
		loreFiles: number;
		regexRules: number;
		htmlTemplates: number;
		scriptFiles: number;
	};
}

function checkJsSyntax(code: string, filename: string): string | null {
	try {
		new Script(code, { filename });
		return null;
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		// ESM 模块脚本（含 import / export / top-level await）用 Script 校验会误报；对顶层 ESM 语法做轻量脱壳后再检其余语法
		if (/Cannot use import statement outside a module|Unexpected token 'export'|await is only valid in async functions/i.test(msg)) {
			const normalized = code
				.replace(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["'][^"']+["']\s*;?/gm, "")
				.replace(/^\s*import\s+["'][^"']+["']\s*;?/gm, "")
				.replace(/^\s*export\s+default\s+/gm, "void ")
				.replace(/^\s*export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, "")
				.replace(/^\s*export\s*\{[^}]*\}(?:\s*from\s*["'][^"']+["'])?\s*;?/gm, "")
				.replace(/^\s*export\s+\*\s+(?:as\s+\w+\s+)?from\s+["'][^"']+["']\s*;?/gm, "");
			try {
				new Script(`(async () => {\n${normalized}\n});`, { filename });
				return null;
			} catch (err2) {
				const msg2 = err2 instanceof Error ? err2.message : String(err2);
				// import.meta / 复杂重导出等合法 ESM 特性在 Script 包裹下不误报
				if (/Cannot use 'import\.meta'|Unexpected token 'export'|Cannot use import statement/i.test(msg2)) {
					return null;
				}
				return msg2;
			}
		}
		return msg;
	}
}

function checkInlineScriptsAndTags(html: string, relFile: string, issues: WorkspaceCheckIssue[]): void {
	const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
	let m: RegExpExecArray | null;
	let idx = 0;
	while ((m = scriptRe.exec(html)) !== null) {
		idx += 1;
		const attrs = m[1] ?? "";
		if (/\bsrc\s*=/i.test(attrs)) continue;
		if (/\btype\s*=\s*["']?(?:application\/json|application\/ld\+json|text\/template)/i.test(attrs)) continue;
		const body = (m[2] ?? "").trim();
		if (!body) continue;
		// 含 EJS/宏占位符的模板先做轻量占位替换，避免把 {{user}} / <% ... %> 误判成语法错
		const sanitized = body
			.replace(/<%[\s\S]*?%>/g, "0")
			.replace(/\{\{[^}]+\}\}/g, "0");
		const err = checkJsSyntax(sanitized, `${relFile}#script${idx}`);
		if (err) {
			issues.push({ file: relFile, severity: "error", message: `内联 <script> #${idx} 语法错误：${err}` });
		}
	}
	const openScripts = (html.match(/<script\b/gi) ?? []).length;
	const closeScripts = (html.match(/<\/script>/gi) ?? []).length;
	if (openScripts !== closeScripts) {
		issues.push({
			file: relFile,
			severity: "error",
			message: `<script> 标签未成对闭合（开 ${openScripts} / 闭 ${closeScripts}）`,
		});
	}
	const openStyles = (html.match(/<style\b/gi) ?? []).length;
	const closeStyles = (html.match(/<\/style>/gi) ?? []).length;
	if (openStyles !== closeStyles) {
		issues.push({
			file: relFile,
			severity: "error",
			message: `<style> 标签未成对闭合（开 ${openStyles} / 闭 ${closeStyles}）`,
		});
	}
}

/** 对工作区所有明文源码做零副作用静态体检 */
export function checkWorkspaceIntegrity(workspaceDir: string): WorkspaceCheckReport {
	const issues: WorkspaceCheckIssue[] = [];
	const checked = { loreFiles: 0, regexRules: 0, htmlTemplates: 0, scriptFiles: 0 };

	// 1. card.json
	const cardJsonAbs = join(workspaceDir, WS_CARD_FILE);
	if (!existsSync(cardJsonAbs)) {
		issues.push({ file: WS_CARD_FILE, severity: "error", message: "缺少 card.json 元信息文件" });
	} else {
		try {
			const c = readJsonFile(cardJsonAbs) as Record<string, unknown>;
			if (typeof c?.name !== "string" || !c.name.trim()) {
				issues.push({ file: WS_CARD_FILE, severity: "error", message: "card.json 缺少有效的 name 字段" });
			}
		} catch (err) {
			issues.push({
				file: WS_CARD_FILE,
				severity: "error",
				message: `card.json 解析失败：${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	// 2. lore/**/*.md
	for (const book of listWorkspaceLoreBooks(workspaceDir)) {
		for (const doc of book.docs) {
			checked.loreFiles += 1;
			const rel = book.folder === "." ? `lore/${doc.file}` : `lore/${book.folder}/${doc.file}`;
			if (doc.file) {
				const raw = readFileSync(join(book.dir, doc.file), "utf8").replace(/\r\n/g, "\n");
				if (raw.startsWith("---\n")) {
					const end = raw.indexOf("\n---", 4);
					if (end < 0) {
						issues.push({ file: rel, severity: "error", message: "YAML Frontmatter 缺少闭合 --- 分隔线" });
					} else {
						const reparsed = parseLoreMarkdown(raw, doc.file, 0);
						if (!reparsed.title && !reparsed.content.trim()) {
							issues.push({ file: rel, severity: "warning", message: "条目无标题且正文为空" });
						}
					}
				}
			}
		}
	}

	// 3. ui/rules.json + ui/*.html
	const uiDir = join(workspaceDir, WS_UI_DIR);
	const rulesAbs = join(uiDir, WS_UI_RULES_FILE);
	if (existsSync(rulesAbs)) {
		try {
			const manifest = readJsonFile(rulesAbs) as UiRulesManifest;
			if (!Array.isArray(manifest?.rules)) {
				issues.push({ file: `${WS_UI_DIR}/${WS_UI_RULES_FILE}`, severity: "error", message: "rules.json 缺少 rules 数组" });
			} else {
				for (const r of manifest.rules) {
					checked.regexRules += 1;
					const find = typeof r.findRegex === "string" ? r.findRegex.trim() : "";
					if (find) {
						const lit = /^\/([\s\S]+)\/([dgimsuvy]*)$/.exec(find);
						try {
							new RegExp(lit ? lit[1] : find, lit ? lit[2] : "g");
						} catch (err) {
							issues.push({
								file: `${WS_UI_DIR}/${WS_UI_RULES_FILE}`,
								severity: "error",
								message: `规则「${r.scriptName || find}」正则语法错误：${err instanceof Error ? err.message : String(err)}`,
							});
						}
					}
					if (r.templateFile) {
						const tplRel = `${WS_UI_DIR}/${r.templateFile}`;
						const tplAbs = join(uiDir, r.templateFile);
						if (!existsSync(tplAbs)) {
							issues.push({ file: tplRel, severity: "error", message: `rules.json 引用的模板文件不存在：${tplRel}` });
						} else {
							checked.htmlTemplates += 1;
							const html = readFileSync(tplAbs, "utf8");
							checkInlineScriptsAndTags(html, tplRel, issues);
						}
					}
				}
			}
		} catch (err) {
			issues.push({
				file: `${WS_UI_DIR}/${WS_UI_RULES_FILE}`,
				severity: "error",
				message: `rules.json 解析失败：${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	// 4. scripts/*.js
	const scriptsDir = join(workspaceDir, WS_SCRIPTS_DIR);
	const scriptsManifestAbs = join(scriptsDir, WS_SCRIPTS_MANIFEST_FILE);
	if (existsSync(scriptsManifestAbs)) {
		try {
			const sm = readJsonFile(scriptsManifestAbs) as ScriptManifest;
			if (!Array.isArray(sm?.scripts)) {
				issues.push({
					file: `${WS_SCRIPTS_DIR}/${WS_SCRIPTS_MANIFEST_FILE}`,
					severity: "error",
					message: "scripts/manifest.json 缺少 scripts 数组",
				});
			}
		} catch (err) {
			issues.push({
				file: `${WS_SCRIPTS_DIR}/${WS_SCRIPTS_MANIFEST_FILE}`,
				severity: "error",
				message: `scripts/manifest.json 解析失败：${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}
	if (existsSync(scriptsDir)) {
		for (const ent of readdirSync(scriptsDir, { withFileTypes: true })) {
			if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".js")) continue;
			checked.scriptFiles += 1;
			const rel = `${WS_SCRIPTS_DIR}/${ent.name}`;
			const code = readFileSync(join(scriptsDir, ent.name), "utf8");
			const err = checkJsSyntax(code, rel);
			if (err) {
				issues.push({ file: rel, severity: "error", message: `JS 语法错误：${err}` });
			}
		}
	}

	const errors = issues.filter((x) => x.severity === "error");
	const warnings = issues.filter((x) => x.severity === "warning");
	return { ok: errors.length === 0, errors, warnings, checked };
}

/**
 * 写卡手册：全局技能根里的 card-authoring（用户可改），缺失时读发行版。
 * file 是包内相对路径（如 references/mvu.md，省略或 "index"/"SKILL.md" 读 SKILL.md）。
 */
export function readAuthoringGuide(cwd: string, file?: string): string {
	const normalized = file === "index" || file === "SKILL.md" ? undefined : file;
	if (
		normalized !== undefined &&
		(isAbsolute(normalized) ||
			normalized.includes("\\") ||
			normalized.includes(":") ||
			normalized.split("/").some((p) => p === ".." || p === "." || p === ""))
	) {
		throw new Error("手册文件必须是包内相对路径，例如 references/mvu.md");
	}
	const rel = normalized ?? "SKILL.md";
	const productRoot = process.env.LIYUAN_PRODUCT_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const roots = [
		join(cwd, "skills", "card-authoring"),
		join(cwd, "assets", "skills", "card-authoring"),
		join(productRoot, "assets", "skills", "card-authoring"),
	];
	for (const root of roots) {
		const path = resolve(root, rel);
		if (!insidePath(resolve(root), path) || !existsSync(path)) continue;
		const raw = readFileSync(path, "utf8");
		if (rel !== "SKILL.md") return raw;
		const lines = raw.split(/\r?\n/);
		if (lines[0]?.trim() === "---") {
			const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
			if (end > 0) return lines.slice(end + 1).join("\n").trim();
		}
		return raw.trim();
	}
	return normalized ? `没有找到手册文件：${rel}` : "没有找到写卡手册。";
}

/** 直读工作区目录生成全貌雷达图与真实文件路径清单（供 Agent `card_overview` 使用） */
export function buildWorkspaceOverview(
	cwd: string,
	workspaceDir: string,
	opts?: { guide?: string; section?: string },
): Record<string, unknown> {
	if (opts?.guide) {
		return { guide: opts.guide, text: readAuthoringGuide(cwd, opts.guide) };
	}

	const data = readWorkspaceCardData(workspaceDir);
	const wsMetaPath = join(workspaceDir, WS_META_DIR, WS_META_FILE);
	const wsMeta = existsSync(wsMetaPath) ? (readJsonFile(wsMetaPath) as Partial<WorkspaceMeta> | null) : null;
	const relWs = relative(cwd, workspaceDir).replace(/\\/g, "/");
	const check = checkWorkspaceIntegrity(workspaceDir);

	// 收集 profile & greetings 真实文件路径
	const profileFiles: Array<{ slot: string; file: string; chars: number }> = [];
	for (const [slot, fn] of Object.entries(PROFILE_SLOT_FILES)) {
		const abs = join(workspaceDir, "profile", fn);
		if (existsSync(abs)) {
			profileFiles.push({ slot, file: `profile/${fn}`, chars: readFileSync(abs, "utf8").length });
		}
	}

	const greetingsDir = join(workspaceDir, WS_GREETINGS_DIR);
	const greetingFiles = existsSync(greetingsDir)
		? readdirSync(greetingsDir, { withFileTypes: true })
				.filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".md"))
				.map((d) => d.name)
				.sort()
				.map((fn, idx) => {
					const txt = readFileSync(join(greetingsDir, fn), "utf8");
					return {
						index: idx,
						file: `${WS_GREETINGS_DIR}/${fn}`,
						chars: txt.length,
						hasPlaceholder: txt.includes("<StatusPlaceHolderImpl/>"),
						hasHtml: /<\s*(?:div|style|script|table|details)\b/i.test(txt),
					};
				})
		: [];

	let constantLoreCount = 0;
	let constantLoreChars = 0;
	const loreBooks = listWorkspaceLoreBooks(workspaceDir).map((b) => {
		const constantDocs = b.docs.filter((d) => d.enabled && d.constant);
		const bookConstantChars = constantDocs.reduce((sum, d) => sum + d.content.trim().length, 0);
		constantLoreCount += constantDocs.length;
		constantLoreChars += bookConstantChars;
		return {
			folder: b.folder,
			name: b.meta.name,
			source: b.meta.source,
			count: b.docs.length,
			enabledCount: b.docs.filter((d) => d.enabled).length,
			constantCount: constantDocs.length,
			constantChars: bookConstantChars,
			entries:
				opts?.section === "lore" || opts?.section === "lore-knowledge" || opts?.section === "lore-constant"
					? b.docs.map((d) => ({
							file: b.folder === "." ? `lore/${d.file}` : `lore/${b.folder}/${d.file}`,
							uid: d.uid,
							title: d.title,
							keys: d.keys,
							enabled: d.enabled,
							constant: d.constant,
							order: d.order,
							chars: d.content.length,
						}))
					: b.docs.slice(0, 12).map((d) => ({
							file: b.folder === "." ? `lore/${d.file}` : `lore/${b.folder}/${d.file}`,
							title: d.title,
							enabled: d.enabled,
							constant: d.constant,
						})),
		};
	});

	const uiRulesPath = join(workspaceDir, WS_UI_DIR, WS_UI_RULES_FILE);
	const uiRules = existsSync(uiRulesPath)
		? ((readJsonFile(uiRulesPath) as UiRulesManifest).rules ?? []).map((r) => ({
				name: r.scriptName,
				findRegex: r.findRegex,
				templateFile: r.templateFile ? `${WS_UI_DIR}/${r.templateFile}` : undefined,
				placement: r.placement,
				disabled: r.disabled,
				markdownOnly: r.markdownOnly,
				promptOnly: r.promptOnly,
			}))
		: [];

	const scriptsDir = join(workspaceDir, WS_SCRIPTS_DIR);
	const scriptsManifestPath = join(scriptsDir, WS_SCRIPTS_MANIFEST_FILE);
	const scripts = existsSync(scriptsManifestPath)
		? ((readJsonFile(scriptsManifestPath) as ScriptManifest).scripts ?? []).map((s) => ({
				id: s.id,
				name: s.name,
				file: `${WS_SCRIPTS_DIR}/${s.file}`,
				enabled: s.enabled,
			}))
		: [];

	const externalHosts = new Set<string>();
	const scanUrls = (text: string) => {
		for (const m of text.matchAll(/https?:\/\/[^\s'"`<>()]+/g)) {
			try {
				const h = new URL(m[0]).host;
				if (h) externalHosts.add(h);
			} catch {
				/* ignore */
			}
		}
	};
	for (const r of readWorkspaceRawRegexScripts(workspaceDir)) {
		if (typeof r.replaceString === "string") scanUrls(r.replaceString);
	}
	for (const s of data.authorScripts) scanUrls(s.content);

	return {
		mode: "v3-workspace",
		workspaceRoot: relWs,
		cardName: data.card.name,
		hasCover: existsSync(join(workspaceDir, WS_COVER_FILE)),
		greetingIndex: typeof wsMeta?.greetingIndex === "number" ? wsMeta.greetingIndex : 0,
		greetingEnabled: wsMeta?.greeting !== false,
		constantLoreMode:
			wsMeta?.constantLoreMode === "inline" || wsMeta?.constantLoreMode === "index" || wsMeta?.constantLoreMode === "auto"
				? wsMeta.constantLoreMode
				: "auto",
		constantLoreCount,
		constantLoreChars,
		constantLoreAutoLimit: 32_000,
		files: {
			cardMeta: WS_CARD_FILE,
			profile: profileFiles,
			greetings: greetingFiles,
			uiRulesFile: existsSync(uiRulesPath) ? `${WS_UI_DIR}/${WS_UI_RULES_FILE}` : null,
			scriptsManifest: existsSync(scriptsManifestPath) ? `${WS_SCRIPTS_DIR}/${WS_SCRIPTS_MANIFEST_FILE}` : null,
		},
		loreBooks,
		frontendGraph: {
			cardDisplayRulesCount: data.displayRules.filter((r) => r.origin === "card").length,
			uiRules,
			scripts,
			mvuInitialKeys: Object.keys(data.initVariables),
			externalHosts: [...externalHosts],
		},
		lint: {
			ok: check.ok,
			errorCount: check.errors.length,
			warningCount: check.warnings.length,
			errors: check.errors.slice(0, 10),
		},
		tip: "当前为 V3 明文工作区：请直接用原生 read / grep / edit / write 编辑上述文件，改完立刻生效；改前端/脚本后请调用 card_check 与 card_preview 验收。",
	};
}
