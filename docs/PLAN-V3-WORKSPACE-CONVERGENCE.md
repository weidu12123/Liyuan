# PLAN-V3-WORKSPACE-CONVERGENCE — V3 工作区中立融合与统一小说阅读器执行文档

> **状态**：**刀 1–5 与 Review 10 项收口修复已全部落地**（后续演进注记：文中早期提及的 `StoryHistory`/`WorkspaceHistory` 已升级为 [PLAN-V3-UNIFIED-WORKSPACE-STORE.md](./PLAN-V3-UNIFIED-WORKSPACE-STORE.md) 的唯一 `WorkspaceRepo`，`@助手 / btw` 已于 2026-12-21 彻底移除，工作区根 `AGENTS.md`/`APPEND_SYSTEM.md` 注入已于 2026-12-26 停用）。
> **前置基础**：V3 明文工作区（[PLAN-CARD-WORKSPACE-V3.md](./PLAN-CARD-WORKSPACE-V3.md)）、梨园统一内核 `src/kernel/`（[PLAN-LIYUAN-KERNEL.md](./PLAN-LIYUAN-KERNEL.md)）已全部落地。
> **核心思想**：**一个文件夹（V3 工作区）里开同一个 Agent，这个 Agent 有两种模式（`roleplay` / `agent`）**；两者共享同一套磁盘目录、同一批 `story/*.md` 正文与同一个 `StoryPane` 小说阅读器，不再在文件夹级别锁死模式，也不再分裂两套正文载体。

---

## 一、第一性原理与终态全景

### 1.1 现行遗留的 4 处割裂（代码实测定位）

经过全仓只读核查，底层内核（`runLiyuanKernelTurn`）与 V3 目录骨架（`cards/<wsId>/`）其实已经统一，仅剩 4 处历史锁死把两个模式强行拆成了两半：

1. **文件夹级模式硬锁**：[src/cardspace.ts:564-574](../src/cardspace.ts#L564-L574) 的 `chatModeOfSessionDir()` 直接读取 `.liyuan/workspace.json` 的 `mode` 字段，把整个工作区锁死在「只能扮演」或「只能写作」。
2. **正文载体分裂**：`agent` 模式把正文写成 `story/*.md`；`roleplay` 模式把正文关在 `.liyuan/sessions/*.jsonl` 会话消息里，不落 `story/`。两者无法直接接力同一部作品。
3. **服务端 `story` 接口按模式封锁**：[server/main.ts:1119-1122](../server/main.ts#L1119-L1122) 的 `agentChatDir()` 写死 `if (stage?.mode !== "agent") return undefined`，把 `hello.story`、`GET /api/story`、`POST /api/story/edit`、`POST /api/story/batch`、`GET /api/story/export`、`GET /api/story/diff`、`story_restore` 全部锁死在 `agent` 模式下。
4. **前端正文视图分裂与 `@助手` 视野滞后**：
   - [web/src/App.tsx:3173](../web/src/App.tsx#L3173) 写着 `const agentSplit = conversationMode === "agent" && !welcome;`，切到扮演模式就把 `<StoryPane />` 整个卸掉，退回聊天气泡流；
   - [src/stage/engine.ts:900-1028](../src/stage/engine.ts#L900-L1028) 与 [src/stage/btw.ts:150-180](../src/stage/btw.ts#L150-L180) 里，`@助手` 仍在把台前未压缩的剧情全文塞进上下文（`stageBlock`），且缺 V3 `workspaceGuide`、`card-authoring` skill、`screenshot` 与沙箱读检查。

### 1.2 融合后的 5 条铁律（用户定案）

1. **后端文件夹形态不变——就是现在的 V3 工作区文件夹**：不新增目录、不造 `stage/` 平行目录；`story/` 是唯一正文目录。
2. **融合的是工作区与正文，不是窄化或合并模式**：
   - 同一个工作区文件夹支持随时在 **`扮演（roleplay）`** 与 **`写作（agent）`** 之间一键切换；
   - **`agent` 模式**完整保留其独立严肃创作/工程工作台身份；
   - **`@助手`（btw）** 仅在扮演模式下作为戏外轻量搭子存在，其会话历史与 `agent` 模式**完全物理隔离**，但文件视野和工具能力向 `agent` 模式看齐（正文是 `story/*.md` 文件，不再往上下文里塞全文）。
3. **正文唯一真相在 `story/*.md`**：扮演模式与 `agent` 模式读写的是同一批 `story/*.md` 文件，两边互相实时感知对方的新增、修改、删除、合并与重排。
4. **扮演模式下玩家发言入 `.md`、导演备注不入 `.md`**：
   - 扮演的沉浸感在于玩家参与其中，玩家发出的戏内发言/行动计入当拍 `story/*.md`；
   - 戏外第三人称指导走现有的「导演备注（`directorNote`）」，只影响下一拍演出，不写入 `.md`（也可空输入仅带导演备注续演，此时当拍 `.md` 无玩家发言段）。
5. **前端不推翻两者的外层架构，只融合正文与阅读器**：
   - **扮演模式前端**：单栏主体直接换成 **`<StoryPane />` 小说阅读器**（读 `story/*.md`）+ 底部扮演输入框（含导演备注、`@助手` 折叠协作块）——**不硬劈右侧“扮演会话栏”**（扮演没有戏外会话流，故事本身就在 `StoryPane` 里）；
   - **写作（`agent`）模式前端**：保持现有左右双栏完全不变——左 60% **同一个 `<StoryPane />`**（读同一批 `story/*.md`）+ 右 40% **`agent` 讨论区**（独立讨论会话、工具/diff、讨论输入框；可折叠；手机端沿用双页横滑）。

---

## 二、后端目录形态与数据流设计

### 2.1 磁盘形态（与现有 V3 工作区 100% 同构，零新增顶层目录）

```text
cards/<工作区名>/
  cover.png                  # 封面图
  card.json                  # 角色卡元信息
  AGENTS.md                  # 协作规则 & 预设转译块
  APPEND_SYSTEM.md           # 工作区追加规则
  profile/                   # 人设、性格、场景、示例、作者注 (*.md)
  greetings/                 # 开场白素材 (00-default.md, 01-alt.md ...)
  lore/                      # 世界书（按书分目录，一条一个 .md）
  ui/                        # rules.json + *.html 皮肤模板
  scripts/                   # manifest.json + *.js 作者脚本
  panels/                    # 文件化自定义面板
  memory/                    # MEMORY.md + 主题记忆 *.md
  skills/                    # 工作区私有技能
  story/                     # 【唯一正文真相】扮演与写作共用同一批 *.md（按文件名字典序）
    000-开场.md
    001-xxx.md
    002-xxx.md
    ...
  .liyuan/                   # 隐藏运行态（文件树默认折叠，原生写工具硬 deny）
    workspace.json           # 工作区中立元信息（mode 降级为 lastMode 记忆偏好，不再锁死模式）
    compat.raw.json          # 酒馆无损兜底舱
    sessions/                # 扮演主线会话（*.jsonl：树分支/变体/思考工具过程/选项/备注）
    agent-sessions/          # 写作（agent）独立讨论会话（*.jsonl：与扮演树、@助手完全隔离）
    btw/                     # @助手独立协作会话（*.jsonl：与 agent 讨论、扮演树完全隔离）
    drafts/                  # 扮演实时流式稿纸（断流救回）
    state/                   # state.json / worldline.json / script-data/（双模式共享世界状态）
    vector-memory/           # 向量检索分片（双模式共享剧情记忆）
    recap.md                 # 跨会话前情提要（双模式共享）
    history/
      story/                 # StoryHistory：story/*.md 的内容寻址快照仓与检查点
      workspace/             # WorkspaceHistory：工作区可见源码快照仓
```

> **为什么拆出 `.liyuan/agent-sessions/`（或显式分轨）？**
> - **扮演会话**（`.liyuan/sessions/`）承载树分支（世界线）、`swipe` 多变体、扮演过程时间线、选项、导演备注；它不是右侧讨论流。
> - **写作讨论会话**（`.liyuan/agent-sessions/`）承载用户与写作 Agent 的戏外讨论、改卡/改稿工具调用与 diff 卡片、`liyuan-discussion-summary` 讨论层压缩；它与扮演世界线回退互不干扰，与 `@助手` 彻底隔离。
> - **`@助手` 会话**（`.liyuan/btw/`）承载扮演模式下的戏外随口聊/修卡协作；同样与 `agent-sessions/` 彻底隔离。
> - **历史数据兼容**：既有的 V3 `mode: "agent"` 工作区，其 `.liyuan/sessions/` 下的历史写作会话启动/打开时自动兼容识别或无损迁移到 `.liyuan/agent-sessions/`，老用户数据零丢失。

### 2.2 `story/*.md` 的统一格式与玩家发言约定

`story/` 目录下仍然严格遵守 [PLAN-AGENT-CODING.md §三](./PLAN-AGENT-CODING.md) 的唯一排序协议：**按文件名字典序排列的 `.md` 文件即整部作品顺序，不读子目录，不强制 frontmatter**。

1. **开场白**：新建工作区 / 选定开场白时（与现行 `server/main.ts:5414` 一致），把宏求值后的开场白写入 `story/000-开场.md`（若在开场阶段切换备选开场白，同步覆盖 `story/000-开场.md`）。
2. **扮演每拍落盘（`story/NNN-<标题或拍号>.md`）**：
   - 文件编号自动在当前最大序号后递增（如已有 `000-开场.md`，下一拍为 `001-第1拍.md`；若 `agent` 曾写到 `005-夜雨.md`，切回扮演的下一拍自然顺接 `006-第6拍.md`，绝不撞名覆盖）。
   - **当拍含玩家沉浸发言时**，采用简洁、美观、人机双可读的原生 Markdown 引用块置于文件顶部，空一行接角色演出正文：
     ```markdown
     > **{{userName}}**：推开茶馆木门，抖落肩上的雪花，在靠窗的位置坐下。「掌柜的，来一壶热茶。」

     茶馆里的炭盆噼啪响了一声……（AI 演出的完整正文，含卡面状态栏/皮肤标签）
     ```
   - **当拍无玩家戏内发言时**（例如：空输入续演、仅填「导演备注」驱动推进、或 `agent` 模式写出的纯小说章节）：文件内直接是纯小说正文，没有任何多余头尾壳。
   - **关于显示与皮肤正则的安全隔离（`storyView`）**：
     - 服务端 `storyView()` 在渲染每个 `.md` 的 `display` 时，若文件顶部是玩家发言引文块，将其与下面的 AI 正文拆分处理：AI 正文段走 `prepareDisplayText(aiBody, skinAtDepth(skin, depth))`（卡面状态栏、HTML 卡片、隐藏思考标签、depth 规则 100% 正常生效，且绝不会让 AI 侧正则误伤玩家发言），玩家发言段单独以结构化引文展示；
     - 用户点击「编辑」时打开的仍是完整原始 `.md` 文本，可自由修改或删除其中的玩家发言与正文。
3. **写入后的检查点与旁路链**：
   - 扮演定稿写入 `story/NNN-xxx.md` 后，同步记一条 `StoryHistory` 检查点（`author: "roleplay"`），让「历史与 Diff」面板完整覆盖扮演和写作的每一次正文变化；
   - 扮演的后台场记（`#scribe`）、向量入库（`onTurnEnd`）、长局压缩（`#compact`）保持现有异步逻辑不变。

### 2.3 双模式双向同步与真相一致性（关键闭环）

为了保证「扮演 ↔ 写作」随意来回切换时绝不出现双真相打架，定义 4 条清晰的同步规则：

| 操作 | 触发模式 | 磁盘 `story/*.md` 行为 | 扮演会话树（`.liyuan/sessions/`）行为 |
|---|---|---|---|
| **扮演定稿一拍** | `roleplay` | 写入新文件 `story/NNN-xxx.md` + 落 `StoryHistory` 检查点 | 落定稿消息，在 `details.storyFile` 记录绑定的文件名（如 `"003-第3拍.md"`），同时保留 `rpTimeline` / `rpChoices` / `rpNotes` / `rpDraft` |
| **`swipe` 切变体 / 重 roll** | `roleplay` | 用目标变体的玩家发言 + 正文**覆盖**当前拍绑定的 `story/NNN-xxx.md`（并落检查点，旧变体随时可回溯） | 照常在会话树切换叶节点（`branch` / `navigateTree`）；新变体同样绑定同一 `storyFile` |
| **手改某一拍（`StoryPane` 编辑）** | 任意模式 | 覆盖对应 `story/*.md` + 落 `StoryHistory` 检查点（`author: "user"`） | 不需要去改写只增的 `.jsonl`——因为下一拍装配直接以磁盘 `story/*.md` 为准！ |
| **扮演回退 / 切换世界线** | `roleplay` | 按目标分支的拍列表，重新投影 `story/`（保留检查点快照，绝不丢旧稿） | `navigateTree` 挪叶至目标节点，账本/面板随之回到该叶状态 |
| **`agent` 增删改合 `story/*.md`** | `agent` | 原生 `edit`/`write`/`bash` 直接改磁盘 + 轮末落 `StoryHistory` 检查点 + 场记仅对新增 `.md` 跑 | 扮演树不动；等用户切回扮演开下一拍时，扮演上下文**直接读取当前 `story/*.md`** |

#### 扮演主模型如何从 `story/*.md` 重建上下文（`rebuildHistoryFromStory`）

切回扮演模式发下一拍时，扮演主模型组装 `messages` 的权威来源转为 **`story/*.md` + 前情提要（`recap` / `rp-summary`）**：

1. 读取当前 `story/` 下所有 `.md` 文件（按文件名排序），跳过已被 `rp-summary` 压缩覆盖的早期文件（按覆盖截止文件名判定，复用 `agent` 模式已经跑通的“按文件截止压缩”口径！）。
2. 对每个未压缩的 `.md` 文件：
   - 若文件顶部含玩家发言引文块 + 下方 AI 正文 → 解析为一对 `{ role: "user", text: userPart }` + `{ role: "assistant", text: applyPromptRules(aiPart) }`；
   - 若文件只有纯正文（如 `000-开场.md` 或 `agent` 模式新增的纯小说章）→ 产出 `{ role: "assistant", text: applyPromptRules(body) }`（相邻两条 `assistant` 消息在送模前自动合并并保留章节分隔，确保严格满足各家模型 API 的 `user`/`assistant` 交替约束）。
3. **收益**：
   - `agent` 模式改了第 2 章某个人物的伤势，或直接替你续写了第 4、5 章，切回扮演发第 6 拍时，扮演主模型 **100% 直接看到最新改完的文本**，零漂移；
   - 用户在 `StoryPane` 里直接手改了任意一章的错字或情节，下一拍扮演立刻生效；
   - 彻底消灭 `.jsonl` 与 `story/*.md` 的同步撕裂。

### 2.4 模式切换协议与 `@助手` 拉齐 V3 文件视野

#### (1) 模式切换（零重启、秒切）
- **去掉 `workspace.json.mode` 硬锁**：
  - `WorkspaceMeta.mode` 变为可选偏好 `lastMode?: "roleplay" | "agent"`（仅用于下次打开工作区时记住上次停在哪个模式，缺省 `"roleplay"`）。
  - `StageEngine` 与 `server/main.ts` 新增明确的模式切换操作（WS 帧 `{ type: "switch_mode", mode: "roleplay" | "agent" }`，或 `/mode roleplay|agent`）：
    - 仅在 `!stage.isStreaming` 时允许切换（先 `await stage.waitForScribe()`）；
    - 切换时只更换活动 `SessionManager` 轨道（`roleplay` → `.liyuan/sessions/` 最新会话，`agent` → `.liyuan/agent-sessions/` 最新会话，若尚无则按需创建），**不卸载工作区、不重扫素材库、不动 `story/`**；
    - 更新 `workspace.json.lastMode` 后下发 `hello` 同步前端界面。
- **放开 `server/main.ts` 的 `story` 路由**：
  - 把 `agentChatDir()` 改为通用的 `workspaceChatDir()`（只要是 V3 工作区或 legacy agent 子项目即可返回）；
  - `hello.story`、`GET /api/story`、`POST /api/story/edit`、`POST /api/story/batch`、`GET /api/story/export`、`GET /api/story/diff`、`story_restore` 全部对两个模式一视同仁开放。
  - `story_restore` 在扮演模式下同样可用（`scope: "files"` 只恢复 `story/*.md`，并记录检查点）。

#### (2) `@助手` 彻底拉齐 V3 文件视野（[src/stage/engine.ts:900-1028](../src/stage/engine.ts#L900-L1028)、[src/stage/btw.ts](../src/stage/btw.ts)）
1. **去掉 `stageBlock` 里的全文塞入**：
   - 在 V3 工作区下，`buildBtwStageBlock` 不再把 `history` 全文拼进首条消息，而是与 `agent` 模式一模一样，提供：
     - `【前情提要】`（`recap` / `summary`）
     - `【世界状态】`（`formatState(state)`）
     - `【登场名录】`（`formatRosterIndex(state)`）
     - `【正文目录】`（`formatStoryIndex(listStoryFiles(storyDir), WS_STORY_DIR)`）
   - 同步更新 `assets/BTW_APPEND_SYSTEM.md` 对应说明：正文存放在 `story/` 下（按文件名排序的 `.md` 文件），要看哪一拍/哪一章直接用 `read` 或 `grep` 读。
   - （非 V3 老布局回退保留原 `stageBlock` 兼容。）
2. **补齐 4 项 V3 能力缺口**（让 `@助手` 改卡、修前端、查正文与 `agent` 同等锋利）：
   - 注入 V3 `workspaceGuide`（[src/workspace-guide.ts](../src/workspace-guide.ts)）；
   - `skillList` 不再过滤掉 `mode === "authoring"`（允许读取 `card-authoring` 等改卡技能）；
   - 开放 `AGENT_SCREENSHOT_TOOL` 且 `allowScreenshot: true`（允许实时截图验证前端皮肤修改效果）；
   - `mediaCtx` 补齐 `checkLocalRead: (absPath) => sandboxGate("read", { path: absPath })`。

---

## 三、前端架构设计（外层不变、正文阅读器彻底融合）

### 3.1 双模式主界面形态对比（一图看清）

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ TopBar：[☰] [新建]    角色名  [ 扮演 | 写作 ]  空闲    [世界线*] [Persona] │
├──────────────┬─────────────────────────────────────────────────────────────┤
│ 左侧边栏      │  主内容区（按当前模式呈现，不改外层结构）                     │
│ FileExplorer │                                                             │
│  Sidebar     │  【模式 A：扮演模式（单栏小说阅读器 + 底部扮演输入框）】        │
│              │  ┌────────────────────────────────────────────────────────┐ │
│ - 工作区列表  │  │  <StoryPane mode="roleplay" />                         │ │
│   (不再锁模式)│  │   · 章节目录抽屉 / 分页与连读 / Aa排版 / 卡皮肤渲染     │ │
│ - 真实文件树  │  │   · 在线编辑 .md / 导入 / 多格式导出 / 历史检查点 Diff  │ │
│   (点击在     │  │   · 每拍顶部优雅呈现玩家发言引文 + 下方角色正文与皮肤   │ │
│    FileViewer│  │   · 最新拍展开思考/工具过程折叠条 & 实时流式正文生长     │ │
│    中栏打开)  │  │   · 最新拍底部：[< 1/3 >] [重roll] [选项按钮] [朗读]    │ │
│              │  ├────────────────────────────────────────────────────────┤ │
│              │  │  [.btw-inline-block]（有 @助手 对话时折叠挂在底部）      │ │
│              │  │  [导演备注行（按需展开）]                                │ │
│              │  │  [扮演输入框：以「用户」的身份发言… | + | @助手 | 发送]  │ │
│              │  └────────────────────────────────────────────────────────┘ │
│              │                                                             │
│              │  【模式 B：写作模式（保持现有 6:4 双栏完全不变）】             │
│              │  ┌─────────────────────────┬┬─────────────────────────────┐ │
│              │  │ <StoryPane mode="agent"/>││ <main.center>（讨论区）      │ │
│              │  │ (同一个组件、同一批      ││ · agent 独立讨论气泡流       │ │
│              │  │  story/*.md！)          ││ · 工具调用与红绿文件 Diff    │ │
│              │  │                         ││ · 检查点改动卡（点跳章节）   │ │
│              │  │                         ││ · 写作讨论输入框             │ │
│              │  └─────────────────────────┴┴─────────────────────────────┘ │
└──────────────┴─────────────────────────────────────────────────────────────┘
  * 顶栏 [世界线] 按钮：扮演模式显示，写作模式按现行规则隐藏。
```

**手机端同样极致自然**：
- **扮演模式**：单屏就是全屏小说阅读器（`StoryPane`）+ 吸底扮演输入框，点目录按钮滑出章节抽屉，无多余左右滑页；
- **写作模式**：完全维持现有双页横滑（正文页 ↔ 讨论页）。

### 3.2 前端精确改动清单（仅 5 处，零冗余重写）

| 序号 | 改动文件 | 改动内容 |
|---|---|---|
| **1** | [web/src/App.tsx](../web/src/App.tsx)（顶栏 & 模式切换） | 顶栏模式标签（L3443-3449）升级为分段开关 **`[扮演 \| 写作]`**，空闲时发送 `{ type: "switch_mode", mode }`；新建工作区/首页卡片不再强迫把文件夹锁成「扮演工作区」或「写作工作区」（仅可选默认进入模式）。 |
| **2** | [web/src/App.tsx](../web/src/App.tsx)（布局挂载） | 在 V3 工作区下，**`roleplay` 模式主区直接渲染 `<StoryPane mode="roleplay" />` + 底部 `.btw-inline-block` + 底部扮演输入栏**（移除扮演气泡流对正文的重复渲染，但保留非 V3 老布局的旧气泡回退以保 100% 兼容）；`agent` 模式保持现有 `.agent-pages` 6:4 双栏完全不动。 |
| **3** | [web/src/components/StoryPane.tsx](../web/src/components/StoryPane.tsx) | 轻量扩展 `StoryPane` 接收扮演可选 props（`mode: "roleplay" \| "agent"`、`liveTurn`、`latestMeta`）：<br>① **玩家发言引文块渲染**：将服务端拆分出的玩家发言段渲染为优雅的小说引文/行动条，正文段继续走 `<RichContent skin={skin} />`；<br>② **扮演实时流式章**：`busy && mode === "roleplay"` 时在末尾渲染正在生成的当前拍（实时 `TurnTimeline` 思考/工具折叠 + 实时 `RichContent` 流式正文），定稿落盘后无缝衔接正式章；<br>③ **最新拍扮演动作条**：在最新一章底部按需渲染 `swipe < 1/N >`、重 roll、手改、回退到此拍、存档钉点、`rpChoices` 选项快捷按钮、TTS 朗读，以及已折叠的本拍思考/工具过程（`rpTimeline`）与导演备注标记；<br>④ **开场白切换**：当 `story/` 仅含 `000-开场.md` 时，章尾提供 `< 1/N >` 备选开场白切换；<br>⑤ **复用既有全部阅读能力**：目录抽屉、分页/连读、`Aa` 排版、在线编辑、外部导入、多格式小说导出、历史检查点 & 行级 Diff、滚动到底部/跳最新拍——扮演与写作天然共享。 |
| **4** | [web/src/App.tsx](../web/src/App.tsx)（清理重复旧件） | 隐藏/移除 V3 扮演模式下已被 `StoryPane` 完全替代的重复「对话楼层目录与离线导出」按钮与弹窗（`chatTocOpen`，L3511-3522）。 |
| **5** | [web/src/components/FileExplorerSidebar.tsx](../web/src/components/FileExplorerSidebar.tsx) / [CardPanel.tsx](../web/src/components/CardPanel.tsx) / [WelcomePanel.tsx](../web/src/components/WelcomePanel.tsx) | 工作区列表不再按「扮演/写作」硬标签分裂；新建工作区默认就是标准 V3 文件夹，创建后随时可切两种模式。 |

---

## 四、分刀实施计划（切片小、每刀可独立验证）

按依赖顺序切为 **5 刀**，每刀改动面清晰、可独立跑通单测与编译：

### 刀 1：工作区模式解耦 + 独立双会话轨道（后端地基）
- **改动**：
  - `src/workspace-types.ts`：`WorkspaceMeta.mode` 兼容保留并新增 `lastMode?: "roleplay" | "agent"`；新增 `WS_AGENT_SESSIONS_DIR = "agent-sessions"`。
  - `src/cardspace.ts`：`chatDirOfSessionDir()` 同时识别 `.liyuan/sessions`（`roleplay`）与 `.liyuan/agent-sessions`（`agent`）；`chatModeOfSessionDir()` 在 V3 下由会话所在目录（`agent-sessions` vs `sessions`）决定，**彻底解除 `workspace.json.mode` 对整个工作区的锁死**！
  - `server/main.ts`：
    - 把 `agentChatDir()` 泛化为 `workspaceChatDir()`，全量放开 `hello.story` 与 `/api/story*` REST 接口；
    - 新增 WS `switch_mode` 帧处理：在 `.liyuan/sessions/` 与 `.liyuan/agent-sessions/` 之间零重启切换活动会话，并持久化 `lastMode`；
    - 兼容迁移既有 V3 `mode: "agent"` 工作区的旧 `sessions/*.jsonl` 到 `agent-sessions/`（幂等、防覆盖）。
- **验收**：单测验证同一 V3 工作区可反复切换 `roleplay ↔ agent`，两者会话文件物理隔离、互不污染；老 `mode: "agent"` 工作区打开后历史讨论完好无损。

### 刀 2：`story/*.md` 扮演落盘、玩家发言格式与双向同步（核心引擎）
- **改动**：
  - 新增轻模块 `src/stage/story-beat.ts`（纯函数，零正则猜测）：
    - `formatBeatMarkdown(userText, aiText, userName)` / `parseBeatMarkdown(raw)`：规范化处理章首玩家发言引文块与正文主体；
    - `nextStoryFileName(storyDir, hint?)`：在现有 `story/*.md` 最大序号后递增生成 `NNN-xxx.md`；
    - `syncStoryFromRoleplayBranch(chatDir, branch, ...)`：世界线切换/回退/swipe 时把当前分支同步投影回 `story/` 并落 `StoryHistory` 检查点。
  - `src/stage/engine.ts`：
    - V3 扮演定稿时同步落盘 `story/NNN-xxx.md`、记录 `details.storyFile`、提交 `StoryHistory` 检查点；
    - V3 扮演开拍重建上下文时，优先从 `story/*.md`（结合 `rp-summary` 截止文件名）构建历史，保证 `agent` 模式与用户手改 `story/*.md` 100% 实时进入扮演上下文；
    - 扮演自动/手动压缩（`#compact`）在 V3 下同时记录 `coveredStoryFile` 截止点。
  - `server/main.ts`：
    - 新建工作区（或切换备选开场白）同步写入 `story/000-开场.md`；
    - `swipe` / `edit` / `rewind` / `worldline_switch` / `drop` 联动更新 `story/*.md` 并落 `StoryHistory` 检查点；
    - `storyView()` 对玩家发言段与 AI 正文段拆分上皮肤（`prepareDisplayText` 只作用于 AI 正文段），避免 AI 侧皮肤正则误伤玩家发言。
- **验收**：单测覆盖完整双向闭环——「开场落 `000-开场.md` → 扮演 2 拍落 `001`/`002`（含玩家发言）→ `swipe` 覆盖 `002` → 切 `agent` 模式改 `001` 并新增 `003` → 切回扮演发第 4 拍，核实扮演模型送模上下文包含改后的 `001` 与新增的 `003` → 导演备注不入 `.md`」。

### 刀 3：`@助手` 拉齐 V3 文件视野与工具权
- **改动**：
  - `src/stage/engine.ts`（`btwAssembly` / `btwToolkit`）与 `src/stage/btw.ts`：
    - V3 工作区下 `stageBlock` 改为 `formatStoryIndex(storyDir)`，不再塞台前全文；
    - 补齐 V3 `workspaceGuide`、放行 `card-authoring` skill、开放 `AGENT_SCREENSHOT_TOOL`（`allowScreenshot: true`）、补齐 `mediaCtx.checkLocalRead`。
  - `assets/BTW_APPEND_SYSTEM.md`（及对应英文版本）：更新「台前视野块」说明为 `story/` 目录索引 + 按需 `read`/`grep`。
- **验收**：单测核实 V3 下 `@助手` 首条消息不再包含台前全文，只含 `【正文目录】`，能读 `story/*.md`、能读 `card-authoring`、能调 `screenshot`，且与 `agent-sessions/` 完全隔离。

### 刀 4：前端统一 `StoryPane` 小说阅读器与顶栏一键切模式
- **改动**：
  - `web/src/wire.ts`：`StoryFileView` 增加可选 `userLead?: string`（玩家发言段）与 `beatMeta?`（最新拍的 `swipe`/`choices`/`timeline`/`notes`/`entryId`）；WS 新增 `switch_mode` 帧类型。
  - `web/src/components/StoryPane.tsx`：支持 `mode="roleplay"`——玩家发言引文块展示、实时流式生成拍、最新拍 `swipe`/重 roll/选项/TTS/思考过程折叠条、开场白切换。
  - `web/src/App.tsx`：
    - 顶栏 `[扮演 | 写作]` 分段切换；
    - V3 `roleplay` 主区切换为 `<StoryPane mode="roleplay" />` + `.btw-inline-block` + 扮演输入框；
    - V3 `agent` 保持现有 6:4 双栏完全不变；
    - V3 下隐藏扮演旧 `chatTocOpen` 重复入口；
    - `FileExplorerSidebar` / `CardPanel` / `WelcomePanel` 移除工作区创建时的硬模式锁。
- **验收**：`npm --prefix web run typecheck`、`npm --prefix web run build` 0 错误；桌面端与手机端实测「扮演发消息流式长在阅读器 → swipe → `@助手` 查改 → 顶栏切写作看到同一本书+独立讨论区 → Agent 改章 → 切回扮演无缝续演」。

### 刀 5：i18n 核查、回归测试与文档收尾
- **改动**：补齐中英双语 i18n 文案、运行 `test/i18n-check.test.ts`、`test/i18n-en-pipeline.test.ts`、全量 `node --test test/*.test.ts` 与前端构建；更新文档状态。

---

## 五、铁律自检（对照 `PLAN-ROUND-FLOW.md` 四条铁律）

- **铁律一（不堆提示词）**：不给扮演主模型增加任何规则催告（落盘由 harness 在定稿时完成，扮演主模型照旧专心演戏）；`@助手` 去掉了全文塞入，上下文反而大幅瘦身。
- **铁律二（不堆注入）**：双模式与 `@助手` 的上下文通道数零增加；`story/` 目录索引复用已有状态块槽位。
- **铁律三（不做猜测型识别器）**：`story/` 顺序仅认字典序；玩家发言使用确定的 Markdown 引用格式，并仅用于拆分上皮肤与重建 role，不靠正则猜“哪段算正文”。
- **铁律四（全集/负责人/未见过卡）**：
  - **全集**：任意卡、任意长度、任意扮演/写作交替顺序均一致；
  - **负责人**：正文文件归 `story/` + `StoryHistory`，扮演分支/变体归 `.liyuan/sessions/`，写作讨论归 `.liyuan/agent-sessions/`，`@助手` 归 `.liyuan/btw/`，前端展示统一归 `StoryPane`；
  - **未见过的卡**：卡面皮肤正则、MVU 状态栏、作者脚本、开场白全走既有 `prepareDisplayText` + `RichContent` 同链，任何新卡零特判即开即用。

---

## 六、Review 深度自检与 10 项收口修复记录（2026-12-16）

刀 1–5 完成后经全仓只读 Review 发现并一次性收口了以下 10 项边界与存量兼容问题（全量单测提升至 **921/921**）：

1. **存量 V3 扮演工作区无损回填**：新增 `STORY_BACKFILL_TYPE`（`rp-story-backfill`）与 `backfillRoleplayBranchToStory()`（[src/stage/story-beat.ts](../src/stage/story-beat.ts)），升级打开已有历史拍但 `story/` 为空（或仅含开场白）的旧扮演工作区时，自动幂等将分支历史拍全量回填为 `story/000~NNN.md` 并在树上只增记录映射，彻底杜绝历史隐身与上下文失忆。
2. **V3 扮演「新建对话」正文隔离与备份**：[server/main.ts](../server/main.ts) `case "new"` 修复 V3 幂等短路判断；扮演模式新开对话前自动向 `StoryHistory` 落备份检查点再清 `story/*.md` 并播种新开场白；写作模式新开讨论保留 `story/` 不动。
3. **移除 `CardStudio` 假模式开关 & 打通 REST 真切换**：删去 [web/src/components/CardStudio.tsx](../web/src/components/CardStudio.tsx) 重复的模式按钮，[server/rest-workspace.ts](../server/rest-workspace.ts) 的 `PUT /api/workspace/meta` 收到 `mode` 时委托 `switchConversationMode()` 真切轨道；修复 `isCurrentChatAgent` 的 `!== null` 恒真 Bug。
4. **修复 `screenshot` 扮演阅读器与按章截图**：[web/src/captureStory.ts](../web/src/captureStory.ts) 兼容 `.rp-reader-wrap` 容器，扮演模式 `target: "chat"` 回落截最新 `.story-chapter`，并修复按章查名的 `.story-chapter-file-chip` / `data-story-file` 选择器。
5. **监听、导出、精确元数据与带参重演收口**：`WorkspaceWatcher.onStoryChanged` 对扮演模式开放刷新；`onWorkspaceMetaChanged` 广播真实 `stage?.mode`；`/export` 对 V3 双模式优先导出 `story/*.md`；`storyView()` 改按 `extractRoleplayBranchBeats` + `swipeMetaForUser` 精确挂载 `beatMeta`（消除数组下标假设）；定稿前调用 `pruneOrphanedRoleplayStoryFiles()` 自动清理带参 `/reroll` 取代的失联旧拍（绝不碰 `agent` 独立章）。
6. **前端视觉与交互细节**：壁纸半透明覆盖 `.rp-reader-wrap`；`.story-chapter` 补 `data-mesid` 兼容 `tavernShim`；扮演历史页签隐藏无效的「文件和对话一起恢复」按钮；修复首拍自动跳转定位；清理 `ChatOutlineDrawer` 与 `authoring` 残留及 5 条过时 i18n 死键。

---

## 七、融合后 V3 后续议题优先级重排（2026-12-16 更新）

融合落地后，V3 后续演进状态更新如下：

1. **✅ 已落地 — 统一版本库、世界状态、前情、正文向量记忆与整工作区 `.zip` 迁移**：已于 2026-12-16 全量收口至 `src/workspace-store/`（`.liyuan/repo/` 替代并存的 `WorkspaceHistory` 与 V3 `StoryHistory`，并完成 9 P0 + 5 P1 深度 Review 加固），详见 [PLAN-V3-UNIFIED-WORKSPACE-STORE.md](./PLAN-V3-UNIFIED-WORKSPACE-STORE.md)。
2. **✅ 已落地 — V3 极简酒馆聊天记录导入与通用大 JSON/JSONL 基础设施**：已于 2026-12-16 按 Agentic 文件工作区原则落地并完成 CLI 与双色视觉验收（先彻底退役 `src/chatlog.ts`、`POST /api/import`、`importStripTags`、`roleplay.ts` 旧 `/import` 与 `sideComplete`，保留老存档 `rp-import` 只读兼容；再落地双模式 `/import` 与 Web 复用 `POST /api/fs/upload?createOnly=1` 原字节落盘 `memory/ST.jsonl` 及 `buildWorkspaceGuide` 单行标注；并配套零依赖核心引擎 `src/json-explorer.ts`，一鱼两吃驱动三模式只读 `json_query` 工具与 `FileViewerCenter` 通用分页卡片/懒分块树浏览器 `GET /api/fs/json-query`，零酒馆特判），详见 [PLAN-V3-ST-CHAT-IMPORT.md](./PLAN-V3-ST-CHAT-IMPORT.md)。
3. **🔥 资产保护 `AssetVault`、整站备份 `backup.ts` 与 Docker 卷收口**：`DELETE /api/library/{cards,lorebooks}` 接入 `AssetVault`（并支持目录软删与清除）；`src/backup.ts` 排除 `<ws>/.liyuan/repo/` 与 `.liyuan/drafts/` 并纳入 `assets/skills`；`docker-compose.yml` 补 `/app/assets/skills` 卷。
4. **前端 V3 页面心智补齐与旧残余清理**：`HomePage` 最近工作区、`CardPanel` 无原包工作区可见、`SettingsPanel` V3 沙箱授权管理、`LorebookPanel` 拷贝/回存状态可视化，以及清理 `App.tsx` 中残余旧 `authoring`/`chatId` 分叉与多路中栏状态。
5. **世界线边界统一、CLI 补全与工作区 MCP**：统一写作模式侧栏与顶栏世界线显隐、CLI 补 `/worldline` 与 `/workspace list|switch|create`、支持 `<ws>/.mcp.json`。
6. **`cardfront` 与 `tavernShim` 长期策略**：拍板 V3 是否执行预设脚本、拆分 `tavernShim` 静态脚本、真机验证复杂酒馆卡脚本在 `<StoryPane mode="roleplay" />` 中的表现。
