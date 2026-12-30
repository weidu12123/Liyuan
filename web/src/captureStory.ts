/**
 * 把当前稿子画面截成 PNG（agent 的 screenshot 工具用）。
 *
 * 截的是页面里真实渲染的那一块：卡皮肤画在同源 iframe 里，mermaid 是内联 SVG。
 * html-to-image 拍不到别的文档，所以先把每个同源 iframe 的内容内联进克隆体再拍。
 * file 给了就只截那一章（.story-chapter），否则截整页稿子（.story-body）。
 */
import { toPng } from "html-to-image";

const inlineFrames = (source: HTMLElement, clone: HTMLElement): void => {
	const srcFrames = [...source.querySelectorAll("iframe")];
	const dstFrames = [...clone.querySelectorAll("iframe")];
	srcFrames.forEach((frame, i) => {
		const dst = dstFrames[i];
		if (!dst) return;
		let doc: Document | null = null;
		try { doc = frame.contentDocument; } catch { doc = null; }
		const box = document.createElement("div");
		box.className = "msg-html-frame";
		if (doc?.body) {
			for (const style of doc.querySelectorAll("style")) box.appendChild(style.cloneNode(true));
			for (const node of doc.body.childNodes) box.appendChild(node.cloneNode(true));
		}
		const h = frame.getBoundingClientRect().height;
		if (h) box.style.minHeight = `${Math.round(h)}px`;
		dst.replaceWith(box);
	});
};

export async function captureStoryPng(
	file?: string,
	targetMode?: "story" | "chat",
): Promise<{ png: string; width: number; height: number } | null> {
	let target: HTMLElement | null = null;
	if (targetMode === "chat") {
		const msgs = [...document.querySelectorAll<HTMLElement>(".msg.msg-assistant, .msg-assistant, .msg")];
		if (msgs.length > 0) {
			target = msgs[msgs.length - 1]!;
		} else {
			// V3 扮演模式已切换为统一 StoryPane 阅读器：优先截最新一章，否则回落整页正文或聊天流
			const chapters = [...document.querySelectorAll<HTMLElement>(".rp-reader-wrap .story-chapter, .story-pane .story-chapter")];
			target =
				(chapters.length > 0 ? chapters[chapters.length - 1]! : null) ??
				document.querySelector<HTMLElement>(".rp-reader-wrap .story-body, .story-pane .story-body, .chat-stream");
		}
	} else {
		const pane = document.querySelector<HTMLElement>(".story-pane, .rp-reader-wrap");
		if (pane) {
			target = pane.querySelector<HTMLElement>(".story-body");
			if (file) {
				const chapters = [...pane.querySelectorAll<HTMLElement>(".story-chapter")];
				target =
					chapters.find(
						(c) =>
							c.dataset.storyFile === file ||
							c.querySelector(".story-chapter-file-chip, .story-chapter-file")?.textContent?.trim() === file,
					) ?? null;
			}
		}
	}
	if (!target) return null;
	const clone = target.cloneNode(true) as HTMLElement;
	inlineFrames(target, clone);
	// 挂到屏外拍：克隆体需要在文档里才有布局
	const stage = document.createElement("div");
	stage.style.cssText = `position:fixed;left:-10000px;top:0;width:${Math.round(target.getBoundingClientRect().width)}px;background:var(--bg,#fff);`;
	stage.appendChild(clone);
	document.body.appendChild(stage);
	try {
		const url = await toPng(clone, { pixelRatio: 1, cacheBust: true });
		const png = url.replace(/^data:image\/png;base64,/, "");
		return { png, width: Math.round(clone.scrollWidth), height: Math.round(clone.scrollHeight) };
	} catch {
		return null;
	} finally {
		stage.remove();
	}
}
