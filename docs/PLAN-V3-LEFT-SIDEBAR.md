# PLAN-V3-LEFT-SIDEBAR — 前端左栏三段式重构与双域混合文件浏览器执行文档

> **状态**：**已全面完成并演进收口（2026-12-20 双域左栏 + L1→L2→L3 抽屉；2026-12-21 移除文中早期 `@助手`；2026-12-26 原 `NativePresetPanel` 与工作区 `AGENTS.md`/`APPEND_SYSTEM.md` 热注入已拆除并替换为纵向 3 节点 `PresetPanel` + 三板块方案快照；2026-12-27~28 彻底取消定时弹回的 `HomePage`/`visit.ts`，重排总览顶部两步选卡「新增角色卡工作区」卡片、顶栏直达新建对话与 L2「世界书」→ 右侧 L3「世界书仓库」并排挂载，同步完成全站防丢稿、状态收口与响应式修复）**
> **目标**：将左侧栏重整为边界清晰的**双域架构（`[ 全局空间 | 工作区 ]`）**：首次安装默认落「全局空间」引导先配模型与身份，并统一收口五大全局共享仓库（Agent 只读）；切到「工作区」则以创作工坊视角驱动逐级功能抽屉（`WorkspaceDrawers.tsx`），同时保留一键切换 1:1 原始文件浏览器的逃生舱。

---

## 一、现行左栏病灶审计（基于源码逐行核查）

1. **585px 固定杂项挤压核心文件树**：
   - [App.tsx](../web/src/App.tsx#L2650-L2993) 顶部堆叠 `48px` 品牌头 + `wb-nav`（4 个全局导航项 + 常态展开的「面板」文件夹，约 `230px`）+ `42px` 底栏；
   - [FileExplorerSidebar.tsx](../web/src/components/FileExplorerSidebar.tsx#L548-L873) 内再叠加工作区下拉框 + **7 枚换行操作胶囊**（`表单视图 / 克隆 / 历史 / 改名 / 酒馆记录 / 导出 / 删`，约 `100px`）+ 固定锁底的 `165px`「共享资源库与身份」区；
   - 在 768–900px 常见笔电屏幕下，真正主角「工作区文件树」仅剩不到 `200px` 可视高度。
2. **层级归属严重倒挂与撕裂**：
   - 同属「工作区外全局仓库」的资产被撕在两端：`预设库`（`assets/presets/`）和 `扩展/技能`（`skills/`）放在最顶部，而 `角色卡库`、`共享世界书库`、`资料与上传` 塞在最底部；
   - 归属于「当前工作区」的运行态 `面板`（局内状态 + `agentPanels[]`）反向悬在工作区切换器上方；
   - 工作区 `preset/` 与共享 `assets/presets/` 挤在同一入口，工作区快捷视图与危险操作（删除）平铺在一起。
3. **全局仓库未发挥已有的文件浏览器与大 JSON 能力**：
   - 后端 [server/rest-workspace.ts](../server/rest-workspace.ts#L114-L460) 和 [src/workspace-fs.ts](../src/workspace-fs.ts#L82-L87) 已原生实现 `scope=library`（`cards` / `lorebooks` / `presets`）的全套 `/api/fs/*`（含 `json-query`），且 [FileViewerCenter.tsx](../web/src/components/FileViewerCenter.tsx#L77-L445) 已对 `library:lorebooks/*.md` 自动挂载 `LoreEntryEditor`、对 `*.json` 自动挂载 `JsonExplorerView`；
   - 但左栏目前只把「资料与上传」接进了文件浏览器，其余全局仓库（尤其是 `assets/presets/*.json` 原始酒馆预设素材）在左栏里完全不可展开浏览，也无法直接点 `@` 引用给 Agent。
4. **3 处底层小断口与 1 处状态 Bug**：
   - `src/workspace-fs.ts` 与 `server/rest-workspace.ts` 的 `library` 作用域缺少 `"skills"`（全局 `skills/` 目录）；
   - [web/src/attachments.ts](../web/src/attachments.ts#L35-L103) 的 `isAttachPath` 仅认 `.liyuan-uploads/`、`.liyuan-media/`、`cards/`，不认 `assets/` 与 `skills/`，导致引用全局仓库文件无法进入待发送附件胶囊；且 `attachmentUrl` 对 V3 工作区 `cards/<wsId>/<relPath>` 仍错误拼接旧 V2 `scope=card`；
   - `NativePresetPanel`（`workspace` vs `library`）与 `PowersPanel`（`skills` vs `mcp`）缺少从外部入口指定初始页签的联动，无法区分「工作区预设控盘」与「全局预设库管理」、或「MCP」与「全局技能库」；
   - `App.tsx:466` 的 `openLeft()` 未复位 `centerDenylist`，导致打开命令黑名单后再切左栏板块会被遗留浮层挡住。

---

## 二、V3 左栏第一性原理与信息架构

### 2.1 三大严格边界

| 层级 | 范围与归属 | Agent 权限 | 左栏呈现形态 |
|---|---|---|---|
| **段 1 · 引擎控制面** | 与单个工作区、文件库无关的全局引擎配置 | 无关 | 顶部单行 3 列紧凑胶囊（`模型设置` / `提示词` / `MCP`），只占 `~42px` |
| **段 2 · 当前工作区（局部）** | `cards/<wsId>/` 整套明文项目、会话与局内面板 | 写作 / `@助手` 完全读写（`.liyuan/` 禁写）；扮演只读白名单 | 单轴主滚动区上半部：切换器 + `⋯` 更多菜单 + 3 键视图条（`预设控盘` / `卡表单` / `历史`）+ 折叠 `会话` + 折叠 `局内面板` + **完整 1:1 工作区文件树** |
| **段 3 · 全局共享仓库（工作区外）** | `assets/{cards,lorebooks,presets}`、`skills/`、`.liyuan-{uploads,media}/` + 身份设定 | 写作 / `@助手` **只读免弹窗**（防改脏母本，按值复制或读取参考） | 单轴主滚动区下半部：**5 大全局仓库混合式真实文件树（默认全折叠、按需懒加载）** + 紧凑 2 键 `身份设定`（`用户角色` / `助手`） |
| **底栏（固定）** | 界面与系统级杂项 | 无关 | 固定 `40px`：`主题` / `设置` / `关于` + 中英切换 |

### 2.2 线框布局

```text
┌──────────────────────────────────────────┐
│ [梨园 Logo] 梨园                          │  品牌头 (44px，点回欢迎页)
├──────────────────────────────────────────┤
│ [模型设置]     [提示词]        [MCP]      │  段 1：引擎控制面（单行 3 键）
├══════════════════════════════════════════┤
│ ═══ 主滚动区（段 2 + 段 3 共用单轴滚动）═══ │
│                                          │
│ [▼ 当前工作区名               ] [+] [⋯]  │  工作区切换 + 新建 + 「⋯」收纳 6 项维护操作
│ [预设控盘]      [卡表单]      [版本历史]   │  工作区 3 个结构化视图入口（单行不换行）
│                                          │
│ ▸ 会话 (3) · 当前会话名           [🕸][+] │  折叠默认紧凑显示当前会话；展开列全部
│ ▸ 局内面板 (1)                    [↑][↓]  │  从顶栏归位：局内状态 + agentPanels[]
│                                          │
│ ▼ 工作区文件            [+][📁][↑][⊟][⟳][↗]│  主角：1:1 真实工作区文件浏览器
│   [🔍 筛选工作区文件…]                    │
│   📄 cover.png                           │
│   📄 card.json                           │
│   📄 AGENTS.md                [常驻]      │
│   📄 APPEND_SYSTEM.md         [常驻]      │
│   ▸ 📁 preset/               [控盘][@]   │  展开见 preset.json / *.md / skills/
│   ▸ 📁 profile/                          │  悬停支持：浏览目录 / 新建 / 引用(@) / 改名
│   ▸ 📁 greetings/                        │
│   ▸ 📁 lore/                             │
│   ▸ 📁 panels/                           │
│   ▸ 📁 ui/ / scripts/ / memory/ / story/ │
│                                          │
│ ── 全局共享仓库 · Agent 只读 ───────────  │  段 3：混合式真实文件树（默认全折叠）
│ ▸ 📦 角色卡库                     [管理]  │  assets/cards/      → 展开见 .png/.json 原包
│ ▸ 📖 世界书仓库                   [管理]  │  assets/lorebooks/  → 展开见书目录与 *.md
│ ▸ 🎛 预设库                       [管理]  │  assets/presets/    → 展开见原生预设包目录
│ ▸ 🧩 全局技能库                   [管理]  │  skills/            → 展开见 */SKILL.md
│ ▸ 📁 素材与上传                   [画廊]  │  uploads/ & media/  → 展开见全部上传/媒体
│                                          │
│ ── 身份设定 ────────────────────────────  │  与文件库区分的紧凑 2 键
│ [👤 用户角色]          [🤖 助手 · 名称]   │
├══════════════════════════════════════════┤
│ [主题]  [设置]  [关于]             [中/EN]│  固定底栏 (40px)
└──────────────────────────────────────────┘
```

### 2.3 统一交互约定

1. **「⋯」工作区维护菜单（消灭 7 枚换行药丸）**：
   - 点击工作区切换器右侧 `⋯` 展开精简弹出菜单（点外区或 `Esc` 自动关闭）：
     - `克隆工作区`
     - `重命名工作区`
     - 分隔线
     - `导入酒馆记录（ST.jsonl）`
     - `导入迁移包（.liyuan-ws.zip）`
     - `导出迁移包（.liyuan-ws.zip）`
     - 分隔线（工作区数 > 1 时显示）
     - `删除工作区`（保留二次确认，防止误删）
2. **工作区文件树交互**：
   - 默认仅收拢展示一级目录与核心文件（初始仅展开 `profile` 与 `lore`，避免初次进入拉太长；保留 `展开全部/收起全部` 一键切换）；
   - 点击目录行 = 展开/折叠；点击文件行 = 中栏 `FileViewerCenter` 打开（Markdown 渲染+编辑、HTML/面板即时预览、Lore Frontmatter 表单、JSON/JSONL 自动走 `JsonExplorerView`）；
   - `hotInject` 文档显示精致「常驻」小标签；`preset/` 目录行额外带「控盘」快捷钮直达 `NativePresetPanel` 的工作区页签；
   - 节点悬停动作：目录提供「画廊浏览 / 新建文件 / 引用到对话 `@` / 重命名」，文件提供「引用到对话 `@` / 重命名」。
3. **全局共享仓库统一混合交互**：
   - **5 个仓库默认全部折叠**，首次点击某仓库根行时才发起 `/api/fs/tree` 懒加载并缓存（`fsRevision` / `watchTick` 变化时静默刷新已展开仓库，绝不拖慢首屏）；
   - **点根行** = 展开/折叠该仓库的真实磁盘文件树；
   - **点右侧 `[管理]` / `[画廊]`** = 打开对应的结构化管理面板（`CardPanel` / `LorebookPanel` / `NativePresetPanel(library)` / `PowersPanel(skills)` / `FileViewerCenter(uploads)`）；
   - **点任意子文件** = 直接在中栏 `FileViewerCenter` 打开（例如点 `assets/presets/xxx.json` 直接启动 `JsonExplorerView` 懒分块浏览，点 `assets/lorebooks/某书/001.md` 启动 `LoreEntryEditor`，点 `assets/cards/xxx.png` 大图查看）；
   - **点任意子文件/目录的 `@` 钮** = 调用 `onQuoteRef`，通过增强后的 `attachments.ts` **以附件胶囊形式附入当前输入框**（同时兼容扮演、写作与 `@助手`），Agent 直接用只读 `read` / `json_query` 读取，免弹窗；
   - **大仓库防刷屏**：全局仓库任意一层超过 `12` 个同级节点时，默认只渲染前 `12` 项并在末尾显示「展开其余 N 项 / 收起」，避免 100+ 角色卡或世界书撑爆左栏。
4. **视觉风格与响应规范**：
   - 严守梨园「白瓷·朱砂」设计系统（`--surface`、`--surface-dim`、`--hairline`、`--accent`、`--accent-wash`、`--text-strong`、`--text-soft`），**零蓝紫色、零 emoji 图标、零 `!important`**，所有图标均出自 [web/src/components/icons.tsx](../web/src/components/icons.tsx)；
   - 移动端（`<= 999px`）复用既有左抽屉滑出壳，触控设备上悬停动作自动可见，点选文件或管理面板后自动收起左抽屉。

---

## 三、精确改动文件清单

### 阶段 3：后端/协议极小闭环补齐（不改系统提示词）
1. [src/workspace-fs.ts](../src/workspace-fs.ts)：
   - `FsScope` 的 `library.lib` 联合类型增加 `"skills"`；
   - `resolveFsScopeTarget` 的 `scope.kind === "library"` 分支增加 `scope.lib === "skills" ? "skills" : ...`。
2. [server/rest-workspace.ts](../server/rest-workspace.ts)：
   - `parseV3FsScope` 放行 `libParam === "skills"`。
3. [test/workspace-fs.test.ts](../test/workspace-fs.test.ts)：
   - 补一条覆盖 `library: "skills"` 与 `library: "presets"` 目录树扫描、真实 `diskPath` 与只读/读取行为的单元测试。
4. [web/src/api.ts](../web/src/api.ts)：
   - `FsScope` 同步增加 `"skills"`；
   - `formatFsDiskPath` 对 `scope.kind === "library" && scope.lib === "skills"` 返回 `skills` / `skills/<rel>`。
5. [web/src/attachments.ts](../web/src/attachments.ts)：
   - 新增 `ASSETS_DIR = "assets/"`、`SKILLS_DIR = "skills/"`；`AttachmentView.kind` 扩展 `"library"`；
   - `isAttachPath` 放行 `assets/` 与 `skills/`；
   - `toAttachmentView` 正确提取 `assets/` / `skills/` 文件名与图片/目录标识；
   - `attachmentUrl`：
     - `assets/{cards,lorebooks,presets}/<rel>` → `/api/fs/raw?scope=library&lib=<lib>&path=<rel>`；
     - `skills/<rel>` → `/api/fs/raw?scope=library&lib=skills&path=<rel>`；
     - `cards/<wsId>/<rel>`（非 V2 `扮演对话|写作对话|对话` 路径）→ `/api/fs/raw?scope=workspace&workspace=<wsId>&path=<rel>`。

### 阶段 4：V3 新左栏实现、面板页签直达与样式/i18n
6. [web/src/components/NativePresetPanel.tsx](../web/src/components/NativePresetPanel.tsx) & [web/src/components/PresetPanel.tsx](../web/src/components/PresetPanel.tsx)：
   - 新增可选 `initialTab?: "workspace" | "library"` 与 `tabRequestKey?: number`，每次外部请求切页签时同步切换 `NativePresetPanel` 内部 `tab`（并清理不匹配的 `editorTarget`）。
7. [web/src/components/PowersPanel.tsx](../web/src/components/PowersPanel.tsx)：
   - 新增可选 `initialTab?: "skills" | "mcp"` 与 `tabRequestKey?: number`，外部入口可精准直达 `MCP` 或 `技能`。
8. [web/src/components/FileExplorerSidebar.tsx](../web/src/components/FileExplorerSidebar.tsx)：
   - 重构为完整的「工作区局部 + 工作区外全局仓库」双域混合文件浏览器：
     - 承接 `agentPanels`、`rightPanel`、`floatPanel`、`panelBusy`、`onToggleRightPanel`、`onImportPanelsFile`、`onExportPanels`、`onDeleteAgentPanel`（把局内面板归位到工作区段内）；
     - 承接 `presetWsActive`、`presetLibActive`、`skillsLibActive`、`onOpenWorkspacePreset`、`onOpenPresetLibrary`、`onOpenSkillLibrary`；
     - 实现工作区 `⋯` 弹出维护菜单、3 键视图条、紧凑会话条、局内面板条、完整局部文件树（含「常驻」徽标与 `preset/` 控盘直达钮）；
     - 实现 5 大全局共享仓库（`角色卡库` / `世界书仓库` / `预设库` / `全局技能库` / `素材与上传`）懒加载真实文件树 + 12 项折叠展开 + `@` 引用 + `[管理]`/`[画廊]` 直达钮 + 底部 `身份设定`。
9. [web/src/App.tsx](../web/src/App.tsx)：
   - 顶区 `wb-nav` 瘦身为 3 列单行引擎控制面（`模型设置` / `提示词` / `MCP`），移除原硬编码的 `wb-panels-folder`；
   - 新增 `presetInitialTab` / `presetTabTick` 与 `powersInitialTab` / `powersTabTick` 状态，精准分流 `工作区预设控盘` / `全局预设库` / `MCP` / `全局技能库`；
   - `openLeft()` 补齐 `setCenterDenylist(false)` 修复遮挡 Bug；
   - `onSelectFs` 对重复点击同一目录根（如 `uploads`）保持可收起体验。
10. [web/src/components/WorkspaceV3.css](../web/src/components/WorkspaceV3.css) & [web/src/app.css](../web/src/app.css)：
    - 新增 `.v3-ctrl-strip`、`.v3-ws-menu*`、`.v3-ws-views`、`.v3-acc-*`、`.v3-lib-*`、`.v3-id-strip`、`.v3-hot-tag` 等语义化、零 `!important` 样式，完整适配浅色/深色主题变量与移动端触控。
11. [web/src/i18n/en/app.ts](../web/src/i18n/en/app.ts) / [web/src/i18n/en/workspace.ts](../web/src/i18n/en/workspace.ts)：
    - 补齐所有新增中文文案的英文翻译，清理删去旧文案带来的死键。

---

## 四、验收标准

1. **静态与自动化校验全绿**：
   - `npm --prefix web run typecheck` → 0 错误
   - `npm --prefix web run build` → 0 错误
   - `node scripts/i18n-check.mjs` → 0 未包裹 / 0 死键 / 0 缺英文
   - `node --test test/*.test.ts` → 全部通过（含新增 `library: "skills"` 单测）
2. **隔离真浏览器实拍审图（绝不碰用户真实数据与 7620 端口）**：
   - 在临时数据根预置：工作区（含 `preset/preset.json`、`profile/`、`lore/`、`memory/ST.jsonl`）、`assets/cards/` 原包、`assets/lorebooks/` 书、`assets/presets/default/`、`skills/preset-authoring/SKILL.md`、`.liyuan-uploads/` 素材；
   - 独立端口启动真服务，用无头 Chrome Playwright 实测并截 4 张图经 `read_file` 逐张肉眼审图：
     1. 桌面端（1440×900）浅色主题：双域左栏全貌 + 展开工坊抽屉与 1:1 原始文件树；
     2. 桌面端（1440×900）深色主题：展开 `预设库` / `世界书仓库` 树、点击 JSON 在中栏 `JsonDocReader` 打开、点击 `@` 引用到输入框生成附件胶囊；
     3. 桌面端点击「本局预设」直达预设工作台工作区副本 vs 点「预设库」直达共享库母本；
     4. 手机端（390×844）浅色主题：展开左侧抽屉确认零溢出、按钮热区清晰。
   - 验收完毕立即清理全部临时脚本与截图。

---

## 五、2026-12-17 ~ 12-19 演进与收口记录（现行线上形态）

在初版三段式单轴滚动画面的基础上，经多轮真机体验与审图，最终定型为以下形态：

1. **顶栏双域切换 + 首次默认引导「全局空间」**：
   - 取消上下堆叠，改为顶部分段切换 **`[ 全局空间 | 工作区 ]`**；首次安装（无 `localStorage["liyuan.sidebarDomain"]`）默认进入 **`全局空间`**，让用户先完成模型渠道配置。
   - 「全局空间」内废除旧 3+2 杂乱方块按钮，统一采用 `.v3-studio-group` / `.v3-studio-nav-row` 风格分为 **`引擎配置`**（`模型设置` / `提示词` / `MCP`）、**`身份设定`**（`用户角色` / `助手设定`）与 **`公共素材库`**（`角色卡库` / `世界书仓库` / `预设库` / `全局技能库` / `素材与上传`，带 `Agent 只读` 标记及 1:1 树开关）。
   - `模型设置` 行复用 `/api/models` 缓存，过滤运行时 `id === "unknown"` 占位符，未配置时高亮朱砂 **`未配置`** 徽标，已配置则展示当前模型名；`助手设定` 徽标过滤中英默认名 `"助手"` / `"Assistant"`。
2. **「工作区」创作工坊化 + 1:1 原始文件逃生舱 + 直观去向映射**：
   - 工作区默认展示创作工坊分组导航（`剧情与演出` / `剧本与设定` / `预设与产物`），点击项以**半宽 L1→L2→L3 逐级功能抽屉**（`web/src/components/WorkspaceDrawers.tsx`）平滑展开，不再粗暴撑满或直接丢进裸文件列表；右上角保留一键切换 `1:1 原始文件` 逃生舱。
   - [web/src/fsDisplay.ts](../web/src/fsDisplay.ts) 提供系统目录/文件语义映射（对 `APPEND_SYSTEM.md`、`AGENTS.md`、`Skills（来自预设）`、`Skills（工作区）` 直接保留目标文件名表明去向，其余系统目录做中文映射，用户自建文件原样展示）。
   - 原「记忆与笔记」在前后端与系统提示词中全面统一更名为 **「文档与产物」**（`memory/` + 工作区根目录自建自由文档与多级文件夹，并收口根目录常驻 `APPEND_SYSTEM.md` / `AGENTS.md`）。
3. **关联管理页面同步大修与提速**：
   - **通用 4 视图 JSON 人类阅读器**（[JsonDocReader.tsx](../web/src/components/JsonDocReader.tsx)）：在 `FileViewerCenter` 内提供「阅读 / 表格 / 文档 / 结构树 + 源码」多视图浏览。
   - **重复世界书根因根治**：补齐 `skipIfDuplicate` 内容哈希去重与可逆清理，防止导入/开档挂载两份相同世界书。
   - **角色卡库（`CardPanel.tsx`）& 世界书仓库（`LorebookPanel.tsx`）**：列表冷启动分别提速 ~70× 与 ~20×，接入筛选/排序/拖拽导入/明文目录转换与 `AssetVault` 软删。
   - **宽屏聚合「预设工作台」（`NativePresetPanel.tsx`）**：合并「本局预设」与「共享预设库」，Tab 直命名 `控盘与采样` / `APPEND_SYSTEM.md` / `AGENTS.md` / `Skills`；同步在 `SkillLibrary.tsx` 与 `PresetPanel.tsx` 透出 **`来自预设`** 徽章与跨面板直达定位。
4. **2026-12-20 一次性清场收尾与全面 Review（已随 `bbf2519` 全部结案）**：
   - **V3 首页工作区化**（[HomePage.tsx](../web/src/components/HomePage.tsx) + [App.tsx](../web/src/App.tsx)）：新增「工作区」网格卡片（一键切换/新建空白/跳转卡库/导入 `.liyuan-ws.zip`），修复「全部会话」在全局域下不切工作区抽屉、多工作区安全滚动与 `welcome` 态锁顶防误滚底。
   - **剩余面板逐页审计收口**：
     - `ConnectPanel.tsx` & `FileExplorerSidebar.tsx`：底栏 `ComposerModelSwitch` 与左栏统一过滤 `unknown`/已删模型并补 `storyKey` 回落；接入 `useLocale()` 进 `modelStatus` / `globalLibs` / `visibleTree` 依赖根治 EN 切换中文残留；
     - `SettingsPanel.tsx` + `server/rest-workspace.ts`：新增 `GET / PUT /api/workspaces/sandbox-grants`，沙箱页签支持查看/撤销/清空当前工作区永久授权并联动工作区切换刷新；记忆区清理过时 V2 轮数/会话提示；
     - `PersonaPanel.tsx` 补 `topics: ["config", "models"]` 热刷新与孤儿 `btwModel` 防误闪；`FileViewerCenter.tsx` 素材画廊根视图平铺缩略图并隐藏无意义新建按钮；`PowersPanel.tsx` MCP 页签复核干净跳过；`ChatOutlineDrawer.tsx` 接通 V3 ZIP 导出并清理 `App.tsx` 2 处死 `streamMode === "authoring"`。
   - 经隔离 Chrome（浅/深/EN/设置/画廊/390px 手机端）目视审图与独立只读全面 Review（3 P1 + 6 P2 + 3 审图细节全修），全量验证通过（918/918 单测、2617 条 i18n 0 告警、Web 构建 0 错）。
5. **2026-12-21 平板体验补丁与交错时间线收口**：
   - `FileExplorerSidebar.tsx` & `WorkspaceV3.css`：移除全局空间「Agent 只读」冗余徽章，将双视角切换升级为醒目带文字胶囊按钮（`文件视图` / `返回工坊`）；
   - 同步配合 `PresetPanel.tsx` 局部提示词三端切签、`NativePresetPanel.tsx`「第三方预设素材」分区，以及 `Messages.tsx` 双轨交错时间线与受控过程折叠（936/936 单测、2,862 条 i18n 0 错、隔离 Chrome 亮/暗/900px 平板实拍验图通过）。
6. **2026-12-27 ~ 12-28 操控逻辑与高频入口打磨**：
   - **彻底取消 `HomePage.tsx` 与 `visit.ts`**：消除 30 分钟无活跃自动弹回首页卡片导致的「顶栏/底栏在工作区、舞台却被首页顶掉」冲突；点击左上角「梨园」Logo 改为关闭浮层并返回 `[工作区]` 总览，`UpdateChip` 迁至左栏头部。
   - **`[工作区]` 总览顶部重构**（`FileExplorerSidebar.tsx`、`WorkspaceV3.css`）：在 `新建独立会话` 上方放置与工作区名片头（`.v3-ws-hero`）同款的素白卡片 **`新增角色卡工作区`**，点击标题原地展开 `.v3-ws-picker-pop` 角色卡库下拉选单——**点选角色卡仅选中预览**（封面与标题同步切换、左侧 `+ 新增` 胶囊高亮），点击 **`+ 新增`** 才真正解包创建工作区并进入（从独立会话发起时默认进扮演模式）；下方胶囊顺次为 `[+ 新增] [↑ 导入] [▣ 角色卡库]`，卡片本身支持直接拖入 `.png`/`.json`/`.liyuan-ws.zip`。
   - **顶栏新建按钮作用域收口**（`App.tsx`）：移除顶栏 `+` 图标冗余下拉菜单，点击直接调用 `handleNewSessionInChat()` 在当前工作区新建对话；`[全局空间]` 同步保持纯引擎配置/身份/素材库定位（不混入独立会话入口）。
   - **L2「世界书」→ 右侧 L3「世界书仓库」并排挂载**（`WorkspaceDrawers.tsx`、`WorkspaceV3.css`）：原「共享库」按钮更名为 **`世界书仓库`**，点击不再跳离当前抽屉，而在右侧 L3 副栏展开 `LoreWarehouseSubPane`（搜索仓库全部世界书、拖放/点击导入 `.json`、行内展开带灯点条目预览、一键 `+ 挂载` 与二次确认移除并实时同步左侧 L2 标签与 L1 计数）。
   - **底层防丢稿与多端加固**：补齐编辑器未保存拦截、`Escape` 逐层关闭栈、顶栏常驻「局内状态」、扮演/写作独立阅读偏好与流式跟底/中止残稿恢复卡、`1000–1259px` 中屏与 `390px` 手机端层叠修复；同步修复 `server/rest.ts` 解除人设卡锁误覆写全局默认与 `server/main.ts` 独立数据目录自动探测 `productRoot` 及扮演新会话开场白主进程兜底播种。
