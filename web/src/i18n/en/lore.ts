/** 英文目录分片（docs/PLAN-I18N.md）：键＝中文原文。lore＝世界书面板、上传面板、状态面板 */
export const lore: Record<string, string> = {
	// 世界书：条目行与编辑
	"关闭（Esc）": "Close (Esc)",

	// 世界书：目录与书管理
	"已删除": "Deleted",

	// 世界书：条目区
	"未选择": "None selected",

	// 通用文件与回收站
	"下载": "Download",
	"已删除：{name}": "Deleted: {name}",
	"「{name}」上传失败：{err}": "Upload of “{name}” failed: {err}",
	"上传中…": "Uploading…",
	"全部": "All",

	// 状态面板
	"随剧情展开，时间、地点、登场人物与随身行囊将由场记自动登记入册。": "As the story unfolds, the scribe records time, place, characters and inventory here automatically.",
	"戏境时空": "Time and place",
	"纪年时间": "Time",
	"（随剧情自动推进）": "(advances with the story)",
	"当前地点": "Location",
	"（当前场景所在）": "(where the current scene is)",
	"登场人物羁绊": "Characters and bonds",
	"{n} 人在案": "{n} on record",
	"暂无登场人物记录（随对话自然浮现）": "No characters recorded yet (they appear as the story goes)",
	"状态": "Status",
	"（当前神态/动作）": "(current expression / action)",
	"现处": "At",
	"心境": "Mood",
	"（心境与暗线）": "(mood and hidden threads)",
	"随身物品": "Inventory",
	"行囊持有": "Carrying",
	"（无随身器物）": "(nothing carried)",
	"剧情风云线": "Plot threads",
	"（暂无活跃主支线，每行一条）": "(no active threads; one per line)",
	"世态标记": "World flags",
	"数据随剧情自动归卷；点铅笔可随时勘校，改动随当前世界线分支留存与回退。": "Data is kept automatically as the story goes; click the pencil to correct it. Edits are saved and rewound with the current worldline branch.",
	// 资料保护：回收站与快照（刀3）
	"回收站与资料快照": "Recycle bin & asset snapshots",
	"{n} 个文件": "{n} file|{n} files",
	"删掉的世界书 / 预设 / 卡先移到这里（项目里 assets/.回收站/），可以还原；「清空」才是真删。": "Deleted lorebooks / presets / cards land here first (assets/.回收站/ inside the project) and can be restored; only “Empty” really deletes them.",
	"回收站是空的。": "The recycle bin is empty.",
	"真删": "Delete for good",
	"确认真删": "Confirm permanent delete",
	"清空回收站": "Empty recycle bin",
	"确认清空": "Confirm empty",
	"资料快照（可写回）": "Asset snapshots (restorable)",
	"收起资料快照": "Hide asset snapshots",
	"每 10 分钟、以及每次改动素材之后各记一条（保留最近 {n} 条）。出事了挑一条整体写回——比该条多出来的文件进回收站，不硬删。": "One record every 10 minutes and after every change to assets (the latest {n} are kept). If something goes wrong, pick one and write it all back — files newer than that record go to the recycle bin rather than being deleted.",
	"还没有快照。": "No snapshots yet.",
	"启动": "Startup",
	"定时": "Scheduled",
	"改动后": "After a change",
	"写回之后": "After a write-back",
	"写回": "Write back",
	"确认写回": "Confirm write-back",
	"已还原": "Restored",
	"已真删": "Permanently deleted",
	"回收站已清空": "Recycle bin emptied",
	"已按快照写回": "Written back from the snapshot",
};
