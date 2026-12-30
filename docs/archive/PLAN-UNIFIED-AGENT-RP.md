# PLAN-UNIFIED-AGENT-RP — 彻底废除旧扮演引擎，统一为单一 Agent 双模式架构

> **状态**：已落地（提交 `079b7be`），后续共享视角、双端破限一致与 CLI 底座 1:1 拉平已由 [docs/PLAN-SHARED-VIEW-COMPOSER.md](./PLAN-SHARED-VIEW-COMPOSER.md) 接棒收口（2026-12-26）  
> **核心原则**：不再在旧单模型扮演引擎（`rp-stage` / 稿纸状态机 / 只读沙箱墙 / 失忆导演循环）上修修补补。**先删干净，再以写作模式（`agent` + `story_compose`）为唯一蓝本合并为同一个 Agent 的两个模式（`mode: "agent" | "roleplay"`）**。

---

## 一、目标架构：同一个 Agent 的两个模式

写作（`agent`）与扮演（`roleplay`）共享**同一套主循环、同一套沙箱与完整工具集、同一套连续工作记忆、同一套跨轮防偷懒守卫、同一套纯净脱壳子代理内核**。

**全系统只保留 3 处模式差异**：

| 维度 | 写作模式（`agent`） | 扮演模式（`roleplay`） |
| --- | --- | --- |
| **1. 提示词与技能** | `AGENT_APPEND_SYSTEM.md` + 写作技能（`scene-character-analysis` 等） | `APPEND_SYSTEM.md` + 扮演技能（`rp-scene-analysis` 等）——仅写工程工作流，**零文学套路禁令、零“交回玩家”说教** |
| **2. 预设与独立创作模型槽** | `preset/agent/` + 可选 `writerModel` | `preset/roleplay/` + 可选 `actorModel` |
| **3. 产出落点与前端表现** | 子代理 `story_compose` 写盘 `story/NNN-章名.md`；左侧讨论区展示步骤与简短汇报，右侧 `<StoryPane />` 看正文 | 子代理 `stage_perform` 实时流式推送正文并同步归档 `story/NNN-*.md`；单栏标准 Agent 形态——先实时执行步骤，完成后全部自动折叠进 `<ProcessGroupFold>`，折叠区下方直接展示纯净正文 |

**其余全部 100% 共享同一套实现**：
- **废除扮演只读限制**：扮演与写作使用完全一致的 V3 工作区沙箱与原生/业务工具能力（读/写/改/搜/`json_query`/`bash`/`ask`/`update_plan`/`memory_search`/`world_state_*`/`skill_read`/`mcp__*` 等）。
- **主循环稳健采样隔离**：主循环永远不吃激进预设采样参数，预设 `samplers` 专属纯净子代理。
- **主循环连续工作记忆**：扮演主循环直接走写作同款 `agentHistory(branch)` + 冻结状态块（`【前情提要】`/`【世界状态】`/`【登场名录】`/`【正文目录】`），跨轮记住已读技能与查档记录，不再每拍失忆、也不再把戏内正文伪装成主 Agent 自己的 `assistant` 发言。
- **统一纯净子代理内核**：`story_compose` 与 `stage_perform` 共用同一套冷热消息结构、剥离策略、中转防拦截包装与流式超时循环：
  - `systemPrompt`：极简纯创作者身份 + 当前模式预设 + 轻量 `profile` + 玩家信息（**双端统一剥离 50KB 级 `cardAgents` 百科与成片 `constantLore`**，大档案统一留给主 Agent 查证筛选）；
  - `Msg 1 (user)`：**冷背景**（前情提要 + 世界状态 + 活跃面板/名录 + 主 Agent 点菜传入的 `lore/` 设定文件）；
  - `中间交替轮`：**最近 N 篇 `story/*.md` 纯净前文**（自动剥离旧卡 `<descriptive_analysis>` / `<normal_status>` / `<special_status>` / `<plot>` 等机械壳；若扮演首拍尚无 `story/*.md` 则回退开场白）；
  - `末尾 user`：**极简热区**（玩家本拍输入 / 目标章信息 → 水下推演笔记 → 参考原文 `style_files`/`references/*` → 临笔基本功 `prose-craft` 等 → 简令）。

---

## 二、分步执行清单（先删后建）

### Step 1：彻底删除旧扮演模式代码（Clean Slate Delete）
1. 删除旧扮演核心文件：
   - `src/kernel/plugins/rp-stage.ts`（旧单模型稿纸/预览/封笔状态机）
   - `src/kernel/plugins/rp-delay-guard.ts` 与 `test/rp-delay-guard.test.ts`（并入统一守卫）
   - `src/stage/stage-actor.ts` 与 `test/stage-actor.test.ts`（不修补，彻底合并进统一子代理内核）
2. 从 `src/sandbox.ts` 彻底删除 `roleplayReadOnly` 与 `roleplayDirectorMemoryWrite` 分支及只读限制逻辑（扮演与写作共用完全一致的沙箱）。
3. 从 `src/types.ts`、`server/rest.ts`、`server/main.ts`、`server/cli-commands.ts`、`server/inprocess-api.ts`、`web/src/api.ts` 删除旧回退开关 `rpDirectorMode`（保留 `rpDelayGuard` / `novelDelayGuard`、`actorModel` / `writerModel`）。
4. 从 `src/stage/engine.ts` 彻底删除整个旧 `else` 扮演独立分支（`rpTools`/`rpNames`/`rpReadNative`/`rpStage`/`rpDirectorActive`/`past.slice(-10)`/`mergeFinalText` 稿纸拼装/`#executeTool` 旧扮演执行器等），仅保留旧历史 `.jsonl` 只读兼容（`draft-projection.ts` / `rebuildHistory` / swipe / worldline / `#scribe`）。

### Step 2：泛化 `chapter-writer.ts` 为双模式统一纯净子代理内核
1. 以 [src/stage/chapter-writer.ts](../../src/stage/chapter-writer.ts) 为蓝本，抽出/泛化统一引擎，同时导出：
   - 写作入口：`STORY_COMPOSE_TOOL` + `runChapterWriter`（落盘 `story/NNN-章名.md`，保持全部现有参数与行为不变，同时**统一剥离 `cardAgents` 百科与成片 `constantLore`**，按需点菜 `lore/`，并支持全局 `prose-craft` 自动兜底挂载）；
   - 扮演入口：`STAGE_PERFORM_TOOL` + `runStagePerform`（100% 共用同一套 `buildCleanComposerPrompt` 冷热排布、同一套 `executeComposerStream` 中转/重试/超时流循环、同一套 `readWriterIncludeFiles` / `parseWriterSkillSpec` / `prose-craft` 加载，只多出实时 `onTextDelta` / `onThinkingDelta` / `onStreamReset` 透传、开场白回退与中止半拍保留）。
2. 统一中转参数口径：双模式子代理均走一致的 `createKernelRelayTransport` 与独立 `samplers`（仅子代理消费各自模式的预设 `samplers`，主循环固定稳健无激进温度）。

### Step 3：合并 `StageEngine.#turn` 为单一 Agent 主循环 + 统一守卫
1. [src/stage/agent.ts](../../src/stage/agent.ts) 的 `agentSystemPrompt` 增加 `mode?: "agent" | "roleplay"` 参数：
   - `mode === "agent"` 读 `AGENT_APPEND_SYSTEM.md` + 写作预设；
   - `mode === "roleplay"` 读 `APPEND_SYSTEM.md` + 扮演说明（主循环不吃扮演预设的文风/格式模板，留给子代理独享）。
2. [src/stage/engine.ts](../../src/stage/engine.ts) 合并为**唯一一条** `runLiyuanKernelTurn` 主循环：
   - 统一底座 `SYSTEM.md` + `agentSystemPrompt`；
   - 统一完整工具集与沙箱（扮演同样拥有完整读写/`json_query`/`bash`/`ask`/`update_plan`/`memory_search`/`world_state_*`/`skill_read`/`mcp__*`，写作挂 `story_compose`，扮演挂 `stage_perform`）；
   - 统一 `deriveHistory`：双方都走 `agentHistory(branch)` + `prependToLastUser(h, frozenStateBlock)`（在 [src/conversation-mode.ts](../../src/conversation-mode.ts) 为 `stage_perform` 的最终展示气泡标 `liyuanComposedReply: true`，让 `authoringHistory` 回放主 Agent 自己的 `toolCall/toolResult` 工作记忆而不被正文反灌）；
   - 统一 `novel-delay-guard.ts`（扩展支持 `mode: "writing" | "roleplay"`，共用 `extractActiveLoadedSkillsFromBranch` 跨轮记住已读 skill，消除扮演每拍重读 `rp-scene-analysis`）；
   - 扮演调 `stage_perform` 成功时：`concludesTurn: true` 立即收束主循环，生成含完整步骤折叠时间线 + 纯净正文的 assistant 消息（支持 `swipe` / 世界线 / `story/*.md` 落盘 / 异步 `#scribe`）；若用户发的是非演出的常规任务/问答（未调 `stage_perform`），则直接照常展示主 Agent 回复。

### Step 4：清理模式提示词与技能里的套路化说教
1. 重写 [assets/APPEND_SYSTEM.md](../../assets/APPEND_SYSTEM.md) & [assets/APPEND_SYSTEM.en.md](../../assets/APPEND_SYSTEM.en.md)（同步 [src/paths.ts](../../src/paths.ts) 迁移集）：直接镜像 `AGENT_APPEND_SYSTEM.md` 的极简工程底盘，只讲工作流程与工具分工，**彻底删除「演完把局势交回玩家」「只许写 250–500 字」「禁写什么/必须怎样」等干预创作的套路化措辞**。
2. 同步精简 [assets/skills/rp-scene-analysis/SKILL.md](../../assets/skills/rp-scene-analysis/SKILL.md)（及 `skills/`），只保留人物意图/认知边界/动机推演启发，去掉套路化收尾规定。
3. 核查前端 [Messages.tsx](../../web/src/components/Messages.tsx) 与 [timeline.ts](../../web/src/timeline.ts)，确认扮演模式下主 Agent 思考与工具步骤实时展示并在完稿后全部折叠进 `<ProcessGroupFold>`，正文干净展现在下方。

### Step 5：全量验证 & 《权谋测试卡》同模型双模式实弹验真
1. 重写/更新单测（[test/chapter-writer.test.ts](../../test/chapter-writer.test.ts)、[test/novel-delay-guard.test.ts](../../test/novel-delay-guard.test.ts)、[test/stage-engine.test.ts](../../test/stage-engine.test.ts)、[test/sandbox.test.ts](../../test/sandbox.test.ts)、[test/seed-prompts.test.ts](../../test/seed-prompts.test.ts) 等），跑通全套 `node --test test/*.test.ts`、`npm --prefix web run typecheck`、`npm --prefix web run build`、`node scripts/i18n-check.mjs --list`。
2. 独立临时端口 Edge 亮/暗双主题截图验收（扮演模式折叠步骤 + 正文显示）。
3. **《权谋测试卡 Ver1.7》同模型同条件双模式实弹对照**：用同一个模型分别跑写作模式与扮演模式，直接对比正文质量与纯净度。
