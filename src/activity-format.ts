/**
 * 工具过程条文案：把 tool 名 + 参数压成用户可读的「台侧步骤」一句。
 * 目标是 RP agent 化——像导演笔记，而不是 JSON / 运维日志。
 */

import { askSummaryTitle, normalizeAskInput } from "./ask-choice.ts";
import { getUiLocale, t } from "./i18n/index.ts";

function str(v: unknown): string {
	if (typeof v === "string") return v.trim();
	if (typeof v === "number" || typeof v === "boolean") return String(v);
	return "";
}

function clip(s: string, max: number): string {
	const t = s.replace(/\s+/g, " ").trim();
	if (!t) return "";
	return t.length > max ? `${t.slice(0, max)}…` : t;
}

function firstLine(s: string, max = 80): string {
	const line = s.split(/\r?\n/).map((x) => x.trim()).find(Boolean) ?? "";
	return clip(line, max);
}

/** 是否像原始 JSON 参数（前端应隐藏或降级展示） */
export function looksLikeRawArgs(detail: string): boolean {
	const t = detail.trim();
	if (!t) return false;
	if ((t.startsWith("{") || t.startsWith("[")) && /"\w+"\s*:/.test(t)) return true;
	return false;
}

/**
 * tool_start → 过程条 detail。
 * 空串表示没有值得展示的摘要（前端只显示工具中文名）。
 */
export function formatToolStartDetail(toolName: string, args: unknown): string {
	const name = (toolName ?? "").trim();
	if (!args || typeof args !== "object" || Array.isArray(args)) return "";
	const a = args as Record<string, unknown>;

	switch (name) {
		case "lorebook_search": {
			const q = str(a.query) || str(a.q) || str(a.keyword) || str(a.keywords);
			return q ? t("检索设定：{q}", { q: clip(q, 60) }) : t("检索世界书");
		}
		case "lorebook_read": {
			const id = str(a.comment) || str(a.title) || str(a.name) || str(a.id) || str(a.entry);
			return id ? t("查阅设定「{name}」", { name: clip(id, 48) }) : t("查阅世界书条目");
		}
		case "lorebook_list":
			return t("浏览世界书目录");
		case "lorebook_write": {
			const title = str(a.comment) || str(a.title) || str(a.name) || str(a.key);
			const body = str(a.content) || str(a.text) || str(a.entry);
			if (title && body) return t("写入设定「{title}」：{body}", { title: clip(title, 40), body: firstLine(body, 50) });
			if (title) return t("写入设定「{title}」", { title: clip(title, 48) });
			if (body) return t("写入新设定：{body}", { body: firstLine(body, 60) });
			return t("写入补充设定");
		}
		case "world_state_get":
			return t("核对当前账本事实");
		case "world_state_update": {
			const patch = a.patch ?? a.updates ?? a.state ?? a.changes;
			if (patch && typeof patch === "object") {
				const keys = Object.keys(patch as object).slice(0, 4);
				if (keys.length) return t("记账：{keys}{more}", { keys: keys.join(t("、")), more: Object.keys(patch as object).length > 4 ? "…" : "" });
			}
			const summary = str(a.summary) || str(a.note) || str(a.reason);
			return summary ? t("记账：{summary}", { summary: clip(summary, 60) }) : t("更新世界状态账本");
		}
		case "update_plan": {
			const rawSteps = Array.isArray(a.steps) ? a.steps : Array.isArray(a.plan) ? a.plan : [];
			const total = rawSteps.length;
			const done = rawSteps.filter(
				(s) => s && typeof s === "object" && ((s as { status?: unknown }).status === "done" || (s as { status?: unknown }).status === "completed"),
			).length;
			return total > 0 ? t("更新任务清单（{done}/{total}）", { done, total }) : t("更新任务清单");
		}
		case "ask_director":
		case "ask": {
			const req = normalizeAskInput(a, "");
			const summary = askSummaryTitle(req, getUiLocale() === "en") || str(a.title) || str(a.prompt);
			return summary ? clip(summary, 100) : t("请用户定夺");
		}
		case "panel_write": {
			const n = str(a.name) || str(a.title) || str(a.id);
			const kind = str(a.kind);
			if (n && kind) return t("更新面板「{name}」（{kind}）", { name: clip(n, 32), kind });
			if (n) return t("更新面板「{name}」", { name: clip(n, 40) });
			return t("更新侧栏面板");
		}
		case "panel_read": {
			const n = str(a.name) || str(a.title) || str(a.id);
			return n ? t("查看面板「{name}」", { name: clip(n, 40) }) : t("查看侧栏面板");
		}
		case "panel_close": {
			const n = str(a.name) || str(a.title) || str(a.id);
			return n ? t("收起面板「{name}」", { name: clip(n, 40) }) : t("收起面板");
		}
		case "show_image":
		case "show_audio":
		case "show_video": {
			const cap = str(a.caption) || str(a.title);
			const kind = name === "show_image" ? t("插图") : name === "show_audio" ? t("音频") : t("视频");
			return cap ? t("展示{kind}：{cap}", { kind, cap: clip(cap, 48) }) : t("展示{kind}", { kind });
		}
		case "show_html": {
			const cap = str(a.caption) || str(a.title);
			return cap ? t("嵌入界面：{cap}", { cap: clip(cap, 48) }) : t("嵌入 HTML 界面");
		}
		case "tts": {
			const text = str(a.text) || str(a.content);
			return text ? t("配音：{text}", { text: firstLine(text, 48) }) : t("合成语音");
		}
		case "read": {
			const p = str(a.path) || str(a.file) || str(a.target);
			return p ? t("查阅 {path}", { path: clip(p, 56) }) : t("读取文件");
		}
		case "story_compose": {
			const p = str(a.path);
			const docs = Array.isArray(a.include_files) ? a.include_files.length : 0;
			if (p && docs > 0) return t("脱壳执笔 {path}（附 {count} 份参考）", { path: clip(p, 44), count: docs });
			return p ? t("脱壳执笔 {path}", { path: clip(p, 52) }) : t("脱壳执笔章节正文");
		}
		case "stage_perform": {
			const docs = Array.isArray(a.include_files) ? a.include_files.length : 0;
			if (docs > 0) return t("台前脱壳演出（附 {count} 份推演与设定）", { count: docs });
			return t("台前脱壳演出本拍正文");
		}
		case "write":
		case "edit": {
			const p = str(a.path) || str(a.file) || str(a.target);
			if (name === "edit") return p ? t("改写 {path}", { path: clip(p, 56) }) : t("改写文件");
			return p ? t("写入 {path}", { path: clip(p, 56) }) : t("写入文件");
		}
		case "bash": {
			const cmd = str(a.command) || str(a.cmd);
			return cmd ? t("执行：{cmd}", { cmd: clip(cmd, 56) }) : t("执行命令");
		}
		case "grep": {
			const q = str(a.pattern) || str(a.query);
			return q ? t("在文件中搜：{q}", { q: clip(q, 48) }) : t("检索文件内容");
		}
		case "find":
		case "ls": {
			const p = str(a.path) || str(a.directory) || str(a.dir);
			return p ? t("浏览 {path}", { path: clip(p, 56) }) : name === "ls" ? t("列目录") : t("查找文件");
		}
		case "json_query": {
			const p = str(a.path);
			const act = str(a.action).toLowerCase();
			const q = str(a.query);
			if (act === "search" && q) {
				return p ? t("在 {path} 中搜：{q}", { path: clip(p, 40), q: clip(q, 32) }) : t("检索 JSON：{q}", { q: clip(q, 48) });
			}
			if (act === "inspect") return p ? t("查看结构 {path}", { path: clip(p, 48) }) : t("查看 JSON 结构");
			if (act === "compile_preset") return p ? t("编译查阅预设 {path}", { path: clip(p, 48) }) : t("编译查阅预设");
			if (act === "slice") return p ? t("翻阅 {path}", { path: clip(p, 52) }) : t("翻阅 JSON 记录");
			return p ? t("查阅 {path}", { path: clip(p, 56) }) : t("查阅 JSON");
		}
		case "skill_read": {
			const n = str(a.name) || str(a.skill) || str(a.id);
			return n ? t("查阅技能「{name}」", { name: clip(n, 48) }) : t("查阅技能说明");
		}
		case "project_control": {
			const act = str(a.action).toLowerCase();
			if (act === "discover") {
				const q = str(a.group) || str(a.query);
				return q ? t("检索项目控制接口：{q}", { q: clip(q, 48) }) : t("检索项目控制接口");
			}
			const method = str(a.method).toUpperCase();
			const p = str(a.path);
			if (method && p) return t("控制请求：{method} {path}", { method, path: clip(p, 48) });
			return p ? t("控制请求：{path}", { path: clip(p, 52) }) : t("调用项目控制");
		}
		case "memory_search": {
			const q = str(a.query) || str(a.q);
			return q ? t("回溯记忆：{q}", { q: clip(q, 56) }) : t("检索剧情记忆");
		}
		case "memory_read": {
			const id = str(a.id) || str(a.path) || str(a.topic);
			return id ? t("查阅记忆「{id}」", { id: clip(id, 48) }) : t("查阅记忆条目");
		}
		case "memory_write":
		case "memory_update": {
			const note = str(a.title) || str(a.summary) || str(a.content) || str(a.text);
			return note ? t("记录记忆：{note}", { note: firstLine(note, 52) }) : t("更新剧情记忆");
		}
		case "memory_delete": {
			const id = str(a.id) || str(a.path);
			return id ? t("删除记忆「{id}」", { id: clip(id, 48) }) : t("删除记忆条目");
		}
		case "draft_write":
			return t("起草本拍正文");
		case "draft_append":
			return t("续写本拍正文");
		case "draft_edit":
			return t("定点润色本拍稿件");
		case "draft_search": {
			const q = str(a.query) || str(a.pattern);
			return q ? t("稿内检索：{q}", { q: clip(q, 48) }) : t("检索本拍稿件");
		}
		case "draft_seal":
			return t("封笔定稿");
		case "previous_draft_read":
			return t("回看上一拍稿件");
		case "previous_draft_edit":
			return t("修订上一拍稿件");
		case "card_preview":
			return t("预览角色卡渲染效果");
		case "screenshot": {
			const f = str(a.file) || str(a.target);
			return f ? t("截取画面：{target}", { target: clip(f, 44) }) : t("截取当前画面");
		}
		default: {
			// 通用：按语义意图字段优先级提取人话详情，避免整包 JSON
			for (const key of [
				"description",
				"title",
				"summary",
				"reason",
				"objective",
				"task",
				"query",
				"q",
				"pattern",
				"question",
				"prompt",
				"message",
				"file_path",
				"path",
				"url",
				"command",
				"cmd",
				"name",
				"action",
			]) {
				const v = str(a[key]);
				if (v) return clip(v, 80);
			}
			return "";
		}
	}
}

/** 统一精简工具返回结果摘要（流式态与落盘态同源复用） */
export function summarizeToolResultDetail(resultOrText: unknown, maxLen = 200): string {
	let raw = "";
	if (typeof resultOrText === "string") {
		raw = resultOrText;
	} else if (resultOrText && typeof resultOrText === "object") {
		const parts = (resultOrText as { content?: Array<{ type?: string; text?: string }> }).content;
		if (Array.isArray(parts)) {
			raw = parts
				.filter((p) => p?.type === "text" && typeof p.text === "string")
				.map((p) => p.text ?? "")
				.join("\n");
		}
	}
	const compact = raw.replace(/\s+/g, " ").trim();
	if (!compact) return "";
	return compact.length > maxLen ? `${compact.slice(0, maxLen)}…` : compact;
}

/** 通用工具语义类别（与前端过程组标题归并规则一一对应） */
export type ToolActivityCategory =
	| "read"
	| "search"
	| "write"
	| "edit"
	| "commands"
	| "control"
	| "media"
	| "questions"
	| "tools";

export function classifyToolActivity(toolName: string): ToolActivityCategory {
	const name = (toolName ?? "").trim().toLowerCase();
	if (!name) return "tools";
	if (
		name === "read" ||
		name === "ls" ||
		name === "find" ||
		name === "skill_read" ||
		name === "lorebook_read" ||
		name === "lorebook_list" ||
		name === "memory_read" ||
		name === "world_state_get" ||
		name === "panel_read" ||
		name === "previous_draft_read" ||
		name === "json_query"
	) {
		return "read";
	}
	if (
		name === "grep" ||
		name === "glob" ||
		name === "lorebook_search" ||
		name === "memory_search" ||
		name === "draft_search" ||
		name.includes("search")
	) {
		return "search";
	}
	if (
		name === "write" ||
		name === "story_compose" ||
		name === "stage_perform" ||
		name === "draft_write" ||
		name === "draft_append" ||
		name === "draft_seal" ||
		name === "lorebook_write" ||
		name === "memory_write" ||
		name === "panel_write"
	) {
		return "write";
	}
	if (
		name === "edit" ||
		name === "draft_edit" ||
		name === "previous_draft_edit" ||
		name === "memory_update" ||
		name === "memory_delete" ||
		name === "world_state_update" ||
		name === "panel_close"
	) {
		return "edit";
	}
	if (name === "bash" || name === "pwsh" || name === "exec_command") return "commands";
	if (name === "project_control") return "control";
	if (
		name === "show_image" ||
		name === "show_audio" ||
		name === "show_video" ||
		name === "show_html" ||
		name === "tts" ||
		name === "screenshot" ||
		name === "card_preview"
	) {
		return "media";
	}
	if (name === "ask" || name === "ask_director") return "questions";
	return "tools";
}

/**
 * 从任意 args 生成 detail；失败时回退到旧 JSON 截断（尽量不用）。
 */
export function toolStartDetail(toolName: string, args: unknown, maxJsonFallback = 100): string {
	const human = formatToolStartDetail(toolName, args);
	if (human) return human;
	if (args === undefined || args === null) return "";
	try {
		const raw = JSON.stringify(args);
		if (!raw || raw === "{}" || raw === "[]") return "";
		// 仍返回空：宁可只显示中文工具名，也不要在 UI 上甩 JSON
		if (raw.length > maxJsonFallback) return "";
		if (looksLikeRawArgs(raw)) return "";
		return raw;
	} catch {
		return "";
	}
}

/** 过程条里可展开成 diff 的文件改动（agent/工作模式的原生 edit / write）：直接给原文，不给摘要——像 coding agent 的回显 */
export interface ActivityFileChange {
	path: string;
	/** edit：逐处 old/new */
	edits?: Array<{ old: string; new: string }>;
	/** write：整文件内容 */
	content?: string;
}

export function fileChangeOf(toolName: string, args: unknown): ActivityFileChange | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const a = args as Record<string, unknown>;
	const path = typeof a.path === "string" ? a.path : "";
	if (!path) return undefined;
	if (toolName === "edit" && Array.isArray(a.edits)) {
		const edits = a.edits
			.filter((e): e is { oldText: string; newText: string } => !!e && typeof (e as { oldText?: unknown }).oldText === "string" && typeof (e as { newText?: unknown }).newText === "string")
			.map((e) => ({ old: e.oldText, new: e.newText }));
		return edits.length ? { path, edits } : undefined;
	}
	if (toolName === "write" && typeof a.content === "string") return { path, content: a.content };
	return undefined;
}

/** 流式组装工具参数期间的实时活动条文案（只推实时状态，不写入持久化时间线） */
export function formatToolStreamProgressDetail(toolName: string, chars: number): string {
	const name = (toolName || "tool").trim();
	if (chars <= 0) {
		return t("正在组装「{name}」参数…", { name });
	}
	const size = chars >= 1000 ? `${(chars / 1000).toFixed(1)}k` : `${chars}`;
	return t("正在组装「{name}」参数（{size}）…", { name, size });
}
