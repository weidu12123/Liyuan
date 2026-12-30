/**
 * V3 角色卡工作区类型与目录常量规范（docs/PLAN-CARD-WORKSPACE-V3.md §2）。
 *
 * 核心原则：
 * - 物理根复用现有 Docker 卷挂载点：`assets/cards/`（原包库）、`assets/lorebooks/`（共享世界书库）、
 *   `cards/<工作区名>/`（解压后的明文项目工作区）。
 * - 工作区目录内的可见文本文件（profile/ greetings/ lore/ ui/ scripts/ memory/ story/）即为唯一真相。
 * - `.liyuan/` 下仅存隐藏运行态（会话、账本、检查点快照、酒馆无损兜底舱）。
 */

export const WORKSPACE_VERSION = 3;

/** 工作区可见目录与文件 */
export const WS_COVER_FILE = "cover.png";
export const WS_CARD_FILE = "card.json";
export const WS_AGENTS_FILE = "AGENTS.md";
export const WS_APPEND_SYSTEM_FILE = "APPEND_SYSTEM.md";

export const WS_PROFILE_DIR = "profile";
export const WS_GREETINGS_DIR = "greetings";
export const WS_GREETINGS_GROUP_DIR = "group";
export const WS_LORE_DIR = "lore";
export const WS_LORE_CARD_SUBDIR = "card";
export const WS_UI_DIR = "ui";
export const WS_UI_RULES_FILE = "rules.json";
export const WS_SCRIPTS_DIR = "scripts";
export const WS_SCRIPTS_MANIFEST_FILE = "manifest.json";
export const WS_MEMORY_DIR = "memory";
export const WS_MEMORY_INDEX_FILE = "MEMORY.md";
export const WS_STORY_DIR = "story";
export const WS_SKILLS_DIR = "skills";
export const WS_PANELS_DIR = "panels";
export const WS_PRESET_DIR = "preset";

/** 工作区隐藏运行态目录（文件树默认折叠，沙箱对原生写工具硬保护） */
export const WS_META_DIR = ".liyuan";
export const WS_META_FILE = "workspace.json";
export const WS_COMPAT_FILE = "compat.raw.json";
export const WS_SESSIONS_DIR = "sessions";
export const WS_AGENT_SESSIONS_DIR = "agent-sessions";
export const WS_DRAFTS_DIR = "drafts";
export const WS_STATE_DIR = "state";
export const WS_STATE_FILE = "state.json";
export const WS_WORLDLINE_FILE = "worldline.json";
export const WS_PANELS_FILE = "panels.json";
export const WS_PANELS_META_FILE = "panels.meta.json";
export const WS_PANELS_ARCHIVED_DIR = "panels-archived";
export const WS_SCRIPT_DATA_DIR = "script-data";
export const WS_VECTOR_MEMORY_DIR = "vector-memory";
export const WS_RECAP_FILE = "recap.md";
export const WS_RECAP_JSON_FILE = "recap.json";
export const WS_HISTORY_DIR = "history";
export const WS_REPO_DIR = "repo";

/** profile/ 下各标准文本槽位文件名映射 */
export const PROFILE_SLOT_FILES = {
	description: "description.md",
	personality: "personality.md",
	scenario: "scenario.md",
	mes_example: "mes_example.md",
	system_prompt: "system_prompt.md",
	post_history_instructions: "post_history.md",
	creator_notes: "creator_notes.md",
} as const;

export type ProfileSlotKey = keyof typeof PROFILE_SLOT_FILES;

/** 共享素材库物理目录（与 docker-compose.yml 挂载点完全一致） */
export const LIBRARY_CARDS_DIR = "assets/cards";
export const LIBRARY_LOREBOOKS_DIR = "assets/lorebooks";
export const LIBRARY_PRESETS_DIR = "assets/presets";

export type ConstantLoreMode = "auto" | "inline" | "index";

/** 工作区隐藏元信息（.liyuan/workspace.json） */
export interface WorkspaceMeta {
	version: 3;
	/** 目录名即工作区稳定 ID */
	id: string;
	/** 展示名称（用户可改名） */
	name: string;
	/** 工作区默认/最近使用模式（不再锁死文件夹；向后兼容旧工作区读取） */
	mode: "roleplay" | "agent";
	/** 最近一次停留在哪个模式（roleplay | agent），下次打开优先恢复 */
	lastMode?: "roleplay" | "agent";
	/** 一次性迁移标记：历史 V3 mode:"agent" 工作区的旧 sessions/*.jsonl 已归位到 agent-sessions/ */
	agentSessionsMigrated?: boolean;
	/** 来源原包在 assets/cards/ 中的相对路径（若有） */
	sourceCard?: string;
	/** 从旧版迁移来的历史卡路径（供过渡期兼容映射） */
	legacyCardRef?: string;
	/** 选中的默认开场白序号（0 = first_mes） */
	greetingIndex?: number;
	/** 是否注入开场白 */
	greeting?: boolean;
	/** 是否启用一档卡面皮肤（默认 true） */
	skinEnabled?: boolean;
	/** 蓝灯（constant）世界书注入模式：auto（默认，≤32k 全注，超出部分自动降级目录索引按需 read）/ inline（全量常驻）/ index（全转按需索引） */
	constantLoreMode?: ConstantLoreMode;
	/** 工作区级身份覆盖（缺省继承全局） */
	userName?: string;
	userPersona?: string;
	/** 永久沙箱授权 */
	sandboxAllow?: string[];
	sandboxBashAllow?: string[];
	/** 创建与最近使用时间（ISO） */
	createdAt: string;
	updatedAt?: string;
}

/** 工作区可见卡元信息（card.json） */
export interface WorkspaceCardJson {
	name: string;
	nickname?: string;
	creator?: string;
	character_version?: string;
	tags?: string[];
	spec?: string;
	spec_version?: string;
	creation_date?: number;
	modification_date?: number;
	creator_notes_multilingual?: Record<string, string>;
	source?: string[];
	assets?: Array<Record<string, unknown>>;
	/** 酒馆原生 depth_prompt（data.extensions.depth_prompt） */
	depth_prompt?: { prompt: string; depth: number; role: string };
	/** 酒馆原生 talkativeness / fav / world */
	talkativeness?: string | number;
	fav?: boolean;
	world?: string;
}

/** 100% 酒馆无损兜底舱（.liyuan/compat.raw.json） */
export interface WorkspaceCompatRaw {
	version: 1;
	/** 原始输入是 V1 顶层平铺，还是 V2/V3 嵌套 .data */
	layout: "v1-flat" | "v2-data" | "v3-data";
	/** 原始顶层 spec / spec_version */
	spec?: string;
	spec_version?: string;
	/** 原始顶层除 spec / spec_version / data / 已拆出 V1 字段之外的全部未知键 */
	topExtra?: Record<string, unknown>;
	/** 原始 data 下除标准已拆字段、character_book、extensions 之外的全部未知键 */
	dataExtra?: Record<string, unknown>;
	/** 原始 data.extensions 下除 regex_scripts、TavernHelper*、depth_prompt、talkativeness、fav、world 之外的全部未知插件键（如 risuai / chub 等） */
	extensionsExtra?: Record<string, unknown>;
	/** 是否原生带有顶层与 data 镜像的 V1 兼容字段（ST V2/V3 导出常在顶层同时留 name/description 等） */
	mirroredTopFields?: string[];
	/** 原始 JSON 缩进/来源提示 */
	sourceFormat?: "png" | "json";
}

/** 世界书书级元数据（lore/<书名>/book.json） */
export interface LoreBookMeta {
	version: 1;
	name: string;
	description?: string;
	scan_depth?: number;
	token_budget?: number;
	recursive_scanning?: boolean;
	/** 来源标记：card-embedded（卡自带）| library-copy（从共享库拷入）| user（手动新建）| card-import（导入卡自动收录到共享库） */
	source?: "card-embedded" | "library-copy" | "user" | "card-import" | "legacy-overlay";
	/** 若为从共享库拷入或来自某卡，记录来源名 */
	sourceName?: string;
	/** 原卡 character_book.entries 是数组还是 { [uid]: entry } 字典 */
	rawEntriesShape?: "array" | "object";
	/** 书级 extensions 与未知键兜底 */
	extensions?: Record<string, unknown>;
	extra?: Record<string, unknown>;
}

/** 世界书单条 .md 文档结构（YAML Frontmatter + 纯正文） */
export interface LoreEntryDoc {
	/** 相对所在书目录的文件名（如 001-世界观.md） */
	file?: string;
	uid: number | string;
	/** 若原始 entries 是对象字典，保留原对象键（防止 key !== String(uid) 时丢失） */
	rawObjectKey?: string;
	title: string;
	keys: string[];
	secondary_keys: string[];
	enabled: boolean;
	constant: boolean;
	selective: boolean;
	order: number;
	position?: string | number;
	depth?: number;
	role?: "system" | "user" | "assistant";
	outlet?: string;
	/** 原侧挂 .判定.json 的声明信息 */
	declare?: {
		label?: string;
		family?: string;
		method?: string;
		signals?: string[];
	};
	/** 完整 ST / V3 高级字段与条目级 extensions 兜底（原样保留） */
	raw_extra?: Record<string, unknown>;
	/** 原始字段命名方言提示（写回时尽量贴合原包：st = key/disable/order, v2 = keys/enabled/insertion_order） */
	dialect?: "st" | "v2";
	/** 条目纯正文（原样保留，不修改内部 YAML/注释/宏/EJS） */
	content: string;
}

/** ui/rules.json 中的单条正则规则 */
export interface UiRuleRecord {
	id?: string;
	scriptName: string;
	findRegex: string;
	/** 较长或含 HTML/换行的替换体抽成同目录 .html 文件 */
	templateFile?: string;
	/** 短替换体可直接内联；当同时存在 templateFile 时以 templateFile 磁盘内容为准 */
	replaceString?: string;
	trimStrings?: string[];
	placement: number[];
	disabled: boolean;
	markdownOnly: boolean;
	promptOnly: boolean;
	runOnEdit?: boolean;
	substituteRegex?: number;
	minDepth?: number | null;
	maxDepth?: number | null;
	rawExtra?: Record<string, unknown>;
}

export interface UiRulesManifest {
	version: 1;
	rules: UiRuleRecord[];
}

/** scripts/manifest.json 中的脚本清单 */
export interface ScriptManifestItem {
	id: string;
	name: string;
	file: string;
	enabled: boolean;
	type?: string;
	info?: string;
	data?: Record<string, unknown>;
	button?: { enabled: boolean; buttons: Array<{ name: string; visible: boolean }> };
	/** 若原脚本位于 TavernHelper 文件夹树下，记录文件夹路径与开关 */
	folderPath?: Array<{ name: string; enabled?: boolean; rawExtra?: Record<string, unknown> }>;
	/** 若原脚本正文原本被 ``` 代码围栏包裹，记录围栏信息以便导出还原 */
	wrappedFence?: string;
	/** 若原脚本被 { type:"script", value:{...} } 包装 */
	wrappedValueNode?: boolean;
	rawExtra?: Record<string, unknown>;
}

export interface ScriptManifest {
	version: 1;
	/** 原始命名空间形态，确保打包回酒馆 100% 还原 */
	namespace?: "TavernHelper" | "tavern_helper" | "TavernHelper_scripts";
	containerShape?: "object-scripts" | "object-script-scripts" | "object-script-repo" | "tuple-array" | "legacy-flat";
	/** 命名空间内除 scripts/variables 外的其他未知键（如 global_settings 等） */
	namespaceExtra?: Record<string, unknown>;
	/** 卡预置脚本变量（characterScriptVariables / TavernHelper.variables） */
	variables?: Record<string, unknown>;
	/** 若原始变量来自旧平铺键 TavernHelper_characterScriptVariables */
	legacyVariablesKey?: boolean;
	scripts: ScriptManifestItem[];
}

/** 工作区所有派生子路径集合 */
export interface WorkspacePaths {
	dir: string;
	coverFile: string;
	cardFile: string;
	agentsFile: string;
	appendSystemFile: string;
	profileDir: string;
	greetingsDir: string;
	loreDir: string;
	uiDir: string;
	scriptsDir: string;
	memoryDir: string;
	storyDir: string;
	skillsDir: string;
	presetDir: string;
	metaDir: string;
	metaFile: string;
	compatFile: string;
	sessionsDir: string;
	agentSessionsDir: string;
	draftsDir: string;
	stateDir: string;
	stateFile: string;
	worldlineFile: string;
	panelsFile: string;
	scriptDataDir: string;
	vectorMemoryDir: string;
	recapFile: string;
	recapJsonFile: string;
	historyDir: string;
	repoDir: string;
}

/** 已解析的工作区描述 */
export interface WorkspaceInfo {
	id: string;
	dir: string;
	meta: WorkspaceMeta;
	card: WorkspaceCardJson;
	paths: WorkspacePaths;
	hasCover: boolean;
	sessionCount: number;
	modified: number;
}
