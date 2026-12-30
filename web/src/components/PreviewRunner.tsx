/**
 * agent 预览运行器 V2：接到 `card_preview` 帧，按真实明暗主题与正式气泡宽度可见地渲染当前创作稿，
 * 按序执行可选交互探针、收集几何硬体检与纯静态渲染快照、在父页经零 XSS 净化拍成真截图，
 * 一次性回报服务端供多模态模型审图。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { CardProjectPreview } from "../../../src/card-authoring-types.ts";
import { apiPost } from "../api.ts";
import { capturePreviewSnapshotsToImage, type PreviewFrameSnapshot } from "../capturePreview.ts";
import { buildCardAuthoringPreview, CARD_PREVIEW_SANDBOX, cardPreviewUrl } from "../cardAuthoringPreview.ts";
import "./CardAuthoring.css";
import { FloatWindow } from "./FloatWindow.tsx";
import { t } from "../i18n/index.ts";

export interface CardPreviewRequestFrame {
	id: string;
	data: CardProjectPreview;
	message: string;
	variables: Record<string, unknown>;
	wait: number;
	sourceUsed?: "latest" | "greeting" | "custom";
	theme?: "current" | "light" | "dark";
	viewportWidth?: number;
	interactions?: Array<{ click?: string; fill?: { selector: string; value: string }; waitMs?: number }>;
	capture?: boolean;
}
export type PreviewEvent = { token: string; level: string; source: string; message: string };

function resolveHostTheme(pref?: "current" | "light" | "dark"): "light" | "dark" {
	if (pref === "light" || pref === "dark") return pref;
	if (typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "dark") return "dark";
	return "light";
}

function measureChatBubbleWidth(explicit?: number): number {
	if (typeof explicit === "number" && Number.isFinite(explicit)) return Math.min(1440, Math.max(320, Math.round(explicit)));
	if (typeof document !== "undefined") {
		const el = document.querySelector<HTMLElement>(".msg-body, .story-body, .chat-stream");
		const w = el?.getBoundingClientRect().width;
		if (w && w >= 320) return Math.min(1440, Math.round(w));
	}
	return 720;
}

function formatPreviewEventMessage(e: PreviewEvent): string {
	if (e.level === "interaction") {
		try {
			const parsed = JSON.parse(e.message) as { step?: number; action?: string; ok?: boolean; detail?: string };
			return `${parsed.ok ? "✓" : "✗"} #${parsed.step ?? "?"} ${parsed.action ?? ""} — ${parsed.detail ?? ""}`;
		} catch {
			return e.message;
		}
	}
	return e.message;
}

/** 预览壳事件的可读列表：ready/dom/snapshot 不上屏，错误红字 */
export function PreviewEventList({ events }: { events: PreviewEvent[] }) {
	const shown = events.filter((e) => e.level !== "ready" && e.level !== "dom" && e.level !== "snapshot");
	if (!shown.length) return null;
	return (
		<div className="card-preview-events">
			{shown.map((e, i) => (
				<pre key={i} className={e.level === "error" ? "card-authoring-error" : "card-preview-event"}>
					{e.source}：{formatPreviewEventMessage(e)}
				</pre>
			))}
		</div>
	);
}

export function PreviewRunner({ request, onClose }: { request: CardPreviewRequestFrame | null; onClose: () => void }) {
	const [events, setEvents] = useState<PreviewEvent[]>([]);
	const [state, setState] = useState<"running" | "capturing" | "reported" | "timeout">("running");
	const [shotNote, setShotNote] = useState<string>("");
	const frame = useRef<HTMLIFrameElement>(null);

	const themeUsed = useMemo(() => resolveHostTheme(request?.theme), [request?.id, request?.theme]);
	const viewportWidth = useMemo(() => measureChatBubbleWidth(request?.viewportWidth), [request?.id, request?.viewportWidth]);
	const url = useMemo(
		() =>
			request
				? cardPreviewUrl(
						buildCardAuthoringPreview(request.data, request.message, request.variables, request.id, {
							theme: themeUsed,
							viewportWidth,
							interactions: request.interactions,
						}),
					)
				: "",
		[request, themeUsed, viewportWidth],
	);

	useEffect(() => {
		if (!request) return;
		setEvents([]);
		setState("running");
		setShotNote("");
		const collected: PreviewEvent[] = [];
		const snapshots = new Map<string, PreviewFrameSnapshot>();
		let plainText = "";
		let ready = false;
		let done = false;
		const timers: Array<ReturnType<typeof setTimeout>> = [];
		const later = (fn: () => void, ms: number) => {
			const id = setTimeout(fn, ms);
			timers.push(id);
			return id;
		};

		const report = async (isReady: boolean) => {
			if (done) return;
			done = true;
			let screenshot:
				| { data: string; mimeType: "image/png" | "image/jpeg"; width: number; height: number; clipped?: boolean; note?: string }
				| undefined;
			if (isReady && request.capture !== false) {
				setState("capturing");
				const shot = await capturePreviewSnapshotsToImage({
					frames: [...snapshots.values()],
					plainText,
					theme: themeUsed,
					width: viewportWidth,
				});
				if (shot) {
					screenshot = shot;
					if (shot.data) setShotNote(`${shot.width}×${shot.height}`);
				}
			}
			const cleanEvents = collected
				.filter((e) => e.level !== "snapshot")
				.map(({ level, source, message }) => ({ level, source, message }));
			try {
				await apiPost("/api/preview/report", {
					id: request.id,
					ready: isReady,
					events: cleanEvents,
					themeUsed,
					viewportWidth,
					...(screenshot ? { screenshot } : {}),
				});
				setState("reported");
			} catch {
				setState("timeout");
			}
		};

		const triggerSnapshotAndReport = () => {
			try {
				frame.current?.contentWindow?.postMessage({ liyuanPreviewSnapshot: true, capture: request.capture !== false }, "*");
			} catch {
				/* 帧已卸载 */
			}
			later(() => void report(true), 1000);
		};

		const runInteractionsThenSnapshot = () => {
			const steps = request.interactions ?? [];
			if (steps.length === 0) {
				triggerSnapshotAndReport();
				return;
			}
			let idx = 0;
			const next = () => {
				if (done) return;
				if (idx >= steps.length) {
					triggerSnapshotAndReport();
					return;
				}
				const cur = steps[idx]!;
				const stepNum = idx + 1;
				idx++;
				try {
					frame.current?.contentWindow?.postMessage({ liyuanPreviewInteract: true, step: stepNum, interaction: cur }, "*");
				} catch {
					/* ignore */
				}
				later(next, cur.waitMs ?? 350);
			};
			next();
		};

		const onMessage = (e: MessageEvent) => {
			const p = (e.data as { liyuanCardPreview?: PreviewEvent } | null)?.liyuanCardPreview;
			if (!p || p.token !== request.id || typeof p.message !== "string") return;
			if (p.level === "snapshot") {
				try {
					const parsed = JSON.parse(p.message) as PreviewFrameSnapshot;
					if (parsed && typeof parsed.bodyHtml === "string") {
						snapshots.set(parsed.source || p.source, parsed);
					}
				} catch {
					/* ignore */
				}
				return;
			}
			if (p.level === "dom" && p.source === "预览") { // i18n-ignore：预览壳内部协议源名
				try {
					const parsed = JSON.parse(p.message) as { text?: string };
					if (typeof parsed.text === "string") plainText = parsed.text;
				} catch {
					/* ignore */
				}
			}
			const item = { ...p, message: p.message.slice(0, 8000) };
			collected.push(item);
			setEvents((old) => [...old.slice(-199), item]);
			if (p.level === "ready" && !ready) {
				ready = true;
				later(runInteractionsThenSnapshot, request.wait);
			}
		};

		window.addEventListener("message", onMessage);
		const guard = later(() => {
			if (!ready) void report(false);
		}, request.wait + 12_000);
		return () => {
			window.removeEventListener("message", onMessage);
			clearTimeout(guard);
			for (const id of timers) clearTimeout(id);
		};
	}, [request, themeUsed, viewportWidth]);

	if (!request) return null;
	const errors = events.filter((e) => e.level === "error").length;
	const stateText =
		state === "running"
			? t("运行中")
			: state === "capturing"
				? t("截图中")
				: state === "reported"
					? t("已回报")
					: t("回报失败");
	const title =
		t("Agent 预览 · {state}", { state: stateText }) +
		(errors ? t(" · {n} 个错误", { n: errors }) : "") +
		(shotNote ? ` · ${shotNote}` : "");

	return (
		<FloatWindow id="card-preview" title={title} onClose={onClose}>
			<div className="card-preview-runner">
				<iframe
					key={request.id}
					ref={frame}
					title={t("Agent 预览")}
					sandbox={CARD_PREVIEW_SANDBOX}
					src={url}
					style={{ colorScheme: themeUsed }}
				/>
				<PreviewEventList events={events} />
			</div>
		</FloatWindow>
	);
}
