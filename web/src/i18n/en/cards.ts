/** 英文目录分片（docs/PLAN-I18N.md）：键＝中文原文。cards＝角色卡工坊（CardStudio） */
export const cards: Record<string, string> = {
	// 板块目录（SECTIONS 表，渲染时 t(sec.title) / t(sec.desc)）
	"世界与角色设定": "World and character",

	// 通知

	// 00 作品设置
	"作者": "Author",

	// 01 世界与角色

	// 02 世界书
	"常驻": "Constant",
	"新增": "Added",
	"{n} 字": "{n} chars",
	"停用": "Disabled",
	"关键词触发": "Keyword trigger",
	"已启用": "Enabled",
	"已停用": "Disabled",

	// 03 规则

	// 04 开场白
	"开场白": "Greeting",

	// 05 MVU

	// 06 界面组件
	"界面": "UI",
	"脚本": "Script",
	"删除": "Delete",
	"名称": "Name",

	// 07 正则

	// 08 EJS

	// 09 检查与导出
	"新增 {n}": "{n} added",
	"删除 {n}": "{n} removed",
	"：": ": ",
	"重新同步": "Resync",
	"、": ", ",

	// 顶栏与大纲
	"已保存": "Saved",
	"刷新": "Refresh",
	"沙箱预览": "Sandbox preview",
	"预览": "Preview",
	"应用": "Apply",
	"关闭": "Close",
	"截图中": "Capturing",
	"没有可截的画面": "No rendered view available to capture",
	"画面总高 {full}px，已截取顶部 {cap}px": "Total height {full}px; captured top {cap}px",
	"画面总高 {full}px，已截取顶部 {cap}px 并转为 JPEG 压缩": "Total height {full}px; captured top {cap}px and compressed as JPEG",
	"PNG 体积较大，已自动转为 JPEG 压缩": "Large PNG auto-compressed as JPEG",
	"浏览器拍图失败：{err}": "Browser screenshot capture failed: {err}",
};
