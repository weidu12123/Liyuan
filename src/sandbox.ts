/**
 * 工作模式沙箱（docs/PLAN-SANDBOX.md）：卡目录为界，卡外申请。
 *
 * 只管 pi 原生文件工具（NATIVE_TOOL_ACCESS）；梨园自己发行的工具各有门禁（src/tools/gate.ts），
 * MCP 工具在文件沙箱之外。判定是纯函数：路径 + 允许集 → 放行 / 申请；不认命令内容、不建
 * 危险命令名单（铁律三）。申请走既有选择卡（askUser），授权落成数据：会话树条目（本会话）
 * 与 卡.json（永久，跟卡走）。
 */
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { loadCardConfig, resolveCardSpace, saveCardConfig } from "./cardspace.ts";
import { getUiLocale } from "./i18n/index.ts";
import { isV3WorkspaceDir, readWorkspaceMeta, resolveWorkspace, writeWorkspaceMeta } from "./workspace.ts";
import { WS_META_DIR } from "./workspace-types.ts";
import { type DenylistRule, matchDenylist, normalizeCommand, readDenylistRules } from "./bash-denylist.ts";
import type { ConversationEntry } from "./conversation-mode.ts";
import { mountedLorebookPaths } from "./lorebook.ts";
import {
	ALL_CHATS_DIRS,
	CARDS_ROOT,
	CHAT_BTW_SESSIONS_DIR,
	CHAT_DOCS_MEMORY_DIR,
	CHAT_HISTORY_DIR,
	CHAT_MEMORY_DIR,
	CHAT_META_FILE,
	CHAT_PANELS_FILE,
	CHAT_SESSIONS_DIR,
	CHAT_STATE_FILE,
	CHAT_WORLDLINE_FILE,
	DIRS,
	SHARED_LIBRARY_DIRS,
	cardsRoot,
	globalSessionsDir,
	globalWorkspaceDir,
	insidePath,
	isChatsRootDirName,
} from "./paths.ts";

/** 原生文件工具 → 访问类别。键集＝工作模式开放的文件工具清单（stage/authoring.ts 从这里派生）。 */
export const NATIVE_TOOL_ACCESS = {
	read: "read",
	grep: "read",
	find: "read",
	ls: "read",
	json_query: "read",
	edit: "write",
	write: "write",
	bash: "bash",
} as const;
type NativeToolName = keyof typeof NATIVE_TOOL_ACCESS;

/** 会话树自定义条目：本会话授权（`{ dir }` 或 `{ bash: true }`），沿当前分支重放 */
export const SANDBOX_GRANT_TYPE = "liyuan-sandbox";

const TOOL_VERB: Record<NativeToolName, string> = {
	read: "读取", grep: "搜索", find: "查找", ls: "列出", json_query: "查询JSON", edit: "修改", write: "写入", bash: "执行命令",
};
const TOOL_VERB_EN: Record<NativeToolName, string> = {
	read: "read", grep: "search", find: "find in", ls: "list", json_query: "query JSON", edit: "edit", write: "write", bash: "run command",
};

interface SandboxScope {
	cwd: string;
	/** 卡在 `cards/` 里时的卡目录（V3 模式下即工作区目录） */
	cardDir?: string;
	/** 当前会话所在的子项目/工作区绝对路径（如果存在） */
	chatDir?: string;
	/** V3 单层明文工作区标志：true 时整个工作区可见源码完全开放读写，仅 `.liyuan/` 内部托管区硬写保护 */
	isV3Workspace?: boolean;
	/** 无工作区独立会话标志：专属草稿区自由读写，全局库与 cards/ 默认只读，越界写盘/命令走授权卡 */
	standalone?: boolean;
	/** 无工作区独立会话专属自由读写草稿目录（.liyuan-global/workspace） */
	scratchDir?: string;
	/** 自由读写根（已取 realpath）：卡目录/工作区目录 */
	roots: string[];
	/** 只读根（已取 realpath）：公共库、挂载的书文件 */
	readRoots: string[];
	/** 命令黑名单规则（`<agentDir>/BASH_DENYLIST.txt`，用户可见可改）；空表＝不拦 */
	denyRules: DenylistRule[];
	/** Turbo 模式：完全开放权限 */
	turboMode?: boolean;
}

export interface SandboxGrants {
	/** 已授权的目录或文件（绝对路径，已取 realpath） */
	dirs: string[];
	/** bash 免问前缀（归一化形态）：命令的每一段都要命中其一才不问；空表＝每条都问 */
	bashAllow: string[];
}

export type SandboxGrant = { dir: string } | { bashPrefix: string } | { bashPrefixes: string[] };

type SandboxVerdict =
	| { kind: "allow" }
	| { kind: "ask"; tool: NativeToolName; target: string; unit: string }
	| { kind: "ask-bash"; command: string }
	/** harness 管理的数据目录：原生写工具一律拒绝，不申请（reason 即回给模型的回执） */
	| { kind: "deny"; reason: string };

/** 与 pi 工具同一套输入规范化（core/utils/paths.ts normalizePath 的工具侧选项；包未导出，此处照抄） */
function normalizeLikePi(input: string): string {
	let p = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
	if (p.startsWith("@")) p = p.slice(1);
	if (process.platform === "win32" && p.startsWith("/") && !p.startsWith("//") && !p.includes("\\")) {
		const m = p.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
		if (m) p = `${m[1]!.toUpperCase()}:\\${(m[2] ?? "").replaceAll("/", "\\")}`;
	}
	if (p === "~") return homedir();
	if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) return join(homedir(), p.slice(2));
	if (/^file:\/\//.test(p)) return fileURLToPath(p);
	return p;
}

/** 最近存在的祖先取 realpath 再接回不存在的尾巴：写新文件也能识破符号链接 */
export function realExisting(p: string): string {
	let existing = resolve(p);
	const tail: string[] = [];
	while (!existsSync(existing)) {
		const parent = dirname(existing);
		if (parent === existing) return resolve(p);
		tail.unshift(basename(existing));
		existing = parent;
	}
	try {
		return join(realpathSync(existing), ...tail);
	} catch {
		return resolve(p);
	}
}

const isDir = (p: string): boolean => {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
};

const ROOT_REL_PREFIXES = new Set([
	CARDS_ROOT,
	"assets",
	"skills",
	"web",
	"src",
	".liyuan",
	".liyuan-skills",
	".liyuan-mcp.json",
	DIRS.uploads,
	DIRS.media,
	DIRS.global,
	"liyuan.config.json",
	"liyuan.agent.json",
	"liyuan-profiles",
]);
const ROOT_REL_PREFIXES_LOWER = new Set([...ROOT_REL_PREFIXES].map((p) => p.toLowerCase()));

/** 路径类工具的目标（grep/find/ls 不带 path ＝ 当前项目资产目录或工作目录）；bash 与非原生工具无目标 */
function sandboxTarget(
	tool: string,
	input: Record<string, unknown>,
	scope: { cwd: string; chatDir?: string; scratchDir?: string; standalone?: boolean; isV3Workspace?: boolean },
): string | undefined {
	const access = NATIVE_TOOL_ACCESS[tool as NativeToolName];
	if (!access || access === "bash") return undefined;
	const raw = typeof input.path === "string" && input.path.trim() ? input.path.trim() : ".";
	const normalized = normalizeLikePi(raw);
	if (isAbsolute(normalized)) return resolve(normalized);
	// 仅剥离 `./` 与开头的斜杠，保留 `.liyuan` / `.liyuan-uploads` / `.liyuan-media` 等点目录名
	const cleaned = normalized.replace(/^(?:\.[\\/]+|[\\/]+)/, "");
	const firstSeg = cleaned.split(/[\\/]/)[0] ?? "";
	const firstLower = firstSeg.toLowerCase();
	if (scope.standalone && scope.scratchDir) {
		if (!firstSeg || !ROOT_REL_PREFIXES_LOWER.has(firstLower)) {
			return resolve(scope.scratchDir, normalized);
		}
		return resolve(scope.cwd, normalized);
	}
	if (scope.chatDir) {
		// V3 工作区自带一级 skills/ 与可见源码：不让 ROOT_REL_PREFIXES 劫持到仓库根；
		// 若工作区内已存在同名子目录（如 assets/），也优先锚定工作区。
		if (
			!firstSeg ||
			(scope.isV3Workspace && (firstLower === WS_META_DIR.toLowerCase() || firstLower === "skills")) ||
			(firstLower === "assets" && existsSync(join(scope.chatDir, firstSeg))) ||
			!ROOT_REL_PREFIXES_LOWER.has(firstLower)
		) {
			return resolve(scope.chatDir, normalized);
		}
	}
	return resolve(scope.cwd, normalized);
}

/**
 * 授权单位：申请的不是单个文件而是一个范围。
 * 工程根内＝顶层目录；`cards/`、`assets/` 下到第二层（并列无关内容的口袋，不整袋批）；
 * 根下单个文件＝只批那个文件；工程根本身＝工程根；根外＝目标所在目录。
 */
export function grantUnit(cwd: string, target: string): string {
	const root = realExisting(cwd);
	const rel = relative(root, target);
	if (rel === "") return root;
	if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return isDir(target) ? target : dirname(target);
	const segs = rel.split(sep);
	const seg0Lower = (segs[0] ?? "").toLowerCase();
	const depth = seg0Lower === CARDS_ROOT.toLowerCase() || seg0Lower === "assets" ? 2 : 1;
	if (segs.length <= depth && !isDir(target)) return target;
	return join(root, ...segs.slice(0, depth));
}

export function sandboxScope(
	cwd: string,
	config: { card: string; workspace?: string; lorebook?: string; lorebooks?: string[]; turboMode?: boolean },
	chatDir?: string,
	opts?: { standalone?: boolean },
): SandboxScope {
	if (opts?.standalone === true) {
		const scratchRaw = globalWorkspaceDir(cwd);
		try {
			mkdirSync(scratchRaw, { recursive: true });
		} catch {
			/* 无法建目录时仍按路径边界判定 */
		}
		const scratchReal = realExisting(scratchRaw);
		const readRoots = [
			...SHARED_LIBRARY_DIRS.map((d) => join(cwd, d)),
			join(cwd, "assets", "cards"),
			join(cwd, "assets", "personas"),
			cardsRoot(cwd),
		];
		return {
			cwd,
			standalone: true,
			scratchDir: scratchReal,
			roots: [scratchReal],
			readRoots: readRoots.map(realExisting),
			denyRules: readDenylistRules(),
			turboMode: config.turboMode === true,
		};
	}
	// V3 工作区优先：整个工作区可见源码对写作 Agent 完全开放读写，仅 .liyuan/ 受硬保护，assets/ 只读
	const resolvedChatDir = chatDir ? realExisting(chatDir) : undefined;
	const v3Dir =
		(resolvedChatDir && isV3WorkspaceDir(resolvedChatDir) ? resolvedChatDir : null) ??
		(config.workspace ? resolveWorkspace(cwd, config.workspace)?.dir : null) ??
		resolveWorkspace(cwd, config.card)?.dir ??
		null;
	if (v3Dir) {
		const wsReal = realExisting(v3Dir);
		const readRoots = [
			...SHARED_LIBRARY_DIRS.map((d) => join(cwd, d)),
			join(cwd, "assets", "cards"),
			join(cwd, "assets", "personas"),
		];
		return {
			cwd,
			cardDir: wsReal,
			chatDir: wsReal,
			isV3Workspace: true,
			roots: [wsReal],
			readRoots: readRoots.map(realExisting),
			denyRules: readDenylistRules(),
			turboMode: config.turboMode === true,
		};
	}

	const cardAbs = resolve(cwd, config.card);
	const space = resolveCardSpace(cwd, relative(cwd, cardAbs));
	const cardRoot = space ? space.dir : dirname(cardAbs);
	const roots: string[] = [];
	if (resolvedChatDir) {
		roots.push(resolvedChatDir);
	} else {
		roots.push(cardRoot);
		roots.push(join(cardRoot, "创作"));
	}
	const readRoots = [
		...(resolvedChatDir ? [cardRoot] : []),
		...SHARED_LIBRARY_DIRS.map((d) => join(cwd, d)),
		...mountedLorebookPaths(config).map((p) => resolve(cwd, p)),
	];
	return {
		cwd,
		cardDir: space?.dir,
		chatDir: resolvedChatDir,
		roots: roots.map(realExisting),
		readRoots: readRoots.map(realExisting),
		denyRules: readDenylistRules(),
		turboMode: config.turboMode === true,
	};
}

/**
 * 目标路径是否落在同一张卡下的其他独立子项目中（或者试图探测整个对话库根）。
 * 一张卡下每个子项目是独立的叙事/正文工程，绝对禁止跨项目访问（读写/列出均禁止）。
 */
function isOtherChatPath(cardDir: string | undefined, currentChatDir: string | undefined, target: string): boolean {
	if (!cardDir || !currentChatDir) return false;
	const cardRoot = realExisting(cardDir);
	const currentRoot = realExisting(currentChatDir);
	const rel = relative(cardRoot, target);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return false;
	const segs = rel.split(sep);
	if (!isChatsRootDirName(segs[0]!)) return false;
	// 目标就在 "扮演对话 / 写作对话 / 对话" 目录本身（例如 ls 扮演对话，列出所有子项目）
	if (segs.length === 1) return true;
	const targetChatDir = join(cardRoot, segs[0]!, segs[1]!);
	// 目标属于其他子项目
	return targetChatDir !== currentRoot && !insidePath(currentRoot, target);
}

/**
 * 目标路径是否落在已废除的卡根目录 `cards/<卡>/记忆` 下。
 * 记忆、大纲与设定文档现统一归属当前子项目的项目资产（`对话/<chatId>/记忆/`），
 * 拦截卡根 `记忆/` 的读写以防跨项目串味或写错位置。
 */
function isLegacyCardMemoryPath(cardDir: string | undefined, target: string): boolean {
	if (!cardDir) return false;
	const cardRoot = realExisting(cardDir);
	const rel = relative(cardRoot, target);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return false;
	const segs = rel.split(sep);
	return segs[0] === CHAT_DOCS_MEMORY_DIR;
}

const HARNESS_MANAGED_CHAT_DIRS = new Set([
	CHAT_HISTORY_DIR,
	CHAT_SESSIONS_DIR,
	CHAT_BTW_SESSIONS_DIR,
	CHAT_MEMORY_DIR,
]);

const HARNESS_MANAGED_CHAT_FILES = new Set([
	CHAT_META_FILE,
	CHAT_PANELS_FILE,
	CHAT_STATE_FILE,
	CHAT_WORLDLINE_FILE,
]);

/**
 * 卡目录里由 harness 持有的数据：`对话/<id>/` 下的内部目录（`历史/`、`会话/`、`助手/`、`向量记忆/`）
 * 与专用工具托管的状态文件（`对话.json`、`面板.json`、`世界状态.json`、`世界线.json`）。
 * 原生写工具不碰这些位置；`正文/`、`记忆/`、`APPEND_SYSTEM.md` 等项目资产完全开放读写。
 */
export function harnessManagedPath(cardDir: string | undefined, target: string): boolean {
	if (!cardDir) return false;
	const cardReal = realExisting(cardDir);
	const rel = relative(cardReal, target);
	if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return false;
	const segs = rel.split(sep);
	const seg0Lower = (segs[0] ?? "").toLowerCase();
	// V3 工作区：.liyuan/ 下全部内部状态、会话、检查点与 compat 兜底舱受硬保护（大小写不敏感，防 Windows .LIYUAN 绕过）
	if (isV3WorkspaceDir(cardReal)) {
		return seg0Lower === WS_META_DIR.toLowerCase();
	}
	if (!isChatsRootDirName(segs[0]!) || segs.length < 3) return false;
	const seg2Lower = (segs[2] ?? "").toLowerCase();
	if (HARNESS_MANAGED_CHAT_DIRS.has(segs[2]!) || [...HARNESS_MANAGED_CHAT_DIRS].some((d) => d.toLowerCase() === seg2Lower)) return true;
	if (segs.length === 3 && (HARNESS_MANAGED_CHAT_FILES.has(segs[2]!) || [...HARNESS_MANAGED_CHAT_FILES].some((f) => f.toLowerCase() === seg2Lower))) return true;
	return false;
}

function harnessManagedDenyReason(cwd: string, tool: NativeToolName, target: string): string {
	const en = getUiLocale() === "en";
	const name = basename(target);
	if (name === CHAT_PANELS_FILE) {
		return en
			? `${display(cwd, target)} is managed by Liyuan's panel system and cannot be modified directly with ${tool}; use panel_write / panel_close instead.`
			: `${display(cwd, target)} 由梨园面板系统管理，原生 ${tool} 不能直接修改；请使用 panel_write / panel_close 工具。`;
	}
	if (name === CHAT_STATE_FILE) {
		return en
			? `${display(cwd, target)} is managed by Liyuan's world-state system and cannot be modified directly with ${tool}; use world_state_update instead.`
			: `${display(cwd, target)} 由梨园世界状态系统管理，原生 ${tool} 不能直接修改；请使用 world_state_update 工具。`;
	}
	return en
		? `${display(cwd, target)} is managed internally by Liyuan (snapshots / session tree / internal state) and cannot be written with ${tool}.`
		: `${display(cwd, target)} 属于梨园管理的数据（快照仓 / 会话树 / 内部状态），原生 ${tool} 不能写。`;
}

/**
 * 项目模式下 bash 命令越界检查：禁止通过 ..、外部路径或直接操作受管文件逃出当前项目资产目录。
 */
function bashChatEscapeReason(command: string, scope: SandboxScope): string | undefined {
	if (!scope.chatDir) return undefined;
	const en = getUiLocale() === "en";
	if (/(?:^|[\s"'=/\\])\.\.(?:[\s"'/\\]|$)/.test(command)) {
		return en
			? "Blocked: bash is restricted to the current workspace directory; traversing outside via '..' is not allowed."
			: "已拦截：bash 仅限在当前工作区目录内操作，禁止通过 .. 访问上级或外部目录。";
	}
	if (scope.isV3Workspace) {
		// V3 工作区：允许在当前工作区自由操作所有可见源码（profile/lore/ui/scripts/AGENTS.md），仅禁止碰 .liyuan/（含通配符 .liyuan*）与外部配置/共享库（大小写不敏感）
		if (/(?:^|[\s"'=/\\])(?:\.liyuan|liyuan\.config\.json|liyuan\.agent\.json)(?:[\s"'/\\*?[\]]|$)/i.test(command)) {
			return en
				? "Blocked: direct bash access to internal .liyuan/ runtime state or root config files is forbidden."
				: "已拦截：禁止通过 bash 直接操作 .liyuan/ 内部运行态或全局配置文件。";
		}
	} else if (
		/(?:^|[\s"'=/\\])(?:AGENTS\.md|卡\.json|补充设定集\.json|liyuan\.config\.json|面板\.json|世界状态\.json|世界线\.json|对话\.json)(?:[\s"'/\\*?[\]]|$)/i.test(
			command,
		)
	) {
		return en
			? "Blocked: direct bash access to character card or Liyuan-managed state files is forbidden; use dedicated tools such as panel_write / world_state_update."
			: "已拦截：禁止通过 bash 直接操作角色卡或梨园托管的状态文件；请使用专用工具或前端面板。";
	}
	// 禁止通过内联脚本解释器（node -e/-p / python -c / sh -c / bash -c / cmd /c / powershell -c 等）绕过路径沙箱检查
	if (/\b(?:node|bun|deno|python3?|perl|ruby|powershell|pwsh|sh|bash|zsh|dash)\b[^\n;&|]*\s+(?:-e|-p|--eval|--print|-c|-Command|-EncodedCommand)\b|\bcmd(?:\.exe)?\b[^\n;&|]*\s+\/[ck]\b/i.test(command)) {
		return en
			? "Blocked: inline interpreter execution (-e / -p / -c) is not permitted in workspace bash sandbox; edit files with native file tools instead."
			: "已拦截：工作区沙箱禁止通过内联脚本参数（-e / -p / -c）执行任意代码，请直接用文件工具编辑。";
	}
	let stripped = command;
	for (const allowed of [
		scope.chatDir,
		scope.chatDir.replace(/\\/g, "/"),
		display(scope.cwd, scope.chatDir),
		display(scope.cwd, scope.chatDir).replace(/\\/g, "/"),
	]) {
		if (allowed && allowed !== ".") {
			const esc = allowed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			stripped = stripped.replace(new RegExp(esc, "gi"), "");
		}
	}
	if (/(?:^|[\s"'=/\\])(?:cards|assets)[\\/]/i.test(stripped)) {
		return en
			? "Blocked: bash is restricted to the current workspace directory; accessing other workspaces or shared libraries directly via bash is forbidden."
			: "已拦截：bash 仅限在当前工作区目录内操作，禁止直接读写其他工作区或公共素材库。";
	}
	// 剥离当前工作区绝对路径后，若仍残留其他绝对路径、UNC、家目录 ~ 或环境变量路径逃逸，直接拒绝
	if (/(?:^|[\s"'=])(?:[a-zA-Z]:[\\/]|\\\\[^\\\s]+\\|~(?:[\\/]|$)|\$(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP)\b|\$env:[A-Za-z_]\w*|%(?:USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|SYSTEMROOT)%|\/(?:etc|usr|var|tmp|home|root|opt|bin|sbin|proc|sys|dev|mnt|app|data|Users|Windows)\b)/i.test(stripped)) {
		return en
			? "Blocked: bash is restricted to the current workspace directory; accessing external absolute paths or home directories is forbidden."
			: "已拦截：bash 仅限在当前工作区目录内操作，禁止访问外部绝对路径或用户主目录。";
	}
	return undefined;
}

/**
 * 轻量切分 shell 复合命令段（按 `;` / `&` / `|` / 换行切分，但尊重单双引号与反斜杠转义，
 * 避免 `grep -E "a|b"` 引号内的管道符被误切成第二条未授权命令）。
 */
function splitShellSegments(command: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			cur += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			cur += ch;
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			cur += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === ";" || ch === "&" || ch === "|" || ch === "\n" || ch === "\r") {
			if (cur.trim()) out.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) out.push(cur.trim());
	return out;
}

function segmentAllowedByPrefix(segment: string, prefixes: string[]): boolean {
	return prefixes.some((p) => segment === p || segment.startsWith(`${p} `));
}

/** 提取命令各段中尚未命中已有授权的前缀首词（去重保序）；缺省返回全部段首词 */
function missingCommandPrefixes(command: string, existingAllows: string[] = []): string[] {
	const segments = splitShellSegments(command).map((s) => normalizeCommand(s)).filter(Boolean);
	const out: string[] = [];
	for (const seg of segments) {
		if (existingAllows.length > 0 && segmentAllowedByPrefix(seg, existingAllows)) continue;
		const head = seg.split(" ")[0] ?? "";
		if (head && !out.includes(head)) out.push(head);
	}
	return out;
}

/** 检测非单引号内是否包含 shell 命令替换/进程替换（$(...)、`...`、<(、>(），此类命令不得走前缀免问 */
function hasUnquotedShellSubstitution(command: string): boolean {
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (ch === "`") return true;
		if (ch === "$" && command[i + 1] === "(") return true;
		if (!quote) {
			if (ch === "'" || ch === '"') {
				quote = ch;
				continue;
			}
			if ((ch === "<" || ch === ">") && command[i + 1] === "(") return true;
		} else if (ch === '"') {
			quote = null;
		}
	}
	return false;
}

/**
 * 免问判定：命令按段切（尊重引号）、逐段归一化，**每一段**都要命中某个前缀。
 * 逐段（而不是整串前缀）是为了不让 `cd x && 任意命令` 被 `cd` 一把带走；
 * 含未加单引号的命令替换（`$(...)` / 反引号）强制走人工确认，防止 `echo $(whoami)` 借前缀绕过。
 */
function allowedByPrefix(command: string, prefixes: string[]): boolean {
	if (prefixes.length === 0) return false;
	if (hasUnquotedShellSubstitution(command)) return false;
	const segments = splitShellSegments(command).map((s) => normalizeCommand(s)).filter(Boolean);
	if (segments.length === 0) return false;
	return segments.every((segment) => segmentAllowedByPrefix(segment, prefixes));
}

/**
 * 无工作区独立会话下的内部托管路径判定：
 * - `.liyuan-global/sessions/**`（独立会话树）
 * - `cards/<ws>/.liyuan/**`（任意工作区内部运行态/会话/版本仓）
 * - 项目根 `.liyuan/**`（扩展源码、access.json、settings.json）
 */
function isStandaloneProtectedPath(cwd: string, target: string): boolean {
	const targetReal = realExisting(target);
	const sessRoot = realExisting(globalSessionsDir(cwd));
	if (insidePath(sessRoot, targetReal)) return true;
	const dotLiyuan = realExisting(join(cwd, WS_META_DIR));
	if (insidePath(dotLiyuan, targetReal)) return true;
	const cardsAbs = realExisting(cardsRoot(cwd));
	if (insidePath(cardsAbs, targetReal)) {
		const rel = relative(cardsAbs, targetReal);
		if (rel) {
			const segs = rel.split(sep);
			if (segs.length >= 2 && (segs[1] ?? "").toLowerCase() === WS_META_DIR.toLowerCase()) return true;
		}
	}
	return false;
}

function bashStandaloneProtectedReason(command: string): string | undefined {
	const en = getUiLocale() === "en";
	if (/(?:^|[\s"'=/\\])(?:\.liyuan-global[\\/]+sessions|\.liyuan)(?:[\s"'/\\*?[\]]|$)/i.test(command)) {
		return en
			? "Blocked: direct bash access to internal .liyuan/ or .liyuan-global/sessions/ runtime data is forbidden."
			: "已拦截：禁止通过 bash 直接操作 .liyuan/ 或 .liyuan-global/sessions/ 内部运行态数据。";
	}
	return undefined;
}

export function sandboxVerdict(tool: string, input: Record<string, unknown>, scope: SandboxScope, grants: SandboxGrants): SandboxVerdict {
	const en = getUiLocale() === "en";
	const access = NATIVE_TOOL_ACCESS[tool as NativeToolName];
	if (!access) return { kind: "allow" };
	if (scope.turboMode) return { kind: "allow" };
	if (access === "bash") {
		const command = String(input.command ?? "");
		const hit = matchDenylist(command, scope.denyRules);
		if (hit) {
			return {
				kind: "deny",
				reason: en
					? `Blocked: matched command denylist rule "${hit.raw}". Liyuan does not permit running it. Explain to the user if truly needed.`
					: `已拦截：命中命令黑名单「${hit.raw}」，梨园不允许执行。如确有需要，请向用户说明。`,
			};
		}
		if (scope.chatDir) {
			const escapeReason = bashChatEscapeReason(command, scope);
			if (escapeReason) return { kind: "deny", reason: escapeReason };
		} else if (scope.standalone) {
			const protectedReason = bashStandaloneProtectedReason(command);
			if (protectedReason) return { kind: "deny", reason: protectedReason };
		}
		return allowedByPrefix(command, grants.bashAllow) ? { kind: "allow" } : { kind: "ask-bash", command };
	}
	const target = realExisting(sandboxTarget(tool, input, scope)!);
	if (scope.standalone) {
		if (access === "write" && isStandaloneProtectedPath(scope.cwd, target)) {
			return { kind: "deny", reason: harnessManagedDenyReason(scope.cwd, tool as NativeToolName, target) };
		}
		if (access === "read" && isStandaloneProtectedPath(scope.cwd, target)) {
			return {
				kind: "deny",
				reason: en
					? `${display(scope.cwd, target)} is managed internally by Liyuan and cannot be inspected directly.`
					: `${display(scope.cwd, target)} 属于梨园内部托管目录，不允许直接查阅。`,
			};
		}
		const within = (roots: string[]) => roots.some((r) => insidePath(r, target));
		if (within(scope.roots)) return { kind: "allow" };
		if (access === "read" && within(scope.readRoots)) return { kind: "allow" };
		if (within(grants.dirs)) return { kind: "allow" };
		return { kind: "ask", tool: tool as NativeToolName, target, unit: grantUnit(scope.cwd, target) };
	}
	if (!scope.isV3Workspace) {
		if (isOtherChatPath(scope.cardDir, scope.chatDir, target)) {
			return {
				kind: "deny",
				reason: en
					? `${display(scope.cwd, target)} belongs to another project and cannot be accessed from the current project.`
					: `${display(scope.cwd, target)} 属于其他独立项目，当前项目无权访问。`,
			};
		}
		if (isLegacyCardMemoryPath(scope.cardDir, target)) {
			const hint = scope.chatDir ? display(scope.cwd, join(scope.chatDir, CHAT_DOCS_MEMORY_DIR)) : (en ? "the current project's 记忆/ directory" : "当前项目的 记忆/ 目录");
			return {
				kind: "deny",
				reason: en
					? `${display(scope.cwd, target)} is a deprecated card-level memory directory; access the current project's memory and outline assets under ${hint}.`
					: `${display(scope.cwd, target)} 是已废除的旧版卡级记忆目录；当前项目的记忆与大纲资产请访问 ${hint}。`,
			};
		}
		if (access === "write" && basename(target).toLowerCase() === "agents.md") {
			return {
				kind: "deny",
				reason: en
					? `${display(scope.cwd, target)} is a read-only handbook generated from the character card and cannot be edited directly with ${tool}; use card_edit / card_structure / card_apply to edit the card.`
					: `${display(scope.cwd, target)} 是梨园根据角色卡自动生成的只读档案，原生 ${tool} 不能直接修改；修改角色卡请使用 card_edit / card_structure / card_apply 工具。`,
			};
		}
	}
	if (access === "write" && (harnessManagedPath(scope.cardDir, target) || isStandaloneProtectedPath(scope.cwd, target))) {
		return { kind: "deny", reason: harnessManagedDenyReason(scope.cwd, tool as NativeToolName, target) };
	}
	if (scope.isV3Workspace && access === "read" && (harnessManagedPath(scope.cardDir, target) || isStandaloneProtectedPath(scope.cwd, target))) {
		return {
			kind: "deny",
			reason: en
				? `${display(scope.cwd, target)} is managed internally by Liyuan and cannot be inspected directly.`
				: `${display(scope.cwd, target)} 属于梨园内部托管目录，不允许直接查阅。`,
		};
	}
	const within = (roots: string[]) => roots.some((r) => insidePath(r, target));
	if (within(scope.roots)) return { kind: "allow" };
	if (access === "read" && within(scope.readRoots)) return { kind: "allow" };
	if (within(grants.dirs)) return { kind: "allow" };
	if (access === "write" && scope.chatDir && !scope.isV3Workspace) {
		return {
			kind: "deny",
			reason: en
				? `${display(scope.cwd, target)} is outside the current project asset directory; native ${tool} is restricted to ${display(scope.cwd, scope.chatDir)}. Use dedicated tools like card_edit / card_structure / card_apply to edit character cards, greetings, lorebooks, or scripts.`
				: `${display(scope.cwd, target)} 位于当前项目资产目录之外，原生 ${tool} 仅限在当前项目资产目录（${display(scope.cwd, scope.chatDir)}）内使用；修改角色卡、开场白、世界书或脚本请使用 card_edit / card_structure / card_apply 等专用工具。`,
		};
	}
	return { kind: "ask", tool: tool as NativeToolName, target, unit: grantUnit(scope.cwd, target) };
}

const requestedLimitOf = new WeakMap<Record<string, unknown>, number>();

/**
 * 若 find / grep 的搜索根覆盖了卡级 `对话/` 目录，预先放宽底层 fd/rg 的截断上限，
 * 避免被同卡其他子项目的大量命中提前占满配额，再由结果过滤器按原定上限截断。
 */
function boostRecursiveLimitIfNeeded(tool: string, input: Record<string, unknown>, scope: SandboxScope): void {
	if ((tool !== "find" && tool !== "grep") || !scope.cardDir) return;
	const target = sandboxTarget(tool, input, scope);
	if (!target) return;
	const targetAbs = realExisting(target);
	if (!ALL_CHATS_DIRS.some((d) => insidePath(targetAbs, realExisting(join(scope.cardDir!, d))))) return;
	const defaultLimit = tool === "find" ? 1000 : 100;
	const orig = typeof input.limit === "number" && input.limit > 0 ? input.limit : defaultLimit;
	requestedLimitOf.set(input, orig);
	if (orig < 5000) input.limit = 5000;
}

/**
 * 过滤 ls / find / grep 工具输出中落在其他独立子项目（`对话/<其他项目>`）、`对话/` 根入口
 * 或已废除的卡根 `记忆/` 下的结果行，防止从卡根目录递归搜索穿透项目隔离。
 */
export function filterSandboxResultText(
	tool: string,
	input: Record<string, unknown>,
	text: string,
	scope: SandboxScope,
): string {
	if (scope.turboMode) return text;
	if (tool !== "ls" && tool !== "find" && tool !== "grep") return text;
	if (!scope.cardDir && !scope.standalone) return text;
	const searchBase = sandboxTarget(tool, input, scope);
	if (!searchBase) return text;
	const baseAbs = realExisting(searchBase);
	const isForbidden = (relPath: string): boolean => {
		const cleaned = relPath.trim().replace(/[\\/]+$/, "");
		if (!cleaned) return false;
		const candidate = realExisting(resolve(baseAbs, cleaned));
		if (scope.standalone) {
			return isStandaloneProtectedPath(scope.cwd, candidate);
		}
		if (isOtherChatPath(scope.cardDir, scope.chatDir, candidate) || isLegacyCardMemoryPath(scope.cardDir, candidate)) {
			return true;
		}
		if (harnessManagedPath(scope.cardDir, candidate)) {
			return true;
		}
		return false;
	};

	const cap = requestedLimitOf.get(input) ?? (typeof input.limit === "number" && input.limit > 0 ? input.limit : tool === "find" ? 1000 : 100);
	const lines = text.split("\n");
	const kept: string[] = [];
	let keptItems = 0;

	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) {
			if (kept.length > 0 && kept[kept.length - 1] !== "") kept.push("");
			continue;
		}
		if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
			continue;
		}
		if (tool === "ls" || tool === "find") {
			if (trimmed === "(empty directory)" || trimmed === "No files found matching pattern") continue;
			// ls 对普通文件附带 ` (1.2KB)` 大小后缀，过滤路径前剥离后缀避免误放行或误拦
			const entryName = tool === "ls" ? trimmed.replace(/\s+\([^()]+\)$/, "") : trimmed;
			if (isForbidden(entryName)) continue;
			if (keptItems >= cap) continue;
			kept.push(line);
			keptItems += 1;
		} else if (tool === "grep") {
			if (trimmed === "No matches found") continue;
			if (trimmed === "--") {
				if (kept.length > 0 && kept[kept.length - 1] !== "--") kept.push(line);
				continue;
			}
			const m = /^(.+?)(?::\d+:|-\d+-)\s/.exec(line);
			if (m && isForbidden(m[1]!)) continue;
			const isMatchLine = /^.+?:\d+:\s/.test(line);
			if (isMatchLine && keptItems >= cap) continue;
			kept.push(line);
			if (isMatchLine) keptItems += 1;
		}
	}

	while (kept.length > 0 && (kept[kept.length - 1] === "" || kept[kept.length - 1] === "--")) {
		kept.pop();
	}
	if (keptItems === 0) {
		if (tool === "ls") return "(empty directory)";
		if (tool === "find") return "No files found matching pattern";
		if (tool === "grep") return "No matches found";
	}
	return kept.join("\n");
}

export function filterSandboxToolContent<T extends { type: string; text?: string }>(
	tool: string,
	input: Record<string, unknown>,
	content: T[],
	scope: SandboxScope,
): T[] | undefined {
	if (tool !== "ls" && tool !== "find" && tool !== "grep") return undefined;
	let changed = false;
	const next = content.map((part) => {
		if (part?.type !== "text" || typeof part.text !== "string") return part;
		const filtered = filterSandboxResultText(tool, input, part.text, scope);
		if (filtered !== part.text) {
			changed = true;
			return { ...part, text: filtered };
		}
		return part;
	});
	return changed ? next : undefined;
}

// ---------- 授权数据 ----------

export function sandboxGrantsFromBranch(branch: ConversationEntry[]): SandboxGrants {
	const dirs: string[] = [];
	const bashAllow: string[] = [];
	for (const e of branch) {
		if (e.type !== "custom" || e.customType !== SANDBOX_GRANT_TYPE) continue;
		const d = e.data as { dir?: unknown; bashPrefix?: unknown; bashPrefixes?: unknown } | undefined;
		if (typeof d?.dir === "string") dirs.push(d.dir);
		if (typeof d?.bashPrefix === "string") {
			const norm = normalizeCommand(d.bashPrefix);
			if (norm && !bashAllow.includes(norm)) bashAllow.push(norm);
		}
		if (Array.isArray(d?.bashPrefixes)) {
			for (const raw of d.bashPrefixes) {
				if (typeof raw !== "string") continue;
				const norm = normalizeCommand(raw);
				if (norm && !bashAllow.includes(norm)) bashAllow.push(norm);
			}
		}
	}
	// 旧条目的 `{ bash: true }` 读时忽略（收缩，不迁移）：一个布尔＝整机永久放行，正是要撤掉的那档
	return { dirs, bashAllow };
}

/** 落盘形态：工程根内存相对路径（正斜杠，跨机可读），根外存绝对路径 */
function storedPath(cwd: string, abs: string): string {
	const root = realExisting(cwd);
	return insidePath(root, abs) ? relative(root, abs).split(sep).join("/") || "." : abs;
}

export function permanentGrants(cwd: string, cardDir: string | undefined): SandboxGrants {
	if (!cardDir) return { dirs: [], bashAllow: [] };
	if (isV3WorkspaceDir(cardDir)) {
		const meta = readWorkspaceMeta(cardDir);
		return {
			dirs: (meta?.sandboxAllow ?? []).map((p) => realExisting(resolve(cwd, p))),
			bashAllow: (meta?.sandboxBashAllow ?? []).map(normalizeCommand).filter(Boolean),
		};
	}
	const c = loadCardConfig(cardDir);
	return {
		dirs: (c.sandboxAllow ?? []).map((p) => realExisting(resolve(cwd, p))),
		bashAllow: (c.sandboxBashAllow ?? []).map(normalizeCommand).filter(Boolean),
	};
}

export function addPermanentGrant(cwd: string, cardDir: string, grant: SandboxGrant): void {
	const addBashPrefixes = (existing: string[], incoming: string[]): string[] | null => {
		const next = [...existing];
		let changed = false;
		for (const raw of incoming) {
			const prefix = normalizeCommand(raw);
			if (!prefix || next.includes(prefix)) continue;
			next.push(prefix);
			changed = true;
		}
		return changed ? next : null;
	};
	if (isV3WorkspaceDir(cardDir)) {
		const meta = readWorkspaceMeta(cardDir);
		if (!meta) return;
		if ("bashPrefix" in grant || "bashPrefixes" in grant) {
			const incoming = "bashPrefixes" in grant ? grant.bashPrefixes : [grant.bashPrefix];
			const next = addBashPrefixes(meta.sandboxBashAllow ?? [], incoming);
			if (next) writeWorkspaceMeta(cardDir, { ...meta, sandboxBashAllow: next });
			return;
		}
		const list = meta.sandboxAllow ?? [];
		const stored = storedPath(cwd, grant.dir);
		if (!list.includes(stored)) writeWorkspaceMeta(cardDir, { ...meta, sandboxAllow: [...list, stored] });
		return;
	}
	if ("bashPrefix" in grant || "bashPrefixes" in grant) {
		const incoming = "bashPrefixes" in grant ? grant.bashPrefixes : [grant.bashPrefix];
		const next = addBashPrefixes(loadCardConfig(cardDir).sandboxBashAllow ?? [], incoming);
		if (next) saveCardConfig(cardDir, { sandboxBashAllow: next });
		return;
	}
	const list = loadCardConfig(cardDir).sandboxAllow ?? [];
	const stored = storedPath(cwd, grant.dir);
	if (!list.includes(stored)) saveCardConfig(cardDir, { sandboxAllow: [...list, stored] });
}

// ---------- 申请 ----------

type AskAction = "once" | "session" | "always" | "deny";
interface AskCard {
	question: string;
	options: Array<{ label: string; action: AskAction }>;
	/** 被拒时回给模型的回执 */
	denied: string;
	grant: SandboxGrant;
}

const display = (cwd: string, p: string): string => {
	const root = realExisting(cwd);
	return insidePath(root, p) ? relative(root, p) || "." : p;
};

export function describeAsk(
	v: Exclude<SandboxVerdict, { kind: "allow" } | { kind: "deny" }>,
	scope: SandboxScope,
	grants?: SandboxGrants,
): AskCard {
	const en = getUiLocale() === "en";
	const always = scope.cardDir !== undefined;
	if (v.kind === "ask-bash") {
		const missing = missingCommandPrefixes(v.command, grants?.bashAllow ?? []);
		const prefixes = missing.length > 0 ? missing : missingCommandPrefixes(v.command);
		const joined = prefixes.join(en ? ", " : "、");
		const grant: SandboxGrant =
			prefixes.length > 1 ? { bashPrefixes: prefixes } : { bashPrefix: prefixes[0] ?? "" };
		return {
			question: en
				? `Request to run command (${scope.standalone ? "bash outside scratch workspace" : "bash is not restricted to the card folder"}):\n${v.command}`
				: `请求执行命令（${scope.standalone ? "独立会话 bash 命令需审批" : "bash 不受卡目录限制"}）：\n${v.command}`,
			options: [
				{ label: en ? "Allow once" : "允许一次", action: "once" },
				...(scope.standalone && prefixes.length > 0
					? [{ label: en ? `Allow "${joined}" for this session` : `本会话不再问「${joined}」`, action: "session" as const }]
					: []),
				...(always && prefixes.length > 0
					? [{ label: en ? `Always allow "${joined}" (this card)` : `以后不再问「${joined}」（本卡）`, action: "always" as const }]
					: []),
				{ label: en ? "Deny" : "拒绝", action: "deny" },
			],
			denied: en ? "User declined to run this command." : "用户拒绝执行该命令。",
			grant,
		};
	}
	const root = realExisting(scope.cwd);
	const unitText = v.unit === root
		? (en ? "entire project root (including other cards)" : "整个工程根（含其他卡）")
		: v.unit === realExisting(cardsRoot(scope.cwd))
			? (en ? "entire card library (including other cards)" : "整个卡库（含其他卡）")
			: display(scope.cwd, v.unit);
	const verb = (en ? TOOL_VERB_EN : TOOL_VERB)[v.tool];
	const target = display(scope.cwd, v.target);
	return {
		question: en ? `Request to ${verb}: ${target}\nScope: ${unitText}` : `请求${verb}：${target}\n范围：${unitText}`,
		options: [
			{ label: en ? "Allow once" : "允许一次", action: "once" },
			{ label: en ? "Allow for this session" : "本会话允许", action: "session" },
			...(always ? [{ label: en ? "Always allow (this card)" : "永久允许（本卡）", action: "always" as const }] : []),
			{ label: en ? "Deny" : "拒绝", action: "deny" },
		],
		denied: en ? `User declined to ${verb}: ${target}.` : `用户拒绝了本次${verb}：${target}。`,
		grant: { dir: v.unit },
	};
}

interface SandboxGateDeps {
	cwd: string;
	config: { card: string; workspace?: string; lorebook?: string; lorebooks?: string[]; turboMode?: boolean };
	chatDir?: string;
	/** 无工作区独立会话模式 */
	standalone?: boolean;
	sessionGrants: () => SandboxGrants;
	rememberSession: (grant: SandboxGrant) => void;
	/** 宿主的选择卡；缺省＝无法询问 ⇒ 卡外一律拒绝 */
	ask?: (question: string, options: string[]) => Promise<string | undefined>;
	/** 用户在选择卡上按了停止 */
	onStop: () => void;
	log?: (line: string) => void;
}

function applySandboxExecutionTarget(tool: string, input: Record<string, unknown>, scope: SandboxScope): void {
	const access = NATIVE_TOOL_ACCESS[tool as NativeToolName];
	if (!access) return;
	if (access === "bash") {
		const targetDir = scope.chatDir ?? (scope.standalone ? scope.scratchDir : undefined);
		if (targetDir && existsSync(targetDir) && typeof input.command === "string" && input.command.trim()) {
			const cdDir = targetDir.replace(/\\/g, "/").replace(/'/g, "'\\''");
			const prefix = `cd '${cdDir}'\n`;
			if (!input.command.startsWith(prefix)) {
				input.command = `${prefix}${input.command}`;
			}
		}
		return;
	}
	if (scope.chatDir || scope.standalone) {
		const target = sandboxTarget(tool, input, scope);
		if (target) input.path = target;
	}
	boostRecursiveLimitIfNeeded(tool, input, scope);
}

/**
 * 一拍一个门：允许集按当前卡算一次，授权每次现读（本会话的在树上、永久的在 卡.json）。
 * 返回拦截理由（作为工具回执回给模型）；undefined ＝ 放行。
 */
export function createSandboxGate(deps: SandboxGateDeps): (tool: string, input: Record<string, unknown>) => Promise<string | undefined> {
	let scope: SandboxScope | undefined;
	return async (tool, input) => {
		if (!(tool in NATIVE_TOOL_ACCESS)) return undefined;
		scope ??= sandboxScope(
			deps.cwd,
			deps.config,
			deps.chatDir,
			deps.standalone ? { standalone: true } : undefined,
		);
		const session = deps.sessionGrants();
		const perm = permanentGrants(deps.cwd, scope.cardDir);
		const mergedGrants: SandboxGrants = {
			dirs: [...session.dirs, ...perm.dirs],
			bashAllow: [...session.bashAllow, ...perm.bashAllow],
		};
		const v = sandboxVerdict(tool, input, scope, mergedGrants);
		if (v.kind === "allow") {
			applySandboxExecutionTarget(tool, input, scope);
			return undefined;
		}
		if (v.kind === "deny") {
			deps.log?.(`${tool} ${display(scope.cwd, sandboxTarget(tool, input, scope) ?? "")} → deny`);
			return v.reason;
		}
		const en = getUiLocale() === "en";
		const card = describeAsk(v, scope, mergedGrants);
		if (!deps.ask) {
			return en
				? `${card.denied} Access outside the card folder requires user approval, which cannot be requested in this environment.`
				: `${card.denied}卡目录之外的访问需要用户批准，当前环境无法询问。`;
		}
		const rawAnswer = (await deps.ask(card.question, card.options.map((o) => o.label))) as
			| string
			| { stop?: boolean; value?: string }
			| undefined;
		const answer =
			typeof rawAnswer === "string"
				? rawAnswer
				: rawAnswer && typeof rawAnswer === "object"
					? rawAnswer.stop
						? undefined
						: typeof rawAnswer.value === "string"
							? rawAnswer.value
							: undefined
					: undefined;
		const action = card.options.find((o) => o.label === answer)?.action ?? (answer === undefined ? "stop" : "deny");
		deps.log?.(`${tool} ${v.kind === "ask-bash" ? v.command : display(scope.cwd, v.target)} → ${action}`);
		if (action === "stop") {
			deps.onStop();
			return en ? "Stopped by user." : "用户已停止。";
		}
		if (action === "deny") return card.denied;
		if (action === "session") deps.rememberSession(card.grant);
		if (action === "always" && scope.cardDir) addPermanentGrant(deps.cwd, scope.cardDir, card.grant);
		applySandboxExecutionTarget(tool, input, scope);
		return undefined;
	};
}
