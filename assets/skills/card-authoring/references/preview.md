# 预览与视觉验收分册

`card_preview` 是 agent 改卡前端的真实眼睛。它在用户打开的浏览器里用与正式聊天同源的显示管线（宏 → MVU 补挂 → 卡显示正则 → HTML 分块 → 消息帧＋脚本宿主帧）渲染当前草稿，并收回 **正则命中追踪、错误、几何硬体检、交互探针结果与真实渲染截图**。

## 参数

- `source`：`"auto"`（默认：优先取当前会话最新真实消息 + 实时 `worldState`，无正文时退回第 0 条开场白与初值）、`"latest"`、`"greeting"` 或 `"custom"`。
- `message` / `greeting`：显式指定自定义测试正文或开场白下标（`0` = 默认开场）。
- `variables`：可选覆盖测试变量 `stat_data`（不落任何真实账本）。
- `theme`：`"current"`（默认，跟随用户当前明暗主题）、`"light"` 或 `"dark"`（改完深浅主题适配时可显式双测）。
- `viewportWidth`：渲染宽度 px（320–1440，默认读取正式气泡宽度；传 `390` 可测手机端）。
- `wait`：页面就绪后观察时长（500–15000ms，默认 2500）。
- `interactions`：可选交互动作数组（如 `[{ click: ".tab-btn" }, { fill: { selector: "input", value: "剑" }, waitMs: 400 }]`），按序在消息帧内执行后再体检拍图。
- `capture`：是否拍图并作为图片块附在回执里（默认 `true`）。
- **调用节奏**：需要测多组主题或宽度（如亮色 / 暗色 / 390px 窄屏）时，请**串行逐个调用** `card_preview`，不要在同一轮并行并发多个预览，避免浏览器预览槽位互相挤占导致其中一个返回 `ready: false`。

## 回执怎么读

- `ok`：**严格为真**当且仅当：浏览器就绪（`visualVerified: true`）且 `build.errors`、`errors`、`blockingIssues` 全部为空。
- `pipeline`：
  - `rulesMatched`：逐条列出命中的显示正则及命中次数 `hits`；
  - `rulesSkippedByDepth`：被 `minDepth`/`maxDepth` 过滤跳过的规则名；
  - `residualPlaceholders`：渲染后仍残留的 `<StatusPlaceHolderImpl/>` 或未展开宏（非空直接记入 `blockingIssues`）。
- `frames`：每个帧的 DOM 与几何硬体检——`width`/`height`/`scrollWidth`/`scrollHeight`、`horizontalOverflowPx`（`>4px` 报警并附 `overflowSelectors`）、`verticalClipPx`（非程序卡 `>8px` 报警）、`brokenImages`、`invisibleReason`。
- `blockingIssues`：机器判定的渲染硬伤汇总；任一条存在都会阻止 `ok: true`。
- 附带图片块：多模态模型可直接核对配色对比度、排版对齐、暗色可读性与视觉完整性。

## 常见故障定位法

1. **状态栏完全没出现**：先看 `pipeline.rulesMatched` 和 `rulesSkippedByDepth`——常见原因是 `disabled: true`、`findRegex` 没匹配当前消息、或 `minDepth`/`maxDepth` 过滤了最新消息。
2. **横向溢出（`horizontalOverflowPx > 4`）**：看 `overflowSelectors` 定位到固定宽度的表格/容器，用原生 `edit` 直接修改对应 `ui/*.html` 模板为 `max-width: 100%` 或 `overflow-x: auto`。
3. **纵向裁切（`verticalClipPx > 8`）**：检查内层 CSS 是否把 `html/body` 写死了固定像素高度或 `overflow: hidden` 导致高度上报不生效。
4. **暗色模式看不清**：梨园昼夜切换会在消息帧 `<html>` 上写入 `data-theme="dark"` / `data-theme="light"`；适配暗色请同时兼容 `html[data-theme="dark"]` 与 `@media (prefers-color-scheme: dark)`，并传 `theme: "dark"` 复测核对截图对比度。
5. **无浏览器连接（CLI/离线）**：回执仍给出完整 `pipeline` 静态诊断，但 `visualVerified: false, ok: false`，需打开梨园页面后重测以完成视觉确认。
