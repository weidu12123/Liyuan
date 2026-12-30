/**
 * agent 预览通道 V2（docs/PLAN-CARD-TOOLS-V2.md §五）：
 *
 * 把当前创作稿（含当前预设显示正则）交给连接中的页面，在真实明暗主题、正式气泡宽度与
 * 实时/初始变量下渲染，执行可选交互探针、收集几何硬体检与零 XSS 视觉 PNG 截图后回报服务端。
 * 无浏览器连接时自动在服务端完成静态管线追踪并返回 visualVerified: false（绝不发假绿灯）。
 */
import type { CardProjectBuild, CardProjectPreview } from "../src/card-authoring-types.ts";
import { traceCardFrontPipeline, type CardPreviewPipelineTrace } from "../src/card-preview-pipeline.ts";
import { workspaceContentStamp } from "../src/workspace.ts";
import { checkWorkspaceIntegrity } from "../src/workspace-check.ts";
import { buildWorkspaceFrontSnapshot, readWorkspaceCardData } from "../src/workspace-codec.ts";

/**
 * V3 直读工作区构建预览载荷（完全跳过黑盒 PNG 与 `创作/` 影子草稿账本）。
 * 保持 `CardProjectPreview` 形状，无缝复用现有 `PreviewRunner`、管线追踪、几何体检与零 XSS 截图链路。
 */
export function buildWorkspacePreview(
	workspaceDir: string,
	userName: string,
): CardProjectPreview {
	const data = readWorkspaceCardData(workspaceDir, userName);
	const front = buildWorkspaceFrontSnapshot(workspaceDir, { enabled: true, userName });
	const check = checkWorkspaceIntegrity(workspaceDir);
	const stamp = workspaceContentStamp(workspaceDir);
	const build: CardProjectBuild = {
		base: stamp,
		hash: stamp,
		changed: [],
		errors: check.errors.map((e) => ({ resource: e.file, message: e.message })),
		checkedScripts: data.authorScripts.map((s) => s.id),
		checkedPatterns: data.rawRegexScripts.map((r, i) => String(r.scriptName || `rule-${i + 1}`)),
		added: [],
		removed: [],
		meta: [],
		cover: false,
		stale: [],
	};
	return {
		build,
		front,
		greetings: data.greetings,
		variables: data.initVariables,
	};
}

export interface CardPreviewInteraction {
	click?: string;
	fill?: { selector: string; value: string };
	waitMs?: number;
}

export interface CardPreviewInteractionResult {
	step: number;
	action: string;
	ok: boolean;
	detail: string;
}

export interface CardPreviewScreenshotPayload {
	data: string;
	mimeType: "image/png" | "image/jpeg";
	width: number;
	height: number;
	clipped?: boolean;
	note?: string;
}

export interface CardPreviewRequest {
	id: string;
	data: CardProjectPreview;
	message: string;
	variables: Record<string, unknown>;
	/** 页面就绪后再观察多少毫秒 */
	wait: number;
	sourceUsed: "latest" | "greeting" | "custom";
	theme: "current" | "light" | "dark";
	viewportWidth?: number;
	interactions?: CardPreviewInteraction[];
	capture: boolean;
	pipeline: CardPreviewPipelineTrace;
}

export interface CardPreviewEvent {
	level: string;
	source: string;
	message: string;
}

export interface CardPreviewReport {
	id: string;
	ready: boolean;
	events: CardPreviewEvent[];
	themeUsed?: "light" | "dark";
	viewportWidth?: number;
	screenshot?: CardPreviewScreenshotPayload;
}

export interface CardPreviewFrame {
	source: string;
	text?: string;
	textLength?: number;
	elements?: number;
	tags?: Record<string, number>;
	images?: number;
	brokenImages?: number;
	width?: number;
	height?: number;
	scrollWidth?: number;
	scrollHeight?: number;
	horizontalOverflowPx?: number;
	verticalClipPx?: number;
	overflowSelectors?: string[];
	invisibleReason?: string;
	isProgramApp?: boolean;
}

export interface CardPreviewResult {
	ok: boolean;
	ready: boolean;
	visualVerified: boolean;
	sourceUsed: "latest" | "greeting" | "custom";
	themeUsed: "light" | "dark" | "unknown";
	viewportWidth?: number;
	message: string;
	pipeline: CardPreviewPipelineTrace;
	errors: string[];
	warnings: string[];
	actions: string[];
	interactionResults: CardPreviewInteractionResult[];
	frames: CardPreviewFrame[];
	blockingIssues: string[];
	screenshot: {
		captured: boolean;
		width?: number;
		height?: number;
		clipped?: boolean;
		note?: string;
	};
	/** 仅供 card_preview 工具提取为多模态 image 块，不输出进文本 JSON */
	screenshotImage?: { data: string; mimeType: string };
	build: Pick<CardProjectBuild, "changed" | "errors" | "added" | "removed" | "meta">;
	note?: string;
}

export interface LivePreviewSource {
	message?: string;
	variables?: Record<string, unknown>;
}

const clampWait = (v: unknown) =>
	typeof v === "number" && Number.isFinite(v) ? Math.min(15000, Math.max(500, Math.floor(v))) : 2500;
const clampWidth = (v: unknown): number | undefined =>
	typeof v === "number" && Number.isFinite(v) ? Math.min(1440, Math.max(320, Math.floor(v))) : undefined;
const record = (v: unknown): Record<string, unknown> | null =>
	v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function sanitizeInteractions(raw: unknown): CardPreviewInteraction[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const out: CardPreviewInteraction[] = [];
	for (const item of raw.slice(0, 10)) {
		const r = record(item);
		if (!r) continue;
		const waitMs =
			typeof r.waitMs === "number" && Number.isFinite(r.waitMs)
				? Math.min(3000, Math.max(50, Math.floor(r.waitMs)))
				: 350;
		if (typeof r.click === "string" && r.click.trim()) {
			out.push({ click: r.click.trim().slice(0, 200), waitMs });
			continue;
		}
		const fill = record(r.fill);
		if (fill && typeof fill.selector === "string" && fill.selector.trim() && typeof fill.value === "string") {
			out.push({ fill: { selector: fill.selector.trim().slice(0, 200), value: fill.value.slice(0, 500) }, waitMs });
		}
	}
	return out.length > 0 ? out : undefined;
}

/** 组装一次预览请求（优先对齐当前真实会话消息与实时变量，无正文则平滑回落第 0 条开场白） */
export function buildCardPreviewRequest(
	id: string,
	data: CardProjectPreview,
	args: Record<string, unknown>,
	live?: LivePreviewSource,
): CardPreviewRequest {
	const rawSource = typeof args.source === "string" ? args.source.trim() : "auto";
	const customMsg = typeof args.message === "string" && args.message.trim() ? args.message : "";
	const hasGreetingIdx = typeof args.greeting === "number" && Number.isInteger(args.greeting) && args.greeting >= 0;
	const greetingIdx = hasGreetingIdx ? (args.greeting as number) : 0;
	const greetingFallback = data.greetings[greetingIdx] ?? data.greetings[0] ?? "";
	const liveMsg = typeof live?.message === "string" && live.message.trim() ? live.message : "";

	let sourceUsed: "latest" | "greeting" | "custom";
	let message: string;
	if (customMsg || rawSource === "custom") {
		sourceUsed = "custom";
		message = customMsg || greetingFallback;
	} else if (hasGreetingIdx || rawSource === "greeting") {
		sourceUsed = "greeting";
		message = greetingFallback;
	} else if ((rawSource === "latest" || rawSource === "auto") && liveMsg) {
		sourceUsed = "latest";
		message = liveMsg;
	} else {
		sourceUsed = "greeting";
		message = greetingFallback;
	}

	const defaultVars = sourceUsed === "latest" && live?.variables ? live.variables : data.variables;
	const variables = record(args.variables) ?? defaultVars;
	const themeRaw = typeof args.theme === "string" ? args.theme.trim() : "current";
	const theme: "current" | "light" | "dark" =
		themeRaw === "light" || themeRaw === "dark" ? themeRaw : "current";
	const viewportWidth = clampWidth(args.viewportWidth);
	const interactions = sanitizeInteractions(args.interactions);
	const capture = args.capture !== false;
	const pipeline = traceCardFrontPipeline(message, data.front, 0);

	return {
		id,
		data,
		message,
		variables,
		wait: clampWait(args.wait),
		sourceUsed,
		theme,
		...(viewportWidth !== undefined ? { viewportWidth } : {}),
		...(interactions ? { interactions } : {}),
		capture,
		pipeline,
	};
}

/** 汇总预览结果：把管线追踪、JS 错误、几何硬体检与交互结果统一收口为严格 ok 与 blockingIssues */
export function summarizeCardPreview(request: CardPreviewRequest, report: CardPreviewReport | null): CardPreviewResult {
	const build = {
		changed: request.data.build.changed,
		errors: request.data.build.errors,
		added: request.data.build.added,
		removed: request.data.build.removed,
		meta: request.data.build.meta,
	};
	const baseMsg = request.message.length > 200 ? `${request.message.slice(0, 200)}…` : request.message;
	const staticIssues: string[] = [];

	if (request.pipeline.residualPlaceholders.length > 0) {
		staticIssues.push(
			`渲染后仍残留未替换占位符或宏：${request.pipeline.residualPlaceholders.join("、")}（请检查显示正则是否启用、findRegex 是否匹配、或 minDepth/maxDepth 是否过滤）`,
		);
	}

	if (!report) {
		return {
			ok: false,
			ready: false,
			visualVerified: false,
			sourceUsed: request.sourceUsed,
			themeUsed: request.theme === "current" ? "unknown" : request.theme,
			...(request.viewportWidth !== undefined ? { viewportWidth: request.viewportWidth } : {}),
			message: baseMsg,
			pipeline: request.pipeline,
			errors: [],
			warnings: [],
			actions: [],
			interactionResults: [],
			frames: [],
			blockingIssues: staticIssues,
			screenshot: { captured: false, note: "未收到浏览器渲染回报，仅完成服务端静态管线追踪" },
			build,
			note: "页面没有在限时内回报预览结果",
		};
	}

	const errors: string[] = [];
	const warnings: string[] = [];
	const actions: string[] = [];
	const interactionResults: CardPreviewInteractionResult[] = [];
	const frames = new Map<string, CardPreviewFrame>();

	for (const e of report.events) {
		const text = e.message.length > 4000 ? `${e.message.slice(0, 4000)}…` : e.message;
		if (e.level === "error") errors.push(`${e.source}：${text}`);
		else if (e.level === "warning") warnings.push(`${e.source}：${text}`);
		else if (e.level === "action") actions.push(`${e.source}：${text}`);
		else if (e.level === "interaction") {
			try {
				const parsed = record(JSON.parse(e.message));
				if (parsed) {
					interactionResults.push({
						step: Number(parsed.step ?? interactionResults.length + 1),
						action: String(parsed.action ?? ""),
						ok: parsed.ok === true,
						detail: String(parsed.detail ?? ""),
					});
				}
			} catch {
				// ignore malformed interaction event
			}
		} else if (e.level === "dom") {
			try {
				const parsed = record(JSON.parse(e.message));
				if (parsed) frames.set(e.source, { source: e.source, ...parsed } as CardPreviewFrame);
			} catch {
				// ignore malformed dom summary
			}
		}
	}

	const frameList = [...frames.values()];
	const blockingIssues = [...staticIssues];

	// 几何与可见性硬体检（只针对消息帧，不误判隐藏的页面脚本宿主帧）
	const messageFrames = frameList.filter((f) => f.source !== "预览" && f.source !== "页面脚本");
	if (request.pipeline.htmlDetected && messageFrames.length === 0) {
		blockingIssues.push("管线检测到 HTML 界面产物，但浏览器未渲染出任何消息 HTML 帧（可能被剥壳或标签未闭合）。");
	}
	for (const f of messageFrames) {
		if (typeof f.horizontalOverflowPx === "number" && f.horizontalOverflowPx > 4) {
			const sel = f.overflowSelectors?.length ? `（溢出元素：${f.overflowSelectors.slice(0, 3).join(", ")}）` : "";
			blockingIssues.push(`${f.source} 存在横向溢出 ${Math.round(f.horizontalOverflowPx)}px${sel}`);
		}
		if (!f.isProgramApp && typeof f.verticalClipPx === "number" && f.verticalClipPx > 8) {
			blockingIssues.push(`${f.source} 内容被纵向裁切 ${Math.round(f.verticalClipPx)}px（内容高 ${f.scrollHeight}px > 帧高 ${f.height}px）`);
		}
		if (typeof f.brokenImages === "number" && f.brokenImages > 0) {
			blockingIssues.push(`${f.source} 存在 ${f.brokenImages} 张加载失败的图片（brokenImages=${f.brokenImages}）`);
		}
		if (f.invisibleReason) {
			blockingIssues.push(`${f.source} 疑似不可见：${f.invisibleReason}`);
		}
	}
	for (const ir of interactionResults) {
		if (!ir.ok) {
			blockingIssues.push(`交互第 ${ir.step} 步失败（${ir.action}）：${ir.detail}`);
		}
	}

	const shot = report.screenshot;
	const hasShot = Boolean(shot && typeof shot.data === "string" && shot.data.length > 0);
	const visualVerified = report.ready;
	const ok =
		visualVerified &&
		errors.length === 0 &&
		build.errors.length === 0 &&
		blockingIssues.length === 0;

	return {
		ok,
		ready: report.ready,
		visualVerified,
		sourceUsed: request.sourceUsed,
		themeUsed: report.themeUsed ?? (request.theme === "current" ? "unknown" : request.theme),
		...(report.viewportWidth ?? request.viewportWidth ? { viewportWidth: report.viewportWidth ?? request.viewportWidth } : {}),
		message: baseMsg,
		pipeline: request.pipeline,
		errors,
		warnings,
		actions,
		interactionResults,
		frames: frameList,
		blockingIssues,
		screenshot: hasShot
			? {
					captured: true,
					width: shot!.width,
					height: shot!.height,
					...(shot!.clipped ? { clipped: true } : {}),
					...(shot!.note ? { note: shot!.note } : {}),
				}
			: {
					captured: false,
					note: request.capture ? (shot?.note || "本次未生成截图") : "已显式关闭截图（capture=false）",
				},
		...(hasShot ? { screenshotImage: { data: shot!.data, mimeType: shot!.mimeType } } : {}),
		build,
	};
}

/** 挂起表：一次请求等第一份回报；无页面连接时立即返回静态管线诊断 + visualVerified: false */
export class CardPreviewHub {
	#pending = new Map<string, { request: CardPreviewRequest; resolve: (r: CardPreviewReport | null) => void; timer: NodeJS.Timeout }>();
	#seq = 0;
	readonly #send: (request: CardPreviewRequest) => number;
	constructor(send: (request: CardPreviewRequest) => number) {
		this.#send = send;
	}

	nextId(): string {
		return `p${Date.now().toString(36)}-${++this.#seq}`;
	}

	run(request: CardPreviewRequest, timeoutMs = request.wait + 25_000): Promise<CardPreviewResult> {
		return new Promise((resolve) => {
			const finish = (report: CardPreviewReport | null) => resolve(summarizeCardPreview(request, report));
			const timer = setTimeout(() => {
				if (this.#pending.delete(request.id)) finish(null);
			}, timeoutMs);
			this.#pending.set(request.id, { request, resolve: finish, timer });
			if (this.#send(request) === 0) {
				clearTimeout(timer);
				this.#pending.delete(request.id);
				resolve({
					...summarizeCardPreview(request, null),
					note: "当前没有已连接的浏览器页面，仅完成服务端静态管线校验（未进行真实渲染与视觉截图）；请在浏览器打开梨园后重调 card_preview。",
				});
			}
		});
	}

	/** 页面回报；重复或过期的回报返回 false */
	settle(report: CardPreviewReport): boolean {
		const p = this.#pending.get(report.id);
		if (!p) return false;
		clearTimeout(p.timer);
		this.#pending.delete(report.id);
		p.resolve(report);
		return true;
	}

	/** 新页面连上时补发未决请求 */
	pending(): CardPreviewRequest[] {
		return [...this.#pending.values()].map((p) => p.request);
	}
}
