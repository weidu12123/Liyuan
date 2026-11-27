/**
 * 内联 SVG 图标库(lucide 线形风格,ISC 许可的开源 path 数据)。
 * 统一 24 viewBox / currentColor / 1.75 描边——图标颜色随文字色走,主题令牌可控。
 * 顶栏 12 个面板入口 + 全部功能图标都从这里出,严禁 emoji 当图标。
 */

import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Icon({ size = 18, children, ...rest }: IconProps & { children: React.ReactNode }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.75}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			{...rest}
		>
			{children}
		</svg>
	);
}

/* ── 顶栏三键（PLAN-FRONTEND-V2 §四） ── */

/** 左抽屉开合：方框带一道竖线，通用的「侧栏」记号 */
export const IconPanelLeft = (p: IconProps) => (
	<Icon {...p}>
		<rect width="18" height="18" x="3" y="3" rx="2" />
		<path d="M9 3v18" />
	</Icon>
);

/** 新建对话：气泡里一个加号 */
export const IconNewChat = (p: IconProps) => (
	<Icon {...p}>
		<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5Z" />
		<path d="M12.5 8.5v6" />
		<path d="M9.5 11.5h6" />
	</Icon>
);

/* ── 顶栏面板入口 ── */

export const IconSessions = (p: IconProps) => (
	<Icon {...p}>
		<path d="M14 9a2 2 0 0 1-2 2H6l-4 4V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2z" />
		<path d="M18 9h2a2 2 0 0 1 2 2v11l-4-4h-6a2 2 0 0 1-2-2v-1" />
	</Icon>
);

export const IconApi = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12 22v-5" />
		<path d="M9 8V2" />
		<path d="M15 8V2" />
		<path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
	</Icon>
);

export const IconModel = (p: IconProps) => (
	<Icon {...p}>
		<rect x="4" y="4" width="16" height="16" rx="2" />
		<rect x="9" y="9" width="6" height="6" />
		<path d="M15 2v2" />
		<path d="M15 20v2" />
		<path d="M2 15h2" />
		<path d="M2 9h2" />
		<path d="M20 15h2" />
		<path d="M20 9h2" />
		<path d="M9 2v2" />
		<path d="M9 20v2" />
	</Icon>
);

export const IconPreset = (p: IconProps) => (
	<Icon {...p}>
		<line x1="21" x2="14" y1="4" y2="4" />
		<line x1="10" x2="3" y1="4" y2="4" />
		<line x1="21" x2="12" y1="12" y2="12" />
		<line x1="8" x2="3" y1="12" y2="12" />
		<line x1="21" x2="16" y1="20" y2="20" />
		<line x1="12" x2="3" y1="20" y2="20" />
		<line x1="14" x2="14" y1="2" y2="6" />
		<line x1="8" x2="8" y1="10" y2="14" />
		<line x1="16" x2="16" y1="18" y2="22" />
	</Icon>
);

export const IconSettings = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
		<circle cx="12" cy="12" r="3" />
	</Icon>
);

export const IconCard = (p: IconProps) => (
	<Icon {...p}>
		<path d="M18 21a6 6 0 0 0-12 0" />
		<circle cx="12" cy="11" r="4" />
		<rect width="18" height="18" x="3" y="3" rx="2" />
	</Icon>
);

export const IconLorebook = (p: IconProps) => (
	<Icon {...p}>
		<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
		<path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
	</Icon>
);


export const IconPersona = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="8" r="5" />
		<path d="M20 21a8 8 0 0 0-16 0" />
	</Icon>
);

export const IconStatus = (p: IconProps) => (
	<Icon {...p}>
		<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2" />
	</Icon>
);

export const IconUploads = (p: IconProps) => (
	<Icon {...p}>
		<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
	</Icon>
);

/** 世界线 / 时间线 */
export const IconWorldline = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="6" cy="6" r="2.5" />
		<circle cx="18" cy="12" r="2.5" />
		<circle cx="6" cy="18" r="2.5" />
		<path d="M8.5 7.5 15.5 11" />
		<path d="M8.5 16.5 15.5 13" />
	</Icon>
);

/** 登场名录：索引表（三行条目 + 左侧标记） */
export const IconRoster = (p: IconProps) => (
	<Icon {...p}>
		<path d="M4 6h2" />
		<path d="M9 6h11" />
		<path d="M4 12h2" />
		<path d="M9 12h11" />
		<path d="M4 18h2" />
		<path d="M9 18h11" />
	</Icon>
);

/* ── 功能图标 ── */

export const IconClose = (p: IconProps) => (
	<Icon {...p}>
		<path d="M18 6 6 18" />
		<path d="m6 6 12 12" />
	</Icon>
);

export const IconSend = (p: IconProps) => (
	<Icon {...p}>
		<path d="m5 12 7-7 7 7" />
		<path d="M12 19V5" />
	</Icon>
);

export const IconStop = (p: IconProps) => (
	<Icon {...p}>
		<rect x="6.5" y="6.5" width="11" height="11" rx="1.5" fill="currentColor" stroke="none" />
	</Icon>
);

export const IconAttach = (p: IconProps) => (
	<Icon {...p}>
		<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
	</Icon>
);

/** 存档钉 */
export const IconPin = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12 17v5" />
		<path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
	</Icon>
);

/** 配音 / 扬声器 */
export const IconSpeaker = (p: IconProps) => (
	<Icon {...p}>
		<path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" />
		<path d="M16 9a5 5 0 0 1 0 6" />
		<path d="M19.364 18.364a9 9 0 0 0 0-12.728" />
	</Icon>
);

export const IconDock = (p: IconProps) => (
	<Icon {...p}>
		<rect width="7" height="7" x="3" y="3" rx="1" />
		<rect width="7" height="7" x="14" y="3" rx="1" />
		<rect width="7" height="7" x="14" y="14" rx="1" />
		<rect width="7" height="7" x="3" y="14" rx="1" />
	</Icon>
);

export const IconDownload = (p: IconProps) => (
	<Icon {...p}>
		<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
		<path d="m7 10 5 5 5-5" />
		<path d="M12 15V3" />
	</Icon>
);

export const IconTrash = (p: IconProps) => (
	<Icon {...p}>
		<path d="M3 6h18" />
		<path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
		<path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
		<line x1="10" x2="10" y1="11" y2="17" />
		<line x1="14" x2="14" y1="11" y2="17" />
	</Icon>
);

export const IconRedo = (p: IconProps) => (
	<Icon {...p}>
		<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
		<path d="M21 3v5h-5" />
		<path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
		<path d="M8 16H3v5" />
	</Icon>
);

export const IconEdit = (p: IconProps) => (
	<Icon {...p}>
		<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
		<path d="m15 5 4 4" />
	</Icon>
);

export const IconCopy = (p: IconProps) => (
	<Icon {...p}>
		<rect width="14" height="14" x="8" y="8" rx="2" />
		<path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
	</Icon>
);

export const IconChevronDown = (p: IconProps) => (
	<Icon {...p}>
		<path d="m6 9 6 6 6-6" />
	</Icon>
);

export const IconChevronLeft = (p: IconProps) => (
	<Icon {...p}>
		<path d="m15 18-6-6 6-6" />
	</Icon>
);

export const IconChevronRight = (p: IconProps) => (
	<Icon {...p}>
		<path d="m9 18 6-6-6-6" />
	</Icon>
);

/** 回退 / 撤销 */
export const IconUndo = (p: IconProps) => (
	<Icon {...p}>
		<path d="M3 7v6h6" />
		<path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6.7 2.9L3 13" />
	</Icon>
);

/** GitHub Mark */
export const IconGithub = (p: IconProps) => (
	<Icon {...p}>
		<path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
		<path d="M9 18c-4.51 2-5-2-7-2" />
	</Icon>
);

export const IconRefresh = (p: IconProps) => (
	<Icon {...p}>
		<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
		<path d="M21 3v5h-5" />
		<path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
		<path d="M8 16H3v5" />
	</Icon>
);

export const IconStar = ({ filled, ...p }: IconProps & { filled?: boolean }) => (
	<Icon {...p} fill={filled ? "currentColor" : "none"}>
		<path d="M11.53 3.05a.53.53 0 0 1 .94 0l2.31 4.68a.53.53 0 0 0 .4.29l5.16.75a.53.53 0 0 1 .3.9l-3.74 3.65a.53.53 0 0 0-.15.46l.88 5.14a.53.53 0 0 1-.76.56l-4.62-2.43a.53.53 0 0 0-.49 0l-4.62 2.43a.53.53 0 0 1-.76-.56l.88-5.14a.53.53 0 0 0-.15-.46L3.36 9.67a.53.53 0 0 1 .3-.9l5.16-.75a.53.53 0 0 0 .4-.29z" />
	</Icon>
);

export const IconPencil = (p: IconProps) => (
	<Icon {...p}>
		<path d="M21.17 6.83a2.12 2.12 0 0 0-3-3L4 18v3h3z" />
		<path d="m14 6 4 4" />
	</Icon>
);

export const IconGrid = (p: IconProps) => (
	<Icon {...p}>
		<rect x="3" y="3" width="7" height="7" rx="1" />
		<rect x="14" y="3" width="7" height="7" rx="1" />
		<rect x="3" y="14" width="7" height="7" rx="1" />
		<rect x="14" y="14" width="7" height="7" rx="1" />
	</Icon>
);

export const IconList = (p: IconProps) => (
	<Icon {...p}>
		<path d="M8 6h13" />
		<path d="M8 12h13" />
		<path d="M8 18h13" />
		<path d="M3 6h.01" />
		<path d="M3 12h.01" />
		<path d="M3 18h.01" />
	</Icon>
);

export const IconBell = (p: IconProps) => (
	<Icon {...p}>
		<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
		<path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
	</Icon>
);

export const IconPuzzle = (p: IconProps) => (
	<Icon {...p}>
		<path d="M19.4 14a1.9 1.9 0 0 0 0 -3.8h-1.5V7.4a1.9 1.9 0 0 0-1.9-1.9h-2.8V4a1.9 1.9 0 0 0-3.8 0v1.5H6.6a1.9 1.9 0 0 0-1.9 1.9v2.8H3.2a1.9 1.9 0 0 0 0 3.8h1.5v2.8a1.9 1.9 0 0 0 1.9 1.9h2.8v1.5a1.9 1.9 0 0 0 3.8 0v-1.5h2.8a1.9 1.9 0 0 0 1.9-1.9V14z" />
	</Icon>
);

export const IconBack = (p: IconProps) => (
	<Icon {...p}>
		<path d="m12 19-7-7 7-7" />
		<path d="M19 12H5" />
	</Icon>
);

export const IconPlus = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12 5v14" />
		<path d="M5 12h14" />
	</Icon>
);

export const IconFolder = (p: IconProps) => (
	<Icon {...p}>
		<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
	</Icon>
);

export const IconCheck = (p: IconProps) => (
	<Icon {...p}>
		<path d="M20 6 9 17l-5-5" />
	</Icon>
);

export const IconMore = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
		<circle cx="19" cy="12" r="1.2" fill="currentColor" stroke="none" />
		<circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none" />
	</Icon>
);

export const IconInfo = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="10" />
		<path d="M12 16v-4" />
		<path d="M12 8h.01" />
	</Icon>
);

/** 白天：太阳 */
export const IconSun = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="4" />
		<path d="M12 2v2" />
		<path d="M12 20v2" />
		<path d="m4.93 4.93 1.41 1.41" />
		<path d="m17.66 17.66 1.41 1.41" />
		<path d="M2 12h2" />
		<path d="M20 12h2" />
		<path d="m6.34 17.66-1.41 1.41" />
		<path d="m19.07 4.93-1.41 1.41" />
	</Icon>
);

/** 黑夜：月 */
export const IconMoon = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
	</Icon>
);

/** 外观调色板 */
export const IconPalette = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="13.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
		<circle cx="17.5" cy="10.5" r="1" fill="currentColor" stroke="none" />
		<circle cx="8.5" cy="7.5" r="1" fill="currentColor" stroke="none" />
		<circle cx="6.5" cy="12.5" r="1" fill="currentColor" stroke="none" />
		<path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.9 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.5-1.1-.3-.3-.4-.7-.4-1.1 0-.9.7-1.6 1.6-1.6H16c3.3 0 6-2.7 6-6 0-5.5-4.5-10-10-10z" />
	</Icon>
);

/** Markdown 文档 / 项目资产图标 */
export const IconDoc = (p: IconProps) => (
	<Icon {...p}>
		<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
		<path d="M14 2v4a2 2 0 0 0 2 2h4" />
		<path d="M10 9H8" />
		<path d="M16 13H8" />
		<path d="M16 17H8" />
	</Icon>
);

export const IconFolderOpen = (p: IconProps) => (
	<Icon {...p}>
		<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
	</Icon>
);

export const IconImage = (p: IconProps) => (
	<Icon {...p}>
		<rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
		<circle cx="9" cy="9" r="2" />
		<path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
	</Icon>
);

export const IconFilm = (p: IconProps) => (
	<Icon {...p}>
		<rect width="18" height="18" x="3" y="3" rx="2" />
		<path d="M7 3v18" />
		<path d="M17 3v18" />
		<path d="M3 7.5h4" />
		<path d="M3 12h18" />
		<path d="M3 16.5h4" />
		<path d="M17 7.5h4" />
		<path d="M17 16.5h4" />
	</Icon>
);

export const IconMusic = (p: IconProps) => (
	<Icon {...p}>
		<path d="M9 18V5l12-2v13" />
		<circle cx="6" cy="18" r="3" />
		<circle cx="18" cy="16" r="3" />
	</Icon>
);

export const IconUpload = (p: IconProps) => (
	<Icon {...p}>
		<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
		<polyline points="17 8 12 3 7 8" />
		<line x1="12" x2="12" y1="3" y2="15" />
	</Icon>
);

export const IconQuoteRef = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="12" cy="12" r="4" />
		<path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
	</Icon>
);

export const IconEye = (p: IconProps) => (
	<Icon {...p}>
		<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
		<circle cx="12" cy="12" r="3" />
	</Icon>
);

export const IconSave = (p: IconProps) => (
	<Icon {...p}>
		<path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
		<path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
		<path d="M7 3v4a1 1 0 0 0 1 1h7" />
	</Icon>
);

export const IconSpark = (p: IconProps) => (
	<Icon {...p}>
		<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z" />
	</Icon>
);

export const IconBot = (p: IconProps) => (
	<Icon {...p}>
		<path d="M12 8V4H8" />
		<rect width="16" height="12" x="4" y="8" rx="2" />
		<path d="M2 14h2" />
		<path d="M20 14h2" />
		<path d="M15 13v2" />
		<path d="M9 13v2" />
	</Icon>
);

export const IconSearch = (p: IconProps) => (
	<Icon {...p}>
		<circle cx="11" cy="11" r="8" />
		<path d="m21 21-4.3-4.3" />
	</Icon>
);

export const IconLibrary = (p: IconProps) => (
	<Icon {...p}>
		<path d="m16 6 4 14" />
		<path d="M12 6v14" />
		<path d="M8 8v12" />
		<path d="M4 4v16" />
	</Icon>
);

export const IconMcp = (p: IconProps) => (
	<Icon {...p}>
		<rect x="2" y="2" width="20" height="8" rx="2" ry="2" />
		<rect x="2" y="14" width="20" height="8" rx="2" ry="2" />
		<line x1="6" x2="6.01" y1="6" y2="6" />
		<line x1="6" x2="6.01" y1="18" y2="18" />
	</Icon>
);



