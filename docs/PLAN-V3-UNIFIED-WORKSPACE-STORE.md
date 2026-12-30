# PLAN-V3-UNIFIED-WORKSPACE-STORE — V3 统一工作区底层事实与记忆基础设施

> **状态**：已全量落地并通过全套验证（2026-12-16）。
> **前置架构**：[PLAN-CARD-WORKSPACE-V3.md](./PLAN-CARD-WORKSPACE-V3.md)、[PLAN-V3-WORKSPACE-CONVERGENCE.md](./PLAN-V3-WORKSPACE-CONVERGENCE.md)。

## 1. 背景与核心原则

在完成工作区中立融合（扮演模式与写作模式共用同一工作区及 `story/*.md`）后，底层仍残留多套按旧模式切分的状态、历史与记忆实现，导致跨模式互盲、双写与误回滚风险：

- **两套内容寻址版本库重叠**：`WorkspaceHistory`（`.liyuan/history/`）覆盖含 `story/` 在内的全部可见文件，`StoryHistory`（`.liyuan/history/story/`）单独覆盖 `story/`，造成回滚设定的同时可能误删新增正文章节，且同轮混合改动产生双份提交与重复 blob。
- **世界状态双源互盲**：扮演读分支树 `rp-state`、写作/文件层读 `.liyuan/state/state.json`，跨模式切换互相覆盖。
- **前情提要与压缩双源**：扮演读树内 `rp-summary`、写作读文件压缩摘要且缺少逐章 SHA 失效感知；同目录 `src/story-sync.ts` 仅做旧版单向广播。
- **向量记忆按树 `nodeId` 强绑定**：扮演会话写出的向量带 `nodeId`，导致切写作模式或新会话互盲；全局 `turnCounters` 与正文改动脱节，改稿/回退后容易残存幽灵向量。
- **整工作区迁移能力空缺**：缺少保留三轨会话、状态、前情与记忆的单文件 `.liyuan-ws.zip` 整包导出/导入。

**重构原则**：一切工作区事实（文件版本、世界状态、前情摘要、正文向量索引、迁移归档）均为**模式中立的代码事实**，统一沉淀至 `src/workspace-store/`，由扮演（`roleplay`）、写作（`agent`）与用户手动操作共同读写，不再绑定单一运行模式（早期 `@助手 (btw)` 已于 2026-12-21 移除，历史记录只读兼容）。

---

## 2. 落地架构（`src/workspace-store/`）

统一基础设施位于 `src/workspace-store/`，包含 5 个单一归属模块：

| 模块 | 磁盘位置 | 职责与边界 |
| --- | --- | --- |
| `repo.ts` (`WorkspaceRepo`) | `<ws>/.liyuan/repo/` (`objects/` + `commits.jsonl` + `stat-cache.json`) | 唯一工作区内容寻址版本库，覆盖全部可见文件（排除 `.liyuan/`、软链、`*.tmp`）；按 `scope: "story" \| "card" \| "all" \| { paths }` 筛选列表、生成文本/二进制安全 Diff 并支持**分范围恢复**；支持用户 30 秒内同文件连续编辑自动合并（严格保留改前基线）、可选关联 `stateSha`、以及有界 GC（保留 100 条，满 140 条自动裁剪并回收孤儿 blob）。 |
| `state-store.ts` (`WorkspaceStateStore`) | `<ws>/.liyuan/state/state.json` | 唯一实时世界状态真源，扮演/写作共同读写；扮演分支树仍保留 `rp-state` 节点作为时间线锚点，**仅在显式分支导航**（`swipe` / `worldline/jump` / `/rewind` / `/back` / `/drop` 等）时将目标分支锚点同步回 `state.json`，日常跨模式切换零互盲零覆盖。 |
| `recap.ts` (`WorkspaceRecap`) | `<ws>/.liyuan/recap.json` + 派生 `.liyuan/recap.md` | 统一前情摘要与已覆盖章节追踪（`coveredFiles: Record<fileName, sha256>`）。无论扮演还是写作生成的摘要均落盘并按磁盘文件 SHA 实时校验；章节被手改或被 agent 精修后 SHA 变化，该章自动重新浮出，彻底杜绝双份送模或陈旧摘要。 |
| `memory-sync.ts` (`syncWorkspaceVectorMemory`) | `<ws>/.liyuan/vector-memory/` (`sync-index.json` + 向量库) | 按 `story/*.md` 文件名与 SHA256 增量同步工作区向量记忆（`source: "story"`），豁免 `onCurrentBranch` 的 `nodeId` 过滤，跨扮演/写作/新会话 100% 共享检索；改稿/swipe 增量替换旧向量、回退删章自动剔除幽灵记忆，自动清理历史旧 `nodeId` 碎片，绝不触碰外部库（`external`）或污染全局 `turnCounters`。 |
| `archive.ts` (`WorkspaceArchive`) | `.liyuan-ws.zip` 整包迁移格式 | 复用 `src/backup.ts` 的 `writeStoreZip` 与 `extractZipFile` 实现整工作区打包导出与导入：默认打包全部可见文件 + `.liyuan/{workspace.json, compat.raw.json, sessions/, agent-sessions/, btw/, state/, recap.json, recap.md, vector-memory/}`，默认排除 `.liyuan/repo/`（可通过复选框或 CLI `--with-history` 可选包含），始终排除 `.liyuan/drafts/`、`*.tmp` 与软链；导入强制防 zip-slip 路径穿越并自动分配不碰撞的工作区 ID。 |

### 已清理的历史重叠与死代码

- **已删除** `src/workspace-history.ts`（V3 工作区历史全面切至 `WorkspaceRepo`；非 V3 旧版对话仍保留 `src/stage/story-history.ts` 兼容）。
- **已删除** `src/story-sync.ts`（已从 `.liyuan/extensions/roleplay.ts` 与服务端摘除）。
- **已删除** `src/card-memory-tools.ts`（旧死代码；`src/migrate-cards.ts` 已改为直写 `.md` 并调用 `reconcileChatMemoryIndex`）。

---

## 3. REST / CLI / 前端入口

- **REST API**（`server/rest-workspace.ts` / `server/rest.ts`）：
  - `GET /api/workspaces/history?workspaceId=&scope=all|story|card`
  - `GET /api/workspaces/history/diff?workspaceId=&id=&scope=all|story|card`
  - `POST /api/workspaces/history/restore`（支持 `scope: "story" | "card" | "all" | { paths }` 与 `includeState`）
  - `/api/fs` 写入/新建/删除/上传自动落用户提交（带 30 秒同文件防抖合并）
  - `GET /api/workspaces/export?workspaceId=&includeHistory=0|1`（流式 `createReadStream().pipe(res)`）
  - `POST /api/workspaces/import`（支持 512MB 原始二进制流直传，导入时自动重写会话首行 `cwd`）
  - 其余写入口均自动落 `WorkspaceRepo` 并通过 WS `story_checkpoints` 帧实时同步前端（含封面上传、单条世界书编辑、共享库拷入世界书、`/api/card-agents`、面板导入/编辑/关闭、`/assets write`）
- **CLI 命令**（`server/main.ts`）：
  - `/history [story|card|all] [limit]`
  - `/restore <id> [story|card|all]`
  - `/compact [story|discussion]`
  - `/workspace export [--with-history] [out]`（默认输出至 `<cwd>/exports/` 防自套娃）
  - `/workspace import <zip> [name]`
- **Web 前端**：
  - `<StoryPane />`（`web/src/components/StoryPane.tsx`）：历史 Tab 新增 `正文 | 设定与界面 | 全部` 筛选胶囊、按作用域精准计数（`cardChanged`）、作用域角标、二进制 Diff 与错误提示、讨论区 `focus.checkpointId` 联动展开、以及 `仅恢复正文` / `仅恢复设定与界面` / `恢复全部文件` / `文件和对话一起回到这轮之前` 按钮；导出弹窗在 V3 工作区直接接入 `.liyuan-ws.zip` 整包导出。
  - `CardHistoryPane`（`web/src/components/CardPanel.tsx`）与 `CardStudio`（`web/src/components/CardStudio.tsx`）：展示 `.liyuan/repo/` 作用域徽章，最新条禁用无效恢复，提供 `仅恢复正文` / `仅恢复设定与界面` / `恢复全部文件`；`CardStudio` 切至「07 体检、打包与回滚」自动刷新历史；左侧 `FileExplorerSidebar` 顶栏常驻 `.liyuan-ws.zip` 导入按钮（零工作区也可用）并走 `apiPostFile` 流式上传。

---

## 4. 深度 Review 加固记录（2026-12-16，9 P0 + 5 P1 全部闭环）

1. **跨机迁移与安全边界**：导入重写 `.liyuan/sessions/*.jsonl` 与 `.liyuan/agent-sessions/*.jsonl` 首行 `cwd` 为目标机 `cwd`，配合服务端 `openSessionFileSafe` 传 `cwdOverride` 彻底杜绝 `MissingSessionCwdError`；导入按白名单清洗 `.liyuan/` 并清理悬空 `sourceCard`；`src/ziplite.ts` 增加 ZIP 炸弹条目数（50,000）与字节上限（1 GiB / 单文件 512 MiB）及 Windows 路径标准化；`cloneWorkspace` 补拷 `recap.json`；导出自动跳过 `*.liyuan-ws.zip` 且 CLI 默认落 `<cwd>/exports/` 防套娃。
2. **双模式状态、前情与版本库接线闭环**：
   - `.liyuan/extensions/roleplay.ts` 在 V3 工作区彻底停用 `session_tree` 覆写 `state.json`（修复写作模式树导航误清共享状态），写作 `/rewind` 与 `/drop` 全切 `WorkspaceRepo`；
   - 修复扮演 `/editreply` 认领同用户轮 `storyFile`（不再误覆写上一拍或删除当拍）、有参 `/reroll` 同步清旧拍与状态、`rerollFallbackLeaf` 中止回退补齐状态同步；
   - 修复写作模式 `jumpWorldline` 遇到升级前旧 `StoryHistory` ID 时绝不误删 `story/`；`/session new` 对齐 WS `new` 重置扮演运行态；
   - `WorkspaceRecap` 补齐 `invalidateWorkspaceRecapIfStale`（任一已覆盖章消失或全部改写立即失效防剧透/防双份送模）及存量 `rp-summary` 按 `cut` 下标映射 `storyFile`；
   - `WorkspaceRepo` 改为原子写 blob、恢复删文件后清理孤儿空子目录，全部写入口前补齐 `ensureBaseline()`。
3. **向量同步串行与失效一致性**：统一 `runWorkspaceVectorSyncSerialized` 串行队列（`archiveCompacted` / `searchMemory` / `recallMemory` 共用，冷启动按需同步），删除工作区前取消防抖与在途任务并落盘前二次检目录防复活，`VectorSyncIndex` 记入 `embedMode`/`embedModel` 换模型自动全量重建，坏索引干净重建防翻倍，停用 `agent_end` V3 残余写入与每拍高频同步 Toast。
4. **前端实时同步与交互闭环**：新增 `story_checkpoints` 轻量 WS 帧实时更新 `StoryPane`；`rewindAgentTurn` 反向锁定带 `turnId` 的 agent 提交防空操作；`invalidateAfterWrite` 补齐 `/api/story`、`/api/rules`、`/api/memory` 等前缀；`CardStudio` 体检与下载不再误触 `onApplied()` 清卡缓存。

---

## 5. 验证记录（2026-12-16）

- **新增专项单测（4 套）**：
  - `test/workspace-repo.test.ts`：分范围恢复隔离、30s 同文件合并、混合提交与二进制 Diff、100/140 有界 GC。
  - `test/workspace-state-recap.test.ts`：跨模式状态共享与分支回退同步、前情 SHA 自动失效与 `contextPressure` 被动压缩。
  - `test/workspace-memory-sync.test.ts`：跨模式/新会话共享检索、改稿增量替换与删章防幽灵向量、保护 `external` 库。
  - `test/workspace-archive.test.ts`：整工作区导出导入无损往返、不碰撞 ID 分配、恶意 zip-slip 与损坏清单拦截。
- **全仓库回归测试**：`node --test test/*.test.ts` — **935 / 935 通过（0 失败、0 跳过）**（含本轮 Review 加固追加的跨机导入 `cwd` 重写、防套娃、白名单清洗、克隆保留 `recap.json`、部分回退防剧透、换模型向量重建与 `/editreply` 认领回归单测）。
- **国际化校验**：`node --test test/i18n-check.test.ts test/i18n-en-pipeline.test.ts` — **5 / 5 通过（0 未走 `t()` 字面量、0 死键、0 缺英文键）**。
- **前端类型检查与构建**：`npm --prefix web run typecheck` & `npm --prefix web run build` — **0 错误**。
- **真实隔离 CLI 与流式归档冒烟**：独立临时目录 + `LIYUAN_PRODUCT_ROOT` 实测 `/history`、`/restore <id> card`（设定回退而正文完好）、`/workspace export`（默认输出至 `<cwd>/exports/` 防套娃）与 HTTP `GET /api/workspaces/export` 流式导出 + `POST /api/workspaces/import` 原始二进制流上传导入。
- **真实浏览器明暗双主题视觉验收**：独立隔离端口（7699）下 Playwright + Chrome 实测白昼/黑夜视图及非正文保存后的 `story_checkpoints` 毫秒级实时推送，逐张核验零布局溢出、零对齐错位、零 `pageerror`。
