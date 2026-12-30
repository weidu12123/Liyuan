# PLAN-CARD-WORKSPACE-V3 — 角色卡工作区化与文件浏览器统一架构重构执行文档

> **状态**：**Phase 0–6、工作区中立融合、模式中立统一底层事实（`src/workspace-store/`）、三板块提示词净骨架与预设快照（替代已拆除的旧原生双端预设）、无工作区独立会话及酒馆导入/大 JSON 基础设施均已落地**（2026-12-21 已彻底移除文中早期提及的 `@助手 / btw` 通道；2026-12-26 已彻底拆除旧原生预设壳与工作区根 `APPEND_SYSTEM.md`/`AGENTS.md` 注入；磁盘遗留目录均静默兼容不删用户文件）。双模式融合与三板块架构细节见 [PLAN-SHARED-VIEW-COMPOSER.md](./PLAN-SHARED-VIEW-COMPOSER.md)；统一底层存储详见 [PLAN-V3-UNIFIED-WORKSPACE-STORE.md](./PLAN-V3-UNIFIED-WORKSPACE-STORE.md)；极简酒馆聊天记录导入与大 JSON/JSONL 见 [PLAN-V3-ST-CHAT-IMPORT.md](./PLAN-V3-ST-CHAT-IMPORT.md)。
> **目标**：彻底拆除「酒馆黑盒原包（PNG/JSON）+ `创作/` 影子草稿 + 三层目录嵌套」的历史包袱，将梨园重构为 **「共享素材库（压缩包/母版）+ 两层透明项目工作区（解压后的标准源码目录 → 会话）」**，让项目层完整还原为真实、所见即所得的文件浏览器，同时 100% 无损兼容既有老用户数据、Docker 卷挂载与 SillyTavern V1/V2/V3 生态往返。

---

## 一、架构诊断与第一性原理

### 1.1 现行架构的四大病灶

经过全仓只读审计，当前复杂度与混乱全部源自以下四个叠加问题：

1. **把“编译发布包”当成了“源码真相”**
   - 酒馆 `.png`（JSON 经 Base64 塞在 `tEXt` chunk）或巨型 `.json` 等价于 `.apk` / `.zip` 压缩包。
   - 梨园此前把这份黑盒原包当成磁盘唯一真相，被迫叠出 4 层影子抽象：`cards/<卡>/创作/` 哈希文件目录（[src/card-authoring.ts](../src/card-authoring.ts)）→ 结构账本（[src/card-changes.ts](../src/card-changes.ts)）→ 板块猜测器（[src/card-outline.ts](../src/card-outline.ts)）→ 7 个代理读写工具（[src/tools/card.ts](../src/tools/card.ts) + [src/card-tools-service.ts](../src/card-tools-service.ts)）→ `prepare / check / apply / undo / rebase / conflict` 状态机。
2. **三层嵌套割裂了 Coding Agent 心智，催生 4 套重复文件浏览器**
   - 旧结构为 `cards/<卡>/{扮演对话|写作对话|对话}/<chatId>/会话/*.jsonl`，同时 `sandbox.ts` 把 `cardRoot` 降级为只读、把 `chatDir` 锁在下面一层，Agent 看不到卡全貌、无法用原生文件工具直接改卡。
   - 前端被迫长出 **4 套高度重叠的文件浏览器**：[FileExplorerSidebar.tsx](../web/src/components/FileExplorerSidebar.tsx)（2625 行）、[ProjectAssetsPanel.tsx](../web/src/components/ProjectAssetsPanel.tsx)（1186 行）、`SessionsPanel.tsx` 内的 `ChatAssetCenter`（254 行）、[UploadsPanel.tsx](../web/src/components/UploadsPanel.tsx)（310 行）；[App.tsx](../web/src/App.tsx) 中栏同时维护 7 路互斥 state 和两个 `FileViewerCenter` 实例。
3. **重型阻塞刷新链路与既有隐患**
   - [server/main.ts](../server/main.ts) 的 `softRefreshConfig` 每次串行等待 `presetSyncChain` + 调用 `session.prompt("/rprefresh")` 抢占 LLM 会话队列 + 全量广播 `resyncAll()`，却对工作区磁盘文件直改完全失明。
   - 审计同时发现 **3 个必须前置修复的既有高危 Bug**：
     - [src/backup.ts](../src/backup.ts#L56-L64)：`PROJECT_DIR_SCOPES` **漏掉了 `cards/`**，导致备份不包含卡空间数据；
     - [server/rest.ts](../server/rest.ts#L5522)：`PUT /api/config` 引用未定义变量 `body`（应为 `patch`），触发 `ReferenceError`；
     - [src/migrate-cards.ts](../src/migrate-cards.ts#L552-L604)：卡尚无子项目时跳过迁移却无条件删除了 `补充设定集.json`，且迁移旧卡根 `记忆/` 时丢弃了 `常驻摘要.md` / `记忆.md`。

### 1.2 V3 新架构的 6 条第一性原理（用户定案）

1. **原包 = 压缩包，工作区 = 解压后的完整项目文件夹**
   - 原始酒馆 `.png` / `.json` 作为母版存入角色卡库；导入/开玩即**解压为标准化的可读文件夹**，引擎、前端 UI、Agent 三方直接读写同一批磁盘文件；分享或归档时再一键打包编译回无损 `.png` / `.json`。
2. **彻底两层结构：工作区（解压后的卡项目）→ 会话线程**
   - 取消「卡 → 扮演/写作子项目 → 会话」三层嵌套；需要开平行剧情线或做魔改实验，直接**从卡库再解压一份**或**复制当前工作区文件夹**，天然物理隔离。
3. **共享世界书库 = 按值复制（Copy-in），绝不剪切**
   - 世界书最小存储粒度为 **一条一个 `.md` 文件**（YAML Frontmatter 存元数据，正文为纯设定文本）。
   - 导入角色卡时，卡自带世界书**自动复制一份**进入共享世界书库；解压建立工作区时，用户可自由选择是否挂载自带世界书（即便不挂载或后续删除，共享世界书库永远保有母本）。
   - 跨卡复用世界书 = 从共享世界书库**复制**进目标工作区的 `lore/<书名>/`；修改本工作区的世界书绝不污染共享库和其他工作区。
4. **项目层完全还原文件浏览器**
   - 左侧栏主角为「当前工作区真实文件树」，所见即所得；点击 `.md` / `.html` / `.js` / `.png` 在中栏统一 `FileViewerCenter` 内以对应专用视图（Frontmatter 表单 / 实时沙箱预览 / 语法检查）直接编辑，**保存即生效，零 `prepare / apply / rebase / conflict`**。
   - 写卡平台（`CardStudio`）瘦身为同一工作区目录的「10 板块结构化表单视图」。
5. **权限清晰 + 文本快照兜底**
   - **扮演主模型（RP）**：专心演戏，对工作区源码只读；
   - **旁路助手（`@助手` / Btw）与 Agent 对话**：以当前工作区为根目录，拥有对卡源码文件与正文的完全读写权（仅 `.liyuan/` 内部托管运行态受硬写保护）；
   - 安全网靠「目录级内容寻址检查点快照（一键回滚）+ 角色卡库纯净母版」，不再靠隐藏文件。
6. **物理路径零断卷（保护 Docker 与存量用户）**
   - 核对 [docker-compose.yml](../docker-compose.yml) 后，**直接复用既有挂载根路径**而不平白改名：
     - `assets/cards/` → **角色卡库（原始 PNG/JSON 压缩包母版仓）**
     - `assets/lorebooks/` → **共享世界书库**
     - `assets/presets/` → **共享预设库**
     - `assets/personas/` → **共享用户角色库**
     - `skills/` → **全局技能库**
     - `cards/<工作区名>/` → **项目层工作区根（每目录即一个解压后的完整角色卡项目）**
   - 升级时 `docker compose up -d --build` 零断卷、零数据流失。

---

## 二、物理目录与文件格式规范（唯一真相规格书）

### 2.1 根目录全貌

```text
<梨园项目根>/
  liyuan.config.json               # 全局配置（当前 workspace、默认预设/采样、界面与引擎偏好）
  liyuan.agent.json                # 模型渠道配置（100% 保持 version:1 不变）

  assets/                          # 全局共享素材库（对 Agent 默认只读，防误污染）
    cards/                         # 【角色卡库】原始 .png / .json 压缩包集合（含 default_* 种子卡）
    lorebooks/                     # 【共享世界书库】每本书一个目录（<书名>/*.md + book.json）或兼容既有 *.json
    presets/                       # 【全局预设库】按引用实时切换
    personas/                      # 【用户角色库】personas.json + 头像（按引用，byWorkspace 兼容 byCard）
    .vault/                        # 资产快照仓（扩展覆盖 cards/ 核心明文文件 + assets/）
    .回收站/                        # 统一软删除回收站

  skills/                          # 【全局技能库】
  .liyuan-uploads/  .liyuan-media/ # 全局上传与媒体库

  cards/                           # 【项目层工作区根】每个一级目录 = 一个完整解压的角色卡工作区
    <工作区目录名>/                 # 例：cards/《苍岚》v5.5.4/、cards/《苍岚》v5.5.4-支线/
      ...                          # 见 §2.2
```

### 2.2 单个工作区目录标准结构（`cards/<工作区名>/`）

```text
cards/<工作区名>/
  # ── 人类与 Agent 一眼看清的可见项目文件（文件浏览器直接呈现、直接读写） ──
  cover.png                        # 封面立绘（纯 PNG/WebP，原像素与非卡 chunk 原样保留；无封面可缺省）
  card.json                        # 卡标准元信息（卡名/昵称/作者/版本/标签/spec/V3 assets 等）
  AGENTS.md                        # 本工作区给 Agent 的协作说明/规则（不再强锁只读，可自由编辑）
  APPEND_SYSTEM.md                 # 工作区级追加系统规则（可选）

  profile/                         # 核心人设与背景（纯 Markdown，所见即所得）
    description.md                 # data.description
    personality.md                 # data.personality
    scenario.md                    # data.scenario
    mes_example.md                 # data.mes_example
    system_prompt.md               # data.system_prompt
    post_history.md                # data.post_history_instructions
    creator_notes.md               # data.creator_notes（若含多语言则存 card.json.creatorNotesMultilingual）

  greetings/                       # 开场白（按文件名字典序即序号，00 恒为 first_mes）
    00-default.md                  # first_mes
    01-alt.md                      # alternate_greetings[0]
    ...
    group/                         # （可选，若有 V3 group_only_greetings）
      01-group.md

  lore/                            # 本工作区挂载的全部世界书（100% 自包含、按书分子目录）
    card/                          #   卡自带世界书（解压时按用户勾选创建或不创建）
      book.json                    #     书级元数据（name, description, scan_depth, token_budget, recursive_scanning, rawEntriesShape, extensions）
      001-世界观总览.md             #     一条一个 .md（YAML Frontmatter + 正文）
      002-境界体系.md
    <从库拷入的书名>/               #   从 assets/lorebooks/ 复制进来的共享书（本工作区私有副本）
      book.json
      001-xxx.md

  ui/                              # 显示与提示词正则 + HTML/CSS 模板（全 placement 保留）
    rules.json                     #   正则规则有序索引与元数据（scriptName, findRegex, placement, disabled, markdownOnly, promptOnly, minDepth, maxDepth, trimStrings, substituteRegex, runOnEdit, templateFile, ...未知字段）
    01-状态栏.html                  #   含 HTML/多行模板的 replaceString 抽成真实 .html 文件，便于语法高亮与实时预览
    02-思维链美化.html

  scripts/                         # TavernHelper / 作者运行时脚本（真 .js 文件）
    manifest.json                  #   脚本容器元信息（namespace/isTupleArray/folderTree/variables + 每条 id/name/enabled/info/data/button/file）
    01-combat-system.js            #   纯 JS 源码（已剥离代码围栏，原生可 grep/edit/lint）

  memory/                          # 本工作区长期记忆（人可读可改）
    MEMORY.md                      #   常驻索引（对齐 Claude Code MEMORY.md）
    *.md                           #   分主题记忆/设定/复盘文档

  story/                           # 写作模式正文章节（按需；扮演模式可空）
    001-第一章.md

  skills/                          # 工作区级私有技能（兼容旧 技能/ 目录读取）

  # ── 隐藏运行态与兼容保底（文件树默认折叠，沙箱对原生写工具硬保护） ──
  .liyuan/
    workspace.json                 # 工作区元信息（version:3, id, name, mode:"roleplay"|"agent", sourceCard:"assets/cards/xxx.png", greetingIndex, skinEnabled, preset?, userName?, userPersona?, sandboxAllow, sandboxBashAllow, createdAt）
    compat.raw.json                # 100% 无损往返兜底舱：保存原始 spec/spec_version、顶层未知键、data 未知键、data.extensions 未拆解插件键（如 risuai / depth_prompt / world / chub 等）
    sessions/                      # 本工作区的主对话会话（*.jsonl）
    btw/                           # 本工作区的旁路助手会话（*.jsonl）
    drafts/                        # 稿纸持久化（原 稿件/<sid>/*.json）
    state/                         # 运行态账本（state.json, worldline.json, panels.json, script-data/*.json）
    vector-memory/                 # 本工作区向量检索分片（chunks.jsonl）
    recap.md                       # 跨会话前情提要（原 前情提要.md）
    history/                       # 内容寻址目录检查点仓（objects/<sha256>, checkpoints.jsonl），支持改卡/写文一键回退
```

### 2.3 核心文件 Schema 精确约定

#### (1) 世界书单条 `.md` 格式（`lore/<书名>/<序号>-<安全名>.md`）
```markdown
---
uid: 10
title: 灵气境界划分
keys: [境界, 炼气, 筑基]
secondary_keys: [修为]
enabled: true
constant: false
selective: false
order: 100
position: before_char          # before_char | after_char | an_top | an_bottom | at_depth | em_top | em_bottom | outlet（或数字 0..7）
depth: 4                       # 仅 at_depth 时使用
role: system                   # system | user | assistant
outlet: ""                     # 仅 outlet 时使用
declare:                       # 可选，替代旧侧挂 .判定.json
  label: knowledge             # knowledge | protocol | rule | ...
  method: auto
raw_extra:                     # 仅当条目含 ST/V3 高级扩展字段时才写入（干净条目不冗余输出）
  probability: 100
  useProbability: true
  selectiveLogic: 0
  excludeRecursion: false
  sticky: 0
  extensions: { ... }          # 任意第三方插件未知键原样透传
---

这里是纯文本/Markdown 设定正文，原样保留不重写（含 `[initvar]` / YAML / EJS / 宏等，绝不破坏注释与 `$meta`）。
```
- **设计要点**：
  - `uid=0` 严格合法（绝不走 `uid || index` 兜底）；
  - 未配置高级字段的普通条目，Frontmatter 保持极简 5~7 行，人和 Agent 阅读体验极佳；
  - 从旧酒馆卡导入的高级条目，通过 `raw_extra` 完整保留 ST 全部 35+ 字段（`case_sensitive`, `match_whole_words`, `use_regex`, `vectorized`, `probability`, `sticky`, `cooldown`, `delay`, `group*`, `automationId`, `characterFilter`, `extensions.*` 等），打包回酒馆时 100% 原样恢复；
  - 声明判定状态直接记录在条目 Frontmatter 的 `declare` 字段中，不再依赖易漂移的侧挂 `<book>.json.判定.json`（兼容旧读取）。

#### (2) `ui/rules.json` 与 `ui/*.html`
- `ui/rules.json` 保存全部 `regex_scripts`（**包含 `placement` 为 1/2/3/5/6 及 `disabled: true` 的所有规则**，不再只留显示规则）：
  - 当 `replaceString` 超过 80 字或包含 HTML/换行时，正文单独落盘为 `ui/<序号>-<安全名>.html`，`rules.json` 中记录 `"templateFile": "01-状态栏.html"`；短单行替换串可直接内联 `"replaceString": "..."`。
  - 每条规则保留 `id`, `scriptName`, `findRegex`, `trimStrings`, `placement`, `disabled`, `markdownOnly`, `promptOnly`, `runOnEdit`, `substituteRegex`, `minDepth`, `maxDepth` 以及任意 `rawExtra` 未知键。
  - 运行时 `cardfront.ts` 直接读取 `ui/rules.json` + 对应 `templateFile` 即可构建 `DisplayRule[]` 与 `promptRules[]`，**无需解析黑盒 PNG**。

#### (3) `scripts/manifest.json` 与 `scripts/*.js`
- 复用 [src/authorScripts.ts](../src/authorScripts.ts#L57-L225) 的**全部 5 种合法命名空间形态**解析：
  1. `extensions.TavernHelper` / `tavern_helper` 对象的 `scripts[]` / `script.scripts[]` / `script.scriptsRepository[]`；
  2. 二维键值对数组 `[["scripts", [...]], ["variables", {...}]]`；
  3. 旧版平铺 `TavernHelper_scripts[]` + `TavernHelper_characterScriptVariables`；
  4. 嵌套 `ScriptTree`（`type: "folder"` 文件夹树与 `type: "script"` 的 `value` 包装）；
  5. 单条脚本完整字段（`id`, `name`, `type`, `enabled`, `info`, `data`, `button`, `export_with`, `rawExtra`）。
- 每条脚本源码剥去代码围栏后落盘为真文件 `scripts/<序号>-<安全名>.js`；`scripts/manifest.json` 记录原始容器形态（`namespace`, `containerShape`, `folderTree`, `variables`），打包导出时 100% 还原原生态形态。

#### (4) 100% 无损往返编解码规则（`src/workspace-codec.ts`）
- **解码（`unpackCardToWorkspace`）**：
  - 魔数嗅探区分 PNG / JSON（不靠扩展名）；PNG 提取 `ccv3` 优先回退 `chara`，并**把去除 `ccv3`/`chara` 后的原始 PNG 二进制（保留所有像素与 `iCCP`/`pHYs`/`sRGB` 等非卡 chunk）存为 `cover.png`**。
  - 若是 JSON 卡且同目录有侧挂 `.png` 封面，拷贝为 `cover.png`。
  - 所有未映射字段（V1 顶层遗留键、V3 `assets`/`source`/`creation_date`/`modification_date`/`creator_notes_multilingual`、`data.extensions.depth_prompt`/`world`/`risuai`/`chub` 等）完整写入 `.liyuan/compat.raw.json`。
  - **Windows 安全文件名规则**：过滤 `\/:*?"<>|`、尾部空格与点、Windows 保留设备名（`CON`, `PRN`, `AUX`, `NUL`, `COM1..9`, `LPT1..9` 加 `_` 前缀）、单文件名截断 ≤ 60 字符 + 稳定序号前缀防重名，同时把完整原始标题原字存入 Frontmatter/`manifest.json`，保证导出绝不丢字。
- **编码（`packWorkspaceToCard`）**：
  - 以 `.liyuan/compat.raw.json` 为底板，深度合并当前工作区的 `card.json`、`profile/*.md`、`greetings/`、`lore/card/`（及可选并入其他 `lore/*/`）、`ui/`、`scripts/`；
  - **修复现有 PNG 双 Chunk 漂移缺陷（[src/card.ts](../src/card.ts#L201-L225)）**：输出 V3 PNG 时，**同步重写 `ccv3`（V3 JSON）与 `chara`（V2 降级兼容 JSON）两个 `tEXt` chunk**，确保导入酒馆、RisuAI 或任何 V2/V3 工具读取完全一致。

---

## 三、共享世界书库与按值复制流转协议

### 3.1 共享世界书库（`assets/lorebooks/`）的形态与兼容
- **支持双形态共存（渐进平滑）**：
  1. **新标准目录书**：`assets/lorebooks/<书名>/`（内含 `book.json` + 若干 `*.md` 单条文件），可在文件浏览器直接浏览编辑；
  2. **既有 ST `.json` 书**：`assets/lorebooks/<书名>.json`（兼容老用户和外部直接拖入的酒馆世界书 JSON，以及既有 `.判定.json`）。
- 底层统一提供 `LoreStore` 抽象：读、列出、预览、复制到工作区、导出 ST JSON 对两种形态完全透明；**从卡自动入库或前端新建的书默认落盘为新标准目录书（一条一个 `.md`）**，拖入的酒馆 `.json` 亦在导入时自动拆成标准目录书（保留原 JSON 备份于回收站/导出无损），让全系统世界书体验彻底统一。

### 3.2 四条核心流转闭环

| 用户动作 | 后端执行步骤 | 数据归属与副作用 |
|---|---|---|
| **1. 导入角色卡**（`.png` / `.json`） | ① 原包存入 `assets/cards/<安全名>.<ext>`；<br>② 若原包内 `character_book` 非空，**自动复制并拆解一份**到 `assets/lorebooks/<卡名>/`（来源标记 `source: "card-import"`，若同名自动加序号不覆盖用户已有书）；<br>③ 弹出/传入选项 `mountEmbeddedLore: boolean`（默认 `true`，导入时可选取消勾选）：解压创建 `cards/<工作区名>/`，仅当 `mountEmbeddedLore === true` 时将自带书写入 `cards/<工作区名>/lore/card/`。 | 角色卡库留纯净原包；共享世界书库留完整母本；工作区按用户意愿决定是否挂载。 |
| **2. 从世界书库复制到当前工作区** | 将 `assets/lorebooks/<书名>/`（或勾选的若干 `.md` 条目）**按值复制**到 `cards/<当前工作区>/lore/<书名>/`（自动避重名）。 | 工作区自包含；修改工作区副本绝不污染库和其他工作区；**取消旧 `config.lorebooks[]` 跨目录挂载指针**。 |
| **3. 卸载工作区世界书** | 将 `cards/<工作区>/lore/<书名>/` 移入回收站（或删除）。 | 共享库母本毫发无损，随时可重新拷回。 |
| **4. 回存 / 分享到世界书库** | 将 `cards/<工作区>/lore/<书名>/` 覆盖更新或另存一份到 `assets/lorebooks/<目标名>/`。 | 满足「在工作区里用 Agent 打磨完一本世界书，反哺回公共库供其他卡使用」的闭环。 |

---

## 四、权限模型、沙箱、工具瘦身与安全网

### 4.1 角色权限矩阵（清晰唯一）

| 执行面 | 对当前工作区源码（`profile/`, `greetings/`, `lore/`, `ui/`, `scripts/`, `story/`, `memory/`, `AGENTS.md`） | 对 `.liyuan/` 内部托管区（`sessions/`, `btw/`, `state/`, `history/`, `vector-memory/`, `compat.raw.json`） | 对全局共享库（`assets/*`, `skills/`） | 对其他工作区与项目外路径 |
|---|---|---|---|---|
| **RP 扮演主模型** | **只读**（`read/grep/find/ls` + 无参 `card_read` + `lorebook_search`） | 禁止访问 | 只读（`read/grep/find/ls`） | 禁止访问 |
| **旁路助手（`@助手` / Btw）** | **完全读写**（原生 `read/edit/write/ls/find/grep` + 受控 `bash` + `card_preview` / `card_check`） | 禁止写（防止破坏 `.jsonl`、账本与快照仓） | 只读（防改脏共享母版） | 走选择卡申请（`ask`） |
| **Agent 写作/创作模式** | **完全读写**（同旁路助手） | 禁止写 | 只读 | 走选择卡申请（`ask`） |

### 4.2 `src/sandbox.ts` 瘦身改造
- **删除旧三层逻辑**：移除 `isOtherChatPath`、`isLegacyCardMemoryPath`、`boostRecursiveLimitIfNeeded`、`ALL_CHATS_DIRS` 路径拆解、以及 [src/sandbox.ts](../src/sandbox.ts#L395,L410-L417) 中「硬禁原生写 `AGENTS.md`」与「硬禁原生写卡目录强制导流 `card_edit`」的旧拦阻。
- **新判定规则极简清晰**：
  - `workspaceDir` 为唯一自由读写根（对 Agent / Btw）；相对路径默认相对 `workspaceDir` 解析，`bash` 自动 `cd '<workspaceDir>'`；
  - `.liyuan/` 一级子目录硬拒绝写（`deny`），`ls`/`find`/`grep` 输出默认过滤 `.liyuan/`；
  - `assets/` 与 `skills/` 为 `readRoots`（只读）；其他 `cards/<other>/` 与项目外目录统一走 `ask` 选择卡授权（永久授权落 `.liyuan/workspace.json`）。

### 4.3 `创作/` 影子工程与角色卡工具去留矩阵

| 组件 / 工具 | 处置 | 说明 |
|---|---|---|
| `cards/<卡>/创作/`、`src/card-authoring.ts`、`src/card-changes.ts` | **全面退役**（兼容迁移完成后移除） | 目录本身即源码真相，彻底消灭哈希文件名与 `prepare/apply/rebase/conflict/undo` 状态机 |
| `card_edit`、`card_search`、`card_structure`、`card_apply` | **退役**（核心校验逻辑下沉） | 原生 `grep/find/read/edit/write` 直接胜任；把 `staticCheckCardResource`（JS/正则/HTML 内联 `<script>` 语法体检）与 `validateMeta`（Frontmatter 白名单校验）下沉为轻量 **`card_check`** 工具与写后钩子 |
| `card_preview` | **核心保留并升级** | 唯一文件系统无法替代的感官工具：直读当前工作区真实文件在浏览器渲染 + 正则管线追踪 + 几何硬体检 + 交互探针 + 真截图 |
| `card_overview` | **轻量化保留并改造** | 直读明文工作区生成**前端渲染链路关系图**（预设正则 + 卡正则 → `<StatusPlaceHolderImpl/>` → MVU 变量 → 脚本 → 外部 CDN）+ 返回真实相对文件路径 + 按需读写卡手册（`guide`） |
| `card_read` | **保留台上只读，去除 `resource` 分页** | 扮演模式只读卡核心摘要保留；Agent/Btw 读具体源码直接用原生 `read` |
| `card_list` / `card_create` | **保留并适配工作区模型** | 列出/新建工作区，或从角色卡库解压新工作区 |
| `lorebook_search` / `lorebook_read` / `lorebook_list` | **保留并改造数据源** | 改为直读当前工作区 `lore/**/*/*.md`（扮演主模型继续通过它按关键词主动检索设定，省 token）；Agent/Btw 改世界书可直接 `edit`/`write` `.md` 文件 |

### 4.4 统一安全网（不怕改坏卡的底气）
1. **前置修补 [src/backup.ts](../src/backup.ts#L56-L64)**：将 `CARDS_ROOT`（`cards/`）纳入 `PROJECT_DIR_SCOPES` 与恢复清单。
2. **工作区级自动检查点（`.liyuan/history/`）**：把现有仅服务写作模式 `正文/` 的 `StoryHistory`（[src/stage/story-history.ts](../src/stage/story-history.ts)）泛化为 **工作区快照仓 `WorkspaceHistory`**，覆盖工作区除 `.liyuan/` 外的全部可见源码文件（文本 + `cover.png`）。每轮 Agent / Btw 修改过任何文件后自动记一条内容寻址检查点（去重极省空间），支持随时 diff 和一键回滚！
3. **母版永不损毁**：`assets/cards/` 里的原始卡包与 `assets/lorebooks/` 里的共享母本对 Agent 只读，无论工作区怎么魔改，随时可重新解压一份干净副本。

---

## 五、宿主服务、API 映射与轻量即时热重载

### 5.1 `server/main.ts` 两层运行态收敛

将分散在 `cardPath`、`names`、`lastBoundChatDir`、`chatDirOfSessionDir(...)`、`mvu*Cache`、`cardCache` 的隐式耦合状态统一收口为显式的 `HostContext`：

- `workspace: ActiveWorkspace`（`id`, `dir`, `mode`, `meta`, `paths: { sessionsDir, btwDir, draftsDir, stateFile, panelsFile, worldlineFile, vectorMemoryDir, recapFile, historyDir }`）
- `runtime: AgentSessionRuntime`（恒定绑定在 `workspace.paths.sessionsDir`）
- `session: AgentSession`（当前工作区的一个具体 `.jsonl` 会话）
- 关键操作极简化：
  - **切换工作区** `switchWorkspace(workspaceId, opts?)`：统一取代旧 `POST /api/card/switch` 与跨项目 `open`；
  - **新建工作区** `createWorkspace({ name, mode, fromCardArchive?, mountEmbeddedLore?, cloneFromWorkspace? })`：统一取代旧 `POST /api/cards` + WS `new` + `POST /api/cards/import`；
  - **工作区内新建/切换会话**：永远在同一 `sessionsDir` 内走 `runtime.newSession()` / `runtime.switchSession(path)`，不再频繁销毁重建 `runtime`，彻底消灭 `rp-card` 全库头扫描与 `cardCache`。
- 合并 `server/main.ts` 里重复实现两份的 `loreHost` 与 `scriptLoreHost` 为单一 `createLoreService(cwd, getWorkspace)`。

### 5.2 REST API 与 Wire 协议升级矩阵

| API 分组 | 变更策略 | 关键改造点 |
|---|---|---|
| **工作区管理**（新增 `/api/workspaces*`，旧 `/api/cards*` 过渡兼容） | **语义升级** | `GET /api/workspaces` 列全部工作区；`POST /api/workspaces` 新建/从卡库解压/克隆工作区；`POST /api/workspaces/switch` 切换工作区；`POST /api/workspaces/rename` 改名；`DELETE /api/workspaces` 进回收站/删除；`POST /api/workspaces/pack` 将工作区打包回 `assets/cards/` 或下载 `.png`/`.json`；`GET/POST /api/workspaces/export\|import` 整工作区 zip 打包/导入。 |
| **角色卡库（原包仓）**（`/api/library/cards*` + 兼容 `/api/cards*`） | **语义升级** | `GET /api/library/cards` 列 `assets/cards/` 原包清单（附关联工作区 ID 列表）；`POST /api/library/cards/import` 导入原包 + 自动复制内嵌世界书入库 + 按需解压建工作区；`DELETE /api/library/cards` 删原包；`GET /api/cards/image` 兼容读取工作区 `cover.png` 与原包封面。 |
| **共享世界书库**（`/api/library/lorebooks*` + 兼容 `/api/lorebooks*`） | **语义升级** | 列出/导入/预览/编辑共享书；核心新动作 `POST /api/library/lorebooks/copy-to-workspace`（整书或选中条目复制到当前工作区 `lore/`）与 `POST /api/workspace/lore/save-to-library`（工作区书回存到共享库）；废弃旧 `lockToCard` 与 `import-embedded-lore` 弹窗流程。 |
| **统一文件浏览器 API**（`/api/fs/*`） | **基座升级** | `FsScope` 从 `{ card \| chat \| uploads }` 升级为 `{ workspace \| library \| uploads }`；移除 `PUT /api/fs/file` 里臃肿的硬编码特殊文件名分支与 `syncBackFromCardPrompts` 反写，变更同步全部交给 `WorkspaceWatcher`。 |
| **直读预览与静态体检**（`/api/workspace/preview` + `/api/workspace/check` + 兼容 `/api/card/authoring/preview*`） | **语义升级** | `server/card-preview.ts` 新增 `buildWorkspacePreview(workspaceDir, userName, presetRaw)`，直读 `ui/`、`scripts/`、`greetings/`、`lore/` 构建 `CardFrontSnapshot`、开场白与初始 MVU 变量，并跑 JS/RegExp/Frontmatter 静态校验取代旧 `CardProjectBuild` 账本；保留零 XSS 截图回报 `POST /api/preview/report`（兼容 `/api/card/authoring/preview-report`）。 |
| **旧三层 & 影子工坊端点**（`/api/card/authoring` 除 preview 外、`/api/chats/*`、`/api/fs/card-chats`、`/api/card-agents`） | **过渡兼容 → 退役** | Phase 4 提供薄转发兼容层确保前端切换期间不断链；Phase 6 前端彻底迁完后统一删除。 |
| **保留直通端点** | **直通** | 模型/渠道/Auth/MCP/TTS/预设库/用户角色/世界状态/世界线/面板/向量记忆/访问密码/黑名单/中转规则/更新均原样保留（仅修正 `PUT /api/config` `:5522` 的 `body` 变量名 Bug，并将 `personas.byCard`、`cardSkinOff`、`sandboxAllow` 平滑下沉到 `workspace.json` / `byWorkspace`）。 |

### 5.3 轻量即时热重载：`WorkspaceWatcher`（彻底废除 `/rprefresh` 与阻塞链）

1. **彻底移除 `session.prompt("/rprefresh")` 与 `pendingStageSoftRefresh`**：`StageEngine` 与 `BtwRunner` 每拍经 [src/stage/materials.ts](../src/stage/materials.ts) 按**工作区目录指纹（仅 `statSync` 关键文件/目录，耗时 < 1ms）**按需懒加载，外部编辑器或 Agent 改完任何 `.md`/`.html`/`.js`，下一拍零阻塞自动生效。
2. **预设同步彻底后台异步化**：`syncPresetNow` 剥离出配置/文件保存主路径，绝不再阻塞界面操作，也不再反写污染工作区的 `AGENTS.md` / `APPEND_SYSTEM.md`。
3. **单一轻量 `WorkspaceWatcher` + 精准增量 WS 帧**（150~250ms 分类去抖；Windows/macOS 用递归 watch，Linux 按固定子目录列表 watch 防 FD 泄漏）：
   - `ui/**` / `scripts/**` / 当前预设变更 → 失效 `cardfront` 缓存 → 推送轻帧 `cardfront_updated`（仅更新皮肤规则与脚本清单，**不发全量 `hello`、不重放消息**）；
   - `card.json` / `.liyuan/workspace.json` / `profile/**` / `greetings/**` / `lore/**` 变更 → 失效 `names` & `mvu` 缓存 → 仅在卡名/模式变化时推 `workspace_meta`，其余静默生效；
   - `story/*.md` 变更 → 推轻帧 `story_files`；
   - `.liyuan/state/state.json` & `panels.json` → 沿用既有 `state` / `panels` 帧；
   - 其他可见文件增删改 → 500ms 合并推送 `fs_changed`，仅当左侧文件树展开对应目录时按需轻刷新。

---

## 六、前端改造蓝图：项目层完全还原文件浏览器

### 6.1 左侧栏三段式新布局（零迷路、兼顾老用户习惯）

```text
┌────────────────────────────────────┐
│ [梨园 Logo]                        │ ← 欢迎页
├────────────────────────────────────┤
│ ① 引擎功能（紧凑列表）              │
│   · 模型设置   · 提示词   · 扩展    │
│   ▾ 面板（世界状态/世界线/名录/自建）│
├────────────────────────────────────┤
│ ② 当前工作区（主角 · 常态展开）     │ ← 完整还原真实文件浏览器！
│   [当前工作区切换下拉 ▼] [+ 新建]   │   一目了然当前项目，一键切/克隆/新建
│   [表单视图] [打包回库] [搜索/全收]  │   表单视图 = 瘦身版 CardStudio
│   ▸ 会话（当前工作区对话列表）       │   轻量会话区，不与磁盘树混杂
│   ▾ 文件树（0 缩进真实工作区目录）   │   整合 FileExplorerSidebar + ProjectAssetsPanel
│     ├─ cover.png                   │   拖入上传 / F2 重命名 / 右键菜单 / @引用到对话
│     ├─ AGENTS.md                   │
│     ├─ profile/                    │
│     ├─ greetings/                  │
│     ├─ lore/                       │   点 .md 直接打开 Frontmatter 表单 + 正文编辑器
│     ├─ ui/                         │   点 .html 直接打开源码 + 即时沙箱预览分屏
│     ├─ scripts/                    │   点 .js 直接打开源码 + 语法校验
│     ├─ memory/                     │
│     └─ story/                      │
├────────────────────────────────────┤
│ ③ 共享素材库（清晰折叠区）          │
│   · 角色卡库（原包）        [导入]  │ ← 保留老用户「角色卡」肌肉记忆位
│   · 共享世界书库            [导入]  │ ← 保留老用户「世界书」肌肉记忆位
│   · 预设库                  [导入]  │
│   · 用户角色 / 助手 / 资料          │
├────────────────────────────────────┤
│ 主题 · 设置（含回收站/快照）· 关于 · EN
└────────────────────────────────────┘
```

### 6.2 中栏收敛与核心组件去留

1. **`App.tsx` 中栏状态机收敛为单一联合类型 `CenterView`**：
   - `null | { kind: "fs", scope, path } | { kind: "card-form", workspaceId } | { kind: "library", tab } | { kind: "panel", id }`
   - 删除重复挂载的第二个 `FileViewerCenter`、删除 `projectViewerSelection` / `centerChatAsset` / `centerLoreDetail` / `studio` 强制收起侧栏等历史包袱。
2. **`FileViewerCenter.tsx` 升级为「统一工作区文件编辑器路由器」**（复用现有面包屑/画廊/图库/音视频/Markdown 底座，按路径和后缀插拔 3 个专用视图）：
   - **世界书 `.md` 专用编辑器**：提取通用 `<LoreEntryEditor />`（统一原散落 3 处的蓝绿灯/关键词/order/position/depth/enabled 表单），顶部可视化改 Frontmatter、下部写 Markdown 正文、右上角一键切纯源码。
   - **前端 `.html` 专用编辑器**：接入现有 [cardAuthoringPreview.ts](../web/src/cardAuthoringPreview.ts) 与 `PreviewEventList`，支持「源码 ↔ 沙箱预览 ↔ 左右分屏」，支持昼夜主题/视口宽度切换与报错实时捕获。
   - **脚本 `.js` 专用编辑器**：等宽行号 + 实时语法校验（调用 `/api/workspace/check` 或本地解析）+ 脚本启停开关。
3. **`CardStudio.tsx` 瘦身 ~50%，定位为「当前工作区的 10 板块结构化表单视图」**：
   - 彻底删除 `prepare / drafts / apply / undo / rebase / conflict / discard / assignItem / buildHash`。
   - 00~08 板块全部直读直写当前工作区对应磁盘文件（与左侧文件树读写同一批文件，保存即落盘生效）；09 板块聚焦 **「全卡语法体检 + 打包回角色卡库（覆盖或另存）+ 导出 PNG/JSON」**。
4. **双库转型与旧冗余组件清理**：
   - **`CardPanel.tsx` → 角色卡库（原包库）**：拖拽导入原包（内嵌世界书静默自动收录共享库，无阻塞弹窗）+ 一键「新建工作区（解压开玩，可选是否挂载自带世界书）」+ 「继续关联工作区」+ 导出/删原包；删除 `CardHistoryPane`。
   - **`LorebookPanel.tsx` → 共享世界书库**：标识手动导入 vs 卡自动收录来源，去掉挂载/卸下/锁卡/镜像概念，主按钮改为 **「复制到当前工作区」**（支持整书或勾选单条复制）；把底部的 `ProtectSection`（回收站与快照）抽离迁至「设置」面板。
   - **直接废弃的旧文件/子组件**：`ProjectAssetsPanel.tsx`（1186 行）、`LoreDetailCenter.tsx`（378 行）、`SessionsPanel.tsx` 内 `ChatAssetCenter`（254 行）、`CardPanel.tsx` 内 `CardHistoryPane`（577 行）；`UploadsPanel.tsx` 择机并入资料画廊。
   - **`web/src/api.ts` 同步更新**：升级 `FsScope` 与缓存失效表，特别将 `TOOL_WRITE_PREFIXES` 补充覆盖原生文件写工具（`write`/`edit`/`bash` → 失效 `/api/fs`、`/api/cardfront`、`/api/card`、`/api/story`），防止 Agent 改盘后前端文件树吃 180s 缓存。

---

## 七、旧数据无损平滑迁移方案（全量覆盖 10 大雷区）

升级启动时由一次性幂等迁移器 `src/migrate-v3.ts` 自动执行，确保已发布版本存量用户零数据丢失、可一键回退。

### 7.1 迁移前强制安全门禁
1. **先修 `src/backup.ts`**：把 `cards/` 加入全量备份清单。
2. **启动自动创建迁移前保护快照**：检测到未迁移的老结构（存在旧三层 `扮演对话/`/`写作对话/`/`对话/`、或 `cards/<卡>/` 内仅存黑盒 `.png`/`.json` 无 `.liyuan/workspace.json`）时，先将现有配置与卡数据快照/归档到 `.liyuan/pre-v3-backup-<timestamp>/`（Docker 跨卷场景统一走 `copyPathSafe` 避开 `EXDEV`），写入标记前**绝不删除任何老文件**。

### 7.2 全部历史代际映射规则

| 老数据形态 | 新架构落点 | 细节处理与坑点防护 |
|---|---|---|
| **老卡本体**（`cards/<folder>/<file>.png\|json` 或 `assets/cards/` 暂存卡） | 原包归档进 `assets/cards/<安全名>.<ext>`（去重、种子 `default_*` 复制不删源）；拆包生成工作区明文文件 | **防坑 #6**：用 PNG 魔数 + `readCardRawBuffer` 严格区分真卡本体与 JSON 侧挂裸封面 `.png`，不靠文件名字典序盲猜。 |
| **老卡内嵌世界书**（`character_book`） | 自动复制拆解入 `assets/lorebooks/<卡名>/`，同时写入工作区 `lore/card/` | 保留全字段与原 `uid`；若原本有对应 `assets/lorebooks/<卡名>.json.判定.json`，将其判定结果迁入条目 Frontmatter `declare`。 |
| **老卡未应用的 `创作/` 影子草稿** | **防坑 #5**：迁移前先 `inspectCardProject` 检查是否脏 | 若干净直接拆原卡；若有未应用改动且 `build` 无错则优先提示/按草稿展开并把原包留在 `assets/cards/`；若有未解 `conflicts/` 则拆原卡并把整份 `创作/` 保留至 `.liyuan/legacy-authoring/` 绝不丢弃。 |
| **老卡的 N 个对话子项目**（`扮演对话/<id>`、`写作对话/<id>`、旧 `对话/<id>`） | **防坑 #4**：<br>· **0~1 个子项目** → 展开为 1 个工作区 `cards/<folder>/`；<br>· **N ≥ 2 个子项目** → 每个子项目各自展开为 1 个独立工作区（主工作区沿用 `cards/<folder>/`，其余按 `cards/<folder>-<子项目名或短id>/` 展开），各自完整拥有自己的明文卡副本 + 独立 `.liyuan/sessions/`、`btw/`、`drafts/`、`state/`、`vector-memory/`、`recap.md`、`history/`、`memory/`、`story/`。 | 彻底杜绝多条剧情线状态/正文/记忆串台覆盖；同一工作区内原有多个 `.jsonl` 会话全部保留在 `.liyuan/sessions/`。 |
| **老卡级 `卡.json` 与 `config.lorebooks`** | **防坑 #7**：严格区分 `[]`（显式不挂书）与 `undefined`（继承全局） | 对该卡实际挂载的外部世界书路径，**各按值复制一份**到工作区 `lore/<书名>/`；`disabledLore` 中命中的条目直接把该工作区副本对应 `.md` 的 `enabled` 设为 `false`！`preset`、`greetingIndex`、`cardSkinOff`、`sandboxAllow`、`sandboxBashAllow` 迁入 `.liyuan/workspace.json`。 |
| **老 `补充设定集.json` 与卡根 `记忆/`** | **防坑 #1（修掉现行删数据 Bug）** | 无论该卡有没有子项目，`补充设定集.json`（或 `.liyuan-lore/<卡名>.json`）统一转为工作区 `lore/补充设定/` 下的 `.md` 条目；老卡根 `记忆/{常驻摘要.md, 记忆.md, 局/*.md}` 完整迁入工作区 `memory/`，严禁无条件 `rmSync`。 |
| **7 处按旧卡路径键控的全局索引** | 迁移器记录 `migrationMap: Map<oldCardPath + chatId, newWorkspaceId>` 并原子更新全部引用： | ① `liyuan.config.json`（`workspace`, 兼容保留原字段备份；**防坑 #8：Docker 软链必须原地 `writeFileSync`，严禁 `unlink+rename`！**）；<br>② `.liyuan-personas.json`（`byCard` → `byWorkspace`）；<br>③ `.liyuan-cache/card-favs.json`；<br>④ `.liyuan-cache/usage-order.json`；<br>⑤ `.liyuan-memory/config.json`（清理/重映射 `turnCounters`）；<br>⑥ `.liyuan-state/script-data/character/<sanitizedCard>.json` → 迁入工作区 `.liyuan/state/script-data/_character.json`；<br>⑦ 各工作区 `.liyuan/sessions/*.jsonl` 仍可读历史 `rp-card`（不再依赖它过滤）。 |
| **老 V0 扁平孤儿会话** | 先经现有 `planOrphanSessions` 归类后再走统一 V3 工作区迁移 | 保证从最老版本跨代升级同样一次成功。 |

---

## 八、分阶段实施路线图与验收标准

将重构拆成 **7 个彼此独立、每步都能跑通测试和服务的切片**，严禁“一次性推倒全仓几个月跑不起来”。

### Phase 0 — 安全网与既有 Bug 止血（前置必做，~0.5 天）
- **改动**：
  1. [src/backup.ts](../src/backup.ts)：将 `CARDS_ROOT` 纳入备份与恢复清单；补单测验证 `cards/` 进出 zip 完整。
  2. [server/rest.ts](../server/rest.ts#L5522)：修复 `PUT /api/config` 中未定义变量 `body` → `patch`。
  3. [src/migrate-cards.ts](../src/migrate-cards.ts#L552-L604)：修复 `chats.length === 0` 时误删 `补充设定集.json` 的缺陷。
- **验收**：全量既有单测通过 + 新增 `backup.test.ts` 覆盖 `cards/` 打包与还原。

### Phase 1 — V3 无损编解码与工作区模型底座（不切旧主链路，纯增量可测）
- **新增核心模块**：
  - `src/workspace-types.ts`：定义 `WorkspaceMeta`、`WorkspaceCardMeta`、`LoreEntryDoc`、`UiRuleDoc`、`ScriptManifestDoc`、`WorkspaceSnapshot`。
  - `src/workspace-lore.ts`：单条 `.md` YAML Frontmatter 无损解析/序列化 + 目录书 & 旧 ST `.json` 双形态统一读/写/复制/导出（覆盖全 35+ ST 字段与 `uid=0`）。
  - `src/workspace-codec.ts`：`unpackCardToWorkspace`（支持 V1/V2/V3 PNG/JSON、5 种 `TavernHelper` 形态、全 `placement` 正则、Windows 安全命名、`compat.raw.json` 兜底）与 `packWorkspaceToCard`（双 `ccv3`+`chara` PNG chunk 同步回写、ST V3 JSON 导出）。
  - `src/workspace.ts`：工作区发现、创建、从卡库解压（含自动复制自带世界书入 `assets/lorebooks/` + 可选 `mountEmbeddedLore`）、克隆、改名、删除与工作区级递归 `mtime+size` 目录指纹。
  - `src/workspace-history.ts`：泛化自 `StoryHistory` 的工作区内容寻址检查点仓（`.liyuan/history/`），覆盖全工作区可见源码与封面。
- **验收**：
  - 编写硬核往返单测 `test/workspace-codec.test.ts`：对 V1 JSON、V2 PNG、V3 双 chunk PNG、带复杂 `TavernHelper`（含二维数组 & folder 树）、带全 placement 正则、带 `[initvar]` MVU、带 35+ 字段世界书、带 RisuAI 未知扩展的真实/合成卡做 **解包 → 修改 1 处 → 重新打包 → 二次解包**，断言 100% 字节语义无损且无漂移。
  - 编写 `test/workspace.test.ts`：验证解压（挂载/不挂载自带书）、世界书自动入库、从库复制到卡 2 互不污染、克隆隔离、工作区快照回滚。

### Phase 2 — 无损幂等迁移器（`src/migrate-v3.ts`）
- **改动**：
  - 实现完整 V0/V1/V2 → V3 幂等迁移器（覆盖 §7 全部 10 大坑点：自动前置备份、多子项目拆独立工作区、未应用 `创作/` 保全、JSON+侧挂封面辨识、`卡.json` 空数组语义、7 处全局索引重写、Docker 软链原地写与跨卷 `copyPathSafe`）。
- **验收**：
  - 编写 `test/migrate-v3.test.ts`：用临时目录模拟 8 种真实老目录夹具（含多扮演+写作子项目、脏 `创作/` 草稿、无子项目 `补充设定集.json`、旧 `对话/`、Docker 软链配置、重跑第二次幂等性验证），100% 通过。

### Phase 3 — 后端引擎、世界书、皮肤、沙箱与工具层切换
- **改动**：
  - [src/stage/materials.ts](../src/stage/materials.ts)：改用工作区加载器 + 目录级 `inputStamp`（消除单文件 `dirname(cardAbs)` 假设）；直读 `profile/`、`greetings/`、`lore/`、`ui/`、`scripts/`。
  - [src/cardfront.ts](../src/cardfront.ts) & [src/authorScripts.ts](../src/authorScripts.ts)：支持直接从工作区 `ui/` 与 `scripts/` 构造 `CardFrontSnapshot` 与 `AuthorScript[]`（保留从原始 JSON 构造给导入预览/测试用）。
  - [src/sandbox.ts](../src/sandbox.ts) & [src/workspace-fs.ts](../src/workspace-fs.ts)：切换至单层工作区沙箱（RP 只读、Agent/Btw 对工作区全读写、`.liyuan/` 硬写保护、`assets/*` 只读、解除 `AGENTS.md` 与 `card_edit` 硬拦阻）。
  - [src/stage/engine.ts](../src/stage/engine.ts) & [src/stage/draft-store.ts](../src/stage/draft-store.ts) & [src/script-api.ts](../src/script-api.ts)：所有运行态路径统一由 `ActiveWorkspace.paths` 注入；Agent/Btw 每轮写过可见文件后自动提交 `WorkspaceHistory` 检查点。
  - [src/tools/card.ts](../src/tools/card.ts) & [src/tools/lore.ts](../src/tools/lore.ts)：退役 `card_edit/search/structure/apply`；新增轻量 `card_check`；改造 `card_overview`（返回真实文件路径 + 前端渲染链路图）与 `card_preview`（直读工作区）；改造 `lorebook_*` 读工作区 `lore/`。
- **验收**：`stage-engine`、`sandbox`、`btw`、`agent-mode`、`card-preview-v2`、`script-api`、`kernel-*` 全套单测绿灯；实测 `@助手` 直接用原生 `grep`/`read`/`edit` 修改工作区 `ui/*.html` 和 `lore/card/*.md`，下一拍生效且可一键回滚检查点。

### Phase 4 — 宿主运行态、REST API、`WorkspaceWatcher` 与直读预览
- **改动**：
  - [server/main.ts](../server/main.ts)：重构为 `HostContext { workspace, runtime, session }` 两层状态；接入 `migrateV3` 启动迁移；引入 `WorkspaceWatcher` 5 通道增量推送（`cardfront_updated`、`workspace_meta`、`story_files`、`state`、`panels`、`fs_changed`）；彻底删除 `session.prompt("/rprefresh")` 与阻塞式 `presetSyncChain` 串行等待；去重合并 `LoreDeps`。
  - [server/rest.ts](../server/rest.ts)：上线 `/api/workspaces*`、`/api/library/cards*`、`/api/library/lorebooks*`、升级 `/api/fs/*`（`workspace|library|uploads`）、升级 `/api/workspace/preview` & `/api/workspace/check`，保留旧路由薄转发兼容过渡。
  - [server/card-preview.ts](../server/card-preview.ts) & [server/btw.ts](../server/btw.ts) & [server/wire.ts](../server/wire.ts)：对接工作区直读预览与新增量 WS 帧。
- **验收**：API 集成测试覆盖导入卡（自动入库世界书 + 选不挂载）→ 复制共享书进卡 2 → 直接 `PUT /api/fs/file` 改 HTML 触发 `cardfront_updated` 轻帧 → 调预览拿截图 → 打包导出无损 PNG/JSON；确认无任何 `/rprefresh` 阻塞。

### Phase 5 — 前端文件浏览器统一、专用编辑器、`CardStudio` 瘦身与双库转型
- **改动**：
  - [web/src/api.ts](../web/src/api.ts)：升级 `FsScope`、新增工作区/双库客户端函数、更新缓存失效表与 `TOOL_WRITE_PREFIXES`（含原生 `write`/`edit`/`bash` 刷新 `/api/fs` & `/api/cardfront`）。
  - [web/src/App.tsx](../web/src/App.tsx)：中栏收敛为单一 `CenterView`；接入 `cardfront_updated`/`workspace_meta`/`story_files`/`fs_changed` 轻帧；精简顶部新建与工作区切换。
  - [web/src/components/FileExplorerSidebar.tsx](../web/src/components/FileExplorerSidebar.tsx)：重构为「主角：当前工作区真实文件树（含顶部切换器、搜索/全收、轻量会话区）+ 下半区共享素材库」。
  - [web/src/components/FileViewerCenter.tsx](../web/src/components/FileViewerCenter.tsx)：插入 `<LoreEntryEditor />`（`.md` Frontmatter 表单+正文）、`.html` 源码+即时沙箱预览分屏（复用 `cardAuthoringPreview.ts`）、`.js` 语法检查视图。
  - [web/src/components/CardStudio.tsx](../web/src/components/CardStudio.tsx)：砍掉全部 shadow 草稿协议（减重 ~50%），改直读写工作区文件 + 09 页「体检/打包回卡库/导出」。
  - [web/src/components/CardPanel.tsx](../web/src/components/CardPanel.tsx) & [web/src/components/LorebookPanel.tsx](../web/src/components/LorebookPanel.tsx)：转型为「角色卡库（原包+解压新工作区+关联工作区直达）」与「共享世界书库（自动收录+复制到当前工作区）」；`ProtectSection` 迁至 [SettingsPanel.tsx](../web/src/components/SettingsPanel.tsx)。
  - 同步补齐 `src/i18n/en/*` 与 `web/src/i18n/en/*` 全部文案。
- **验收**：
  - `npm --prefix web run typecheck` 0 错误、`npm --prefix web run build` 通过、`test/i18n-check.test.ts` & `test/i18n-en-pipeline.test.ts` 全绿；
  - 隔离 Chrome E2E 全链路真机验证 + 亮/暗色 UI 截图人工核查：① 导入带世界书的 PNG 卡（测不挂载自带书仍可在共享世界书库看到母本）；② 在左栏文件树直接打开 `lore/*.md` 用表单编辑、打开 `ui/*.html` 改样式即时看分屏预览；③ 从共享世界书库复制一本书到另一个工作区验证隔离；④ 在当前工作区克隆新工作区；⑤ 打包回角色卡库并导出 PNG/JSON 验证可读；⑥ 触发检查点回滚；全程 0 `pageerror` / 0 `console.error`。

### Phase 6 — 退役旧代码与全量收尾
- **改动**：
  - 彻底删除 `src/card-authoring.ts`、`src/card-changes.ts`、`src/card-tools-service.ts` 中的影子工程残余、前端 `ProjectAssetsPanel.tsx`、`LoreDetailCenter.tsx`、`ChatAssetCenter`、`CardHistoryPane` 以及失效的兼容垫片与历史死 i18n 键。
  - 更新 `AGENTS.md` 与架构文档索引。
- **验收**：全仓 `node --test test/*.test.ts` 全绿、`web/dist` 干净构建、`git diff` 无残余临时文件。

---

## 九、关键风险与应对预案

| 风险 | 影响 | 预案 |
|---|---|---|
| **旧卡奇葩扩展字段在打包回酒馆时丢失** | 老玩家导出卡回 SillyTavern 样式/插件失效 | `.liyuan/compat.raw.json` 兜底保留全部未识别键 + Phase 1 建立覆盖全 V1/V2/V3/RisuAI/TavernHelper 5 形态的自动化往返测试套件 |
| **存量用户升级迁移中断或误删** | 历史剧情、设定或未应用写卡草稿丢失 | Phase 0 先修 `backup.ts` 补备 `cards/`；迁移前强制落盘完整备份；迁移全过程采用先写新再标迁、绝不盲删；支持重跑幂等与手动回退 |
| **大卡世界书 150+ 个 `.md` 文件引发前端或热重载卡顿** | 切换工作区或打开文件树延迟 | 后端目录指纹仅做 `statSync`（单卡 200 文件 < 2ms）；`WorkspaceWatcher` 按 200ms 防抖批量合并事件；前端文件树继续采用按目录懒展开 |
| **旧酒馆脚本（`tavernShim.ts`）读取旧路径或旧 API** | 部分自带复杂 JS 的老卡面板异常 | `tavernShim.ts` 95% 走 `/api/script` 后端统一适配；`getCharAvatarPath`（`/api/cards/image`）保留兼容路由直接返回工作区 `cover.png` |
| **重构跨度大导致中途主干不可用** | 影响日常使用 | 严格按 Phase 0 → 1 → 2 → 3 → 4 → 5 → 6 逐切片推进，每切片独立提交/验收并通过全量单测 |

---

## 十、落地收尾与演进记录（2026-12-15）

1. **V2 补丁工具与死代码清场完成**：
   - 已彻底删除旧 `card-authoring.ts` / `card-changes.ts` / `card-outline.ts` / `card-tools-service.ts`、10 件旧 `lorebook_*` 工具、5 件文档侧 `memory_*` 工具、13 件 `.liyuan/extensions/roleplay.ts` 僵尸工具副本、断电的 `src/card-memory.ts`、`src/skills.ts`、23 个一次性调试脚本，以及前端 `SessionsPanel.tsx`、`UploadsPanel.tsx`、`CardStudio.css` 和 19 条零调用旧 REST 路由。
2. **8 阶段全面 Review 修复闭环**：
   - 补齐 V3 运行态路径统一（`<ws>/memory/`、`.liyuan/recap.md`、`.liyuan/vector-memory/`、`.liyuan/state/script-data/`、`.liyuan/history/story/`、`personas.byWorkspace`）；
   - 补齐流式互斥、预设生效路径、V3 原子迁移回滚、ZIP64 与软链安全备份恢复；
   - 补齐沙箱大小写无关/扮演严格只读/bash 命令逃逸防护与 7 处 REST/WS `insidePath` 边界守卫；
   - 重写 `assets/skills/card-authoring/` 为纯 V3 明文工作流，补齐只读 MCP 分类、Linux 递归 watcher、皮肤开关（`ws.meta.skinEnabled`）与预设脚本挂载。
3. **工作区中立融合与统一小说阅读器已落地（2026-12-16，详见 `PLAN-V3-WORKSPACE-CONVERGENCE.md`）**：
   - **融合的是工作区与正文，不是窄化模式**：取消 `workspace.json.mode` 硬锁，同一 V3 文件夹内通过 `.liyuan/sessions/`（扮演）、`.liyuan/agent-sessions/`（写作）与 `.liyuan/btw/`（`@助手`）三方隔离，支持顶栏 `[扮演 | 写作]` 与 CLI `/mode` 秒切；
   - **双模式共用 `story/*.md` 与 `<StoryPane />` 小说阅读器**：扮演模式落盘 `story/NNN-xxx.md`（玩家沉浸发言作章首引文、导演备注不入）、存量历史自动无损回填、`@助手` 改 `story/` 目录索引文件视野，扮演单栏阅读器与写作 6:4 双栏共用同一组件与同一本书，全量 921/921 验绿。
