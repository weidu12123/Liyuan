# 梨园运行时分册：一张卡在扮演时经历什么

写卡前知道这些，能避免写出「在酒馆里有用、在梨园里无效」的东西。

## system 是怎么拼的

主循环装配（`src/stage/engine.ts` + `src/stage/agent.ts`），自上而下依次是：全局底座（`SYSTEM.md` + 当前模式 `APPEND_SYSTEM.md` / `AGENT_APPEND_SYSTEM.md`）→ 角色卡档案（`profile/*.md`，含 `system_prompt.md` 与 `post_history.md`）→ 用户角色（所见即所得：扮演模式双阶段对称注入含空人设兜底；写作模式只要当前生效人设正文非空即同步作为主角设定注入双阶段，空人设不注入）→ 蓝灯常驻世界书（`lore/` 中 `constant: true`，受 `constantLoreMode` 默认 `auto` 32k 安全阀控制，超限条目自动转带精确路径的按需索引）→ `memory/MEMORY.md` → 轻量工作区资料目录导览 → 环境路径。

- **`profile/*.md` 与蓝灯 `lore/` 永远直读生效**：单张卡的专属提示词直接写在 `profile/system_prompt.md`、`profile/post_history.md` 与蓝灯 `lore/` 中，不再使用旧版工作区根级 `AGENTS.md` / `APPEND_SYSTEM.md` 注入或世界书镜像。
- **绿灯世界书（`constant: false`）**：不进 system 也不做酒馆式关键词扫描；模型通过内置文件工具（`ls`/`find`/`grep`/`read`）按需查阅 `lore/` 与 `memory/`。

## 对话循环

- 主循环采用梨园统一会话循环内核（`src/kernel/`）：扮演与写作共享同一套工作区文件工具、`skill_read`、`world_state_get` / `world_state_update`、`memory_search` 与 `ask`；戏内正文通过脱壳执笔工具 `stage_perform`（零工程工具单次直出）实时流式呈现并自动归档进 `story/*.md`。
- **场记（scribe）**：每拍正文定稿交付后，场记在后台异步读剧情判断持久变化，写世界状态账本与分支 `panelData`；MVU 卡连变量树一并判断（见 MVU 分册）。你写的世界设定与更新规则最终是给场记读的素材。
- **协议剥除**：第三方插件协议条目（`<UpdateVariable>` 输出要求、`[mvu_update]` 之类）对主模型整条退场——梨园用原生记账通道替代它们。给酒馆插件写的指令协议在梨园既不生效也不需要。
- **EJS 条件模板**：梨园内置异步 EJS 引擎（`src/ejs-engine.ts`），会在扮演装配与酒馆预设编译中求值 `<% ... %>` / `<%= ... %>`、`getvar` / `setvar` / `getwi` 等条件模板（基于当前世界状态与 MVU 变量）。
- **显示侧与送模侧正则**：正文在前端过显示正则进消息帧（沙箱 iframe，脚本可跑，见 scripts 分册）；送模侧过送模正则。两侧只认 placement 含 2 的正则。

## 什么不被梨园消费

写这些等于白写（会保真保留，导出酒馆仍有效）：

- 群聊开场（`group_only_greetings`）——梨园无群聊。
- placement 1/3/5 的正则（用户输入、斜杠、世界书变换）。
- 条目的 `position / depth / role / probability`——注入版式归梨园，不看酒馆的插入位置参数。
- 世界书书级字段 `scan_depth / token_budget / recursive_scanning`——检索由内置文件工具完成。
- 脚本的 `button / data` 声明（只统计不渲染）。
- 酒馆非标准宏族（`{{random}}`、`{{roll}}` 等）——卡内普通文本仅求值 `{{char}}` / `{{user}}`。

## 工作区目录里还有什么

每张卡展开后就是一个独立 V3 明文工作区 `cards/<wsId>/`：`card.json`、`cover.png`、`profile/`、`greetings/`、`lore/`、`ui/`、`scripts/`、`panels/`、`memory/`、`story/`、`skills/`（工作区级 skill）；运行态收拢在隐藏目录 `.liyuan/` 中。

## 修改何时生效

在工作区内直接编辑明文文件保存即刻热生效（无需 apply）：人设、世界书、正则与脚本均随文件变动即时重读；但已开演会话里的世界状态账本与变量树**不回溯**——改了设定或初值，已有剧情的事实不会自动重算，需要用户开新会话或用 `world_state_update` 手动修正。
