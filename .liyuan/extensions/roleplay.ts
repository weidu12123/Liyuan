/**
 * 梨园（Liyuan）接线层扩展 — Phase 2
 *
 * 本文件是项目中唯一允许接触 pi API 的地方（PLAN.md D3）。
 * 职责：装载配置/角色卡/世界书 → 组装 system prompt → 注册幕后工具 →
 * 每轮末端注入世界状态与触发设定 → 新会话注入开场白 →
 * 剧情向压缩接管 → 每轮后场记记账 + 一致性审计（旁侧模型，D10：产出是数据与告警，绝不碰正文）。
 */

import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@liyuan/agent-runtime";
import { StoryHistory, listStoryFiles, storyDirectory } from "../../src/stage/story-history.ts";

import { loadCardFile } from "../../src/card.ts";
import { isV3WorkspaceDir, resolveWorkspace } from "../../src/workspace.ts";
import { WorkspaceRepo } from "../../src/workspace-store/repo.ts";
import { invalidateWorkspaceRecapIfStale } from "../../src/workspace-store/recap.ts";
import { readWorkspaceCardData } from "../../src/workspace-codec.ts";
import { findCommand } from "../../src/commands.ts";
import { resolveGreetingSelection } from "../../src/greeting.ts";
import { storyBranch } from "../../src/conversation-mode.ts";
import {
	applyDisabledLore,
	loadLorebookFile,
	mergeEntries,
	mountedLorebookPaths,
	searchEntries,
	setMountedLorebooks,
} from "../../src/lorebook.ts";
import { resetDisplayTagExtras } from "../../src/postprocess.ts";
import {
	loadPanels,
	type PanelMap,
} from "../../src/panels.ts";
import { isBackstageText } from "../../src/stance.ts";
import {
	defaultState,
	formatState,
	loadState,
	saveState,
} from "../../src/state.ts";
import {
	defaultSessionEnabledIds,
	getMcpHub,
	parametersFromMcpSchema,
	RP_MCP_TYPE,
	sanitizeServerId,
	type McpToolDescriptor,
} from "../../src/mcp.ts";
import { resolveConfigPath } from "../../src/paths.ts";
import { chatDataPath, chatDirOfSessionDir, chatModeOfSessionDir, isGlobalSessionDir } from "../../src/cardspace.ts";
import { DEFAULT_CONFIG, type CharacterCard, type LorebookEntry, type RpConfig, type WorldState } from "../../src/types.ts";
import {
	buildAncestryIndex,
	buildAutoWorldlineGraph,
	buildWorldlineView,
	defaultSaveName,
	extractSaves,
	findSave,
	formatAutoWorldlineText,
	latestSaveOnBranch,
	loadWorldlineMeta,
	planNewSave,
	RP_SAVE_TYPE,
	type AutoTreeEntry,
	type TreeEntryLite,
} from "../../src/worldline.ts";

/** 命令描述统一取自清单（src/commands.ts，与 Web 补全同源） */
const cmdDesc = (name: string): string => {
	const c = findCommand(name);
	return c ? `${c.description}，用法 ${c.usage}` : name;
};

export default function roleplayExtension(pi: ExtensionAPI) {
	let rpMode = true;
	let savedTools: string[] | null = null;
	// MCP 等命令侧外设工具注册入口；主舞台演出已全部迁入 src/kernel/loop.ts。
	const registerRpTool = (tool: ToolDefinition<any>) => {
		pi.registerTool(tool);
	};

	let config: RpConfig = { ...DEFAULT_CONFIG };
	let card: CharacterCard | null = null;
	let entries: LorebookEntry[] = [];
	let state: WorldState = defaultState();
	let stateFile = "";
	// agent 自建面板（柱 2）：与 state 同一套「磁盘缓存 + 会话树快照」机制
	let panels: PanelMap = {};
	let panelsFile = "";
	/** 项目根（工具执行时无 ctx.cwd，session_start 捕获） */
	let appCwd = process.cwd();
	// MCP 外设（柱 4）：本会话启用集 + 已注册工具（agent 绑对话，新对话=新窗口）
	let sessionMcpEnabled: string[] = [];
	let mcpToolNames: string[] = [];
	const mcpRegistered = new Set<string>();
	let extensionDisposed = false;
	
	const notify = (ctx: { ui: { notify: (msg: string, level: string) => void } }, msg: string, level = "info") => {
		try {
			ctx.ui.notify(msg, level);
		} catch {
			// print/rpc 模式无 UI 时静默
		}
	};

	const resolvePath = (cwd: string, p: string) => (isAbsolute(p) ? p : join(cwd, p));

	/**
	 * 装配 RP 工具底座（PLAN-PHASE3 §6.2 通用能力回归）：
	 * backendControl 开 → pi 通用工具（bash/read/write 等）+ 剧情工具；关 → 仅剧情工具。
	 * 优先用会话启动时的活跃集（savedTools）推断通用工具；若它已被上次收窄成纯剧情集
	 * （reload 场景），回落到 0.80.3 内置名单。
	 */
	const BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
	const applyRpToolset = () => {
		if (config.backendControl !== false) {
			const general = (savedTools ?? []).filter((t) => !t.startsWith("mcp__") && !mcpToolNames.includes(t));
			const base = general.length > 0 ? general : BUILTIN_TOOLS;
			try {
				pi.setActiveTools([...new Set([...base, ...mcpToolNames])]);
				return;
			} catch {
				// 个别工具名不可用：回落 MCP 集
			}
		}
		pi.setActiveTools([...mcpToolNames]);
	};

	/** 把 hub 里已连接的 MCP 工具 register 进 agent（同名跳过，避免 reload 重复注册报错） */
	const registerMcpTools = (tools: McpToolDescriptor[]) => {
		const hub = getMcpHub(appCwd);
		for (const tool of tools) {
			if (mcpRegistered.has(tool.qualifiedName)) continue;
			try {
				const desc = tool;
				registerRpTool({
					name: desc.qualifiedName,
					label: `MCP · ${desc.serverName} · ${desc.name}`,
					description:
						`[MCP:${desc.serverId}] ${desc.description || desc.name}`.slice(0, 1024),
					parameters: parametersFromMcpSchema(desc.inputSchema),
					async execute(_id, params, signal) {
						const args =
							params && typeof params === "object" && !Array.isArray(params)
								? (params as Record<string, unknown>)
								: {};
						const r = await hub.callTool(desc.serverId, desc.name, args, signal);
						return {
							content: r.content,
							details: r.details,
							...(r.isError ? { isError: true } : {}),
						};
					},
				});
				mcpRegistered.add(desc.qualifiedName);
			} catch (err) {
				if (process.env.RP_DEBUG) {
					console.error(
						`[rp-mcp] 注册 ${tool.qualifiedName} 失败：${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}
		}
	};

	/** 本会话 MCP 启用集快照（随 rewind/fork 走） */
	const snapshotMcpEnabled = () => {
		try {
			pi.appendEntry(RP_MCP_TYPE, { enabled: sessionMcpEnabled });
		} catch {
			// 极早期不可写时跳过
		}
	};

	/** 从剧情分支恢复本会话 MCP 启用集；无快照返回 false */
	const restoreMcpFromBranch = (sm: { getBranch: (fromId?: string) => unknown[] }): boolean => {
		try {
			const branch = sm.getBranch() as Array<Record<string, unknown>>;
			for (let i = branch.length - 1; i >= 0; i--) {
				const e = branch[i];
				if (e.type === "custom" && e.customType === RP_MCP_TYPE && e.data && typeof e.data === "object") {
					const enabled = (e.data as { enabled?: unknown }).enabled;
					sessionMcpEnabled = Array.isArray(enabled)
						? enabled.map((x) => sanitizeServerId(String(x))).filter(Boolean)
						: [];
					return true;
				}
			}
		} catch {
			// ignore
		}
		return false;
	};

	/**
	 * 同步 MCP：按本会话启用集 connect → 注册工具 → 刷新活跃集与索引。
	 * @param enabled 若传入则更新会话启用集并落树；否则用当前 sessionMcpEnabled
	 */
	const syncMcp = async (enabled?: string[]) => {
		if (enabled) {
			sessionMcpEnabled = [...new Set(enabled.map(sanitizeServerId).filter(Boolean))];
			snapshotMcpEnabled();
		}
		const hub = getMcpHub(appCwd);
		const statuses = await hub.sync(sessionMcpEnabled);
		if (extensionDisposed) return statuses;
		const tools = hub.listActiveTools();
		mcpToolNames = tools.map((t) => t.qualifiedName);
		registerMcpTools(tools);
		if (rpMode) applyRpToolset();
		return statuses;
	};

	/**
	 * 非阻塞挂载 MCP：先同步挂载 hub 里已连接就绪的工具，再后台对账未连接的服务器。
	 * 避免新建/切换会话或启动时因等待 MCP 子进程握手而阻塞界面刷新数秒。
	 */
	const syncMcpNonBlocking = () => {
		try {
			const hub = getMcpHub(appCwd);
			const readyTools = hub.setSessionEnabled(sessionMcpEnabled);
			mcpToolNames = readyTools.map((t) => t.qualifiedName);
			registerMcpTools(readyTools);
		} catch {
			mcpToolNames = [];
		}
		void syncMcp().catch((err) => {
			if (process.env.RP_DEBUG) {
				console.error(`[rp-mcp] sync 失败：${err instanceof Error ? err.message : String(err)}`);
			}
		});
	};

	/** 状态快照写入会话树：账本随剧情分支走（/rewind /branch 后可恢复），.liyuan-state 文件只是最新位置的缓存 */
	const snapshotState = () => {
		try {
			pi.appendEntry("rp-state", state);
		} catch {
			// 会话不可写时（极早期生命周期）跳过；下次写入会补上
		}
	};

	/** 从当前剧情分支上最近的快照恢复账本；无快照返回 false */
	const restoreStateFromBranch = (sm: { getBranch: (fromId?: string) => unknown[] }): boolean => {
		try {
			const branch = sm.getBranch() as Array<Record<string, unknown>>;
			for (let i = branch.length - 1; i >= 0; i--) {
				const e = branch[i];
				if (e.type === "custom" && e.customType === "rp-state" && e.data && typeof e.data === "object") {
					state = { ...defaultState(), ...(e.data as Partial<WorldState>) };
					return true;
				}
			}
		} catch {
			// 树读取失败按无快照处理
		}
		return false;
	};

	/** 面板快照写入会话树（同 snapshotState）：面板随剧情分支走，rewind 后地图同步回退 */
	const snapshotPanels = () => {
		try {
			pi.appendEntry("rp-panels", panels);
		} catch {
			// 会话不可写时跳过；下次写入会补上
		}
	};

	/** 从当前剧情分支上最近的面板快照恢复；无快照返回 false */
	const restorePanelsFromBranch = (sm: { getBranch: (fromId?: string) => unknown[] }): boolean => {
		try {
			const branch = sm.getBranch() as Array<Record<string, unknown>>;
			for (let i = branch.length - 1; i >= 0; i--) {
				const e = branch[i];
				if (e.type === "custom" && e.customType === "rp-panels" && e.data && typeof e.data === "object") {
					panels = { ...(e.data as PanelMap) };
					return true;
				}
			}
		} catch {
			// 树读取失败按无快照处理
		}
		return false;
	};

	/** 从任意消息对象提取纯文本（user 字符串、assistant/custom 内容块） */
	const extractText = (m: unknown): string => {
		const msg = m as { role?: string; content?: unknown };
		if (typeof msg.content === "string") return msg.content;
		if (Array.isArray(msg.content)) {
			return msg.content
				.map((p) => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
				.join("\n");
		}
		return "";
	};

	/**
	 * 会话树里的开场白条目：pi 用 custom_message 落盘，不是 type=message + role=custom。
	 * 旧逻辑只认 message 形，导致 greetIdx 永远 -1 → 切换时直接 append，叠出 #1#2#3#4。
	 */
	type BranchEntry = {
		id: string;
		parentId?: string | null;
		type: string;
		customType?: string;
		message?: { role?: string; customType?: string; content?: unknown };
	};
	const isGreetingEntry = (e: BranchEntry): boolean => {
		if (e.type === "custom_message" && e.customType === "rp-greeting") return true;
		if (e.type === "message" && e.message?.role === "custom" && e.message?.customType === "rp-greeting") {
			return true;
		}
		return false;
	};
	/**
	 * 退到「第一条开场白」之前，使新开场白成为同级 sibling（界面上同一条记录被替换，而不是往下叠楼）。
	 * @returns "injected" = 已由 newSession/session_start 注入，调用方勿再 sendMessage；
	 *          "ready" = 叶已就位，调用方可 inject；"cancelled" = 用户取消。
	 */
	const navigateBeforeGreetings = async (
		ctx: { navigateTree: (id: string, o: { summarize: boolean }) => Promise<{ cancelled: boolean }>; newSession: () => Promise<{ cancelled: boolean }> },
		branch: BranchEntry[],
	): Promise<"injected" | "ready" | "cancelled"> => {
		const greets = branch.filter(isGreetingEntry);
		if (greets.length === 0) return "ready";
		const first = greets[0];
		const parentId = first.parentId ?? null;
		if (parentId) {
			const result = await ctx.navigateTree(parentId, { summarize: false });
			return result.cancelled ? "cancelled" : "ready";
		}
		// 开场白是树根：无 parent 可导航 → 新会话（session_start 按已更新的 greetingIndex 注入一条）
		const result = await ctx.newSession();
		return result.cancelled ? "cancelled" : "injected";
	};

	// 主舞台演出（roleplay / agent）与旁路助手（@助手）均已统一迁入梨园原生内核 src/kernel/loop.ts；
	// 本扩展仅保留会话初始化缓存同步、MCP/分支同步与 CLI 斜杠命令外壳。

	// ---------- 会话生命周期 ----------

	pi.on("session_start", async (event, ctx) => {
		if (process.env.RP_DEBUG) console.error(`[rp-debug] session_start fired（v-f1）`);
		try {
			const configPath = resolveConfigPath(ctx.cwd);
			appCwd = ctx.cwd;
			if (existsSync(configPath)) {
				const raw = { ...DEFAULT_CONFIG, ...(JSON.parse(readFileSync(configPath, "utf8")) as Partial<RpConfig>) };
				// 旧 lorebook 单本 → lorebooks[]；与 REST loadConfig 一致
				config = setMountedLorebooks(raw, mountedLorebookPaths(raw));
			}
			// 无工作区独立会话：不装载任何卡/世界书/面板、不向树写入 rp-card、不注开场白、不弹「RP 模式已装载」，仅同步 MCP 外设
			if (isGlobalSessionDir(ctx.sessionManager.getSessionDir?.())) {
				card = {
					name: "梨园助手",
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
				};
				entries = [];
				state = defaultState();
				stateFile = "";
				panels = {};
				panelsFile = "";
				if (!restoreMcpFromBranch(ctx.sessionManager)) {
					sessionMcpEnabled = defaultSessionEnabledIds(ctx.cwd);
					snapshotMcpEnabled();
				}
				syncMcpNonBlocking();
				resetDisplayTagExtras();
				return;
			}
			const v3Ws = resolveWorkspace(ctx.cwd, config.workspace ?? config.card);
			if (v3Ws) {
				const wsData = readWorkspaceCardData(v3Ws.dir);
				card = wsData.card;
				entries = wsData.loreEntries;
			} else {
				const cardAbs = resolvePath(ctx.cwd, config.card);
				if (existsSync(cardAbs)) {
					card = loadCardFile(cardAbs);
				} else {
					card = {
						name: "梨园",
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
					};
				}

				// 世界书只来自「已挂载的独立书（0..N 本）」；
				// 卡内 character_book 不自动进上下文，单局新增设定归项目资产。
				const fileGroups: LorebookEntry[][] = [];
				for (const rel of mountedLorebookPaths(config)) {
					const abs = resolvePath(ctx.cwd, rel);
					if (existsSync(abs)) fileGroups.push(loadLorebookFile(abs));
				}
				const fileEntries = mergeEntries(...fileGroups);
				entries = applyDisabledLore(fileEntries, config.disabledLore);
			}

			stateFile = chatDataPath(ctx.cwd, ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId(), "state");
			state = loadState(stateFile);
			// fork 出的新会话文件没有状态缓存：从复制过来的剧情分支快照恢复
			if (JSON.stringify(state) === JSON.stringify(defaultState()) && restoreStateFromBranch(ctx.sessionManager)) {
				saveState(stateFile, state);
			}
			// 面板同款装载：缓存缺失（fork/新拉起）时从剧情分支快照恢复
			panelsFile = chatDataPath(ctx.cwd, ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId(), "panels");
			panels = loadPanels(panelsFile);
			if (Object.keys(panels).length === 0 && restorePanelsFromBranch(ctx.sessionManager)) {
				savePanels(panelsFile, panels);
			}
			// 知识库挂载恢复：挂载关系只存会话树（无磁盘缓存），从剧情分支快照恢复
			// MCP 启用集：有会话树快照则恢复（续接/fork）；否则用项目「新对话默认」（发现项默认全关）
			if (!restoreMcpFromBranch(ctx.sessionManager)) {
				sessionMcpEnabled = defaultSessionEnabledIds(ctx.cwd);
				snapshotMcpEnabled();
			}
			// 素材可能已变，允许重新初始化（有磁盘缓存，代价极低）

			// MCP 外设：先捕获初始活跃工具集，再非阻塞挂载已连接工具并后台对账未连接的服务器
			if (rpMode) {
				savedTools = pi.getActiveTools();
			}
			syncMcpNonBlocking();

			// 双 system：剧情含预设 system 块；非剧情不含——会话内各自字节稳定（D8）
			rebuildSystemPrompts(ctx.cwd);

			if (rpMode) {
				applyRpToolset();
			}

			// 会话-卡绑定（PLAN-PHASE3 §2.1）：会话文件声明属于哪张卡。
			// - 无标记 → 写入当前卡
			// - 已有标记：保留原绑定，绝不在 session_start 重写为当前卡
			//   （否则「打开一次旧卡会话」会把该会话偷到新卡名下，历史串卡）
			try {
				const cardEntries = ctx.sessionManager
					.getEntries()
					.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "rp-card") as Array<{
					type: string;
					customType?: string;
					data?: { card?: string; name?: string };
				}>;
				const last = cardEntries[cardEntries.length - 1];
				const bound = last?.data?.card;
				if (!bound) {
					pi.appendEntry("rp-card", { card: config.card, name: card.name });
					if (process.env.RP_DEBUG) {
						console.error(`[rp-card] 补写卡标记：${card.name} ← ${config.card}`);
					}
				} else if (bound !== config.card && process.env.RP_DEBUG) {
					console.error(`[rp-card] 会话已绑定「${bound}」，当前卡「${config.card}」——不重写（防串卡）`);
				}
			} catch (err) {
				// 会话不可写的极早期生命周期：跳过，不影响游玩
				if (process.env.RP_DEBUG) {
					console.error(`[rp-card] 写入失败：${err instanceof Error ? err.message : String(err)}`);
				}
			}

			// 新会话注入开场白（既定第一条消息，参与 LLM 上下文并在 TUI 显示）。
			// agent 子项目不注：first_mes 在那里只落盘 story/000-开场.md，不进讨论树（docs/PLAN-AGENT-MODE.md §四·问 3）。
			if (rpMode && chatModeOfSessionDir(ctx.sessionManager.getSessionDir()) !== "agent") {
				const hasHistory = ctx.sessionManager
					.getEntries()
					.some((e: { type: string }) => e.type === "message" || e.type === "custom_message");
				if (!hasHistory) {
					const picked = resolveGreetingSelection(card, config, v3Ws?.meta);
					if (picked) {
						pi.sendMessage({
							customType: "rp-greeting",
							content: picked.text,
							display: true,
							details: {
								rpGreeting: {
									index: picked.index,
									total: picked.total,
									fullIndex: picked.fullIndex,
								},
							},
						});
					}
				}
			}

			const mcpNote = mcpToolNames.length ? `，MCP ${mcpToolNames.length}` : "";
			notify(ctx, `RP 模式：${card.name} 已装载（世界书 ${entries.length} 条${mcpNote}）`);
		} catch (err) {
			if (process.env.RP_DEBUG) {
				console.error(`[rp-debug] session_start 装载失败：`, err);
			}
			notify(ctx, `RP 素材装载失败：${err instanceof Error ? err.message : String(err)}`, "error");
		}
	});

	/** 重置显示层额外折叠标签（V3 原生预设不再使用旧块折叠扫描） */
	const refreshDisplayTagExtras = () => {
		resetDisplayTagExtras();
	};

	/**
	 * 预设宏求值 + 变量表快照。
	 *
	 * 原先还负责拼两套 system prompt（buildSystemPrompt）——那部分随 director.ts
	 * 整体删除（harness 重做 2026-08-02）。
	 *
	 * 8/15：预设侧那点残余（按序求值 system 块、留 setvar 变量表、预演 postHistory
	 * 宏支持度）也全部退场——任务一（228057b）把预设装配整体搬进 src/preset-assemble.ts，
	 * 跨块 setvar/getvar 由装配器负责，本处的求值产物已无任何消费者
	 * （presetSystemBlocksEvaled 只写不读；presetHasEnabledBlocks / evalPostHistoryBlocks
	 * 定义完零调用）。它们唯一还在做的事是调用 `enabledBlocks`——那个函数同在 228057b
	 * 被删，于是每次热更新必抛 `_preset.enabledBlocks is not a function`。删掉即修复。
	 */
	const rebuildSystemPrompts = (_cwd: string) => {
		if (!card) return;
		refreshDisplayTagExtras();
	};

	// 主舞台演出已直接走梨园统一内核（src/kernel/loop.ts），不再经 pi 扩展事件桥接。
	pi.on("session_shutdown", async (event) => {
		extensionDisposed = true;
		if ((event as { reason?: string } | undefined)?.reason === "quit") {
			await getMcpHub(appCwd).closeAll();
		}
	});

	// 树导航后：账本与面板随剧情位置回退（快照存在树里，导航到哪就恢复到哪）
	pi.on("session_tree", async (_event, ctx) => {
		if (!rpMode) return;
		const sessionChatDir = chatDirOfSessionDir(ctx.sessionManager.getSessionDir());
		const isV3Ws = Boolean(
			(sessionChatDir && isV3WorkspaceDir(sessionChatDir)) ||
				resolveWorkspace(appCwd, config.workspace || config.card),
		);
		// V3 工作区下，`.liyuan/state/state.json` 为双模式共享唯一实时真相，由 server/main.ts
		// 仅在扮演显式分支导航时通过 WorkspaceStateStore 精准对齐；此处严禁写回，避免写作模式
		// 树导航（树上无 rp-state）误将共享 state.json 清空！
		let restored = false;
		if (!isV3Ws) {
			restored = restoreStateFromBranch(ctx.sessionManager);
			if (!restored) state = defaultState();
			if (stateFile) saveState(stateFile, state);
			// 旧单文件卡面板同步回退：无快照 = 该剧情点尚无面板，清空（落盘触发前端页签同步）
			if (!restorePanelsFromBranch(ctx.sessionManager)) panels = {};
			if (panelsFile) savePanels(panelsFile, panels);
		}
		// 知识库挂载同步回退：无快照 = 该剧情点尚无挂载
		// MCP 启用集随剧情位置：无快照回落到新对话默认
		if (!restoreMcpFromBranch(ctx.sessionManager)) {
			sessionMcpEnabled = defaultSessionEnabledIds(appCwd);
		}
		syncMcpNonBlocking();
		if (rpMode) applyRpToolset();
		if (!isV3Ws) {
			notify(ctx, restored ? "世界状态已随剧情位置同步（/state 查看）" : "已回到无状态记录的剧情点，账本已清空");
		}
	});

	// ---------- 命令 ----------

	pi.registerCommand("reroll", {
		description: cmdDesc("reroll"),
		handler: async (args, ctx) => {
			const newText = (args ?? "").trim();
			// 无参：由 server/main 拦截走 ST sibling 变体（agent.continue）。此处若仍被调用则提示。
			if (!newText) {
				notify(
					ctx,
					"无参 /reroll 应由 Web 宿主处理；若你看到这条，请用气泡左右箭头或再发一次 /reroll。",
					"warning",
				);
				return;
			}
			const branch = storyBranch(ctx.sessionManager.getBranch()) as Array<{
				id: string;
				type: string;
				message?: { role?: string; content?: unknown };
			}>;
			let lastUserIdx = -1;
			for (let i = branch.length - 1; i >= 0; i--) {
				if (branch[i].type === "message" && branch[i].message?.role === "user") {
					lastUserIdx = i;
					break;
				}
			}
			if (lastUserIdx < 0) {
				notify(ctx, "没有可重新生成的回合（需要先有一条用户输入）", "error");
				return;
			}
			// 有参：编辑用户输入后整轮重来。
			// 必须 navigateTree(最后一条 user)：pi 会把 leaf 设为该 user 的 parent，
			// 保留开场白/此前各轮；旧 user+回复进旁支。
			// 切勿 navigateTree(user 的前一条)：若前一条是 rp-greeting（custom_message），
			// navigateTree 会对 custom 再退一层到 parent=null，前面的对话整段消失。
			const result = await ctx.navigateTree(branch[lastUserIdx].id, { summarize: false });
			if (result.cancelled) return;
			pi.sendUserMessage(newText);
			notify(ctx, "已按编辑后的消息重新生成；原输入与回复保留在会话树。");
		},
	});

	pi.registerCommand("rewind", {
		description: cmdDesc("rewind"),
		handler: async (args, ctx) => {
			const n = Math.max(1, Number.parseInt((args ?? "").trim(), 10) || 1);
			const isAgent = chatModeOfSessionDir(ctx.sessionManager.getSessionDir()) === "agent";
			const rawBranch = ctx.sessionManager.getBranch() as Array<{
				id: string;
				parentId?: string | null;
				type: string;
				message?: { role?: string };
			}>;
			const branch = (isAgent ? rawBranch : storyBranch(rawBranch)) as Array<{
				id: string;
				parentId?: string | null;
				type: string;
				message?: { role?: string };
			}>;
			// 只数用户轮
			const userIdxs = branch
				.map((e, i) =>
					e.type === "message" && e.message?.role === "user" && (isAgent || !isBackstageText(extractText(e.message))) ? i : -1,
				)
				.filter((i) => i >= 0);
			if (userIdxs.length < n) {
				notify(ctx, `没有足够的用户轮可回退（当前只有 ${userIdxs.length} 轮）`, "error");
				return;
			}
			const targetUserIdx = userIdxs[userIdxs.length - n];
			const targetUser = branch[targetUserIdx];
			if (isAgent) {
				const chatDir = chatDirOfSessionDir(ctx.sessionManager.getSessionDir());
				if (chatDir) {
					try {
						if (isV3WorkspaceDir(chatDir)) {
							const repo = new WorkspaceRepo(chatDir);
							const all = repo.list();
							let hitIdx = -1;
							for (let i = all.length - 1; i >= 0; i--) {
								if (all[i]!.turnId === targetUser.id) {
									hitIdx = i;
									break;
								}
							}
							if (hitIdx >= 0) {
								const fileTarget = all[hitIdx - 1];
								if (fileTarget) {
									repo.restore(fileTarget.id, { scope: "story", actor: "agent" });
								} else {
									for (const f of listStoryFiles(storyDirectory(chatDir))) {
										try { rmSync(join(storyDirectory(chatDir), f.name)); } catch {}
									}
									repo.commit({ actor: "agent", message: "回退清空首轮正文" });
								}
								invalidateWorkspaceRecapIfStale(chatDir);
							}
						} else {
							const history = new StoryHistory(chatDir);
							const all = history.list();
							const hit = all.find((c) => c.turnId === targetUser.id);
							if (hit) {
								const idx = all.findIndex((c) => c.id === hit.id);
								const fileTarget = all[idx - 1];
								if (fileTarget) history.restore(fileTarget.id);
								else {
									for (const f of listStoryFiles(storyDirectory(chatDir))) {
										try { rmSync(join(storyDirectory(chatDir), f.name)); } catch {}
									}
								}
							}
						}
					} catch {}
				}
				// agent 模式：退到目标 user 的 parent（回到该次输入之前的状态）
				const parent = targetUser.parentId ?? null;
				if (parent === null) {
					ctx.sessionManager.resetLeaf();
					notify(ctx, `已回退 ${n} 轮，回到初始状态。`);
				} else {
					const result = await ctx.navigateTree(parent, { summarize: false });
					if (!result.cancelled) {
						notify(ctx, `已回退 ${n} 轮。被回退的内容保留在会话树里，从这里继续。`);
					}
				}
				return;
			}
			// 扮演模式：导航到目标用户消息本身：leaf → 该 user 的 parent（保留开场白与更早轮次）。
			const result = await ctx.navigateTree(targetUser.id, { summarize: false });
			if (!result.cancelled) {
				notify(ctx, `已回退 ${n} 个用户轮。被回退的内容保留在会话树里（可再导航回去），从这里继续。`);
			}
		},
	});

	/** 删掉最后一条角色回复，叶子停在最后一条用户消息上（可编辑后再发 /reroll） */
	pi.registerCommand("drop", {
		description: cmdDesc("drop"),
		handler: async (_args, ctx) => {
			const isAgent = chatModeOfSessionDir(ctx.sessionManager.getSessionDir()) === "agent";
			const rawBranch = ctx.sessionManager.getBranch() as Array<{
				id: string;
				parentId?: string | null;
				type: string;
				message?: { role?: string; customType?: string };
			}>;
			const branch = (isAgent ? rawBranch : storyBranch(rawBranch)) as Array<{
				id: string;
				parentId?: string | null;
				type: string;
				message?: { role?: string; customType?: string };
			}>;
			let lastUserIdx = -1;
			for (let i = branch.length - 1; i >= 0; i--) {
				if (branch[i].type === "message" && branch[i].message?.role === "user") {
					lastUserIdx = i;
					break;
				}
			}
			if (lastUserIdx < 0) {
				notify(ctx, "没有可删除的角色回复（尚无用户消息）", "error");
				return;
			}
			// 用户消息之后必须还有助手/开场/报错等，否则没什么可 drop
			const after = branch.slice(lastUserIdx + 1).some(
				(e) =>
					e.type === "message" &&
					(e.message?.role === "assistant" || e.message?.role === "custom" || e.message?.role === "toolResult"),
			);
			if (!after) {
				notify(ctx, "最后一轮还没有回复可删", "error");
				return;
			}
			const targetUserId = branch[lastUserIdx].id;
			if (isAgent) {
				const chatDir = chatDirOfSessionDir(ctx.sessionManager.getSessionDir());
				if (chatDir) {
					try {
						if (isV3WorkspaceDir(chatDir)) {
							const repo = new WorkspaceRepo(chatDir);
							const all = repo.list();
							let hitIdx = -1;
							for (let i = all.length - 1; i >= 0; i--) {
								if (all[i]!.turnId === targetUserId) {
									hitIdx = i;
									break;
								}
							}
							if (hitIdx >= 0) {
								const fileTarget = all[hitIdx - 1];
								if (fileTarget) {
									repo.restore(fileTarget.id, { scope: "story", actor: "agent" });
								} else {
									for (const f of listStoryFiles(storyDirectory(chatDir))) {
										try { rmSync(join(storyDirectory(chatDir), f.name)); } catch {}
									}
									repo.commit({ actor: "agent", message: "撤回首轮正文" });
								}
								invalidateWorkspaceRecapIfStale(chatDir);
							}
						} else {
							const history = new StoryHistory(chatDir);
							const all = history.list();
							const hit = all.find((c) => c.turnId === targetUserId);
							if (hit) {
								const idx = all.findIndex((c) => c.id === hit.id);
								const fileTarget = all[idx - 1];
								if (fileTarget) history.restore(fileTarget.id);
								else {
									for (const f of listStoryFiles(storyDirectory(chatDir))) {
										try { rmSync(join(storyDirectory(chatDir), f.name)); } catch {}
									}
								}
							}
						}
					} catch {}
				}
			}
			const result = await ctx.navigateTree(targetUserId, { summarize: false });
			if (!result.cancelled) {
				notify(ctx, isAgent ? "已删除最后一条讨论回复或报错；你的输入仍在，可编辑或点重新生成。" : "已删除最后一条角色回复；你的输入仍在，可编辑后发送或点「重新生成」。");
			}
		},
	});

	/**
	 * 采用用户改写的角色正文：退到最后一条用户消息，注入 rp-edited-reply（显示为叙事）。
	 * 上下文钩子会把该 custom 转成 assistant，避免进 LLM 时被当成 user。
	 * 也可改写当前开场白（仅未开聊时）。
	 */
	pi.registerCommand("editreply", {
		description: cmdDesc("editreply"),
		handler: async (args, ctx) => {
			const text = (args ?? "").trim();
			if (!text) {
				notify(ctx, "用法：/editreply <改写后的正文>", "error");
				return;
			}
			const branch = storyBranch(ctx.sessionManager.getBranch()) as Array<{
				id: string;
				parentId?: string | null;
				type: string;
				message?: { role?: string; customType?: string };
			}>;
			let lastUserIdx = -1;
			for (let i = branch.length - 1; i >= 0; i--) {
				if (branch[i].type === "message" && branch[i].message?.role === "user") {
					lastUserIdx = i;
					break;
				}
			}
			if (lastUserIdx >= 0) {
				// 退到最后一条用户消息本身（不是 parent），丢弃其后的角色回复（旧回复进旁支）
				// 用 branch() 而非 navigateTree()：后者会退到 user 的 parent 并把 user 本身也丢掉
				ctx.sessionManager.branch(branch[lastUserIdx].id);
				// 注入改写后的角色回复（显示为叙事通道）
				pi.sendMessage({ customType: "rp-edited-reply", content: text, display: true });
				notify(ctx, "已采用你改写的角色回复（原回复保留在会话树）。");
				return;
			}
			// 无用户消息：尝试改开场白（custom_message 形）
			if (!branch.some(isGreetingEntry)) {
				notify(ctx, "没有可改写的角色回复或开场白", "error");
				return;
			}
			const nav = await navigateBeforeGreetings(ctx, branch);
			if (nav === "cancelled") return;
			if (nav === "injected") {
				// newSession 已注入默认开场白：再覆盖为改写正文
				// 新会话只有一条 greeting，再 navigate 到其 parent 不可能 → 直接叠一层 sibling 需 reset。
				// 改写路径：newSession 后 leaf 在新 greeting 上，再 edit 用 inject 会叠；此处简单 notify 请用户重开。
				notify(ctx, "已新开会话；请在气泡内再次修改开场白以采用改写。", "warning");
				return;
			}
			// 开场白改写仍用 greeting 通道展示
			pi.sendMessage({ customType: "rp-greeting", content: text, display: true });
			notify(ctx, "已采用你改写的开场白。");
		},
	});

	/** 切换开场白：未开聊时即时替换；已开聊只写配置给下次新会话 */
	pi.registerCommand("greeting", {
		description: cmdDesc("greeting"),
		handler: async (args, ctx) => {
			if (!card) {
				notify(ctx, "角色卡未装载", "error");
				return;
			}
			const pool = [card.firstMes, ...card.alternateGreetings].filter((t) => typeof t === "string" && t.trim());
			if (pool.length === 0) {
				notify(ctx, "本卡没有开场白", "error");
				return;
			}
			const raw = (args ?? "").trim().toLowerCase();
			const cur = config.greetingIndex ?? 0;
			let idx = cur;
			if (!raw || raw === "next") idx = (cur + 1) % pool.length;
			else if (raw === "prev") idx = (cur - 1 + pool.length) % pool.length;
			else {
				const n = Number.parseInt(raw, 10);
				if (!Number.isFinite(n)) {
					notify(ctx, "用法：/greeting [序号|next|prev]（序号从 0 起）", "error");
					return;
				}
				idx = Math.max(0, Math.min(pool.length - 1, n));
			}
			// 落盘 + 内存（须在 newSession 之前，session_start 读最新 index）
			const cwd = ctx.cwd || appCwd;
			const configPath = resolveConfigPath(cwd);
			try {
				const disk = existsSync(configPath)
					? (JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>)
					: {};
				disk.greetingIndex = idx;
				writeFileSync(configPath, `${JSON.stringify(disk, null, "\t")}\n`, "utf8");
			} catch (err) {
				notify(ctx, `写入配置失败：${err instanceof Error ? err.message : String(err)}`, "error");
				return;
			}
			config = { ...config, greetingIndex: idx };

			const branch = storyBranch(ctx.sessionManager.getBranch()) as BranchEntry[];
			const hasUser = branch.some(
				(e) => e.type === "message" && e.message?.role === "user" && !isBackstageText(extractText(e.message)),
			);
			if (hasUser) {
				notify(ctx, `已选定开场白 ${idx + 1}/${pool.length}，当前会话已开聊，下次新会话生效。`);
				return;
			}

			// 未开聊：退到开场白之前再注入 → 界面上同一条位置被替换（旧文案进会话树旁支）
			const nav = await navigateBeforeGreetings(ctx, branch);
			if (nav === "cancelled") return;
			if (nav === "injected") {
				notify(ctx, `已切换开场白 ${idx + 1}/${pool.length}`);
				return;
			}
			if (config.greeting !== false) {
				pi.sendMessage({ customType: "rp-greeting", content: buildGreeting(card, config), display: true });
			}
			notify(ctx, `已切换开场白 ${idx + 1}/${pool.length}`);
		},
	});

	pi.registerCommand("branch", {
		description: cmdDesc("branch"),
		handler: async (_args, ctx) => {
			const branch = ctx.sessionManager.getBranch() as Array<{ id: string }>;
			if (branch.length === 0) {
				notify(ctx, "会话为空，无从分支", "error");
				return;
			}
			const leaf = branch[branch.length - 1];
			const result = await ctx.fork(leaf.id, { position: "at" });
			if (!result.cancelled) {
				notify(ctx, "已从当前剧情点开出新分支（新会话文件）；原剧情线完整保留。");
			}
		},
	});

	/** 会话树 entries → 世界线用的轻量结构 */
	const treeEntriesLite = (sm: {
		getEntries: () => Array<Record<string, unknown>>;
	}): TreeEntryLite[] =>
		sm.getEntries().map((e) => ({
			id: String(e.id),
			parentId: (e.parentId as string | null) ?? null,
			type: String(e.type),
			...(typeof e.customType === "string" ? { customType: e.customType } : {}),
			...(e.data !== undefined ? { data: e.data } : {}),
			...(typeof e.timestamp === "string" ? { timestamp: e.timestamp } : {}),
		}));

	const worldlineSnapshot = (sm: {
		getEntries: () => Array<Record<string, unknown>>;
		getBranch: () => Array<{ id: string }>;
		getLeafId: () => string | null;
		getSessionId: () => string;
		getSessionDir?: () => string;
	}) => {
		const sid = sm.getSessionId();
		const meta = loadWorldlineMeta(chatDataPath(appCwd, sm.getSessionDir?.(), sid, "worldline"));
		const entries = treeEntriesLite(sm);
		const saves = extractSaves(entries, meta);
		const leafId = sm.getLeafId();
		const { ancestorsOf, branchIdsFromLeaf } = buildAncestryIndex(entries);
		const branchIds = branchIdsFromLeaf(leafId);
		const view = buildWorldlineView(saves, meta, branchIds, leafId);
		return { meta, entries, saves, leafId, ancestorsOf, branchIds, view };
	};

	// ---------- 世界线：/store /back /line ----------

	pi.registerCommand("store", {
		description: cmdDesc("store"),
		handler: async (args, ctx) => {
			const sm = ctx.sessionManager as {
				getEntries: () => Array<Record<string, unknown>>;
				getBranch: () => Array<{ id: string }>;
				getLeafId: () => string | null;
				getSessionId: () => string;
			};
			const nameArg = (args ?? "").trim();
			const name = nameArg || defaultSaveName();
			const { saves, branchIds, ancestorsOf } = worldlineSnapshot(sm);
			const prev = latestSaveOnBranch(saves, branchIds);
			const data = planNewSave({
				name,
				prevOnBranch: prev,
				branchEntryIds: branchIds,
				allSaves: saves,
				ancestorsOf,
			});
			// 钉档前再刷一次账本/面板快照，保证 /back 到此点时状态对齐
			snapshotState();
			snapshotPanels();
			pi.appendEntry(RP_SAVE_TYPE, data);
			const lineNote =
				data.forkFromSaveId && data.worldlineName !== prev?.worldlineName
					? `（新世界线：${data.worldlineName}）`
					: `（${data.worldlineName}）`;
			notify(ctx, `已存档「${data.name}」${lineNote}`);
		},
	});

	pi.registerCommand("back", {
		description: cmdDesc("back"),
		handler: async (args, ctx) => {
			const sm = ctx.sessionManager as {
				getEntries: () => Array<Record<string, unknown>>;
				getBranch: () => Array<{ id: string }>;
				getLeafId: () => string | null;
				getSessionId: () => string;
			};
			const { saves, branchIds } = worldlineSnapshot(sm);
			const q = (args ?? "").trim();
			const target = q ? findSave(saves, q) : latestSaveOnBranch(saves, branchIds) ?? saves.sort((a, b) => b.createdAt - a.createdAt)[0];
			if (target) {
				const result = await ctx.navigateTree(target.entryId, { summarize: false });
				if (!result.cancelled) {
					notify(ctx, `已回到存档「${target.name}」（${target.worldlineName}）。`);
				}
				return;
			}
			// 回退兜底：允许直接按 /line 显示的节点 ID 前缀跳转
			if (q.length >= 6) {
				const hit = sm.getEntries().find((e) => String(e.id) === q || String(e.id).startsWith(q));
				if (hit) {
					const result = await ctx.navigateTree(String(hit.id), { summarize: false });
					if (!result.cancelled) notify(ctx, `已跳转到节点 ${String(hit.id).slice(0, 8)}。`);
					return;
				}
			}
			notify(ctx, q ? `找不到存档或节点「${q}」。用 /line 查看世界线。` : "尚无存档。用 /line 查看节点，或 /back <节点ID> 跳转。", "error");
		},
	});

	pi.registerCommand("line", {
		description: cmdDesc("line"),
		handler: async (_args, ctx) => {
			const sm = ctx.sessionManager as {
				getEntries: () => Array<Record<string, unknown>>;
				getBranch: () => Array<{ id: string }>;
				getLeafId: () => string | null;
				getSessionId: () => string;
				getSessionDir?: () => string;
			};
			const sid = sm.getSessionId();
			const meta = loadWorldlineMeta(chatDataPath(appCwd, sm.getSessionDir?.(), sid, "worldline"));
			const extractText = (c: unknown): string =>
				typeof c === "string"
					? c
					: Array.isArray(c)
						? c.map((p) => (p && typeof p === "object" && (p as { type?: string }).type === "text" ? String((p as { text?: string }).text ?? "") : "")).filter(Boolean).join(" ")
						: "";
			const autoEntries: AutoTreeEntry[] = sm.getEntries().map((e) => {
				const msg = e.message as { role?: string; customType?: string; content?: unknown; stopReason?: string; errorMessage?: string } | undefined;
				const role = e.type === "message" && typeof msg?.role === "string" ? msg.role : undefined;
				const customType = typeof e.customType === "string" ? e.customType : typeof msg?.customType === "string" ? msg.customType : undefined;
				const text = e.type === "message" ? extractText(msg?.content) : e.type === "custom_message" ? extractText(e.content) : undefined;
				const stopReason = typeof msg?.stopReason === "string" ? msg.stopReason : undefined;
				const isError = Boolean(msg?.errorMessage || stopReason === "error" || stopReason === "aborted");
				return {
					id: String(e.id),
					parentId: (e.parentId as string | null) ?? null,
					type: String(e.type),
					...(role ? { role } : {}),
					...(customType ? { customType } : {}),
					...(e.data !== undefined ? { data: e.data } : {}),
					...(text ? { text } : {}),
					...(stopReason ? { stopReason } : {}),
					...(isError ? { isError: true } : {}),
					...(typeof e.timestamp === "string" ? { timestamp: e.timestamp } : {}),
				};
			});
			const graph = buildAutoWorldlineGraph(autoEntries, meta, sm.getLeafId());
			notify(ctx, formatAutoWorldlineText(graph));
		},
	});

	// MCP 热同步（面板改配置后 REST 经命令桥调用）：重连 + 注册新工具 + 刷新活跃集。
	// system prompt 索引仍要等会话 reload 才更新（D8）；工具列表当轮即可用。
	pi.registerCommand("mcpsync", {
		description: "同步 MCP 服务器连接（扩展能力面板改配置后由系统自动调用）",
		handler: async (_args, ctx) => {
			try {
				const statuses = await syncMcp();
				const ok = statuses.filter((s) => s.enabled && s.status === "connected").length;
				const bad = statuses.filter((s) => s.enabled && s.status === "error").length;
				notify(
					ctx,
					`MCP 已同步：本对话启用 ${sessionMcpEnabled.length} · 在线 ${ok}${bad ? ` · 失败 ${bad}` : ""} · 工具 ${mcpToolNames.length}`,
					bad ? "warning" : "info",
				);
			} catch (err) {
				notify(ctx, `MCP 同步失败：${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});

	// 本对话开关 MCP（agent 绑会话）：/mcpset <id> on|off  ·  /mcpset 列出
	pi.registerCommand("mcpset", {
		description: "本对话启用/关闭 MCP 服务器，用法 /mcpset <id> on|off",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			if (!raw) {
				notify(
					ctx,
					sessionMcpEnabled.length
						? `本对话已启用 MCP：${sessionMcpEnabled.join("、")}`
						: "本对话未启用任何 MCP（扩展能力面板可开；发现项默认全关）",
				);
				return;
			}
			const m = /^(\S+)\s+(on|off|1|0|true|false)$/i.exec(raw);
			if (!m) {
				notify(ctx, "用法：/mcpset <服务器id> on|off");
				return;
			}
			const id = sanitizeServerId(m[1]);
			const on = /^(on|1|true)$/i.test(m[2]);
			if (!id) {
				notify(ctx, "无效的服务器 id");
				return;
			}
			const next = on
				? [...new Set([...sessionMcpEnabled, id])]
				: sessionMcpEnabled.filter((x) => x !== id);
			try {
				if (!on) await getMcpHub(appCwd).disconnect(id);
				await syncMcp(next);
				// 开关后就地重装 system prompt 索引（同会话内 MCP 段可变；其余仍稳定）
				if (card) rebuildSystemPrompts(appCwd);
				notify(ctx, on ? `本对话已启用 MCP「${id}」（工具 ${mcpToolNames.length}）` : `本对话已关闭 MCP「${id}」`);
			} catch (err) {
				notify(ctx, `MCP 切换失败：${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});

	/**
	 * 热更新配置与素材（不重放 session_start）：
	 * 身份/语言/世界书挂载/预设/卡字段改完后，REST 走 softRefresh，避免 VPS 上整会话 reload 卡 1s+。
	 * 不碰 state/panels/会话树；只重装 config + card + lore + preset + system prompt + 工具集。
	 */
	const hotReloadMaterials = (cwd: string) => {
		const configPath = resolveConfigPath(cwd);
		if (existsSync(configPath)) {
			const raw = { ...DEFAULT_CONFIG, ...(JSON.parse(readFileSync(configPath, "utf8")) as Partial<RpConfig>) };
			config = setMountedLorebooks(raw, mountedLorebookPaths(raw));
		}
		const v3Ws = resolveWorkspace(cwd, config.workspace ?? config.card);
		if (v3Ws) {
			const wsData = readWorkspaceCardData(v3Ws.dir);
			card = wsData.card;
			entries = wsData.loreEntries;
		} else {
			const cardAbs = resolvePath(cwd, config.card);
			if (existsSync(cardAbs)) {
				card = loadCardFile(cardAbs);
			} else {
				card = {
					name: "梨园",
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
				};
			}
			const fileGroups: LorebookEntry[][] = [];
			for (const rel of mountedLorebookPaths(config)) {
				const abs = resolvePath(cwd, rel);
				if (existsSync(abs)) fileGroups.push(loadLorebookFile(abs));
			}
			const fileEntries = mergeEntries(...fileGroups);
			entries = applyDisabledLore(fileEntries, config.disabledLore);
		}
		rebuildSystemPrompts(cwd);
		if (rpMode) applyRpToolset();
	};

	pi.registerCommand("rprefresh", {
		description: "热更新 RP 配置与素材（身份/世界书/预设等，不重装会话）",
		handler: async (_args, ctx) => {
			try {
				hotReloadMaterials(ctx.cwd || appCwd);
				// 静默：REST 会 notify；TUI 下给一句确认
				if (process.env.RP_DEBUG) notify(ctx, "rprefresh ok");
			} catch (err) {
				notify(ctx, `热更新失败：${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});

	pi.registerCommand("state", {
		description: cmdDesc("state"),
		handler: async (_args, ctx) => {
			if (stateFile) {
				try {
					state = { ...defaultState(), ...loadState(stateFile) };
				} catch {
					/* 读盘失败回落内存态 */
				}
			}
			notify(ctx, formatState(state));
		},
	});

	pi.registerCommand("lore", {
		description: cmdDesc("lore"),
		handler: async (args, ctx) => {
			const hits = searchEntries(entries, args ?? "", 5);
			notify(
				ctx,
				hits.length
					? hits.map((h) => `${h.entry.comment || h.entry.keys[0]}（score ${h.score}）`).join("；")
					: "无命中",
			);
		},
	});
}
