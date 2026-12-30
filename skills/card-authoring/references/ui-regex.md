# 界面与正则分册

在 V3 工作区中，角色卡的显示正则、HTML 状态栏模板与送模文本正则统一以明文文件存放在 `ui/` 目录下（对应酒馆卡的 `extensions.regex_scripts[]`），先调 `card_overview` 可看清各文件职责与渲染链路。**梨园显示侧与送模侧都只应用 placement 含 2（AI 输出）的正则**；placement 1（用户输入）、3（斜杠）、5（世界书变换）不消费，打包导出酒馆时保留原样。

## 两侧的筛选判据

- **显示侧（`displayRules`）**：placement 含 2、未停用、非「纯 promptOnly」（`promptOnly=true && markdownOnly!==true` 跳过）。替换串里的页面级 `<style>/<script>` 会被包成围栏整份文档（`framePageScopedStyles`）。
- **送模侧（`promptRules`）**：placement 含 2、未停用，且不是纯显示。`promptOnly=true` 只改发给模型的内容；两个 only 都不勾的在酒馆是落盘改原文，梨园无原文概念，归送模侧。它们决定模型看到什么——裁剪 `<think>`、隐藏状态栏标签都靠这类。
- 替换体带 HTML 且走显示侧的为界面模板规则；其余为纯文本/送模正则。`card_overview` 会标出 `find` 为纯字面标签的绑定规则。

## 替换串的展开语义（`cardSkin`）

- **短模板（< 8000 字符）**：`$$` → `$`；`$1`…`$n`（n ≤ 实际捕获组数）→ 对应捕获组；`{{match}}` → 整段命中。名字代入走替换函数，不会把名字里的 `$&` 当替换模式。
- **长程序卡（≥ 8000 字符）**：`$` 一律按字面，只认 `{{match}}`——整页替换串里的 jQuery 链不该被当捕获组展开。
- `trimStrings` 只作用于**代入的捕获组/整段命中**（与酒馆 filterString 同义），不动模板字面文本。

## 深度限定

`minDepth / maxDepth` 按消息深度过滤（0=最新一条，往回数；按显示气泡计数不是原始 message）。深度限定的规则只在对应深度的消息上应用；无限定的全局应用。

## 挂载点判据（与 MVU 分册衔接）

`isMvuPanelMount` 只认「整条正则恰好是 `<StatusPlaceHolderImpl/>` 字面量」——一个元字符都不能有。另有固定字面量触发的整页界面（开局认证屏、建卡屏、整页皮肤、成对状态栏标签）不是挂载点，它们的触发字由剧情/开场白产出，harness 不替它们补挂。想让界面**每拍都在**，用字面挂载点；只想让它**出现一次**（开局屏），把触发字写进开场白。

## `ui/rules.json` 精确格式

`ui/rules.json` 顶层为 `{ "version": 1, "rules": [ ... ] }`。单条规则常用字段：
- `id`、`scriptName`：规则标识与显示名；
- `findRegex`：正则串（带斜杠如 `"/<note>([\\s\\S]*?)<\\/note>/gi"`，或字面量如 `"<StatusPlaceHolderImpl/>"`）；
- `templateFile`：指向同目录 `ui/*.html`（推荐用于 HTML/多行替换体，存在时优先于 `replaceString`）；
- `replaceString`：短文本替换体（如隐藏标签写 `""`）；
- `placement`：`[2]` 表示 AI 输出；`disabled`、`markdownOnly`、`promptOnly`、`runOnEdit`、`minDepth`、`maxDepth`。

## 模板里能跑什么

消息帧是沙箱 iframe，模板里的 `<script>` 在帧内运行，离线已内置 `jQuery ($)`、`_`、`Vue`、`z`（Zod）及 `getAllVariables`、`getChatMessages`、`triggerSlash`、`Mvu`、`eventOn`/`eventEmit` 等垫片面（见 `references/scripts.md`）。虽然脚本帧 CSP 允许加载外部资源，但远程 CDN 在离线或防盗链环境下会失效——写新界面务必零外链自包含（审美与工程规范见 `references/frontend-craft.md`）。
