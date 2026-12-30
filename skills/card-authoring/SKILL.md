---
name: card-authoring
description: V3 角色卡创作、修改与前端制作手册：讲清一张完整角色卡的五大构成、人设与世界书写法、开场白、MVU 变量套件、精美双端前端设计与模板，以及 card_overview / card_check / card_preview 验收闭环。新建、修改角色卡或编写 MVU 与前端状态栏时阅读。
mode: authoring
---

# V3 角色卡创作与修改手册

梨园 V3 采用**明文工作区**（`cards/<wsId>/`）：一张角色卡解压后就是当前工作区文件夹，保存明文文件即刻热生效，导出时可 100% 无损重新打包为标准酒馆 PNG / JSON 角色卡。所有内容**直接使用内置 `read` / `edit` / `write` / `ls` / `grep` 读写**（无需调用 `bash` 触发额外权限弹窗），配套 4 个专用工具：`card_create`（建新卡骨架）、`card_overview`（一页看全貌）、`card_check`（静态体检）、`card_preview`（真浏览器渲染与看图验收）。

## 一、一张完整角色卡的五大构成

不论在梨园游玩还是打包导出给酒馆（SillyTavern），一张完整的角色卡都由以下 5 个板块按需组装而成：

| 板块 | 工作区路径 | 核心职责 | 什么时候配 |
|---|---|---|---|
| **1. 元信息与基础人设** | `card.json`、`cover.png`、`profile/*.md` | 卡名/作者/标签/封面；角色简述（`description.md`）、性格（`personality.md`）、场景（`scenario.md`）、对话范例（`mes_example.md`）、作者注（`creator_notes.md`）。 | **每张卡必有**（核心人设也可放蓝灯世界书，二者并行有效）。 |
| **2. 世界书（设定真源）** | `lore/card/book.json`、`lore/card/*.md` | 蓝灯（`constant: true`）常驻世界观、核心人设与规则；绿灯（`constant: false`）按需存放多角色详档、地点、势力、NPC 与事件。 | **绝大多数卡都有**，中大型卡的主体内容都在这里。 |
| **3. 开场白** | `greetings/00-default.md`（或字典序首文件）、`01-*.md`… | 新会话第 1 条消息（`greetings/` 字典序首文件，空白卡默认 `00-default.md`）与备选分支开场；负责一拍立住现场并把行动权交给玩家。 | **每张卡必有**（编辑已有卡默认开场前先 `ls greetings/` 确认首文件名）。 |
| **4. MVU 变量系统** | `lore/card/` 的 `[initvar]` + `[mvu_update]` 条目，可选 `scripts/*.js` Zod Schema | 维护随剧情推进而变化的数值与状态树（时间、地点、好感、资源、物品、任务等），由梨园场记或酒馆 MVU 插件更新。 | **按玩法选配**：需要数值追踪或动态状态栏时配齐套件，纯文学卡不必硬塞。 |
| **5. 前端界面与脚本** | `ui/rules.json`、`ui/*.html`、`scripts/manifest.json`、`scripts/*.js` | 显示正则把占位符或标签渲染为 HTML 状态栏、信笺卡片或开局选角页；送模正则隐藏 `<UpdateVariable>` 等内部标签；页面脚本实现高级交互。 | **按需选配**：要状态栏、开局界面或正文美化时配置，须走视觉验收。 |

> `panels/` 属于梨园工作区扩展（不进酒馆 PNG 包）；需要兼容酒馆导出的内容一律写入上面 5 个标准目录。

### 三档卡型装配速查

- **纯扮演单人卡**：`card.json` + `profile/description.md` & `mes_example.md` + `lore/card/`（核心设定全部蓝灯常驻）+ `greetings/00-default.md`。
- **多角色 / 大世界观卡**：上述基础 + `lore/card/` 分层（世界总纲与角色速览蓝灯常驻；各角色详档/地点/势力/NPC 绿灯按需，标题清晰且填准 `keys`）+ 可选多条备选开场白。
- **带 MVU 状态栏 / 互动前端卡**：上述基础 + MVU 完整套件（`[initvar]` 初值 + `[mvu_update]` 更新规则 + 兼容酒馆的变量列表/输出格式）+ `ui/rules.json`（`<StatusPlaceHolderImpl/>` 显示规则 + 送模隐藏规则）+ `ui/01-status.html` + `greetings/00-default.md` 末尾 `<StatusPlaceHolderImpl/>`。

## 二、标准作业流程

### 新建一张角色卡
1. **先定蓝图**：明确卡型、核心人设、世界观规模、是否需要 MVU 变量与哪种前端形态；不明确的关键体验取向先问清，不闷头硬塞多余模块。
2. **建骨架并切入**：调用 `card_create(name, first_mes, ...)` 创建新工作区；若当前不在该工作区，可通过 `project_control` 切入或向用户说明工作区路径后再写入其余目录文件。
3. **按模块读分册落盘**：动每一块前先 `skill_read(name="card-authoring", file="references/<文件名>")`，按规范写入 `profile/`、`lore/card/`、`greetings/`、`ui/`、`scripts/`。
4. **体检与真机看图**：调用 `card_check` 保证零语法/结构错误；只要写了前端或正则，**必须**调用 `card_preview`（核对亮色、暗色、`390px` 窄屏与交互点击），修掉所有报错、溢出与视觉瑕疵后再交付。
5. **打包导出（按需）**：需要导出标准酒馆 PNG/JSON 时，通过 `project_control` 调用 `POST /api/workspaces/pack`。

### 修改已有角色卡
1. 先调 `card_overview` 看清真实文件路径、渲染链路、变量来源与静态体检摘要。
2. 按需读对应分册 → 用 `read` / `edit` / `write` 精准修改（保留原有设定与未动字段）→ `card_check` + `card_preview` 验收。

## 三、分册导航（按需读取，勿一次全读）

### 创作与设计方法（写好卡、写 MVU、写精美前端）
| `file` 参数 | 什么时候读 |
|---|---|
| `references/character-and-world.md` | **写人设与世界书必读**：反 AI 简历写法、活人细节、世界书蓝/绿灯拆分法则与精确 Frontmatter 写法 |
| `references/greeting-craft.md` | **写开场白必读**：一拍立现场、严禁抢玩家戏、留活口接球、多分支与开局互动页衔接 |
| `references/mvu.md` | **写 MVU 必读**：梨园+酒馆双兼容 MVU 完整文件清单、可直接照改的 YAML/规则/正则/Zod 模板 |
| `references/frontend-craft.md` | **写前端必读**：三大前端形态接线法、去 AI 塑料感审美底线、双主题/窄屏/自包含工程铁律与验收流程 |
| `references/tpl-mvu-status.md` | **MVU 状态栏骨架**：零外链可直接运行的折叠多 Tab 状态栏 HTML/CSS/JS 模板 |
| `references/tpl-note-and-opening.md` | **正文卡片与开局页骨架**：正文内嵌信笺卡片 + 开局身份选择仪式卡模板 |

### 底层运行时与接口速查
| `file` 参数 | 什么时候读 |
|---|---|
| `references/worldbook.md` | 世界书字段解析、协议剥除与 `lore/` Frontmatter 全字段说明 |
| `references/greetings.md` | 开场白目录排序、宏求值范围（仅 `{{char}}`/`{{user}}`）与切换说明 |
| `references/ui-regex.md` | `ui/rules.json` 精确格式、显示/送模筛选判据、`$`/`{{match}}` 展开阈值与深度限定 |
| `references/scripts.md` | `scripts/manifest.json`、消息帧/脚本宿主真实垫片 API 与变量作用域 |
| `references/preview.md` | `card_preview` 参数、回执解读与常见渲染故障排查 |
| `references/liyuan-runtime.md` | 角色卡在梨园扮演时的完整装配顺序、场记与 EJS 运行机制 |
| `references/export.md` | 打包导出酒馆 PNG/JSON 的合并边界与依赖自检 |
