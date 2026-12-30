/**
 * 梨园进程内全量控制总线（CLI + 内部模型 `project_control` 共用）。
 *
 * 设计核心：
 * - 不起 HTTP 端口、不走 Cookie 鉴权，直接用内存 req/res 适配器调用 `handleApiRequest`，
 *   与 Web REST（`server/rest.ts` / `rest-workspace.ts`）保持 100% 单一事实来源；
 * - 补齐原本仅存在于 WS 帧或 HTTP 外层的少数控制端点（`GET /api/status`、`POST /api/mode`、
 *   `POST /api/sessions/new`、`POST /api/sessions/open`、`GET/POST /api/access/*`、`POST /api/mcp/sync-now`）；
 * - 提供凭据脱敏、操作风险分级（read / write / high）与容器切换类动作的「轮末安全交接」判定，
 *   保证内部模型在回合中可全权操控项目，又不破坏正在运行中的 AgentSession 与凭据安全。
 */

import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleApiRequest, type RestHost } from "./rest.ts";

export type ControlCaller = "cli" | "model";
export type ControlRiskLevel = "read" | "write" | "high";

export interface ControlExtraHost {
	/** 全量运行状态快照（工作区/模式/会话/模型/正文/上下文/导演备注） */
	getStatusSnapshot?: () => Promise<Record<string, unknown>> | Record<string, unknown>;
	/** 读取当前权威世界状态（V3 共享 WorkspaceStateStore + 格式化文本） */
	getStateSnapshot?: () => { state: unknown; formatted: string };
	/** 新建会话 */
	createSession?: (opts?: { name?: string; mode?: "roleplay" | "agent"; greeting?: string }) => Promise<Record<string, unknown>>;
	/** 切换到指定会话（按绝对路径或 1-based 序号或 id 前缀） */
	openSession?: (target: { path?: string; id?: string; index?: number }) => Promise<Record<string, unknown>>;
	/** 读取/修改 Web 访问密码状态 */
	accessStatus?: () => { enabled: boolean };
	setAccessPassword?: (password: string | null) => { enabled: boolean };
	/** 同步阻塞刷新并重连当前启用 MCP（消除首拍空窗） */
	syncMcpNow?: () => Promise<Record<string, unknown>>;
	/** 轮末安全交接队列：内部模型在流式回合内请求切换工作区/模式/会话时延后至本轮落盘后执行 */
	enqueueDeferredAction?: (label: string, run: () => Promise<string | void>) => void;
}

export interface InProcessApiResult {
	status: number;
	ok: boolean;
	headers: Record<string, string>;
	body: unknown;
	rawText?: string;
	binaryBytes?: number;
	deferred?: boolean;
}

export interface ControlCatalogEntry {
	group: string;
	method: "GET" | "POST" | "PUT" | "DELETE";
	path: string;
	summary: string;
	params?: string;
	risk: ControlRiskLevel;
	deferredInModelTurn?: boolean;
}

/**
 * 全项目实质控制面索引（供 `project_control(action="discover")` 与 CLI `/api help` 按需检索）。
 * 覆盖全部 28 个能力域，不含纯浏览器视觉/iframe 端点。
 */
export const CONTROL_API_CATALOG: readonly ControlCatalogEntry[] = [
	// 1. Status & Mode
	{ group: "status", method: "GET", path: "/api/status", summary: "Get full runtime status (workspace, mode, session, model, story count, context)", risk: "read" },
	{ group: "status", method: "POST", path: "/api/mode", summary: "Switch active workspace mode between roleplay and agent", params: '{"mode":"roleplay"|"agent"}', risk: "high", deferredInModelTurn: true },
	{ group: "status", method: "GET", path: "/api/commands", summary: "List registered slash commands", risk: "read" },
	{ group: "status", method: "POST", path: "/api/command", summary: "Run a slash command (e.g. /compact, /scribe, /roster; high risk)", params: '{"text":"/scribe"}', risk: "high" },

	// 2. V3 Workspace lifecycle
	{ group: "workspace", method: "GET", path: "/api/workspaces", summary: "List all V3 workspaces and active workspace ID", risk: "read" },
	{ group: "workspace", method: "POST", path: "/api/workspaces", summary: "Create a workspace (blank / from-archive / clone)", params: '{"action":"blank"|"from-archive"|"clone","name":"...","mode":"roleplay"|"agent","archivePath?":"...","sourceWorkspaceId?":"...","switch?":true}', risk: "write" },
	{ group: "workspace", method: "POST", path: "/api/workspaces/switch", summary: "Switch active workspace (optionally to a specific session file)", params: '{"workspaceId":"<id>","switchSession?":true,"sessionPath?":"..."}', risk: "high", deferredInModelTurn: true },
	{ group: "workspace", method: "GET", path: "/api/workspaces/sessions", summary: "List recent roleplay and writing sessions inside a specific workspace", params: '?workspaceId=<id>&limit=20', risk: "read" },
	{ group: "workspace", method: "POST", path: "/api/workspaces/rename", summary: "Rename a workspace", params: '{"workspaceId":"<id>","name":"New Name"}', risk: "write" },
	{ group: "workspace", method: "DELETE", path: "/api/workspaces", summary: "Soft-delete a workspace to trash", params: '?id=<workspaceId>', risk: "high" },
	{ group: "workspace", method: "PUT", path: "/api/workspace/meta", summary: "Update workspace.json metadata (mode, greetingIndex, skinEnabled, constantLoreMode, etc.)", params: '{"patch":{"mode?":"agent","greetingIndex?":0,"skinEnabled?":true,"constantLoreMode?":"auto"|"inline"|"index"}}', risk: "write" },
	{ group: "workspace", method: "GET", path: "/api/workspace/overview", summary: "Get structural overview of the active workspace", risk: "read" },
	{ group: "workspace", method: "POST", path: "/api/workspace/check", summary: "Run workspace integrity diagnostics", risk: "read" },
	{ group: "workspace", method: "POST", path: "/api/workspaces/pack", summary: "Pack workspace to character card PNG/JSON (optionally save to library)", params: '{"workspaceId":"<id>","format":"png"|"json","saveToLibrary?":true}', risk: "write" },
	{ group: "workspace", method: "GET", path: "/api/workspaces/export", summary: "Export full workspace archive as .liyuan-ws.zip", params: '?workspaceId=<id>&includeHistory=1', risk: "read" },
	{ group: "workspace", method: "POST", path: "/api/workspaces/import", summary: "Import a .liyuan-ws.zip workspace archive", params: '{"dataBase64":"...","name?":"...","switch?":true}', risk: "write" },
	{ group: "workspace", method: "POST", path: "/api/workspaces/cover", summary: "Update workspace cover image", params: '{"workspaceId?":"<id>","dataBase64":"..."}', risk: "write" },
	{ group: "workspace", method: "POST", path: "/api/workspace/preview", summary: "Run live sandbox preview for workspace UI/regex/scripts", params: '{"message?":"...","variables?":{}}', risk: "read" },

	// 4. Models, thinking, channels & credentials
	{ group: "model", method: "GET", path: "/api/models", summary: "List active primary model, thinking level, and available models", risk: "read" },
	{ group: "model", method: "POST", path: "/api/models/select", summary: "Switch primary model", params: '{"provider":"...","id":"..."}', risk: "write" },
	{ group: "model", method: "POST", path: "/api/models/thinking", summary: "Switch primary model thinking level", params: '{"level":"off"|"low"|"medium"|"high"|"..."}', risk: "write" },
	{ group: "model", method: "GET", path: "/api/auth", summary: "List provider auth readiness (redacted)", risk: "read" },
	{ group: "model", method: "POST", path: "/api/auth", summary: "Store an API key for a provider", params: '{"provider":"...","key":"..."}', risk: "high" },
	{ group: "model", method: "DELETE", path: "/api/auth", summary: "Remove stored API key for a provider", params: '?provider=<name>', risk: "high" },
	{ group: "model", method: "GET", path: "/api/channels", summary: "List configured API channels", risk: "read" },
	{ group: "model", method: "POST", path: "/api/channels", summary: "Add an API channel and sync runtime models", params: '{"name":"...","baseUrl":"...","api":"openai-completions"|"...","apiKey?":"...","models":[...]}', risk: "high" },
	{ group: "model", method: "PUT", path: "/api/channels", summary: "Update an API channel and hot-sync runtime models", params: '{"name":"...","baseUrl?":"...","apiKey?":"...","models?":[...]}', risk: "high" },
	{ group: "model", method: "DELETE", path: "/api/channels", summary: "Delete an API channel", params: '?name=<channel>', risk: "high" },
	{ group: "model", method: "POST", path: "/api/channels/test", summary: "Probe channel connectivity", params: '{"name":"...","model?":"..."}', risk: "read" },
	{ group: "model", method: "POST", path: "/api/channels/fetch-models", summary: "Fetch remote model catalog from a channel", params: '{"name":"...","baseUrl?":"...","apiKey?":"..."}', risk: "read" },
	{ group: "model", method: "GET", path: "/api/agent-config", summary: "Read liyuan.agent.json (API keys redacted for models)", risk: "read" },
	{ group: "model", method: "PUT", path: "/api/agent-config", summary: "Update liyuan.agent.json and hot-sync runtime models", params: '{"config":{...}}', risk: "high" },
	{ group: "model", method: "GET", path: "/api/agent-profiles", summary: "List connection profiles in liyuan-profiles/", risk: "read" },

	// 5. Global config, rules & security boundaries
	{ group: "config", method: "GET", path: "/api/config", summary: "Read liyuan.config.json", risk: "read" },
	{ group: "config", method: "PUT", path: "/api/config", summary: "Update global config (relayPolicy, samplers, compactEveryNTurns, sideModel, writerModel, actorModel, turboMode, novelDelayGuard, rpDelayGuard, etc.)", params: '{"sideModel?":...,"writerModel?":...,"actorModel?":...,"compactEveryNTurns?":20,"relayPolicy?":{...},"turboMode?":false,"novelDelayGuard?":true,"rpDelayGuard?":true}', risk: "write" },
	{ group: "config", method: "GET", path: "/api/rules", summary: "Read global prompt slots: system(SYSTEM.md), global(roleplay APPEND_SYSTEM.md), agent(writing AGENT_APPEND_SYSTEM.md), rpWriter(roleplay RP_WRITER.md), agentWriter(writing AGENT_WRITER.md)", risk: "read" },
	{ group: "config", method: "PUT", path: "/api/rules", summary: "Write or reset (reset:true) a global prompt slot (system, global, agent, rpWriter, agentWriter)", params: '{"scope":"system"|"global"|"agent"|"rpWriter"|"agentWriter","content?":"...","reset?":true}', risk: "high" },
	{ group: "config", method: "GET", path: "/api/prompt-presets", summary: "List saved 3-node prompt presets (optional ?mode=roleplay|agent)", params: '?mode=roleplay|agent', risk: "read" },
	{ group: "config", method: "POST", path: "/api/prompt-presets", summary: "Save current 3-node prompt configuration for a mode as a named preset snapshot", params: '{"name":"...","mode":"roleplay"|"agent","id?":"..."}', risk: "write" },
	{ group: "config", method: "POST", path: "/api/prompt-presets/apply", summary: "Apply a saved 3-node prompt preset snapshot to live files", params: '{"id":"..."}', risk: "high" },
	{ group: "config", method: "POST", path: "/api/prompt-presets/reset", summary: "Reset all 3 prompt nodes for a mode back to shipped defaults (extra user skills disabled, not deleted)", params: '{"mode":"roleplay"|"agent"}', risk: "high" },
	{ group: "config", method: "DELETE", path: "/api/prompt-presets", summary: "Delete a saved 3-node prompt preset snapshot", params: '?id=<presetId>', risk: "high" },
	{ group: "config", method: "GET", path: "/api/workspaces/sandbox-grants", summary: "Read workspace permanent sandbox dir & bash allowlists", params: '?workspaceId=<id>', risk: "read" },
	{ group: "config", method: "PUT", path: "/api/workspaces/sandbox-grants", summary: "Update workspace permanent sandbox allowlists", params: '{"workspaceId":"...","sandboxAllow":[...],"sandboxBashAllow":[...]}', risk: "high" },
	{ group: "config", method: "GET", path: "/api/bash-denylist", summary: "Read global bash denylist", risk: "read" },
	{ group: "config", method: "PUT", path: "/api/bash-denylist", summary: "Update global bash denylist", params: '{"content":"..."}', risk: "high" },
	{ group: "config", method: "GET", path: "/api/access/status", summary: "Check Web access password status", risk: "read" },
	{ group: "config", method: "POST", path: "/api/access/set", summary: "Set or clear (null) Web access password", params: '{"password":"secret"|null}', risk: "high" },

	// 6. Sessions, story, history & worldlines
	{ group: "session", method: "GET", path: "/api/sessions/search", summary: "Full-text search across sessions", params: '?q=<keyword>', risk: "read" },
	{ group: "session", method: "POST", path: "/api/sessions/new", summary: "Create a new session in the active workspace", params: '{"name?":"...","mode?":"roleplay"|"agent","greeting?":"..."}', risk: "high", deferredInModelTurn: true },
	{ group: "session", method: "POST", path: "/api/sessions/open", summary: "Switch to a session by path, id, or 1-based index", params: '{"path?":"...","id?":"...","index?":1}', risk: "high", deferredInModelTurn: true },
	{ group: "session", method: "POST", path: "/api/sessions/rename", summary: "Rename a session", params: '{"path":"...","name":"..."}', risk: "write" },
	{ group: "session", method: "DELETE", path: "/api/sessions", summary: "Delete a session file", params: '?path=<absPath>', risk: "high" },
	{ group: "session", method: "GET", path: "/api/global-sessions", summary: "List standalone global sessions (unbound to any workspace)", risk: "read" },
	{ group: "session", method: "POST", path: "/api/global-sessions", summary: "Create and enter a new standalone global session", params: '{"name?":"..."}', risk: "high", deferredInModelTurn: true },
	{ group: "session", method: "POST", path: "/api/global-sessions/open", summary: "Open or resume a standalone global session (omit target to resume latest)", params: '{"path?":"...","id?":"...","index?":1}', risk: "high", deferredInModelTurn: true },
	{ group: "session", method: "POST", path: "/api/global-sessions/rename", summary: "Rename a standalone global session", params: '{"path":"...","name":"..."}', risk: "write" },
	{ group: "session", method: "DELETE", path: "/api/global-sessions", summary: "Delete a standalone global session", params: '?path=<absPath>', risk: "high" },
	{ group: "story", method: "GET", path: "/api/story", summary: "List and read active workspace story chapters (story/*.md)", risk: "read" },
	{ group: "story", method: "POST", path: "/api/story/edit", summary: "Create, edit, or delete (text=null) a single story chapter with checkpoint", params: '{"name":"001-ch1.md","text":"..."|null}', risk: "write" },
	{ group: "story", method: "POST", path: "/api/story/batch", summary: "Batch upsert/rename/delete story chapters in one checkpoint", params: '{"upserts":[...],"renames":[...],"deletes":[...],"message?":"..."}', risk: "write" },
	{ group: "story", method: "GET", path: "/api/story/export", summary: "Export manuscript as txt/md/html/zip", params: '?format=txt|md|html|zip&title=...', risk: "read" },
	{ group: "story", method: "GET", path: "/api/session/export", summary: "Export current conversation transcript as html/txt/md", params: '?format=html|txt|md', risk: "read" },
	{ group: "history", method: "GET", path: "/api/workspaces/history", summary: "List unified workspace version history (WorkspaceRepo)", params: '?scope=all|story|card&limit=30', risk: "read" },
	{ group: "history", method: "GET", path: "/api/workspaces/history/diff", summary: "Inspect file-level diff for a checkpoint", params: '?checkpoint=<id>&scope=all|story|card', risk: "read" },
	{ group: "history", method: "POST", path: "/api/workspaces/history/restore", summary: "Restore workspace files by scope (story/card/all/paths)", params: '{"checkpointId":"...","scope":"story"|"card"|"all","includeState?":false}', risk: "high", deferredInModelTurn: true },
	{ group: "worldline", method: "GET", path: "/api/worldline", summary: "Inspect roleplay worldline tree and saves", risk: "read" },
	{ group: "worldline", method: "POST", path: "/api/worldline/jump", summary: "Jump session tree leaf to an entry ID", params: '{"entryId":"..."}', risk: "high", deferredInModelTurn: true },
	{ group: "worldline", method: "POST", path: "/api/worldline/delete-save", summary: "Soft-delete a worldline save node", params: '{"saveId":"..."}', risk: "high" },

	// 7. Filesystem, large JSON explorer & uploads
	{ group: "fs", method: "GET", path: "/api/fs/tree", summary: "List directory tree in workspace, global shared library (lib=cards|lorebooks|presets|skills), or uploads (scope=uploads)", params: '?scope=workspace|library|uploads&lib=cards|lorebooks|presets|skills&workspace=<id>&path=<rel>', risk: "read" },
	{ group: "fs", method: "GET", path: "/api/fs/file", summary: "Read a text file in workspace, global shared library, or uploads", params: '?scope=workspace|library|uploads&lib=cards|lorebooks|presets|skills&path=<rel>', risk: "read" },
	{ group: "fs", method: "PUT", path: "/api/fs/file", summary: "Write a text file (pass ?scope=workspace|library&lib=... in query or body; triggers cache refresh and checkpoint)", params: '?scope=workspace|library&lib=cards|lorebooks|presets|skills  body:{"path":"...","content":"..."}', risk: "write" },
	{ group: "fs", method: "GET", path: "/api/fs/json-query", summary: "Inspect, slice, search, or fetch nodes in large JSON/JSONL files", params: '?scope=workspace|library|uploads&lib=cards|lorebooks|presets|skills&path=<rel>&action=inspect|slice|search|get&nodePath=...', risk: "read" },
	{ group: "fs", method: "GET", path: "/api/fs/preset-compile", summary: "Compile a SillyTavern preset JSON by current prompt_order switches + macros/EJS (or inspect one raw block via ?blockId=...)", params: '?scope=workspace|library|uploads&lib=presets|cards|lorebooks|skills&path=<rel>&blockId=<optionalId>', risk: "read" },
	{ group: "fs", method: "PUT", path: "/api/fs/preset-toggles", summary: "Losslessly update prompt_order[].enabled switches in a SillyTavern preset JSON and return recompiled preview", params: '?scope=workspace|library&lib=presets  body:{"path":"...","blocks":[{"id":"...","enabled":true}]}', risk: "write" },
	{ group: "fs", method: "POST", path: "/api/fs/mkdir", summary: "Create a directory", params: '?scope=workspace|library&lib=...  body:{"path":"..."}', risk: "write" },
	{ group: "fs", method: "POST", path: "/api/fs/rename", summary: "Rename or move a file/directory", params: '?scope=workspace|library&lib=...  body:{"from":"...","to":"..."}', risk: "write" },
	{ group: "fs", method: "DELETE", path: "/api/fs/entry", summary: "Delete a file or directory", params: '?scope=workspace|library|uploads&lib=...&path=<rel>', risk: "high" },
	{ group: "fs", method: "GET", path: "/api/uploads", summary: "List global uploads and media assets", risk: "read" },
	{ group: "fs", method: "DELETE", path: "/api/uploads", summary: "Delete a global uploaded file", params: '?file=<name>', risk: "high" },

	// 8. Global card/lorebook libraries & personas
	{ group: "library", method: "GET", path: "/api/library/cards", summary: "List global character card archive library (assets/cards/)", risk: "read" },
	{ group: "library", method: "GET", path: "/api/library/cards/detail", summary: "Inspect parsed card archive details", params: '?path=<rel>', risk: "read" },
	{ group: "library", method: "DELETE", path: "/api/library/cards", summary: "Soft-delete card archive to trash", params: '?path=<rel>', risk: "high" },
	{ group: "library", method: "GET", path: "/api/library/lorebooks", summary: "List global shared lorebook library (assets/lorebooks/)", risk: "read" },
	{ group: "library", method: "GET", path: "/api/library/lorebooks/entries", summary: "List entries in a shared lorebook", params: '?path=<rel>', risk: "read" },
	{ group: "library", method: "POST", path: "/api/library/lorebooks/copy-to-workspace", summary: "Copy a shared lorebook (or selected UIDs) into workspace lore/", params: '{"bookPath":"...","workspaceId?":"...","selectedUids?":[...]}', risk: "write" },
	{ group: "library", method: "POST", path: "/api/library/lorebooks/convert-to-dir", summary: "Convert JSON lorebook to plain-text directory", params: '{"path":"..."}', risk: "write" },
	{ group: "library", method: "DELETE", path: "/api/library/lorebooks", summary: "Soft-delete shared lorebook to trash", params: '?path=<rel>', risk: "high" },
	{ group: "library", method: "GET", path: "/api/workspace/lore/entry", summary: "Read a structured workspace lore entry", params: '?path=<lore/...md>', risk: "read" },
	{ group: "library", method: "PUT", path: "/api/workspace/lore/entry", summary: "Edit a structured workspace lore entry", params: '{"path":"lore/...md","entry":{...}}', risk: "write" },
	{ group: "library", method: "POST", path: "/api/workspace/lore/save-to-library", summary: "Save workspace lorebook back to shared library", params: '{"folder":"...","targetName?":"..."}', risk: "write" },
	{ group: "persona", method: "GET", path: "/api/personas", summary: "List user personas and workspace locks", risk: "read" },
	{ group: "persona", method: "POST", path: "/api/personas", summary: "Create a user persona", params: '{"name":"...","persona":"..."}', risk: "write" },
	{ group: "persona", method: "PUT", path: "/api/personas", summary: "Update a user persona", params: '{"id":"...","name":"...","persona":"..."}', risk: "write" },
	{ group: "persona", method: "POST", path: "/api/personas/select", summary: "Select default persona or lock to active workspace", params: '{"id":"...","lockToCard?":true}', risk: "write" },
	{ group: "persona", method: "DELETE", path: "/api/personas", summary: "Delete a user persona", params: '?id=<id>', risk: "high" },

	// 9. State, panels, vector memory, skills & MCP
	{ group: "state", method: "GET", path: "/api/state", summary: "Read active authoritative world state (V3 WorkspaceStateStore) and formatted text", risk: "read" },
	{ group: "state", method: "PUT", path: "/api/state", summary: "Patch active world state (including roster)", params: '{"patch":{...}}', risk: "write" },
	{ group: "state", method: "POST", path: "/api/state/refresh", summary: "Manually trigger a scribe pass to refresh world state", risk: "write" },
	{ group: "panels", method: "PUT", path: "/api/panels", summary: "Edit an active in-session panel", params: '{"name":"...","content":"...","kind?":"markdown"|"html"|"svg"}', risk: "write" },
	{ group: "panels", method: "DELETE", path: "/api/panels", summary: "Close/archive a panel", params: '?name=<name>', risk: "write" },
	{ group: "panels", method: "POST", path: "/api/panels/import", summary: "Import liyuan-panels bundle", params: '{"panels":[...]}', risk: "write" },
	{ group: "memory", method: "GET", path: "/api/memory", summary: "Inspect vector memory status and embedding config", risk: "read" },
	{ group: "memory", method: "PUT", path: "/api/memory", summary: "Update vector memory toggles, topK, or embedding settings", params: '{...}', risk: "write" },
	{ group: "memory", method: "POST", path: "/api/memory/search", summary: "Semantic search in vector memory", params: '{"query":"...","topK?":5}', risk: "read" },
	{ group: "memory", method: "POST", path: "/api/memory/manual", summary: "Add a manual memory chunk", params: '{"text":"...","title?":"..."}', risk: "write" },
	{ group: "memory", method: "GET", path: "/api/memory/chunks", summary: "List stored vector memory chunks", risk: "read" },
	{ group: "memory", method: "POST", path: "/api/memory/reembed", summary: "Rebuild vector embeddings", risk: "write" },
	{ group: "memory", method: "POST", path: "/api/memory/clear", summary: "Clear vector memory store", params: '{"storeId":"story"|"external"|"<id>"}', risk: "high" },
	{ group: "skills", method: "GET", path: "/api/stage-skills", summary: "List global and workspace skills with shadowing, mode, guard, disabled, and referenceFiles info", risk: "read" },
	{ group: "skills", method: "POST", path: "/api/stage-skills", summary: "Create or update a global/workspace skill (supports mode, guard, disabled, and references/*.md files)", params: '{"scope":"global"|"card","dir?":"...","name":"...","description":"...","body":"...","mode?":"roleplay"|"agent"|"authoring"|null,"guard?":"new-story"|"rp-beat"|null,"disabled?":false,"references?":{"references/sample.md":"..."|null}}', risk: "write" },
	{ group: "skills", method: "DELETE", path: "/api/stage-skills", summary: "Delete a skill directory (including references/)", params: '?scope=global|card&dir=<dirName>', risk: "high" },
	{ group: "mcp", method: "GET", path: "/api/mcp", summary: "List discovered/configured MCP servers, statuses, and active tools", risk: "read" },
	{ group: "mcp", method: "POST", path: "/api/mcp/sync-now", summary: "Synchronously reconnect enabled MCP servers", risk: "write" },
	{ group: "mcp", method: "POST", path: "/api/mcp/enable", summary: "Enable/disable an MCP server for this session (optional default)", params: '{"id":"...","enabled":true,"persistDefault?":true}', risk: "write" },
	{ group: "mcp", method: "POST", path: "/api/mcp/servers", summary: "Add a project MCP server config (flat fields: id, name, transport, command/args or url/headers)", params: '{"id":"...","name?":"...","transport":"stdio"|"http","command?":"...","args?":[...],"url?":"..."}', risk: "high" },
	{ group: "mcp", method: "PUT", path: "/api/mcp/servers", summary: "Update a project MCP server config (flat fields)", params: '{"id":"...","name?":"...","transport?":"stdio"|"http","command?":"...","args?":[...],"url?":"..."}', risk: "high" },
	{ group: "mcp", method: "DELETE", path: "/api/mcp/servers", summary: "Delete a project MCP server config", params: '?id=<id>', risk: "high" },
	{ group: "mcp", method: "POST", path: "/api/mcp/probe", summary: "Probe an MCP server and list its tools", params: '{"id":"..."}', risk: "read" },

	// 10. Protection vault, backup, Script API & TTS
	{ group: "ops", method: "GET", path: "/api/assets/trash", summary: "List soft-deleted items in trash", risk: "read" },
	{ group: "ops", method: "POST", path: "/api/assets/trash/restore", summary: "Restore an item from trash", params: '{"file":"..."}', risk: "write" },
	{ group: "ops", method: "POST", path: "/api/assets/trash/purge", summary: "Permanently purge trash entries", params: '{"file?":"...","all?":true}', risk: "high" },
	{ group: "ops", method: "GET", path: "/api/assets/vault", summary: "List protected asset vault snapshots", risk: "read" },
	{ group: "ops", method: "POST", path: "/api/assets/vault/restore", summary: "Restore from a protected asset vault snapshot", params: '{"id":"..."}', risk: "high" },
	{ group: "ops", method: "POST", path: "/api/backup/create", summary: "Create full project backup ZIP", risk: "write" },
	{ group: "ops", method: "POST", path: "/api/script", summary: "Invoke a Liyuan Script API runtime action", params: '{"action":"capabilities.read","params?":{}}', risk: "write" },
	{ group: "ops", method: "POST", path: "/api/tts", summary: "Synthesize speech via configured TTS provider", params: '{"text":"...","caption?":"..."}', risk: "write" },
];

/** 按关键词或分组检索控制面目录 */
export function discoverControlCatalog(query?: string, group?: string): ControlCatalogEntry[] {
	const g = (group ?? "").trim().toLowerCase();
	const q = (query ?? "").trim().toLowerCase();
	return CONTROL_API_CATALOG.filter((e) => {
		if (g && e.group.toLowerCase() !== g) return false;
		if (!q) return true;
		return (
			e.group.toLowerCase().includes(q) ||
			e.path.toLowerCase().includes(q) ||
			e.method.toLowerCase().includes(q) ||
			e.summary.toLowerCase().includes(q) ||
			(e.params ?? "").toLowerCase().includes(q)
		);
	});
}

/** 高风险路径精确/前缀表（不含 GET） */
const HIGH_RISK_WRITE_PATHS = new Set([
	"/api/command",
	"/api/auth",
	"/api/channels",
	"/api/agent-config",
	"/api/agent-profiles",
	"/api/access/set",
	"/api/bash-denylist",
	"/api/rules",
	"/api/prompt-presets/apply",
	"/api/prompt-presets/reset",
	"/api/workspaces/sandbox-grants",
	"/api/workspaces/switch",
	"/api/workspaces/history/restore",
	"/api/card/switch",
	"/api/mode",
	"/api/sessions/new",
	"/api/sessions/open",
	"/api/global-sessions",
	"/api/global-sessions/open",
	"/api/worldline/jump",
	"/api/worldline/delete-save",
	"/api/memory/clear",
	"/api/assets/trash/purge",
	"/api/assets/vault/restore",
	"/api/backup/import",
	"/api/update/restart",
	"/api/mcp/servers",
]);

/** 判定单个控制面调用的风险等级 */
export function classifyControlRisk(method: string, rawPath: string, body?: unknown): ControlRiskLevel {
	const m = method.trim().toUpperCase();
	if (m === "GET" || m === "HEAD") return "read";
	if (m === "DELETE") return "high";
	const pathOnly = rawPath.split("?")[0] ?? rawPath;
	if (HIGH_RISK_WRITE_PATHS.has(pathOnly)) return "high";
	// 修改安全边界开关或鉴权头视为高风险
	if (pathOnly === "/api/config" && body && typeof body === "object" && !Array.isArray(body)) {
		const rec = body as Record<string, unknown>;
		if ("turboMode" in rec || "backendControl" in rec) return "high";
		const relay = rec.relayPolicy;
		if (
			relay &&
			typeof relay === "object" &&
			!Array.isArray(relay) &&
			("customHeaders" in (relay as Record<string, unknown>) || "customIncludeHeaders" in (relay as Record<string, unknown>))
		) {
			return "high";
		}
	}
	return "write";
}

/** 判定内部模型在流式回合内调用该路由时，是否必须走「轮末安全交接」以避免销毁当前 AgentSession */
export function requiresDeferredInModelTurn(method: string, rawPath: string, body?: unknown): boolean {
	const m = method.trim().toUpperCase();
	const [pathOnly = rawPath, qs = ""] = rawPath.split("?");
	if (m === "POST") {
		if (pathOnly === "/api/workspaces/import") {
			const q = new URLSearchParams(qs);
			const switchQuery = q.get("switch") === "1" || q.get("switch") === "true";
			const switchBody =
				Boolean(body && typeof body === "object" && !Array.isArray(body) && (body as { switch?: unknown }).switch === true);
			return switchQuery || switchBody;
		}
		return (
			pathOnly === "/api/workspaces/switch" ||
			pathOnly === "/api/card/switch" ||
			pathOnly === "/api/mode" ||
			pathOnly === "/api/sessions/new" ||
			pathOnly === "/api/sessions/open" ||
			pathOnly === "/api/global-sessions" ||
			pathOnly === "/api/global-sessions/open" ||
			pathOnly === "/api/worldline/jump" ||
			pathOnly === "/api/workspaces/history/restore" ||
			pathOnly === "/api/backup/import"
		);
	}
	return false;
}

const SENSITIVE_KEY_RE =
	/^(?:api[-_]?key|secret|token|password|passwd|authorization|x-api-key|access[-_]?token|private[-_]?key|cookie|set-cookie)$|(?:^|[-_])(?:api[-_]?key|secret|token|password|passwd|credential|auth[-_]?key|private[-_]?key)$/i;

/**
 * 递归脱敏响应体中的凭据明文（防止向模型泄露 API Key / 鉴权头 / MCP 密钥环境变量）。
 * 保留是否已配置的结构信息，把敏感非空字符串掩码为 `***`（保留 `$ENV_VAR` 占位符）。
 */
export function redactSecretsInPayload(value: unknown): unknown {
	if (value === null || value === undefined || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((item) => redactSecretsInPayload(item));
	const rec = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(rec)) {
		if (SENSITIVE_KEY_RE.test(k)) {
			if (typeof v === "string" && v.trim()) {
				// 环境变量占位符（如 $DEEPSEEK_API_KEY）本身不含明文密钥，原样保留
				out[k] = v.trim().startsWith("$") ? v : "***";
			} else {
				out[k] = v;
			}
			continue;
		}
		const kl = k.toLowerCase();
		if (kl === "headers" || kl === "customheaders" || kl === "env") {
			if (v && typeof v === "object" && !Array.isArray(v)) {
				const hOut: Record<string, unknown> = {};
				for (const [hk, hv] of Object.entries(v as Record<string, unknown>)) {
					if (SENSITIVE_KEY_RE.test(hk) && typeof hv === "string" && hv.trim()) {
						hOut[hk] = hv.trim().startsWith("$") ? hv : "***";
					} else {
						hOut[hk] = redactSecretsInPayload(hv);
					}
				}
				out[k] = hOut;
				continue;
			}
		}
		out[k] = redactSecretsInPayload(v);
	}
	// GET/PUT /api/agent-config 返回的明文序列化字符串 text 必须同步脱敏，避免绕过 config 对象的键级掩码
	if (typeof out.text === "string" && out.config && typeof out.config === "object" && !Array.isArray(out.config)) {
		out.text = `${JSON.stringify(out.config, null, "\t")}\n`;
	}
	return out;
}

/** 构造最小内存 IncomingMessage，兼容 readJsonBody 与流式读取 */
function createMemoryRequest(
	method: string,
	url: string,
	bodyBuf: Buffer | null,
	headers: Record<string, string>,
): IncomingMessage {
	const emitter = new EventEmitter() as IncomingMessage & {
		_pushed?: boolean;
		destroy: () => void;
	};
	emitter.method = method.toUpperCase();
	emitter.url = url;
	emitter.headers = { ...headers };
	(emitter as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: "127.0.0.1" };
	emitter.destroy = (() => emitter) as unknown as typeof emitter.destroy;

	const emitBody = () => {
		if (emitter._pushed) return;
		emitter._pushed = true;
		queueMicrotask(() => {
			if (bodyBuf && bodyBuf.length > 0) emitter.emit("data", bodyBuf);
			emitter.emit("end");
		});
	};

	const origOn = emitter.on.bind(emitter);
	emitter.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
		const ret = origOn(event, listener);
		if (event === "data" || event === "end") emitBody();
		return ret;
	}) as typeof emitter.on;

	return emitter;
}

/** 构造最小内存 ServerResponse，完整捕获状态码、响应头与二进制/文本体 */
function createMemoryResponse(): {
	res: ServerResponse;
	done: Promise<{ status: number; headers: Record<string, string>; buffer: Buffer }>;
} {
	let status = 200;
	const headers: Record<string, string> = {};
	const chunks: Buffer[] = [];
	let settled = false;
	let resolveDone!: (v: { status: number; headers: Record<string, string>; buffer: Buffer }) => void;
	const done = new Promise<{ status: number; headers: Record<string, string>; buffer: Buffer }>((resolve) => {
		resolveDone = resolve;
	});

	const finish = () => {
		if (settled) return;
		settled = true;
		resolveDone({ status, headers, buffer: Buffer.concat(chunks) });
	};

	let headersSent = false;
	const res = {
		get statusCode() {
			return status;
		},
		set statusCode(v: number) {
			status = v;
		},
		get writableEnded() {
			return settled;
		},
		get headersSent() {
			return headersSent;
		},
		setHeader(name: string, value: string | number | readonly string[]) {
			headers[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : String(value);
			return res;
		},
		getHeader(name: string) {
			return headers[name.toLowerCase()];
		},
		removeHeader(name: string) {
			delete headers[name.toLowerCase()];
		},
		writeHead(code: number, arg2?: string | Record<string, unknown>, arg3?: Record<string, unknown>) {
			status = code;
			headersSent = true;
			const hdrs = typeof arg2 === "object" && arg2 !== null ? arg2 : arg3;
			if (hdrs) {
				for (const [k, v] of Object.entries(hdrs)) {
					if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
				}
			}
			return res;
		},
		write(chunk: unknown, encoding?: BufferEncoding) {
			if (chunk !== undefined && chunk !== null) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding ?? "utf8"));
			}
			return true;
		},
		end(chunk?: unknown, encoding?: BufferEncoding) {
			if (chunk !== undefined && chunk !== null) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding ?? "utf8"));
			}
			headersSent = true;
			finish();
			return res;
		},
	} as unknown as ServerResponse;

	return { res, done };
}

/** 规范化 API 路径（自动补前导 `/api/`） */
export function normalizeControlPath(rawPath: string): string {
	let p = rawPath.trim();
	if (!p) return "/api/status";
	if (!p.startsWith("/")) p = `/${p}`;
	if (!p.startsWith("/api/")) p = `/api${p}`;
	return p;
}

/**
 * 进程内调用任意梨园 `/api/*` 控制端点（含扩展的 status/mode/sessions/access/mcp-sync-now）。
 * - `caller === "model"` 时：
 *   1. 对容器切换类动作，若宿主正在流式中，自动排期到「轮末安全交接」队列并返回 `deferred: true`；
 *   2. 对非容器切换类写动作，豁免 `refuseWhileStreaming()` 误伤（使模型可在自身回合内修改预设/配置/渠道/世界书等）；
 *   3. 自动对响应体执行凭据脱敏。
 */
export async function dispatchInProcessApi(opts: {
	method: string;
	path: string;
	body?: unknown;
	rawBody?: Buffer;
	headers?: Record<string, string>;
	host: RestHost;
	extra?: ControlExtraHost;
	caller?: ControlCaller;
	redactSecrets?: boolean;
}): Promise<InProcessApiResult> {
	const method = opts.method.trim().toUpperCase();
	const url = normalizeControlPath(opts.path);
	const pathOnly = url.split("?")[0] ?? url;
	const caller: ControlCaller = opts.caller ?? "cli";
	const shouldRedact = opts.redactSecrets ?? caller === "model";

	const finishJson = (status: number, payload: unknown, deferred?: boolean): InProcessApiResult => ({
		status,
		ok: status >= 200 && status < 300,
		headers: { "content-type": "application/json; charset=utf-8" },
		body: shouldRedact ? redactSecretsInPayload(payload) : payload,
		...(deferred ? { deferred: true } : {}),
	});

	// 内部模型在流式回合中调用会替换当前 AgentSession 的容器级动作 → 自动入「轮末安全交接」队列
	if (caller === "model" && opts.host.isStreaming() && requiresDeferredInModelTurn(method, url, opts.body) && opts.extra?.enqueueDeferredAction) {
		const label = `${method} ${url}`;
		opts.extra.enqueueDeferredAction(label, async () => {
			const settled = await dispatchInProcessApi({
				...opts,
				caller: "cli",
				redactSecrets: false,
			});
			if (!settled.ok) {
				const errText =
					settled.body && typeof settled.body === "object" && "error" in (settled.body as Record<string, unknown>)
						? String((settled.body as Record<string, unknown>).error)
						: `HTTP ${settled.status}`;
				throw new Error(`${label} failed: ${errText}`);
			}
			return `${label} -> ok`;
		});
		return finishJson(
			202,
			{
				ok: true,
				deferred: true,
				action: label,
				message: "已安排在本轮回复收尾后自动执行该切换/回滚操作；请向用户确认结果并结束本轮，勿在本轮内重复调用。", // i18n-ignore：模型工具结构化回执
			},
			true,
		);
	}

	// ---- 补充原本仅在 WS / 外层 HTTP 中存在的控制端点 ----
	try {
		if (method === "GET" && pathOnly === "/api/status") {
			if (!opts.extra?.getStatusSnapshot) return finishJson(501, { error: "status snapshot unavailable" });
			const snap = await opts.extra.getStatusSnapshot();
			return finishJson(200, snap);
		}
		if (method === "GET" && pathOnly === "/api/state") {
			if (!opts.extra?.getStateSnapshot) return finishJson(501, { error: "state snapshot unavailable" });
			return finishJson(200, opts.extra.getStateSnapshot());
		}
		if (method === "POST" && pathOnly === "/api/mode") {
			const rec = (opts.body && typeof opts.body === "object" ? opts.body : {}) as Record<string, unknown>;
			const rawMode = String(rec.mode ?? "").trim().toLowerCase();
			const targetMode: "roleplay" | "agent" = rawMode === "agent" || rawMode === "write" || rawMode === "writing" ? "agent" : "roleplay";
			if (!opts.host.switchConversationMode) return finishJson(501, { error: "switchConversationMode unavailable" });
			await opts.host.switchConversationMode(targetMode);
			return finishJson(200, { ok: true, mode: targetMode });
		}
		if (method === "POST" && pathOnly === "/api/sessions/new") {
			if (!opts.extra?.createSession) return finishJson(501, { error: "createSession unavailable" });
			const rec = (opts.body && typeof opts.body === "object" ? opts.body : {}) as Record<string, unknown>;
			const res = await opts.extra.createSession({
				...(typeof rec.name === "string" && rec.name.trim() ? { name: rec.name.trim() } : {}),
				...(rec.mode === "agent" || rec.mode === "roleplay" ? { mode: rec.mode } : {}),
				...(typeof rec.greeting === "string" ? { greeting: rec.greeting } : {}),
			});
			return finishJson(200, { ok: true, ...res });
		}
		if (method === "POST" && pathOnly === "/api/sessions/open") {
			if (!opts.extra?.openSession) return finishJson(501, { error: "openSession unavailable" });
			const rec = (opts.body && typeof opts.body === "object" ? opts.body : {}) as Record<string, unknown>;
			const res = await opts.extra.openSession({
				...(typeof rec.path === "string" ? { path: rec.path } : {}),
				...(typeof rec.id === "string" ? { id: rec.id } : {}),
				...(typeof rec.index === "number" ? { index: rec.index } : {}),
			});
			return finishJson(200, { ok: true, ...res });
		}
		if (method === "GET" && pathOnly === "/api/access/status") {
			if (!opts.extra?.accessStatus) return finishJson(501, { error: "accessStatus unavailable" });
			return finishJson(200, opts.extra.accessStatus());
		}
		if (method === "POST" && pathOnly === "/api/access/set") {
			if (!opts.extra?.setAccessPassword) return finishJson(501, { error: "setAccessPassword unavailable" });
			const rec = (opts.body && typeof opts.body === "object" ? opts.body : {}) as Record<string, unknown>;
			const pwd = rec.password === null || rec.password === undefined || rec.password === "" ? null : String(rec.password);
			return finishJson(200, { ok: true, ...opts.extra.setAccessPassword(pwd) });
		}
		if (method === "POST" && pathOnly === "/api/mcp/sync-now") {
			if (!opts.extra?.syncMcpNow) return finishJson(501, { error: "syncMcpNow unavailable" });
			const res = await opts.extra.syncMcpNow();
			return finishJson(200, { ok: true, ...res });
		}
	} catch (err) {
		return finishJson(400, { error: err instanceof Error ? err.message : String(err) });
	}

	// 安全边界：内部模型严禁经 POST /api/command 转发 CLI 管理或磁盘穿越命令（否则绕过模型权限审批、轮末安全交接与沙箱）
	if (caller === "model" && method === "POST" && pathOnly === "/api/command") {
		const rawCmd =
			opts.body && typeof opts.body === "object" && !Array.isArray(opts.body)
				? String((opts.body as { text?: unknown }).text ?? "").trim()
				: "";
		const cmdHit = /^\/(\w+)(?:\s|$)/.exec(rawCmd);
		const cmdName = (cmdHit?.[1] ?? "").toLowerCase();
		const FORBIDDEN_MODEL_COMMANDS = new Set([
			"api",
			"import",
			"workspace",
			"sandbox",
			"access",
			"auth",
			"channel",
			"config",
			"rules",
			"mcp",
			"global",
			"mode",
			"new",
			"open",
			"restore",
			"backup",
			"update",
		]);
		if (FORBIDDEN_MODEL_COMMANDS.has(cmdName)) {
			return finishJson(403, {
				error: `Security block: model cannot invoke management command /${cmdName} via /api/command; call the dedicated REST endpoint via project_control instead.`,
			});
		}
	}

	// ---- 主通道：零网络直调 handleApiRequest ----
	const headers: Record<string, string> = {};
	for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k.toLowerCase()] = v;

	let bodyBuf: Buffer | null = null;
	if (opts.rawBody) {
		bodyBuf = opts.rawBody;
	} else if (opts.body !== undefined && method !== "GET" && method !== "HEAD") {
		bodyBuf = Buffer.from(JSON.stringify(opts.body), "utf8");
		if (!headers["content-type"]) headers["content-type"] = "application/json; charset=utf-8";
	}
	if (bodyBuf && !headers["content-length"]) {
		headers["content-length"] = String(bodyBuf.length);
	}

	// 内部模型在流式回合中调用非容器切换类 REST 端点时，豁免 refuseWhileStreaming 误拦截
	const effectiveHost: RestHost =
		caller === "model" && !requiresDeferredInModelTurn(method, url, opts.body)
			? { ...opts.host, isStreaming: () => false }
			: opts.host;

	// 兼容 /api/fs/* 把 scope/lib/workspace 写在 JSON body 中的调用：自动补入 query，防止穿透到老 V2 rest.ts 分支
	let dispatchUrl = url;
	if (pathOnly.startsWith("/api/fs/") && method !== "GET" && method !== "HEAD" && method !== "DELETE" && opts.body && typeof opts.body === "object" && !Array.isArray(opts.body)) {
		const parsedUrl = new URL(dispatchUrl, "http://127.0.0.1");
		const rec = opts.body as Record<string, unknown>;
		if (!parsedUrl.searchParams.has("scope") && typeof rec.scope === "string" && rec.scope.trim()) {
			parsedUrl.searchParams.set("scope", rec.scope.trim());
		}
		if (!parsedUrl.searchParams.has("lib") && typeof rec.lib === "string" && rec.lib.trim()) {
			parsedUrl.searchParams.set("lib", rec.lib.trim());
		}
		if (!parsedUrl.searchParams.has("workspace") && typeof rec.workspace === "string" && rec.workspace.trim()) {
			parsedUrl.searchParams.set("workspace", rec.workspace.trim());
		}
		dispatchUrl = `${parsedUrl.pathname}${parsedUrl.search}`;
	}

	const req = createMemoryRequest(method, dispatchUrl, bodyBuf, headers);
	const { res, done } = createMemoryResponse();
	const handled = await handleApiRequest(req, res, effectiveHost);
	if (!handled) {
		return finishJson(404, { error: `Unknown API route: ${method} ${url}` });
	}
	const captured = await done;
	const ct = captured.headers["content-type"] ?? "";
	if (ct.includes("application/json")) {
		const rawText = captured.buffer.toString("utf8");
		try {
			const parsed = JSON.parse(rawText);
			return {
				status: captured.status,
				ok: captured.status >= 200 && captured.status < 300,
				headers: captured.headers,
				body: shouldRedact ? redactSecretsInPayload(parsed) : parsed,
				rawText,
			};
		} catch {
			return {
				status: captured.status,
				ok: captured.status >= 200 && captured.status < 300,
				headers: captured.headers,
				body: rawText,
				rawText,
			};
		}
	}
	if (ct.startsWith("text/") || ct.includes("xml") || ct.includes("markdown") || ct.includes("javascript")) {
		const rawText = captured.buffer.toString("utf8");
		return {
			status: captured.status,
			ok: captured.status >= 200 && captured.status < 300,
			headers: captured.headers,
			body: rawText,
			rawText,
		};
	}
	// 二进制导出（zip/png 等）返回大小与响应头元数据，避免刷爆终端或模型上下文
	return {
		status: captured.status,
		ok: captured.status >= 200 && captured.status < 300,
		headers: captured.headers,
		body: {
			binary: true,
			bytes: captured.buffer.length,
			contentType: ct || "application/octet-stream",
			...(captured.headers["content-disposition"] ? { contentDisposition: captured.headers["content-disposition"] } : {}),
		},
		binaryBytes: captured.buffer.length,
	};
}
