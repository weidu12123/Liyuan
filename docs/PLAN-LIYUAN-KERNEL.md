# PLAN-LIYUAN-KERNEL：梨园原生会话循环内核设计与实施执行文档

> **最新状态（2026-12-23）**：**`roleplay` 与 `agent` 双链路已全面统一收口至 `src/kernel/loop.ts`**（2026-12-21 已彻底移除原 `@助手 / server/btw.ts` 旁路通道，由同工作区写作模式完整替代），删除 `src/stage/bridge.ts` 及 `.liyuan/extensions/roleplay.ts` 中的 `StageHooks` 桥接钩子；`pi`（`@liyuan/agent-runtime`）正式降级为底层存储（`SessionManager`）、模型鉴权（`ModelRuntime`）与 7 个编码工具的纯基础库；内核同步新增流式看门狗、参数熔断与写作模式防偷懒插件 `novel-delay-guard`。详见文末 [第十一节](#十一三循环全面统一收口记录2026-12-15)。
>
> **原始阶段二说明（2026-12-04）**：借鉴 DeepSeek Harness（`dsh`）的「极薄内核 + 统一账本投影 + 关卡插件」思路，保持 pi 式的轻量代码体积（不引入 Cordis 重框架）。先将 `agent` 模式迁入验真，稳固后再扩展至全模式与未来阶段三小说特化插件（`docs/PLAN-NOVEL-BACKWARD-DELAY.md`）。

---

## 一、现状代码诊断（真实落点核查）

经逐行核查 `src/stage/engine.ts`、`.liyuan/extensions/roleplay.ts`、`src/conversation-mode.ts`、`src/stage/discussion.ts`、`server/main.ts` 及 `packages/coding-agent/src/core/agent-session.ts`，当前 `agent` 模式依赖 pi 原生循环存在以下 5 处结构性根因：

| # | 现状问题 | 真实代码落点 | 导致的故障形态 |
|---|---|---|---|
| 1 | **`agentTurn` 在循环调度上裸放行 pi** | `src/stage/engine.ts:1794-1797`（`if (agentTurn) return;`） | 只要模型持续吐 `toolCall`，`packages/agent/src/agent-loop.ts:175` 无限续跳，无只读步数上限、无重复读熔断、无强制开口 |
| 2 | **双轨记账与 `aborted` 空残骸污染历史** | `src/stage/engine.ts:1665-1757`（`messageEnd` 强行返回 `{ persist: false }` 绕开 pi 落盘，再手动写 `CONVERSATION_PROCESS_TYPE`）；`src/conversation-mode.ts:106-129` | 中途点 Abort 且未吐字时，空的 `assistant(content: [], stopReason: "aborted")` 进入 `liyuan-process` 并被 `authoringHistory` 原样回放，诱导下一轮模型模仿“沉默连调工具” |
| 3 | **半路 Abort 缺失配对 `toolResult` 与显式中止事实** | `src/stage/engine.ts:1321-1384`（`finishAuthoring`）；`packages/agent/src/agent-loop.ts:215-248` | 一跳内多个 `toolCall` 中途被中止，历史中既缺少明确的“本轮被用户手动按停”事实，也容易出现未闭合工具批次 |
| 4 | **工具执行/重试事件绕道 `session.subscribe` 与全局桥接** | `.liyuan/extensions/roleplay.ts:1146-1224`、`src/stage/bridge.ts:17-55`、`server/main.ts:1660-1776` | `StageEngine` 需把 `hooks` 塞进 `globalThis.__liyuanStageConnections`，再靠 `session.prompt()` 绕一圈回调，且原生工具起止胶囊与重试通知散落在 `server/main.ts:1744-1776` 的 `session.subscribe` 中 |
| 5 | **循环内核与业务模式揉死在一坨 `if (agentTurn)` 里** | `src/stage/engine.ts:998-1931` | 扮演与写作共享同一个 900 行闭包，容易互相漏参数、漏门禁（如阶段一刚修过的 RP `samplers` 泄漏），且无法在不改引擎的前提下插入阶段三“小说反推/延时停轮”等新工序 |

---

## 二、梨园四铁律自检（CLAUDE.md）

1. **铁律一（禁止堆叠提示词）**：
   - `assets/SYSTEM.md`、`assets/AGENT_APPEND_SYSTEM.md` 及所有送模提示词文件 **0 改动**，diff 不增加任何系统提示词长度。
   - 内核与插件只在触发具体事实时（重复读被拦截、上轮被用户手动中止、只读预算到点）通过**工具结果回执**或**会话事件投影**传递客观事实，不向系统提示词摞催告句。
2. **铁律二（禁止堆叠注入）**：
   - 不新增注入点或注入时机；所有送模消息仍经由唯一的 `deriveAgentMessages()`（由现有 `agentHistory` 演进）统一派生。
3. **铁律三（禁止堆叠识别器 / 名单 / 特判）**：
   - 不枚举任何第三方/卡作者/预设作者发明的措辞或正则表达式。
   - “只读工具”的判定完全基于梨园自己发行的协议字段：原生工具查 `NATIVE_TOOL_ACCESS[name] === "read"`（`src/sandbox.ts` 既有唯一来源），自定义工具查自身定义的 `mode === "read"` 或只读集合；重复调用判定基于参数对象深键排序后的 `JSON.stringify` 精确相等。
4. **铁律四（时刻整体性思考 · 三问）**：
   - **全集是什么？** 所有运行在 `agent` 模式下的任务（修卡前端/脚本、查世界书、长篇小说多章读写、常规文件排障）都共用同一个多跳工具循环；问题全集是“循环控制权不在梨园手里、事件落盘与送模投影未解耦、缺少插件式关卡”。
   - **现有机制里谁该对它负责？** 此前没有负责人（借 pi `agentLoop` 裸跑）；本方案新建独立模块目录 `src/kernel/` 作为唯一负责人，上层业务（防失控、未来小说特化）通过标准 `KernelPlugin` 挂载。
   - **在没见过的卡上会怎么表现？** 内核只看工具协议（只读/读写属性、参数精确哈希、Abort 信号、报错分类），不读取也不依赖任何特定角色卡或预设的内容，在任何未知角色卡与写作项目上行为完全一致。

---

## 三、总体架构：极薄内核 + 可插拔关卡（`src/kernel/`）

### 3.1 模块地图（新增与改动边界）

```text
src/kernel/                        ← 新增：梨园原生会话循环内核（零 pi agentLoop 依赖，纯 TypeScript）
├── types.ts                       ← 核心接口：KernelTurn、KernelStep、KernelPlugin、KernelEvent、ToolExecutionSpec
├── ledger.ts                      ← 账本与投影：事件落盘约定（正常消息 vs 纯日志 attempt vs abort 事实）+ deriveMessages()
├── tool-pipeline.ts               ← 统一工具执行管线：preTool → execute（读写分层/并发控制）→ postTool → 中断补全结果对
├── loop.ts                        ← LiyuanKernel 主循环（~350 行）：Turn → Step 调度、原地报错重试/断点续写、撤工具刹车、concludesTurn 停轮
└── plugins/                       ← 阶段二内置通用防失控插件（均实现 KernelPlugin，可独立开关与单测）
    ├── read-budget.ts             ← 连续只读步数预算插件（到点撤只读工具，强制模型开口汇报）
    ├── repeat-guard.ts            ← 同行同参重复调用熔断插件（读类短路拦截 + 写类/通用阶梯提醒）
    └── abort-recovery.ts          ← 用户中止恢复插件（禁止空壳入视野 + 写入显式中止事实 + 急停保护）
```

> **对现有代码的影响面最小化原则**：
> - `src/stage/engine.ts`：仅当 `agentTurn === true` 时走 `runAgentKernelTurn(...)`，**`roleplay` 分支保持 100% 原样不动**；
> - `src/conversation-mode.ts`：在 `authoringHistory()` 中扩展支持新的中止事实事件（`liyuan-turn-aborted`）与跳过纯日志尝试（`liyuan-attempt`），**100% 向后兼容存量 `.jsonl` 会话文件**；
> - `server/main.ts`：向 `StageEngine` 补传 `getNativeTools`（直接复用 pi 已创建的原生七工具实例）与 `onToolStart / onToolEnd / onRetryStart` 事件回调（复用既有广播函数，**零改 `web/` 前端**）。

### 3.2 底层复用的既有设施（严禁造轮子）

新内核直接复用梨园已验证成熟的底层设施，不重写任何协议解析或文件工具：

| 能力 | 直接复用来源 | 真实位置 |
|---|---|---|
| 全渠道模型流式调用（含 OAuth、`thinkingLevelMap`、`onPayload`、`onHeaders`） | `StageDeps.sideStreamFn`（即 `session.modelRuntime.streamSimple`） | `server/main.ts:3254`、`src/stage/engine.ts:146-150` |
| 中转防拦截与拒答级联自愈 | `wrapRelayStreamFn`、`applyRelayHeaders`、`applyRelayPayload` | `src/stage/provider-relay-stream.ts`、`src/stage/provider-relay.ts` |
| 原生七工具（`read/write/edit/bash/grep/find/ls`） | `session.agent.state.tools` / `createAllTools(cwd)` | `packages/coding-agent/src/core/tools/index.ts` |
| 梨园协作工具（`card_project/ask/lorebook_*/memory_*/mcp_*/media_*`） | `StageEngine.#executeCollaboratorTool` | `src/stage/engine.ts:1860-1878` |
| 目录沙箱与命令黑名单 | `createSandboxGate`、`filterSandboxToolContent`、`checkWriteGate` | `src/sandbox.ts`、`src/tools/gate.ts` |
| 可重试错误判定与上下文溢出判定 | `isRetryableAssistantError`（`@liyuan/ai/compat`）、`isContextOverflow`（`@liyuan/ai`） | `src/stage/engine.ts:9-10` |
| 章节快照、讨论压缩、场记与世界线 | `StoryHistory`、`planDiscussionCompaction`、`#afterCheckpoint`、`#compactDiscussion` | `src/stage/engine.ts:1389-1410` |

---

## 四、核心数据结构与接口规格（可实施粒度）

### 4.1 统一事件账本约定（`src/kernel/ledger.ts` + `src/conversation-mode.ts`）

继续写在现有 `SessionManager`（`.jsonl` 会话树）上，**不另建数据库、不破坏老会话与世界线 V2 投影**。新增 2 种轻量自定义条目类型，严格区分“进模型上文”和“仅留排查日志”：

| 条目 `customType` | 存储内容（`data` schema） | 是否进入 `deriveMessages()`（送模） | 作用 |
|---|---|---|---|
| `liyuan-process`（已有） | `{ requestId: string, mode: "agent", message: ContextMessage }` | **是**（但过滤掉 `content` 为空的 `aborted/error` 历史残骸） | 记录本轮已结算的有效 `assistant` 消息（含 `toolCall` 或保留的半截正文）与配对 `toolResult` |
| `liyuan-attempt`（**新增**） | `{ requestId: string, turnStep: number, reason: "aborted" \| "error" \| "retry", errorMessage?: string, thinkingChars: number, timestamp: number }` | **否（绝不送模）** | 借鉴 `dsh` 的 `assistant/attempt`：记录零正文的失败/重试/取消尝试，仅供排障与日志核对，**彻底杜绝空壳污染模型上文** |
| `liyuan-turn-aborted`（**新增**） | `{ requestId: string, executedTools: string[], hadPartialText: boolean, timestamp: number }` | **是**（投影为一条客观说明消息） | 当本轮在执行过工具后被用户手动中止且未输出最终答复时落盘，打破下一轮“沉默重读”惯性 |

**`liyuan-turn-aborted` 投影文案（严格客观事实，支持中/英 `getUiLocale()`）**：
- 中文：`【系统记录】上一轮在调用工具（${tools}）后被用户手动中止，助手尚未给出文字回复。请先直接回应用户接下来的输入，勿在未说明原因的情况下继续静默重复读取。`
- 英文：`[System Record] The previous turn was manually stopped by the user after tool calls (${tools}) before any text reply was delivered. Respond directly to the user's next message first instead of silently re-reading files.`

> 若中止时既未执行工具也未吐字，则只记 `liyuan-attempt`，不注入 `liyuan-turn-aborted`，避免无谓噪声。

**`authoringHistory(branch)`（`src/conversation-mode.ts:106-162`）兼容增强**：
1. 遇到 `liyuan-process` 时，如果 `record.message.role === "assistant"` 且 `stopReason` 为 `"aborted"` 或 `"error"`，且 `content` 内既无非空 `text` 也无 `toolCall`，**直接跳过不入模**（顺带自愈历史上遗留在旧 `.jsonl` 里的空壳残骸）。
2. 遇到 `liyuan-turn-aborted` 时，若其 `executedTools.length > 0 && !hadPartialText`，向 `messages` 推入上述单条 `user` 角色客观事实消息。
3. 校验未闭合工具调用兜底：若历史流中某条 `assistant` 含 `toolCall` 但后续缺失对应 `toolCallId` 的 `toolResult`（例如进程崩溃硬断），回放时自动补一条合成错误回执 `toolResult(isError: true, "Tool execution was interrupted before completion.")`，保证送模协议永远合法。

---

### 4.2 内核生命周期与插件接口（`src/kernel/types.ts`）

```ts
export type TurnEndReason =
	| { kind: "completed" }                      // 模型正常开口收尾（无 toolCall）
	| { kind: "concluded_by_tool"; toolName: string } // 工具或插件返回 concludesTurn: true，主动停轮交还用户
	| { kind: "budget_forced_reply" }            // 步数/只读预算耗尽，撤工具强迫开口后收尾
	| { kind: "aborted"; by: "user" | "plugin"; reason?: string } // 用户按停或插件硬中止
	| { kind: "error"; message: string };        // 耗尽重试后仍失败

export interface KernelToolDef {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	/** 只读 / 读写 / 交互分类：用于预算记账与并发调度（绝不靠工具名正则猜测） */
	access: "read" | "write" | "interactive";
	execute(
		id: string,
		input: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<KernelToolResult>;
}

export interface KernelToolResult {
	content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
	details?: unknown;
	isError?: boolean;
	/** 借鉴 dsh concludesTurn：为 true 时，当前工具批次结算后立即结束本 Turn 并把控制权交还用户 */
	concludesTurn?: boolean;
	/** 本工具额外附带的客观事实提醒（在当前批次全部 toolResult 落账后追加） */
	additionalContext?: string;
}

export interface StepState {
	readonly turnId: string;
	readonly stepIndex: number;              // 从 1 开始
	readonly userText: string;
	/** 当前全量可用工具名（本轮初始） */
	readonly allToolNames: readonly string[];
	/** 本跳实际暴露给模型的工具名（插件可在 beforeStep 中收缩，例如撤除只读工具） */
	activeToolNames: string[];
	/** 连续只读步数计数（一旦出现写工具或交互工具清零） */
	consecutiveReadSteps: number;
	/** 本轮累计总跳数 */
	totalSteps: number;
	/** 上一轮是否处于用户中止状态（供首跳急停保护判断） */
	readonly prevTurnAborted: boolean;
	/** 本跳追加到消息流尾部的轻量事实说明（仅影响派生视图尾部，不修改前缀） */
	stepNotices: string[];
	/** 本轮已结算的原始交换记录 */
	readonly exchanges: ContextMessage[];
}

export interface PreToolDecision {
	action: "allow" | "block";
	/** block 时返回给模型的客观回执 */
	reason?: string;
	/** block 时是否将其标为 isError（重复读熔断可设 false 避免模型误判环境故障，沙箱拒绝设 true） */
	isError?: boolean;
	/** block 后是否直接终止本轮交还用户 */
	concludesTurn?: boolean;
}

export interface PostToolDecision {
	content?: KernelToolResult["content"];
	isError?: boolean;
	concludesTurn?: boolean;
	additionalContext?: string;
}

export interface AfterStepDecision {
	action: "continue" | "force_reply" | "conclude";
	/** force_reply 时需要撤除的工具集合（默认 "read"：只撤只读工具；"all"：撤全部工具） */
	withdraw?: "read" | "all";
	/** 可选的尾部客观状态说明（例如预算已满请汇报结论） */
	notice?: string;
	reason?: string;
}

export interface KernelPlugin {
	readonly name: string;
	/** 每跳送模前：可收缩 activeToolNames 或追加尾部客观状态说明 */
	beforeStep?(state: StepState): Promise<void> | void;
	/** 单个工具执行前（按插件注册顺序串行执行，首个 block 立即短路） */
	preTool?(
		call: { id: string; name: string; input: Record<string, unknown>; access: KernelToolDef["access"] },
		state: StepState,
	): Promise<PreToolDecision | void> | PreToolDecision | void;
	/** 单个工具执行后（即使 preTool block 也会经过，便于重复读守卫计数） */
	postTool?(
		call: { id: string; name: string; input: Record<string, unknown>; access: KernelToolDef["access"] },
		result: KernelToolResult,
		state: StepState,
	): Promise<PostToolDecision | void> | PostToolDecision | void;
	/** 本跳所有工具结算完后：决定继续下一跳、下跳强迫开口、还是直接结束本轮 */
	afterStep?(
		stepOutcome: {
			stepIndex: number;
			toolCalls: Array<{ name: string; access: KernelToolDef["access"]; blocked: boolean; isError: boolean }>;
			assistantText: string;
		},
		state: StepState,
	): Promise<AfterStepDecision | void> | AfterStepDecision | void;
	/** 用户按停或异常中断时的清理钩子 */
	onAbort?(state: StepState): Promise<void> | void;
}
```

> **为阶段三（小说特化）天然留好的插口验证**：
> 未来阶段三写一个 `NovelBackwardDelayPlugin implements KernelPlugin`，无需改动 `src/kernel/loop.ts` 一行代码：
> - 构思态：`preTool` 拦截新建正文文件写入并返回客观状态说明；
> - 草稿落盘：`postTool` 检测到前置草稿写入成功 → 返回 `{ concludesTurn: true }`，内核物理停轮并交还用户审阅；
> - 执笔态：`beforeStep` 确认当章草稿已过审并放行正文写工具，同时在派生视野尾部拼入上章末尾原文语感锚点。

---

### 4.3 统一工具执行管线（`src/kernel/tool-pipeline.ts`）

针对单个 `Step` 中模型输出的 `toolCalls[]`，管线严格按以下规则调度（直接吸取 `dsh-tools` 的屏障 + 补全设计）：

1. **分批并发与屏障调度**：
   - 将连续的 `access === "read"` 工具归为只读并发组，使用有界并发上限 `MAX_PARALLEL_READ_TOOLS = 4`（可配）执行；
   - 凡遇到 `access === "write"` 或 `access === "interactive"`（如 `write`、`edit`、`bash`、`card_project(apply/write)`、`ask`）作为**独占屏障（Barrier）**，必须等待前序组全部结算后再逐个串行执行，避免文件竞争或并发弹多个选择卡；
   - 所有 `toolResult` **严格按模型输出 `toolCalls` 的原始顺序**落盘与回喂。
2. **执行顺序（单个 toolCall）**：
   ```text
   1. 发出 onToolStart(name, input)
   2. 顺序运行各插件 preTool()（首个 action === "block" 立即短路，不执行工具本体）
   3. 未被拦 → 执行 tool.execute(id, input, signal)（抛异常统一捕获转为 isError: true）
   4. 顺序运行各插件 postTool()（可过滤结果内容、可置 concludesTurn、可附 additionalContext）
   5. 发出 onToolEnd(name, result)
   6. 立即落盘 liyuan-process(toolResult) + sm.flush()
   ```
3. **中途 Abort 原子补全（永不缺配对）**：
   - 若执行到第 `k` 个工具时 `signal.aborted === true`：
     - 第 `1..k-1` 个已完成的 `toolResult` 保持完整；
     - 第 `k` 个若未返回，记合成结果 `{ isError: true, content: [{ type: "text", text: "Error: tool execution aborted by user." }] }`；
     - 第 `k+1..N` 个尚未启动的工具，**全部按原序补记合成结果** `{ isError: true, content: [{ type: "text", text: "Error: tool call aborted before dispatch." }] }`；
   - 确保下一次请求中每个 `toolCall` 都有且仅有一个 `toolResult`，绝不触发上游 `missing tool_result` 400 报错。

---

### 4.4 主循环状态机（`src/kernel/loop.ts`）

主函数签名：
```ts
export async function runLiyuanKernelTurn(opts: {
	turnId: string;
	userText: string;
	reuseUserMessage: boolean;
	systemPrompt: string;
	model: StageModelLike;
	auth: { apiKey?: string; headers?: Record<string, string | null> };
	thinkingLevel: string;
	streamFn: StageStreamFn;                  // 已套好 wrapRelayStreamFn 的流式函数
	tools: KernelToolDef[];
	plugins: KernelPlugin[];
	deriveHistory: () => ContextMessage[];    // 从会话树派生历史 + 注入最新 agentStateBlock
	appendProcess: (msg: ContextMessage) => void;
	appendAttempt: (rec: AttemptRecord) => void;
	appendTurnAborted: (rec: TurnAbortedRecord) => void;
	onProviderHeaders?: (headers: Record<string, string>) => void;
	onProviderPayload?: (payload: unknown) => unknown;
	events: KernelEvents;                     // onDelta / onToolStart / onToolEnd / onRetryStart / onActivity
	signal: AbortSignal;
	limits?: {
		maxTotalSteps?: number;               // 默认 20（硬安全天花板，防任何插件漏网的死循环）
		maxRetriesPerStep?: number;           // 默认 5（对齐梨园既有 5 次重试约定）
	};
}): Promise<KernelTurnOutcome>;
```

**每跳（`Step`）精确运转顺序**：
1. **跳前准备**：
   - 初始化本跳 `activeToolNames`（若上一跳触发了 `force_reply`，按 `withdraw` 收缩工具集）；
   - 依次执行所有插件的 `beforeStep(state)`；
   - 调用 `deriveHistory()` 从会话树实时派生当前消息数组，并在尾部追加本跳 `stepNotices`（若有）及本轮前序已完成的工具过程（已在树中，自动包含，**零双份缓存**）。
2. **单跳调模与原地重试（最多 `maxRetriesPerStep = 5` 次）**：
   - 将 `activeToolNames` 对应的工具 schema 传给 `streamFn(model, { systemPrompt, messages, tools }, streamOptions)`；
   - 流式接收 `thinking_delta` / `text_delta` 实时推给 `events.onDelta`；
   - **情况 A：用户手动按停（`signal.aborted` 或 `stopReason === "aborted"`）**：
     - 若本跳已经流出非空正文（`partialText.trim().length > 0`）：将保留的 `thinking + text`（剥除半截未闭合 `toolCall`）记入 `liyuan-process`（标 `liyuanPartialContinuation: true`），以便用户看见已生成内容；
     - 若本跳**未流出任何正文**（零字）：**绝不写 `liyuan-process`**，只写 `liyuan-attempt({ reason: "aborted", ... })`；
     - 执行所有插件 `onAbort(state)` → 退出整个 Turn，返回 `{ reason: { kind: "aborted", by: "user" } }`。
   - **情况 B：模型报错（`stopReason === "error"` 或流抛异常）**：
     - 若已流出非空正文（例如风控半截断流）：将已吐正文以 `stopReason: "length"` + `liyuanPartialContinuation: true` 记入 `liyuan-process`（保留已输出正文不抹除），若仍可重试，则在**下一次 attempt 的派生尾部追加一条临时续写锚点**（不落盘），实现无损断点续写；
     - 若零字报错：只记 `liyuan-attempt({ reason: "error", errorMessage })`，不污染历史；
     - 满足 `isRetryableAssistantError(msg)` 且 `attempt < maxRetriesPerStep`：指数退避（`1s, 2s, 4s, 8s, 10s`）触发 `events.onRetryStart` 后**原地重试当前 Step**（绝不重复追加 `user` 消息）；
     - 超过重试上限或不可重试（如 `isContextOverflow`）：退出 Turn 返回 `{ reason: { kind: "error", message } }`。
   - **情况 C：模型成功返回**：
     - 剥离空回复判定：若 `content` 无 `toolCall` 且无有效 `text`，记 `liyuan-attempt`，结束 Turn；
     - 正常落盘 `liyuan-process(assistantMsg)`；
     - 若 `toolCalls.length === 0`：本轮正常结束，返回 `{ reason: { kind: "completed" } }`（若本跳是 `force_reply` 触发的，返回 `budget_forced_reply`）。
3. **工具批次执行**：
   - 交给 `executeToolBatch()` 执行全部 `toolCalls`；
   - 若中途 `signal.aborted`，自动补全所有未分发工具的取消回执，执行 `onAbort` 后返回 `aborted`；
   - 若任意工具或 `postTool` 返回 `concludesTurn === true`：立即结束本 Turn，返回 `{ reason: { kind: "concluded_by_tool", toolName } }`（**直接停靠交还用户，绝不再发下一跳**）。
4. **跳尾决策（`afterStep`）**：
   - 统计本跳是否纯只读：若所有非被拒工具均为 `access === "read"`，则 `state.consecutiveReadSteps++`，否则归零；
   - 依次调用插件的 `afterStep(outcome, state)`：
     - 命中 `conclude` → 立即结束本 Turn；
     - 命中 `force_reply` → 标记下一跳撤除指定工具并带入 `notice`；
     - 若 `state.totalSteps >= maxTotalSteps - 1` → 内核硬保底，自动转为 `force_reply(withdraw: "all")`，确保最后 1 跳必开口、永不死循环。

---

## 五、阶段二内置的三个通用插件规格（含精确阈值与文案）

### 插件 1：连续只读探索步数预算（`src/kernel/plugins/read-budget.ts`）

- **解决什么病**：模型面对大工程或几十章小说，一轮内连跳 6～8 次只读文件不向用户说一个字（生产实例事故根因之一）。
- **配置与默认阈值**（支持未来在配置中覆盖）：
  - `maxConsecutiveReadSteps = 4`（单轮内连续纯只读探索最多 4 跳；一旦发生写操作或 `ask` 交互即清零重新计）。
- **精确判定**：
  - 在 `afterStep` 中检查 `state.consecutiveReadSteps >= maxConsecutiveReadSteps`；
  - 触发时返回：
    ```ts
    {
      action: "force_reply",
      withdraw: "read",   // 撤除所有 access === "read" 的工具；保留写工具与开口能力（若再次无进展，下一跳撤全部）
      notice: en
        ? `[Session Loop] Reached ${maxConsecutiveReadSteps} consecutive read-only steps in this turn. Read tools are paused for this step; summarize your findings or next plan directly to the user first.`
        : `【会话循环】本轮已连续执行 ${maxConsecutiveReadSteps} 步纯只读查阅，本跳已暂挂只读工具；请先基于已读内容直接向用户汇报结论或下一步方案。`
    }
    ```
  - 若模型在这一跳仍试图调用其他非读工具失败或未开口，下跳由 `maxTotalSteps` 或二次触发升级为 `withdraw: "all"`，物理保证必须开口。

### 插件 2：同行同参重复调用熔断（`src/kernel/plugins/repeat-guard.ts`）

- **解决什么病**：模型失忆或钻牛角尖，反复用完全相同的参数重复读同一份文件/同一段行号，或反复死磕一个被沙箱拒绝的工具。
- **精确指纹函数（纯函数，可直接单测）**：
  - `canonicalArgs(input: Record<string, unknown>): string`：递归按 key 字母排序后 `JSON.stringify`（直接借鉴 `dsh` `repeat-tool-reminder` 的 `sortJsonValue`），确保 `{ offset: 1, limit: 200 }` 与 `{ limit: 200, offset: 1 }` 哈希一致；
  - `callKey = "${toolName}::${canonicalArgs(input)}"`。
- **双轨熔断策略（区分只读 vs 写/通用，避免误伤又彻底阻断死循环）**：
  1. **只读文件/资源重复读取（`access === "read"`）**：
     - 维护本会话活跃窗口内的已读集合 `readCache: Map<string, { stepIndex: number; chars: number }>`（每次任意 `access === "write"` 工具成功执行后，**自动清空 `readCache`**，因为文件可能已被改写，修改后再读是合法的！）；
     - 同时在每次进入新 Turn 时，若上下文没有被截断/压缩，保留最近 `RECENT_TURNS_KEEP = 2` 轮的只读指纹（与阶段一已修好的 24,000 字未决保留联动）；
     - **触发阈值**：同一 `callKey` 在 `readCache` 中已存在（即第 2 次完全同参重读未修改资源）：
       - 在 `preTool` 中**直接 `block` 短路**（`isError: false`，不浪费 IO、不膨胀上下文），回执：
         - 中文：`该资源（${toolName}）的同一区段已在前文完整读取且期间未被修改，无需重复读取。请直接基于上下文中已有内容继续处理或回复用户。`
         - 英文：`This exact resource slice (${toolName}) was already read earlier and has not been modified since. Continue or reply directly using the content already in context.`
       - 若同一 Turn 内模型无视回执**连续 3 次**撞到只读熔断，在 `afterStep` 升级触发 `force_reply(withdraw: "read")` 逼其开口。
  2. **非只读工具 / 被拒工具连续死磕（借鉴 `dsh` `repeat-tool-reminder`）**：
     - 在 `postTool` 中计数连续完全相同的 `callKey`（不论成功还是被拒）；
     - 达到 `thresholds = [3, 5]` 时，通过 `additionalContext` 附一条精简事实提醒（指出工具名与连续次数，要求换方案或向用户说明阻塞点）；达到 `5` 次时在 `afterStep` 触发 `force_reply(withdraw: "all")`。
     - 新 Turn 开始且用户发出新消息时，清零连续死磕计数。

### 插件 3：用户中止现场恢复与急停保护（`src/kernel/plugins/abort-recovery.ts`）

- **解决什么病**：生产实例事故中“用户按停 → 留下空壳回复 → 用户追问‘停下/回答问题’ → 模型继续静默狂调 6 个读工具”的恶性循环。
- **精确行为**：
  1. **中止落账（`onAbort`）**：
     - 统计本轮 `state.exchanges` 中实际执行过的工具名（去重取前 6 个）以及是否已有非空正文；
     - 若 `executedTools.length > 0 && !hadPartialText`，调用 `appendTurnAborted(...)` 向 `.jsonl` 写入 `liyuan-turn-aborted` 条目；
     - 彻底杜绝空 `assistant(content: [])` 落入 `liyuan-process`。
  2. **次轮首跳急停保护（`beforeStep`）**：
     - 检查 `state.prevTurnAborted === true && state.stepIndex === 1` 且当前用户输入为简短交互/质问（`userText.trim().length <= 40` 且不含明确文件路径/代码块）：
     - 在首跳向 `state.stepNotices` 追加极短客观提醒（`上一轮刚被用户中止，请优先直接回应用户关切`），**并把本轮首跳的只读步数上限临时收紧为 `1`（即 `read-budget` 最多允许 1 跳查证，超过即强迫开口）**；
     - 不硬剥夺全部工具（防止用户说的是“继续改吧”），但绝不允许再出现“刚被按停又静默连读 6 跳”的失控体验。

---

## 六、与 `StageEngine`、`server/main.ts` 及现有系统的精确接缝

| 文件 | 行号 / 位置 | 具体改动内容 |
|---|---|---|
| `src/stage/engine.ts` | `StageEvents`（`190-220` 行） | 新增可选回调：`onToolStart?(name, input)`、`onToolEnd?(name, result, isError)`、`onRetryStart?(attempt, maxAttempts, delayMs, reason)` |
| `src/stage/engine.ts` | `StageDeps`（`220-290` 行） | 新增可选依赖：`getNativeTools?(): KernelToolDef[]`、`getBaseSystemPrompt?(): string`（用于获取 `SYSTEM.md + APPEND_SYSTEM.md + AGENTS.md + skills` 基座，不经 `roleplay.ts` 钩子绕道） |
| `src/stage/engine.ts` | `#turn()`（`992-1932` 行） | 当 `agentTurn === true` 时，不再调用 `connection.activate()` 与 `session.prompt()`，改为组装 `KernelToolDef[]`（原生七工具经 `sandboxGate` + 协作工具经 `#executeCollaboratorTool`）与三个通用插件，直接调用 `runLiyuanKernelTurn(...)`，随后照旧执行既有 `finishAuthoring`（汇总 `rpTimeline` 展示条目）+ `StoryHistory.commit()` + `#afterCheckpoint()` + `#compactDiscussion()`。**`!agentTurn`（扮演模式）代码一字不动** |
| `src/stage/engine.ts` | `abort()`（约 `920` 行） | `agentTurn` 运行时直接 `this.#abort?.abort()` 即可立即穿透到 `streamFn` 和工具 `signal`，不再依赖 `session.abort()` |
| `src/conversation-mode.ts` | `authoringHistory()`（`106-162` 行） | 支持过滤旧空壳 `aborted/error` assistant、回放 `liyuan-turn-aborted` 客观事实、自动补齐崩溃缺失的 `toolResult` |
| `server/main.ts` | `new StageEngine(...)`（`3023-3290` 行） | ① 注入 `getNativeTools`（从 `session` 原生工具构造，直接走 `createAllTools(cwd)`）与 `getBaseSystemPrompt`；② 接线 `onToolStart` / `onToolEnd` / `onRetryStart` 到既有 `toolStartDetail` / `summarizeToolResult` / `broadcast` / `cli?.out`（与 `1744-1776` 行完全同形） |
| `src/stage/provider-relay.ts` | 现有（阶段一已修） | 确认 `packContextIntoToolDescription` 识别 `liyuan-turn-aborted` 投影的 `user` 消息为正常边界，且与内核的 `deriveHistory()` 口径一致 |

---

## 七、分刀实施计划（严禁跳刀，每刀独立验收）

| 刀 | 实施范围 | 产出文件 | 验收判据 |
|---|---|---|---|
| **刀 1** | 梨园原生循环内核本体（不接生产路径） | `src/kernel/types.ts`、`src/kernel/ledger.ts`、`src/kernel/tool-pipeline.ts`、`src/kernel/loop.ts`、`test/kernel-loop.test.ts` | 假流单测全绿：正常多跳、读写屏障与只读并发、Abort 零字进 `attempt` 不入上文、Abort 半截字保留、Abort 自动补齐未分发工具回执、5 次重试 + 断点续写、`concludesTurn` 立即停轮 |
| **刀 2** | 三个通用防失控插件 | `src/kernel/plugins/read-budget.ts`、`repeat-guard.ts`、`abort-recovery.ts`、`test/kernel-plugins.test.ts` | 失败表面单测全绿：连续 4 跳只读自动撤读工具逼开口、同参重读第 2 次短路拦截、文件被写后缓存清零允许再读、被拒工具连磕 3/5 次阶梯拦截、Abort 后落 `liyuan-turn-aborted` 且次轮首跳收紧 |
| **刀 3** | `agent` 模式切入梨园内核（扮演不动） | `src/stage/engine.ts`、`src/conversation-mode.ts`、`server/main.ts`、`test/stage-engine.test.ts` | 既有全量测试零新增失败（扮演全绿、沙箱/黑名单全绿、检查点/世界线 V2 跳转全绿、讨论压缩全绿）；`agent` 模式彻底不再走 `session.prompt()` |
| **刀 4** | 纯 CLI 真模型实弹验真（隔离实例） | 无业务代码改动；仅输出实弹验收报告 | 在独立隔离数据根下启动 `server/main.ts --cli`，用真实模型跑通 4 个高压失败场景（见第八节），核对 `.jsonl` 行级 timestamp 与内容无空壳、无冗余 `model_change`、无重读死循环 |

---

## 八、对着出错形态设计的验收方案（`feedback-test-for-failure-surfaces`）

### 8.1 单元测试必测失败表面（`test/kernel-*.test.ts`）

1. **连续读档死循环面**：假模型持续发 6 跳不同参数的 `read` 工具 → 第 4 跳结束后第 5 跳送模请求中**不再包含只读工具**，模型被逼开口，Turn 以 `budget_forced_reply` 结束。
2. **重复读同一文件面**：假模型第 1 跳读 `a.md (offset=1, limit=200)`，第 2 跳以 `{ limit: 200, offset: 1 }` 重读 → `preTool` 直接短路（工具 `execute` 调用次数仍为 1），返回不重读回执；若第 2 跳先 `edit a.md` 再读 `a.md`，允许正常读取。
3. **半路 Abort 空残骸面**：假模型第 1 跳读 3 个文件成功，第 2 跳正在流式输出思考（0 正文）时触发 `AbortController.abort()` → 树上写入 `liyuan-attempt` 与 `liyuan-turn-aborted`，**无任何 `content: []` 的 `assistant` 进入 `authoringHistory()`**。
4. **多工具批次中途 Abort 缺配对面**：假模型一跳吐出 4 个 `toolCall`，第 2 个执行中触发 `abort()` → 落盘的 `toolResult` 严格为 4 条（按原序补齐第 3、4 条的 `aborted before dispatch`），下一轮 `deriveHistory()` 校验 100% 配对合法。
5. **半截正文断流断点续写面**：假模型吐出 600 字正文后以 `stopReason: "error"`（可重试错误）中断 → 已吐 600 字落入 `liyuan-process(liyuanPartialContinuation: true)`，第 2 次原地重试带着续写锚点接着吐出后 400 字，最终合并为完整 1000 字且 `user` 消息不重复。
6. **工具主动停轮面（为阶段三小说草稿探路）**：假工具返回 `{ concludesTurn: true }` → 本跳工具结算后立即结束 Turn（`reason.kind === "concluded_by_tool"`），内核不再发起下一次 LLM 请求。
7. **沙箱与黑名单穿透面**：原生 `bash` 输入 `rm -rf .` 或 `read` 越出卡目录 → 与原 `sandboxGate` 完全一致拦截，不因脱离 pi `agentLoop` 而降级。
8. **中转上下文搬运联动面**：开启 `contextPackMode: "tool-desc"` 下连续 2 轮（第 1 轮读档中途 Abort、第 2 轮追问）→ 核对发出的 payload 中保留第 1 轮完整工具结果与 `liyuan-turn-aborted` 事实，无 800 字误截断。

### 8.2 纯 CLI 真模型隔离实弹验收（刀 4，**绝不拿假单测替代真模型**）

按 `ref-isolated-instance-testing` 起隔离实例（不碰用户正式数据），使用 `node --import tsx server/main.ts --cli` 指向一个含复杂角色卡前端与多章正文的测试项目，用真实模型实测 4 个高压场景：
1. **重现线上事故场景**：开启中转 `contextPackMode: "tool-desc"`，要求模型检查复杂状态栏并中途按 `Ctrl+C`（Abort）→ 紧接着输入「停下，回答我你刚才看到什么问题」→ 验证模型立刻用中文直接作答，不再重读同一批文件。
2. **重现只读步数刹车**：要求模型“通读整个工程所有文件和手册再给报告”→ 验证连续只读 4 跳后内核自动收紧只读工具，模型主动开口做阶段汇报。
3. **验证写章与世界线快照完整**：在 CLI 下让模型新建一章并局部修改 → 检查 `正文/` 文件、`StoryHistory` 检查点、`/worldline` 节点与 `/back` 回退全部正常；检查 `.jsonl` 中无空 `content: []`、无重复 `model_change`。
4. **验证切模型零乱码**：在挂有 `temperature: 2.0` RP 预设的环境下，于写作模式切换至 DeepSeek 渠道发言 → 验证无乱码、无采样参数泄漏。

### 8.3 本阶段明确“测不到”的盲区（诚实单列）

1. **Web 前端实时视觉渲染**：本阶段不改动 `web/` 代码，CLI 验真只验证服务端发出的 WS 帧格式（`delta`/`activity`/`compaction`/`agent`）与既有协议一致；真正的浏览器双色视觉观感将在后续联调或阶段四实拍截图审图。
2. **扮演模式（`roleplay`）迁移行为**：本阶段有意保持扮演模式原样不动，故不涉及扮演稿纸/分段/场记在梨园新内核上的运行验证（仅通过既有回归测试确认扮演未被误伤）。
3. **小说创作文学质量与「反推/延时」手感**：本阶段只验证内核底座与 `concludesTurn` 停轮机制本身，真实多章小说创作质量属于阶段三范围（需在逐项拍板 5 项小说设计细则后专项实跑）。

---

## 九、已确认参数（实施口径）

1. **连续只读探索上限**：默认 **4 跳**（遇刚被 Abort 且简短追问时临时收紧为 **1 跳**；期间只要执行写操作或 `ask` 即清零），单轮绝对上限 **20 跳**。
2. **同参重读拦截粒度**：同一份未修改文件的同一区段，第 **2 次**完全同参重读由 `preTool` 直接短路拦截（`isError: false`），任意写工具成功后自动清空读缓存；无视提醒连撞 3 次升级撤读工具。
3. **混合工具读写判定**：`KernelToolDef` 新增可选 `classifyAccess?(input)`，`card_project` 按 `action` 拆判（`guide/outline/inspect/read/check/preview` 为 `read`，其余写动作归 `write`）。

---

## 十、落地状态与验收底账（2026-12-04）

**状态**：刀 1 ～ 刀 4 全部完成，已热同步至远程测试容器并重建生效；`roleplay` 模式与 `web/` 前端 **0 改动**；本地开发仓暂未提交，供用户体验观察。

### 10.1 实际产出与改动清单

- **新增内核（7 文件）**：
  - `src/kernel/types.ts`、`src/kernel/ledger.ts`、`src/kernel/tool-pipeline.ts`、`src/kernel/loop.ts`
  - `src/kernel/plugins/read-budget.ts`、`src/kernel/plugins/repeat-guard.ts`、`src/kernel/plugins/abort-recovery.ts`
- **最小接缝改动（3 文件）**：
  - `src/stage/engine.ts`：`StageEvents` 新增 `onToolStart` / `onToolEnd` / `onRetryStart`；`agentTurn === true` 彻底脱离 `session.prompt()` 与 `getStageConnection`，改由 `runLiyuanKernelTurn()` 驱动并挂载 `sandbox-and-gate` + 3 个通用防失控插件；收尾复用 `finishAuthoring()`、`StoryHistory.commit()`、`#afterCheckpoint()`、`#compactDiscussion()`。
  - `src/conversation-mode.ts`：`authoringHistory()` 跳过 `liyuan-attempt` 与空壳失败/中止的 `liyuan-process` assistant，回放 `liyuan-turn-aborted`，结尾经 `repairUnclosedToolCalls()` 保证配对合法。
  - `server/main.ts`：接线 `onToolStart` / `onToolEnd` / `onRetryStart` 到既有 `broadcast` 与 `cli?.out`。
- **新增测试（3 文件）**：
  - `test/kernel-loop.test.ts`（6 项）、`test/kernel-plugins.test.ts`（4 项）、`test/kernel-integration.test.ts`（2 项，以 `noExtensions: true` 验证 `agent` 模式零依赖 pi 扩展与 `session.prompt()`）。

### 10.2 验证结果

1. **类型检查**：`tsc --noEmit` 检查全部 7 个 `src/kernel/**` 文件 → **0 错误**。
2. **自动化测试**：新增 3 套内核测试 + 既有 `stage-engine`、`sandbox`、`provider-relay`、`provider-relay-stream`、`samplers`、`discussion`、`conversation-mode`、`agent-mode`、`bash-denylist`、`story-history`、`worldline`、`i18n` 回归套件 → **193 / 193 全部通过**。
3. **隔离 `--cli` 真模型实弹（`deepseek/deepseek-flash`，开启 `contextPackMode: "tool-desc"` + 极端 `samplers: { temperature: 2.0, top_p: 1.0 }`）**：
   - 连续要求逐个读取 6 个文件 → 第 4 跳后 `read-budget` 触发，模型停手汇总；
   - 要求写新章 `007-结局.md` → `write` 成功落盘，`StoryHistory` 检查点与场记正常执行，零乱码（采样隔离生效）；
   - 跨轮重读同一未改文件 `001-开篇.md` → `repeat-guard` 直接短路拦截，模型基于上文直接作答；
   - `ask` 中止测试干净退出（`aborted`）；
   - 核查 `.jsonl`：2 轮共 17 行，`emptyAborted = 0`，无冗余 `model_change` 刷屏。
   - 顺带记录一个既有小现象（非内核引入）：`--cli` 模式下输入 `/worldline` 会被当作普通消息发给模型，而非被 CLI 命令路由拦截。

### 10.3 待体验后决定事项

- 体验观察若干天后，根据实际使用反馈再决定：① 是否将阶段一与阶段二拆分提交至 `private`（及挑通用部分回 `Liyuan-oss`）；② 是否启动阶段三（先逐项敲定 `docs/PLAN-NOVEL-BACKWARD-DELAY.md` §3.2 五项设计，再做成第 5 个 `KernelPlugin`）。

---

## 十一、三循环全面统一收口记录（2026-12-15）

**目标**：彻底解决 `agent`（`src/kernel/loop.ts`）、`roleplay`（`AgentSession.prompt` + `StageHooks`）、`@助手`（独立 `createAgentSession`）三套循环并存造成的分裂，使梨园全部对话执行路径共用唯一循环、唯一中转防拦截传输、唯一沙箱/门禁管线与唯一讨论压缩能力。

### 11.1 最新 `src/kernel/` 模块地图

```text
src/kernel/
├── types.ts                       # 统一内核契约（新增 onStreamEvent / onRetryReset / onAssistantMessage）
├── ledger.ts                      # 统一账本辅助（liyuan-attempt / liyuan-turn-aborted / 未闭合工具修补）
├── tool-pipeline.ts               # 只读 4 路并发 + 写/交互独占屏障 + Abort 自动配对回执
├── loop.ts                        # 唯一 Turn→Step 驱动（含半截正文保字、撤全部工具后幻觉即停）
├── relay.ts                       # 三模式唯一中转防拦截与采样参数传输封装（createKernelRelayTransport）
├── native-tools.ts                # 7 编码工具工厂封装、载体工具、重试配置对齐、沙箱门禁插件、跨轮资源戳
├── discussion-compact.ts          # 通用讨论层压缩（agent 模式与 @助手 共用）
└── plugins/
    ├── read-budget.ts             # 连续只读探索预算（agent 默认 4 跳；roleplay 紧凑 3 跳）
    ├── repeat-guard.ts            # 同参重复读熔断 + 跨轮 mtime/workspaceContentStamp 外部修改感知
    ├── abort-recovery.ts          # 中止空壳隔离与次轮急停保护
    └── rp-stage.ts                # 扮演舞台领域插件（多拍稿纸、toolcall_* 实时预览、直出代收、修订恢复、20 轮上限刹车）
```

### 11.2 关键架构收口点

1. **`pi` 正式降级为底层基础设施库**：不再调用 `AgentSession.prompt()` 驱动任何主对话或旁路对话；仅复用 `SessionManager`（JSONL 会话树落盘）、`ModelRuntime`（全渠道鉴权与 `streamSimple`）、`SettingsManager` 与 7 个原生编码工具工厂。
2. **`roleplay` 迁入统一内核**：
   - [src/stage/engine.ts](../src/stage/engine.ts) 移除 300+ 行 `StageHooks` 巨型对象与 `bridge.ts` 依赖，通过 `runLiyuanKernelTurn` + `createRpStagePlugin` 驱动扮演；
   - 扮演模式天然获得 **只读 4 路并发**（V3 扮演查阅 `lore/` / `memory/` 不再串行排队）、**`repeat-guard` 重复读熔断**、**扮演 3 跳 `read-budget` 软刹车** 与 **`liyuan-attempt` 报错隔离**；
   - `draft_seal` / `previous_draft_edit` 通过内核 `concludesTurn` 语义在单/混合批次均立即停轮，省去旧 `pi` 的多余请求；修复 `content_filter` 保字 `stopReason: "length"` 归一及参数流中途 `abort()` 救回半段草稿落树。
3. **`@助手`（`server/btw.ts`）迁入统一内核**：
   - 彻底移除独立 `createAgentSession` / `DefaultResourceLoader` / `btwExtension`，直接基于 `SessionManager` + `runLiyuanKernelTurn` + `createKernelRelayTransport` + `runDiscussionCompaction` 运行；
   - 100% 兼容既有 `<ws>/.liyuan/btw/*.jsonl` 历史与 `retry`/`rewind`/`deleteTurn`/`clear`/`syncProject` 操作，新增超窗口自动讨论压缩与零字报错 `liyuan-attempt` 隔离。
4. **清理退役桥接**：
   - 删除 `src/stage/bridge.ts`；
   - 精简 `.liyuan/extensions/roleplay.ts`，移除 `connectStage`/`activeStage` 与 10 个退役桥接事件钩子，仅保留会话缓存同步、MCP 同步与 CLI 命令外壳。

### 11.3 全量验收（2026-12-15）

- `npm --prefix web run typecheck` → **exit 0**
- `npm --prefix web run build` → **exit 0**（127 modules）
- `node --test test/*.test.ts` → **916 / 916 PASS（0 fail, 0 skipped）**，含新增 3 组专项回归测试（零扩展宿主独立扮演、扮演只读预算与重复读熔断、`@助手` 零字重试隔离与超窗自动压缩）及 `i18n-check` / `i18n-en-pipeline` 全绿。
