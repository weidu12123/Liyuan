# V3 工作区结构、运行时机制与控制面速查

## 一、V3 明文工作区目录地图（`cards/<wsId>/`）

| 路径 | 职责与读取规则 |
|---|---|
| `card.json` | 角色卡元信息（名称、作者、版本、标签等）；受保护，不可直接删除或重命名。 |
| `profile/` | 角色设定明文分片（`description.md`、`personality.md`、`scenario.md`、`mes_example.md`、`system_prompt.md`、`post_history.md` 等）；写作与扮演都会装载基础设定与卡级指令，细改直接编辑对应 `.md`。 |
| `greetings/` | 开场白分片（`00-default.md`、`01-*.md` 等）。 |
| `lore/` | 纯文件化世界书目录（按书分目录，每条目一份带 frontmatter 的 `.md`，解析字段为 `uid`/`title`/`keys`/`secondary_keys`/`enabled`/`constant`/`selective`/`order`/`position`/`depth`/`role`/`outlet`/`raw_extra`）。`constant: true`（蓝灯）条目受工作区 `constantLoreMode` 控制（可在 `PUT /api/workspace/meta` 或世界书抽屉切换）：默认 `auto`（≤ 32k 字全量直注，超出 32k 的整条蓝灯自动降级为带精确 `lore/.../*.md` 路径的目录索引按需 `read`）、`inline`（强制全量直注）、`index`（全转按需索引）；`constant: false`（绿灯）条目始终靠内置文件工具按需查阅（读过的内容自动共享给执笔通道）。 |
| `story/` | 故事正文目录（按文件名排序，推荐 `NNN-标题.md`），扮演与写作共享这份正文与小说阅读器。 |
| `memory/` | 工作区文档与产物（大纲、人物表、伏笔、`memory/notes/` 推演笔记、酒馆导入原始聊天 `memory/ST.jsonl`）。**`memory/MEMORY.md` 常驻注入**，仅放轻量索引，不要把大段正文堆在里面。 |
| `panels/` | 文件化自定义面板模板与变量定义，由异步场记或 `world_state_update` 更新数值。 |
| `ui/` 与 `scripts/` | 角色卡前端显示正则、HTML 模板与酒馆脚本扩展（改卡与体检配合 `card_overview`/`card_check`/`card_preview`）。 |
| `skills/` | 工作区级局部技能（优先级高于全局 `skills/`，同名覆盖全局）。 |
| `.liyuan/` | **内部运行态目录**（会话记录 `sessions/` 与 `agent-sessions/`、版本库 `repo/`、状态存储、元数据）；沙箱禁止直接手改，统一通过工具或 `project_control` 操作。 |

## 二、全局共享仓库与系统底盘

- `assets/cards/`：角色卡原包库（PNG/JSON）；可导入展开为工作区，也可把工作区打包回库（`POST /api/workspaces/pack`）。
- `assets/lorebooks/`：共享世界书库；可用 `POST /api/library/lorebooks/copy-to-workspace` 复制到工作区 `lore/`。
- `assets/presets/`：第三方酒馆预设 `.json` 参考素材库；查阅时优先用 `json_query(action="compile_preset")` 读取按当前开关与宏/EJS 编译后的净稿（支持通过 `PUT /api/fs/preset-toggles` 无损拨动开关）。
- `skills/`：全局技能库（自动从 `assets/skills/` 幂等播种，不覆盖用户修改）。
- 用户角色（`.liyuan-personas.json`，`/api/personas*`）：以 `.liyuan-personas.json` 为权威真源，按「工作区显式覆盖 → 工作区/卡锁定 → 全局当前激活人设 → `config` 兜底」解析（**所见即所得**）。扮演模式双阶段对称注入（空人设保留名字与提示兜底）；写作模式只要当前生效人设正文非空，同样在主循环与脱壳执笔双阶段作为「主角角色设定」注入（空人设则不注入）；通过 `/api/personas*` 选择、更新或删除人设时会自动清理过期的 `ws.meta` 覆盖。
- `.liyuan-global/`：无工作区独立会话的数据目录（`workspace/` 为免审批草稿区，`sessions/` 为独立会话记录，受沙箱保护）。
- 全局提示词 5 槽（`GET/PUT /api/rules`，存放在 `~/.liyuan/agent/`；`PUT /api/rules` 传 `{ scope, reset: true }` 或 CLI `/rules reset <slot>` 可恢复随仓最新默认正本，未手改的旧随仓默认版也会自动平滑升级）：
  - **节点 1（启动前加载）**：
    - `system`（`SYSTEM.md`）：扮演与写作模式共用的底层环境与工作区契约，最先加载（修改后需重启梨园生效）；
    - `global`（`APPEND_SYSTEM.md`）：扮演模式全局提示词；
    - `agent`（`AGENT_APPEND_SYSTEM.md`）：写作模式全局提示词。
    - 若用户在节点 1 全局槽位中手写了非默认条款，脱壳执笔会自动保活透传；工作区根目录不再注入旧版 `APPEND_SYSTEM.md` / `AGENTS.md`，单张卡的专属指令直接写在 `profile/system_prompt.md`、`profile/post_history.md` 与蓝灯 `lore/` 中。
  - **节点 3（动笔写正文，直注 `stage_perform` / `story_compose` 末尾热区，支持 `{{user}}` / `{{char}}` 宏替换）**：
    - `rpWriter`（`RP_WRITER.md`）：扮演模式动笔提示词。随仓默认内置 **21 条**：**5 组互斥条目**（`叙事人称：` 5 档、`玩家控制：` 3 档、`篇幅字数：` 4 档、`输入转述：` 3 档、`内心描写：` 3 档）+ **3 条独立默认开开关**（`去八股：对白说人话`、`去八股：禁词与反套路`、`环境描写：景随心生（以物映心）`）。
    - `agentWriter`（`AGENT_WRITER.md`）：写作模式动笔提示词。随仓默认内置 **14 条**：**3 组互斥条目**（`叙事人称：` 4 档、`篇幅字数：` 4 档、`内心描写：` 3 档）+ **3 条独立默认开开关**（`去八股：对白说人话`、`去八股：禁词与反套路`、`环境描写：景随心生（以物映心）`）。
    - **条目开关语法**：每个槽位都是标准 Markdown，以二级标题 `## 标题` 分条；启用条目直接明文书写，关闭条目用 HTML 注释 `<!--\n## 标题\n\n正文\n-->` 包裹（被注释的条目不会送给模型）。用 `PUT /api/rules` 替用户切换上述互斥组条目时，务必先 `GET /api/rules` 读全文，把目标条目去注释启用、并把同前缀其余条目注释关闭，避免同组双开打架。
  - **三板块预设方案快照（`/api/prompt-presets*`，存于 `~/.liyuan/agent/prompt-presets/`）**：支持把当前模式的全部三板块（节点 1 系统提示词 + 节点 2 同模式全局推演技能 + 节点 3 动笔槽）按自定义名称存成多套方案并随时切换或一键初始化——`GET /api/prompt-presets`、`POST /api/prompt-presets`（保存/同名更新）、`POST /api/prompt-presets/apply`（切换方案）、`POST /api/prompt-presets/reset`（整模式初始化为默认，多余自建技能安全停用不删）、`DELETE /api/prompt-presets`。

## 三、运行时关键机制

1. **事实真源、异步场记与旁路前端补全**：
   - 仲裁顺序：用户当轮指示 > `【世界状态】`与`【活跃面板】` > `story/` 已落盘正文 > `lore/` 与 `profile/` > `memory/` 笔记。
   - 正文落地后，场记在后台异步刷新世界状态账本、登场名录、面板数据与前情提要（`WorkspaceRecap` 按章节 SHA 失效重算，向量记忆按正文 SHA 增量同步）。如需手动修正账本/MVU/面板变量，直接调 `world_state_update`。
   - **旁路角色卡前端补全（`cardFrontSidecar`，默认开启）**：扮演收笔后后台尾链（紧接场记）若检测到本拍正文漏掉角色卡自带的块级显示正则（`ui/`），纯 MVU 占位走零 LLM 静态捷径直接产出，其余由旁路模型参照开场范例补全并经正则校验；产物以独立纯展示条目 `rp-front-addon` 挂载到该拍节点，**绝不写入 `story/*.md` 或主上下文**，关闭皮肤自动隐藏，导出故事永远只导纯净正文。
2. **统一版本库（`WorkspaceRepo`）与归档**：
   - 扮演交稿、写作改动正文/设定/技能都会自动记录检查点；通过 `project_control` 可查历史（`GET /api/workspaces/history`）、看差异（`GET /api/workspaces/history/diff`）、按范围恢复（`POST /api/workspaces/history/restore`，支持 `story` / `card` / `all`）或导出整工作区迁移包 `.liyuan-ws.zip`（`GET /api/workspaces/export`）。
3. **讨论压缩与中转策略（`relayPolicy`）**：
   - 讨论消息长到阈值时自动把早期讨论压缩为摘要，不影响 `story/` 正文。
   - `liyuan.config.json` 中的 `relayPolicy`（如 `contextPackMode: "tool-desc"`、`toolOutputMode`、`antiRouteShield`）控制发包兼容层；在 `tool-desc` 模式下历史单次 `skill_read` 保留上限为 6,000 字。
4. **常用 `project_control` 分组速查**：
   - `status` / `workspace` / `session`：查状态、建切工作区与独立会话（切工作区/切会话类操作在模型轮内会自动延迟到本轮回复结束后安全生效）。
   - `skills` / `config`：管理全局与工作区技能、全局系统提示词（`/api/rules`）与全局开关（`novelDelayGuard`、`rpDelayGuard`、`cardFrontSidecar`、`writerModel`、`actorModel`、`sideModel`、`compactEveryNTurns`、`relayPolicy`、`turboMode`）。
   - `fs` / `library` / `state` / `history` / `memory` / `mcp` / `ops`：读写库文件、编译/切换酒馆预设开关、查改世界状态、版本恢复、向量检索、MCP 外设与回收站/备份。
   - 调用前始终先用 `project_control(action="discover", group=...)` 核对准确路径与字段，不凭记忆猜接口。
