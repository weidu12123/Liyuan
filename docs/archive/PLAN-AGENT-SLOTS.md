# 回到 agent 架构：槽位归属与迁移映射（刀0）

2026-09-08 立。用户定案：**不是删除预设，是回到 agent 的形式**——把「追加 system 的编辑」和「AGENTS.md 的编辑」这两个本该属于用户的能力重新开放给用户。预设因此要改，它的前端也要改。

本文是刀0 的唯一交付物：**把今天所有能到达模型的通道逐个点名，各自指定目标槽位。** 后面每一刀都引用本文，不再临时发明位置（临时发明＝又一次堆叠，铁律二）。

判据是**通道**不是段落。按「这张卡的这一段去哪」写会漏——换一张没见过的卡，段落形状全变，通道不变。

## 一、pi 的真实槽位（`resource-loader.ts:1023-1049`、`system-prompt.ts:28-169`）

```
buildSystemPrompt =
    customPrompt            ← .pi/SYSTEM.md（项目，需 trust）→ <agentDir>/SYSTEM.md（全局）
  + appendSystemPrompt      ← .pi/APPEND_SYSTEM.md（项目，需 trust）→ <agentDir>/APPEND_SYSTEM.md（全局）
  + <project_context>       ← AGENTS.override.md / AGENTS.md / CLAUDE.md（逐目录、祖先继承、带路径）
  + skills 索引             ← 名字+描述常驻，正文靠 read 按需取
  + Current working directory: <cwd>
```

`agent-session.ts:1104-1121` 把这五样拼成 `_baseSystemPrompt`，连**拼它的 options 对象**一起交给 `before_agent_start`（`runner.ts:1135-1139`）。

**梨园今天的病，一句话**：`.liyuan/extensions/roleplay.ts:1289` 收下这两样，整份丢掉，自己另拼一根（`agent-session.ts:1332` `this.agent.state.systemPrompt = result.systemPrompt`）。三个文件槽位在扮演路径上从未生效。

pi 递的是 options 不只是字符串 ⇒ **「不替换、只贡献」是原生支持的，不用发明机制。**

## 二、今天全部送模通道 → 目标槽位

### A. 常驻侧（`buildStageSystemPrompt`，assemble.ts:278-362）

| # | 通道 | 今天位置 | 目标 | 理由 |
|---|---|---|---|---|
| A1 | **梨园身份 / 一拍是什么 / 稿纸纪律 / 检索纪律** | **不存在** | **默认 APPEND_SYSTEM.md（用户可改，§七G 修订：不进 SYSTEM.md——那是环境底座）** | 这就是「agent 很傻只会思考输出」的空缺。60 个工具全靠 pi 原生工具描述自我介绍，没有一个字讲流程 |
| A2 | `# 消息流约定`（标注表 ~470 字） | system 内 harness 段 | SYSTEM.md | 梨园自己发行的协议，与卡无关，字节永久稳定 |
| A3 | `# MCP 外设`（说明 + 三条纪律） | system 内 harness 段 | SYSTEM.md（工具纪律一节） | 同上；当前索引仍随会话动态生成 |
| A4 | **梨园默认预设 7 块 299 字** | `presetBefore` 顶部，无标题裸句 | **删** | 见 §三 |
| A5 | 用户预设（`presetBefore` 全部） | system 主体，排最前 | **APPEND_SYSTEM.md**（一次性转译） | 用户的规矩就该住用户的槽 |
| A6 | `card.description` / `personality` / `scenario` / `mesExample` | system 兜底段（受 `filledMarkers` 保护） | **卡 AGENTS.md** | 卡的常驻文本 |
| A7 | `card.systemPrompt` | system 末尾「优先级最高」 | **卡 AGENTS.md** | 同上 |
| A8 | **蓝灯 `constantLore`** | `# 世界设定（常驻事实）` | **卡 AGENTS.md** | 蓝灯的真身就是常驻文件；见 §四 |
| A9 | `# 用户扮演：<userName>` + `userPersona` | system，无条件出 | **待定，见 §六岔口2** | 人设是用户的，但 `userName` 按 RpConfig 归属表是卡级 |

### B. 每拍注入侧（`buildStageInjection`，assemble.ts:436-513；以 user 角色落在历史末端）

| # | 通道 | 目标 | 理由 |
|---|---|---|---|
| B1 | 【世界状态】`formatState(state)` | **保持注入** | 真的每拍在变 |
| B2 | 【登场名录】`rosterIndex` | 保持注入 | 同上 |
| B3 | 【活跃面板】`panelIndex` | 保持注入 | 同上（用户可能手改过） |
| B4 | 【剧情记忆】`memoryRecall`（向量库召回） | 保持注入 | 同上 |
| B5 | 【语言纠正】`languageMismatch` | 保持注入 | 真的是每拍判定的条件块 |
| B6 | **【相关设定】绿灯命中**（off 给正文 / 其余给标题） | **改形状，刀5** | 两条路都失败，见 §五 |
| B7 | **【设定集索引】`loreIndex`** | 改形状，刀5 | 同上 |
| B8 | 【卡作者末端指令】`card.postHistoryInstructions` | **卡 AGENTS.md** | 它是常驻文本，每拍不变，住在注入层是错位 |
| B9 | 【语言】`config.language` | **待定，见 §六岔口3** | 每拍不变 ⇒ 该常驻 |
| B10 | `本拍约 N–M 字`（`extractDraftRules` 从预设提取） | 跟随 A5 进 APPEND_SYSTEM.md | 预设死后这条没有来源了 |

### C. 历史侧（`rebuildHistory`，assemble.ts:140-239）

| # | 通道 | 目标 |
|---|---|---|
| C1 | 【开场】`rp-greeting`（`firstMes` / `alternateGreetings[greetingIndex]`） | 保持历史 |
| C2 | 【前情提要】`rp-summary` + 跨会话常驻摘要 | 保持历史 |
| C3 | 往拍定稿正文（补丁已套） | 保持历史 |
| C4 | `promptRules` 送模侧作者正则 | 保留 | 它是数据变换不是文案，不占槽位 |
| C5 | **预设 after 段**（`assemblePresetAfter`，历史之后的元指令/格式/CoT 开头；末条 assistant 预填位丢弃） | 随 A5 进 APPEND_SYSTEM.md | 转译时要处理「它原本在历史之后」这个位置语义 |

### D. 非文案通道（不占提示词槽位，但属于预设/卡的资产，删预设时不能一起丢）

| # | 通道 | 今天 | 目标 |
|---|---|---|---|
| D1 | `presetDoc.samplers` → `providerPayload` | 预设文件 | 迁进配置，**不进任何文案槽** |
| D2 | `presetDepth`（`injection_position=1` 深度注入） | 数据层保真，**未消费** | 转译时如实报告「这部分从未生效」 |
| D3 | 60 个工具的 description | pi 原生声明 | 保留；刀3/刀5 后自然收缩 |
| D4 | `skillFiles` → `skill_read` 渐进披露 | 卡目录 skills/ | 保留，但要跟 pi 原生 skills 索引对齐（两套渐进披露并存要查重） |
| D5 | `cardAuthorScripts`（MVU prefault 播种） | 给场记，不给主模型 | 不动 |

## 三、A4：默认预设为什么全删

`presets/默认.json` 7 块 299 字，`materials.ts:292` 在 `config.preset` 为空时装。**「完全抛开预设」当时没有抛开它。**

逐块处置：

| 块 | 内容 | 处置 |
|---|---|---|
| `liyuan-default-sovereignty` | 「绝不替 {{user}} 说话、行动或代述内心想法」 | **必须死** |
| 视角与排版 / 感官落地 / 剧情推进 / 活人角色 / 忌AI腔 / 篇幅 | 文风要求 | 不进 SYSTEM.md。无预设态平淡是**条件不是回归**，该空着就空着；用户要文风，写 APPEND_SYSTEM.md |

主权那句必须死的证据（2026-09-08 09:11 / 09:13 两拍，同卡同输入「离开监察院」，deepseek-v4-pro）：

| 档 | 思考总量 | 纠结这条硬边界 | 占比 |
|---|---|---|---|
| low | 1104 字 | 514 字 | **47%** |
| high | 4986 字 | 1965 字 | **39%** |

机制：**用户输入的每一个行动指令本身就是替角色行动**，而这句话禁止模型执行它。模型只能每拍重新跟自己谈判一次边界，谈完才开始想剧情。high 拍思考里反复出现「那怎么办？」「让我重新审视规则」。

按铁律一的判据「删掉哪句能解决」——这一句删得掉。

## 四、A8：蓝灯的真身是常驻文件

酒馆没有分层：一切都是每拍重拼的一根字符串，「蓝灯」只是「每拍都拼进去」的别名，是预算管理不是架构。

搬到 agent 里，两者是完全不同的东西：

- **蓝灯常驻 → `cards/<卡>/AGENTS.md`**（文件，前缀缓存友好，人能读能改能删，模型能 read 能 edit）
- **绿灯命中 → 检索库**（刀5 改形状）

实测这张卡（权谋测试卡）：`description` / `personality` / `scenario` / `mesExample` / `system_prompt` / `post_history_instructions` **全是 0 字**，148 条世界书就是它的全部。10 条蓝灯共 29463 字。

对比 system prompt 总长 30354 字：**梨园自己 789 字 : 卡 29463 字 = 1:37。**

## 五、B6/B7：检索为什么两条路都失败

`assemble.ts:462-482` 按档位分策略：off 给正文、thinking 给标题。两条都通向零检索。

- **off 给正文**（8/23 注释已记）：模型读到就下结论「查了也没有」，不再调工具
- **thinking 给标题**（2026-09-08 新证）：模型把 harness 拼的标题列表**当成全库目录**，扫一眼没关键词就判「不需要查」

09:13 那拍思考原话：

> 「相关设定命中3条武学（金刚不坏神功、韦陀伏魔杖、大日如来掌）……我可以不调用lorebook」
> 「设定索引里没有'烂柯寺'条目……**我不需要查**」

**根因**：标题列表是 harness 拼的，模型无法区分「库里没有」和「被 harness 筛掉了」。它说「我查过了」的时候其实是在猜。

**方向**（刀5 细化）：绿灯变成模型能自己查的东西（文件 + 检索，参照 pi 的 skills 渐进披露形状），「我查过了」这句话才第一次有真实依据。

## 六、架构凌驾于模型之上：成因与解法

### 怎么造成的（一条必然的链）

1. 梨园整份替换 systemPrompt ⇒ 送给模型的每个字都是梨园拼的
2. 「每个字都是我拼的」⇒ 梨园必须对每个字负责 ⇒ 得判断哪些字该进
3. 「判断哪些字该进」只能靠 harness 自己的判据 ⇒ 正则、名单、签名识别
4. **判据错了，模型没有申诉渠道**——它看不到被删的东西，甚至不知道有东西被删

第 4 条是要害。**「凌驾」的准确定义：一个不可观测、不可申诉的决定。**

为什么必然？酒馆的模型只有一个入口（拼好的字符串），所以酒馆的引擎**必须**替模型做完全部筛选。梨园照抄了筛选层，没照抄它的前提——**酒馆的筛选是可观测的**（用户在世界书界面逐条看见、逐条开关）。梨园把筛选搬进源码正则，可观测性在搬家途中丢了。

### 坐实的现场：状态栏

卡的状态栏版式住在世界书条目 #9【核心：格式规范】，1842 字、蓝灯常驻，内容是 `<normal_status>` + ```yaml 『时间』『地点』『在场人物』的完整规范。

`stripProtocolEntries`（`materials.ts:296` → `protocol-detect.ts:53`）把它**整条**置 `enabled:false`。触发的是**一个 strong 信号** `tag:UpdateVariable`，命中位置是这条内容里的一句英文：

> `You must output the status bar wrapped in <NextCharacterPanel> tags (after <UpdateVariable> tags)`

为这半句话，1842 字版式全丢。实测 148 条里**只有这一条被判死，正好是唯一写着状态栏怎么出的那条**。

后果分档：high 拍靠模仿开场白憋出半个状态栏（缺『在场人物』，也没有 `<normal_status>` 外壳，前端 CSS 认不出）；low 拍一点没出。

**这不是模型不听话，是数据在到达模型前被删了，而没有人知道。**

### 三条解法

1. **数据落地成文件，harness 不再是唯一持有者。** 卡的常驻内容在 `AGENTS.md` 里是文本。protocol-detect 想删某段，就在文件里注释掉、或挪进旁边一份导入报告——**改的是文件，不是运行时行为**。用户打开就看见，模型 read 就看见。错还会错，但错在看得见改得动的地方（铁律三原话）。
2. **harness 只发行自己的协议，不识别别人的措辞。** 今天 protocol-detect 在认别人发明的名字（`<UpdateVariable>`），铁律三禁的正是这个。改成：导入时让**读得懂卡的模型**声明一次「这卡的状态栏版式是这样、这几条是插件协议」，声明落成数据，harness 死板执行数据。
3. **给模型看到全集的能力。** 见 §五。

三条合起来是同一件事：**把 harness 从「上下文的唯一作者」降级成「上下文的装配工」**——作者是卡、是用户、是模型自己。

## 七、六刀与依赖

| 刀 | 做什么 | 依赖 | 验收 |
|---|---|---|---|
| **0** | 本文 | — | 用户过目 |
| **1** | SYSTEM.md 立起来（A1/A2/A3）+ 默认预设删除（A4）+ 梨园从「替换」改「贡献 customPrompt」 | 刀0 | 无预设态送模文案；思考里不再纠结主权；工具调用从 0 变成几 |
| **2** | APPEND_SYSTEM.md 接上（A5/B10/C5/D1/D2）+ 预设页签→「我的规矩」编辑器 + 酒馆预设一次性转译 | 刀1 | 用户写一段规矩，出现在送模串的正确位置 |
| **3** | AGENTS.md 加入（A6/A7/A8/B8）+「这张卡」编辑器 + diff | 刀1 | 蓝灯离开 system；卡内容可读可改可回退 |
| **4** | protocol-detect 从运行时正则改导入期数据（§六解法1、2） | 刀3（需要 AGENTS.md 这个落点先存在） | 状态栏版式到达模型；被丢的东西用户看得见 |
| **5** | 检索闭环（B6/B7） | 刀3（蓝灯已离开检索路径） | 模型自己查得到，「查过了」有依据 |

**工具收缩（今天 60 个）不单独立刀**：刀3/刀5 落完会自然多出一批废工具（`card_*` 6 / `lorebook_*` 10 / `stage_skill_*` 3 里一大半是在给文件读写套私有协议），那时候删。跟着走，不另开一战。

## 七A、刀1 执行记录（2026-09-08）

**接线形状**：`roleplay.ts` 的 `before_agent_start` 从「返回梨园自拼串（整份替换）」改为
「pi 基座串在前 + `activeStage.systemPrompt`（用户身份/卡字段/蓝灯/消息流约定/MCP）接在其后」。
SYSTEM.md 缺席（`systemPromptOptions.customPrompt` 为空）时退回随包骨架原文并**每拍告警**——
不是隐形兜底：告警可见，用户要么建回文件、要么看着告警知道发生了什么。

**配套改动**：
- `assets/SYSTEM.md` 随包发行（参照 `assets/cards`、`assets/lorebooks` 的先例）；
  `src/paths.ts seedStageSystemPrompt()` 在启动时播种到 `<agentDir>/SYSTEM.md`，已存在不覆盖（改了就是用户的）。
- `server/assistant.ts` 助手会话显式退出两个槽位（`systemPromptOverride: () => undefined`、
  `appendSystemPromptOverride: () => []`）——agentDir 被扮演与助手共用，不退出则助手基座被换成扮演骨架。
- 默认预设删除：`presets/默认.json` 整份移除（§三），`materials.ts` 的装载分支与缓存指纹随之退役。

**执行中发现的新问题（当场收口，不能留给刀3）**：打开文件槽位后，**仓库根目录自己的
AGENTS.md（开发者指令：铁律、src 索引、测试命令）顺着 cwd 进了扮演基座**——那是给改梨园
代码的 agent 看的，不是剧情素材。且发布包剔除清单有 `CLAUDE.md` 却漏了 `AGENTS.md`，生产同样中招。
刀1 之前整份替换把它挡在外面，刀1 的接线一落地它就漏进来，故属刀1 引入、刀1 修复：
- `server/main.ts` `agentsFilesOverride` 只滤**应用根那一层**的 AGENTS.md/CLAUDE.md/AGENTS.override.md；
  卡目录及用户自建文件（刀3 的正主）照常继承。判据是路径相对位置，不是文件名名单。
- `scripts/pack-release.ps1` 剔除清单补 `AGENTS.md`。

## 七B、刀2 执行记录（2026-09-08）

**两级规矩文件**（`src/user-rules.ts`，纯函数模块）：
- 全局 `<agentDir>/APPEND_SYSTEM.md`，卡级 `cards/<卡>/APPEND_SYSTEM.md`——文件名对齐 pi 的同名槽位；
- **stage 每拍现读**（materials 指纹缓存收两级文件的 stamp）：改完保存，下一拍生效，不必像 pi 原生 append 那样重启；
- RP 会话退出 pi 的原生 append 发现（`main.ts` `appendSystemPromptOverride: () => []`）——单一主人是 stage，不双份；助手会话刀1 已退出。
- 装配位置：stage 段最前（遗留预设段之后、`# 用户扮演` 之前），原文直通零包装（铁律一）。实测序：全局(17) < 卡级(55) < 用户身份(63) < 世界设定(96)。

**预设一次性转译**（`translatePresetToRules`，复用 `assemble()` 求值与分段，不另造规则）：
- 启用且有正文的非 marker 块按原序落卡级规矩文件，`{{char}}/{{user}}` 按当前卡求值（实测两份真预设宏零残留）；
- marker 槽位跳过（去向进报告）；末尾连续 assistant 预填丢弃（engine 同规则）；in-chat 深度注入照收（报告注明「此前从未生效」）；
- samplers → `config.samplers`（新 RpConfig 字段，白名单＋校验：只收数字键，空对象清键）；`config.preset` 指针清空；
- 逐块去向落 `cards/<卡>/.liyuan/转译报告-<预设名>.md`；原文留在 `assets/presets/` 永不改动，可重新转译。
- 真预设实测：轻量预设C(rp) 23 块→收入 12；大型预设A(st) 249 块→收入 29、关闭 160、marker 7，产物 15481 字。

**前端**：预设页签 →「我的规矩」：`我的规矩`（两级编辑器，保存即落盘）+ `预设库`（导入/转译/导出/删除）。旧块级编辑器只在 `config.preset` 仍有指向时作为遗留态出现——不强制迁移，未迁移用户行为不变。

**REST**：`GET/PUT /api/rules`、`POST /api/presets/translate`（含 overwrite 保护）。

**实弹验收**（隔离端口，同卡）：API 写两级规矩 → 思考里同时读到两级并计划执行 → 正文首行「【规矩验证】」（全局）、末行「（大乾）」（卡级），4 次工具调用。测试态已全部还原（规矩文件删、会话删、config 未动）。

**遗留观察**：Git Bash 的 curl 发中文是 GBK——「中文 JSON 别走 curl」是既有教训，本次用 UTF-8 文件 + `--data-binary` 规避；端点本身无恙。

## 七C、刀3 执行记录（2026-09-08）

**两态一判据**（`src/card-agents.ts`）：`cards/<卡>/AGENTS.md` 存在 ⇒ 文件为准——
装配把文件整段顶替卡 sections（兜底段/蓝灯/卡作者附加指令整组让位），marker 材料里的
卡字段/蓝灯同步让位（遗留预设的位置留着但不双份喂），注入侧【卡作者末端指令】让位（B8）；
不存在 ⇒ **今天的投影一字不动**（遗留预设的 marker 归位照旧），编辑器横幅告知「当前是自动投影」。
判据只有文件存在与否，不看内容形状——部分手写的档案同样是权威（单一来源）。

**投影全文 `projectCardToAgents`**：AGENTS.md 形状的完整渲染（字段+蓝灯+作者指令+末端指令，
宏求值）。它不是装配的投影路径（那条不动），服务两处：前端「对照投影」diff 基准、生成素材。

**生成主路径＝/init 动作**：「让助手生成」按钮把**全量投影（未过滤）**作为用户消息发给助手
（WS `assistant_prompt`），助手用自己的文件工具写档案。两处关键设计：
- **输入不过协议滤**：生成素材单独装载（`applyDisabledLore` 尊重用户停用，但跳过
  stripProtocolEntries/stripMvuRuleEntries），被停用条目连同判定原因列进指令——
  「哪段是版式（保留）、哪段是插件协议（剔除）」由模型判断，判断落成看得见的文件。
  这是 §六解法 2（刀4）在生成路径的提前兑现。
- **用户消息通道，不是新注入点**：指令在前端拼、走助手面板同一条 `assistant_prompt`，
  过程对用户全程可见。

**REST**：`GET /api/card-agents`（含 projection/unfilteredProjection/droppedTitles 两份投影）、
`PUT`（保存即建立）、`DELETE`（删除回投影）。装配报告（.liyuan/preset-assembly.json）
新增 `cardAgents.source: file|projection`。

**前端**：「我的规矩」面板第三页签「这张卡」——未建立时横幅＋「让助手生成」；
建立后编辑器（复用 RulesEditor）＋「对照投影」行级 diff＋「删除（回到投影）」。

## 七D、刀4 执行记录（2026-09-08）

**实测定形**：25 本书 1907 条启用里协议条目共 24 条（21 蓝 / 3 绿，集中 8 本 MVU 系书；
绿灯仅修仙测试卡 3 条、其中 1 条疑似误判——留给用户在判定文件里改判）。

**运行时正则退场**（`src/lorebook-declare.ts`）：
- 装配只执行**判定数据**——每本书旁一份 `<书名>.json.判定.json`（uid/标题/字数/家族/信号，人可读可改可删）；
- 没有判定文件的书**不过滤**：没有数据就没有动作，不做隐形兜底（手工拷文件的 用户自己补一次判定，书单可见状态）；
- detectProtocol 降级为**数据生产工具**，只在两个时机跑：导入时（lorebooks/import 自动）与手动（POST /api/lorebooks/declare，幂等，判 0 条即删判定回到不过滤）；
- 按书应用（uid 是书内编号，跨书合并后套会误杀同号）；判定文件进 materials 指纹（改判定下一拍生效）；
- stripMvuRuleEntries 保留——判据是**归属**（场记的变量规则）不是作者措辞，铁律三不禁。
- 存量 25 本书已回填判定（8 本 24 条，与原运行时行为逐条一致），从隐形正则变成 8 份可见数据。

**书单 GET /api/lorebooks 每本新增 `declared`**（null=无判定文件，数字=判定停用条数）——
前端把判定状态露出来（等用户回来一起改前端，见 §九）。

## 七E、刀5 处置记录（2026-09-08）

原验收「模型自己查得到，『查过了』有依据」**已由刀1/刀3 达成**，三拍实测：
- 刀1 拍（无档案）：工具 0→6，lorebook_search×2 真查（冷鹰命中 3 条、烂柯寺无命中——「没有」第一次有真实依据）；
- 刀3 拍（有档案）：先查世界状态再定好感度数值，6 工具。
失败机制（标题列表被当全集）在 SYSTEM.md「写之前先查」一节已反写（索引有字数上限、lorebook_list 看全量），无数据支持再改索引形状。

**世界书文件化**（B6/B7 的彻底形态：书变成卡目录里的文件、与 AGENTS.md 同构）**移入第二步「角色卡制作」**——它是卡制作的地基（世界书可编辑可版本化），不是扮演体验的紧急修复；与前端改造一起等用户回来定。

## 九、待用户回来定的前端清单（2026-09-08 暂存）

1. 世界书面板：书单露 `declared` 状态（null/数字）＋「检查一遍」（POST /api/lorebooks/declare）按钮；
2. 「这张卡」页签的生成按钮入口更醒目／首次使用引导（22 张存量卡的档案迁移靠它）；
3. 检索体验（B6/B7 前端面）：命中条目的展示、lorebook_search 结果的呈现；
4. 预设库页签在全部用户转译完后的最终退役形状。

## 七F、命名与分栏定案（2026-09-08，用户回来看过前端后）

板块叫**「提示词」**（「规矩」一词弃用——玩 agent 的用户默认有水平，用 agent 术语）。
两栏四块：

| 栏目 | 板块 | 文件 |
|---|---|---|
| **全局系统提示词** | SYSTEM.md / APPEND_SYSTEM.md（全局） | `<agentDir>/SYSTEM.md`、`<agentDir>/APPEND_SYSTEM.md` |
| **局部提示词** | AGENTS.md（卡档案）/ APPEND_SYSTEM.md（这张卡） | `cards/<卡>/AGENTS.md`、`cards/<卡>/APPEND_SYSTEM.md` |

用户定的语义：**全局 APPEND_SYSTEM.md 的角色＝原来的预设**（对所有卡的常驻自定义），
卡级 APPEND_SYSTEM.md 才是针对这张卡的。SYSTEM.md 编辑器随本次落地（改后重启生效、
清空退回随包骨架——提示语写进编辑器 hint，不装作热生效）。

## 七G、SYSTEM.md 越权修正（2026-09-08，用户定性后重构）

**用户点破的矛盾**：站在全局的 agent 与扮演沉浸性之间，梨园替用户选了沉浸——「你在
梨园里担任角色扮演 agent」写在 SYSTEM.md 里，等于把「发『你好』是自我介绍还是入戏」
这个选择从用户手里抢走。这和 protocol-detect 是同一个病：harness 替用户做了本该用户
做的决定。「不要替用户决定他的角色说什么做什么」这句本身也在规定怎么扮演——越权。

**对照原版**（pi-mono main 与 vendored 0.84.4 逐字一致）：pi 默认提示词＝一句身份
（You are an expert coding assistant…）＋工具表＋两条 guideline，零行为规定；
`SYSTEM.md` 的文档语义＝**替换默认**，`APPEND_SYSTEM.md`＝**追加**。

**重构**：
- `assets/SYSTEM.md` → 196 字最小环境底座（一句身份＋工作区事实），不规定怎么做事；
- `assets/APPEND_SYSTEM.md`（新随包件）→ 扮演定义的**默认值**（一拍/稿纸/检索/岔口/
  记账——原 SYSTEM.md 全文平移，含主权澄清句——它是可删改的默认，不是 harness 法）；
- 播种两份（缺失才播）；**一次性迁移**：现存 SYSTEM.md 以旧开场句开头（梨园自己发的
  旧底座）⇒ 全文挪去 APPEND（若 APPEND 尚不存在）、底座换新；用户改写过的（签名不符）
  一字不动；
- 想要全局 agent 式应答（「你好，我是梨园，我能……」）的用户改 APPEND_SYSTEM.md 即得，
  想要更严的沉浸也改它——**矛盾变成槽位里的一个选择**。

§二映射表 A1 行相应修订：身份/一拍/稿纸/检索纪律 → **默认 APPEND_SYSTEM.md（用户可改）**，
不再是 SYSTEM.md。

## 七H、提示词条目：引擎＋编辑器（2026-09-08，用户点出文件化丢掉了开关的易用性）

**用户的例子**：预设切人称＝关掉第一人称条目、打开第二人称；.md 文件却要翻到
人称那段去改字。酒馆的易用性核心是「条目＋开关」，文件化不能把它丢掉。

**形状（src/prompt-entries.ts，纯函数，前后端共用）**：
- `## 小节` ＝ 条目（名字＝标题，正文原样）；标题层级 1~6 都算（卡档案的 `###`
  状态栏子节＝正好是逐个开关的粒度）
- **整段包在 HTML 注释里 ＝ 关闭**（`<!--` 独占一行开、`-->` 独占一行闭、内部首行
  是标题）——markdown 通用的「注释掉」，GitHub 渲染自然隐藏，零新语法
- 其余注释 ＝ 人看的备注：送模剥掉、条目视图不管（活在原文里）

**引擎**：`renderForModel(md)`——解析后只留开启条目、剥全部注释。materials 对
两级 APPEND 与卡 AGENTS.md 的**送模面**都走它；`readUserRules`/REST 继续给原文
（编辑器往返无损——渲染只发生在送模那一刻）。全关 ⇒ 送模空串（用户的明确选择），
「档案在场」判据仍看原文。

**编辑器**（前端「提示词」面板，三个条目形文件：全局 APPEND／卡级 APPEND／
AGENTS.md）：GitHub 式双视图——**条目**（卡片：名字/字数/开关，展开改正文、
删除；底部添加条目）与**源码**（raw markdown）。条目视图的修改是对原文的
**定点手术**（toggle/setContent/append/delete，不重排不丢备注）；SYSTEM.md 是
底座 blob，保持纯源码编辑器。

## 七I、收窗（2026-09-08，用户拍板「提示词板块完成」）

本路线全部落地（八提交见 PLAN-RP-AGENT-NEXT.md §一）。提示词板块终态：
「提示词」面板＝全局系统提示词（SYSTEM.md 底座＋APPEND 全局）＋局部提示词
（AGENTS.md 卡档案＋APPEND 卡级）＋预设库（转译素材），条目引擎＋双视图编辑器，
观感规则已立。**下一步＝第二步角色卡制作工具，调查以代码维度为中心**
（用户点名：卡背后有代码）——见 PLAN-RP-AGENT-NEXT.md §一A。

## 八、五个岔口的裁定（2026-09-08，用户授权我定）
**1. project trust —— 问题不存在，无需选。**

读码坐实：`SettingsManager` 的 `projectTrusted` 默认 `true`（`settings-manager.ts:362` `options.projectTrusted ?? true`），梨园两处 `SettingsManager.create` 都没传过 `false`（`server/main.ts:269` 经 `createAgentSessionServices`、`server/assistant.ts:1241`）。⇒ `.pi/SYSTEM.md`、`.pi/APPEND_SYSTEM.md` 的项目级发现本来就通。

**不发信任、不绕道。** 但要留一条纪律：日后若引入 trust 门（多用户/远程部署），项目级两文件会静默失效——那时必须**报出来**，不许静默回落全局（静默回落就是又一个「不可观测的决定」，正是 §六 那个病）。

**2. `userName` / `userPersona` → 留在 harness，不进任何文件槽。**

理由：这两个是**每局可变的运行时事实**（换人设不该改文件），而 `userName` 是「用户扮演谁」到达模型的唯一通道（梨园消息流是裸 `role:"user"`）。它长得像常驻，实际是**局的参数**。
落点：仍由 `buildStageSystemPrompt` 出，但归入「梨园装配段」而非「卡段」。`userPersona` 若用户想让它长期生效，写 APPEND_SYSTEM.md——那是用户自己的槽，与本条不冲突。

**3. B9【语言】留注入；B10 字数随预设一起死。**

【语言】虽每拍不变，但它是**配置的投影**，改设置要立刻生效；进文件就得管同步，凭空多一个双主人。**代价承认**：它每拍占几十字。
字数（`extractDraftRules` 从预设提取）：预设死后无来源，**不补兜底**。要字数就自己写进 APPEND_SYSTEM.md。铁律一——不为一个消失的来源新造一句送模文案。

**4. 卡 → AGENTS.md：agent 自己读卡写（`/init`），harness 只做兜底投影。**

- **主路径**：agent 读卡 → 写 `cards/<卡>/AGENTS.md`。归属对（作者是模型，不是正则），且顺手就是第二步「角色卡制作」的能力。
- **兜底**：没跑过 `/init` 的卡，harness 按今天的版式**投影**卡字段+蓝灯进常驻段（＝今天的行为），但**必须显式告知**「这张卡还没有 AGENTS.md，当前是自动投影」。兜底是可见的临时态，不是隐形的永久机制。
- 判据：`cards/<卡>/AGENTS.md` 存在与否。存在即以文件为准，harness 不再投影（否则双份）。

**5. 现有预设库：转译落盘 + 原文只读留档，不做历史视图。**

- 转译：预设 → 一份 `APPEND_SYSTEM.md`（`presetBefore` + after 段 + 字数规则），**转译报告同时落盘**，逐块写明去向；`presetDepth`（D2，从未消费）如实报告「这部分在梨园从未生效」。
- 原文：`presets/*.json` **不删**，转为只读留档，可重新转译。
- **不做只读历史视图**：22 张卡的既有会话读的是会话树里已落盘的历史，不依赖预设活着；为「看旧预设长什么样」新建一套 UI 是纯负债。要看就看留档的 JSON。

## 九、这一轮同时是第二步的地基

卡变成文件夹里的 markdown 之后，「角色卡制作」不需要再补 `card_*` 工具——它变成**agent 用普通读写工具维护自己的 AGENTS.md**，也就是 Claude Code `/init` 的那个动作，以及 pi 比 Claude Code 多出来的那个能力（追加 system 可编辑）。

`docs/PLAN-RP-AGENT-NEXT.md` 的第一步和第二步，在这个架构下是同一件事的两面。
