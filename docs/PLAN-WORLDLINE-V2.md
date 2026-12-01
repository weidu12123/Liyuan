# 世界线 V2：基于会话树自动生长的可交互画布方案

> 2026-12-01 立项实施。彻底告别「必须手动 `/store` 才长节点」的占位符形态，直接从底层 `.jsonl` 会话树自动投影出每一次对话与分叉，提供从左到右可拖拽/缩放的节点画布与一键无损跳转（类 `git checkout` 语义）。

---

## 一、整体性思考与铁律自检（CLAUDE.md 铁律四）

1. **问题的全集是什么？**
   - 玩家在扮演或写作过程中，真正产生剧情分叉的动作是「回退」「编辑重发」「重生成/切换变体」，而不是提前预判并手动 `/store`。
   - 底层 `SessionManager` 会话树其实已经完整保留了每一次输入、回复与旁支；旧版世界线只扫描手动 `rp-save` 条目，导致绝大多数会话的世界线面板长期为空，旧分支也无法找回。
2. **现有机制里谁该对它负责？**
   - **树投影与分支计算**：`src/worldline.ts`（纯函数，零 pi 依赖），在保留既有 `rp-save` 书签兼容的前提下，新增 `buildAutoWorldlineGraph()` 将原始会话树折叠为「回合节点树」。
   - **状态与文件还原**：扮演模式世界状态已是 `f(分支)`，切叶即还原；写作模式在跳转时同步按目标分支最近的 `liyuan-story-checkpoint` 调用 `StoryHistory.restore()`。
   - **CLI 与 REST**：`GET /api/worldline` 附带 `graph` 字段；新增 `POST /api/worldline/jump`；CLI 补齐 `/worldline` 文本树查看与 `/back <entryId|存档名>` 跳转。
   - **前端画布**：`web/src/components/WorldlinePanel.tsx` 升级为「SVG 贝塞尔连线 + HTML 节点卡片」混合画布，支持左→右排版、拖拽平移、缩放、定位当前、节点预览与一键跳转。
3. **铁律复核**：
   - **铁律一/二**：零送模提示词改动、零新增注入通道。
   - **铁律三**：不新增任何启发式正则名单，严格按会话树自身的 `id`/`parentId`/`role`/`customType` 协议结构投影。

---

## 二、回合树折叠规则（`src/worldline.ts`）

原始会话树包含大量引擎内部条目（`rp-state`、`rp-process`、`rp-card`、`compaction` 等），直接画会极度嘈杂。`buildAutoWorldlineGraph(entries, meta, leafEntryId)` 按以下规则无损折叠：

1. **开场节点（`kind: "greeting"`）**：若树根存在 `rp-greeting` 条目，作为第 0 层起始节点。
2. **回合节点（`kind: "turn"`）**：每一条用户消息（`type === "message" && role === "user"`）生成一个回合节点：
   - 记录 `userEntryId` 与 `userPreview`（用户输入摘要）。
   - 若该用户消息下游在遇到下一个 `user` 或分叉点前只有唯一一条回复链（`assistant` / `rp-edited-reply`），将其折叠进同一回合节点，记录 `replyPreview`，并将 `jumpEntryId` 推进至该回合末尾（包含紧随其后的 `rp-state` / `rp-save` / `liyuan-story-checkpoint`），确保跳转后状态与快照完全对齐。
   - 若同一用户消息下存在多个并列回复分支（swipe / reroll），该用户消息本身作为分叉节点，每个回复分支各自生成子 `reply` 节点（`kind: "reply"`），确保不同回复变体及其后续剧情都清晰可见、可随时切回。
3. **书签融合**：若某节点折叠的条目区间内包含未软删的 `rp-save`，将其作为 `bookmark: { id, name, worldlineId, worldlineName }` 挂在该节点上（金色书签徽章），原有 `/store` 与 `worldline_store` 能力完全兼容。

---

## 三、后端跳转与 CLI（先引擎/CLI 后前端）

- **`POST /api/worldline/jump`**：接收 `{ entryId: string }`。
  - 校验非流式生成中且 `entryId` 存在于当前会话树。
  - 若当前为 `agent`（写作）模式：沿目标 `entryId` 到根的路径查找最近的 `liyuan-story-checkpoint`，调用 `StoryHistory.restore(cp.id)` 同步还原 `正文/*.md`（若目标在首个检查点之前则清空正文目录）。
  - 调用 `session.setLeaf(entryId)`（避免 `navigateTree` 对 `user` 节点退回父节点并填充编辑框的副作用），随后 `resyncAll()` 广播最新消息、世界状态与面板。
- **CLI 命令**：
  - `/worldline`（别名 `/wl`）：在终端输出自动世界线树文本视图（标注当前节点、分支与 `#entryId`）。
  - `/back <存档名|entryId>`：支持按存档名或节点 `entryId` 直接跳转。

---

## 四、前端画布设计（`WorldlinePanel.tsx`）

- **布局**：左→右时间轴，列 = 深度（楼层），行 = 分支轨（当前分支优先置顶）。
- **渲染**：底层 SVG 绘制平滑三次贝塞尔连线（当前分支高亮朱砂色，旁支柔灰），上层 HTML 节点卡片（清晰排版、完美适配日/夜主题变量与多行截断）。
- **交互**：
  - 顶部工具栏：节点数/分支数统计、`定位当前`、`＋ 存档`、缩放控制（`－`/`100%`/`＋`）、刷新。
  - 画布支持鼠标拖拽平移、滚轮缩放（`0.55x`～`1.4x`）。
  - 点击任意节点弹出底部/浮层详情条：展示完整用户输入与角色回复摘要、时间戳、书签信息，一键点击「跳转到此节点」即可切换世界线。
