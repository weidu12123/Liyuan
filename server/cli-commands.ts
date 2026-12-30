/**
 * 梨园全量 CLI 一等命令面（全部通过 `dispatchInProcessApi` 复用 REST/宿主单一真源）。
 *
 * CLI 与 Web 共享 `handlePrompt`，在此层处理：
 * - 状态与帮助：`/status`、`/help`、`/api`
 * - 工作区与模式：`/workspace`（增补 list/info/switch/create/from-card/clone/rename/delete/check/pack/meta）
 * - 引擎与配置：`/model`、`/channel`、`/auth`、`/config`、`/rules`、`/sandbox`、`/access`
 * - 资产与扩展：`/card`、`/lorebook`、`/persona`、`/story`、`/memory`、`/skill`、`/mcp`、`/backup`
 * - 写作模式对扮演专属命令的明确守卫
 */

import { localizedCommands } from "../src/commands.ts";
import { t } from "../src/i18n/index.ts";
import type { CliFrontend } from "./cli-frontend.ts";
import {
	CONTROL_API_CATALOG,
	discoverControlCatalog,
	dispatchInProcessApi,
	type ControlExtraHost,
	type InProcessApiResult,
} from "./inprocess-api.ts";
import type { RestHost } from "./rest.ts";

export interface CliCommandContext {
	cwd: string;
	mode: "roleplay" | "agent";
	isStreaming: () => boolean;
	host: RestHost;
	extra: ControlExtraHost;
	cli?: CliFrontend;
	showSecrets?: boolean;
	notify: (level: "info" | "warning" | "error", text: string) => void;
}

/** 轻量带引号分词（支持 "..." / '...'） */
function splitShellTokens(raw: string): string[] {
	const out: string[] = [];
	const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g;
	for (let m = re.exec(raw); m; m = re.exec(raw)) {
		const tok = m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2] !== undefined ? m[2].replace(/\\'/g, "'") : (m[3] ?? "");
		out.push(tok);
	}
	return out;
}

/** 解析命令行中的 JSON 或标量值 */
function parseSmartValue(raw: string): unknown {
	const s = raw.trim();
	if (s === "true") return true;
	if (s === "false") return false;
	if (s === "null") return null;
	if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
	if ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]")) || (s.startsWith('"') && s.endsWith('"'))) {
		try {
			return JSON.parse(s);
		} catch {
			return s;
		}
	}
	return s;
}

function apiErrorOf(res: InProcessApiResult): string {
	if (res.body && typeof res.body === "object" && "error" in (res.body as Record<string, unknown>)) {
		return String((res.body as Record<string, unknown>).error);
	}
	return `HTTP ${res.status}`;
}

function emitOutput(ctx: CliCommandContext, kind: string, data: unknown, humanText: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.cli?.jsonMode) {
		ctx.cli.emitEvent({ type: kind, ok: level !== "error", data });
		return;
	}
	// Web 与非 JSON 终端统一经 notify 输出（broadcast 已桥接 CLI，杜绝双份或静音）
	ctx.notify(level, humanText);
}

/**
 * 尝试处理由本模块承接的一等 CLI/控制命令。
 * 返回 `true` 表示已消费；返回 `false` 交由 `server/main.ts` 既有命令或普通发言继续处理。
 */
export async function tryHandleCliCommand(trimmed: string, ctx: CliCommandContext): Promise<boolean> {
	if (!trimmed.startsWith("/")) return false;
	const firstSpace = trimmed.search(/\s/);
	const cmd = (firstSpace > 0 ? trimmed.slice(1, firstSpace) : trimmed.slice(1)).toLowerCase();
	const rawArgs = firstSpace > 0 ? trimmed.slice(firstSpace + 1).trim() : "";

	const callApi = (method: string, path: string, body?: unknown) =>
		dispatchInProcessApi({
			method,
			path,
			...(body !== undefined ? { body } : {}),
			host: ctx.host,
			extra: ctx.extra,
			caller: "cli",
			redactSecrets: !ctx.showSecrets,
		});

	// ---- 写作模式对扮演专属命令的明确守卫 ----
	if (ctx.mode === "agent" && ["reroll", "swipe", "greeting", "editreply", "branch", "rp", "back", "lore"].includes(cmd)) {
		ctx.notify(
			"warning",
			t("「/{cmd}」仅扮演模式可用（当前为写作模式；可用 /mode roleplay 切换，或用 /history、/restore、/story 管理写作版本）", {
				cmd,
			}),
		);
		return true;
	}

	// ---- /line（双模式及独立会话通用：查看当前会话树世界线与存档） ----
	if (cmd === "line") {
		const res = await callApi("GET", "/api/worldline");
		if (!res.ok) {
			ctx.notify("error", String((res.body as { error?: unknown })?.error ?? t("读取世界线失败")));
			return true;
		}
		const view = (res.body ?? {}) as {
			lines?: Array<{ name?: string; saves?: Array<{ name?: string; id?: string }> }>;
			graph?: { nodes?: unknown[]; branchCount?: number };
		};
		const nodeCount = view.graph?.nodes?.length ?? 0;
		const branchCount = view.graph?.branchCount ?? 0;
		const saves = (view.lines ?? []).flatMap((l) =>
			(l.saves ?? []).map((s) => `  - ${s.name || s.id || "?"} (${l.name || "主线"})`), // i18n-ignore：CLI 终端输出
		);
		const lines = [
			`[line] 当前会话世界线：${nodeCount} 个节点，${branchCount} 条分支，${saves.length} 个书签存档`, // i18n-ignore：CLI 终端输出
			...saves,
		];
		emitOutput(ctx, "worldline", view, lines.join("\n"));
		return true;
	}

	// ---- /help ----
	if (cmd === "help" || cmd === "?") {
		const all = localizedCommands();
		const q = rawArgs.toLowerCase();
		const filtered = all.filter((c) => {
			if (q) return c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q);
			const m = c.mode ?? "roleplay";
			return m === "all" || m === ctx.mode;
		});
		const lines = [
			`[help] 当前模式：${ctx.mode === "agent" ? "写作模式 (agent)" : "扮演模式 (roleplay)"}（共 ${filtered.length} 条命令；/help <关键词> 可筛选，/api list 查看全量控制接口）`, // i18n-ignore：CLI 终端输出
			...filtered.map((c) => `  ${c.usage.padEnd(36)}  ${c.description}`),
			...(q
				? []
				: [
						"  /api <METHOD> <path> [json]           直调任意进程内控制端点（/api list 查看全部目录）", // i18n-ignore：CLI 终端输出
						"  /exit | /quit                         退出终端模式", // i18n-ignore：CLI 终端输出
					]),
		];
		emitOutput(ctx, "help", { mode: ctx.mode, commands: filtered }, lines.join("\n"));
		return true;
	}

	// ---- /state（直读宿主权威世界状态，避免 V3 工作区落入旧扩展闭包变量） ----
	if (cmd === "state") {
		const res = await callApi("GET", "/api/state");
		if (!res.ok) {
			emitOutput(ctx, "state", res.body, apiErrorOf(res), "error");
			return true;
		}
		const b = res.body as { state?: unknown; formatted?: string };
		emitOutput(ctx, "state", b.state ?? b, b.formatted ?? JSON.stringify(b.state ?? b, null, 2));
		return true;
	}

	// ---- /status ----
	if (cmd === "status") {
		const res = await callApi("GET", "/api/status");
		if (!res.ok) {
			emitOutput(ctx, "status", res.body, apiErrorOf(res), "error");
			return true;
		}
		const s = res.body as Record<string, unknown>;
		const isGlobal = s.sessionScope === "global";
		const ws = s.workspace as { id?: string; name?: string } | null;
		const model = s.model as { provider?: string; id?: string; thinkingLevel?: string } | null;
		const stats = s.stats as { userMessages?: number; assistantMessages?: number; contextPercent?: number | null; contextTokens?: number | null; contextWindow?: number | null } | null;
		const ctxDesc =
			stats && stats.contextPercent != null
				? `${stats.contextPercent}% (${stats.contextTokens ?? "?"}/${stats.contextWindow ?? "?"})`
				: "-";
		const lines = isGlobal
			? [
					`作用域：无工作区独立会话（Global） ｜ 草稿目录：${String(s.scratchDir ?? ".liyuan-global/workspace")}`, // i18n-ignore：CLI 终端输出
					`模式：独立会话 (agent) ｜ 会话：${String(s.sessionId ?? "").slice(0, 8)}（对话 ${stats?.userMessages ?? 0}/${stats?.assistantMessages ?? 0}）`, // i18n-ignore：CLI 终端输出
					`主模型：${model ? `${model.provider}/${model.id} (thinking=${model.thinkingLevel ?? "off"})` : "未配置"} ｜ 旁路模型：${String(s.sideModel ?? "跟随主模型")}`, // i18n-ignore：CLI 终端输出
					`上下文：${ctxDesc}`, // i18n-ignore：CLI 终端输出
				]
			: [
					`工作区：${ws ? `${ws.name ?? ws.id} (${ws.id})` : String(s.card ?? "(未装载)")}`, // i18n-ignore：CLI 终端输出
					`模式：${s.mode === "agent" ? "写作模式 (agent)" : "扮演模式 (roleplay)"} ｜ 会话：${String(s.sessionId ?? "").slice(0, 8)}（对话 ${stats?.userMessages ?? 0}/${stats?.assistantMessages ?? 0}）`, // i18n-ignore：CLI 终端输出
					`主模型：${model ? `${model.provider}/${model.id} (thinking=${model.thinkingLevel ?? "off"})` : "未配置"} ｜ 场记模型：${String(s.sideModel ?? "跟随主模型")} ｜ 执笔模型：${String(s.writerModel ?? "跟随主模型")} ｜ 演员模型：${String(s.actorModel ?? "跟随主模型")}`, // i18n-ignore：CLI 终端输出
					`正文：${Number(s.storyCount ?? 0)} 章 ｜ 写作守卫：${s.novelDelayGuard === false ? "关" : "开"} ｜ 扮演守卫：${s.rpDelayGuard === false ? "关" : "开"} ｜ 上下文：${ctxDesc}${s.directorNote ? ` ｜ 导演备注：${String(s.directorNote)}` : ""}`, // i18n-ignore：CLI 终端输出
				];
		emitOutput(ctx, "status", s, lines.join("\n"));
		return true;
	}

	// ---- /global（无工作区独立会话） ----
	if (cmd === "global") {
		const toks = splitShellTokens(rawArgs);
		const sub = (toks[0] ?? "").toLowerCase();
		if (!sub || sub === "list" || sub === "ls") {
			const res = await callApi("GET", "/api/global-sessions");
			if (!res.ok) {
				emitOutput(ctx, "global", res.body, apiErrorOf(res), "error");
				return true;
			}
			const b = res.body as {
				active?: boolean;
				scratchDir?: string;
				sessions?: Array<{ id: string; path: string; name?: string; firstMessage?: string; messageCount?: number; current?: boolean }>;
			};
			const list = b.sessions ?? [];
			const lines = [
				`[global] 无工作区独立会话（共 ${list.length} 条；当前${b.active ? "已处于独立会话" : "在工作区中"}；草稿目录：${b.scratchDir ?? ".liyuan-global/workspace"}）`, // i18n-ignore：CLI 终端输出
				...list.map((s, i) => {
					const title = s.name || s.firstMessage?.slice(0, 36) || "未命名会话"; // i18n-ignore：CLI 终端输出
					return `  ${s.current ? "*" : " "} ${i + 1}. ${title}  [${s.id.slice(0, 8)}, ${s.messageCount ?? 0} 条]`; // i18n-ignore：CLI 终端输出
				}),
				"  用法：/global new [名称] ｜ /global open [序号|id] ｜ /global rename <序号|id> <名称> ｜ /global del <序号|id>", // i18n-ignore：CLI 终端输出
			];
			emitOutput(ctx, "global", b, lines.join("\n"));
			return true;
		}
		if (sub === "new" || sub === "create") {
			const name = toks.slice(1).join(" ").trim();
			const res = await callApi("POST", "/api/global-sessions", name ? { name } : {});
			if (!res.ok) {
				emitOutput(ctx, "global", res.body, apiErrorOf(res), "error");
				return true;
			}
			const b = res.body as { sessionId?: string };
			emitOutput(ctx, "global", b, `已新建并切入独立会话 ${String(b.sessionId ?? "").slice(0, 8)}${name ? `（${name}）` : ""}`); // i18n-ignore：CLI 终端输出
			return true;
		}
		if (sub === "open" || sub === "use" || sub === "enter" || sub === "resume") {
			const target = toks[1]?.trim();
			let body: Record<string, unknown> = {};
			if (target) {
				if (/^\d+$/.test(target)) body = { index: Number(target) };
				else body = { id: target };
			}
			const res = await callApi("POST", "/api/global-sessions/open", body);
			if (!res.ok) {
				emitOutput(ctx, "global", res.body, apiErrorOf(res), "error");
				return true;
			}
			const b = res.body as { sessionId?: string; created?: boolean };
			emitOutput(ctx, "global", b, `已${b.created ? "新建并" : ""}切入独立会话 ${String(b.sessionId ?? "").slice(0, 8)}`); // i18n-ignore：CLI 终端输出
			return true;
		}
		if (sub === "rename" || sub === "del" || sub === "delete" || sub === "rm") {
			const target = toks[1]?.trim();
			if (!target) {
				ctx.notify(
					"warning",
					sub === "rename" ? t("用法：/global rename <序号|id> <新名称>") : t("用法：/global del <序号|id>"),
				);
				return true;
			}
			const listRes = await callApi("GET", "/api/global-sessions");
			if (!listRes.ok) {
				emitOutput(ctx, "global", listRes.body, apiErrorOf(listRes), "error");
				return true;
			}
			const list = ((listRes.body as { sessions?: Array<{ id: string; path: string }> }).sessions ?? []);
			const hit = /^\d+$/.test(target)
				? list[Number(target) - 1]
				: list.find((s) => s.id === target || s.id.startsWith(target));
			if (!hit) {
				emitOutput(ctx, "global", { error: "not found" }, `未找到独立会话：${target}`, "error"); // i18n-ignore：CLI 终端输出
				return true;
			}
			if (sub === "rename") {
				const newName = toks.slice(2).join(" ").trim();
				if (!newName) {
					ctx.notify("warning", t("用法：/global rename <序号|id> <新名称>"));
					return true;
				}
				const res = await callApi("POST", "/api/global-sessions/rename", { path: hit.path, name: newName });
				emitOutput(ctx, "global", res.body, res.ok ? `已重命名独立会话为「${newName}」` : apiErrorOf(res), res.ok ? "info" : "error"); // i18n-ignore：CLI 终端输出
				return true;
			}
			const res = await callApi("DELETE", `/api/global-sessions?path=${encodeURIComponent(hit.path)}`);
			emitOutput(ctx, "global", res.body, res.ok ? `已删除独立会话 ${hit.id.slice(0, 8)}` : apiErrorOf(res), res.ok ? "info" : "error"); // i18n-ignore：CLI 终端输出
			return true;
		}
		ctx.notify("warning", t("用法：/global [list | new [名称] | open [序号|id] | rename <序号|id> <名称> | del <序号|id>]"));
		return true;
	}

	// ---- /api ----
	if (cmd === "api") {
		if (!rawArgs || /^help\b|^list\b/i.test(rawArgs)) {
			const sub = rawArgs.replace(/^(?:help|list)\s*/i, "").trim();
			const entries = discoverControlCatalog(sub || undefined);
			const groups = [...new Set(CONTROL_API_CATALOG.map((e) => e.group))];
			const lines = [
				`[api] 可用控制端点 ${entries.length}/${CONTROL_API_CATALOG.length}（分组：${groups.join(", ")}；用法：/api <METHOD> <path> [json]）`, // i18n-ignore：CLI 终端输出
				...entries.map((e) => `  ${e.method.padEnd(6)} ${e.path.padEnd(42)} [${e.group}] ${e.summary}${e.params ? ` | ${e.params}` : ""}`),
			];
			emitOutput(ctx, "api_catalog", { groups, entries }, lines.join("\n"));
			return true;
		}
		const m = /^(GET|POST|PUT|PATCH|DELETE)\s+(\S+)(?:\s+([\s\S]+))?$/i.exec(rawArgs);
		if (!m) {
			ctx.notify("warning", t("用法：/api <GET|POST|PUT|DELETE> <路径> [JSON体]（输入 /api list 查看全部接口）"));
			return true;
		}
		const method = m[1]!.toUpperCase();
		const path = m[2]!;
		let body: unknown = undefined;
		if (m[3]?.trim()) {
			try {
				body = JSON.parse(m[3].trim());
			} catch (err) {
				ctx.notify("error", t("JSON 参数解析失败：{error}", { error: err instanceof Error ? err.message : String(err) }));
				return true;
			}
		}
		const res = await callApi(method, path, body);
		const text = typeof res.body === "string" ? res.body : JSON.stringify(res.body, null, 2);
		emitOutput(ctx, "api_result", { status: res.status, ok: res.ok, body: res.body }, `[api ${res.status}] ${method} ${path}\n${text}`, res.ok ? "info" : "error");
		return true;
	}

	// ---- /workspace（保留 export/import 交由 main.ts 处理，扩展全生命周期） ----
	if (cmd === "workspace" || cmd === "ws") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		if (sub === "export" || sub === "import") return false;

		const fetchWorkspaces = async () => {
			const res = await callApi("GET", "/api/workspaces");
			if (!res.ok) return { ok: false as const, error: apiErrorOf(res), list: [] as Array<{ id: string; name: string; mode?: string; storyCount?: number }>, current: null as string | null };
			const b = res.body as { workspaces?: Array<{ id: string; name: string; mode?: string; storyCount?: number }>; currentWorkspaceId?: string | null };
			return { ok: true as const, list: b.workspaces ?? [], current: b.currentWorkspaceId ?? null };
		};

		if (sub === "list" || sub === "ls") {
			const ws = await fetchWorkspaces();
			if (!ws.ok) {
				emitOutput(ctx, "workspace_list", { error: ws.error }, ws.error, "error");
				return true;
			}
			const lines = ws.list.length
				? ws.list.map((w, i) => `${w.id === ws.current ? "* " : "  "}[${i + 1}] ${w.id}  ${w.name}  [${w.mode ?? "roleplay"}]`)
				: ["[workspace] 暂无 V3 工作区（可用 /workspace create <名称> 新建）"]; // i18n-ignore：CLI 终端输出
			emitOutput(ctx, "workspace_list", ws, lines.join("\n"));
			return true;
		}
		if (sub === "info" || sub === "overview") {
			const res = await callApi("GET", "/api/workspace/overview");
			if (!res.ok) {
				emitOutput(ctx, "workspace_info", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "workspace_info", res.body, JSON.stringify(res.body, null, 2));
			return true;
		}
		if (sub === "check") {
			const res = await callApi("POST", "/api/workspace/check");
			if (!res.ok) {
				emitOutput(ctx, "workspace_check", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "workspace_check", res.body, JSON.stringify(res.body, null, 2));
			return true;
		}
		if (sub === "switch" || sub === "use" || sub === "open") {
			const targetArg = tokens.slice(1).join(" ").trim();
			if (!targetArg) {
				ctx.notify("warning", t("用法：/workspace switch <id|名称|序号>"));
				return true;
			}
			const ws = await fetchWorkspaces();
			if (!ws.ok) {
				emitOutput(ctx, "workspace_switch", { error: ws.error }, ws.error, "error");
				return true;
			}
			const idx = /^\d+$/.test(targetArg) ? Number.parseInt(targetArg, 10) - 1 : -1;
			const hit =
				idx >= 0 && idx < ws.list.length
					? ws.list[idx]
					: ws.list.find((w) => w.id === targetArg || w.name === targetArg) ??
						ws.list.find((w) => w.id.toLowerCase().includes(targetArg.toLowerCase()) || w.name.toLowerCase().includes(targetArg.toLowerCase()));
			if (!hit) {
				ctx.notify("warning", t("未找到工作区：{target}", { target: targetArg }));
				return true;
			}
			const res = await callApi("POST", "/api/workspaces/switch", { workspaceId: hit.id, switchSession: true });
			if (!res.ok) {
				emitOutput(ctx, "workspace_switch", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "workspace_switch", { workspace: hit, result: res.body }, t("已切换工作区至「{name}」（{id}）", { name: hit.name, id: hit.id }));
			return true;
		}
		if (sub === "create" || sub === "new") {
			const rest = tokens.slice(1);
			let mode: "roleplay" | "agent" = ctx.mode;
			const last = rest[rest.length - 1]?.toLowerCase();
			if (last === "agent" || last === "roleplay" || last === "write" || last === "writing" || last === "rp") {
				mode = last === "agent" || last === "write" || last === "writing" ? "agent" : "roleplay";
				rest.pop();
			}
			const name = rest.join(" ").trim();
			if (!name) {
				ctx.notify("warning", t("用法：/workspace create <名称> [roleplay|agent]"));
				return true;
			}
			const res = await callApi("POST", "/api/workspaces", { action: "blank", name, mode, switch: true });
			if (!res.ok) {
				emitOutput(ctx, "workspace_create", res.body, apiErrorOf(res), "error");
				return true;
			}
			const created = (res.body as { workspace?: { id?: string; name?: string; meta?: { name?: string } } })?.workspace;
			emitOutput(
				ctx,
				"workspace_create",
				res.body,
				t("已创建并切换至工作区「{name}」（{id}）", { name: created?.meta?.name ?? created?.name ?? name, id: created?.id ?? "" }),
			);
			return true;
		}
		if (sub === "from-card") {
			const archive = tokens[1];
			const name = tokens.slice(2).join(" ").trim() || undefined;
			if (!archive) {
				ctx.notify("warning", t("用法：/workspace from-card <原包路径或序号> [新名称]"));
				return true;
			}
			let archivePath = archive;
			if (/^\d+$/.test(archive)) {
				const lib = await callApi("GET", "/api/library/cards");
				const items = ((lib.body as { cards?: Array<{ path?: string; relPath?: string }> })?.cards ?? []) as Array<{ path?: string; relPath?: string }>;
				const pick = items[Number.parseInt(archive, 10) - 1];
				if (pick) archivePath = pick.relPath ?? pick.path ?? archive;
			}
			const res = await callApi("POST", "/api/workspaces", { action: "from-archive", archivePath, ...(name ? { name } : {}), switch: true });
			if (!res.ok) {
				emitOutput(ctx, "workspace_from_card", res.body, apiErrorOf(res), "error");
				return true;
			}
			const created = (res.body as { workspace?: { id?: string; name?: string; meta?: { name?: string } } })?.workspace;
			emitOutput(ctx, "workspace_from_card", res.body, t("已从角色卡解包并切换至工作区「{name}」（{id}）", { name: created?.meta?.name ?? created?.name ?? "", id: created?.id ?? "" }));
			return true;
		}
		if (sub === "clone") {
			const src = tokens[1];
			const name = tokens.slice(2).join(" ").trim() || undefined;
			if (!src) {
				ctx.notify("warning", t("用法：/workspace clone <源工作区id> [新名称]"));
				return true;
			}
			const res = await callApi("POST", "/api/workspaces", { action: "clone", sourceWorkspaceId: src, ...(name ? { name } : {}) });
			if (!res.ok) {
				emitOutput(ctx, "workspace_clone", res.body, apiErrorOf(res), "error");
				return true;
			}
			const created = (res.body as { workspace?: { id?: string; name?: string; meta?: { name?: string } } })?.workspace;
			emitOutput(ctx, "workspace_clone", res.body, t("已克隆工作区「{name}」（{id}）", { name: created?.meta?.name ?? created?.name ?? "", id: created?.id ?? "" }));
			return true;
		}
		if (sub === "rename") {
			const ws = await fetchWorkspaces();
			if (!ws.ok) {
				emitOutput(ctx, "workspace_rename", { error: ws.error }, ws.error, "error");
				return true;
			}
			const id = tokens.length >= 3 ? tokens[1]! : ws.current;
			const newName = (tokens.length >= 3 ? tokens.slice(2) : tokens.slice(1)).join(" ").trim();
			if (!id || !newName) {
				ctx.notify("warning", t("用法：/workspace rename [工作区id] <新名称>"));
				return true;
			}
			const res = await callApi("POST", "/api/workspaces/rename", { workspaceId: id, name: newName });
			if (!res.ok) {
				emitOutput(ctx, "workspace_rename", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "workspace_rename", res.body, t("已将工作区 {id} 重命名为「{name}」", { id, name: newName }));
			return true;
		}
		if (sub === "delete" || sub === "rm") {
			const targetArg = tokens[1];
			if (!targetArg) {
				ctx.notify("warning", t("用法：/workspace delete <id|序号>"));
				return true;
			}
			const ws = await fetchWorkspaces();
			const idx = /^\d+$/.test(targetArg) ? Number.parseInt(targetArg, 10) - 1 : -1;
			const id = idx >= 0 && idx < ws.list.length ? ws.list[idx]!.id : targetArg;
			const res = await callApi("DELETE", `/api/workspaces?id=${encodeURIComponent(id)}`);
			if (!res.ok) {
				emitOutput(ctx, "workspace_delete", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "workspace_delete", res.body, t("已删除工作区 {id}（已移入回收站）", { id }));
			return true;
		}
		if (sub === "pack") {
			const ws = await fetchWorkspaces();
			if (!ws.current) {
				ctx.notify("warning", t("当前未装载 V3 工作区"));
				return true;
			}
			const format = tokens.includes("json") ? "json" : "png";
			const saveToLibrary = tokens.includes("--save") || !tokens.includes("--no-save");
			const res = await callApi("POST", "/api/workspaces/pack", { workspaceId: ws.current, format, saveToLibrary });
			if (!res.ok) {
				emitOutput(ctx, "workspace_pack", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "workspace_pack", res.body, JSON.stringify(res.body, null, 2));
			return true;
		}
		if (sub === "meta") {
			const pairs = tokens.slice(1);
			if (pairs.length === 0) {
				const st = await callApi("GET", "/api/status");
				emitOutput(ctx, "workspace_meta", (st.body as Record<string, unknown>)?.workspace, JSON.stringify((st.body as Record<string, unknown>)?.workspace, null, 2));
				return true;
			}
			const patch: Record<string, unknown> = {};
			for (const p of pairs) {
				const eq = p.indexOf("=");
				if (eq > 0) patch[p.slice(0, eq)] = parseSmartValue(p.slice(eq + 1));
			}
			const res = await callApi("PUT", "/api/workspace/meta", { patch });
			if (!res.ok) {
				emitOutput(ctx, "workspace_meta", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "workspace_meta", res.body, t("已更新工作区元数据"));
			return true;
		}
		ctx.notify(
			"info",
			t("用法：/workspace [list | info | check | switch <id|名|序号> | create <名> [roleplay|agent] | from-card <原包> [名] | clone <id> [名] | rename [id] <名> | delete <id> | pack [png|json] | meta [k=v] | export | import <zip>]"),
		);
		return true;
	}

	// ---- /model（主模型 + 思考档位 + 场记模型） ----
	if (cmd === "model") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "").toLowerCase();
		const modelsRes = await callApi("GET", "/api/models");
		const mData = (modelsRes.body as {
			current?: { provider: string; id: string; thinkingLevel?: string } | null;
			models?: Array<{ provider: string; id: string; name?: string; reasoning?: boolean }>;
		}) ?? {};
		const list = mData.models ?? [];

		if (!sub || sub === "list" || sub === "ls") {
			const cfgRes = await callApi("GET", "/api/config");
			const cfgObj = ((cfgRes.body as { config?: Record<string, unknown> })?.config ?? cfgRes.body) as {
				sideModel?: { provider?: string; entry?: string } | null;
				writerModel?: { provider?: string; entry?: string } | null;
				actorModel?: { provider?: string; entry?: string } | null;
			};
			const side = cfgObj?.sideModel;
			const writer = cfgObj?.writerModel;
			const actor = cfgObj?.actorModel;
			const cur = mData.current;
			const lines = [
				`[model] 当前主模型：${cur ? `${cur.provider}/${cur.id} (thinking=${cur.thinkingLevel ?? "off"})` : "未配置"} ｜ 场记模型：${side ? `${side.provider}/${side.entry}` : "跟随主模型"} ｜ 执笔模型：${writer ? `${writer.provider}/${writer.entry}` : "跟随主模型"} ｜ 演员模型：${actor ? `${actor.provider}/${actor.entry}` : "跟随主模型"}`, // i18n-ignore：CLI 终端输出
				...list.map((m, i) => {
					const active = cur?.provider === m.provider && cur?.id === m.id;
					return `  ${active ? "*" : " "} [${i + 1}] ${m.provider}/${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ""}${m.reasoning ? " [thinking]" : ""}`;
				}),
			];
			emitOutput(ctx, "model_list", { ...mData, sideModel: side ?? null, writerModel: writer ?? null, actorModel: actor ?? null }, lines.join("\n"));
			return true;
		}
		if (sub === "thinking" || sub === "think") {
			const level = tokens[1];
			if (!level) {
				ctx.notify("warning", t("用法：/model thinking <off|low|medium|high|...>"));
				return true;
			}
			const res = await callApi("POST", "/api/models/thinking", { level });
			if (!res.ok) {
				emitOutput(ctx, "model_thinking", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "model_thinking", res.body, t("思考档位已切换为：{level}", { level }));
			return true;
		}
		if (sub === "side") {
			const arg = tokens.slice(1).join(" ").trim();
			if (!arg || /^(follow|default|off|none|clear|reset)$/i.test(arg)) {
				const res = await callApi("PUT", "/api/config", { sideModel: null });
				if (!res.ok) {
					emitOutput(ctx, "model_side", res.body, apiErrorOf(res), "error");
					return true;
				}
				emitOutput(ctx, "model_side", res.body, t("场记/摘要旁路模型已设为：跟随主模型"));
				return true;
			}
			const slash = arg.indexOf("/");
			if (slash <= 0) {
				ctx.notify("warning", t("用法：/model side <follow | provider/entry>"));
				return true;
			}
			const sideModel = { provider: arg.slice(0, slash).trim(), entry: arg.slice(slash + 1).trim() };
			const res = await callApi("PUT", "/api/config", { sideModel });
			if (!res.ok) {
				emitOutput(ctx, "model_side", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "model_side", res.body, t("场记/摘要旁路模型已切换为：{entry}", { entry: `${sideModel.provider}/${sideModel.entry}` }));
			return true;
		}
		if (sub === "writer") {
			const arg = tokens.slice(1).join(" ").trim();
			if (!arg || /^(follow|default|off|none|clear|reset)$/i.test(arg)) {
				const res = await callApi("PUT", "/api/config", { writerModel: null });
				if (!res.ok) {
					emitOutput(ctx, "model_writer", res.body, apiErrorOf(res), "error");
					return true;
				}
				emitOutput(ctx, "model_writer", res.body, t("写作执笔模型已设为：跟随主模型"));
				return true;
			}
			const slash = arg.indexOf("/");
			if (slash <= 0) {
				ctx.notify("warning", t("用法：/model writer <follow | provider/entry>"));
				return true;
			}
			const writerModel = { provider: arg.slice(0, slash).trim(), entry: arg.slice(slash + 1).trim() };
			const res = await callApi("PUT", "/api/config", { writerModel });
			if (!res.ok) {
				emitOutput(ctx, "model_writer", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "model_writer", res.body, t("写作执笔模型已切换为：{entry}", { entry: `${writerModel.provider}/${writerModel.entry}` }));
			return true;
		}
		if (sub === "actor") {
			const arg = tokens.slice(1).join(" ").trim();
			if (!arg || /^(follow|default|off|none|clear|reset)$/i.test(arg)) {
				const res = await callApi("PUT", "/api/config", { actorModel: null });
				if (!res.ok) {
					emitOutput(ctx, "model_actor", res.body, apiErrorOf(res), "error");
					return true;
				}
				emitOutput(ctx, "model_actor", res.body, t("扮演演员模型已设为：跟随主模型"));
				return true;
			}
			const slash = arg.indexOf("/");
			if (slash <= 0) {
				ctx.notify("warning", t("用法：/model actor <follow | provider/entry>"));
				return true;
			}
			const actorModel = { provider: arg.slice(0, slash).trim(), entry: arg.slice(slash + 1).trim() };
			const res = await callApi("PUT", "/api/config", { actorModel });
			if (!res.ok) {
				emitOutput(ctx, "model_actor", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "model_actor", res.body, t("扮演演员模型已切换为：{entry}", { entry: `${actorModel.provider}/${actorModel.entry}` }));
			return true;
		}

		// 切主模型：支持序号 / provider/id / id
		const query = rawArgs.trim();
		const idx = /^\d+$/.test(query) ? Number.parseInt(query, 10) - 1 : -1;
		let hit = idx >= 0 && idx < list.length ? list[idx] : undefined;
		if (!hit) {
			const slash = query.indexOf("/");
			if (slash > 0) {
				const p = query.slice(0, slash).trim().toLowerCase();
				const id = query.slice(slash + 1).trim().toLowerCase();
				hit = list.find((m) => m.provider.toLowerCase() === p && (m.id.toLowerCase() === id || (m.name ?? "").toLowerCase() === id));
			} else {
				const q = query.toLowerCase();
				hit = list.find((m) => m.id.toLowerCase() === q || (m.name ?? "").toLowerCase() === q);
			}
		}
		if (!hit) {
			ctx.notify("warning", t("未找到模型「{q}」（可用 /model list 查看可选模型）", { q: query }));
			return true;
		}
		const res = await callApi("POST", "/api/models/select", { provider: hit.provider, id: hit.id });
		if (!res.ok) {
			emitOutput(ctx, "model_select", res.body, apiErrorOf(res), "error");
			return true;
		}
		emitOutput(ctx, "model_select", res.body, t("主模型已切换为：{model}", { model: `${hit.provider}/${hit.id}` }));
		return true;
	}

	// ---- /channel ----
	if (cmd === "channel" || cmd === "channels") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		if (sub === "list" || sub === "ls") {
			const res = await callApi("GET", "/api/channels");
			if (!res.ok) {
				emitOutput(ctx, "channel_list", res.body, apiErrorOf(res), "error");
				return true;
			}
			emitOutput(ctx, "channel_list", res.body, JSON.stringify(res.body, null, 2));
			return true;
		}
		if (sub === "test") {
			const name = tokens[1];
			if (!name) {
				ctx.notify("warning", t("用法：/channel test <渠道名> [模型id]"));
				return true;
			}
			const res = await callApi("POST", "/api/channels/test", { name, ...(tokens[2] ? { model: tokens[2] } : {}) });
			emitOutput(ctx, "channel_test", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "fetch") {
			const name = tokens[1];
			if (!name) {
				ctx.notify("warning", t("用法：/channel fetch <渠道名>"));
				return true;
			}
			const res = await callApi("POST", "/api/channels/fetch-models", { name });
			emitOutput(ctx, "channel_fetch", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "add" || sub === "update") {
			const jsonText = rawArgs.slice(sub.length).trim();
			try {
				const body = JSON.parse(jsonText);
				const res = await callApi(sub === "add" ? "POST" : "PUT", "/api/channels", body);
				emitOutput(ctx, "channel_save", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			} catch (err) {
				ctx.notify("error", t("JSON 参数解析失败：{error}", { error: err instanceof Error ? err.message : String(err) }));
			}
			return true;
		}
		if (sub === "del" || sub === "delete" || sub === "rm") {
			const name = tokens[1];
			if (!name) {
				ctx.notify("warning", t("用法：/channel del <渠道名>"));
				return true;
			}
			const res = await callApi("DELETE", `/api/channels?name=${encodeURIComponent(name)}`);
			emitOutput(ctx, "channel_del", res.body, res.ok ? t("已删除渠道「{name}」", { name }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/channel [list | test <渠道> [模型] | fetch <渠道> | add <JSON> | update <JSON> | del <渠道>]"));
		return true;
	}

	// ---- /auth ----
	if (cmd === "auth") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		if (sub === "list" || sub === "ls") {
			const res = await callApi("GET", "/api/auth");
			if (!res.ok) {
				emitOutput(ctx, "auth_list", res.body, apiErrorOf(res), "error");
				return true;
			}
			const providers = ((res.body as { providers?: Array<{ provider: string; ready?: boolean; configured?: boolean; source?: string; modelCount?: number }> })?.providers ?? []);
			const lines = providers.map((p) => `  ${p.ready ? "✓" : "✗"} ${p.provider} (source=${p.source ?? "none"}, models=${p.modelCount ?? 0})`);
			emitOutput(ctx, "auth_list", res.body, lines.length ? `[auth] 渠道认证状态：\n${lines.join("\n")}` : "[auth] 暂无渠道"); // i18n-ignore：CLI 终端输出
			return true;
		}
		if (sub === "set") {
			const provider = tokens[1];
			const apiKey = tokens[2];
			if (!provider || !apiKey) {
				ctx.notify("warning", t("用法：/auth set <provider> <apiKey>"));
				return true;
			}
			const res = await callApi("POST", "/api/auth", { provider, key: apiKey });
			emitOutput(ctx, "auth_set", res.body, res.ok ? t("已保存 {provider} 的 API Key", { provider }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "del" || sub === "delete" || sub === "rm") {
			const provider = tokens[1];
			if (!provider) {
				ctx.notify("warning", t("用法：/auth del <provider>"));
				return true;
			}
			const res = await callApi("DELETE", `/api/auth?provider=${encodeURIComponent(provider)}`);
			emitOutput(ctx, "auth_del", res.body, res.ok ? t("已移除 {provider} 的已存凭据", { provider }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/auth [list | set <provider> <apiKey> | del <provider>]"));
		return true;
	}

	// ---- /config ----
	if (cmd === "config" || cmd === "cfg") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "get").toLowerCase();
		if (sub === "get" || sub === "list" || sub === "show") {
			const res = await callApi("GET", "/api/config");
			if (!res.ok) {
				emitOutput(ctx, "config_get", res.body, apiErrorOf(res), "error");
				return true;
			}
			const key = tokens[1];
			const cfgObj =
				res.body && typeof res.body === "object" && "config" in (res.body as Record<string, unknown>)
					? ((res.body as { config?: Record<string, unknown> }).config ?? res.body)
					: res.body;
			const val = key && cfgObj && typeof cfgObj === "object" ? (cfgObj as Record<string, unknown>)[key] : cfgObj;
			emitOutput(ctx, "config_get", val, JSON.stringify(val, null, 2));
			return true;
		}
		if (sub === "set") {
			const key = tokens[1];
			const restRaw = rawArgs.replace(/^set\s+\S+\s*/i, "").trim();
			if (!key || !restRaw) {
				ctx.notify("warning", t("用法：/config set <键名> <值(支持JSON/布尔/数字)>"));
				return true;
			}
			const res = await callApi("PUT", "/api/config", { [key]: parseSmartValue(restRaw) });
			emitOutput(ctx, "config_set", res.body, res.ok ? t("已更新配置 {key}", { key }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/config [get [键名] | set <键名> <值>]"));
		return true;
	}

	// ---- /card（全局角色卡原包库） ----
	if (cmd === "card" || cmd === "cards") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		const resList = await callApi("GET", "/api/library/cards");
		const cards = ((resList.body as { cards?: Array<{ relPath?: string; path?: string; name?: string }> })?.cards ?? []);
		const pickCard = (q: string) => {
			const idx = /^\d+$/.test(q) ? Number.parseInt(q, 10) - 1 : -1;
			return idx >= 0 && idx < cards.length ? cards[idx] : cards.find((c) => c.relPath === q || c.path === q || c.name === q);
		};
		if (sub === "list" || sub === "ls") {
			const lines = cards.length
				? cards.map((c, i) => `  [${i + 1}] ${c.name ?? "(未命名)"} — ${c.relPath ?? c.path}`) // i18n-ignore：CLI 终端输出
				: ["[card] 角色卡原包库为空（assets/cards/）"]; // i18n-ignore：CLI 终端输出
			emitOutput(ctx, "card_list", cards, lines.join("\n"));
			return true;
		}
		if (sub === "info" || sub === "detail") {
			const hit = tokens[1] ? pickCard(tokens[1]) : undefined;
			const p = hit?.relPath ?? hit?.path ?? tokens[1];
			if (!p) {
				ctx.notify("warning", t("用法：/card info <路径或序号>"));
				return true;
			}
			const res = await callApi("GET", `/api/library/cards/detail?path=${encodeURIComponent(p)}`);
			emitOutput(ctx, "card_detail", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "del" || sub === "delete" || sub === "rm") {
			const hit = tokens[1] ? pickCard(tokens[1]) : undefined;
			const p = hit?.relPath ?? hit?.path ?? tokens[1];
			if (!p) {
				ctx.notify("warning", t("用法：/card del <路径或序号>"));
				return true;
			}
			const res = await callApi("DELETE", `/api/library/cards?path=${encodeURIComponent(p)}`);
			emitOutput(ctx, "card_del", res.body, res.ok ? t("已将角色卡移入回收站：{path}", { path: p }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/card [list | info <路径|序号> | del <路径|序号>]（从原包建工作区请用 /workspace from-card <序号>）"));
		return true;
	}

	// ---- /lorebook（全局共享世界书库） ----
	if (cmd === "lorebook" || cmd === "lorebooks") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		const resList = await callApi("GET", "/api/library/lorebooks");
		const books = ((resList.body as { books?: Array<{ relPath?: string; path?: string; name?: string; entryCount?: number }> })?.books ?? []);
		const pickBook = (q: string) => {
			const idx = /^\d+$/.test(q) ? Number.parseInt(q, 10) - 1 : -1;
			return idx >= 0 && idx < books.length ? books[idx] : books.find((b) => b.relPath === q || b.path === q || b.name === q);
		};
		if (sub === "list" || sub === "ls") {
			const lines = books.length
				? books.map((b, i) => `  [${i + 1}] ${b.name ?? b.relPath} (${b.entryCount ?? "?"} 条) — ${b.relPath ?? b.path}`) // i18n-ignore：CLI 终端输出
				: ["[lorebook] 共享世界书库为空（assets/lorebooks/）"]; // i18n-ignore：CLI 终端输出
			emitOutput(ctx, "lorebook_list", books, lines.join("\n"));
			return true;
		}
		if (sub === "entries") {
			const hit = tokens[1] ? pickBook(tokens[1]) : undefined;
			const p = hit?.relPath ?? hit?.path ?? tokens[1];
			if (!p) {
				ctx.notify("warning", t("用法：/lorebook entries <路径或序号>"));
				return true;
			}
			const res = await callApi("GET", `/api/library/lorebooks/entries?path=${encodeURIComponent(p)}`);
			emitOutput(ctx, "lorebook_entries", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "copy" || sub === "add") {
			const hit = tokens[1] ? pickBook(tokens[1]) : undefined;
			const p = hit?.relPath ?? hit?.path ?? tokens[1];
			if (!p) {
				ctx.notify("warning", t("用法：/lorebook copy <路径或序号>"));
				return true;
			}
			const res = await callApi("POST", "/api/library/lorebooks/copy-to-workspace", { bookPath: p });
			emitOutput(ctx, "lorebook_copy", res.body, res.ok ? t("已将世界书拷入当前工作区：{path}", { path: p }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "del" || sub === "delete" || sub === "rm") {
			const hit = tokens[1] ? pickBook(tokens[1]) : undefined;
			const p = hit?.relPath ?? hit?.path ?? tokens[1];
			if (!p) {
				ctx.notify("warning", t("用法：/lorebook del <路径或序号>"));
				return true;
			}
			const res = await callApi("DELETE", `/api/library/lorebooks?path=${encodeURIComponent(p)}`);
			emitOutput(ctx, "lorebook_del", res.body, res.ok ? t("已将世界书移入回收站：{path}", { path: p }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/lorebook [list | entries <序号|路径> | copy <序号|路径> | del <序号|路径>]"));
		return true;
	}

	// ---- /persona ----
	if (cmd === "persona" || cmd === "personas") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		const listRes = await callApi("GET", "/api/personas");
		const pData = (listRes.body as { personas?: Array<{ id: string; name: string; persona?: string }>; activeId?: string }) ?? {};
		const list = pData.personas ?? [];
		const pick = (q: string) => {
			const idx = /^\d+$/.test(q) ? Number.parseInt(q, 10) - 1 : -1;
			return idx >= 0 && idx < list.length ? list[idx] : list.find((p) => p.id === q || p.name === q);
		};
		if (sub === "list" || sub === "ls") {
			const lines = list.map((p, i) => `  ${p.id === pData.activeId ? "*" : " "} [${i + 1}] ${p.name} (${p.id}) — ${(p.persona ?? "").replace(/\s+/g, " ").slice(0, 40)}`);
			emitOutput(ctx, "persona_list", pData, lines.length ? `[persona] 用户身份列表：\n${lines.join("\n")}` : "[persona] 暂无身份"); // i18n-ignore：CLI 终端输出
			return true;
		}
		if (sub === "use" || sub === "select") {
			const lockToCard = tokens.includes("--lock");
			const key = tokens.slice(1).filter((x) => x !== "--lock").join(" ").trim();
			const hit = key ? pick(key) : undefined;
			if (!hit) {
				ctx.notify("warning", t("未找到身份（用法：/persona use <序号|名称|id> [--lock]）"));
				return true;
			}
			// 不带 --lock 时不要传 lockToCard: false（POST /api/personas/select 对 lockToCard===false 的语义是“仅解除卡锁并回退原默认”）
			const payload = lockToCard ? { id: hit.id, lockToCard: true } : { id: hit.id };
			const res = await callApi("POST", "/api/personas/select", payload);
			emitOutput(ctx, "persona_select", res.body, res.ok ? t("已切换用户身份为「{name}」", { name: hit.name }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "add") {
			const m = /^add\s+([^:：]+?)\s*(?:::|：：)\s*([\s\S]+)$/i.exec(rawArgs);
			if (!m) {
				ctx.notify("warning", t("用法：/persona add <名称> :: <设定内容>"));
				return true;
			}
			const res = await callApi("POST", "/api/personas", { name: m[1]!.trim(), persona: m[2]!.trim() });
			emitOutput(ctx, "persona_add", res.body, res.ok ? t("已新建用户身份「{name}」", { name: m[1]!.trim() }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "del" || sub === "delete" || sub === "rm") {
			const hit = tokens[1] ? pick(tokens[1]) : undefined;
			if (!hit) {
				ctx.notify("warning", t("未找到身份：{q}", { q: tokens[1] ?? "" }));
				return true;
			}
			const res = await callApi("DELETE", `/api/personas?id=${encodeURIComponent(hit.id)}`);
			emitOutput(ctx, "persona_del", res.body, res.ok ? t("已删除用户身份「{name}」", { name: hit.name }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/persona [list | use <序号|名称> [--lock] | add <名称> :: <设定> | del <序号|名称>]"));
		return true;
	}

	// ---- /story ----
	if (cmd === "story") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		if (sub === "diff") {
			const cid = tokens[1];
			const scope = tokens[2] ?? "all";
			if (!cid) {
				ctx.notify("warning", t("用法：/story diff <commitId> [story|card|all]"));
				return true;
			}
			const res = await callApi("GET", `/api/workspaces/history/diff?checkpoint=${encodeURIComponent(cid)}&scope=${encodeURIComponent(scope)}`);
			emitOutput(ctx, "story_diff", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		const resList = await callApi("GET", "/api/story");
		const files = ((resList.body as { files?: Array<{ name: string; title?: string; text?: string }> })?.files ?? []);
		const pick = (q: string) => {
			const idx = /^\d+$/.test(q) ? Number.parseInt(q, 10) - 1 : -1;
			return idx >= 0 && idx < files.length ? files[idx] : files.find((f) => f.name === q || f.title === q);
		};
		if (sub === "list" || sub === "ls") {
			const lines = files.length
				? files.map((f, i) => `  [${i + 1}] ${f.name} (${(f.text ?? "").length} 字)`) // i18n-ignore：CLI 终端输出
				: ["[story] 当前工作区暂无正文章节"]; // i18n-ignore：CLI 终端输出
			emitOutput(ctx, "story_list", files.map((f) => ({ name: f.name, chars: (f.text ?? "").length })), lines.join("\n"));
			return true;
		}
		if (sub === "read" || sub === "cat") {
			const hit = tokens[1] ? pick(tokens[1]) : undefined;
			if (!hit) {
				ctx.notify("warning", t("未找到正文章节：{q}", { q: tokens[1] ?? "" }));
				return true;
			}
			emitOutput(ctx, "story_read", { name: hit.name, text: hit.text ?? "" }, hit.text ?? "");
			return true;
		}
		if (sub === "del" || sub === "delete" || sub === "rm") {
			const hit = tokens[1] ? pick(tokens[1]) : undefined;
			if (!hit) {
				ctx.notify("warning", t("未找到正文章节：{q}", { q: tokens[1] ?? "" }));
				return true;
			}
			const res = await callApi("POST", "/api/story/edit", { name: hit.name, text: null });
			emitOutput(ctx, "story_del", res.body, res.ok ? t("已删除正文章节「{name}」", { name: hit.name }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/story [list | read <序号|文件名> | del <序号|文件名> | diff <commitId> [story|card|all]]"));
		return true;
	}

	// ---- /memory ----
	if (cmd === "memory" || cmd === "mem") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "status").toLowerCase();
		if (sub === "status" || sub === "info") {
			const res = await callApi("GET", "/api/memory");
			emitOutput(ctx, "memory_status", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "search") {
			const q = rawArgs.replace(/^search\s*/i, "").trim();
			if (!q) {
				ctx.notify("warning", t("用法：/memory search <查询词>"));
				return true;
			}
			const res = await callApi("POST", "/api/memory/search", { query: q });
			emitOutput(ctx, "memory_search", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "add") {
			const text = rawArgs.replace(/^add\s*/i, "").trim();
			if (!text) {
				ctx.notify("warning", t("用法：/memory add <记忆文本>"));
				return true;
			}
			const res = await callApi("POST", "/api/memory/manual", { text });
			emitOutput(ctx, "memory_add", res.body, res.ok ? t("已写入手动记忆片段") : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "chunks" || sub === "list") {
			const res = await callApi("GET", "/api/memory/chunks");
			emitOutput(ctx, "memory_chunks", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "reembed") {
			const res = await callApi("POST", "/api/memory/reembed", {});
			emitOutput(ctx, "memory_reembed", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "clear") {
			let storeId = (tokens[1] ?? "").trim();
			if (!storeId) {
				const st = await callApi("GET", "/api/memory");
				const stores = ((st.body as { stores?: Array<{ id?: string }> })?.stores ?? []);
				storeId = stores[0]?.id ?? "story";
			}
			const res = await callApi("POST", "/api/memory/clear", { storeId });
			emitOutput(ctx, "memory_clear", res.body, res.ok ? t("已清空当前向量记忆库") : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/memory [status | search <词> | add <内容> | chunks | reembed | clear]"));
		return true;
	}

	// ---- /skill ----
	if (cmd === "skill" || cmd === "skills") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		if (sub === "list" || sub === "ls") {
			const res = await callApi("GET", "/api/stage-skills");
			emitOutput(ctx, "skill_list", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "del" || sub === "delete" || sub === "rm") {
			const scope = tokens[1];
			const dirName = tokens[2];
			if (!scope || !dirName) {
				ctx.notify("warning", t("用法：/skill del <global|card> <目录名>"));
				return true;
			}
			const res = await callApi("DELETE", `/api/stage-skills?scope=${encodeURIComponent(scope)}&dir=${encodeURIComponent(dirName)}`);
			emitOutput(ctx, "skill_del", res.body, res.ok ? t("已删除技能 {name}", { name: dirName }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/skill [list | del <global|card> <目录名>]"));
		return true;
	}

	// ---- /mcp ----
	if (cmd === "mcp") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		if (sub === "list" || sub === "ls" || sub === "status") {
			const res = await callApi("GET", "/api/mcp");
			emitOutput(ctx, "mcp_list", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "sync") {
			const res = await callApi("POST", "/api/mcp/sync-now", {});
			emitOutput(ctx, "mcp_sync", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "on" || sub === "off") {
			const id = tokens[1];
			if (!id) {
				ctx.notify("warning", t("用法：/mcp on|off <serverId> [--default]"));
				return true;
			}
			const persistDefault = tokens.includes("--default");
			const res = await callApi("POST", "/api/mcp/enable", { id, enabled: sub === "on", persistDefault });
			emitOutput(ctx, "mcp_enable", res.body, res.ok ? t("已{act} MCP「{id}」", { act: sub === "on" ? t("启用") : t("关闭"), id }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "probe") {
			const id = tokens[1];
			if (!id) {
				ctx.notify("warning", t("用法：/mcp probe <serverId>"));
				return true;
			}
			const res = await callApi("POST", "/api/mcp/probe", { id });
			emitOutput(ctx, "mcp_probe", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "del" || sub === "delete" || sub === "rm") {
			const id = tokens[1];
			if (!id) {
				ctx.notify("warning", t("用法：/mcp del <serverId>"));
				return true;
			}
			const res = await callApi("DELETE", `/api/mcp/servers?id=${encodeURIComponent(id)}`);
			emitOutput(ctx, "mcp_del", res.body, res.ok ? t("已删除 MCP 服务器「{id}」", { id }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/mcp [list | sync | on <id> [--default] | off <id> [--default] | probe <id> | del <id>]"));
		return true;
	}

	// ---- /sandbox ----
	if (cmd === "sandbox") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		const curRes = await callApi("GET", "/api/workspaces/sandbox-grants");
		if (!curRes.ok) {
			emitOutput(ctx, "sandbox", curRes.body, apiErrorOf(curRes), "error");
			return true;
		}
		const g = curRes.body as { workspaceId?: string; sandboxAllow?: string[]; sandboxBashAllow?: string[] };
		const dirs = [...(g.sandboxAllow ?? [])];
		const bashAllow = [...(g.sandboxBashAllow ?? [])];
		if (sub === "list" || sub === "ls") {
			const text = `[sandbox] 工作区 ${g.workspaceId ?? ""} 永久授权：\n  目录白名单(${dirs.length})：${dirs.join("、") || "(无)"}\n  Bash前缀(${bashAllow.length})：${bashAllow.join("、") || "(无)"}`; // i18n-ignore：CLI 终端输出
			emitOutput(ctx, "sandbox_list", g, text);
			return true;
		}
		if (sub === "clear") {
			const res = await callApi("PUT", "/api/workspaces/sandbox-grants", { workspaceId: g.workspaceId, sandboxAllow: [], sandboxBashAllow: [] });
			emitOutput(ctx, "sandbox_clear", res.body, res.ok ? t("已清空当前工作区永久沙箱授权") : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "add-dir" || sub === "del-dir") {
			const target = tokens.slice(1).join(" ").trim();
			if (!target) {
				ctx.notify("warning", t("用法：/sandbox add-dir|del-dir <目录路径>"));
				return true;
			}
			const nextDirs = sub === "add-dir" ? [...new Set([...dirs, target])] : dirs.filter((d) => d !== target);
			const res = await callApi("PUT", "/api/workspaces/sandbox-grants", { workspaceId: g.workspaceId, sandboxAllow: nextDirs, sandboxBashAllow: bashAllow });
			emitOutput(ctx, "sandbox_update", res.body, res.ok ? t("已更新沙箱目录授权") : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "add-bash" || sub === "del-bash") {
			const target = tokens.slice(1).join(" ").trim();
			if (!target) {
				ctx.notify("warning", t("用法：/sandbox add-bash|del-bash <命令前缀>"));
				return true;
			}
			const nextBash = sub === "add-bash" ? [...new Set([...bashAllow, target])] : bashAllow.filter((b) => b !== target);
			const res = await callApi("PUT", "/api/workspaces/sandbox-grants", { workspaceId: g.workspaceId, sandboxAllow: dirs, sandboxBashAllow: nextBash });
			emitOutput(ctx, "sandbox_update", res.body, res.ok ? t("已更新沙箱 Bash 授权") : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/sandbox [list | add-dir <目录> | del-dir <目录> | add-bash <前缀> | del-bash <前缀> | clear]"));
		return true;
	}

	// ---- /rules ----
	if (cmd === "rules") {
		const normalizeRuleSlot = (raw: string): string => {
			const low = raw.toLowerCase();
			if (low === "rpwriter") return "rpWriter";
			if (low === "agentwriter") return "agentWriter";
			return low;
		};
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "list").toLowerCase();
		if (sub === "list" || sub === "ls") {
			const res = await callApi("GET", "/api/rules");
			const r = (res.body as Record<string, { content?: string }>) ?? {};
			const summary = {
				system: (r.system?.content ?? "").length,
				global: (r.global?.content ?? "").length,
				agent: (r.agent?.content ?? "").length,
				rpWriter: (r.rpWriter?.content ?? "").length,
				agentWriter: (r.agentWriter?.content ?? "").length,
			};
			emitOutput(
				ctx,
				"rules_list",
				summary,
				`[rules] 全局提示词槽位字数：system=${summary.system} | global=${summary.global} | agent=${summary.agent} | rpWriter=${summary.rpWriter} | agentWriter=${summary.agentWriter}`, // i18n-ignore：CLI 终端输出
			);
			return true;
		}
		if (sub === "read" || sub === "cat") {
			const slot = normalizeRuleSlot(tokens[1] ?? "global");
			const res = await callApi("GET", "/api/rules");
			const hit = (res.body as Record<string, { content?: string }>)?.[slot];
			if (!hit) {
				ctx.notify("warning", t("未知规则槽：{slot}（可选：system/global/agent/rpWriter/agentWriter）", { slot }));
				return true;
			}
			emitOutput(ctx, "rules_read", hit, String(hit.content ?? ""));
			return true;
		}
		if (sub === "write") {
			const slot = normalizeRuleSlot(tokens[1] ?? "");
			const content = rawArgs.replace(/^write\s+\S+\s*/i, "");
			if (!slot) {
				ctx.notify("warning", t("用法：/rules write <system|global|agent|rpWriter|agentWriter> <内容>"));
				return true;
			}
			const res = await callApi("PUT", "/api/rules", { scope: slot, content });
			emitOutput(ctx, "rules_write", res.body, res.ok ? t("已写入规则槽 {slot}", { slot }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "reset") {
			const slot = normalizeRuleSlot(tokens[1] ?? "");
			if (!slot) {
				ctx.notify("warning", t("用法：/rules reset <system|global|agent|rpWriter|agentWriter>"));
				return true;
			}
			const res = await callApi("PUT", "/api/rules", { scope: slot, reset: true });
			emitOutput(ctx, "rules_reset", res.body, res.ok ? t("已恢复默认规则槽 {slot}", { slot }) : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/rules [list | read <system|global|agent|rpWriter|agentWriter> | write <slot> <内容> | reset <slot>]"));
		return true;
	}

	// ---- /backup（含回收站与资产快照仓） ----
	if (cmd === "backup") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "create").toLowerCase();
		if (sub === "create") {
			const res = await callApi("POST", "/api/backup/create", {});
			emitOutput(ctx, "backup_create", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "trash") {
			const res = await callApi("GET", "/api/assets/trash");
			emitOutput(ctx, "trash_list", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "restore-trash") {
			const id = tokens[1];
			if (!id) {
				ctx.notify("warning", t("用法：/backup restore-trash <条目id>"));
				return true;
			}
			const res = await callApi("POST", "/api/assets/trash/restore", { file: id });
			emitOutput(ctx, "trash_restore", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "vault") {
			const res = await callApi("GET", "/api/assets/vault");
			emitOutput(ctx, "vault_list", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "restore-vault") {
			const snapshotId = tokens[1];
			if (!snapshotId) {
				ctx.notify("warning", t("用法：/backup restore-vault <快照id>"));
				return true;
			}
			const res = await callApi("POST", "/api/assets/vault/restore", { id: snapshotId });
			emitOutput(ctx, "vault_restore", res.body, JSON.stringify(res.body, null, 2), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/backup [create | trash | restore-trash <id> | vault | restore-vault <snapshotId>]"));
		return true;
	}

	// ---- /access ----
	if (cmd === "access") {
		const tokens = splitShellTokens(rawArgs);
		const sub = (tokens[0] ?? "status").toLowerCase();
		if (sub === "status") {
			const res = await callApi("GET", "/api/access/status");
			const enabled = (res.body as { enabled?: boolean })?.enabled === true;
			emitOutput(ctx, "access_status", res.body, enabled ? t("Web 访问密码：已开启") : t("Web 访问密码：未开启"));
			return true;
		}
		if (sub === "set") {
			const password = tokens.slice(1).join(" ").trim();
			if (!password) {
				ctx.notify("warning", t("用法：/access set <新密码>（清空请用 /access clear）"));
				return true;
			}
			const res = await callApi("POST", "/api/access/set", { password });
			emitOutput(ctx, "access_set", res.body, res.ok ? t("已更新 Web 访问密码") : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		if (sub === "clear" || sub === "off") {
			const res = await callApi("POST", "/api/access/set", { password: null });
			emitOutput(ctx, "access_clear", res.body, res.ok ? t("已关闭并清除 Web 访问密码") : apiErrorOf(res), res.ok ? "info" : "error");
			return true;
		}
		ctx.notify("info", t("用法：/access [status | set <密码> | clear]"));
		return true;
	}

	return false;
}
