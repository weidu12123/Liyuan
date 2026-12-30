/**
 * 零 XSS 预览快照净化与屏外真视觉拍图（docs/PLAN-CARD-TOOLS-V2.md §5.2）。
 *
 * 安全约束：外层预览壳始终保持 data:text/html 的独立 opaque origin（绝不降级同源）；
 * 卡作者脚本在隔离壳内运行完毕后，仅回传最终渲染态的纯 HTML+CSS 字符串快照；
 * 父页经双层净化（正则硬清 + DOMParser 白名单遍历）彻底清零一切可执行脚本、内联事件与危险协议后，
 * 复用已安装的 html-to-image 屏外拍成 PNG/JPEG 回报服务端供多模态模型审图。
 */
import { toJpeg, toPng } from "html-to-image";
import { t } from "./i18n/index.ts";

export interface PreviewFrameSnapshot {
	source: string;
	width: number;
	height: number;
	bodyHtml: string;
	styles: string[];
	bodyBg?: string;
	bodyColor?: string;
	bodyPadding?: string;
}

export interface CapturedPreviewImage {
	data: string;
	mimeType: "image/png" | "image/jpeg";
	width: number;
	height: number;
	clipped?: boolean;
	note?: string;
}

const MAX_CAPTURE_HEIGHT = 2400;
const MAX_PNG_BASE64_BYTES = 1_800_000;
const FORBIDDEN_TAGS = new Set(["script", "noscript", "iframe", "object", "embed", "base", "applet", "frame", "frameset"]);

/**
 * 第一层纯字符串硬清洗（无 DOM 依赖，Node 单元测试与浏览器均可直接调用）：
 * 彻底移除 <script>/<noscript>/<iframe>/<object>/<embed>/<base>/<meta http-equiv>、
 * 所有 on*= 内联事件处理器与 javascript:/vbscript:/data:text/html 协议。
 */
export function sanitizePreviewHtmlString(raw: string): string {
	if (!raw) return "";
	let out = raw;
	// 1. 移除危险双标签块（含嵌套换行与属性）
	out = out.replace(/<(script|noscript|iframe|object|embed|applet|frame|frameset)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
	// 2. 移除孤立/自闭合危险标签与 meta http-equiv
	out = out.replace(/<\/?(?:script|noscript|iframe|object|embed|base|applet|frame|frameset)\b[^>]*>/gi, "");
	out = out.replace(/<meta\b[^>]*\bhttp-equiv\b[^>]*>/gi, "");
	// 3. 剥离所有 on* 事件属性（双引号 / 单引号 / 无引号）
	out = out.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
	// 4. 中和 href/src/action/formaction/xlink:href 中的 javascript: / vbscript: / data:text/html
	out = out.replace(
		/\b(href|src|xlink:href|action|formaction|poster)\s*=\s*(["'])\s*(?:javascript|vbscript|data\s*:\s*text\/html)[\s\S]*?\2/gi,
		'$1=""',
	);
	out = out.replace(
		/\b(href|src|xlink:href|action|formaction|poster)\s*=\s*(?:javascript|vbscript):[^\s>]+/gi,
		'$1=""',
	);
	return out;
}

/** 清理单个 <style> 文本中的危险外链注入 */
export function sanitizePreviewCss(css: string): string {
	if (!css) return "";
	return css
		.replace(/<\/style/gi, "")
		.replace(/expression\s*\(/gi, "/*blocked*/(")
		.replace(/javascript\s*:/gi, "blocked:")
		.replace(/@import\s+[^;]+;/gi, "");
}

/**
 * 双层净化入口：先过字符串硬清洗，在浏览器环境再过 DOMParser 节点级白名单遍历二次把关。
 */
export function sanitizePreviewHtml(raw: string): string {
	const cleaned = sanitizePreviewHtmlString(raw);
	if (typeof DOMParser === "undefined") return cleaned;
	try {
		const doc = new DOMParser().parseFromString(cleaned, "text/html");
		const walk = (root: ParentNode) => {
			for (const el of Array.from(root.querySelectorAll("*"))) {
				const tag = el.tagName.toLowerCase();
				if (FORBIDDEN_TAGS.has(tag) || (tag === "meta" && el.hasAttribute("http-equiv"))) {
					el.remove();
					continue;
				}
				for (const attr of Array.from(el.attributes)) {
					const name = attr.name.toLowerCase();
					const val = attr.value.trim().toLowerCase();
					if (name.startsWith("on")) {
						el.removeAttribute(attr.name);
						continue;
					}
					if (
						(name === "href" || name === "src" || name === "xlink:href" || name === "action" || name === "formaction") &&
						(val.startsWith("javascript:") || val.startsWith("vbscript:") || val.startsWith("data:text/html"))
					) {
						el.removeAttribute(attr.name);
					}
				}
			}
		};
		walk(doc.body);
		return doc.body.innerHTML;
	} catch {
		return cleaned;
	}
}

/**
 * 将隔离预览壳传回的纯静态渲染快照在屏外组装并拍成受控体积 PNG/JPEG。
 * 全程零执行作者脚本；任何异常兜底返回 null（由调用方写入 note）。
 */
export async function capturePreviewSnapshotsToImage(opts: {
	frames: PreviewFrameSnapshot[];
	plainText?: string;
	theme: "light" | "dark";
	width: number;
}): Promise<CapturedPreviewImage | null> {
	if (typeof document === "undefined") return null;
	const width = Math.min(1440, Math.max(320, Math.round(opts.width || 720)));
	const bg = opts.theme === "dark" ? "#1c1a18" : "#faf8f5";
	const fg = opts.theme === "dark" ? "#e6dfd7" : "#302d29";

	const stage = document.createElement("div");
	stage.setAttribute("data-liyuan-preview-capture", "1");
	// 外层 stage 负责挪到屏外，绝不把 left:-12000px 传给 toPng；toPng 只拍内层干净的 root
	stage.style.cssText = `position:fixed;left:-12000px;top:0;width:${width}px;pointer-events:none;`;

	const root = document.createElement("div");
	root.style.cssText = [
		`width:${width}px`,
		`max-height:${MAX_CAPTURE_HEIGHT}px`,
		"overflow:hidden",
		`background:${bg}`,
		`color:${fg}`,
		"font:14px/1.6 system-ui,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif",
		"box-sizing:border-box",
	].join(";");
	stage.appendChild(root);

	// 1. 如有外层纯文本正文段，先放进预览容器顶部
	if (opts.plainText && opts.plainText.trim()) {
		const prose = document.createElement("div");
		prose.style.cssText = "white-space:pre-wrap;padding:12px;word-break:break-word;";
		prose.textContent = opts.plainText.slice(0, 1200);
		root.appendChild(prose);
	}

	// 2. 逐个重建净化后的纯静态帧（利用独立容器 + data-theme 作用域映射 + 注入已净化 <style>）
	for (const frame of opts.frames) {
		const host = document.createElement("div");
		host.setAttribute("data-liyuan-preview-frame", "1");
		host.setAttribute("data-theme", opts.theme);
		const frameH = Math.max(40, Math.min(MAX_CAPTURE_HEIGHT, Math.round(frame.height || 240)));
		host.style.cssText = [
			"width:100%",
			`min-height:${frameH}px`,
			"overflow:hidden",
			"box-sizing:border-box",
			"position:relative",
			frame.bodyBg && frame.bodyBg !== "rgba(0, 0, 0, 0)" ? `background:${frame.bodyBg}` : "",
			frame.bodyColor ? `color:${frame.bodyColor}` : "",
			frame.bodyPadding && frame.bodyPadding !== "0px" ? `padding:${frame.bodyPadding}` : "",
		]
			.filter(Boolean)
			.join(";");

		for (const css of frame.styles) {
			let cleanCss = sanitizePreviewCss(css);
			if (!cleanCss.trim()) continue;
			// 屏外拍图时将 html[data-theme=...] / :root[data-theme=...] 映射到当前帧容器，使浅色页下也能精准拍暗色
			cleanCss = cleanCss.replace(/(?:html|:root)\s*(\[data-theme[^\]]*\])/gi, '[data-liyuan-preview-frame="1"]$1');
			const st = document.createElement("style");
			st.textContent = cleanCss;
			host.appendChild(st);
		}
		const contentWrap = document.createElement("div");
		contentWrap.style.cssText = "width:100%;box-sizing:border-box;";
		contentWrap.innerHTML = sanitizePreviewHtml(frame.bodyHtml);
		host.appendChild(contentWrap);
		root.appendChild(host);
	}

	if (root.childElementCount === 0) return null;

	document.body.appendChild(stage);
	try {
		// 等待一帧让浏览器完成布局与内联图片解码
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
		const fullHeight = Math.max(80, Math.round(root.scrollHeight));
		const clipped = fullHeight > MAX_CAPTURE_HEIGHT;
		const captureHeight = Math.min(MAX_CAPTURE_HEIGHT, fullHeight);
		root.style.height = `${captureHeight}px`;

		const pngUrl = await toPng(root, {
			pixelRatio: 1,
			cacheBust: false,
			width,
			height: captureHeight,
			backgroundColor: bg,
			skipFonts: true,
		});
		const pngData = pngUrl.replace(/^data:image\/png;base64,/, "");
		if (pngData.length <= MAX_PNG_BASE64_BYTES) {
			return {
				data: pngData,
				mimeType: "image/png",
				width,
				height: captureHeight,
				...(clipped
					? { clipped: true, note: t("画面总高 {full}px，已截取顶部 {cap}px", { full: fullHeight, cap: captureHeight }) }
					: {}),
			};
		}

		// 体积超过 1.8MB 时自动降级 JPEG 0.85，保证多模态接口稳定送达
		const jpgUrl = await toJpeg(root, {
			pixelRatio: 1,
			cacheBust: false,
			quality: 0.85,
			width,
			height: captureHeight,
			backgroundColor: bg,
			skipFonts: true,
		});
		const jpgData = jpgUrl.replace(/^data:image\/jpeg;base64,/, "");
		return {
			data: jpgData,
			mimeType: "image/jpeg",
			width,
			height: captureHeight,
			...(clipped ? { clipped: true } : {}),
			note: clipped
				? t("画面总高 {full}px，已截取顶部 {cap}px 并转为 JPEG 压缩", { full: fullHeight, cap: captureHeight })
				: t("PNG 体积较大，已自动转为 JPEG 压缩"),
		};
	} catch (err) {
		return {
			data: "",
			mimeType: "image/png",
			width,
			height: 0,
			note: t("浏览器拍图失败：{err}", { err: err instanceof Error ? err.message : String(err) }),
		};
	} finally {
		stage.remove();
	}
}
