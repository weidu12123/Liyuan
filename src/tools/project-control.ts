/**
 * 内部模型全项目受控工具（`project_control`）：统一挂载给写作、扮演与无工作区独立会话的主 Agent，
 * 在戏外协作与项目维护时可按需发现并调用全局控制面。
 *
 * 两段式设计避免上下文膨胀：
 * - `action: "discover"` 按分组或关键词查阅可用控制面端点与参数；
 * - `action: "call"` 经进程内控制总线调用任意 `/api/*` 端点（含脱敏、风险分级确认与轮末安全交接）。
 */

import { getUiLocale } from "../i18n/index.ts";

export interface ProjectControlDeps {
	discover: (query?: string, group?: string) => unknown;
	call: (input: {
		method: string;
		path: string;
		body?: unknown;
		signal?: AbortSignal;
		source: "stage";
	}) => Promise<{ ok: boolean; status: number; body: unknown; deferred?: boolean }>;
}

export function projectControlTool() {
	const en = getUiLocale() === "en";
	return {
		name: "project_control",
		description: en
			? "Full Liyuan project control interface (workspaces, modes, sessions, models/channels/auth, global config, rules, card/lorebook libraries, personas, memory, skills, MCP, sandbox grants, history/restore, backups). Use action='discover' first to inspect available endpoints and parameters, then action='call' to invoke them in-process. High-risk or container-switching actions may prompt the user for confirmation and/or apply safely right after this turn finishes."
			: "梨园全项目控制接口（工作区、模式、会话、模型/渠道/凭据、全局配置、规则槽、角色卡库与世界书库、身份、向量记忆、技能、MCP、沙箱授权、版本历史与恢复、备份等）。先用 action='discover' 按分组或关键词查接口与参数，再用 action='call' 进程内直调。高风险或切换工作区/模式/会话类操作可能触发用户确认，并在本轮回复收尾后安全生效。",
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["discover", "call"],
					description: en ? "'discover' lists matching endpoints; 'call' invokes an endpoint" : "discover 查询可用接口目录；call 执行指定控制接口",
				},
				group: {
					type: "string",
					description: en
						? "Optional group filter for discover (status/workspace/model/config/session/story/history/worldline/fs/library/persona/state/panels/memory/skills/mcp/ops)"
						: "discover 可选分组筛选（status/workspace/model/config/session/story/history/worldline/fs/library/persona/state/panels/memory/skills/mcp/ops）",
				},
				query: {
					type: "string",
					description: en ? "Optional keyword filter for discover" : "discover 可选关键词筛选",
				},
				method: {
					type: "string",
					enum: ["GET", "POST", "PUT", "DELETE"],
					description: en ? "HTTP method for action='call'" : "call 必填：请求方法（GET/POST/PUT/DELETE）",
				},
				path: {
					type: "string",
					description: en ? "Endpoint path for action='call' (e.g. '/api/workspaces', '/api/stage-skills')" : "call 必填：接口路径（如 '/api/workspaces'、'/api/stage-skills'）",
				},
				body: {
					type: "object",
					description: en ? "Optional JSON request body for POST/PUT calls" : "可选：POST/PUT 请求体 JSON 对象",
				},
			},
			required: ["action"],
		},
	};
}

const MAX_RESULT_CHARS = 24_000;

function formatJsonResult(payload: unknown): string {
	const raw = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
	if (raw.length <= MAX_RESULT_CHARS) return raw;
	return `${raw.slice(0, MAX_RESULT_CHARS)}\n...(truncated, total ${raw.length} chars)`;
}

export async function runProjectControlTool(
	deps: ProjectControlDeps,
	input: Record<string, unknown>,
	source: "stage",
	signal?: AbortSignal,
): Promise<{ text: string; isError?: boolean; activity?: string }> {
	const en = getUiLocale() === "en";
	const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
	if (action === "discover") {
		const query = typeof input.query === "string" ? input.query.trim() : undefined;
		const group = typeof input.group === "string" ? input.group.trim() : undefined;
		const catalog = deps.discover(query, group);
		return {
			text: formatJsonResult(catalog),
			activity: en ? `project_control discover (${group || query || "all"})` : `检索项目控制接口（${group || query || "全部"}）`,
		};
	}
	if (action === "call") {
		const method = typeof input.method === "string" ? input.method.trim().toUpperCase() : "";
		const path = typeof input.path === "string" ? input.path.trim() : "";
		if (!method || !path) {
			return {
				text: en ? "action='call' requires both 'method' and 'path'." : "action='call' 必须同时提供 method 和 path。",
				isError: true,
			};
		}
		const body = input.body !== undefined ? input.body : undefined;
		const res = await deps.call({ method, path, ...(body !== undefined ? { body } : {}), signal, source });
		return {
			text: formatJsonResult({ ok: res.ok, status: res.status, ...(res.deferred ? { deferred: true } : {}), body: res.body }),
			isError: !res.ok,
			activity: `${method} ${path} -> ${res.status}${res.deferred ? " (deferred)" : ""}`,
		};
	}
	return {
		text: en ? "Unsupported action. Use 'discover' or 'call'." : "不支持的 action，请使用 'discover' 或 'call'。",
		isError: true,
	};
}
