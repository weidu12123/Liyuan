# 页面脚本分册

在 V3 工作区中，角色卡页面脚本直接以明文文件存放在 `scripts/` 目录下（对应酒馆卡的 `extensions.tavern_helper.scripts[]`；命名空间 `TavernHelper` / `tavern_helper` 两种历史拼写都认），使用 `card_overview` 可查看真实文件路径与挂载关系，用 `read` / `edit` / `write` 直接维护。

## 梨园怎么跑它们

- `enabled === false` 的脚本不跑；空 content 跳过。
- 每条脚本独立执行（一条语法错只废它自己）；有顶层 `import/export` 的按 ES module 跑，否则 classic。
- 宿主是 0×0 的同源 iframe（ScriptHost）：作者脚本假定自己跑在子帧里、跨一层挂父页 DOM（酒馆助手的形状），同源是必需的，否则 `parent.document` 抛 SecurityError。挂在父页的产物（悬浮球等）换卡即收回。
- 单份脚本可达数 MB（实测 3.5MB），所以正文不走 HTML 拼接，走 textContent 通道执行。

## 垫片提供的 API（承接酒馆助手 4.12.1 公开调用面）

- `$` / `jQuery`、`_`（lodash）、`Vue`、`z`（Zod）：均已离线内置，且 `importmap` 自动离线拦截 `MagVarUpdate/bundle.js` 与 `StageDog/mvu_zod.js`。
- `getAllVariables()` / `getVariables()` / `updateVariablesWith()` / `insertOrAssignVariables()`：读写变量（`stat_data` 随父页同步并在变更时派发 `Mvu.events.VARIABLE_UPDATE_ENDED`）。
- `Mvu`：MVU 插件对象壳（`getMvuData` / `events` 事件常量）。
- `eventOn` / `eventEmit`：打通父页与正式卡子帧的事件总线（导出 `tavern_events` 与 `iframe_events`）。
- `triggerSlash(cmd)`：支持 `/send`、`/trigger`、`/setvar`、`/getvar` 及管道组合（如 `triggerSlash('/send 文本|/trigger')` 推进主对话；预览沙箱里只记录不触发真实发送）。
- `TavernHelper.generate(params)`：在梨园默认走**后台独立上下文生成**（不产生主聊天气泡）；若要发消息推进主剧情，请用 `triggerSlash`。
- `getChatMessages(range)`：支持数字、负索引与范围串（如 `"-1"`、`"0-{{lastMessageId}}"`）；`toastr`、`errorCatched`、`waitGlobalInitialized`、`substitudeMacros`、`getLastMessageId` 均已提供。

## `scripts/manifest.json` 精确格式

新建页面脚本时将 `.js` 放入 `scripts/`（如 `scripts/01-mvu-schema.js`），并在 `scripts/manifest.json` 注册（即使漏写 manifest，梨园运行期也会兜底扫描 `scripts/*.js`，但显式写清便于酒馆打包还原）：

```json
{
  "version": 1,
  "namespace": "TavernHelper",
  "containerShape": "object-scripts",
  "scripts": [
    { "id": "mvu-schema", "name": "MVU Schema", "file": "01-mvu-schema.js", "enabled": true }
  ]
}
```

## 写入边界（红线）

变量写入按作用域分家：

- `global` / `script` 作用域（作者脚本的界面自留地，典型：存悬浮球坐标）→ 落 localStorage，允许。
- `chat` / `message` 作用域（＝梨园账本）→ **读可以，写一律拒绝并 warn**。账本只由 agent 与场记推动；界面递条子，不拧旋钮。

给卡写新脚本时：界面状态（坐标、开关、缓存）用 global/script 作用域；要让剧情数值变化，走 MVU 规则让场记判断（见 MVU 分册），不要从脚本直写。

## buttons / data 字段

`tavern_helper.scripts[].button`（按钮声明）与 `.data`（任意数据）梨园只统计不渲染——在 `card_overview` 中可查看，没有按钮 UI 消费它们。酒馆里靠它们挂按钮的脚本，在梨园要自己把 DOM 挂到父页（`parent.document`），走 ScriptHost 的同源通道。

## 语法检查与运行预览

修改 `scripts/` 后，先调用 `card_check` 做全工作区静态语法体检（不执行、无副作用），再调用 `card_preview` 验证真实沙箱运行与界面错误（含 HTML 内联脚本的运行时报错）。
