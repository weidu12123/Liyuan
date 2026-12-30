/**
 * `/` 命令清单——单一事实来源（PLAN-PHASE3 §6.3：三入口一操作集的「键盘入口」）。
 * 扩展注册命令、server 的 GET /api/commands、Web 输入框补全都从这里读，
 * 新增命令只改这一处。
 */

import { tFor, type UiLocale } from "./i18n/index.ts";

export interface CommandMeta {
	/** 命令名（不含斜杠） */
	name: string;
	/** 用法示意（含斜杠与参数占位） */
	usage: string;
	/** 一句话说明（同时用作扩展 registerCommand 的 description） */
	description: string;
	/** 是否需要参数（补全后是否留在输入框等待补参） */
	takesArgs: boolean;
	/** 适用模式：缺省为 "roleplay"；"agent" 仅 agent 模式可见；"all" 两者均可见 */
	mode?: "roleplay" | "agent" | "all";
}

export const RP_COMMANDS: CommandMeta[] = [
	{
		name: "save",
		usage: "/save [存档名]", // i18n-ignore：localizedCommands 用时翻译
		description: "【正文】为当前正文与讨论保存一个检查点快照（省略则用默认说明）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "agent",
	},
	{
		name: "restore",
		usage: "/restore [检查点ID] [--scope=story|card|all]", // i18n-ignore：localizedCommands 用时翻译
		description: "回退到指定或最近检查点（配合 /history 查看检查点 ID）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "reroll",
		usage: "/reroll [编辑后的消息]", // i18n-ignore：localizedCommands 用时翻译
		description: "再生成一条回复变体（同用户消息下保留旧回复；给参则改写你的输入后重来）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "roleplay",
	},
	{
		name: "note",
		usage: "/note [导演备注]", // i18n-ignore：localizedCommands 用时翻译
		description: "导演备注：写一句戏外指示，影响下一拍的演出或重 roll；不进入剧情历史（无参清除）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "roleplay",
	},
	{
		name: "swipe",
		usage: "/swipe [prev|next|new]",
		description: "切换回复变体（prev/next；在末条 next=再生成；new=强制再生成）。不产生世界线", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "roleplay",
	},
	{
		name: "rewind",
		usage: "/rewind [N]",
		description: "回退 N 个用户轮（默认 1；撤销本轮讨论与正文改动）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "drop",
		usage: "/drop",
		description: "删掉最后一条角色回复或讨论（保留你的上一条输入，可改后再发）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: false,
		mode: "all",
	},
	{
		name: "editreply",
		usage: "/editreply <正文>", // i18n-ignore：localizedCommands 用时翻译
		description: "把最后一条角色回复改写成给定正文（不调用模型；原回复留在会话树）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "roleplay",
	},
	{
		name: "greeting",
		usage: "/greeting [N|next|prev]",
		description: "切换开场白（会话未开聊时可即时替换；已开聊则记入下次新会话）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "roleplay",
	},
	{
		name: "branch",
		usage: "/branch",
		description: "从当前剧情点开新分支（新会话文件，原线完整保留）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: false,
		mode: "roleplay",
	},
	{
		name: "compact",
		usage: "/compact [auto|story|discussion]", // i18n-ignore：localizedCommands 用时翻译
		description: "压缩较早对话为剧情向摘要，腾出上下文（可选附加摘要侧重点）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "store",
		usage: "/store [存档名]", // i18n-ignore：localizedCommands 用时翻译
		description: "在当前剧情点钉一个存档（世界线节点 / 检查点快照）；省略名称则用默认名", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "back",
		usage: "/back [存档名]", // i18n-ignore：localizedCommands 用时翻译
		description: "回档到存档点（省略则回当前线上最近存档）；账本随树同步", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "roleplay",
	},
	{
		name: "line",
		usage: "/line",
		description: "查看世界线与存档时间线", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: false,
		mode: "all",
	},
	{
		name: "state",
		usage: "/state",
		description: "查看当前世界状态与正文目录", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: false,
		mode: "all",
	},
	{
		name: "scribe",
		usage: "/scribe",
		description: "手动触发一轮场记，基于最新剧情刷新状态栏与世界状态", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: false,
		mode: "all",
	},
	{
		name: "roster",
		usage: "/roster [list | del <表> <名称> | clear-gone [表] | merge <表> <旧名> => <目标名>]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看、清理非活跃或合并登场名录条目（表：characters/places/items/events）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "lore",
		usage: "/lore <关键词>", // i18n-ignore：localizedCommands 用时翻译
		description: "检索世界书条目（检验某个说法能否命中设定）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "roleplay",
	},
	{
		name: "import",
		usage: "/import <聊天.jsonl路径> [目标文件名]", // i18n-ignore：localizedCommands 用时翻译
		description: "将酒馆聊天记录原样放入当前工作区 memory/（默认 ST.jsonl，不覆盖已有文件）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "export",
		usage: "/export [txt / md / html / zip]", // i18n-ignore：localizedCommands 用时翻译
		description: "导出当前小说正文（一键拼接 txt/md/离线目录 html/分章 zip）或当前扮演对话记录", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "status",
		usage: "/status",
		description: "查看当前工作区、模式、主模型、正文与上下文状态总览", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: false,
		mode: "all",
	},
	{
		name: "help",
		usage: "/help [关键词]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看当前模式可用命令清单与简要用法", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "mode",
		usage: "/mode [roleplay|agent]",
		description: "在同一 V3 工作区内切换扮演（roleplay）或写作（agent）模式", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "workspace",
		usage: "/workspace [list|switch|create|from-card|clone|rename|delete|check|pack|meta|export|import]",
		description: "管理 V3 工作区全生命周期（列举/切换/创建/解包/克隆/体检/导入导出）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "model",
		usage: "/model [list | <provider/id|序号> | thinking <档位> | side|writer|actor <follow|provider/entry>]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看或切换主模型、思考档位及旁路/执笔/扮演子模型", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "channel",
		usage: "/channel [list|test|fetch|add|update|del]",
		description: "管理模型 API 渠道并测试连通性或拉取远端模型列表", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "auth",
		usage: "/auth [list | set <provider> <apiKey> | del <provider>]",
		description: "查看、写入或移除各模型渠道的 API 凭据", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "config",
		usage: "/config [get [键名] | set <键名> <值>]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看或修改全局运行配置（中转策略、采样、压缩周期、极速模式等）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "history",
		usage: "/history [story|card|all] [条数]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看当前 V3 工作区统一版本历史（配合 /restore <id> 恢复）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "story",
		usage: "/story [list | read <序号|文件名> | del <序号|文件名> | diff <commitId>]", // i18n-ignore：localizedCommands 用时翻译
		description: "列出、阅读、删除当前工作区正文章节或查看检查点差异", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "card",
		usage: "/card [list | info <序号|路径> | del <序号|路径>]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看或管理全局角色卡原包库（assets/cards/）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "lorebook",
		usage: "/lorebook [list | entries <序号|路径> | copy <序号|路径> | del <序号|路径>]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看全局共享世界书库并将条目拷入当前工作区", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "persona",
		usage: "/persona [list | use <序号|名称> [--lock] | add <名称> :: <设定> | del <序号|名称>]", // i18n-ignore：localizedCommands 用时翻译
		description: "管理用户身份 Persona 并绑定至当前工作区", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "memory",
		usage: "/memory [status | search <词> | add <内容> | chunks | reembed | clear]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看、检索、入库、重建或清空向量记忆库", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "skill",
		usage: "/skill [list | del <global|card> <目录名>]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看全局/工作区二级技能库或删除技能", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "mcp",
		usage: "/mcp [list | sync | on <id> [--default] | off <id> [--default] | probe <id> | del <id>]",
		description: "查看、同步重连、启停或探测 MCP 外设服务器", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "sandbox",
		usage: "/sandbox [list | add-dir <目录> | del-dir <目录> | add-bash <前缀> | del-bash <前缀> | clear]", // i18n-ignore：localizedCommands 用时翻译
		description: "管理当前工作区永久沙箱目录与 Bash 命令白名单", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "rules",
		usage: "/rules [list | read <slot> | write <slot> <内容> | reset <slot>]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看、编辑或恢复全局提示词槽位（SYSTEM / APPEND_SYSTEM / AGENT_APPEND_SYSTEM / RP_WRITER / AGENT_WRITER）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "backup",
		usage: "/backup [create | trash | restore-trash <file> | vault | restore-vault <id>]",
		description: "创建项目完整备份、查看或还原回收站与资产快照仓", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "access",
		usage: "/access [status | set <密码> | clear]", // i18n-ignore：localizedCommands 用时翻译
		description: "查看、设置或清除 Web 访问密码", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "global",
		usage: "/global [list | new [名称] | open <序号|id> | rename <序号|id> <名称> | del <序号|id>]", // i18n-ignore：localizedCommands 用时翻译
		description: "进入或管理不绑定工作区的独立全局会话（继承全局技能与采样配置）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
	{
		name: "api",
		usage: "/api [list [关键词] | <GET|POST|PUT|DELETE> <路径> [JSON体]]", // i18n-ignore：localizedCommands 用时翻译
		description: "进程内直调任意 /api/* 控制端点（全项目 100% 控制直通口）", // i18n-ignore：localizedCommands 用时翻译
		takesArgs: true,
		mode: "all",
	},
];

export const localizedCommands = (locale?: UiLocale): CommandMeta[] =>
	RP_COMMANDS.map((c) => ({
		...c,
		usage: tFor(locale, c.usage),
		description: tFor(locale, c.description),
	}));

export const findCommand = (name: string): CommandMeta | undefined => RP_COMMANDS.find((c) => c.name === name);
