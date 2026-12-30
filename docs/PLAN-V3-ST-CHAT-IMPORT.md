# V3 酒馆聊天记录导入

> 2026-12-16 · **已落地并验收通过**（全量单测 `936/936`、`web` 构建 `0` 错误、隔离实例 CLI + 3.9 MB JSONL / 120 项大 JSON 前端亮/暗双色视觉核验全部通过）。本方案取代旧计划中将酒馆记录转换为正文、前情和世界状态的设想。

**导入只给当前已有工作区放入一份原始聊天记录，让 Agent 知道它来自酒馆、文件在哪里。** 何时读、读哪部分、如何使用，由 Agent 根据用户要求判断。开场白取舍由用户处理。

## 一、文件与来源

以 `memory/ST.jsonl` 为建议路径。文件本身就是记录，按原字节保存，不解析、不清洗、不拆章。没有当前工作区时不导入；目标已存在时不静默覆盖。`src/sandbox.ts:63` 已允许扮演模型查阅 `memory/`，不增加权限。

`src/stage/assemble.ts:308-335` 的 `buildWorkspaceGuide()` 已向 Agent 展示工作区资料目录。文件存在时，将原有的 `memory/` 行改为同一行目录数据，例如：

```text
- memory/：MEMORY.md、ST.jsonl（酒馆聊天记录）
```

只列文件身份和位置，不加指令，不加注入点，不增加原行文案长度。无该文件时保持原样。文件删除后，下次装配自然不再列出。无需另建索引、改写 `MEMORY.md` 或把聊天全文放进上下文。

## 二、实现范围

1. **复用文件上传**：CLI `/import` 和 Web 的酒馆导入都只向当前工作区保存原文件。复用 `src/workspace-fs.ts:712` 的 `uploadFsBuffer` 和 `server/rest-workspace.ts:349` 的工作区上传路径，在写入前处理同名冲突。文件树按普通文件展示。
2. **退役旧处理链**：移除 `.liyuan/extensions/roleplay.ts:1373-1452` 的清洗、摘要、场记和 `rp-import` 写入，以及仅供该流程使用的 `sideComplete`。清理 `server/rest.ts:5590` 的缓存转命令、`server/main.ts:5700` 的导入专属树同步与刷盘。`src/chatlog.ts` 的解析器也不再需要，确认无其他调用后连同旧配置、命令说明和专用测试清理。保留旧存档的 `rp-import` 读取兼容。
3. **不动剧情**：不创建或切换工作区和会话，不改开场白、`story/`、世界状态、前情、向量记忆和阅读器。不要求导入后自动续演。

## 三、验收

在已有开场白和正文的工作区通过 CLI 导入。确认只新增一个可见文件，字节与原档一致，已有内容不变，导入过程不调用模型。检查实际请求中的目录行能辨认来源和路径、不含聊天全文；让 Agent 按用户要求查到原档中的指定内容。删掉原档或切到未导入的工作区，目录不再出现该引用。CLI 验收通过后，Web 只验证同一文件上传和展示流程。

## 四、通用大 JSON / JSONL 底座配套（已同日落地）

剥离“酒馆记录”特判前提后，针对所有大型 `.json` / `.jsonl`（酒馆记录、大世界书、大角色卡、大预设等）补齐了一套纯 Node 零依赖的通用只读基础设施：

- **核心引擎**：`src/json-explorer.ts`（JSONL 流式字节偏移索引 + LRU 缓存 + 路径求值 + `inspect` / `slice` / `search` / `get` 四原语）；
- **Agent 双模式共享只读工具**：`src/kernel/json-query-tool.ts`（`json_query` 归入 `NATIVE_TOOL_ACCESS` read 类，受现有沙箱白名单管辖，扮演 / 写作双链路均可突破 50KB 单行限制与沙箱内联脚本拦截）；
- **全作用域前端结构浏览器**：`GET /api/fs/json-query`（覆盖全部 5 种 `FsScope`，突破 512KB 截断）+ `web/src/components/JsonExplorerView.tsx`（挂载于 `FileViewerCenter`，JSONL 呈分页/搜索/倒序/字段开关卡片流，JSON 呈 `[0..49]` 懒分块可折叠树，随时切回原源码视图，不侵入 `<StoryPane />`）；
- **回归测试**：`test/st-chat-import.test.ts`（5 项）与 `test/json-explorer.test.ts`（5 项），连同 `i18n-check` 与隔离浏览器 4 张明暗截图均已验收通过。
