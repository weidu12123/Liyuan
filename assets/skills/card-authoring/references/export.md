# 导出与酒馆兼容分册

V3 工作区下所有明文文件保存即刻生效，不存在「未应用的创作稿」。打包导出酒馆标准角色卡走 `POST /api/workspaces/pack`（前端在工作区或卡表单内提供导出入口，Agent 可通过 `project_control` 调用）；导出完整梨园工作区迁移归档（含会话与可选版本历史）走 `GET /api/workspaces/export`（`.liyuan-ws.zip`）。

## 酒馆角色卡打包格式

- `format`: `"png"` 或 `"json"`（可选 `saveToLibrary: true` 一并存回 `assets/cards/` 原包库）。
- PNG 打包使用工作区根目录的 `cover.png` 作为封面像素，仅写入 tEXt 内嵌角色卡 JSON；更换封面可直接替换封面图片或走 `POST /api/workspaces/cover`。
- 世界书目录 `lore/` 下的明文条目会按 `src/workspace-codec.ts` 无损重编回酒馆 `character_book.entries[]`，停用条目（`enabled: false`）原样带出。

## 梨园特有内容不进酒馆卡包

- `.liyuan/` 运行态目录（会话、账本、版本库 `repo/` 等）属于本地运行态，打包酒馆 PNG/JSON 时自动排除；酒馆原始未展开的兼容扩展字段由 `.liyuan/compat.raw.json` 自动无损还原进导出包。
- `story/` 故事正文、`memory/` 笔记、`skills/` 局部技能属于梨园工作区扩展内容，不进入标准酒馆角色卡包（需整体迁移时改用 `.liyuan-ws.zip`）。

## 修改在酒馆里的有效性

- `lore/`、`ui/`、`scripts/` 按公开酒馆卡规范写回，`position / depth / role` 等字段同步还原到酒馆 v2/v3 对应位置，在酒馆里行为保持一致。
- placement 1/3/5 的正则、群聊开场与 `raw_extra` 中的扩展字段（`case_sensitive`、`group`、`sticky`、`probability` 等）均原样保真保留，导出后仍在酒馆里生效。
- EJS（`<% ... %>`）模板条目在梨园与酒馆中均按原文本保留，导出后酒馆照常使用。

## 打包导出前的自检

1. 调用 `card_check` 确认语法与结构零错误。
2. 调用 `card_overview` 核对外部依赖主机：远程 CDN 的库与图床是运行前提，导出到的环境没网或防盗链就会失效，能自包含尽量自包含。
3. 调用 `card_preview` 确认界面、状态栏与脚本在梨园真实沙箱里渲染正常——注意两边在正则 placement 消费面、宏族与宿主垫片上仍有差异，见各自分册。
