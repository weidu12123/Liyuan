# PLAN-CARD-TOOLS-V2：彻底解决 Agent 改卡与卡前端可视验收执行方案

> 2026-12-13 编写并已全部落地验收（五刀完成，本地 `web` 类型检查与构建通过、16 组回归单测 150/150 通过、隔离实机 Chrome + 多模态模型单轮闭环与亮/暗双主题截图复核通过；尚未提交或同步 `远程测试主机`）。
>
> **总目标**：彻底解决当前 agent 改卡的三大顽疾——① **看不到角色卡全貌**、② **改不动/改坏长模板与多资源**、③ **改完前端自以为好了实际呈现依然不对**。
>
> **总策略**：守住既有沙箱 4 条安全红线一步不退；借鉴 `vps-switch` 的极简正交后端工具哲学，将原 17-action 大杂烩 `card_project` + 残缺 `card_read` 重构为 **7 个高信息密度角色卡后端工具**（天然对齐梨园新内核的读写门禁与并发调度），并将前端预览升级为 **「真环境对齐 + 正则/协议管线追踪 + 浏览器几何硬体检 + 零 XSS 真视觉截图回传」** 的完整闭环。

---

## 一、现状代码诊断（真实代码落点取证）

经逐行核查 `src/sandbox.ts`、`src/paths.ts`、`src/tools/card.ts`、`src/card-authoring.ts`、`src/card-outline.ts`、`src/card-changes.ts`、`src/stage/agent.ts`、`src/stage/engine.ts`、`server/card-preview.ts`、`server/rest.ts`、`web/src/cardAuthoringPreview.ts`、`web/src/components/PreviewRunner.tsx`、`web/src/components/HtmlFrame.tsx` 与 `web/src/captureStory.ts`，确认造成当前改卡体验崩坏的 **8 处结构性根因**：

| # | 现状问题 | 真实代码落点 | 导致的故障形态 |
|---|---|---|---|
| 1 | **开局视野缺卡全貌，`card_read` 残缺误导** | `src/stage/agent.ts:20-57`；`src/tools/card.ts:42-102` | agent 开局只见正文目录与世界状态，不知道卡有哪些模块；调最直白的 `card_read` 只吐描述/开场白前 2000 字，完全隐藏世界书、正则、前端模板、脚本与 MVU |
| 2 | **`outline` 信息密度失衡且缺跨资源搜索** | `src/card-authoring.ts:650-660`；`src/card-outline.ts:77-222` | 默认 `outline` 只有板块条数无清单，`full=true` 在复杂卡上暴涨至 3.6 万字 JSON；没有 `card_search`，模型只能在 `regex-template-cb7ef592957fa757` 等哈希编号间盲读 |
| 3 | **沙箱锁死 `创作/` 写权限，而 `card_project` 无局部编辑** | `src/sandbox.ts:192-208, 410-417`；`src/card-authoring.ts:258-264` | 只要在子项目里（所有 `agent` 对话都有 `chatDir`），原生 `edit/write` 碰 `创作/sources/` 直接硬 `deny`；而被迫使用的 `card_project(write)` 只有**整篇全文覆写**，改两行 CSS 要重抄 2 万字模板，慢且极易截断改烂 |
| 4 | **分页 `read` 后整篇 `write` 会静默腰斩文件** | `src/card-authoring.ts:258-264, 679-688` | `read(offset=1, limit=200)` 只吐前 200 行却仍返回整文件 `hash`；模型若直接拿此 `hash` 调 `write`，校验放行并把 800 行前端砍剩 200 行 |
| 5 | **仪式繁琐（手动 `prepare` + 手抄 `buildHash`）且 17 action 混杂读写** | `src/tools/card.ts:250-290`；`src/stage/engine.ts:1606` | 未展开就报错“请先展开创作工程”；`apply` 必须先 `check` 再手抄 `buildHash`；一个工具塞 17 个动词，引擎还得靠 `CARD_PROJECT_READ_ACTIONS` 特判读写属性 |
| 6 | **`preview` 无截图、只凭“零 JS 报错”发假绿灯 `ok: true`** | `server/card-preview.ts:56-75`；`web/src/cardAuthoringPreview.ts:27`；`src/stage/engine.ts:2739-2742` | 预览只回 `elements/tags/height/text` 数字摘要，完全看不见错位、重叠、横向爆框、高度裁切、暗色黑底黑字；且 `runAuthoringTool` 回执写死只吐 `text`，不支持透传 `image` 块 |
| 7 | **预览环境与正式聊天渲染存在 5 处真实脱节** | `src/card-authoring.ts:610-616`；`web/src/cardAuthoringPreview.ts:41-73`；`web/src/components/HtmlFrame.tsx:72-237` | ① **`previewCardProject` 漏传当前活跃预设 `presetRaw`**，预览少跑预设显示正则；② 预览壳写死浅色底 `#faf8f5`，无视当前 `dark` 主题；③ 默认只测第 0 条死开场白 + 静态初值，无法一键复现当前真实对话最新消息与实时 `worldState`；④ 预览窗宽与高度自适应逻辑跟正式 `HtmlFrame` 不一致；⑤ `TavernHelper` 只有 2 个空桩，且无交互点击探针 |
| 8 | **无正则命中追踪与几何硬体检** | `web/src/cardAuthoringPreview.ts:27-66`；`server/card-preview.ts:56-75` | 状态栏没出来或被截断时，模型不知道是“哪条正则没匹配”、“`<StatusPlaceHolderImpl/>` 残留未替换”、“被 `minDepth/maxDepth` 过滤”还是“`scrollWidth > clientWidth` / `scrollHeight > iframeHeight`” |

---

## 二、梨园四铁律自检（`CLAUDE.md`）

1. **铁律一（禁止堆叠提示词）**：
   - `assets/SYSTEM.md`、`assets/AGENT_APPEND_SYSTEM.md`、`assets/APPEND_SYSTEM.md` **0 增字**（完全不改动）。
   - 用 7 个语义清晰的正交工具替换 17-action 大杂烩 `card_project` + 旧 `card_read`，每个工具说明精炼直白，**工具定义总字数控制在现有水平以内，绝不膨胀上下文**。
2. **铁律二（禁止堆叠注入）**：
   - 不新增任何上下文注入点、不在每轮 `agentStateBlock` 里塞整张卡内容；角色卡全貌完全按需走 `card_overview` 工具拉取。
3. **铁律三（禁止堆叠识别器 / 名单 / 特判）**：
   - 所有卡结构归类、正则关联分析与前端诊断，只认酒馆公开协议字段（`character_book`、`regex_scripts`、`placement`/`markdownOnly`/`promptOnly`/`minDepth`/`maxDepth`、`TavernHelper`/`tavern_helper`、`<StatusPlaceHolderImpl/>`、`{{...}}`）和浏览器标准 DOM 几何 API（`scrollWidth`/`clientWidth`/`scrollHeight`/`getBoundingClientRect`/`getComputedStyle`），**绝不枚举任何卡作者命名习惯或界面文案**。
4. **铁律四（时刻整体性思考 · 三问）**：
   - **全集是什么？** 所有基于 CharaCard v2/v3（PNG/JSON）的角色卡诊断、设定/世界书修改、前端状态栏/程序卡修复与视觉验收（涵盖无前端纯文字卡、MVU 状态栏卡、全屏程序卡、挂预设显示正则的复合卡），以及在 `agent` 模式与 `/btw` 旁路助手下的全部改卡请求。
   - **现有机制里谁该对它负责？** 底层资产读写与账本仍由 `src/card-authoring.ts` + `src/card-changes.ts` + `src/card-outline.ts` 唯一负责（工坊 REST `/api/card/authoring` 与新 7 工具共享同一份底层服务，绝不双轨分叉）；新抽薄服务层 `src/card-tools-service.ts` 承接全景关系投影、跨资源搜索、局部精准编辑与静态管线诊断；前端可视化渲染与静图拍摄由 `web/src/cardAuthoringPreview.ts` + `web/src/components/PreviewRunner.tsx` + `web/src/capturePreview.ts` 负责。
   - **在没见过的卡上会怎么表现？** 无论新卡有 3 条还是 300 条世界书、单份模板 500 字还是 180KB、用原生 JS 还是 Vue/Tailwind/ECharts、浅色还是纯暗色皮肤，7 工具均只依赖标准卡格式与浏览器实测结果，表现完全一致。

---

## 三、安全红线与权限边界（一步不退）

继续严格保持 `src/sandbox.ts` 现有的 4 层目录隔离与 4 条安全红线：

| 目录层级 | 路径示例 | 原生文件工具权限 | 角色卡 7 工具权限 |
|---|---|---|---|
| 第 1 层（产品根 / 全局库） | `assets/lorebooks/`、`assets/presets/`、`liyuan.config.json` | 共享库只读，配置禁碰 | 绝不修改全局库（独立世界书仍走 `lorebook_*`） |
| 第 2 层（卡库根） | `cards/<其他卡>/` | 硬禁止越界写，读需申请 | 只能操作**当前装载卡**（`card_list`/`card_create` 仅列举与不覆盖新建） |
| 第 3 层（当前卡目录） | `cards/<当前卡>/<卡>.png`、`卡.json`、`AGENTS.md`、`创作/` | 保持现状（只读；原生写一律硬拒绝） | **唯一合法写通道**：所有写操作落盘到 `创作/sources/` 与 `创作/changes.json`，经静态校验后由 `card_apply` 原子封包写回原卡并留存 `snapshots/` 随时可 `undo` |
| 第 4 层（子项目目录） | `cards/<当前卡>/写作对话/<当前id>/` | 正文/记忆自由读写；其他子项目硬屏蔽；内部状态文件硬禁写 | 不碰其他子项目；`card_preview(source="latest")` 仅只读当前活跃会话最近一条正文与当前世界状态 |

> **为什么不放松原生工具直接写 `创作/`？**
> 1. 原卡元数据（正则深度、世界书关键词、启停开关、增删节点）存在于 `changes.json` 结构账本，原生 `edit` 管不到；
> 2. 统一收口在后端 7 工具后，安全红线零倒退、每步修改天然受快照与 `undo` 保护，且 `card_search` + `card_edit` 具备与原生 `grep` + `edit` 同等的精准编辑手感，agent 无需记住两套工作流。

---

## 四、7 个核心角色卡后端工具规格（对标 `vps-switch`）

### 4.0 工具总览与梨园内核读写分类对齐

在 `authoring` 表面（`agent` 模式与 `/btw` 助手）下，用以下 **7 个正交核心工具** 取代原 17-action `card_project`（卡库级 `card_list`、`card_create` 保留；扮演模式 `stage` 表面仅保留无参只读 `card_read`，零影响扮演模式）：

| # | 工具名 | `mode`（内核分类） | 对标职责 | 懒展开 | 是否支持图片回执 |
|---|---|---|---|---|---|
| 1 | `card_overview` | `read` | 全貌体检雷达图 + 渲染关系图 + 写卡手册分册 | 不强制写盘（未展开直读原包） | 否 |
| 2 | `card_search` | `read` | 全卡跨资源关键词 / 正则秒搜 | 不强制写盘（草稿优先） | 否 |
| 3 | `card_read` | `read` | 统一读卡信息或按资源 ID + 行号范围精读 | 读 `resource` 时自动懒展开 | 否 |
| 4 | `card_edit` | `write` | 局部精准替换（单处/多处 `edits`）+ 整文覆写防腰斩 + 即时静态校验 | 自动懒展开 `ensurePrepared()` | 否 |
| 5 | `card_structure` | `write` | 增删节点（`add`/`remove`/`restore`）+ 改元数据（`meta`）+ 板块归位（`assign`）+ 换封面（`cover`） | 自动懒展开 `ensurePrepared()` | 否 |
| 6 | `card_preview` | `read` | 真环境渲染 + 正则管线追踪 + 几何硬体检 + 可选交互探针 + **真视觉 PNG 截图** | 读草稿（未展开直测原卡） | **是（`image/png`）** |
| 7 | `card_apply` | `write` | 校验并一键封包写回原卡热重载（`apply`/`check`/`undo`/`discard`/`rebase`） | 按需检查工程 | 否 |

> **内核红利**：删掉 `src/stage/engine.ts:1606` 的 `CARD_PROJECT_READ_ACTIONS` 特判——4 个只读工具自动享受内核**并发执行（最多 4 并发）+ `read-budget` 预算监控 + `repeat-guard` 跨轮防重读**；3 个写工具自动走**串行写闸门 + 写成功后自动清空 `ReadFingerprintCache`**！

---

### 4.1 工具 1：`card_overview`（全貌体检雷达图）

- **解决痛点**：一跳看清整张卡的全部结构、启用状态与前端组件关系，体积可控不撑爆上下文。
- **入参**：
  ```ts
  {
    section?: CardSectionId;   // 可选：只展开某一板块详表（如 "ui" / "scripts" / "mvu" / "lore-knowledge"）
    guide?: string;            // 可选：按需读内置写卡手册（"index" 读 SKILL.md，或 "references/ui-regex.md" 等分册）
  }
  ```
- **无参默认返回（结构化紧凑视图，典型复杂卡 ~1500–3500 字）**：
  1. `card`: 卡名、格式（`png`/`json`）、spec 版本、是否有未应用改动（`dirty`、`changedCount`、`addedCount`、`removedCount`、`metaCount`、`conflict`、`canUndo`）。
  2. `fields`: 核心文字字段摘要（`name/description/personality/scenario/mes_example/system_prompt/post_history_instructions/creator_notes` 各占多少字 + `resourceId`）。
  3. `greetings`: 开场白列表（下标、`resourceId`、字数、标签：`html`/`script`/`placeholder`/`macro`）。
  4. `frontendGraph`（★ **前端渲染链路关系图**，自动由公开字段推导）：
     - `displayRegexes[]`: 按执行顺序（含当前活跃预设的显示正则标注 `source: "preset"` vs `source: "card"`）列出每条显示正则：`key`、`name`、`enabled`、`patternResourceId`、`templateResourceId`、`findRegex`（截断至 120 字）、`templateChars`、`hasHtml`、`hasScript`、`usesPlaceholder`（是否匹配 `<StatusPlaceHolderImpl/>`）、`minDepth`/`maxDepth`、`isProgramApp`（复用 `looksLikeProgramApp` 同款纯判据）。
     - `promptRegexes[]`: 送模裁剪/纯文本正则摘要（`key`、`name`、`enabled`、`findRegex`）。
     - `scripts[]`: 页面脚本列表（`key`、`name`、`enabled`、`resourceId`、字数、是否 `importOnly`、远程主机列表）。
     - `mvu`: 是否存在 `[initvar]` / `<UpdateVariable>` / `tavern_helper.variables`、初值顶层键名列表（最多 30 个）、状态栏挂载状态（是否含占位正则）。
  5. `loreSummary`: 世界书总览——分 `lore-constant`（常驻）、`lore-knowledge`（关键词）、`mvu`、`ejs`、`other` 五组，给出各组条数/启用数/总字数；**当总条目数 `<= 40` 时直接列出每条一行（`resourceId`、`key`、`title`、`enabled`、`pos`、`keys` 前 3 个、`chars`）；超过 40 条时只列前 15 条并提示传 `section` 或用 `card_search` 精查**（彻底解决 E 类百条卡 `outline full` 吐 3.6 万字的问题！）。
  6. `deps`: 外部依赖域名与引用次数 Top 10。

---

### 4.2 工具 2：`card_search`（全卡跨资源搜索）

- **解决痛点**：一秒定位要改的代码/文字在哪份资源的第几行，不再盲翻哈希 ID。
- **入参**：
  ```ts
  {
    query: string;             // 必填：搜索关键词或正则表达式
    regex?: boolean;           // 可选：是否按正则匹配（默认 false，字面不区分大小写）
    caseSensitive?: boolean;   // 可选：是否区分大小写（默认 false）
    kind?: "all" | "field" | "greeting" | "lore" | "regex" | "script"; // 可选范围过滤，默认 "all"
    limit?: number;            // 可选最大命中条数（默认 30，上限 100）
  }
  ```
- **返回**：
  ```ts
  {
    query: string;
    totalMatches: number;
    truncated: boolean;
    matches: Array<{
      resource: string;        // 资源 ID（直接可喂给 card_read / card_edit）
      kind: CardResourceKind;
      name: string;            // 人类可读名（如 "状态栏美化 · 替换"）
      line: number;            // 1-based 行号
      snippet: string;         // 命中行及前后各 1 行（单条限 320 字）
    }>;
  }
  ```
- **实现细节**：
  - 搜索来源是当前**草稿视图**（未展开时直读原卡，已展开时读 `创作/sources/` 实时稿并跳过 `removed` 项），改完再搜立刻反映最新结果。
  - 若 `regex: true` 且正则语法非法，返回明确报错不抛未捕获异常。

---

### 4.3 工具 3：`card_read`（统一读取，向后兼容扮演模式）

- **解决痛点**：消除 `card_read` 与 `card_project(read)` 两张皮；提供带行号的源码视图方便精准 `card_edit`。
- **入参**：
  ```ts
  {
    resource?: string;         // 缺省：返回当前卡基础字段摘要（兼容扮演模式）；填资源 ID / "raw" / "draft"：按行读源码
    offset?: number;           // 1-based 起始行（默认 1）
    limit?: number;            // 读取行数（默认 200，上限 800）
    lineNumbers?: boolean;     // 是否带行号前缀（默认 true，便于对照修改）
  }
  ```
- **返回**：
  - 无 `resource`（含扮演模式）：保持现有字段摘要输出（保证 `test/btw.test.ts` 与 `stage` 模式 100% 兼容），在 `authoring` 模式下文末附一句当前卡模块统计（例如“另有世界书 N 条、正则 M 条、脚本 K 个，完整结构请调 `card_overview`”）。
  - 有 `resource`：自动按需懒展开（如读取普通资源 ID），返回：
    ```ts
    {
      id: string;
      kind: string;
      name: string;
      hash: string;            // 整文件 SHA-256（供 card_edit 乐观锁用）
      totalLines: number;
      totalChars: number;
      offset: number;
      returnedLines: number;
      nextOffset: number | null;
      truncated: boolean;      // 是否只读了部分行（前端/防腰斩记账依据）
      text: string;            // 默认带 `行号| 内容` 格式
    }
    ```

---

### 4.4 工具 4：`card_edit`（★ 核心新增：局部精准编辑 + 防腰斩 + 即时体检）

- **解决痛点**：彻底消灭“改两行重写 2 万字”和“分页读完直接覆盖导致文件腰斩”。
- **入参**：
  ```ts
  {
    resource: string;          // 必填：资源 ID（来自 card_overview / card_search / card_read）
    // 模式 A（推荐）：精准局部替换（单处或批量多处，按数组顺序原子校验、全成功才写盘）
    oldText?: string;          // 精确原文本（要求在目标中唯一匹配，除非 replaceAll: true）
    newText?: string;          // 替换文本
    replaceAll?: boolean;      // 是否替换全部出现（默认 false，保护唯一性）
    edits?: Array<{ oldText: string; newText: string; replaceAll?: boolean }>;
    // 模式 B：整篇覆盖（仅适合短文本或新建空资源）
    content?: string;          // 整篇新内容（与 oldText/edits 互斥）
    forceReplace?: boolean;    // 对 > 4000 字长资源做整篇覆盖时须显式传 true，否则报错引导改用局部 edits
    version?: string;          // 可选：最近一次读取的 hash（传了就做乐观锁校验，不传以最新磁盘草稿为准；单会话串行写天然安全）
  }
  ```
- **核心防呆与校验逻辑**：
  1. **自动懒展开**：如果工程尚未 `prepare`，自动先执行 `prepareCardProject` 再改，不再拒写。
  2. **防腰斩硬守卫**：当使用 `content` 整篇覆盖且原文件 `length > 4000` 字（如大型状态栏 HTML/脚本），而 `content.length < 原长度 * 0.6` 且未传 `forceReplace: true` 时，**直接拒绝写入**并提示：“原资源共 N 字，你试图整篇覆盖为 M 字，疑似分页未读全导致截断；局部修改请改用 `oldText/newText` 或 `edits`，确需大幅重写请传 `forceReplace: true`。”
  3. **唯一性与原子性**：`edits` 数组在内存里按顺序模拟执行，**任何一条未命中或非唯一命中（>1 处且未设 `replaceAll`），整个批次全回滚不落盘**，并给出最接近的行号提示或重复出现行号列表。
  4. **即时极速静态体检（改完当场反馈，不等到 `preview`）**：
     - `script` → 复用 `scriptSyntaxError()` 查 JS/ESM 语法；
     - `regex-pattern` → `new RegExp(...)` 查正则语法；
     - `regex-template` / 含 `<script>` 的 `greeting` → **新增内联 `<script>` 语法体检**：提取模板里非 `type="application/json"` / 非 `type="importmap"` 的每个 `<script>...</script>` 块（排除含未展开正则捕获组 `$1`/`$&` 导致语法残缺的情况，或先用安全占位检查），跑 `scriptSyntaxError` 检查，同时检查是否存在未闭合 `<script>`/`<style>` 标签！
  5. **紧凑返回**：返回 `{ id, name, hash, changedLines, totalLines, totalChars, diffPreview (前后各 3 行紧凑 diff，限 2000 字), warnings, errors }`。

---

### 4.5 工具 5：`card_structure`（结构增删与元数据操控）

- **解决痛点**：把增删节点与属性修改从大杂烩中独立出来，所有元数据白名单保持与 `src/card-changes.ts` 同源。
- **入参**：
  ```ts
  {
    op: "add" | "remove" | "restore" | "meta" | "assign" | "cover";
    kind?: "lore" | "greeting" | "regex" | "script"; // op="add" 必填
    key?: string;              // op="remove"|"restore"|"meta"|"assign" 必填（来自 card_overview）
    fields?: Record<string, unknown>; // op="add"|"meta" 字段（新增 regex 时支持顺带传 findRegex/replaceString 一步到位！）
    section?: CardSectionId;   // op="assign" 目标板块（空串恢复默认）
    coverBase64?: string | null; // op="cover" PNG base64 或 null 清除
  }
  ```
- **关键体验升级**：
  - 自动懒展开（`ensurePrepared()`）；
  - **`op="add", kind="regex"` 允许直接在 `fields` 里同时传入 `findRegex` 与 `replaceString`**（原 `card-changes.ts:152` 硬拒绝带正文、逼模型分 3 步先 `add` 再 `read` 拿 hash 再 `write`！升级后新增一条正则一步就能落定匹配串与替换模板，旧空串调用依然兼容）。

---

### 4.6 工具 6：`card_preview`（★ 核心升级：真环境 + 管线追踪 + 几何体检 + 真视觉截图）

详见第五节的完整前后端设计，这里给出对外工具协议：

- **入参**：
  ```ts
  {
    source?: "auto" | "latest" | "greeting" | "custom"; // 默认 "auto"：有 message 用 custom；有 greeting 索引 用 greeting；否则若有当前活跃会话最新正文优先 "latest"，无正文退回 greeting[0]
    message?: string;          // source="custom" 时的自定义渲染正文
    greeting?: number;         // source="greeting" 时的开场白下标（0 = first_mes）
    variables?: Record<string, unknown>; // 可选覆盖测试变量；默认 latest 用当前实时 worldState，greeting 用卡初值
    theme?: "current" | "light" | "dark"; // 默认 "current"（跟随用户网页当前主题）
    viewportWidth?: number;    // 可选视口宽度 px（默认跟随正式聊天气泡实测宽，范围 320~1440，可传 390 测手机端）
    wait?: number;             // 就绪后等待观察 ms（500~15000，默认 2500）
    interactions?: Array<{     // 可选交互探针（按顺序在消息帧内执行，测完再体检+拍图）
      click?: string;          // CSS 选择器（如 ".tab-btn:nth-child(2)"）
      fill?: { selector: string; value: string };
      waitMs?: number;         // 单步动作后等待 ms（默认 350，上限 3000）
    }>;
    capture?: boolean;         // 是否拍图回传（默认 true；多模态模型直接看图）
  }
  ```
- **回执内容（两块：`text` 结构化诊断 JSON + `image` 真渲染 PNG）**：
  ```ts
  {
    ok: boolean;               // ★ 严格判定：ready && visualVerified && build.errors==0 && errors==0 && blockingIssues==0
    visualVerified: boolean;   // 是否真正经过浏览器渲染并生成了视觉检查数据
    sourceUsed: "latest" | "greeting" | "custom";
    themeUsed: "light" | "dark";
    viewportWidth: number;
    pipeline: {                // ★ 正则与分块管线追踪（服务端与前端一致）
      macrosReplaced: number;
      mvuPlaceholderMounted: boolean;
      rulesEvaluated: number;
      rulesMatched: Array<{ name: string; source: "preset" | "card"; hits: number }>;
      rulesSkippedByDepth: string[];
      htmlFramesCount: number;
      residualPlaceholders: string[]; // 残留未展开的 <StatusPlaceHolderImpl/> 或 {{...}}（有则直接列为 blockingIssue）
    };
    errors: string[];          // JS 异常、unhandledrejection、资源加载失败、console.error
    warnings: string[];        // console.warn、CSP 拦截
    actions: string[];         // 捕获到的 triggerSlash / generate 交互意图
    interactionResults: Array<{ step: number; action: string; ok: boolean; detail: string }>;
    frames: Array<{
      source: string;
      elements: number;
      textLength: number;
      textPreview: string;     // 前 1200 字可见文本
      images: number;
      brokenImages: number;
      width: number;
      height: number;
      scrollWidth: number;
      scrollHeight: number;
      horizontalOverflowPx: number; // > 4px 报警
      verticalClipPx: number;       // 非接管型帧 > 8px 报警
      overflowSelectors: string[];  // 溢出最严重的前 5 个元素选择器
      invisibleReason?: string;     // 如 "frame height <= 16px" / "all elements hidden"
    }>;
    blockingIssues: string[];  // 机器判定的硬伤汇总（如横向溢出 180px、垂直裁切 420px、残留占位符、坏图、0 高度）
    screenshot?: { captured: boolean; width: number; height: number; clipped?: boolean; note?: string };
    build: { changed: string[]; added: string[]; removed: string[]; meta: string[]; errors: Array<{ resource: string; message: string }> };
    note?: string;
  }
  ```
  同时，当 `screenshot.captured === true` 时，`card_preview` 返回的第二块内容即为 `{ type: "image", data: pngBase64, mimeType: "image/png" }`，**多模态模型直接亲眼看到刚才改完的卡前端长什么样**！

---

### 4.7 工具 7：`card_apply`（安全发布与一键回滚）

- **解决痛点**：去掉“先调 `check` → 复制 64 位 `buildHash` → 再调 `apply`”的繁琐仪式，同时保住冲突拦截与一键撤回。
- **入参**：
  ```ts
  {
    action?: "apply" | "check" | "undo" | "discard" | "rebase"; // 默认 "apply"
  }
  ```
- **执行流程（`action="apply"`）**：
  1. 后端内部自动调用 `buildCardProject(cwd, cardPath)` 跑全量校验（JS/正则/卡结构/基线防冲突）；
  2. 若 `build.errors.length > 0` 或原卡已被外部修改（冲突），**直接拒绝落盘**并返回完整错误列表或提示 `action="rebase"`；
  3. 校验全过 → 直接用内部算出的 `build.hash` 调用 `applyCardProject()` 原子写回原卡（PNG/JSON）并留存 `undo` 快照 → 调用 `syncCardAuthoringLore()` + `softRefreshConfig()` 热重载；
  4. 返回本次应用的变更明细（改了哪些资源、增删了哪几项、`canUndo: true`）。

---

## 五、`card_preview` 真环境对齐与零 XSS 拍图架构细节

这是本次改造最核心、最容易踩坑的技术攻关点，必须把每一段数据流写死：

### 5.1 解决“预览与正式环境 5 处脱节”

1. **修复预设显示正则漏传（`src/card-authoring.ts:610-616`）**：
   - `previewCardProject(cwd, cardPath, userName, presetRaw?)` 接收当前活跃预设原文 `presetRaw`（在 `server/main.ts` 的 `runCardPreview` 中经既有 `loadPresetRaw` 读取传入），透传给 `buildCardFrontSnapshot(..., raw, card.name, presetRaw)`；
   - `buildCardFrontSnapshot` 在 `CardProjectPreview` 中附带每条规则的来源标签（`"preset"` / `"card"`）供管线追踪使用（不破坏现有 `DisplayRule` 字段）。
2. **接入真实会话消息与实时世界状态（`server/main.ts:1873`）**：
   - 新增辅助函数 `resolveLivePreviewContext(cwd, session, cardAbs)`：
     - 从当前会话分支（若当前是 `agent` 子项目且 `正文/` 有章文件则也可回退读取最新章，或从当前卡最近活跃的扮演会话/当前分支读取最后一条非空 `assistant` 正文）获取 `latestMessage`；
     - 读取当前会话的实时 `worldState`（`stateFromBranch` / `世界状态.json`，展开为 `stat_data`）；
   - 当 `source: "auto"` 且未传 `message`/`greeting` 时：有 `latestMessage` 优先用 `latestMessage + liveVariables`（最贴近用户眼前刚出问题的那条消息！），否则自动用 `greetings[0] + initVariables`。
3. **明暗主题与真实气泡宽度对齐（`web/src/cardAuthoringPreview.ts` + `PreviewRunner.tsx`）**：
   - `PreviewRunner` 在构建预览前读取宿主 `document.documentElement.getAttribute("data-theme") === "dark"` 作为 `current` 主题，并测量正式聊天消息容器宽度（`document.querySelector(".msg-body, .chat-stream, .story-body")?.getBoundingClientRect().width`，回退 `720`）作为默认 `viewportWidth`；
   - `buildCardAuthoringPreview` 不再写死 `#faf8f5`！而是按 `themeUsed` 切换宿主底色（浅色 `#faf8f5` / `#302d29`，暗色 `#1c1a18` / `#e6dfd7`），并向 `buildSrcDoc(..., { dark: themeUsed === "dark" })` 传入同一套暗色选项、对齐 `htmlDeclaresDarkColorScheme` 与 `HtmlFrame` 的 `frameColorScheme` 规则！
   - 子 iframe 高度逻辑完全复用 `HtmlFrame.tsx` 的策略：`looksLikeProgramApp` 按 `programViewportHeight` 锁高，内容流帧按 `liyuanFrameHeight` 自适应（上限 12000px，含防蠕变逻辑）并正确监听和初始化宽度。
4. **正则管线追踪（纯函数抽取到 `src/card-preview-pipeline.ts`，前后端共用）**：
   - 复用 `applyMacros` → `mountMvuPanel` → 逐条执行 `rulesAtDepth(rules, 0)` 记录命中次数 `hits` 与被 `minDepth/maxDepth` 跳过的规则名 → `splitRichContentParts` → 扫描最终纯文本段中残留的 `<StatusPlaceHolderImpl/>` 与未替换 `{{...}}` 宏；
   - 前端 `cardAuthoringPreview.ts` 与后端无浏览器兜底路径调用**同一套纯函数**，彻底避免两套逻辑漂移！

### 5.2 安全零 XSS 的真视觉截图链路（`web/src/capturePreview.ts`）

**核心约束**：外层预览 `iframe` 必须**保持 `data:text/html` 的独立 opaque origin**（`docs/CARD-AUTHORING-SLICE1.md:44` 安全铁律：绝不能把外层改成同源 `srcdoc`，防止卡作者脚本读取正式梨园 DOM/REST/WS）。

**安全拍图 4 步流水线**：
1. **隔离运行**：卡作者的 HTML/CSS/JS 与可选的 `interactions`（点击/输入）全在 `data:` 独立 origin 预览壳内执行完；
2. **壳内拍静态渲染态（纯文本快照，不含可执行代码）**：
   - 预览壳收到父页 `liyuanPreviewSnapshot` 指令后，对每个已渲染的子帧做一次**最终 DOM 序列化**：
     - 遍历子帧所有 `<canvas>`，尝试 `canvas.toDataURL("image/png")` 替换为内联 `<img>` 标记（跨域 tainted canvas 自动跳过不报错）；
     - 收集所有 `<style>` 标签文本 + 遍历 `document.styleSheets` 拼接动态 JS 注入的 `cssRules`（跨域表跳过并保留原 `<link>`）；
     - 收集计算后的 `html`/`body` 背景色、字色、`scrollWidth`/`scrollHeight`、帧尺寸、溢出元素列表、以及 `document.body.innerHTML`；
     - 随 `postMessage({ liyuanCardPreview: { token, level: "snapshot", ... } })` 回传给父页 `PreviewRunner`。
3. **父页严格净化 + `html-to-image` 屏外成图（`web/src/capturePreview.ts`）**：
   - 父页用浏览器原生 `DOMParser().parseFromString(html, "text/html")` 解析快照；
   - **白名单安全净化**：递归删除所有 `<script>`、`<noscript>`、`<iframe>`、`<object>`、`<embed>`、`<base>`、`<meta http-equiv>`；移除所有 `on*` 事件属性与 `javascript:`/`vbscript:` 协议属性（`href`/`src`/`xlink:href`）；
   - 按 `viewportWidth` 与 `themeUsed` 在屏外 `position: fixed; left: -12000px` 容器里拼出纯静态渲染帧（完全复用 `web/src/captureStory.ts` 已验证的 `toPng` 引擎！），设置 `pixelRatio: 1`、最大高度裁切 `maxHeight = 2400`（超长标注 `clipped: true` 并压缩为 PNG base64，体积超 1.8MB 时自动降标到 JPEG 0.85 或缩宽至 720px，防止超模型图片包上限）；
   - **安全证明**：父页全程零执行作者 JS；卸载屏外容器在 `finally` 中保证无 DOM 残留。
4. **回报服务端 → 注入模型视野**：
   - `PreviewRunner` 通过 `POST /api/card/authoring/preview-report` 多传一个可选 `screenshot: { data, mimeType, width, height, clipped }`（`server/rest.ts` 放宽该接口 body 上限至 6MB 并校验 mimeType 仅允许 `image/png` / `image/jpeg`）；
   - `server/card-preview.ts` 把 `screenshot` 与文本诊断结果一起返回；
   - `src/stage/engine.ts:2739-2742` 扩展 `ToolResult` 支持 `images?: Array<{ data: string; mimeType: string }>`，将图片块直接作为工具结果送入多模态模型！
   - *附带升级现有 `screenshot` 工具*：增加可选参数 `target?: "story" | "chat"`，允许在需要看**正式聊天页里已经应用后的消息帧**时也能直接截取最近一条正式消息（复用同源 `HtmlFrame` 的 `inlineFrames` 通道），形成草稿预览 + 正式画面双保险！

---

## 六、精确代码改动清单（接缝地图）

### 6.1 新增文件（3 个）

| 文件 | 职责 |
|---|---|
| `src/card-tools-service.ts` | 纯后端服务层：`buildCardOverview()`（含前端渲染关系图 `frontendGraph`）、`searchCardProject()`（全卡跨资源搜索）、`editCardResource()`（局部单/多处精准替换 + 防腰斩守卫 + 内联 `<script>` 语法体检）、`ensureCardPrepared()`（静默懒展开）、`applyCardProjectAuto()`（免手抄 `buildHash` 一键校验落盘） |
| `src/card-preview-pipeline.ts` | 前后端共用纯函数：正则命中追踪（`traceCardFrontPipeline`）、残留占位符与宏检测（`detectResidualTokens`）、静态管线离线体检（供无浏览器 CLI 兜底） |
| `web/src/capturePreview.ts` | 纯前端模块：DOMParser 严格去脚本净化器 `sanitizePreviewHtml()` + 复用 `html-to-image` 将静态渲染快照拍成受控体积 PNG/JPEG base64 |

### 6.2 修改文件（按最小影响面收敛）

| 文件 | 位置 / 函数 | 具体改动 |
|---|---|---|
| `src/tools/registry.ts` | `ToolResult` 接口 | 增加可选字段 `images?: Array<{ data: string; mimeType: string }>` |
| `src/tools/card.ts` | 整文件重构 | 落地 7 个核心工具（`card_overview`、`card_search`、`card_read`、`card_edit`、`card_structure`、`card_preview`、`card_apply`）+ 保留 `card_list`、`card_create`；中英双语描述精炼紧凑；扮演表面 `stage` 保持只暴露只读 `card_read` |
| `src/stage/authoring.ts` | `cardToolAvailable` | 适配新 7 工具可用性判定（只要 `deps.project` 存在则全部 7 个工具可用） |
| `src/card-changes.ts` | `newNode()` (`L150-160`) | `kind === "regex"` 支持在 `fields` 中直接带 `findRegex` 与 `replaceString` 一步创建 |
| `src/card-authoring.ts` | `previewCardProject()` (`L610-616`) | 补齐可选参数 `presetRaw` 并传给 `buildCardFrontSnapshot`，修复预览漏跑预设显示正则的 Bug；`cardProjectOperation` 保持 100% 向后兼容给工坊 REST `/api/card/authoring` |
| `src/stage/engine.ts` | `L1606, 1700-1705, 2739-2743` | ① 删除 `CARD_PROJECT_READ_ACTIONS` 特判（7 工具自带准确 `mode: "read"/"write"`）；② `#executeCollaboratorTool` 透传 `result.images` 变为 `{ type: "image", data, mimeType }` 内容块 |
| `src/sandbox.ts` | `L317, 331, 400, 415` | 将原生写拦截提示语中的 `card_project` 更新为 `card_edit / card_structure / card_apply` |
| `server/card-preview.ts` | 整文件增强 | 扩展 `CardPreviewRequest`（支持 `theme`/`viewportWidth`/`interactions`/`capture`/`sourceUsed`/`pipeline`）、`CardPreviewReport`（支持 `screenshot` 与几何字段）、`summarizeCardPreview`（严格 `ok` + `blockingIssues` + `interactionResults` + 无浏览器静态兜底） |
| `server/main.ts` | `runCardPreview` (`L1873`), `authoring.project` (`L3236`) | ① `runCardPreview` 补传活跃预设 `presetRaw` + 支持 `source: "auto"|"latest"` 读取当前最新真实消息与实时 `worldState`；② 适配 7 工具的分发与 `apply`/`undo` 后 `syncCardAuthoringLore` + `softRefreshConfig` |
| `server/rest.ts` | `POST /api/card/authoring/preview-report` (`L4749-4757`) | 接收并校验可选 `screenshot` 字段（放宽单接口 body 上限至 6MB，白名单 mimeType） |
| `web/src/cardAuthoringPreview.ts` | `diagnostics()` & `buildCardAuthoringPreview()` | 对齐暗色主题与视口宽度；补齐常用只读 `TavernHelper` 垫片；实现几何溢出/裁切/不可见体检、交互探针执行器（`click`/`fill`）、以及去脚本前的 DOM+CSSOM+Canvas 渲染态序列化 |
| `web/src/components/PreviewRunner.tsx` | 预览状态与上报 | 读取当前主题与正式聊天气泡宽度、触发 `capturePreview.ts` 拍图并附在 `preview-report` 上报；弹窗标题显示错误数与布局告警数 |
| `web/src/captureStory.ts` & `web/src/App.tsx` | `screenshot` 通道 | 轻量扩展 `screenshot` 支持 `target: "chat"` 截取正式聊天最近一条消息帧 |
| `assets/skills/card-authoring/SKILL.md` 及 `references/preview.md` | 写卡手册 | 将工具名同步为新 7 工具与新的视觉/几何体检回执格式（手册只在 `card_overview(guide=...)` 时按需读，不进默认系统提示词） |
| `src/i18n/en.ts` & `web/src/i18n/en/cards.ts` | 英文词条 | 补齐所有新增中文文案对应的英文翻译，确保 `i18n-check` 零遗漏 |

> **零破坏承诺**：
> - `CardStudio.tsx`、`CardPanel.tsx` 与 `/api/card/authoring` REST 路由保持 100% 兼容不改交互；
> - `roleplay`（扮演模式）送模提示词与工具面零变化；
> - `assets/SYSTEM.md` 与 `assets/AGENT_APPEND_SYSTEM.md` 零改动。

---

## 七、分刀实施计划（严禁跳刀，每刀独立验收）

| 刀 | 实施范围 | 核心产出 | 独立验收判据 |
|---|---|---|---|
| **刀 1** | **后端全貌 + 搜索 + 精准局部编辑 + 懒展开** | `src/card-tools-service.ts`、`src/card-changes.ts`、`test/card-tools-service.test.ts` | 单测覆盖：复杂卡全景图字数可控且含 `frontendGraph`、跨资源字面/正则搜索命中精确行号、单/多处 `edits` 局部替换与唯一性回滚、分页防腰斩拦截、内联 `<script>` 语法报错、新增正则一步带匹配与替换、免手动 `prepare` 自动懒展开 |
| **刀 2** | **7 工具注册 + 内核读写分类 + 图片回执透传** | `src/tools/registry.ts`、`src/tools/card.ts`、`src/stage/authoring.ts`、`src/stage/engine.ts`、`src/sandbox.ts`、`server/main.ts`、`test/card-tools-wiring.test.ts` | 新 7 工具在 `agent` / `/btw` 下可用，`roleplay` 仅留只读 `card_read`；内核 `read-budget` 与 `repeat-guard` 自动按 `read`/`write` 生效（无需特判）；`ToolResult.images` 经内核 `tool-pipeline` 原样落入多模态 `toolResult`；既有回归全绿 |
| **刀 3** | **管线追踪 + 真环境对齐 + 几何体检 + 零 XSS 拍图** | `src/card-preview-pipeline.ts`、`src/card-authoring.ts`、`server/card-preview.ts`、`server/rest.ts`、`web/src/cardAuthoringPreview.ts`、`web/src/capturePreview.ts`、`web/src/components/PreviewRunner.tsx`、`web/src/captureStory.ts`、`test/card-preview-v2.test.ts` | 单测覆盖：预设正则纳入预览、正则命中与深度过滤追踪、残留占位符/宏报警、`sanitizePreviewHtml` 100% 剥除 `<script>`/`on*`/`javascript:`、`blockingIssues` 阻止假 `ok: true`、无浏览器时返回静态诊断且 `visualVerified: false`；`web` 构建与 `typecheck` 全绿 |
| **刀 4** | **双语补齐 + 手册同步 + 全量回归** | `src/i18n/en.ts`、`web/src/i18n/en/cards.ts`、`assets/skills/card-authoring/*`、更新受影响旧测试 | `i18n-check` 0 漏译、`node --test` 相关套件全绿、`tsc` 0 错误 |
| **刀 5** | **真模型 + 真浏览器实弹验收（含深/浅色肉眼审图）** | 无业务代码改动；按需修出实弹发现的真实缺陷并输出验收报告 | 起隔离实例 + 真浏览器（Playwright 连真页面）+ 真多模态模型，实测「诊断复杂卡全貌 → 搜索定位 → `card_edit` 局部改状态栏 → `card_preview` 收到真 PNG 图与布局体检（故意造一个横向溢出/暗色黑字故障验出 `ok: false` 后修复至 `ok: true`）→ `card_apply` 落盘生效 → 深浅色实拍核对」 |

---

## 八、对着出错形态设计的验收方案（`feedback-test-for-failure-surfaces`）

### 8.1 必测失败表面（单元测试 + 集成测试）

1. **百条世界书 + 大模板卡全景不爆上下文面**：构造含 120 条世界书 + 5 条显示正则 + 3 个脚本的复合卡 → `card_overview` 输出紧凑（`< 6000` 字），且 `frontendGraph` 准确列出全部显示正则与脚本绑定关系。
2. **2 万字模板局部修改零损伤面**：用 `card_edit` 对 25KB 状态栏 HTML 同时改 2 处 CSS + 1 处 JS → 仅这 3 处变化，其余 24.9KB 逐字节不变；再测故意传不唯一的 `oldText` → 整批原子回滚、磁盘原稿纹丝不动。
3. **分页半读防腰斩面**：对 10KB 模板调用 `card_edit(content: 2KB短串)` 未传 `forceReplace` → 必须被拦截拒绝，保护原模板不被腰斩。
4. **内联脚本写坏括号提前拦截面**：用 `card_edit` 把 `regex-template` 内 `<script>` 写少一个 `}` → 当场在 `card_edit` 回执里报出精确语法错误，不等到 `preview` 才发现。
5. **假绿灯消灭面（布局溢出/裁切/残留标签）**：预览返回 0 JS error，但存在 `horizontalOverflowPx = 140` 或残留 `<StatusPlaceHolderImpl/>` → `summarizeCardPreview` 必须返回 `ok: false` 并把具体原因写入 `blockingIssues`。
6. **快照拍图零 XSS 净化面**：恶意构造含 `<script>window.__pwn=1</script>`、`<img src=x onerror="window.__pwn=2">`、`<a href="javascript:alert(1)">`、`<iframe>` 的快照 HTML 喂给 `sanitizePreviewHtml()` → 输出中上述全部被彻底清零，挂载到 DOM 不触发任何脚本执行。
7. **无浏览器 CLI 降级面**：无 WS 页面连接时调用 `card_preview` → 仍返回完整服务端 `pipeline` 正则命中追踪与静态检查，但 `visualVerified: false, ok: false`，绝不谎称“预览通过”。
8. **新内核联动面**：在 `runLiyuanKernelTurn` 下连续调用 `card_search`/`card_read` 受 `read-budget` 管控；同参重读被 `repeat-guard` 短路；执行一次 `card_edit` 成功后缓存自动清空、允许重新 `card_read` 读到新内容。

### 8.2 真浏览器 + 真多模态模型端到端验收（刀 5）

- 在隔离实例下，用真实多模态模型（支持看图）打开一张带 MVU 状态栏的测试卡并连接真实浏览器页面：
  1. 让模型不看任何源码路径，直接回答“这张卡有哪些前端模块和变量” → 核对它只靠 1 次 `card_overview` 就准确答全；
  2. 故意制造一个典型真实前端毛病（如状态栏内表格固定 `width: 1200px` 导致横向爆框 + 暗色模式下字色与底色几乎一致 + 一个按钮点击报错），让 agent 自己排查修复；
  3. 核对工具轨迹：`card_preview(source="latest")` 抓到溢出与截图 → `card_search` 秒定位 → `card_edit` 局部精准修改 → `card_preview(theme="dark", interactions=[...])` 复测拿到修复后真图且 `ok: true` → `card_apply` 一键生效；
  4. 按 `feedback-visual-screenshot-verify`，由我方在深色与浅色双主题下实拍正式聊天页与预览浮窗截图，逐张 `read_file` 肉眼审图确认无炸版/裁切。

### 8.3 本方案明确“测不到 / 仍存边界”的诚实清单

1. **防盗链/强 CORS 外部图床的截图像素**：当卡前端引用了不允许跨域绘制的第三方图床图片时，`html-to-image` 拍出的 PNG 中该图片可能呈空白或占位符，但 `brokenImages` / `images` 统计仍会如实汇报，且真实浏览器浮窗本身用户肉眼可见。
2. **纯非多模态模型（不支持图片输入）**：即使 `card_preview` 附带了 `image` 块，纯文本模型无法看图；但新增的 `pipeline` + 几何溢出/裁切/隐藏检测 `blockingIssues` 依然能帮纯文本模型发现绝大多数布局与渲染硬伤（比现状强一个数量级）。
3. **依赖特定酒馆外部第三方插件（非内置 MVU/TavernHelper 子集）的脚本**：预览与正式宿主共享同一套梨园垫片；若某张卡依赖梨园正式宿主本身尚未实现的冷门酒馆扩展 API，预览会如实报错，不承诺自动兼容所有未知酒馆插件。

---

## 九、动手前待你拍板的 3 个小边界

1. **是否彻底替换旧工具名 `card_project`？**
   - 方案默认：**模型侧工具面彻底用清晰的 7 工具（`card_overview` / `card_search` / `card_read` / `card_edit` / `card_structure` / `card_preview` / `card_apply`）取代旧 `card_project`**，不再同时挂两套防止模型选晕；后端 REST `/api/card/authoring` 与工坊 UI 原样保持兼容。你同意吗？
2. **当前 `private` 分支工作区的既有改动怎么处理？**
   - 提醒一下：你提到“把这个解决了就可以先发一个新版本了”。目前 `当前本地开发仓`（`private`）里还有未提交的**阶段一（3 项线上事故修复）**和**阶段二（梨园原生会话循环内核 `src/kernel/`）**——这些其实也都是通用高质量改动。你的打算是把**阶段一 + 阶段二 + 本次改卡 7 工具**一并作为下一个开源正式版（v1.7.3 或 v1.8.0）的内容，还是先在 `private` 做好验收后再统一挑去 `开源主仓` 发版？
3. **`card_preview` 在浏览器里弹出浮窗的体验**：
   - 现在 `PreviewRunner` 在 agent 调 `preview` 时会在右下角弹出一个可见的「Agent 预览」浮窗（方便你亲眼看到它在测什么，也可点右上角关掉）。升级后继续保留这个可见浮窗并把“截图状态 / 溢出告警”也显示在浮窗里，合适吗？
