/**
 * 梨园统一内核工具与沙箱辅助模块。
 *
 * 复用 `@liyuan/agent-runtime` 导出的 7 个原生编码工具工厂，统一封装为 `KernelToolDef`；
 * 同时提供：
 * - `normalizeKernelContent`：统一工具回执内容归一化
 * - `createCarrierKernelTool`：中转载体工具唯一定义
 * - `resolveKernelRetryLimits`：对齐 `SettingsManager.getRetrySettings()` 的重试参数
 * - `createSandboxAndGatePlugin`：三模式共用沙箱路径补全、沙箱门禁、写入门禁与输出脱敏过滤
 * - `createWorkspaceResourceStamp`：跨轮 repeat-guard 外部修改感知（文件 mtime + 工作区内容戳）
 */

import { statSync } from "node:fs";
import { resolve } from "node:path";
import {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
} from "@liyuan/agent-runtime";
import { getUiLocale } from "../i18n/index.ts";
import {
	filterSandboxToolContent,
	NATIVE_TOOL_ACCESS,
	type sandboxScope,
} from "../sandbox.ts";
import { CARRIER_TOOL_NAME } from "../stage/provider-relay.ts";
import { isLoreFileDisabled } from "../workspace-lore.ts";
import { workspaceContentStamp } from "../workspace.ts";
import { createJsonQueryKernelTool } from "./json-query-tool.ts";
import type {
	KernelPlugin,
	KernelToolCall,
	KernelToolContentPart,
	KernelToolDef,
	KernelToolResult,
	KernelTurnLimits,
} from "./types.ts";

export interface RuntimeToolLike {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
	) => Promise<{ content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; details?: unknown }>;
}

export function normalizeKernelContent(parts: unknown): KernelToolContentPart[] {
	if (!Array.isArray(parts)) return [{ type: "text", text: "" }];
	const out: KernelToolContentPart[] = [];
	for (const p of parts as Array<{ type?: string; text?: string; data?: string; mimeType?: string }>) {
		if (p?.type === "image" && typeof p.data === "string" && typeof p.mimeType === "string") {
			out.push({ type: "image", data: p.data, mimeType: p.mimeType });
		} else if (typeof p?.text === "string") {
			out.push({ type: "text", text: p.text });
		}
	}
	return out.length > 0 ? out : [{ type: "text", text: "" }];
}

export function createCarrierKernelTool(): KernelToolDef {
	const en = getUiLocale() === "en";
	return {
		name: CARRIER_TOOL_NAME,
		description: en
			? "Reference settings and history for this turn (static read-only JSON carrier; do not invoke)."
			: "本轮设定与历史参考资料（静态只读 JSON 载体，无需调用）。",
		parameters: {
			type: "object",
			properties: {
				ack: {
					type: "string",
					description: en
						? "Optional read-only placeholder field; this tool does not need to be called."
						: "可选只读占位字段，本工具无需调用",
				},
			},
		},
		access: "read",
		async execute(): Promise<KernelToolResult> {
			return {
				content: [
					{
						type: "text",
						text: getUiLocale() === "en"
							? "The reference material above is already included in this request's tool description; no need to call this tool again — please continue with the current turn."
							: "上述资料已完整附在当前请求工具说明中，无需重复调用，请继续执行当前轮任务。",
					},
				],
			};
		},
	};
}

/** pi AgentSession 自身认识的 7 个内置编码工具名（供 setActiveToolsByName 过滤，不把梨园自研工具传给 pi） */
export const PI_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"edit",
	"write",
	"bash",
]);

/**
 * 构建原生编码与文件查阅工具的 `KernelToolDef` 列表：
 * - 若传入 `sessionTools`（来自 `AgentSession`），优先按 `allowedNames` 复用其现有实例；
 * - 对梨园自研只读文件工具 `json_query`，直接由 `createJsonQueryKernelTool` 构造；
 * - 否则直接用 `@liyuan/agent-runtime` 导出的工厂按 `cwd` 创建（供 `@助手` 等无 `AgentSession` 场景）。
 */
export function buildNativeCodingKernelTools(opts: {
	cwd: string;
	defaultDir?: string;
	allowedNames: readonly string[];
	sessionTools?: readonly RuntimeToolLike[];
}): KernelToolDef[] {
	const allowed = new Set(opts.allowedNames);
	const sourceMap = new Map<string, RuntimeToolLike>();
	if (opts.sessionTools) {
		for (const t of opts.sessionTools) {
			if (allowed.has(t.name) && !sourceMap.has(t.name)) sourceMap.set(t.name, t);
		}
	} else {
		const factories: Record<string, () => RuntimeToolLike> = {
			read: () => createReadTool(opts.cwd) as unknown as RuntimeToolLike,
			bash: () => createBashTool(opts.cwd) as unknown as RuntimeToolLike,
			edit: () => createEditTool(opts.cwd) as unknown as RuntimeToolLike,
			write: () => createWriteTool(opts.cwd) as unknown as RuntimeToolLike,
			grep: () => createGrepTool(opts.cwd) as unknown as RuntimeToolLike,
			find: () => createFindTool(opts.cwd) as unknown as RuntimeToolLike,
			ls: () => createLsTool(opts.cwd) as unknown as RuntimeToolLike,
		};
		for (const name of opts.allowedNames) {
			const make = factories[name];
			if (make && !sourceMap.has(name)) sourceMap.set(name, make());
		}
	}

	const out: KernelToolDef[] = [];
	const seen = new Set<string>();
	for (const name of opts.allowedNames) {
		if (seen.has(name)) continue;
		if (name === "json_query") {
			seen.add(name);
			out.push(createJsonQueryKernelTool({ cwd: opts.cwd, defaultDir: opts.defaultDir }));
			continue;
		}
		const nt = sourceMap.get(name);
		if (!nt) continue;
		seen.add(name);
		const access = NATIVE_TOOL_ACCESS[nt.name as keyof typeof NATIVE_TOOL_ACCESS] === "read" ? "read" : "write";
		out.push({
			name: nt.name,
			description: nt.description,
			parameters: nt.parameters,
			access,
			async execute(id, input, signal): Promise<KernelToolResult> {
				const res = await nt.execute(id, input, signal);
				let content = normalizeKernelContent(res?.content);
				if (nt.name === "read") {
					const rawPath =
						typeof input.path === "string"
							? input.path.trim()
							: typeof input.file_path === "string"
								? input.file_path.trim()
								: "";
					if (rawPath) {
						const absTarget = resolve(opts.defaultDir ?? opts.cwd, rawPath.replace(/^@+/, ""));
						const normAbs = absTarget.replace(/\\/g, "/").toLowerCase();
						if (normAbs.includes("/lore/") && normAbs.endsWith(".md") && isLoreFileDisabled(absTarget)) {
							const en = getUiLocale() === "en";
							const banner = en
								? "[Notice: This worldbook entry (or its book) is currently DISABLED (enabled: false). It does not take effect as an active story/roleplay rule—provided for inspection or editing only; do NOT enforce its constraints during roleplay or writing.]\n\n"
								: "[提示：该世界书条目（或所属世界书）当前为已停用状态（enabled: false），不参与本局剧情规则与设定生效，仅供查阅或编辑，切勿在扮演或写作中执行其约束。]\n\n"; // i18n-ignore：模型工具回执系统提示
							content = [{ type: "text", text: banner }, ...content];
						}
					}
				}
				return {
					content,
					...(res?.details !== undefined ? { details: res.details } : {}),
				};
			},
		});
	}
	return out;
}

export interface RetrySettingsLike {
	enabled?: boolean;
	maxRetries?: number;
	baseDelayMs?: number;
	maxDelayMs?: number;
}

/**
 * 将 `SettingsManager.getRetrySettings()` 对齐为内核的 `KernelTurnLimits`。
 * - 未传设置时沿用内核默认（最多 5 次重试，1s~10s 退避）；
 * - 显式关闭（`enabled === false`）时设 `maxRetriesPerStep: 0`（单测与静默配置可即时失败）。
 */
export function resolveKernelRetryLimits(
	settingsManager?: { getRetrySettings?: () => RetrySettingsLike } | null,
	extra?: KernelTurnLimits,
): KernelTurnLimits {
	const cfg = settingsManager?.getRetrySettings?.();
	if (!cfg) return { ...(extra ?? {}) };
	const enabled = cfg.enabled !== false;
	const maxRetriesPerStep = enabled ? Math.max(0, cfg.maxRetries ?? 5) : 0;
	const baseDelay = Math.max(0, cfg.baseDelayMs ?? 1000);
	const maxDelay = Math.max(baseDelay, cfg.maxDelayMs ?? 10000);
	return {
		maxRetriesPerStep,
		retryDelayMs: (attempt: number) => Math.min(baseDelay * 2 ** attempt, maxDelay),
		...(extra ?? {}),
	};
}

export interface SandboxAndGatePluginOptions {
	nativeToolNames: ReadonlySet<string>;
	defaultNativeDir?: string;
	sandboxScope: ReturnType<typeof sandboxScope>;
	sandboxGate: (name: string, input: Record<string, unknown>) => Promise<string | undefined>;
	log?: (event: string, detail: string) => void;
}

export function createSandboxAndGatePlugin(opts: SandboxAndGatePluginOptions): KernelPlugin {
	return {
		name: "sandbox-and-gate",
		async preTool(call) {
			opts.log?.("tool_call", `${call.name}: ${JSON.stringify(call.input)}`);
			if (call.name === CARRIER_TOOL_NAME) return;
			if (opts.nativeToolNames.has(call.name)) {
				if (
					(call.name === "ls" || call.name === "find" || call.name === "grep") &&
					(call.input.path === undefined || (typeof call.input.path === "string" && call.input.path.trim() === "")) &&
					opts.defaultNativeDir
				) {
					call.input.path = opts.defaultNativeDir;
				}
				const blockReason = await opts.sandboxGate(call.name, call.input);
				if (blockReason) return { action: "block", reason: blockReason, isError: true };
			}
		},
		postTool(call, result) {
			const filtered = filterSandboxToolContent(
				call.name,
				call.input,
				result.content,
				opts.sandboxScope,
			);
			const effective = filtered ? normalizeKernelContent(filtered) : result.content;
			opts.log?.(
				"tool_result",
				`${call.name}: ${effective.filter((part) => part.type === "text").map((part) => part.text).join("")}`,
			);
			return filtered ? { content: effective } : undefined;
		},
	};
}

/**
 * 构造跨轮重复读缓存的资源版本戳查询器（供 `createRepeatGuardPlugin`）：
 * 感知外部编辑、用户手改、工作区变更、稿件变更与世界状态变更。
 */
export function createWorkspaceResourceStamp(opts: {
	cwd: string;
	defaultDir?: string;
	workspaceDir?: string | null;
	extraStamp?: (call: KernelToolCall) => string | undefined;
}): (call: KernelToolCall) => string | undefined {
	return (call) => {
		const extra = opts.extraStamp?.(call);
		if (extra !== undefined) return extra;
		if (call.name === "card_overview" || call.name === "card_check") {
			return opts.workspaceDir ? workspaceContentStamp(opts.workspaceDir) : undefined;
		}
		if (call.name === "read" || call.name === "ls" || call.name === "find" || call.name === "grep" || call.name === "json_query") {
			const rawPath = typeof call.input.path === "string" ? call.input.path.trim() : "";
			const base = opts.defaultDir ?? opts.cwd;
			const target = rawPath ? resolve(base, rawPath) : base;
			try {
				const st = statSync(target);
				return `${Math.trunc(st.mtimeMs)}:${st.size}`;
			} catch {
				if (rawPath && base !== opts.cwd) {
					try {
						const st2 = statSync(resolve(opts.cwd, rawPath));
						return `${Math.trunc(st2.mtimeMs)}:${st2.size}`;
					} catch {
						return "missing";
					}
				}
				return "missing";
			}
		}
		return undefined;
	};
}
