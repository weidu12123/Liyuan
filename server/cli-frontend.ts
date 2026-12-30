/**
 * 梨园终端前端（`--cli`）：参数解析、无竞态读行/选择卡队列、流式与 NDJSON 结构化输出。
 *
 * 解决的历史缺陷：
 * 1. 管道多行输入时 `rl.close` 提前触发导致中途 `cli.ask()` 直接读到 null 判停 →
 *    统一 `lineBuffer`，`ask()` 优先消费已缓存行再判断 `closed`。
 * 2. 选择卡明确标注来源并串行消费，防止多路输入串线。
 * 3. `Ctrl+C` 无法取消挂起选择卡 / `shutdown()` 未关闭 `readline` →
 *    暴露 `cancelPendingAsk()` 与 `close()`。
 * 4. 外部模型/自动化脚本难解析人类文本 →
 *    新增 `--json`（NDJSON）、`-p/--prompt`、`--api`、`--yes`、`--non-interactive`、`--workspace`、`--mode`、`--model`。
 */

import { createInterface } from "node:readline";
import {
	formatAskAnswersText,
	type AskAnswerItem,
	type AskQuestionItem,
	type AskReplyOutcome,
} from "../src/ask-choice.ts";

export interface CliParsedArgs {
	cliMode: boolean;
	newSession: boolean;
	global: boolean;
	help: boolean;
	workspace?: string;
	mode?: "roleplay" | "agent";
	model?: string;
	prompt?: string;
	api?: { method: string; path: string; bodyRaw?: string };
	json: boolean;
	yes: boolean;
	nonInteractive: boolean;
	showSecrets: boolean;
}

export function parseCliArgs(argv: readonly string[]): CliParsedArgs {
	const out: CliParsedArgs = {
		cliMode: false,
		newSession: false,
		global: false,
		help: false,
		json: false,
		yes: false,
		nonInteractive: false,
		showSecrets: false,
	};

	const readNext = (i: number): string | undefined => {
		const v = argv[i + 1];
		return v !== undefined ? v : undefined;
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--cli") {
			out.cliMode = true;
		} else if (arg === "--new") {
			out.newSession = true;
		} else if (arg === "--global" || arg === "--no-workspace") {
			out.global = true;
		} else if (arg === "--help" || arg === "-h") {
			out.help = true;
		} else if (arg === "--json") {
			out.json = true;
			out.cliMode = true;
		} else if (arg === "--yes" || arg === "-y") {
			out.yes = true;
		} else if (arg === "--non-interactive" || arg === "--batch") {
			out.nonInteractive = true;
		} else if (arg === "--show-secrets") {
			out.showSecrets = true;
		} else if (arg === "--workspace" || arg === "-w") {
			const v = readNext(i);
			if (v !== undefined) {
				out.workspace = v;
				i++;
			}
		} else if (arg.startsWith("--workspace=")) {
			out.workspace = arg.slice("--workspace=".length);
		} else if (arg === "--mode" || arg === "-m") {
			const v = (readNext(i) ?? "").toLowerCase();
			if (v) {
				out.mode = v === "agent" || v === "write" || v === "writing" ? "agent" : "roleplay";
				i++;
			}
		} else if (arg.startsWith("--mode=")) {
			const v = arg.slice("--mode=".length).toLowerCase();
			out.mode = v === "agent" || v === "write" || v === "writing" ? "agent" : "roleplay";
		} else if (arg === "--model") {
			const v = readNext(i);
			if (v !== undefined) {
				out.model = v;
				i++;
			}
		} else if (arg.startsWith("--model=")) {
			out.model = arg.slice("--model=".length);
		} else if (arg === "-p" || arg === "--prompt") {
			const v = readNext(i);
			if (v !== undefined) {
				out.prompt = v;
				out.cliMode = true;
				i++;
			}
		} else if (arg.startsWith("--prompt=")) {
			out.prompt = arg.slice("--prompt=".length);
			out.cliMode = true;
		} else if (arg === "--api") {
			const method = readNext(i);
			const path = argv[i + 2];
			if (method && path) {
				const maybeBody = argv[i + 3];
				const hasBody = maybeBody !== undefined && !maybeBody.startsWith("--") && maybeBody !== "-p" && maybeBody !== "-y";
				out.api = {
					method: method.toUpperCase(),
					path,
					...(hasBody ? { bodyRaw: maybeBody } : {}),
				};
				out.cliMode = true;
				i += hasBody ? 3 : 2;
			}
		}
	}

	return out;
}

export function formatCliUsage(): string {
	return [
		"梨园（Liyuan）终端与服务器启动参数：", // i18n-ignore：CLI 帮助文本
		"  node server/main.ts [选项]", // i18n-ignore：CLI 帮助文本
		"",
		"模式入口：", // i18n-ignore：CLI 帮助文本
		"  (无 --cli)                     启动 Web 服务（默认 HOST=0.0.0.0 PORT=7620）", // i18n-ignore：CLI 帮助文本
		"  --cli                          进入交互式终端 REPL（不启动 HTTP/WS）", // i18n-ignore：CLI 帮助文本
		"  -p, --prompt <文本或斜杠命令>   单轮非交互执行并自动退出（隐含 --cli）", // i18n-ignore：CLI 帮助文本
		"  --api <METHOD> <path> [json]   进程内直调任意 /api/* 控制端点并退出（隐含 --cli）", // i18n-ignore：CLI 帮助文本
		"",
		"启动上下文与自动化选项：", // i18n-ignore：CLI 帮助文本
		"  --global, --no-workspace       以无工作区独立会话启动（继承全局技能与采样配置）", // i18n-ignore：CLI 帮助文本
		"  -w, --workspace <id|名称>      启动时切换至指定 V3 工作区", // i18n-ignore：CLI 帮助文本
		"  -m, --mode <roleplay|agent>    启动时切换扮演（roleplay）或写作（agent）模式", // i18n-ignore：CLI 帮助文本
		"  --model <provider/id|条目名>   启动时切换主模型", // i18n-ignore：CLI 帮助文本
		"  --new                          新建干净会话（不续接上次会话）", // i18n-ignore：CLI 帮助文本
		"  --json                         以每行一个 JSON（NDJSON）输出全部事件与结果", // i18n-ignore：CLI 帮助文本
		"  -y, --yes                      自动放行交互确认卡/沙箱授权/高风险控制审批", // i18n-ignore：CLI 帮助文本
		"  --non-interactive              禁止等待 stdin 确认（无 --yes 时直接拒绝）", // i18n-ignore：CLI 帮助文本
		"  --show-secrets                 在 CLI 管理输出中允许展示完整凭据（默认脱敏）", // i18n-ignore：CLI 帮助文本
		"  -h, --help                     显示本帮助并退出", // i18n-ignore：CLI 帮助文本
		"",
		"交互内常用命令：/help  /status  /global  /workspace  /mode  /model  /channel  /config  /api  /exit", // i18n-ignore：CLI 帮助文本
	].join("\n");
}

function streamLabel(kind: string): string {
	if (kind === "thinking") return "思考"; // i18n-ignore：终端日志
	if (kind === "text" || kind === "draft") return "";
	return kind;
}

/** 根据选项文案挑选「自动批准」首选（`--yes` 使用） */
function pickAutoApproveOption(options: string[]): string {
	const preferred = options.find((o) => /(允许|同意|继续|确认|本次|本会话|allow|approve|yes|ok|continue)/i.test(o));
	return preferred ?? options[0] ?? "yes";
}

export interface CliFrontendOptions {
	json?: boolean;
	yes?: boolean;
	nonInteractive?: boolean;
	input?: NodeJS.ReadableStream;
	output?: NodeJS.WritableStream;
	isTTY?: boolean;
}

export interface CliFrontend {
	readonly jsonMode: boolean;
	readonly autoYes: boolean;
	readLine(promptPrefix?: string): Promise<string | null>;
	out(s: string): void;
	emitEvent(event: Record<string, unknown>, humanLine?: string): void;
	stream(kind: string, delta: string): void;
	ask(
		question: string,
		options: string[],
		signal?: AbortSignal,
		meta?: { source?: "stage" | "host" },
	): Promise<string | undefined>;
	askStructured(
		question: string,
		options: string[],
		signal?: AbortSignal,
		meta?: { source?: "stage" | "host"; questions?: AskQuestionItem[] },
	): Promise<AskReplyOutcome>;
	hasPendingAsk(): boolean;
	cancelPendingAsk(): boolean;
	close(): void;
}

export function createCliFrontend(opts: CliFrontendOptions = {}): CliFrontend {
	const input = opts.input ?? process.stdin;
	const output = opts.output ?? process.stdout;
	const isTTY = opts.isTTY ?? ((input as { isTTY?: boolean }).isTTY === true);
	const jsonMode = opts.json === true;
	const autoYes = opts.yes === true;
	const nonInteractive = opts.nonInteractive === true;

	const rl = createInterface({ input, output, terminal: isTTY && !jsonMode });
	const lineBuffer: string[] = [];
	let mainWaiter: ((v: string | null) => void) | null = null;
	const askWaiters: Array<(v: string | null) => void> = [];
	let closed = false;

	rl.on("line", (line) => {
		const topAsk = askWaiters.pop();
		if (topAsk) {
			topAsk(line);
			return;
		}
		const w = mainWaiter;
		if (w) {
			mainWaiter = null;
			w(line);
		} else {
			lineBuffer.push(line);
		}
	});

	rl.on("close", () => {
		closed = true;
		while (askWaiters.length > 0) {
			askWaiters.pop()!(null);
		}
		const w = mainWaiter;
		if (w) {
			mainWaiter = null;
			w(null);
		}
	});

	// 半成品流式行状态：确保不同通道或日志不互相撕裂
	let open = false;
	let openKind: string | null = null;
	const closeLine = () => {
		if (!open) return;
		output.write("\n");
		open = false;
		openKind = null;
	};

	const writeJson = (obj: Record<string, unknown>) => {
		output.write(`${JSON.stringify(obj)}\n`);
	};

	const out = (s: string) => {
		if (jsonMode) {
			if (s.trim()) writeJson({ type: "log", text: s });
			return;
		}
		closeLine();
		output.write(`${s}\n`);
	};

	const emitEvent = (event: Record<string, unknown>, humanLine?: string) => {
		if (jsonMode) {
			writeJson(event);
			return;
		}
		if (humanLine !== undefined) out(humanLine);
	};

	const readLine = (promptPrefix?: string): Promise<string | null> => {
		const next = lineBuffer.shift();
		if (next !== undefined) return Promise.resolve(next);
		if (closed) return Promise.resolve(null);
		if (isTTY && !jsonMode && promptPrefix) {
			closeLine();
			output.write(promptPrefix);
		}
		return new Promise((resolve) => {
			mainWaiter = resolve;
		});
	};

	/** 选择卡专用读行：优先消费预读队列（修复管道多行提前 EOF 杀选择卡），再挂接实时读线 */
	const readAskLine = (): { promise: Promise<string | null>; cancel: () => void } => {
		if (lineBuffer.length > 0) {
			const picked = lineBuffer.shift();
			return { promise: Promise.resolve(picked ?? null), cancel: () => {} };
		}
		if (closed) return { promise: Promise.resolve(null), cancel: () => {} };
		let entry: ((v: string | null) => void) | undefined;
		const promise = new Promise<string | null>((resolve) => {
			entry = resolve;
			askWaiters.push(resolve);
		});
		return {
			promise,
			cancel: () => {
				if (!entry) return;
				const idx = askWaiters.indexOf(entry);
				if (idx >= 0) askWaiters.splice(idx, 1);
			},
		};
	};

	return {
		jsonMode,
		autoYes,
		readLine,
		out,
		emitEvent,
		stream(kind: string, delta: string) {
			if (!delta) return;
			if (jsonMode) {
				writeJson({ type: "delta", kind, delta });
				return;
			}
			const prefix = streamLabel(kind) ? `[${streamLabel(kind)}] ` : "";
			if (!open || openKind !== kind) {
				closeLine();
				if (prefix) output.write(prefix);
				open = true;
				openKind = kind;
			}
			output.write(prefix ? delta.replace(/\n/g, `\n${prefix}`) : delta);
		},
		async ask(
			question: string,
			options: string[],
			signal?: AbortSignal,
			meta?: { source?: "stage" | "host" },
		): Promise<string | undefined> {
			const source = meta?.source ?? "stage";
			const tag = source === "host" ? "确认" : "选择"; // i18n-ignore：终端日志
			if (autoYes) {
				const picked = pickAutoApproveOption(options);
				emitEvent({ type: "choice", source, question, options, auto: true, answer: picked }, `[${tag}:auto] ${question} -> ${picked}`);
				return picked;
			}
			if (nonInteractive) {
				emitEvent({ type: "choice", source, question, options, stopped: true, reason: "non-interactive" }, `[${tag}] 非交互模式已拒绝：${question}`); // i18n-ignore：终端日志
				return undefined;
			}
			if (jsonMode) {
				writeJson({ type: "choice", source, question, options });
			} else {
				closeLine();
				output.write(`\n[${tag}] ${question}\n`);
				options.forEach((o, i) => output.write(`  ${i + 1}. ${o}\n`));
				output.write("  0. 停止\n"); // i18n-ignore：终端日志
			}
			const askHandle = readAskLine();
			const aborted = new Promise<null>((resolve) => {
				if (signal?.aborted) {
					askHandle.cancel();
					resolve(null);
					return;
				}
				signal?.addEventListener(
					"abort",
					() => {
						askHandle.cancel();
						resolve(null);
					},
					{ once: true },
				);
			});
			const line = (await Promise.race([askHandle.promise, aborted]))?.trim();
			if (!line || line === "0" || /^(stop|停止|cancel|取消)$/i.test(line)) {
				emitEvent({ type: "choice_resolved", source, stopped: true }, `[${tag}] 停止`); // i18n-ignore：终端日志
				return undefined;
			}
			const n = Number.parseInt(line, 10);
			if (Number.isFinite(n) && n >= 1 && n <= options.length) {
				const picked = options[n - 1]!;
				emitEvent({ type: "choice_resolved", source, answer: picked }, `[${tag}] ${picked}`);
				return picked;
			}
			emitEvent({ type: "choice_resolved", source, answer: line }, `[${tag}] ${line}`);
			return line;
		},
		async askStructured(
			question: string,
			options: string[],
			signal?: AbortSignal,
			meta?: { source?: "stage" | "host"; questions?: AskQuestionItem[] },
		): Promise<AskReplyOutcome> {
			const list: AskQuestionItem[] =
				meta?.questions && meta.questions.length > 0
					? meta.questions
					: [{ question, options: options.map((label) => ({ label })) }];
			const source = meta?.source ?? "stage";
			const tag = source === "host" ? "确认" : "选择"; // i18n-ignore：终端日志
			if (list.length === 1 && !list[0]!.multiSelect) {
				const q = list[0]!;
				const flat = q.options.map((o) => o.label);
				const ans = await this.ask(q.question, flat, signal, meta);
				if (ans === undefined) return { stop: true };
				const isListed = flat.includes(ans);
				const item: AskAnswerItem = {
					question: q.question,
					selected: isListed ? [ans] : [],
					...(!isListed ? { customText: ans } : {}),
				};
				return { value: ans, answers: [item] };
			}
			if (autoYes) {
				const answers: AskAnswerItem[] = list.map((q) => {
					const rec = q.options.find((o) => o.recommended) ?? q.options[0];
					const picked = rec?.label ?? pickAutoApproveOption(q.options.map((o) => o.label));
					return { question: q.question, ...(q.multiSelect ? { multiSelect: true } : {}), selected: picked ? [picked] : [] };
				});
				const value = formatAskAnswersText(answers);
				emitEvent({ type: "choice", source, questions: list, auto: true, answers, answer: value }, `[${tag}:auto] ${value}`);
				return { value, answers };
			}
			if (nonInteractive) {
				emitEvent({ type: "choice", source, questions: list, stopped: true, reason: "non-interactive" }, `[${tag}] 非交互模式已拒绝：${question}`); // i18n-ignore：终端日志
				return { stop: true };
			}
			const answers: AskAnswerItem[] = [];
			for (let qi = 0; qi < list.length; qi++) {
				const q = list[qi]!;
				const flat = q.options.map((o) => o.label);
				const header = list.length > 1 ? `(${qi + 1}/${list.length}) ${q.question}` : q.question;
				if (jsonMode) {
					writeJson({ type: "choice", source, question: q.question, options: flat, multiSelect: Boolean(q.multiSelect), index: qi + 1, total: list.length });
				} else {
					closeLine();
					output.write(`\n[${tag}] ${header}${q.multiSelect ? "（可多选，逗号分隔如 1,3）" : ""}\n`); // i18n-ignore：终端日志
					q.options.forEach((o, i) => {
						const badge = o.recommended ? "（推荐）" : ""; // i18n-ignore：终端日志
						const desc = o.description ? ` — ${o.description}` : "";
						output.write(`  ${i + 1}. ${o.label}${badge}${desc}\n`);
					});
					output.write("  0. 停止\n"); // i18n-ignore：终端日志
				}
				const askHandle = readAskLine();
				const aborted = new Promise<null>((resolve) => {
					if (signal?.aborted) {
						askHandle.cancel();
						resolve(null);
						return;
					}
					signal?.addEventListener(
						"abort",
						() => {
							askHandle.cancel();
							resolve(null);
						},
						{ once: true },
					);
				});
				const line = (await Promise.race([askHandle.promise, aborted]))?.trim();
				if (!line || line === "0" || /^(stop|停止|cancel|取消)$/i.test(line)) {
					emitEvent({ type: "choice_resolved", source, stopped: true }, `[${tag}] 停止`); // i18n-ignore：终端日志
					return { stop: true };
				}
				if (q.multiSelect) {
					const tokens = line.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
					const selected: string[] = [];
					const extras: string[] = [];
					for (const tok of tokens) {
						const n = Number.parseInt(tok, 10);
						if (/^\d+$/.test(tok) && n >= 1 && n <= flat.length) {
							const picked = flat[n - 1]!;
							if (!selected.includes(picked)) selected.push(picked);
						} else {
							extras.push(tok);
						}
					}
					const customText = extras.join(" ");
					answers.push({
						question: q.question,
						multiSelect: true,
						selected,
						...(customText ? { customText } : {}),
					});
				} else {
					const n = Number.parseInt(line, 10);
					if (/^\d+$/.test(line) && n >= 1 && n <= flat.length) {
						answers.push({ question: q.question, selected: [flat[n - 1]!] });
					} else {
						answers.push({ question: q.question, selected: [], customText: line });
					}
				}
			}
			const value = formatAskAnswersText(answers);
			emitEvent({ type: "choice_resolved", source, answers, answer: value }, `[${tag}] ${value}`);
			return { value, answers };
		},
		hasPendingAsk() {
			return askWaiters.length > 0;
		},
		cancelPendingAsk() {
			const top = askWaiters.pop();
			if (!top) return false;
			top(null);
			return true;
		},
		close() {
			closeLine();
			try {
				rl.close();
			} catch {
				/* ignore */
			}
		},
	};
}
