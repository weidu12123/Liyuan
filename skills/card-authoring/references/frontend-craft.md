# 精美前端设计与双端工程分册

写角色卡前端最容易踩两类坑：一类是**视觉廉价**（紫色霓虹渐变 + 满屏 Emoji + 塞满废话副标题），另一类是**工程翻车**（外链 CDN 挂掉、手机端横向撑爆、暗黑模式字看不清、或误锁高度出现大块空白）。本分册统一梨园与酒馆双端可跑、审美克制且耐看的前端标准。

## 一、三大前端形态与双端最稳接线法

先按需求选形态，不要把一种方案硬套所有场景：

1. **MVU 动态状态栏 / 仪表盘**（每拍跟随最新剧情更新）
   - **挂载**：`ui/rules.json` 用字面量 `findRegex: "<StatusPlaceHolderImpl/>"` + `templateFile: "01-status.html"`（`placement: [2], markdownOnly: true, promptOnly: false`）。
   - **取数**：优先读 `getAllVariables().stat_data`，兼容回退 `Mvu.getMvuData({ type: "message", message_id: -1 }).stat_data`。
   - **刷新**：初始化立即渲染一次 + 监听 `eventOn(Mvu.events.VARIABLE_UPDATE_ENDED, render)` + 1500ms 轻量轮询（**先比对 `JSON.stringify(data)` 是否变化，没变绝不重绘 DOM**，避免打断用户展开/切换 Tab）。
2. **正文内嵌卡片 / 标签美化**（信笺、手机消息、卷宗、系统通告等）
   - **挂载**：`findRegex: "/<note>([\\s\\S]*?)<\\/note>/gi"`，模板放在 `ui/02-note.html`。
   - **取数**：短模板（`< 8000` 字）直接用 `$1` 或 `{{match}}` 展开；超过 8000 字的整页模板只认 `{{match}}`（`$` 按字面处理）。解析正文文本时用 `textContent` 或 HTML 转义，防止正文里的 `< > &` 破坏布局。
3. **开局选角 / 设定仪式页**（只在开局出现一次）
   - **挂载**：在默认开场白（如 `greetings/00-default.md`）中写入专属字面标签（如 `<OpeningSetup/>`，**绝不复用 `<StatusPlaceHolderImpl/>`**，否则之后每轮都会重复挂出开局页）。
   - **推进剧情**：玩家选好身份/路线点击确认后，拼成一句自然的开局指令，调用 **`triggerSlash('/send ' + text + '|/trigger')`** 发进主对话触发正式开演。
   - *注意*：梨园中 `TavernHelper.generate` 默认走后台静默生成，**推进主对话一律用 `triggerSlash`**（酒馆与梨园双端通吃）。

## 二、审美底线（告别“一眼 AI 味”塑料卡片）

1. **按题材定克制色板，禁默认紫蓝霓虹渐变**：
   - **东方/古风**：浅宣纸 `#faf7f2` + 墨炭 `#2b2623` + 朱砂 `#a83b2e` 或黛青 `#3a5a68` + 1px 细线边框 + 衬线标题；暗色切深砚 `#1a1817` + 暖米字 `#e8e1d6` + 柔朱砂 `#d46b5c`。
   - **现代/手账/日常**：柔和灰白 `#f7f7f5` + 卡片纯白 `#ffffff` + 深炭 `#1f2328` + 单一低饱和主色（如藏蓝/松绿/陶土）+ 适度圆角与清晰留白；暗色切 `#16181c` / `#1e2127`。
   - **赛博/科幻终端**：深墨灰底 `#12151a` + 细网格/等宽数字 + 单一高对比信号色（琥珀 `#e09f3e` 或青碧 `#38bdf8`），绝不堆叠红蓝紫三色霓虹外发光。
   - **奇幻/RPG 典籍**：暖羊皮纸 `#f5efe2` + 褐墨 `#31261d` + 古铜金 `#9a7338` 细框；暗色切深胡桃 `#1c1814` + 淡金 `#d4b06a`。
   - **色板铁律**：每套界面最多 **1 主色 + 1 强调色 + 中性色阶**，文字与背景对比度在浅/深主题下均保持清晰易读（≥ 4.5:1）。
2. **全面禁止 Emoji 当图标或状态标记**：
   - 不使用 `❤️ 💰 📍 ⚔️ ✨ 📊` 充当标题装饰、按钮或空状态图。
   - 需要图标时统一使用简洁的 14–16px **内联 SVG**（`viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"`）；纯文字或 6px 小圆点已足够清晰时，不硬凑图标。
3. **面向玩家的纯净文案**：
   - 界面上只放**对象名、真实数值、可执行操作、必要状态**。
   - **禁止**把“MVU / 变量树 / 正则 / 脚本 / 缓存 / 同步 / 演示数据”等工程词写进界面，也不要为了填满卡片编造无意义的副标题和冗余徽标。
4. **层级清晰、首屏克制不霸屏**：
   - 用字号、字重和次要灰阶拉开主次；数字、百分比、货币统一加 `font-variant-numeric: tabular-nums`。
   - 状态栏优先做成**首屏紧凑概览 + 可展开详情/Tab 切换**，默认折叠或收拢态高度控制在 **110–320px**，既信息一目了然又不喧宾夺主。

## 三、双端防崩工程铁律

1. **零外部 CDN 自包含**：不引外部 Tailwind / FontAwesome / Google Fonts / 远程框架脚本（离线或防盗链立刻白屏）。直接写干净的原生 CSS、系统字体栈与内联 SVG；确实需要工具库时，梨园和酒馆助手已离线内置 `jQuery ($)`、`_`、`Vue`、`z`。
2. **自然文档流，禁锁视口与 `vh`**：
   - 根样式写 `html, body { margin: 0; padding: 0; background: transparent; }` 与 `*, *::before, *::after { box-sizing: border-box; }`。
   - **严禁**对 `html` / `body` 同时写 `overflow: hidden` 与 `height: 100%` / `100vh`（梨园会将其识别为全屏程序卡并强锁 78vh 高度，导致大块空白或裁切）。
   - **严禁使用 `vh` / `dvh` 单位**和脱离文档流的主体绝对定位；所有容器遵循 `width: 100%; max-width: 100%;`。
3. **强制昼夜双主题适配**：
   - 用 CSS 变量在 `:root` 定义浅色，在 `html[data-theme="dark"]` 覆盖暗色变量并加上 `color-scheme: dark;`（防止圆角外透明背景在深色页下泛白角；梨园正式聊天和 `card_preview` 都会实时同步 `data-theme="dark"|"light"`）。
   - 不要在默认 `:root` 里单写 `color-scheme: dark`，避免浅色主题下被误判为纯暗色卡。
4. **强制 390px 手机窄屏与健壮性**：
   - 卡片网格用 `grid-template-columns: repeat(auto-fit, minmax(120px, 1fr))` 或 `@media (max-width: 480px)` 回落单/双列；长文本加 `overflow-wrap: anywhere`；表格外包 `overflow-x: auto`。
   - 内联 `<script>` 统一用 IIFE `(function(){ ... })();` 包裹、优先使用 `/* */` 注释、用 `try { ... } catch` 兜底，数据为空时展示简洁可读的空状态而不是空白或 `undefined`。

## 四、必走验收闭环（写完前端绝不盲交）

1. 先调 `card_check` 确认 `ui/rules.json`、`ui/*.html` 标签闭合与内联 `<script>` 零语法错。
2. 调 `card_preview` **串行逐个**核验 **亮色**（`theme: "light"`）、**暗色**（`theme: "dark"`）与 **手机窄屏**（`viewportWidth: 390`），并传 `interactions` 实测展开折叠、切 Tab 或点选按钮（勿同一轮并发多个 `card_preview`）。
3. 核对回执：`blockingIssues` 与 `errors` 为空、`horizontalOverflowPx <= 4`、`verticalClipPx <= 8`；直接查看附带截图检查配色对比度、留白对齐、暗色文字可读性与窄屏排版（卡片右上角折叠按钮可留适当右侧内距，避免与宿主悬浮「源码」角标贴近），发现瑕疵立即用 `edit` 修完复测。
