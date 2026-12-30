# PLAN-SHARED-VIEW-COMPOSER — 共享主 Agent 视角的脱壳执笔、双端破限一致与防审查三件套验收契约

> 状态：**已落地收口并持续加固（2026-12-27，`356af0b`）**
> 本契约记录用户明确拍板的全部硬验收标准、对应实现设计及 2026-12-26 CLI 底座拉平收口结果；任何偏离须先停下汇报。

---

## 一、核心硬验收标准（逐条一票否决）

### 1. 架构与视角共享硬标准
1. **双模式同一底座、同一脱壳投影**：写作（`agent`）与扮演（`roleplay`）共享同一个主循环、同一套工作区工具与沙箱、同一套「共享主 Agent 视角 → 剥壳发包」内核，禁止平行旧扮演引擎或只读墙。
2. **动笔那一跳必须共享主 Agent 的 4 块完整视角**（直接查发给上游的真实载荷）：
   - **① 完整剧情时间线**：禁止私自写死 `slice(-6)` 硬截断；遵循既有 `recap`/压缩窗口机制，送出全部未压缩前文 + 前情提要（`recap`）+ 当前实时世界状态 / 登场名录 / 活跃面板。
   - **② 完整用户意图上下文**：
     - 写作模式：把讨论区里剥离工具噪音后的**用户与主 Agent 真实对话共识**带入动笔视角（不丢失用户聊过的要求、伏笔与修改意见）；
     - 扮演模式：完整保留玩家历史原话 + 本拍原话 + 导演备注。
   - **③ 主 Agent 刚查进视野的有效设定自动共享**：主 Agent 本轮（及未压缩分支近期）主动 `read` 进视野的有效 `lore/`、`memory/`（含伏笔台账）与早期 `story/` 章节，**由引擎自动剥离 `toolCall`/`toolResult` JSON 外壳、去重合并为干净背景材料进入动笔那一跳**，不再依赖主 Agent 手动列 `include_files` 当传话筒（显式传参仅作并集补充）。
   - **④ 主 Agent 刚落定的推演笔记自动共享**：本轮写入 `memory/notes/` 或 `memory/rp-notes/` 的推演笔记自动带入动笔视角，禁止要求主 Agent 把笔记重抄成几百字 `instruction`。

### 2. 纯净度与工程剥离硬标准
3. **动笔那一跳发给上游的真实 `payload` 必须同时满足**：
   - `tools` 默认为空（0 个业务工具；仅在 `tool-desc` 打包时挂 1 个静态载体工具 `liyuan_context_reference`，或在 `toolOutputMode` 触发时挂 1 个极简专用交稿工具 `deliver_prose`）；
   - 零梨园自带默认工程手册（剥离随包默认版 `SYSTEM.md`、`AGENT_APPEND_SYSTEM.md`、`APPEND_SYSTEM.md` 的目录地图、工具路由、计划勾选与汇报条款）；
   - 零工程过程脚手架噪音：不含 `ls` / `find` / `grep` 列表、`update_plan` 勾选、报错重试日志、`toolCall` 协议壳、以及谋局类技能（`scene-character-analysis` / `rp-scene-analysis`）原文；
   - 临笔原件（`prose-craft` 及用户指定的参考原文 / 技能 `references/*`）原字直喂在起笔前最后一步，不经主 Agent 二手转述，不默认叠罗汉多个零碎写字技能。

### 3. 破限、防审查三件套与卡设定一致性硬标准
4. **破限三要素双端（主 Agent + 动笔那一跳）100% 保全**：
   - **4-A 提示词与预设对称**：
     - 当前模式预设（`preset/{roleplay,agent}/{APPEND_SYSTEM.md, AGENTS.md}`）在主 Agent 与动笔那一跳**双端均加载**（修复扮演主 Agent 漏吃扮演预设导致重口卡前半段先被拒答的漏洞）；
     - 工作区手写规则（`cards/<ws>/APPEND_SYSTEM.md`）与**用户在全局 `~/.liyuan/agent/{SYSTEM,APPEND_SYSTEM,AGENT_APPEND_SYSTEM}.md` 中自己新增或改写的非默认条款**，**必须完整保留进动笔那一跳**（仅剥梨园自带默认工程条目）；
     - 采样隔离保持不变：主 Agent 稳健采样，模式预设采样仅给动笔那一跳。
   - **4-B 防路由混淆（`antiRouteShield`: `off` / `head` / `deep` / `scramble`）**：
     - 主 Agent 与动笔那一跳发给上游的真实 `payload` 均严格命中对应混淆档位；同轮复用 `turnShieldSeed` 保前缀缓存，级联拒答重试时步进换种。
   - **4-C 上下文打包（`contextPackMode`: `off` / `auto` / `tool-desc`）**：
     - `tool-desc` 下，主 Agent 与动笔那一跳（含完整共享视角）均打入唯一静态载体工具 `liyuan_context_reference` 描述，外层留合规中性 user stub；`auto` 遇输入审核拦截自动透明降级 `tool-desc` + `scramble`。
   - **4-D 工具调用输出（`toolOutputMode`: `off` / `auto` / `on`）**：
     - `off`：动笔那一跳严格 0 业务工具纯文本流式直出，不触发工具交稿；
     - `on`：动笔那一跳仍严格剥离全部 24 个工程工具，仅挂载 1 个极简专用交稿工具 `deliver_prose({ content: string })` 并通过 `forcedToolChoice` 强制以工具参数流式输出正文，实时解码 `content` 增量上屏/落盘（零 JSON 泄漏）；
     - `auto`（默认）：首选 0 业务工具纯文本直出；若检测到输出侧审查拦截/空回/拒答，透明自动降级为 `deliver_prose` + `forcedToolChoice` + `scramble`（及允许时的 `tool-desc`）救回并流式解码。
5. **角色卡设定零“两张皮”**：
   - 主 Agent 与动笔那一跳看到**同一份**经过统一协议过滤与用户开关后的角色卡有效设定（`profile` + 生效 `constantLore` + 过滤协议节后的 `cardAgents`）；
   - 统一扩展 `src/protocol-detect.ts` 识别旧酒馆强迫输出 `<descriptive_analysis>` / `<NextCharacterPanel>` / XML 状态栏模板的冲突协议，在 V3 装载与 `cardAgents` 渲染链路双端同步退场（普通世界观/人物设定零误伤）。

### 4. 工具轨迹克制与前端呈现硬标准
6. **消灭无意义的盲目工具考古**：
   - 已注入上下文的数据（世界状态、前文、开场白、已读设定与技能）不重复查读；双模式共用同一套 `buildWorkspaceGuide`；
   - 彻底禁止为扮演私加 `beat_weight` / `light` 跳过延时后门或旧「重拍」标签，统一由客观 `[演前先读]` + Two-Try 守卫护航。
7. **前端呈现**：写作左讨论右正文；扮演步骤流式展示、完成后自动收起为单行胶囊固定在正文上方、下方纯净正文；亮/暗双主题 Playwright Edge 截图目检，零控制台报错。

### 5. 实弹对照与自动化验证硬标准
8. **同卡、同模型、自然输入实弹 + 防审查矩阵**：
   - 对象：复杂权谋测试卡原卡不改 + 未改动预设 + 同一测试模型；
   - 输入：承接冷鹰 `04-alt.md` 开场白，采用**自然真实玩家/写作输入**（绝不替主角提“当年抄家”）；
   - 交付 4 项硬证据：① 真实发包结构审计表（`systemPrompt` 分块、`messages` 分布、`tools` 数量、共享文件列表）；② 冰山纪律与连贯性；③ 步数红线与笔记体量；④ 混淆 / `tool-desc` / `toolOutputMode(on & auto 降级)` 实测与高敏破限回归。
9. **全量工程回归 100% 绿灯**：`node --test test/*.test.ts`、`npm --prefix web run typecheck`、`npm --prefix web run build`、`node scripts/i18n-check.mjs --list` 全 0 错误。

---

## 二、模块落地切口

| 模块 | 职责 |
|---|---|
| `src/user-rules.ts` | 新增 `extractCustomGlobalSlotEntries(slot, raw)`：基于 `parsePromptEntries` 剥离随包默认工程条目，100% 保留用户在全局 `SYSTEM.md` / `APPEND_SYSTEM.md` / `AGENT_APPEND_SYSTEM.md` 手加或改写的条款 |
| `src/protocol-detect.ts` + `src/stage/materials.ts` | 新增 `st_xml_template` 多签名共现协议检测；V3 `loadStageMaterials` 同步应用 `stripProtocolEntries` 与 `stripProtocolSectionsFromMarkdown(cardAgents)`，确保主/子双端卡设定一致退场冲突协议 |
| `src/stage/provider-relay-stream.ts` + `src/stage/chapter-writer.ts` | 通用化 `forcedDeliveryToolName` 支持极简 `deliver_prose({ content })`；实现 `JsonStringFieldStreamer` 实时增量解码 `toolcall_delta` 中的 `content` 字符串并流式上屏/落盘，打通 `toolOutputMode: "off" | "auto" | "on"` |
| `src/stage/chapter-writer.ts` + `src/stage/engine.ts` | 新增「共享主 Agent 视角投影器」：自动汇总本轮/近期 `read` 的有效 `lore/`/`memory/`/`story/`、本轮写入的推演笔记、完整未压缩前文（取消 `slice(-6)` 硬截断）、写作讨论区去噪对话共识、双端一致卡设定与用户手写全局条款；挂载 `onAuditPayload` 实时输出发包审计快照 |
| `src/stage/agent.ts` + `assets/APPEND_SYSTEM{.en,}.md` + `assets/AGENT_APPEND_SYSTEM{.en,}.md` | 扮演主 Agent 同步加载 `roleplay` 预设保破限；双端共享统一工作区指引与 Two-Try 延时准备流程 |

---

## 三、2026-12-26 CLI 底座 1:1 拉平与扮演化推演技能阶段收口

### 3.1 已完成的 CLI 底座拉平与首拍防漏（`4cc8e3a` 后补齐，单测 976/976 通过）
1. **引擎收尾与后台尾链彻底合一**（`src/stage/engine.ts`）：抽取 `buildExchangesTimelineAndBody` 消除写作/扮演双份时间线拼装重复；抽取 `#schedulePostTurnTail` 替代原双份异步尾链外壳与 `#afterCheckpoint`，双端共用同一条「`#scribe` 场记 → `#compact` 正文前情压缩 → `#compactDiscussion` 讨论压缩」后台调度。
2. **前文尾窗裁剪与预算统一**（`src/stage/chapter-writer.ts`）：写作 `collectPrecedingChapters` 与扮演 `collectUncompressedRoleplayBeats` 共享同一套 `clipTrailingStoryWindow` 与 `DEFAULT_MAX_STORY_WINDOW_CHARS = 120_000`。
3. **清除旧概念标签残渣**（`src/stage/tools.ts`）：`skillReadTool` 的 `rp-beat` 标签由旧 `[重拍演前先读]` 改为客观 `[演前先读]`（英文 `[read before performing]`）。
4. **默认预设底层基准拉平与技能精简**（`assets/builtin-presets/roleplay-general/{preset.json,AGENTS.md,skills/}`）：采样对齐写作预设 `temperature: 0.85, top_p: 0.92`，移除易诱发单人独白凑字的硬锁 `wordRange: 900–1600`，补齐与写作一致的防缺主语翻译腔断句条款，删去“呼吸停顿与环境触觉”“落在环境声响之上”等易诱发循环摸道具的表述；删除与主推演重叠或残留摸道具套话的旧辅助技能 `character-subtext` 与 `tension-atmosphere`，仅保留 3 份正交技能（`rp-scene-analysis` / `action-conflict` / `group-choreography`）。
5. **正文与工作上下文物理分离**：新扮演模式下，剧情正文统一落盘 `story/*.md`，主 Agent 工作轨迹与工具回执留在 `.liyuan/sessions/`（回放跳过长正文）；`stage_perform` 动笔跳反过来剥离全部工程外壳、从 `story/*.md` 喂入纯净前文，兼顾沉浸体验、长局抗污染与双模式无缝切换。
6. **新扮演会话首拍开场白防漏**（`src/stage/engine.ts`）：扮演首拍若会话树与 `story/` 均尚未播种开场白（如 CLI `--new` 场景），且 `config.greeting !== false`、卡含开场白，自动兜底带入 `buildGreeting(card, config)` 进主 Agent `【紧邻前文】` 与 `stage_perform` `prevBeats`，并于首拍落盘前同步写入 `story/000-开场.md`，确保双阶段与后续拍次开场白严丝合缝且零双份注入。

### 3.2 留存的 4 组合理业务差异（不再强行合一）
1. **出口工具与收束**：写作 `story_compose(path, instruction)` 写盘后回主 Agent 汇报；扮演 `stage_perform(instruction?)` 流式直出、自动归档 `story/*.md` 并 `concludesTurn` 省一跳延迟，支持戏外 OOC 轮。
2. **戏内专属上下文块**：扮演侧独有 `player_persona`、`【玩家本拍输入】`、`【活跃面板】`、`【导演备注】`、`【脚本注入】`、仅戏外 OOC 共识去重，以及主循环为省 1 跳延迟附带的最近 2 拍 `【紧邻前文】`。
3. **独立开关与独立模型槽**：`novelDelayGuard` / `rpDelayGuard`、`writerModel` / `actorModel`，以及按各自篇幅节奏配置的 `#compact` 触发条件。
4. **模式底盘与预设包内容**：`AGENT_APPEND_SYSTEM.md` + `writing-general` vs `APPEND_SYSTEM.md` + `roleplay-general`。

### 3.3 扮演化推演技能落地、实弹复测与后续规划
- **已落地文档与升级兼容**：
  1. `assets/builtin-presets/roleplay-general/skills/rp-scene-analysis/SKILL.md`（4,173 字）：完成六节扮演化定稿——全题材因果反推与本拍封顶、防硬造误会认知隔离墙、对眼前人（`{{user}}`）当下态度/想要与顾忌/禁口/反应落点（禁偷写台词与摸道具）、单拍接球范围与交回落点、公版中文言情双单拍示范（张恨水《金粉世家》+《红楼梦》第三十回「黛玉摔帕子」）、200–450 字精简笔记红线；
  2. 删除旧假示范 `assets/builtin-presets/roleplay-general/skills/rp-scene-analysis/references/more-examples.md`；
  3. 移除 `assets/APPEND_SYSTEM{.en,}.md` 第 30 行旧术语括号，并将改前中/英默认正本加入 `src/paths.ts` `LEGACY_DRAFT_APPEND_SYSTEMS` 以保老用户自动平滑升级。
- **日常情感测试卡实弹复测验收（2026-12-26，真实 `roleplay-general` + 原版 `prose-craft`）**：
  - 审计确认：`prevStoryCount` 为 `1`（第 1 拍含开场白）→ `3`（第 2 拍含 `000-开场` + 第 1 拍），`attachedSkills` 纯净仅含 `["prose-craft"]`；
  - 节奏与连贯：主循环 3 跳 → 2 跳（第 2 拍 53s），自动落盘 `000-开场.md` / `001-第1拍.md`（382 字） / `002-第2拍.md`（318 字），准确衔接开场白腌黄瓜、晚归时间、沙发画稿、钴蓝色颜料瓶与第二人称视角，零代写玩家，严守水下保密铁律。
- **单变量冻结与后续项**：
  - `assets/skills/prose-craft/SKILL.md` 当前仍保持 `4cc8e3a` 原版不动，留待下一阶段单独评估精修；
  - **后续新预设架构缺口（待系统性做新预设时补齐）**：当前 `rp-scene-analysis` 第四节先按 `roleplay-general` 默认的「严格禁止代写 `{{user}}`」口径落地；后续系统性设计多套新预设时，推演技能的篇幅尺度与落点规则需要与**是否允许扮演/承接 `{{user}}`（主权档位）**及**叙事视角（黑箱 / 有限第三人称 / 第一人称等）**联动配套，不能把单一玩法写死在通用技能里；
  - 待续验收：大世界观/权谋卡复测对照，以及 Web 前端呈现验收（按「先 CLI 后前端」顺序推进）。
- **实弹报告硬规矩**：以后每次实弹跑完，**必须先将 `beat-*.ndjson` / `.liyuan/sessions/` 内的完整 `thinking` 原文、主循环工具序列、全部 `memory/notes/` 笔记、`audit.jsonl` 与最终正文完整写入 `.md` 报告，才允许清理 `%TEMP%` 目录**。

---

## 四、2026-12-26 深度清场与「三板块净骨架」收口（`1edda62` + `c962ad9`）

在实弹复盘后，用户拍板停止在旧原生预设壳上修修补补，将整套预设与提示词链路拆净重塑为按**真实调用阶段**组织的极简结构：

### 4.1 已修复的 5 项底层管线 Bug（`1edda62`）
1. Google 原生通道（`google-generative-ai` / `google-vertex`）采样参数未写入 `payload.config` 的投影漏项修复；
2. 扮演模式主循环（Stage 1）补齐 `userPersona` 注入，与 Stage 2 保持一致；
3. `formatAgentCardProfile` 补回 `card.postHistoryInstructions`；
4. 主循环对 `SYSTEM.md` 正确执行 `renderForModel`（尊重开关注释）；
5. 清理死字段 `recallMemory`、`writeTools` 及重复 `wordRange`。

### 4.2 深度清场结果（`1edda62` + `c962ad9`）
- **拆除旧原生预设壳**：删除 `src/native-preset.ts`、`server/rest-native-preset.ts`、`assets/default-preset/`、`assets/builtin-presets/`、`web/src/components/NativePresetPanel.tsx` 与旧预设工作台，将 `relayPolicy`、`rpDelayGuard` / `novelDelayGuard` 收归「引擎设置」，`PowersPanel.tsx` 拆分为纯 `McpPanel.tsx` + `SkillLibrary.tsx`。
- **删除 8 份冗余/旧技能**：同步从 `assets/skills/` 与 `skills/` 删除 `action-conflict`、`group-choreography`、`chapter-hooks-pacing`、`continuity-foreshadow`、`three-pass-revision`、`outline-and-beats`、`prose-craft`、`preset-authoring`，取消 `stage_perform` / `story_compose` 对 `prose-craft` 的硬编码自动挂载。
- **关闭工作区根目录 `APPEND_SYSTEM.md` / `AGENTS.md` 注入与空转读盘**：`GET/PUT /api/rules` 与 CLI `/rules` 仅保留全局 `system | global | agent` 三槽，删除 `/api/card-agents`；`materials.ts` / `engine.ts` / `agent.ts` / `chapter-writer.ts` / `script-api.ts` 不再读取或注入工作区根目录旧文件；`workspace-fs.ts` 移除旧热注入标；`stage-desktop.mjs` / `pack-release.ps1` / `liyuan-guide` / `card-authoring` 全同步更新。

### 4.3 当前真实三板块净骨架与下一步
1. **启动前加载（静态提示词）**：全局 `SYSTEM.md` → `APPEND_SYSTEM.md`（扮演）/ `AGENT_APPEND_SYSTEM.md`（写作），接卡档案（`profile/`）、玩家人设（扮演）、蓝灯 `lore/`、`memory/MEMORY.md` 与目录导览。
2. **幕后推演（主循环 `skill_read`）**：两级技能（全局 `skills/` → 工作区 `cards/<wsId>/skills/`），随仓仅留扮演 `rp-scene-analysis` 与写作 `scene-character-analysis`（加工程参考 `card-authoring` / `liyuan-guide`）。
3. **动笔写正文（脱壳执笔，固定 1 跳 / 0 业务工具）**：默认留空（仅透传用户全局非默认手改条款 `customGlobalRules`、共享视角资料与显式 `style_files`/`include_skills`；代码内置 `composer_identity` 后续评估是否外化进第 3 节点）。
- **验证基线**：`node --test test/*.test.ts` **964 / 964 通过**、`i18n-check` **74 文件 / 2,661 条 / 0 错误**、`web` `tsc --noEmit` & `vite build` **0 错误**、技能镜像 **21 / 21 字节一致**。
- **下一步**：先搭纵向 3 节点占位前端（`1. 启动前加载` → `2. 幕后推演` → `3. 动笔写正文`，点击节点展开对应可编辑文档），确认交互骨架后再系统填充新预设内容。

---

## 五、2026-12-26 纵向三节点前端、节点 3 执笔槽位与扮演双版推演落地

在三板块净骨架定型后，完成前后端纵向 3 节点闭环与「分析 vs 执笔」职责彻底切分：

### 5.1 职责定型（彻底杜绝节点 2 越权写正文）
- **节点 2（延时/分析文档）只教模型分析人物与剧情**，绝不在里面放「假定玩家输入 → 正文输出」模板，也不按叙事人称拆文档；扮演模式下节点 2 的唯一变量就是**盘点重要角色名单里是否包含 `{{user}}`**。
- **节点 3（动笔写正文）承接所有正文落笔规则**：叙事人称、正文里如何对待 `{{user}}`（以及后续按需扩展的叙事视角、篇幅、文风等）全部落入节点 3 槽位，作为 `【执笔规则】` 直接注入 `chapter-writer.ts` 末尾热区（经 `{{user}}`/`{{char}}` 宏替换，紧贴最终起笔指令前）。

### 5.2 落地改动清单
1. **节点 3 动笔槽位与默认条目**（`assets/RP_WRITER{.en,}.md`、`assets/AGENT_WRITER{.en,}.md`、`src/user-rules.ts`、`src/paths.ts`、`src/stage/{chapter-writer,engine,shared-view}.ts`、`server/{rest,inprocess-api,cli-commands}.ts`、`scripts/pack-release.ps1`）：
   - `GET/PUT /api/rules` 与 CLI `/rules` 扩展支持 `rpWriter` / `agentWriter`，首次缺失自动播种（不覆盖用户手改），通过 `readWriterRulesForMode` 渲染启用的条目喂入动笔末尾热区并计入审计字段 `writerRulesChars`。
   - `RP_WRITER.md` 内置 5 档「叙事人称」（默认开「跟随前文」）+ 3 档「玩家控制」（默认开「严禁扮演与描写心理」）；`AGENT_WRITER.md` 内置 4 档「叙事人称」（默认开「跟随前文」）。
2. **节点 2 扮演双版推演文档与守卫收紧**（`assets/skills/{rp-scene-analysis,rp-scene-analysis-user}/SKILL.md` 及 `skills/` 镜像、`src/stage/shared-view.ts`、`src/kernel/plugins/novel-delay-guard.ts`）：
   - `rp-scene-analysis`（默认开）独立补齐「二、盘点本场重要角色（不含 `{{user}}`）」；新增 `rp-scene-analysis-user`（`disable-model-invocation: true` 默认关，盘点名单含 `{{user}}` 并允许顺势排 1–2 个互动来回），同步加入 `PLANNING_ONLY_SKILL_NAMES` 防止渗入动笔通道。
   - 两份扮演推演文档第五节统一改回与写作模式完全一致的「大段完整原文 → 反推水下分析」（《红楼梦》借扇机带双敲 + 《白象似的群山》），包装长度均严格低于 6,000 字截断红线。
   - `novel-delay-guard`（`mode="roleplay"`）收紧为本轮尚未在 `memory/` 落盘笔记时软拦一次（不再仅因 `read` 过设定文件就绕过落笔记），仍保留 Two-Try 二次必放行与显式跳过放行。
3. **纵向三节点前端与同组防呆互斥**（`web/src/components/PresetPanel.tsx`、`web/src/{App.tsx,api.ts,app.css,i18n/en/preset.ts}`、`web/dist/*`）：
   - 左栏「提示词」升级为「1. 启动前加载 → 2. 幕后推演 → 3. 动笔写正文」纵向调用链与右侧多目标编辑器；节点 3 替换原占位卡为真实可开关/可编辑/可新增条目列表，并改平生硬措辞。
   - 前端补齐两处同组单选互斥：节点 3「叙事人称：」与「玩家控制：」各自组内开一关余；节点 2 开启带同一 `guard`（如 `rp-beat`）的文档时自动关闭同模式另一份，避免双读打架（均允许全关）。

### 5.3 验证基线
- 后续扩展（2026-12-26 至 2026-12-27）：
  1. **节点 3 执笔槽扩充**：`RP_WRITER.md` 扩至 20 条（5 组互斥：叙事人称 5 / 玩家控制 3 / 篇幅字数 4 含「模型自行决定」 / 输入转述 3 / 内心描写 3 + 2 条独立默认开去八股）；`AGENT_WRITER.md` 扩至 13 条（3 组互斥 + 同款 2 条去八股）；补齐旧默认自动平滑升级与单槽「恢复默认」。
  2. **三板块方案快照**：新增 `src/prompt-presets.ts` 与 `/api/prompt-presets*`（存于 `~/.liyuan/agent/prompt-presets/`），支持前端模式栏下方「初始化 / 预设 / 保存」与 `project_control` 进程内调用。
  3. **蓝灯 32k 安全阀 + 通用 Agent 隔离**：`WorkspaceMeta.constantLoreMode`（默认 `auto` ≤ 32k 直注、超限整条转精确路径索引，Stage 2 自动去重、去 YAML 头与宏展开）；扮演模式未调 `stage_perform` 的工程/查档杂活轮与 `stage_perform` 全失败回退均不污染 `story/`、不触发场记；无工作区独立会话过滤带 `guard` 推演技能。
  4. **实弹验收与全仓 Review**：完成权谋测试卡新三板块实弹验收与全仓 P0–P3 架构 Review 清零。

---

## 六、2026-12-27 中转零溢出、节点 2 条目化、旁路前端补全与人设对齐收口（`356af0b`）

1. **中转常驻 `tool-desc` 保全与四协议零溢出修复**（`src/stage/provider-relay.ts`、`src/stage/provider-relay-stream.ts`、`src/kernel/relay.ts`、`src/stage/{engine,chapter-writer}.ts`）：
   - 主循环与执笔双端统一保持常驻 `tool-desc` 打包与 `toolOutputMode`（避免先发纯文本撞上游 400 `prohibited_content` 伤号）；
   - 四协议打包落地分级预算与防溢出兜底（超限不再把历史回吐为明文消息），补齐首次软拒答 `deliver-reinforce` 级联自愈，并在 `[stage-relay:main|composer|side]` 告警日志与 `details.relayRecoveries` 留痕。
2. **延时守卫双独立 Two-Try 闸门与正文协议块剥离**（`src/kernel/plugins/novel-delay-guard.ts`、`src/stage/chapter-writer.ts`）：
   - 将单一 `nudgedThisTurn` 拆分为 `nudgedSkillThisTurn` + `nudgedNoteThisTurn` 两个独立闸门（补读缺失技能后不会顺手绕过 `memory/` 笔记检查），写作与扮演 1:1 拉平（短指令无显式跳过时双模式均要求本轮在 `memory/` 落盘推演笔记，不再因单次 `read` 或 120 字前置说明放行），并移除易诱导跳过准备的二次放行暗示文案；
   - 新增 `stripNarrativeProtocolBlocks()`，对 `greetings/*.md` 与 `story/*.md` 尾部的 `<tableEdit>`/`<UpdateVariable>` 仅剥离协议块而完整保留正文（`lore/` 仍维持整条过滤）。
3. **节点 2 统一条目级编辑与守卫文档独占**（`src/prompt-entries.ts`、`src/stage/{materials,skill-store}.ts`、`server/rest.ts`、`web/src/components/PresetPanel.tsx`）：
   - `parsePromptEntries` 扩展 `maxLevel?: number` 与围栏代码块感知，新增 `renderSkillBodyForModel(body)`；`readStageSkill` 自动按启用条目过滤 `SKILL.md`；
   - `GET /api/stage-skills` 补返 `enabledChars` 与 `hasBuiltinDefault`，`POST /api/stage-skills` 支持 `{ reset: true }` 恢复随仓默认正本（保留停用态）；前端节点 2 严格仅展示带 `guard`（`rp-beat`/`new-story`）的推演文档，支持按 `##` 分条展开、逐条开关/编辑/增删与 > 5,500 字有效预算预警（非守卫技能归「管理全部技能」）。
4. **旁路角色卡前端补全（`cardFrontSidecar`）**（`src/stage/card-front-addon.ts`、`src/types.ts`、`src/stage/{materials,engine}.ts`、`server/{rest,wire,main}.ts`、`web/src/{App.tsx,components/SettingsPanel.tsx}`、`test/card-front-addon.test.ts`）：
   - 新增默认开启的 `cardFrontSidecar` 选项（可在引擎设置关闭）；扮演收笔后后台尾链（紧接 `#scribe`）检测正文是否遗漏卡自带块级显示正则（`ui/`）；
   - 纯 MVU 占位标签走零 LLM 静态捷径直接产出，其余调用旁路模型结合卡开场范例补全并经 `verifyFrontAddon` 正则核验与外层围栏剥离；产物以独立 `rp-front-addon` 条目落树并带叶节点守卫，**绝不写入 `story/*.md` 或送模上下文**，开皮肤时投影至消息气泡与故事阅读器、关皮肤自动隐藏、`exportStory` 永远只导出纯净正文。
5. **用户人设所见即所得与 3 处同步 Bug 修复**（`src/personas.ts`、`src/stage/{materials,agent,chapter-writer,engine}.ts`、`server/rest.ts`、`test/constant-lore-and-persona.test.ts`）：
   - `loadStageMaterials` 直接以 `.liyuan-personas.json` 为权威真源按「`ws.meta` 显式覆盖 → 工作区/卡锁定 → 全局激活人设 `current` → `config` 兜底」解析，消除 `liyuan.config.json` 镜像陈旧漂移；
   - 写作与扮演双模式双阶段均实现**所见即所得**：只要当前生效人设正文非空即注入（写作作「主角角色设定」注入双阶段，空人设不注入；扮演保留空人设兜底头）；`/api/personas*` 选择/更新/删除自动清过期 `ws.meta` 覆盖且首建即投影生效。
6. **验证与真机基线**：`node --test test/*.test.ts` **982 / 982 通过**、`web` `tsc --noEmit` & `web:build` 0 错误、`i18n-check` 0 错误；同步部署至远程测试主机实机（并配置防火墙白名单，外部 HTTP 200 验证通过）。

---

## 七、2026-12-29 至 2026-12-30 共享视角与执笔通道加固收口

1. **已停用世界书全链路隔离（`isLoreFileDisabled`）**：`src/workspace-lore.ts` 新增统一判据（兼检条目 frontmatter 与目录 `book.json` 的 `enabled: false`）；`src/stage/shared-view.ts`（自动共享主循环 `read`）与 `src/stage/chapter-writer.ts`（显式 `include_files`）双层硬过滤已停用世界书，杜绝已关闭条目穿透进入 `stage_perform` / `story_compose`；`src/kernel/native-tools.ts` 对原生 `read` 返回的已停用世界书顶置醒目停用提示，避免主循环误执行停用禁令。
2. **网关尾错纯文本采信与中止精准溯源**：`src/stage/chapter-writer.ts` 新增 `isBenignRequiredToolError`，对 `toolOutputMode="on"` 场景下流式已产出完整纯文本正文但网关尾包抛 `Upstream did not return required tool call` 的情况直接单跳采信，避免重复生成两遍；`StageEngine.abort(reason)` 全链路留痕 `abortReason`，且 `stage_perform` 吐正文前中止绝不把主循环幕后备忘落盘为正式回复或触发虚假删除提交。
3. **验证基线更新（2026-12-30）**：`npm run typecheck`（根 + `web`）0 错误、`node scripts/i18n-check.mjs`（73 文件 / 2,821 条）0 错误、`node --test test/*.test.ts` **1,012 / 1,012 全通过**，远程测试主机实机同步并完成扮演全链路验活。
