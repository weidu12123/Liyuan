---
name: liyuan-guide
description: 梨园（Liyuan）全局机制与操作手册。当用户询问梨园功能用法、工作区与独立会话结构、新建章节/扮演延时与世界书反推守卫机制、如何把参考文本或小说范文做成 Skill、两级技能与全局提示词配置、或需要借助 project_control 配置梨园时先读本总纲，再按分册表用 file 参数按需读取对应分册。
mode: authoring
---

# 梨园（Liyuan）全局使用指南

本手册供写作模式 Agent 按需查阅，只写当前 V3 架构下真实生效的路径、机制与接口。动到具体专题时，再用 `skill_read(name="liyuan-guide", file="references/<文件名>")` 读取对应分册，不必一次全读。

## 一、梨园的三种运行空间

| 运行空间 | 绑定的位置 | 职责与核心能力 |
|---|---|---|
| **工作区 · 扮演模式（`roleplay`）** | `cards/<wsId>/`（会话存 `.liyuan/sessions/`） | 沉浸式演出。与写作模式共享同一主循环、工作区读写工具与延时推演机制；戏内正文通过 `stage_perform` 脱壳执笔实时流式直出并归档进 `story/*.md`，收笔后由异步场记维护世界状态与面板；也支持戏外（OOC）协作。 |
| **工作区 · 写作模式（`agent`）** | `cards/<wsId>/`（会话存 `.liyuan/agent-sessions/`） | 与用户协作创作与工程维护。讨论区只沟通，故事正文落盘在 `story/*.md`（新建整章走 `story_compose` 脱壳执笔，局部改稿走 `edit`）；拥有工作区内免审批文件工具（`ls`/`find`/`grep`/`read`/`edit`/`write`/`json_query`）、`world_state_update`、`update_plan`、`ask` 与 `project_control`。 |
| **无工作区独立全局会话** | 专属草稿区 `.liyuan-global/workspace/`（会话存 `.liyuan-global/sessions/`） | 不绑定任何角色卡，用于跨工作区管理、配置全局系统提示词/技能/模型、整理资料或起草通用文档。加载全局 `SYSTEM.md` + `AGENT_APPEND_SYSTEM.md` 与全局技能。 |

## 二、提示词与预设「三板块净骨架」

梨园已彻底拆除旧版原生预设壳，所有影响模型行为的文本按真实调用顺序收敛为三板块（前端「全局空间 → 提示词」纵向 3 节点面板与之一一对应）：

1. **启动前加载（静态系统提示词）**：全局 `SYSTEM.md`（先）→ 模式底盘 `APPEND_SYSTEM.md`（扮演）/ `AGENT_APPEND_SYSTEM.md`（写作）（后），再接角色卡档案、当前激活用户角色（扮演/写作双阶段所见即所得注入；写作空人设不注入）、蓝灯 `lore/`、`memory/MEMORY.md` 与轻量目录索引；均通过 `GET/PUT /api/rules`（`scope` 为 `system | global | agent`）管理。
2. **幕后推演（主循环 `skill_read`，仅教分析不教写正文）**：两级技能（全局 `skills/` → 工作区 `cards/<wsId>/skills/`），由 `/api/stage-skills` 管理；内置写作推演 `scene-character-analysis` 与扮演双版推演 `rp-scene-analysis`（默认开，不含 `{{user}}`）/ `rp-scene-analysis-user`（默认关，含 `{{user}}`）。前端节点 2 专管带 `guard` 的推演文档并支持按 `##` 分条开关/编辑与单文档恢复默认（`reset: true`），停用条目不会送进模型视野。
3. **动笔写正文（脱壳执笔，固定 1 跳 / 0 业务工具）**：全局执笔规则槽 `RP_WRITER.md`（`scope="rpWriter"`）与 `AGENT_WRITER.md`（`scope="agentWriter"`），按 Markdown 条目（`## 组名：条目名` + `<!-- ... -->` 注释关闭）独立开关，起笔前直接注入 `stage_perform` / `story_compose` 末尾热区并做 `{{user}}`/`{{char}}` 宏替换；内置「叙事人称 / 玩家控制 / 篇幅字数 / 输入转述 / 内心描写」互斥单选组与「去八股」独立开关，用户也可自由增改条目或传入 `style_files` 参考范文原件。

## 三、文件工具与 `project_control` 的边界

- **工作区内明文文件**（当前 `cards/<wsId>/` 下的 `story/`、`lore/`、`profile/`、`memory/`、`panels/`、`skills/` 等）：直接用内置 `ls`/`find`/`grep`/`read`/`edit`/`write`/`json_query`，**免审批、最快**。
- **全局共享仓库只读查阅**：`assets/cards/`、`assets/lorebooks/`、`assets/presets/`（第三方酒馆预设参考文件）、`skills/`、`.liyuan-uploads/` 可直接用内置只读工具查阅（第三方酒馆预设 `.json` 用 `json_query(action="compile_preset")` 读取编译净稿）。
- **查阅/复检也严禁滥用 `bash`**：无论在工作区还是无工作区独立会话中，列目录、读 `liyuan.config.json`、核对 `skills/` 或复检刚刚写入的文件，一律优先用内置 `ls`/`read` 或 `project_control`（`GET /api/fs/tree`、`GET /api/fs/file`、`GET /api/stage-skills`、`GET /api/config`）零审批完成，**不要为此调用 `bash` 触发审批弹窗**。
- **修改全局资源、跨工作区操作或系统配置**：走 `project_control`（先 `action="discover"` 查接口与参数，再 `action="call"` 进程内直调），避免原生 `write` 越出沙箱触发审批弹窗，也严禁去碰内部 `.liyuan/` 运行态目录。
  - 典型走 `project_control` 的事：读写或一键恢复默认全局提示词槽（`GET/PUT /api/rules`，`scope` 为 `system | global | agent | rpWriter | agentWriter`，传 `reset: true` 可恢复随仓默认正本）、读写或恢复默认全局技能（`/api/stage-skills`，内置技能传 `reset: true` 可恢复随仓正本）、修改全局配置（`PUT /api/config`，如 `novelDelayGuard`/`rpDelayGuard`/`cardFrontSidecar`/`writerModel`/`actorModel`/`sideModel`/`relayPolicy`）、写全局库文件（`PUT /api/fs/file` 配 `scope="library", lib="skills"|"presets"|"lorebooks"`）、切换模型/工作区/恢复版本历史。

## 四、专题分册索引（按需 `skill_read`）

| 分册文件（`file` 参数） | 什么时候读 |
|---|---|
| `references/skills-and-references.md` | 编写/管理两级 Skill；了解 `mode`、`guard: new-story` / `guard: rp-beat`（含扮演双版互斥）、`disable-model-invocation`；**把参考文本、小说片段、设定范本做成 Skill 与 `references/*.md`**；避开 6,000 字截断 |
| `references/novel-workflow.md` | 理解或排查**新建章节/扮演 `1+2` 延时、Two-Try 守卫（`novel-delay-guard`）、节点 2 推演与节点 3 动笔分工、以及脱壳执笔（`story_compose` / `stage_perform`）** |
| `references/workspace-and-runtime.md` | 核对 V3 明文工作区目录真源、**全部 5 个全局提示词槽（含节点 3 `RP_WRITER.md` / `AGENT_WRITER.md` 条目开关与互斥分组语法）**、世界书与面板、异步场记、版本历史（`WorkspaceRepo`）与中转策略 |

> 相关专项手册：诊断、预览或修改角色卡结构/前端/MVU 读 `card-authoring`（或调用 `card_overview`）。
