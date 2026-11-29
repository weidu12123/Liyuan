/**
 * 附件随消息：文件已落盘后，路径清单附在消息尾行。
 * 支持两类目录：
 * - .liyuan-uploads/  用户上传
 * - .liyuan-media/    AI show_image 等本地图片
 * 附到消息 = 只写路径，不再次上传；agent 用 read 读已有文件。
 */

export interface AttachmentView {
	/** 相对服务端 cwd 的路径 */
	file: string;
	/** 目录内文件名 */
	name: string;
	/** 显示名 */
	label: string;
	image: boolean;
	/** 是否目录引用 */
	directory?: boolean;
	/** 来源目录 */
	kind: "upload" | "media" | "card";
}

// 附件清单是写进消息正文尾行的协议标记，不是界面文案（解析历史消息也靠它）
const PREFIX = "（附件："; // i18n-ignore
const SUFFIX = "）";
export const UPLOAD_DIR = ".liyuan-uploads/";
export const MEDIA_DIR = ".liyuan-media/";
export const CARDS_DIR = "cards/";
/** 历史消息兼容 */
export const UPLOAD_DIR_LEGACY = ".rp-uploads/";
export const MEDIA_DIR_LEGACY = ".rp-media/";
const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
const CHAT_ROOT_DIRS = new Set(["扮演对话", "写作对话", "对话"]); // i18n-ignore

export function isAttachPath(file: string): boolean {
	if (!file || file.includes("..")) return false;
	return (
		file.startsWith(UPLOAD_DIR) ||
		file.startsWith(MEDIA_DIR) ||
		file.startsWith(UPLOAD_DIR_LEGACY) ||
		file.startsWith(MEDIA_DIR_LEGACY) ||
		file.startsWith(CARDS_DIR)
	);
}

export function toAttachmentView(file: string): AttachmentView {
	const directory = file.endsWith("/");
	const clean = directory ? file.slice(0, -1) : file;
	let name = clean;
	let kind: AttachmentView["kind"] = "upload";
	if (clean.startsWith(UPLOAD_DIR) || clean.startsWith(UPLOAD_DIR_LEGACY)) {
		name = clean.startsWith(UPLOAD_DIR) ? clean.slice(UPLOAD_DIR.length) : clean.slice(UPLOAD_DIR_LEGACY.length);
		kind = "upload";
	} else if (clean.startsWith(MEDIA_DIR) || clean.startsWith(MEDIA_DIR_LEGACY)) {
		name = clean.startsWith(MEDIA_DIR) ? clean.slice(MEDIA_DIR.length) : clean.slice(MEDIA_DIR_LEGACY.length);
		kind = "media";
	} else if (clean.startsWith(CARDS_DIR)) {
		name = clean.slice(CARDS_DIR.length);
		kind = "card";
	}
	const base = name.split("/").pop() || name;
	const labelBase = kind === "upload" ? base.replace(/^\d{8}-\d{6}-/, "") : base;
	return {
		file,
		name,
		label: directory ? `${labelBase}/` : labelBase,
		image: !directory && IMAGE_RE.test(base),
		...(directory ? { directory: true } : {}),
		kind,
	};
}

/** 附件 HTTP 地址（与 static / fs raw 托管一致） */
export function attachmentUrl(a: AttachmentView): string {
	if (a.directory) return "";
	if (a.kind === "card" || a.file.startsWith(CARDS_DIR)) {
		const rel = a.file.startsWith(CARDS_DIR) ? a.file.slice(CARDS_DIR.length) : a.name;
		const segs = rel.split("/").filter(Boolean);
		if (segs.length >= 4 && CHAT_ROOT_DIRS.has(segs[1]!)) {
			const params = new URLSearchParams({
				scope: "chat",
				card: segs[0]!,
				chatId: segs[2]!,
				path: segs.slice(3).join("/"),
			});
			return `/api/fs/raw?${params.toString()}`;
		}
		if (segs.length >= 2) {
			const params = new URLSearchParams({
				scope: "card",
				card: segs[0]!,
				path: segs.slice(1).join("/"),
			});
			return `/api/fs/raw?${params.toString()}`;
		}
		return "";
	}
	const encoded = a.name.split("/").map(encodeURIComponent).join("/");
	if (a.kind === "media" || a.file.startsWith(MEDIA_DIR)) {
		return `/media/${encoded}`;
	}
	return `/uploads/${encoded}`;
}

/** 组装消息尾行 */
export function buildAttachmentLine(files: string[]): string {
	return `${PREFIX}${files.join("、")}${SUFFIX}`;
}

/** 拆出正文与附件（末行不是合法附件行时原样返回） */
export function splitAttachments(text: string): { body: string; attachments: AttachmentView[] } {
	const lines = text.split("\n");
	const last = lines[lines.length - 1]?.trim() ?? "";
	if (last.startsWith(PREFIX) && last.endsWith(SUFFIX)) {
		const items = last
			.slice(PREFIX.length, last.length - SUFFIX.length)
			.split("、")
			.map((s) => s.trim())
			.filter(Boolean);
		if (items.length > 0 && items.every(isAttachPath)) {
			return { body: lines.slice(0, -1).join("\n").trimEnd(), attachments: items.map(toAttachmentView) };
		}
	}
	return { body: text, attachments: [] };
}
