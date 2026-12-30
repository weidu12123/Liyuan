# V3 Agentic RP 提示词、纯文件化世界书、面板体系与异步场记执行方案

> **状态**：**Phase A–F 已全部落地并通过全量 Review 修复与 916/916 验证**（2026-12-14 落地，2026-12-15 完成三循环内核统一，详见 [PLAN-LIYUAN-KERNEL.md](./PLAN-LIYUAN-KERNEL.md) §十一）。
> **前置基础**：[PLAN-CARD-WORKSPACE-V3.md](./PLAN-CARD-WORKSPACE-V3.md)（已完成工作区明文目录、双资源库、统一文件浏览器与旧数据迁移）。
> **核心定调（2026-12-14 用户拍板）**：
> 1. **不迁就 `thinking=off`**：梨园专为 Agentic RP（带工具循环）设计，全面 Coding Agent 化，让前缀缓存极度稳定、大幅提速。
> 2. **预设仍保留分流进入工作区 `APPEND_SYSTEM.md` & `AGENTS.md`**（保留 9/12 甲乙实验已验证的「材料位零对抗」与明文逐条可开关）；但 **`AGENTS.md` 彻底解绑角色卡投影与世界书镜像**，与工作区 `profile/*.md`、蓝灯 `lore/**/*.md` 改为**并列叠加**而非顶替覆盖。
> 3. **世界书彻底 Coding Agent 化**：蓝灯进 `system`（吃前缀缓存）；绿灯彻底取消酒馆式关键词扫描与黑盒 `lorebook_search`，改为扮演主模型用**严格只读的原生文件工具**（`ls`/`find`/`grep`/`read`）在 Harness 循环里自然翻阅 `lore/` 与 `memory/`。
> 4. **面板体系收口（推荐方案）**：自定义面板模板文件化落入 `<ws>/panels/<name>.{html,svg,md}`（数据 `panelData` 留分支状态保证回退）；世界状态与登场名录合并为统一「局内状态」侧栏（含 MVU 可视化编辑），世界线回归对话/会话控制区；场记改为正文交付后异步后台执行。
> 5. **顺带根治首启真机暴露的性能/迁移痛点与前端高频交互缺陷**。

---

## 一、代码深度审计发现的关键暗雷清单（动手前必防）

本次只读全盘审计定位出 **9 颗真坑**，本方案全部精准排雷：

| # | 位置 | 真实问题 | 处置方案 |
|---|---|---|---|
| 1 | `server/rest.ts:1523,1532,1695,1725,4545,4577,4623,4652,4666` | V3 设 `config.card = "cards/<wsId>"`（目录），10 处 `dirname(resolvePath(cwd, config.card))` 错误落到父目录 `cards/`，`loadCardFile` 对目录报 `EISDIR` | 抽统一辅助 `resolveActiveCardContext(cwd, config)`，V3 返回 `{ ws, cardDir: ws.dir, card }` |
| 2 | `src/stage/engine.ts:890-891, 1094-1096` + `src/stage/assemble.ts:319-321` | V3 中 `chatDirOfSessionDir` 与 `cardDirForRules` 均为 `ws.dir`，导致 `<ws>/APPEND_SYSTEM.md` 同时装入 `userRules.card` 和 `userRules.chat`，**每拍双倍注入** | 当 `isV3WorkspaceDir(chatDir)` 或 `chatDir === cardDir` 时跳过 `chatAppend` |
| 3 | `src/stage/assemble.ts:326,353,407,560` + 已迁移旧工作区 `AGENTS.md` | 现有逻辑只要 `AGENTS.md` 非空就**整段顶替**卡设定与蓝灯；而改成叠加后，已从旧 V2 迁移过来的工作区若 `AGENTS.md` 里还残留旧投影/世界书镜像，会变成**双倍卡设定** | 改为并列叠加的同时，加一次性幂等清洗函数剥离旧投影段与 `（世界书·…）` 镜像（仅保留 `（预设）` 与用户手写条目） |
| 4 | `server/main.ts:2169-2189, 2219-2268` + `materials.ts:256,291` | Phase 4 在 V3 跳过了 `softRefreshConfig` / `switchWorkspace` 的 `presetSyncChain`；且 `ws.meta.preset` 与全局 `config.preset` 存在切卡串预设风险 | 恢复 V3 非阻塞 `syncPresetNow()`；明确预设归属优先级并在 `selectPresetFile` 同步处理 |
| 5 | `src/sandbox.ts:136-169, 201-212, 396, 446-461, 492` + `engine.ts:1245,1256,2158` | 扮演主模型当前复用原生读工具存在 **6 处安全/功能漏洞**：① `backendControl=false` 会误删 `rpReadNative`；② `.liyuan/**` 只拦写不拦读；③ `turboMode` 绕过一切保护；④ `readRoots`/`grants.dirs`/`ask` 越界或弹窗；⑤ `ROOT_REL_PREFIXES` 把 `read("skills/...")` 重定向到仓库根而非工作区；⑥ `filterSandboxToolContent` 未传扮演严格 scope | 新增 `roleplayReadOnly: true` 严格只读沙箱模式，独立于 `backendControl` 与 `turboMode`，相对路径恒锚定 `wsDir`，读硬禁 `.liyuan/**`、白名单限工作区可见文档，越界直拒不弹窗 |
| 6 | `src/stage/engine.ts:1588-1623, 2437-2483` + `server/main.ts:1313,2219,2403,4627-4911,5577` | 场记异步化后存在 6 类并发竞态：`#abort` 信号提前置空、`storeSave`/`#compact` 推进 `leafId` 导致 `runScribeTurn` 永远判 `stale`、`#pendingPanelData` 跨拍串脏、`engine.ts:2474` 兜底写盘缺 `leafBefore` 守卫、切换会话后写坏旧 `SessionManager`、`shutdown()` 提前退出丢账 | 独立后台 `#pendingScribe` 串行尾链（含专属 `AbortController`、串行 `storeSave`/`#compact`、三重 `sm/sessionId/leafId` 守卫、全树变更入口统一 `await waitForScribe()`） |
| 7 | `.liyuan/extensions/roleplay.ts:1259-1266` + `server/workspace-watcher.ts:88` + `src/workspace.ts:267` | 旧 `session_tree` 回退会把 `panelsFile` 清空覆盖；Linux 监听跳过尚未创建的 `panels/`；`workspaceContentStamp` 扫进 `panels/` 会误冲 `materialsCache` | V3 模板在 `<ws>/panels/` 持久化不受回退清空（数值由 `rp-state.panelData` 精准回溯）；`workspaceContentStamp` 排除 `panels/`；`WorkspaceWatcher` 懒挂载与增量广播 |
| 8 | `server/rest-workspace.ts:142-191` + `src/workspace.ts:193-222` + `src/migrate-v3.ts:458-742` | 63 张原包 PNG 每次请求**同步读两遍**零缓存；302 个工作区每次扫 600+ JSON；迁移全程静默无进度且把 94 个 0 会话空子项目也拆成了工作区 | 落 `mtime+size` 缓存与单次解析、O(N) 索引；迁移流式输出实时进度并跳过无会话空子项目膨胀 |
| 9 | `web/src/components/PresetPanel.tsx`, `FileExplorerSidebar.tsx`, `FileViewerCenter.tsx`, `WorldlinePanel.tsx`, `App.tsx` | `.svg` 走只读 `ImageViewer` 无法编辑 `panels/*.svg`；点左栏文件夹劫持中栏对话；HTML/JS 编辑器未保脏稿被 `agentTick` 覆盖；`PresetPanel` 双实例双倍请求与 `保存 *` 卡死；`WorldlinePanel` 切会话不刷新 | 在 Phase F 随面板收口一次性根治 |

---

## 二、目标架构总览（最终形态）

### 2.1 上下文装配分层（字节稳定前缀 + 极简动态尾块）

```
[System Prompt — 会话内字节稳定，100% 吃 KV Cache]
  1. 底座：SYSTEM.md（引擎定位） + 模式 APPEND_SYSTEM.md（已瘦身，删掉长篇说教）
  2. 工作区强约束：<ws>/APPEND_SYSTEM.md（预设身份/破限（预设）+ 用户局部强约束）  ← 仅注一次！
  3. 角色卡本体：直读 <ws>/profile/*.md（description / personality / scenario / mes_example / system_prompt）
  4. 用户扮演身份：config.userName + userPersona
  5. 蓝灯世界书：直读 <ws>/lore/**/*.md（enabled && constant，按 order 排序）
  6. 预设写作规则 & 项目守则：<ws>/AGENTS.md（预设写作规则（预设）+ 用户手写守则） ← 并列叠加，永不覆盖 3/5！
  7. 工作区目录导览（轻量只读地图）+ <ws>/memory/MEMORY.md 总索引 + 已连接 MCP 列表 + 精简消息流约定

[History — 定稿正文，零工具过程噪音]

[末端动态注入 — 每拍精简，告别大块噪音]
  1. 【世界状态】：时空 / 在场人物 / 物品 / 剧情线 / 活跃面板数据摘要（随分支精确回退）
  2. 【活跃面板】：仅面板名 + 变量数据摘要（无模板 HTML 灌水；非数据型短面板走极简索引）
  3. 【卡作者末端指令】：直读 <ws>/profile/post_history.md（永远生效，不被 AGENTS.md 吞掉）
  4. 【导演备注】：仅当本拍用户有戏外指示时出现
  ✕ 彻底移除（V3 扮演模式）：【相关设定】、【设定集索引】、每轮自动【剧情记忆】灌入、每拍全量【登场名录】灌入
```

### 2.2 工具权限矩阵（三角色统一工作区心智模型）

| 角色 | 工作区可见文件（`profile/`, `lore/`, `memory/`, `greetings/`, `panels/`, `AGENTS.md`, `APPEND_SYSTEM.md`, `skills/`） | `ui/`, `scripts/`, `card.json`, `cover.png` | `.liyuan/**` | 共享库 `assets/*` | 专用工具 |
|---|---|---|---|---|---|
| **扮演主模型（RP）** | **严格只读**（原生 `ls`/`find`/`grep`/`read`，零弹窗越界直拒） | 默认只读禁止（或仅允许查资料目录，防剧情模型分心读前端源码） | **读写全禁** | **读写全禁** | `draft_*`、`previous_draft_*`、`ask`、`panel_write/close`、`world_state_get`、`memory_search`（仅按需模糊回忆）、`skill_read`、`mcp__*`；**下线 `lorebook_search`/`lorebook_list`/`lorebook_read`** |
| **旁路助手（`@助手`）** | **完全读写** | **完全读写** | **读写全禁**（附实时只读状态视图工具/接口） | 只读 | 原生 7 工具 + V3 精简卡工具（`card_overview`/`card_check`/`card_preview`/`card_create`/`card_list`）+ `world_state_update` |
| **写作/协作 Agent** | **完全读写**（含 `story/`） | **完全读写** | **读写全禁** | 只读 | 原生 7 工具 + V3 精简卡工具 + `screenshot` + `ask` |

---

## 三、分阶段详细执行计划（Phase A → F）

### Phase A：预设管线修复、`AGENTS.md` 叠加语义与双倍注入修补

**目标**：让预设的「导入 → 拨开关 → 声明/处理 → 分流落进工作区 `APPEND_SYSTEM.md` & `AGENTS.md`」在 V3 工作区下 100% 正常工作，彻底解绑卡投影与世界书镜像，并修掉 `APPEND_SYSTEM.md` 双倍注入和 `AGENTS.md` 覆盖卡内容的暗雷。

1. **统一 V3 卡/工作区上下文解析（`server/rest.ts`）**
   - 新增内部辅助 `resolveActiveCardContext(cwd, config)`：优先 `resolveWorkspace(cwd, config.workspace || config.card)` → `{ isV3: true, ws, cardDir: ws.dir, card: readWorkspaceCardData(ws.dir).card }`；否则回落旧路径 `dirname(resolvePath(cwd, config.card))` + `loadCardFile`。
   - 替换以下全部错误 `dirname(resolvePath(cwd, config.card))` 与 `loadCardFile` 调用点：
     - `syncPresetTranslation`（`server/rest.ts:1516-1653`）：V3 下 `cardDir = ws.dir`、`agentsBase = ""`（**绝不调 `projectCardToAgents`**），只把 `（预设）` 条目合并进 `<ws>/APPEND_SYSTEM.md` 和 `<ws>/AGENTS.md`，转译报告落 `<ws>/.liyuan/转译报告-*.md`。
     - `syncLorebookMirror`（`server/rest.ts:1693-1716`）：V3 下直接返回 `{ state: "none", entries: 0 }`（彻底停止世界书镜像）。
     - `syncBackFromCardPrompts`（`server/rest.ts:1725-1927`）：使用 `resolveActiveCardContext`；V3 下跳过 `projectCardToAgents` 回退与 `L1877-1927` 的 `disabledLore` 世界书反向同步，仅保留 `（预设）` 条目启停反向同步到声明留档。
     - `GET/PUT /api/rules`（`server/rest.ts:4543-4588`）、`GET/PUT/DELETE /api/card-agents`（`server/rest.ts:4621-4671`）：全部改走 `resolveActiveCardContext`；V3 下 `GET /api/card-agents` 返回 `{ exists, content, path, isV3: true, projection: "" }`（不再计算卡投影）。
     - `server/rest-workspace.ts`：`PUT /api/fs/file` 在 `scope.kind === "workspace"` 且写入 `AGENTS.md` 或 `APPEND_SYSTEM.md` 时，触发 `syncBackFromCardPrompts` 保持与提示词面板一致。
2. **恢复 V3 预设同步链路与统一 `ws.meta.preset`（`server/main.ts`、`server/rest.ts`）**
   - `server/main.ts:2169-2189`（`softRefreshConfig`）：V3 分支当 `opts?.syncPreset !== false` 时，异步调度 `void syncPresetNow(opts?.reprocessPreset === true)`（非阻塞，走既有串行 `presetSyncChain`），确保装载/卸载/拨开关/保存/还原/启动均自动分流预设。
   - `server/main.ts:2219-2268`（`switchWorkspace`）：写完 `liyuan.config.json` 后触发 `void syncPresetNow()`；切到 `ws.meta.preset === undefined` 的工作区时，不把上一个工作区的专属 `preset` 污染进全局 `config.preset`（保留全局默认预设语义，或当 `selectPresetFile` 切换预设时若当前工作区曾有旧 `ws.meta.preset` 覆盖则同步清除/更新）。
3. **`AGENTS.md` 改为严格并列叠加 + 历史迁移工作区幂等清洗（`src/stage/assemble.ts`、`src/stage/engine.ts`、`src/workspace-codec.ts`）**
   - `src/stage/engine.ts:890-891, 1094-1096`：当 `isV3WorkspaceDir(chatDir)` 或 `chatDir === chatCardDir` 时，**不再重复读取 `chatAppend`**（彻底消除 `APPEND_SYSTEM.md` 双倍注入）。
   - `src/stage/assemble.ts:310-412, 560-562`：新增 `additiveCardAgents?: boolean`（V3 工作区传 `true`）：
     - 为 `true` 时：**始终输出** `profile/*.md` 角色卡主体（`329-340`）、蓝灯 `constantLore`（`353-358`）、`card.systemPrompt`（`407-409`）、末端 `card.postHistoryInstructions`（`560-562`）；再把非空的 `agentsText` 作为独立叠加段（材料位）拼入 `system`。
     - 保留 `additiveCardAgents = false` 兼容既有单测与未迁移旧单文件卡。
   - **已迁移工作区 `AGENTS.md` 自动去重清洗**（新增纯函数 `stripLegacyProjectionFromV3Agents(text)` 挂在 `migrate-v3.ts` 升级步或 `syncPresetTranslation` 首次触达时）：若 V3 工作区的 `AGENTS.md` 仍包含旧版 `projectCardToAgents` 生成的 `# 你扮演的角色：` / `# 世界设定（常驻事实）` 及 `（世界书·…）` 镜像条目，将其安全剥离（原文件先留一份到 `.liyuan/legacy-agents-backup.md`），完整保留全部 `（预设）` 条目与用户自写内容，确保零重复注入、零丢失用户自写规则。

**Phase A 验收标准**：
- 新增单测覆盖：① V3 装载/拨开关/卸载预设仅写 `<ws>/APPEND_SYSTEM.md` & `<ws>/AGENTS.md`（不碰 `cards/` 父目录、不生成卡投影与世界书镜像）；② V3 系统提示词中 `APPEND_SYSTEM.md` 仅出现 1 次；③ `profile/*.md`、蓝灯 `lore/*.md` 与 `AGENTS.md` 三者并列生效且修改 `profile/description.md` 立刻穿透生效；④ 旧迁移工作区 `AGENTS.md` 清洗幂等且保留用户自写段与 `（预设）` 段。

---

### Phase B：彻底 Coding Agent 化（扮演只读原生文件工具 + 摘除绿灯扫描与说教）

**目标**：让扮演主模型像 Coding Agent 一样，靠严格只读原生文件工具（`ls`/`find`/`grep`/`read`）与轻量工作区目录导览，在 Harness 循环里自然查阅 `lore/` 和 `memory/`。

1. **严格只读扮演沙箱（`src/sandbox.ts`、`src/stage/engine.ts`）**
   - 扩展 `SandboxScope`：`roleplayReadOnly?: boolean` + `visibleAllowDirs?: string[]`。
   - 当 `roleplayReadOnly === true` 时：
     - `sandboxScope(...)` 强制 `turboMode: false`、`readRoots: []`、`writeRoots: []`、忽略 `grants.dirs`；
     - `sandboxTarget(...)` 绕过 `ROOT_REL_PREFIXES` 对仓库根的重定向，**所有相对路径恒解析到 `scope.chatDir`（工作区根）**，修好 `skills/` 路径逃逸；
     - `sandboxVerdict(...)` 硬拒一切 `access !== "read"`，**对 `access === "read"` 也硬拒 `harnessManagedPath`（`.liyuan/**`）**，仅放行工作区可见资料路径（`lore/`、`memory/`、`profile/`、`greetings/`、`panels/`、`AGENTS.md`、`APPEND_SYSTEM.md`、`skills/`），其余一律返回 `{ kind: "deny" }`（绝不返回 `ask` 弹窗打断扮演）；
     - `filterSandboxResultText(...)` 同样在 `roleplayReadOnly` 下忽略 `turboMode`、过滤掉 `.liyuan/` 及非允许路径的条目；
     - `src/stage/engine.ts:1245, 1256`：`rpReadNative` 独立从 `session.getAllTools()` 筛 `NATIVE_TOOL_ACCESS[n] === "read"`，**不受 `config.backendControl === false` 影响**；
     - `src/stage/engine.ts:2158`：给 `filterSandboxToolContent` 传入同一份 `rpSandboxScope`；
     - `src/stage/context.ts:10`：将 `"read"`, `"grep"`, `"find"`, `"ls"` 加入重复工具输出去重白名单；
     - `src/stage/engine.ts:2130-2162`：在 `hooks.toolCall`/`hooks.toolResult` 记录原生只读调用到 `ws.lookups` 与 `ws.timeline`，避免刷新后工具记录消失。
2. **V3 扮演模式停用黑盒世界书检索与酒馆式被动灌料（`src/stage/engine.ts`、`src/tools/adapters/stage.ts`、`src/stage/assemble.ts`）**
   - V3 工作区扮演模式下：
     - 工具清单移除 `lorebook_search`、`lorebook_list`、`lorebook_read`（保留 `memory_search` 仅作为按需模糊语义检索工具，日常不自动注入）；
     - 跳过 `scanEntries` 绿灯关键词扫描（`engine.ts:1164-1184`）、跳过 `formatLoreIndex`（`1296`）、跳过 `passiveLore`（`1299`）；
     - 默认关闭每拍自动被动 `memoryRecall` 灌入（`engine.ts:1262`，不再白等 5 秒向量召回、不污染上下文，需要远古模糊回忆时模型自主调 `memory_search`）；
     - 取消每拍末尾全量 `【登场名录】` 文本灌入（`engine.ts:1288`），改由 `world_state_get` 或工作区状态只读镜像按需查阅。
   - **轻量字节稳定工作区导览（`src/stage/assemble.ts`）**：
     - 在 `system prompt` 中插入极简目录导览块（例如列出当前工作区 `lore/` 下的书名与条目数、`memory/`、`panels/`），静态稳定不破坏 KV Cache，让模型进场一眼知道工作区里有哪些资料可读。
3. **瘦身系统提示词与消息流约定（`assets/APPEND_SYSTEM.md`、`.en.md`、`AGENT_APPEND_SYSTEM.md`、`.en.md`、`src/stage/assemble.ts:387-405`）**
   - `assets/APPEND_SYSTEM.md` & `.en.md`：将第 27–33 行长篇「写之前先查」工具教程压缩为 2 句自然原则（世界设定与历史笔记在工作区 `lore/` 与 `memory/` 目录中，可用只读文件工具查阅；涉及具体设定或过往事实时先核实，不替作者杜撰）。
   - `assets/AGENT_APPEND_SYSTEM.md` & `.en.md`：同步去除第 19 行 `lorebook_search`/`lorebook_list` 引用，改为直接读 `lore/`。
   - `src/stage/assemble.ts:387-405`（`# 消息流约定`）：在 V3 模式下移除 `【相关设定】`、`【设定集索引】`、`【登场名录】`、`【剧情记忆】` 与 `lorebook_search` 说明，仅保留实际送模的块定义。
   - 更新 `assets/skills/card-authoring/references/liyuan-runtime.md` & `worldbook.md` 与 `src/i18n/en/*.ts`。

**Phase B 验收标准**：
- 沙箱安全单测全过：扮演主模型可以 `ls`/`find`/`grep`/`read` `<ws>/lore/**`、`<ws>/memory/**`、`<ws>/skills/**`，对 `edit`/`write`/`bash`、`.liyuan/**`、`assets/**`、仓库根代码均直接 `deny`（不触发 `ask`），即使 `turboMode=true` 或 `backendControl=false` 也严格生效；
- 装配单测验证 V3 扮演下零 `【相关设定】`/零 `【设定集索引】`/零 `lorebook_search`，system prompt 包含轻量工作区导览。

---

### Phase C：自定义面板文件化（`<ws>/panels/`）与分支状态分离

**目标**：自定义面板模板成为工作区真实可见文件 `<ws>/panels/<slug>.{html,svg,md}`，与文件浏览器、HTML/SVG 分屏编辑器打通；动态数据 `state.panelData` 留在分支快照保证回退精准；同时提供实时只读状态快照给 `@助手` / Agent。

1. **工作区面板文件存储层（`src/panels.ts`、`src/workspace-types.ts`）**
   - `src/workspace-types.ts` 新增 `WS_PANELS_DIR = "panels"` 与 `WS_PANELS_META_FILE = "panels.meta.json"`（位于 `.liyuan/state/panels.meta.json`，记录面板原始显示名 ↔ 安全文件名的双向映射、页签顺序与 `archived` 状态，彻底避免 Windows 非法字符与大小写冲突）。
   - `src/panels.ts` 新增 V3 工作区目录读写函数：`loadWorkspacePanels(wsDir)`、`writeWorkspacePanel(wsDir, input)`、`closeWorkspacePanel(wsDir, name)`：
     - 模板正文落盘 `<ws>/panels/<safeSlug>.{html,svg,md}`；
     - 同一面板切换 `kind` 时自动删旧扩展名文件避免双页签；
     - `closeWorkspacePanel` 标记归档并将文件移入 `<ws>/.liyuan/state/panels-archived/`（使 `<ws>/panels/` 保持清爽仅列活跃面板；同名重写自动恢复并报告 `reopened: true`）；
     - 首次读取 `<ws>/panels/` 若目录尚不存在且旧 `.liyuan/state/panels.json`（或活跃会话分支 `rp-panels`）非空，自动一次性懒迁移成明文文件，旧数据零丢失。
   - 保持 `panel_write` 的 `data` 参数继续走 `#pendingPanelData` → `WorldState.panelData`（随会话树 `rp-state` 精准回退）。
2. **解绑回退清空模板 + `WorkspaceWatcher` 集成（`.liyuan/extensions/roleplay.ts`、`server/workspace-watcher.ts`、`server/main.ts`、`src/workspace.ts`）**
   - `.liyuan/extensions/roleplay.ts:1259-1266`：当工作区为 V3 时，`session_tree` 切分支/回退**不再用 `rp-panels` 覆盖或清空磁盘模板**（仅通过 `rp-state` 回溯 `state.panelData` 数值）。
   - `src/workspace.ts:267-306`（`workspaceContentStamp`）：跳过顶层 `panels` 目录，避免用户或 Agent 编辑面板模板时误冲 `materialsCache` 和 MVU 缓存。
   - `server/workspace-watcher.ts`：加入 `WS_PANELS_DIR`（Linux 下检测根目录新出现 `panels/` 时自动热挂载 watcher），新增 `onPanelsChanged` 回调，在 `server/main.ts` 广播 `{ type: "panels", panels: currentPanels() }`。
   - `server/main.ts:3314-3333` & `2318-2370`：V3 工作区下 `loadPanels`/`writePanel`/`closePanel`/`importPanels`/`savePanel` 统一切到 `loadWorkspacePanels` / `writeWorkspacePanel` / `closeWorkspacePanel`。
   - **修复 Btw 写面板数据丢落账**：当 `@助手` 调 `panel_write({ data })` 时，立即通过宿主状态补丁把初始 `panelData` 并入当前分支 `rp-state`，不再死卡在 `#pendingPanelData` 里。
3. **送模面板摘要瘦身 & 实时状态镜像（`src/stage/engine.ts`、`src/panels.ts`）**
   - `engine.ts:1186-1193`：V3 下 `【活跃面板】` 只送极简名称列表 + `state.panelData` 结构化变量树，**绝不再把数万字 HTML/SVG 模板原文灌进每拍末尾**（模型想看模板源码直接 `read("panels/xxx.html")`）。
   - 在 `saveState` 写入分支最新状态时，同步在 `<ws>/.liyuan/state/live-view.json`（或通过只读工具 `world_state_get` 完整返回含 `mvu` 与 `panelData` 的 JSON）确保 `@助手` / 改卡 Agent 随时可查当前实时 MVU 变量名与数值。

**Phase C 验收标准**：
- 单测验证：写/改/换类型/归档/重开/懒迁移 `<ws>/panels/*.{html,svg,md}`；Windows 特殊字符面板名安全映射；编辑 `panels/` 不破坏 `workspaceContentStamp`；世界线回退保留模板文件同时精准回溯 `state.panelData`。

---

### Phase D：场记异步后台化与并发安全闭环

**目标**：正文收笔后立刻向用户交付并结束本拍，消除每拍末尾同步苦等场记的体感延迟；同时在并发/回退/切会话/关机下做到 100% 零串账、零丢账。

1. **独立后台尾链管理（`src/stage/engine.ts`）**
   - 新增私有状态：
     ```ts
     #pendingScribe: { promise: Promise<void>; abort: AbortController; sessionId: string } | null = null;
     ```
   - 公开生命周期方法：
     - `waitForScribe(timeoutMs?: number): Promise<void>`：等待当前后台场记自然落盘（支持可选超时）；
     - `cancelScribe(): Promise<void>`：中止并等待当前后台场记安全退出（用于 `rewind` / `drop` / `swipe` / `shutdown`）。
2. **安全启动与串行顺序（`src/stage/engine.ts:1588-1623, 2417-2485`）**
   - 正文写入会话树并 `sm.flush()` 后，立即快照并清空 `const panelDataSnap = { ...this.#pendingPanelData }; this.#pendingPanelData = {};`，捕获 `expectedSm = sm`、`expectedSessionId = sm.getSessionId()`、`leafBefore = sm.getLeafId()`、`pendingSaveSnap = this.#pendingSave; this.#pendingSave = null`。
   - 立即结束主拍（`#busy = false`、`#abort = null`、`ev.onTurnEnd(endInfo)`），让前端毫秒级解锁输入与展示正文！
   - 后台异步尾链顺序执行（独立 `scribeAbort`，**绝不复用 `#abort`**）：
     1. `#scribe(...)` 跑旁路模型（`sideText` 传 `scribeAbort.signal`）；
     2. 落盘前三重硬守卫：`this.#deps.getSession()?.sessionManager === expectedSm && expectedSm.getSessionId() === expectedSessionId && expectedSm.getLeafId() === leafBefore`（**同时补齐 `engine.ts:2474` `declared.length` 兜底写盘的同款三重守卫**）；
     3. 落完 `rp-state` + `saveState` 后，若 `pendingSaveSnap` 非空再紧接着执行 `storeSave`（保证存档点包含本拍状态且不提前推进 `leafId` 坑死场记）；
     4. 再判断是否需要 `#compact(...)`（同样排在场记之后，避免提前推进 `leafId`）；
     5. `saveState` 写入磁盘后由 `stateWatcher` 自动推送 `{ type: "state" }` 到前端无感刷新。
3. **全入口收敛守卫（`src/stage/engine.ts`、`server/main.ts`）**
   - **开拍前等待**：`#run`、`compactNow`、`rescribeNow`、`restoreDraft` 入口首先 `await this.waitForScribe()`，确保下一拍拿到的永远是上一拍记完账的最新状态。
   - **手改状态 / 切会话 / 切工作区前等待**：`restHost.applyStatePatch`、`switchWorkspace`、`switchToCard`、WS `open`/`new`/`chat_new_session`、CLI `/sessions` 先 `await stage.waitForScribe()`（避免覆盖或丢掉刚记完的一拍状态）。
   - **破坏性回退/重生成前取消并等待**：`regenerateSwipe`、`handleSwipe`、`/reroll`、`/rewind`、`/back`、`/drop`、`/editreply`、`/greeting`、`story_restore` 先 `await stage.cancelScribe()`，直接取消作废中的旧场记避免浪费 token。
   - **优雅停机**：`server/main.ts:5577` `shutdown()` 先 `await stage.waitForScribe(5000)` 再 `runtime.dispose()`。

**Phase D 验收标准**：
- 编写专门的并发测试 `test/async-scribe.test.ts`：验证① 正文交付早于慢场记返回；② 紧接发下一拍自动等完上一拍场记且状态无丢失；③ 场记进行中执行回退/切会话，旧场记被干净取消且绝不污染新分支；④ 携 `worldline_store` 与 `#compact` 时序不触发误判 `stale`；⑤ `panelData` 兜底写入严格遵守 `leafBefore` 守卫。

---

### Phase E：大规模工作区性能缓存与 V3 迁移器体验修复

**目标**：300+ 工作区、60+ PNG 原包下所有列表接口 <20ms 秒开；旧用户首次升级实时打印进度、不再把 0 会话空子项目拆出几十个垃圾工作区。

1. **`listCardArchives` 缓存与单次解析（`server/rest-workspace.ts:142-191`）**
   - 模块级 `Map<absPath, { sig: string; entry }>` 按 `${mtimeMs}:${size}:${sidecarMtimeMs}` 缓存解析结果；
   - Cache miss 时**只读盘并解析一次 `buf`**（直接复用 `normalizeCard(raw)`，彻底消除 `readCardRawBuffer` + `loadCardFile` 双重解析）；
   - 预建 `Map<sourceCardRel, LinkedWs[]>`，消除 O(N_archives × N_ws) 嵌套循环。
2. **`listWorkspaces` 缓存（`src/workspace.ts:193-222`）**
   - Per-workspace `meta` 与 `card` 解析结果按各自文件 `${mtimeMs}:${size}` 缓存（302 个目录零重复 `readFileSync` + `JSON.parse`）；
   - 列表级短缓存 + `invalidateWorkspaceListCache(cwd, wsDir?)` 在 `create/clone/rename/delete/switchWorkspace/session写入` 时精准失效，规避 Windows NTFS 追加写 `.jsonl` 不更新目录 `mtime` 的特性。
3. **`src/migrate-v3.ts` 体验与空子项目优化**
   - `migrateLegacyCardsToV3Workspaces` 新增可选 `onProgress?: (line: string) => void`（`server/main.ts` 直接传 `console.log` 实时流式打印：`[备份中…]`、`[12/61] 正在迁移「xxx」…`）；
   - 多子项目拆分策略优化：若一张旧卡下有多个子项目，**跳过没有任何 `.jsonl` 会话文件且没有自定义正文/记忆的空测试子项目**（仅在全卡所有子项目都为空时保留 1 个默认工作区），避免像实测中那样把 94 个空测试壳拆成垃圾工作区；
   - 对无卡文件的孤立空目录（如 `cards/<孤立空目录>`）记录清晰提示日志而非静默忽略。

**Phase E 验收标准**：
- 基准单测模拟 100 工作区 + 30 张 PNG 原包，二次调用 `listWorkspaces` 与 `listCardArchives` 均 < 20ms；
- 迁移单测验证 `onProgress` 实时回调触发、0 会话冗余空子项目被跳过而不丢任何有会话或有正文的子项目。

---

### Phase F：前端提示词瘦身、局内状态合并、世界线归位与高频 UX 缺陷修复

**目标**：彻底理顺前端提示词与面板心智，顺手消灭审计中定位出的高频交互 Bug。

1. **`PresetPanel.tsx` 瘦身与修 Bug**
   - 删除所有「卡投影 / `对照投影` / `投影` 徽标 / `（世界书·…）` 分组与徽标 / `确认删除（回到投影）`」残留代码；`AGENTS.md` 槽仅清晰展示 **`预设`** 与 **`自定义`** 两类条目，并更新文案。
   - 修复 4 处高频 Bug：
     - `saveToDisk()` 保存后刷新 `blockDetails[openFile]`，消灭 `保存 *` 卡死；
     - `PresetPanel` 订阅 `bumpWatchPanels()`，右侧 `PresetBlockEditorSubPane` 改文/拨开关后左侧列表即时同步；
     - 按 `section` 条件启用 `usePanelData`（`section="prompts"` 不拉 `/api/presets`；`section="library"` 不拉 `/api/rules` 和 `/api/card-agents`），消灭双挂载重复拉取；
     - `toggleLibraryBlock` 失败回滚 + unmount 清 timer；切条目前有未保存修改时提示确认。
2. **合并 `StatusPanel` + `RosterPanel` → 统一「局内状态」侧栏**
   - 将 `StatusPanel.tsx` 升级为带双 Tab 的「局内状态」面板（**`状态 & MVU`** ｜ **`登场名录`**）：
     - `状态 & MVU` Tab：保留原有时空/人物羁绊/物品/剧情线/标记编辑，新增可折叠 **`MVU 变量`** 区域（支持查看与通过 `PUT /api/state` `mvu_patch`/`mvu_delete` 编辑），修复人物 `心境` 清空后无法再添回的问题；
     - `登场名录` Tab：内嵌 `RosterPanel` 内容并修好 `busy` 锁定与清理 `merging` 状态；
   - `App.tsx` 中将 `status` 与 `roster` 收敛为单一 `PanelId: "status"`（标题 `局内状态`），清理 `StatusStrip.tsx:186-278` 93 行死代码。
3. **世界线归位对话控制区**
   - 从左侧 `wb-panels-folder` 移除「世界线」；
   - 在顶栏右侧（`对话目录` 旁）与左栏 `会话` 条标题行增加紧凑「世界线」入口按钮；
   - 将 `"worldline"` 放入 `FLOAT_PANELS`（在宽画布 `FloatWindow` 打开），修复切会话时 `WorldlinePanel` 不刷新/不自动居中的 Bug（`hello` 切会话时 bump worldline topic 并重置 `centeredOnceRef`），改原生非 passive `wheel` 监听消灭控制台警告。
4. **自定义面板文件联动 & `FileViewerCenter.tsx` 修复**
   - `ArtifactPanel` 顶栏新增「编辑源码」按钮 → 直接在 `FileViewerCenter` 打开 `panels/<file>`；
   - `FileViewerCenter.tsx`：
     - `.svg` 文件不再走只读 `ImageViewer`，改为与 `.html` 共用代码 + 实时预览分屏视图；
     - 当路径位于 `panels/` 时，分屏预览自动取当前 `worldState?.panelData?.[name]` 走 `fillPanelTemplate` + 静态安全沙箱渲染，并在工具栏提供「浮窗实时查看」按钮；
     - **修复 `HtmlSplitEditorView` 与 `JsCodeEditorView` 在 `dirty === true` 时被后台 `agentTick` 静默覆盖未保存代码的问题**（对齐 `DocEditorView` 的 `dirty` 守卫）；
     - 给 `DocEditorView` 的 `renderMarkdown` 传入 `onLinkClick` 恢复相对 Markdown 链接跳转。
5. **`FileExplorerSidebar.tsx` & `App.tsx` 高优交互止血**
   - **点击文件夹只展开/收起，不再劫持中栏对话区**（给文件夹行悬停加一个小「浏览画廊」图标按钮，或仅在点击文件时打开中栏 `FileViewerCenter`）；
   - 清理 `FileExplorerSidebar` 12 个废 props、订阅 `useWatchPanelsTick()`、弹窗支持 `Esc` 关闭、删除当前工作区后通知 `App.tsx` 同步更新 `currentWorkspaceId` 与清空 `fsSelection`；
   - 统一顶栏「新建」与 V3 两层模型（直接对应当前工作区新建会话 / 新建工作区，不再分裂出旧 V2 `chats` 项目概念）；
   - 清理 `App.tsx` 中死代码（双 `<ArtifactPanel>` 不可达分支、`RIGHT_OPENABLE` 遗留 `"sessions"`、`SessionsPanel`/`ChatAssetCenter` 死挂载）、点左上角品牌回欢迎页时同步关闭 `rightPanel`/`floatPanel`、修正 `PanelOrb` 与 `wb-panels-folder` 冗余。
   - 同步补齐/清理 `web/src/i18n/en/*.ts`，保证 `test/i18n-check.test.ts` 与 `test/i18n-en-pipeline.test.ts` 100% 全绿。

**Phase F 验收标准**：
- `npm --prefix web run typecheck` + `npm --prefix web run build` 零错；
- `node --test test/i18n-check.test.ts test/i18n-en-pipeline.test.ts` 全绿（0 漏翻、0 死键、0 缺英文）；
- 隔离 Chrome 实测（浅色 + 深色截图审图）：提示词面板加载/切块/保存预设不卡 `保存 *`、局内状态双 Tab（含 MVU 与名录）、宽画布世界线、点左栏文件夹不劫持中栏、自定义 `.html`/`.svg` 面板浮窗展示与分屏编辑双向同步，0 consoleError / 0 pageError。

---

## 四、实施顺序与风险控制

1. **依赖顺序**：`Phase A`（提示词与预设基座） → `Phase B`（扮演只读文件工具与纯 Agent 化） → `Phase C`（面板文件化） → `Phase D`（异步场记） → `Phase E`（性能缓存与迁移体验） → `Phase F`（前端统一收口与修 Bug）。每个阶段独立写/跑单测、逐阶段验证通过再进下一阶段。
2. **数据安全**：
   - Phase A 清洗已迁移工作区的 `AGENTS.md` 前，必留原备份到 `<ws>/.liyuan/legacy-agents-backup.md`；
   - Phase C 懒迁移旧 `panels.json` 不删原文件，仅写 `<ws>/panels/*`；
   - 不主动执行 `git commit` / `git push` / `远程测试主机` 同步，全部留待验收后由用户决定。

---

## 五、落地核验与补充修正记录（2026-12-15）

- **Phase A–F 全部验收通过**：
  - `AGENTS.md` 去重清洗（`stripLegacyProjectionFromV3Agents` 已补齐围栏代码块保护与用户自写尾部段落保护）；
  - V3 世界书 `declare` 协议条目声明与 `materials.ts` 过滤已接通，回环编译经 `loreDocToRuntimeEntry` 完整保留 `position` 与 `declare`；
  - 异步场记与 `waitForScribe` 并发锁已覆盖 `compactNow` / `rescribeNow` / `updateState` / `panel_write` / `applyStatePatch`；
  - `CardStudio` 补齐 `profile/post_history.md`、`00-default.md` 保护、外层 envelope 保留与 `skinEnabled` 开关；`StatusPanel` 补齐 0 条 MVU 变量时的新增入口；`ArtifactPanel`、`FileViewerCenter`、`PresetPanel`、`WorldlinePanel` 全部缺陷已收口；
  - 2026-12-15 进一步完成扮演模式与 `@助手` 迁入 `src/kernel/loop.ts`，V3 扮演查阅 `lore/` 与 `memory/` 正式启用 4 路只读并发、`repeat-guard` 与 3 跳 `read-budget`。
