# V3 梨园原生预设体系执行方案（共享预设库 ↔ 工作区独立预设包）

> **状态**：**已于 2026-12-26 废弃拆除（提交 `1edda62` + `c962ad9`），本文仅作历史设计留档**
>
> **拆除原因与新架构去向**：旧版「工作区 `preset/{roleplay,agent}/` 四件套 + 共享预设库 + 8 份零碎内置技能 + 工作区根级 `APPEND_SYSTEM.md`/`AGENTS.md`」存在多头重叠与陈旧八股堆积。2026-12-26 已彻底删除 `src/native-preset.ts`、`server/rest-native-preset.ts`、`assets/default-preset/`、`assets/builtin-presets/`、`NativePresetPanel.tsx`、8 份冗余技能（含 `prose-craft` / `preset-authoring`）及工作区根目录规则注入；整条调用链现已收口为**三板块净骨架**（`1. 启动前加载`：全局 `SYSTEM.md` + 模式 `APPEND_SYSTEM.md` / `AGENT_APPEND_SYSTEM.md` → `2. 幕后推演`：`rp-scene-analysis` / `scene-character-analysis` → `3. 动笔写正文`：脱壳 1 跳留空待填装）。第三方酒馆预设 `.json` 的编译净稿预览（`src/preset-assemble.ts` / `StPresetPreview.tsx`）继续保留在 `assets/presets/` 参考素材区。详见 `docs/PLAN-SHARED-VIEW-COMPOSER.md` §四。
>
> ---
>
> *以下为历史归档原文：*
>
> **原核心理念**：彻底告别「把酒馆预设 JSON 当作运行时一等公民」及「在项目内解析/拆解第三方预设」的老路，构建纯净、自洽的梨园原生预设生态。原生预设与 V3 角色卡、世界书完全同构——**统一共享预设库（`assets/presets/`，自动播种 3 套随包内置预设）负责收藏、直编、复用与导入导出；每个工作区按扮演 / 写作双端持有独立的明文预设槽位（`cards/<wsId>/preset/{roleplay,agent}/`），均完整消费四件套（控盘与采样 / `APPEND_SYSTEM.md` / `AGENTS.md` / `skills/`），互不污染、直接进 `WorkspaceRepo` 版本回退与 `.liyuan-ws.zip` 迁移、并可一键存回预设库或由写作 Agent 直接读改。**
> **设计红线**：① **零默认注入的极简基线**——官方默认包 `assets/default-preset/` 保持纯空槽位零注入骨架（`wordRange: null`、`useSamplers: false`、0 技能、空正文零泄漏），另随仓附带 `roleplay-general` / `writing-general` 两套通用内置预设供按需选用；② **开源合规干净**——代码、内置预设/Skill、UI 文案与测试严禁出现色情/NSFW/破限措辞，也不在项目内提供或引导拆解第三方酒馆预设的脚本、路由或提示词（仅保留纯技术请求/中转层能力如防路由混淆、上下文打包、工具交稿，以及通用大 JSON/JSONL 只读探查工具 `json_query` 与中立酒馆预设编译净稿预览）。

---

## 一、核心架构与物理布局

### 1.1 双层存储（100% 同构 V3 角色卡 & 世界书）

| 层级 | 物理路径 | 职责 |
|---|---|---|
| **官方内置预设包** | `assets/default-preset/` + `assets/builtin-presets/{roleplay-general,writing-general}/`（随仓库/发布包/Docker 分发） | 随梨园自带的 3 套官方内置原生预设模板（空白默认骨架 `default` + 扮演/写作两套通用初版），首次启动或库中缺省时自动幂等播种/只读回落，标记 `isBuiltin: true` 且支持按 ID 重置，绝不覆盖用户改过的副本，不触碰 `.gitignore` 中的 `assets/presets/` 用户数据隔离线 |
| **共享预设库（统一池）** | `assets/presets/<preset-id>/` | 双端共用的单一共享预设池：用户收藏、自建、在线直编、从工作区存回或从 `.liyuan-preset.zip` 导入的预设包集合（非内置删除接入 `AssetVault` 软删进回收站） |
| **工作区本地预设（双端独立）** | `cards/<wsId>/preset/{roleplay,agent}/`（`WS_PRESET_DIR = "preset"`） | 本工作区按扮演 / 写作双端隔离的独立副本：新建工作区按 `config.defaultPresets.{roleplay,agent}` 自动展开；双端各吃完整四件套且互不干扰，老扁平 `preset/` 写前无损迁入 `preset/roleplay/`，历史 `preset/btw/` 目录静默忽略不删用户文件 |

### 1.2 单个原生预设包的明文集合结构（四去向直白映射）

```text
<preset-root>/
├── preset.json          # 控盘与采样（人称 / 字数 / 采样参数 / 元信息）
├── APPEND_SYSTEM.md     # 注入 APPEND_SYSTEM.md：顶层系统提示与创作语境（复用 src/prompt-entries.ts ## 条目 + <!-- --> 开关）
├── AGENTS.md            # 注入 AGENTS.md：常驻写作与文风规则（复用 src/prompt-entries.ts ## 条目 + <!-- --> 开关）
└── skills/              # 注入 preset/skills/：按需加载 Skills（agentskills.io: <dir>/SKILL.md，经 skill_read 按需加载，零常驻 Token 税）
    └── <skill-dir>/
        └── SKILL.md
```

- **极简空槽位与零泄漏机制**：
  - 官方默认包 `assets/default-preset/` 保持精简中性基础条目，并仅预留 4 个默认关闭（`<!-- ... -->`）的粗粒度空槽位：`APPEND_SYSTEM.md` 下的 `自定义核心约束`，以及 `AGENTS.md` 下的 `文风与笔法`、`禁用词与避雷`、`其他补充规则`。
  - `src/prompt-entries.ts` 的 `renderForModel` 自动跳过正文为空的条目（哪怕手动打开也零 Token 注入）；`src/native-preset.ts` 的有效计数只统计「已启用且非空」条目；`server/rest-native-preset.ts` 的 `op: "edit"` 支持携带 `enabled?: boolean`，用户在工作台填完空槽位保存时自动一并启用。

### 1.3 `preset.json` 数据契约

```ts
export type NativePresetPov = "inherit" | "first" | "second" | "third" | "custom";

export interface NativePresetWordRange {
	min: number;
	max: number;
}

export interface NativePresetControls {
	/** 叙事人称：inherit=跟随卡设定；first/second/third/custom */
	pov: NativePresetPov;
	/** pov === "custom" 时的自定义人称说明 */
	povCustom?: string;
	/** 目标篇幅字数；null/undefined 表示不设字数参考 */
	wordRange?: NativePresetWordRange | null;
	/** 是否启用本预设的采样参数（默认 true；false 时退回模型默认） */
	useSamplers?: boolean;
}

export interface NativePresetManifest {
	version: 1;
	name: string;
	description?: string;
	author?: string;
	tags?: string[];
	modes?: Array<"roleplay" | "agent">;
	recommendedModels?: string;
	/** 来源共享库预设 ID（方便“更新回库”与展示来源） */
	sourceLibraryId?: string;
	controls: NativePresetControls;
	/** 采样参数（复用 src/samplers.ts 投影键） */
	samplers?: Record<string, number>;
	updatedAt?: string;
}
```

### 1.4 通用无静默过滤原则（Phase 7 演进）

- 现有 `## 标题` + `<!-- ... -->` 注释开关保持 100% 兼容，`renderForModel` 自动跳过空正文条目（零 Token 注入）。
- 随着 Phase 7 完成「扮演 / 写作 / 助手三端独立预设槽位」拆分，预设恢复为**通用包**：`renderNativePresetForMode` 与引擎不再按旧单预设时代的 `<!-- mode: roleplay|agent -->` 注释静默吞掉预设内条目或预设内技能（全局 `mode === "authoring"` 的改卡技能仍仅对写作与 `@助手` 可见）。

---

## 二、运行时装配、双模式消费与老工作区兼容

### 2.1 老工作区零侵入兼容策略

1. **新建工作区**（`createBlankWorkspace` / `importCardArchive` / `unpackArchiveToNewWorkspace`）：
   - 读取 `config.defaultPreset`（缺省 `"default"`）；若非空字符串，自动将对应共享库预设（找不到时回落 `assets/default-preset/`）展开复制到 `<ws>/preset/`。
   - 若用户显式设 `config.defaultPreset = ""`，则新建工作区不预装预设。
2. **老工作区（磁盘上尚无 `<ws>/preset/`）**：
   - **只读浏览不改盘**：打开或查看工作区绝不静默篡改磁盘；
   - **运行时解析**：若 `<ws>/preset/` 存在则以此为唯一真相；若不存在，当工作区尚有历史残留 `（预设）` 条目在根目录 `APPEND_SYSTEM.md`/`AGENTS.md` 时照旧生效不双倍注入，否则按 `config.defaultPreset` 只读回落默认预设（前端清晰标注「使用默认模板 · 调整任意选项将自动生成本工作区独立副本」）；
   - **首次编辑自动实例化**：用户在通用面板改人称/字数/采样/条目，或点击「应用预设」时，自动实例化 `<ws>/preset/`（并走 `WorkspaceRepo` 记录检查点），同时幂等清理根目录 `APPEND_SYSTEM.md`/`AGENTS.md` 里残留的旧 `（预设）` 寄生条目（清理前备份原文件到 `<ws>/.liyuan/legacy-preset-backup-*.md`），保证绝不双份注入。

### 2.2 系统提示词与动态注入层次（结构 1 工程底盘 + 三端完全对称）

系统提示词采用**结构 1**（一份共同工程底盘 `SYSTEM.md` + 三份极简物理交互面差异），零文风/零叙事主权/零结尾问句引导，文风与创作规则全部归属预设与工作区手写文件；工作区根目录手写 `APPEND_SYSTEM.md` 与 `AGENTS.md` 三端对称注入：

**扮演模式（`buildStageSystemPrompt` + `buildStageInjection`）**：
1. 引擎底座：`SYSTEM.md` + 全局 `APPEND_SYSTEM.md`（仅定义稿纸交付与台前只读边界）
2. **预设顶层提示**：`<ws>/preset/roleplay/APPEND_SYSTEM.md`
3. 工作区手写提示：`<ws>/APPEND_SYSTEM.md`（100% 纯净手写）
4. 角色卡本体：`profile/*.md` + 用户人设 + 蓝灯 `lore/**/*.md`
5. **预设常驻规则**：`<ws>/preset/roleplay/AGENTS.md` + 控盘人称规则（`controls.pov !== "inherit"`）
6. 工作区手写规则：`<ws>/AGENTS.md`（100% 纯净手写）
7. 工作区导览（`buildWorkspaceGuide`）+ `MEMORY.md` + MCP + 精简消息流约定 + 卡作者 `system_prompt`
8. **末端动态注入**：`controls.wordRange` 接入 `buildStageInjection({ wordRange })`

**写作模式（`agentSystemPrompt`）**：
1. 引擎底座：`SYSTEM.md` + 全局 `AGENT_APPEND_SYSTEM.md`（仅定义正文文件与讨论区交付边界）
2. **预设顶层提示**：`<ws>/preset/agent/APPEND_SYSTEM.md`
3. 工作区手写提示：`<ws>/APPEND_SYSTEM.md`
4. 角色卡概要 + 蓝灯世界书 + `MEMORY.md`
5. **预设常驻规则**：`<ws>/preset/agent/AGENTS.md` + 控盘人称规则 + 控盘字数参考行（若有）
6. 工作区手写规则：`<ws>/AGENTS.md`
7. 工作区导览 + 正文目录约定

**旁路助手（`btwSystemPrompt`）**：
1. 引擎底座：`SYSTEM.md` + 全局 `BTW_APPEND_SYSTEM.md`（仅定义戏外边界与资产操作原则）
2. **预设顶层提示**：`<ws>/preset/btw/APPEND_SYSTEM.md`
3. 工作区手写提示：`<ws>/APPEND_SYSTEM.md`
4. 剧目简介 + 工作区导览 + `MEMORY.md`
5. **预设常驻规则**：`<ws>/preset/btw/AGENTS.md` + 控盘人称/字数（若有）
6. 工作区手写规则：`<ws>/AGENTS.md` + 助手性格设定（`btwPersona`）

**按需 Skills 三级隔离合并与采样投影**：
- 每个角色独立合并：`全局 <cwd>/skills/` → `工作区本角色预设 <ws>/preset/<role>/skills/` → `工作区 <ws>/skills/`（同名高优先覆盖低优先，带 `scope` / `presetName` / `shadowedBy`）。
- 三端均完整消费各自预设槽位的 `samplers`（当 `controls.useSamplers !== false` 且非空 → `config.samplers` 兜底 → 模型默认），统一经 `src/samplers.ts` 与 `relay.ts`（含 `profile === "none"` 剥离守卫）发包。

### 2.3 沙箱、文件浏览器、版本库、归档与 Watcher 闭环

- `src/workspace-types.ts`：新增 `WS_PRESET_DIR = "preset"`、`WS_PRESET_MANIFEST_FILE = "preset.json"`、`LIBRARY_PRESETS_DIR = "assets/presets"` 与 `WorkspacePaths.presetDir`。
- `src/sandbox.ts`：`RP_READONLY_ALLOWED_ROOT_NAMES` 加入 `"preset"`（扮演主模型严格只读可读 `preset/`；Agent 与 `@助手` 完整读写 `<ws>/preset/`）。
- `src/workspace-fs.ts`：`WORKSPACE_ROOT_PRIORITY` 加入 `preset`（与 `panels` 一起补齐确定顺序）；`HOT_INJECT_WORKSPACE_PATHS` 加入 `preset/APPEND_SYSTEM.md`、`preset/AGENTS.md`（自动挂「常驻」徽标）。
- `src/workspace.ts`：`workspaceContentStamp` 覆盖 `preset/preset.json`、`preset/APPEND_SYSTEM.md`、`preset/AGENTS.md`（跳过 `preset/skills/` 防改 skill 刷整卡缓存）；`cloneWorkspace` 自动带走 `preset/`。
- `src/workspace-store/repo.ts` & `archive.ts`：`preset/` 为可见工作区目录，自动进入版本历史与 `.liyuan-ws.zip` 整包迁移；顺手修复 `archive.ts` `rewriteImportedSessionsCwd` 遗漏 `btw/` 的 Bug。
- `server/workspace-watcher.ts`：加入 `WS_PRESET_DIR` 与 Linux 子目录监听（含 `skills/` 和 `preset/skills/`）。
- `server/main.ts`：顺手修复 `seedBuiltinSkills` 传入 `productRoot` 与 `cwd` 的桌面模式播种 Bug。

---

## 三、代码库边界与原生预设编写规范

> **核心原则**：不在代码库中保留任何酒馆预设 JSON 解析器、拼装器、中转提取器、脚本直转、单轮旁路 AI 提纯或第三方预设拆解引导（已彻底删除 `src/preset-doc.ts`、`src/preset-assemble.ts`、`src/preset.ts`、`src/stage/preset-relay-meta.ts`、`src/preset-declare.ts`、`src/spreset-config.ts`、`src/st-preset-extract.ts`、`scripts/convert-preset.mjs`、旧 `/api/preset*` 路由、`/stage-st` 搬运路由以及旧 `preset-distill` 技能）。

1. **纯中立原生编写规范**：随包仅提供 `assets/skills/preset-authoring/SKILL.md`，只介绍梨园原生预设的四层文件结构（`preset.json`、`APPEND_SYSTEM.md`、`AGENTS.md`、`skills/*/SKILL.md`）与编写纪律，不提及任何第三方酒馆预设或越狱概念。
2. **仅保留技术中转层与通用宏工具**：`RelayPolicyView`（`toolOutputMode`、`contextPackMode`、`antiRouteShield`）保留为独立于预设的全局发包策略；`src/preset-macro.ts` 仅服务于角色卡脚本与宏求值。

---

## 四、五阶段详细执行计划

### Phase 1：原生预设数据层、条目模式支持与官方默认包
- 扩展 `src/prompt-entries.ts`：支持可选 `<!-- mode: roleplay|agent -->` 注释标签解析、写入与 `renderForModel(md, { mode })` 按模式过滤。
- 新增内置默认预设包 `assets/default-preset/`（`preset.json` + `APPEND_SYSTEM.md` + `AGENTS.md` + 2 个内置 Skill `skills/combat-choreography/SKILL.md` & `skills/emotional-subtext/SKILL.md`）与中立规范技能 `assets/skills/preset-authoring/SKILL.md`。
- 新建单一主人模块 `src/native-preset.ts`：
  - 共享库管理：`ensureDefaultLibraryPreset`、`listLibraryPresets`、`readLibraryPreset`、`createLibraryPreset`、`cloneLibraryPreset`、`renameLibraryPreset`、`deleteLibraryPreset`、`exportNativePresetZip`、`importNativePresetZip`（复用 `src/ziplite.ts`）。
  - 工作区本地预设管理：`hasWorkspacePreset`、`readWorkspacePreset`、`resolveEffectiveNativePreset`（含老工作区只读回落）、`materializeWorkspacePreset`（首次编辑自动实例化 + 幂等清理旧 `（预设）` 残留并留备份）、`applyLibraryPresetToWorkspace`、`saveWorkspacePresetToLibrary`、`patchWorkspacePresetControls`、`patchWorkspacePresetMarkdown`、`saveWorkspacePresetSkill`、`deleteWorkspacePresetSkill`、`clearWorkspacePreset`。
  - 编译辅助：`compilePresetPovRule(controls, locale)`、`extractEffectiveSamplers(preset, config)`。
- 扩展 `src/workspace-types.ts`、`src/workspace.ts`、`src/types.ts`（`RpConfig.defaultPreset`）、`src/workspace-fs.ts`、`src/sandbox.ts`、`src/workspace-store/archive.ts`（顺修 `btw/` `cwd` 重写）。
- **验收**：新建 `test/native-preset.test.ts` 全覆盖 CRUD、zip 往返、工作区新建自动展开、老工作区无损回落与首次编辑实例化、旧 `（预设）` 清理留备份、条目模式过滤。

### Phase 2：双模式引擎、三级技能、采样投影、Watcher 与 CLI 先行
- `src/stage/materials.ts`：
  - `StageMaterials` 接入 `nativePreset: ResolvedNativePreset | null`；
  - `scanSkillFiles` 升级为三级扫描与覆盖：`global` < `preset`（`<ws>/preset/skills/` 或回落默认预设的 `skills/`） < `card`（`<ws>/skills/`），并兼容 `mode: "roleplay" | "agent" | "authoring"`；
  - `inputStamp` 兼容工作区与共享库默认预设指纹。
- `src/stage/assemble.ts`、`src/stage/agent.ts`、`src/stage/btw.ts`、`src/stage/engine.ts`、`src/kernel/relay.ts`：
  - 按 §2.2 顺序注入原生预设 `APPEND_SYSTEM.md`、`AGENTS.md`、控盘人称规则与 `wordRange`（扮演进末端事实块、写作进前缀规则行）；
  - `buildWorkspaceGuide` 提示 `preset/` 目录；
  - 扮演与写作双模式统一按模式过滤技能与接入原生预设 `samplers`（修复 `relay.ts` `profile === "none"` 剥离守卫）；
  - 卸载旧运行态 `extractDraftRules` 猜字数。
- `server/workspace-watcher.ts` & `server/main.ts`：
  - 监听 `preset/` 及 `skills/` 子目录；修复 `seedBuiltinSkills(productRoot, cwd)`；
  - 补全 CLI `/preset` 命令体系（在 `src/commands.ts` 正式注册 `/preset`，支持 `/preset` 状态查看、`/preset list`、`/preset use <id>`、`/preset pov <inherit|first|second|third|custom ...>`、`/preset words <min-max|off>`、`/preset save <name>`、`/preset clear`）。
- **验收**：新建 `test/native-preset-engine.test.ts` 验证扮演/写作/旁路三链路装配、前缀字节稳定、技能三级覆盖与模式过滤、采样投影、字数注入与 CLI 命令。

### Phase 3：REST 接口与前端「通用预设控制面板」+ 三层工作台
- 新建 `server/rest-native-preset.ts` 并在 `server/rest.ts` 挂载 `/api/native-presets/*`（工作区当前预设读取/控盘修改/条目开关与编辑/包内技能 CRUD/一键应用库预设/一键存回预设库/导出 zip；共享库列表/默认标记/新建/克隆/重命名/删除/导入 zip/导入酒馆 JSON）。
- `web/src/api.ts`：新增原生预设完整类型、请求封装与 `invalidateAfterWrite` 缓存联动。
- 重构 `web/src/components/PresetPanel.tsx` 与 `NativePresetPanel.tsx`（最终在 Phase 4–6 进一步收口为宽屏聚合「预设工作台」）：
  - `section="library"`（宽屏聚合「预设工作台」）：左侧直选「本局预设」或「共享预设库」母本，右侧四板块直白标明去向——`控盘与采样`（人称/字数/采样 + 折叠发包与中转策略）、`APPEND_SYSTEM.md`、`AGENTS.md`、`Skills`；
  - `section="prompts"`（顶栏「提示词」入口）：保留四份全局系统提示词（双行展示文件名）+ 局部 `APPEND_SYSTEM.md` / `AGENTS.md` 合并展示「来自预设」与「工作区手写」条目，支持直达预设工作台。
- 同步补齐 `web/src/i18n/en/preset.ts`、`web/src/i18n/en/workspace.ts`、`src/i18n/en/*.ts`。
- **验收**：`npm --prefix web run typecheck` + `build` 0 错，`test/i18n-check.test.ts` + `test/i18n-en-pipeline.test.ts` 全绿，隔离 Chrome 浅色 + 深色截图人工审图确认零错位零报错。

### Phase 4–6（2026-12-17 ~ 12-19：全仓洁净化、宽屏聚合工作台、去向命名与来源标注）
- **旧酒馆预设链路彻底清零与全仓洁净化**：
  - 彻底删除 `src/st-preset-extract.ts`、`src/preset-doc.ts`、`src/preset-assemble.ts`、`src/preset.ts`、`src/stage/preset-relay-meta.ts`、`src/preset-declare.ts`、`src/spreset-config.ts`、`scripts/convert-preset.mjs`、旧 `/api/preset*` 路由、`/stage-st` 搬运路由与 `assets/skills/preset-distill/`；新建纯中立 `assets/skills/preset-authoring/SKILL.md`；
  - 清除全部源码、内置预设/技能、UI 文案、注释与测试中的成人/色情/破限措辞；升级 `deleteLibraryPreset` 接入 `AssetVault` 软删进回收站；仅保留角色卡脚本宏求值所用的 `src/preset-macro.ts` 与技术层 `RelayPolicyView`。
- **宽屏聚合「预设工作台」（`NativePresetPanel.tsx` + `workspace-middle-slot-wide`）**：
  - 将「本局预设」与「共享预设库」合为单一宽屏工作台（支持在库内直接在线编辑共享库母本，无需先拷进工作区），采用 CSS Container Queries（`preset-wb` @ 780/640/420px、`preset-main` @ 539px）自适应三栏 / 双栏抽屉 / 手机端单栏下钻；
  - 4 个聚合 Tab 直接使用目标去向命名：**`控盘与采样`** / **`APPEND_SYSTEM.md`** / **`AGENTS.md`** / **`Skills`**，左栏预设卡片摘要统一为 `APPEND · AGENTS · Skill`；空槽位带「空槽位」标签与专属提示，保存非空即自动启用。
- **接收端「来自预设」标注与跨面板直达定位**：
  - `src/stage/materials.ts` 与 `GET /api/stage-skills` 补出 `presetName`、`shadowedBy`、`mode`；`SkillLibrary.tsx` 修复 `scope: "preset"` 错标成「全局」且开关报错的 Bug，改为琥珀色 **`来自预设`** 徽章（与 `当前工作区`/`全局` 清晰区分），支持直接开关并展开提供「在预设中编辑」按钮直达预设工作台对应 Skill；
  - `PresetPanel.tsx` 全局 4 槽标题双行亮出完整文件名，局部提示词在 `APPEND_SYSTEM.md` / `AGENTS.md` 分组内按注入顺序合并展示 **`来自预设`** 与 **`工作区手写`** 条目，支持直接开关及点击直达预设工作台对应条目（`App.tsx` 贯通 `NativePresetFocusRequest`，修复冷启动定位竞态）。

### Phase 7（2026-12-20：三端独立预设、遗留清洗、结构 1 系统提示词与随包内置通用预设 · 阶段性封存）
- **三端独立预设槽位与统一共享池**：
  - 工作区拆为 `cards/<wsId>/preset/{roleplay,agent,btw}/` 三套独立目录，三端均完整吃满四件套（含采样与独立按需 Skills），共享预设库维持单一统一池 `assets/presets/`；`config.defaultPresets` 按角色独立配置，老扁平 `preset/` 写前无损迁移。
  - 前端预设工作台新增 `[ 扮演 | 写作 | 助手 ]` 三端切换，同步支持每端独立设为默认及外部跳转带 `role` 定位；视觉经 Chrome 浅/深/EN/手机 7 图实审通过。
- **单预设时代残留清洗与结构 1 工程级系统提示词**：
  - 彻底清除旧系统提示词中的“左右脑互博”参考声明、越权文风/主权说教、`ask` 工具中的「把笔还给用户 / `<w2g>` 选项框」残留，以及 `renderNativePresetForMode` 的旧 `<!-- mode: ... -->` 静默过滤；对齐 `btwSystemPrompt` 正向装配顺序与三端手写 `AGENTS.md` 对称注入。
  - 重写中英双语 4 份工程级系统提示词（`SYSTEM.md` 共同工程底盘 + `APPEND_SYSTEM.md` / `AGENT_APPEND_SYSTEM.md` / `BTW_APPEND_SYSTEM.md` 三份纯交互面差异），并清空 `assets/default-preset/` 为 0 注入纯空槽位骨架。
- **三套随包内置通用预设（初版基线，阶段性封存）**：
  - 新增受仓库与发布包追踪的 `assets/builtin-presets/`：`roleplay-general`（`梨园通用 · 沉浸扮演`，代写/视角做成可开关条目 + 4 技能）、`writing-general`（`梨园通用 · 长篇写作`，长篇结构优先 + 4 技能）、`btw-general`（`梨园通用 · 幕后助手`，零硬性评判指标、不抢性格人设 + 2 实操技能）。
  - `src/native-preset.ts`、`server/rest-native-preset.ts` 与 `NativePresetPanel.tsx` 升级为多内置预设统一播种、只读回落、`isBuiltin` 保护与按 ID 重置（新建工作区默认仍走空白 `default` 零注入）。
  - **阶段性封存说明**：预设体系与底层接口已收口稳定，三套内置预设目前为初版可用基线，**尚未经过长期真机扮演/写作反复打磨**，后续待其余新架构改造完成、有精力实测调教后再迭代精修。
- **2026-12-21 平板体验补丁与三端规划底盘收口**：
  - `PresetPanel.tsx`「局部提示词」补齐 `[ 扮演 | 写作 | 助手 ]` 三端独立切签，避免扮演/写作两份 `APPEND_SYSTEM.md` 混显；
  - `NativePresetPanel.tsx` 左栏新增「第三方预设素材」分区，直览 `assets/presets/` 独立文件（点击进 4 视图 JSON 阅读器、`@` 引用、`+` 上传、软删，底部「导入」自动区分 `.zip`/`.json`）；
  - 双语模式底盘（`AGENT_APPEND_SYSTEM{.en,}.md` / `BTW_APPEND_SYSTEM{.en,}.md` / `APPEND_SYSTEM{.en,}.md`）收口为「三档量级分流 + 任务理解优先 + 动态规划 + 播报 ≠ 停手」（扮演台前零过程旁白），与 Phase 3 小说特化彻底解耦。
