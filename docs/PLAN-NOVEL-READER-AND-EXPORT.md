# 小说阅读器重设计、一键拼接多格式导出导入与对话目录方案

> 2026-11-30 立项实施。覆盖写作（小说）模式中间章节阅读器重构、章节导入替换与一键拼接导出、用户章节操作向 Agent 的讨论流回放感知，以及 GitHub Issue `#24`（扮演模式楼层目录导航、带目录单文件离线 `.html` 导出、项目 `.zip` 重新导入前端入口）。

---

## 一、整体性思考与铁律自检（CLAUDE.md 铁律四）

1. **问题的全集是什么？**
   - **长篇内容的阅读与定位**：梨园承载两类长篇创作产物——写作模式下的章节文件序列（`正文/*.md`）与扮演模式下的长对话楼层流。两者在篇幅增长后均需要「可展开的目录导航 + 沉浸式阅读排版 + 离线脱离服务端收藏/分享」。
   - **外部精修与导回闭环**：创作者在小说模式下不仅需要把章节或整本书导出为通用格式（`.txt` / `.md` / 离线 `.html` / `.zip`），还经常在外部编辑器修改某一章后重新导回，并替换/删除被废弃的旧章节；这一套增、删、改、导操作必须完整记入快照历史，且让协作 Agent 在后续轮次明确知晓用户做了哪些改动。
   - **项目归档包双向流转**：项目 `.zip` 既有导出（`GET /api/chats/export`），也必须在重构后的角色卡历史栏与左栏目录树上提供对称的导入入口（`POST /api/chats/import`）。

2. **现有机制里谁该对它负责？**
   - **章节真相与快照仓**：`src/stage/story-history.ts`（`StoryHistory` + `STORY_CHECKPOINT_TYPE`）唯一负责 `正文/` 目录快照、清单差异（`added / modified / renamed / removed`）与行级 diff。
   - **Agent 对用户章节操作的感知**：`src/conversation-mode.ts` 的 `authoringHistory()` 是写作模式讨论历史的唯一回放出口。此前 `editStoryFile` 已将 `author: "user"` 的 `liyuan-story-checkpoint` 写入会话树，但 `authoringHistory()` 漏了回放该条目，导致 Agent 在对话上下文里看不到用户在两轮之间的手改/删章/导入操作。在 `authoringHistory()` 中补齐 `author === "user"` 检查点的纯事实回放即可打通，无需新增任何注入通道或系统提示词。
   - **多格式拼接与离线 HTML 生成**：新增纯函数模块 `src/novel-export.ts`，统一负责将「小说章节序列」或「扮演对话楼层流」编译为 `.txt`、`.md`、自包含带目录 `.html` 与章节 `.zip`，供 CLI（`/export`）、REST 接口与单测同源调用。
   - **前端阅读器与目录交互**：写作模式由 `web/src/components/StoryPane.tsx` 负责；扮演模式楼层目录与导出由轻量抽屉组件 `web/src/components/ChatOutlineDrawer.tsx` 负责；项目 `.zip` 导入挂载于 `CardHistoryPane`（`CardPanel.tsx`）与 `FileExplorerSidebar.tsx`。

3. **铁律复核**：
   - **铁律一（禁堆叠提示词）**：`SYSTEM.md`、`AGENT_APPEND_SYSTEM.md` 等全部送模提示词文件 **0 改动**。
   - **铁律二（禁堆叠注入）**：不新增注入点；仅在既有 `authoringHistory()` 回放流中还原会话树上已存在的用户操作检查点事实条目，且自然参与后续讨论压缩。
   - **铁律三（禁堆叠识别器/名单）**：章节排序严格沿用文件名字典序，变更集严格来自 SHA256 清单比对（`diffManifests`），不引入任何猜章名的启发式正则名单。

---

## 二、后端、引擎与 CLI 设计（先 CLI/引擎后前端）

### 2.1 用户章节操作原子批处理与 Agent 回放感知

1. **原子批处理接口 `POST /api/story/batch`**（`server/rest.ts` + `server/main.ts` `applyStoryBatch`）：
   - 请求体：
     ```ts
     interface StoryBatchInput {
       /** 写入或覆盖的章节（外部 .txt 导入时前端/后端归一化为合法 .md 文件名） */
       upserts?: Array<{ name: string; text: string }>;
       /** 重命名的章节 */
       renames?: Array<{ from: string; to: string }>;
       /** 显式删除的旧章节（如导入新修订章后勾选删除被替换的旧章） */
       deletes?: string[];
       /** 用户操作摘要（缺省根据实际动作自动生成，如「导入 003-夜雨精修.md 并删除旧章 003-夜雨初稿.md」） */
       message?: string;
     }
     ```
   - 执行顺序（同一次磁盘变更、单条检查点提交）：
     1. 校验当前为 `agent` 子项目且非流式生成中，校验所有目标文件名符合 `STORY_FILE_NAME_RE`（无路径穿越、非隐藏文件、`.md` 后缀）；
     2. 先执行 `renames`（同目录改名），再执行 `deletes`（移除指定旧章），最后写入 `upserts`；
     3. 调用 `new StoryHistory(chatDir).commit({ author: "user", message })` 生成单条原子 `Checkpoint`（内含完整 `changed: { added, modified, renamed, removed }` 与 SHA256 对象备份）；
     4. 若产生有效变更，向当前 `sessionManager` 追加 `STORY_CHECKPOINT_TYPE` 自定义条目并 `resyncAll()` 广播最新目录与检查点。
   - 保留既有 `POST /api/story/edit` 兼容单文件编辑与删除。

2. **讨论历史回放打通（`src/conversation-mode.ts` `authoringHistory`）**：
   - 在 `authoringHistory(branch)` 遍历条目时识别 `e.type === "custom" && e.customType === "liyuan-story-checkpoint"`：
   - 仅当 `data.author === "user"` 时（排除 `author === "agent"`，因 Agent 自身的 `write`/`edit` 工具调用已在 `liyuan-process` 中完整回放），生成一条客观事件消息：
     - 中文：`【用户正文操作】${msg}（${detail}）`
     - 英文：`[User Manuscript Action] ${msg} (${detail})`
     - 其中 `detail` 由 `changed` 字段格式化（新增/修改/改名/删除的具体文件名）。
   - 该消息作为标准讨论流的一部分，既让 Agent 下一拍立即获知用户导入、删改、重命名或回退了哪一章，又能在长对话触发 `planDiscussionCompaction` 时被自然摘要收纳。

### 2.2 一键拼接多格式导出引擎（`src/novel-export.ts`）

新建无副作用纯模块 `src/novel-export.ts`，提供两套导出构建器：

1. **`exportNovelManuscript(opts)`（写作模式章节拼接导出）**：
   - 输入：`title`（书名，默认项目名或角色卡名）、`author`（角色/用户名）、`chapters: Array<{ name: string; title: string; text: string; displayHtml?: string }>`、`format: "txt" | "md" | "html" | "zip"`、`includeChapterHeading?: boolean`。
   - 四种输出格式：
     - **`txt`**：UTF-8 纯文本一键拼接。顶部书名与章节总数说明，每章输出标准章头 `第 N 章 <title>`（若正文首行已含同名 `# 标题` 自动去重避免双标题），剥除 HTML 标签、注释与 Markdown 链接壳/粗斜体符号，保留干净自然段落，章间空两行分隔。
     - **`md`**：UTF-8 Markdown 一键拼接。顶部 `# <书名>`，各章按序拼接（若原文无一级/二级标题则自动补 `## 第 N 章 <title>`），章节之间以 `---` 分隔。
     - **`html`**：**单文件离线小说阅读器（零外部依赖）**。内联响应式 CSS（白瓷日间 / 雅黑夜间双主题变量、宋体/黑体切换、字号 `A-/A+` 调节）与原生轻量脚本（左侧可折叠章节目录、目录关键词过滤、单章/全书模式切换、阅读进度记忆），所有正文章节经安全转义与轻量 Markdown/段落排版内嵌于单文件内，双击即可在任意电脑或手机浏览器离线阅读。
     - **`zip`**：复用 `src/ziplite.ts` `buildZip()`，将选定章节原样打包为 `<文件名>.md`，同时附带一份 `全文拼接.txt` 方便开袋即读。

2. **`exportChatTranscript(opts)`（扮演模式对话记录导出，对应 Issue `#24`）**：
   - 输入：`title`、`charName`、`userName`、`turns: Array<{ floor: number; role: "user" | "assistant"; speaker: string; text: string; summary: string; timestamp?: number }>`、`format: "html" | "txt" | "md"`。
   - 三种输出格式：
     - **`html`**：**带楼层目录的单文件离线对话阅读页**。左侧可折叠楼层目录（`#1` `#2`… 角色标识 + 首句摘要 + 搜索框，点击跳楼层），右侧保留清晰的扮演对话排版（区分角色与用户发言、支持 Markdown 段落/引用/代码块与深浅色/字号切换），完全离线可用。
     - **`txt`**：小说化纯文本剧本/对话录，按楼层清晰分隔。
     - **`md`**：带二级楼层锚点与目录索引的 Markdown 归档。

3. **REST 导出接口与项目 `.zip` 导入修复**：
   - `GET /api/story/export?format=txt|md|html|zip&files=a.md,b.md`：导出当前写作项目全部或指定章节（缺省 `files` 导出整本全部章节），返回带 UTF-8 `Content-Disposition` 文件名的下载流。
   - `GET /api/session/export?format=html|txt|md`：从当前会话活动分支提取干净剧情楼层（复用 `storyBranch` + `prepareDisplayText` 剥离思考与后台块），返回对应格式下载流。
   - 修复 `src/cardspace.ts` `importChatZip`：将 `renameSync(root, dest)` 改为跨卷安全的递归拷贝 + 清理临时目录（消除 Docker 挂载卷 `EXDEV` 报错），并在 `POST /api/chats/import?card=` 支持指定目标角色卡。

4. **CLI 斜杠命令补齐（`src/commands.ts` + `server/main.ts`）**：
   - 新增 `/export [txt|md|html|zip]`（`mode: "all"`）：
     - 在 `--cli` 终端模式下，直接将当前写作项目的整本稿件（`agent` 模式）或当前扮演对话（`roleplay` 模式）按指定格式（默认 `html`，小说默认可选 `txt`/`html`）写入当前项目目录 `导出/<书名-时间戳>.<ext>` 并输出落盘路径；
     - 在 Web 输入框执行 `/export [format]` 时，直接触发对应格式的浏览器文件下载。

---

## 三、前端交互与视觉设计

### 3.1 写作模式中间区域：小说阅读器重设计（`web/src/components/StoryPane.tsx`）

摒弃原本「头顶横排胶囊挤一团 + 全文硬滚到底 + 只有编辑钮」的简陋形态，重构为标准现代小说阅读器结构：

1. **顶部阅读控制栏（`.story-head`，维持 38px 高度与右栏讨论头像素级对齐）**：
   - **左区**：
     - 手机端 `← 讨论` 返回钮；
     - **`[☰ 目录 · N章]` 触发按钮**（左栏目录展开时呈朱砂高亮激活态；点击一键展开/收起阅读器内嵌目录栏）。
   - **中区**：显示当前聚焦章节标题（单章模式）或总字数微标 `N 章 · M 字`（空间不足自动优雅省略）。
   - **右区工具簇**：
     - **阅读模式切换** `[分章 | 连读]`：默认「分章」每次专注呈现一章，底部配标准小说翻页条；切「连读」则上下贯通滚动并通过滚动监听自动同步目录高亮（手机端收纳至 `[Aa]` 阅读设置首行，释放顶栏横向空间以确保 `375px` 窄屏单行零溢出）；
     - **`[Aa]` 阅读设置气泡**：提供阅读模式（`分章 / 连读`）、字号（`14 / 16 / 18 / 20px`）、行距（`紧凑 1.7 / 标准 1.95 / 舒朗 2.2`）、版心宽度（`适中 680px / 宽幅 840px / 满幅`）、字体（`衬线宋 / 系统黑体`）调节，偏好保存在 `localStorage`；
     - **`[导入]`** 与 **`[导出]`** 按钮：通过 `createPortal(..., document.body)` 挂载在顶层（脱离 `.story-pane` 的 `isolation: isolate` 层叠上下文），在手机端呈现为贴底半屏卡片。
     - **`[正文 | 历史 N]`** 页签切换 + 最右收起/展开讨论栏折叠钮。

2. **点击展开的独立章节目录栏（`.story-toc-drawer`）**：
   - 位于 `.story-pane-inner` 主体左侧（宽 `244px`，桌面端平立分栏推开正文，当阅读器总宽 `< 640px` 时自动退化为带轻遮罩的抽屉浮层，绝不把正文挤成细条）。
   - **目录顶栏**：`章节目录` + `[＋ 新建章]` 按钮；章节数 ≥ 4 时显示紧凑搜索框过滤章名。
   - **目录列表**：每行展示两位序号（`01`）、章标题、字数微标；当前章左侧朱砂竖线 + 柔底高亮；行悬停显示快捷操作（原地改名、单章导出 `.txt`、删除本章）。

3. **正文章节画布与底部翻页器**：
   - **章节眉标**：顶部小号序标 `第 N 章` + 大号衬线章标题 + 副信息行（文件名徽标、字数、更新时间，以及右侧轻量 `[编辑] [改名] [导出本章] [删除]` 操作组）。
   - **新建章 / 内联改名**：支持直接在阅读器里新建空白章或重命名调整章节字典序（如把 `003-xxx.md` 改为 `002-xxx.md`），立即落用户检查点。
   - **导入章节与删旧章弹窗（`StoryImportModal`）**：
     - 支持拖拽或点选一个或多个 `.txt` / `.md` 文件；
     - 展示待导入文件列表，每个文件可编辑落盘 `.md` 章名（若原为 `.txt` 自动转 `.md`，并提供「自动补齐三位序号前缀」快捷按钮）；
     - 提供显式的 **「替换并删除旧章节（可选）」** 多选列表：例如用户在外部把第 2 章改写后另存为新文件导回时，可直接勾选旧的第 2 章一并删除；若目标文件名与现有章节同名，则明确提示「将覆盖同名章节并记入历史 diff」；
     - 底部可填写一句备注（选填），点击确认后调用 `POST /api/story/batch` 原子提交，历史页签与讨论流立即出现该次用户操作卡片，Agent 下一轮自动感知。
   - **分章底栏翻页器（`.story-pager`）**：章尾居中排列 `[← 上一章]`、`[☰ 目录 (k/N)]`、`[下一章 →]`，点击翻章自动平滑回到阅读器顶部。

### 3.2 扮演模式：可折叠对话目录导航 + 离线导出（Issue `#24`）

1. **入口位置**：在顶栏右侧（`.tb-side-right`，用户角色气泡左侧），当处于非欢迎页的对话会话时，提供两个极简图标按钮（与顶栏 `.tb-btn` 完全同规格，不破坏三段顶栏平衡）：
   - **`[目录]`（楼层导航）**：点击在聊天区右侧/浮层展开 `280px` 紧凑楼层目录抽屉（`ChatOutlineDrawer`），列出当前对话所有楼层（`#0 开场`、`#1 你`、`#2 角色`… 提取首行纯文本摘要与字数），支持「全部 / 仅看角色 / 仅看我」筛选与关键词搜索，点击任一楼层平滑滚动至对应气泡 `#msg-<idx>` 并做 1.2s 柔光高亮提示。
   - **抽屉顶部内置 `[导出对话]` 快捷栏**：一键将当前对话导出为 **带目录单文件 `.html`**（默认推荐）、**纯文本 `.txt`**、**Markdown `.md`** 或 **完整项目 `.zip`**。

### 3.3 项目 `.zip` 重新导入入口补齐（Issue `#24`）

1. **`CardHistoryPane`（角色卡 420px 历史记录栏）**：在「新建扮演对话 / 新建写作对话」动作条旁增设 **`[导入项目 .zip]`** 按钮（隐藏 `<input type="file" accept=".zip">`），调用 `POST /api/chats/import?card=<cardPath>`，导入成功后自动刷新该卡项目列表并弹出成功提示。
2. **`FileExplorerSidebar`（左栏文件浏览器）**：在具体角色卡右键菜单、`扮演对话` 与 `写作对话` 目录右键菜单中补上 **「导入项目（.zip）」**，与项目右键菜单中的「导出项目（.zip）」形成完整对称闭环。

---

## 四、实施步骤与验收标准

1. **后端与 CLI 落地**：
   - 新增 `src/novel-export.ts`；
   - 修改 `src/conversation-mode.ts`（`authoringHistory` 回放用户检查点）、`src/cardspace.ts`（跨卷安全 `importChatZip`）、`src/commands.ts`（`/export`）、`server/rest.ts` 与 `server/main.ts`（`POST /api/story/batch`、`GET /api/story/export`、`GET /api/session/export`、`POST /api/chats/import?card=`、CLI `/export`）。
2. **前端与多语言落地**：
   - 重构 `web/src/components/StoryPane.tsx`；新增 `web/src/components/ChatOutlineDrawer.tsx`；补齐 `CardPanel.tsx` 与 `FileExplorerSidebar.tsx` 项目 `.zip` 导入；挂载 `App.tsx` 与 `app.css` 主题适配样式；同步补齐 `src/i18n/en/*` 与 `web/src/i18n/en/app.ts` 英文词条。
3. **验证清单**：
   - 单元测试：`test/novel-export.test.ts`（覆盖 `.txt`/`.md`/`.html`/`.zip` 拼接导出、对话导出、`StoryBatch` 增改删原子检查点、`authoringHistory` 向 Agent 回放用户章节操作、跨卡项目 zip 导入）+ `test/i18n*.test.ts` + 既有 `agent-mode` / `workspace-fs` 测试全绿；
   - CLI 实测：隔离数据根下验证导出原语与 REST/CLI 链路；
   - 真浏览器视觉审图验收（铁律）：启动隔离实例，用 Playwright 在 **白昼 + 暗黑** 两种主题下逐张实拍「小说阅读器默认分章态」「展开章节目录栏态」「阅读排版 Aa 气泡态」「导入章节并勾选删除旧章弹窗态」「一键拼接多格式导出弹窗态」「历史检查点记录态」「扮演模式楼层目录抽屉态」「角色卡历史栏导入项目 zip 入口态」，并用 `Read` 工具逐张肉眼审图确认无排版错位、无文字裁切、无遮挡后清理临时截图交付。
