/**
 * 流式渲染自适应节流（借鉴 deepseek-ai/chat-demo useThrottleMarkdownRender）：
 * - 历史/定稿态（enable=false）：零额外调度开销，原值直通；
 * - 流式态（enable=true）：按上一次真实渲染耗时动态计算节流间隔 clamp(lastRenderMs * 2, 40, 450)ms，
 *   兼顾桌面端丝滑跟读与中低端平板（如小新 Pad）在长篇流式下的流畅度。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export function useThrottledValue<T>(value: T, enable: boolean): T {
	const [throttled, setThrottled] = useState<T>(value);
	const latestRef = useRef<T>(value);
	const lastCommitAtRef = useRef<number>(0);
	const lastRenderMsRef = useRef<number>(16);
	const renderStartRef = useRef<number>(0);
	const timerRef = useRef<number | null>(null);

	latestRef.current = value;
	if (enable) {
		renderStartRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
	}

	useLayoutEffect(() => {
		if (!enable || !renderStartRef.current) return;
		const now = typeof performance !== "undefined" ? performance.now() : Date.now();
		lastRenderMsRef.current = Math.max(4, now - renderStartRef.current);
	});

	useEffect(() => {
		if (!enable) {
			if (timerRef.current !== null) {
				window.clearTimeout(timerRef.current);
				timerRef.current = null;
			}
			setThrottled(value);
			return;
		}
		const now = typeof performance !== "undefined" ? performance.now() : Date.now();
		const interval = Math.min(450, Math.max(40, Math.round(lastRenderMsRef.current * 2)));
		const elapsed = now - lastCommitAtRef.current;

		if (elapsed >= interval) {
			if (timerRef.current !== null) {
				window.clearTimeout(timerRef.current);
				timerRef.current = null;
			}
			lastCommitAtRef.current = now;
			setThrottled(value);
			return;
		}
		if (timerRef.current === null) {
			timerRef.current = window.setTimeout(() => {
				timerRef.current = null;
				lastCommitAtRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
				setThrottled(latestRef.current);
			}, interval - elapsed);
		}
	}, [value, enable]);

	useEffect(() => {
		return () => {
			if (timerRef.current !== null) {
				window.clearTimeout(timerRef.current);
				timerRef.current = null;
			}
		};
	}, []);

	return enable ? throttled : value;
}

/** 轻量 1s 计时脉冲（仅在 active=true 时挂载定时器，用于过程组实时耗时） */
export function useTicker(active: boolean, intervalMs = 1000): number {
	const [tick, setTick] = useState(0);
	useEffect(() => {
		if (!active) return;
		const id = window.setInterval(() => setTick((n) => n + 1), intervalMs);
		return () => window.clearInterval(id);
	}, [active, intervalMs]);
	return tick;
}
