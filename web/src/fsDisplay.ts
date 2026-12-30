/**
 * V3 文件浏览器前端展示层映射（零改动物理路径与后端契约）。
 *
 * 原则：
 * - 仅对梨园有固定系统语义的文件与目录做白名单映射，用户自建文件、角色卡与世界书条目原名一律原样展示。
 * - 所有真实读写、@引用、下载、系统资源管理器定位均继续使用原始磁盘相对路径。
 * - 同时提供中文主名、一句话用途说明、中英双语筛选匹配与防误改名标记。
 */

import type { FsScope, FsTreeNode } from "./api.ts";
import { t } from "./i18n/index.ts";

export interface FsDisplayMeta {
	/** 前端展示主名（已本地化；未命中系统白名单时与 rawName 相同） */
	label: string;
	/** 原始物理文件/目录名（末段） */
	rawName: string;
	/** 一句话用途说明（仅系统约定项提供） */
	hint?: string;
	/** 是否命中了系统映射 */
	isMapped: boolean;
	/** 是否属于后端按固定路径识别的系统保留名（前端隐藏重命名入口以防误改断链） */
	systemReserved: boolean;
}

function makeMapped(rawName: string, label: string, hint: string, systemReserved = true): FsDisplayMeta {
	return {
		label,
		rawName,
		hint,
		isMapped: true,
		systemReserved,
	};
}

function makePlain(rawName: string): FsDisplayMeta {
	return {
		label: rawName,
		rawName,
		isMapped: false,
		systemReserved: false,
	};
}

function resolveSkillSubpath(subParts: string[], kind: "file" | "directory"): FsDisplayMeta | null {
	if (subParts.length === 0) return null;
	const rawName = subParts[subParts.length - 1]!;

	if (subParts.length === 1 && kind === "directory") {
		if (rawName === "liyuan-guide") {
			return makeMapped(rawName, t("梨园使用手册"), t("内置 Skill：工作区结构、延时反推与技能扩展指南"), false);
		}
		if (rawName === "card-authoring") {
			return makeMapped(rawName, t("角色卡精修指南"), t("内置 Skill：V3 角色卡编写、世界书、正则美化与脚本规范"), false);
		}
		return null;
	}

	if (subParts.length === 2) {
		if (kind === "file" && rawName === "SKILL.md") {
			return makeMapped(rawName, t("技能正文"), t("技能元信息、触发条件与核心执行指南"), true);
		}
		if (kind === "directory" && rawName === "references") {
			return makeMapped(rawName, t("参考资料"), t("该技能配套的细分规范与参考文档"), true);
		}
		return null;
	}

	if (subParts.length === 3 && kind === "file" && subParts[0] === "card-authoring" && subParts[1] === "references") {
		switch (rawName) {
			case "export.md":
				return makeMapped(rawName, t("导出与打包规范"), t("角色卡打包回原包库与酒馆无损导出说明"), false);
			case "greetings.md":
				return makeMapped(rawName, t("开场白编写规范"), t("默认开场白、备选分支与群聊开场白规范"), false);
			case "liyuan-runtime.md":
				return makeMapped(rawName, t("梨园运行环境说明"), t("梨园前端沙箱、状态变量与运行能力边界"), false);
			case "mvu.md":
				return makeMapped(rawName, t("变量与状态栏规范"), t("MVU 变量结构与状态栏联动说明"), false);
			case "preview.md":
				return makeMapped(rawName, t("沙箱预览说明"), t("角色卡界面预览与调试校验说明"), false);
			case "scripts.md":
				return makeMapped(rawName, t("扩展脚本规范"), t("前端脚本清单、生命周期与变量约定"), false);
			case "ui-regex.md":
				return makeMapped(rawName, t("正则与界面美化规范"), t("显示正则规则与 HTML 模板编写说明"), false);
			case "worldbook.md":
				return makeMapped(rawName, t("世界书编写规范"), t("世界书条目 YAML 元信息与触发条件规范"), false);
			default:
				return null;
		}
	}

	return null;
}

/**
 * 解析指定作用域与相对路径的前端展示信息。
 */
export function getFsDisplayMeta(scope: FsScope, relPath: string, kind: "file" | "directory"): FsDisplayMeta {
	const norm = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
	if (!norm) return makePlain("");
	const parts = norm.split("/").filter(Boolean);
	const rawName = parts[parts.length - 1] ?? norm;

	// 1. 素材与上传
	if (scope.kind === "uploads") {
		if (parts.length === 1) {
			if (rawName === "uploads") {
				return makeMapped(rawName, t("我的上传"), t("通过聊天或文件浏览器上传的素材与参考文件"), true);
			}
			if (rawName === "media") {
				return makeMapped(rawName, t("本地图片"), t("角色立绘、壁纸与对话中保存的本地媒体文件"), true);
			}
		}
		return makePlain(rawName);
	}

	// 2. V3 局部工作区
	if (scope.kind === "workspace") {
		if (parts.length === 1) {
			if (kind === "file") {
				switch (rawName) {
					case "cover.png":
						return makeMapped(rawName, t("角色封面"), t("工作区封面图与导出角色卡时的封面"), true);
					case "card.json":
						return makeMapped(rawName, t("角色卡信息"), t("角色名、作者、标签与版本等基础元数据"), true);
					default:
						return makePlain(rawName);
				}
			}
			switch (rawName) {
				case "profile":
					return makeMapped(rawName, t("角色设定"), t("外貌、性格、场景、对话示例等角色核心人设"), true);
				case "greetings":
					return makeMapped(rawName, t("开场白"), t("默认开场白、备选开场白与群聊开场白"), true);
				case "lore":
					return makeMapped(rawName, t("世界书"), t("本工作区专属设定集，含常驻蓝灯与按需查阅条目"), true);
				case "memory":
					return makeMapped(rawName, t("文档与产物"), t("工作区多文档/多目录产物区（含常驻索引与参考资料）"), true);
				case "story":
					return makeMapped(rawName, t("故事正文"), t("扮演与写作模式共用的章节正文"), true);
				case "panels":
					return makeMapped(rawName, t("局内面板"), t("自定义状态栏、地图等局内可视化面板源码"), true);
				case "skills":
					return makeMapped(rawName, t("Skills（工作区）"), t("仅本工作区按需调用的专项 Skill"), true);
				case "ui":
					return makeMapped(rawName, t("美化与正则"), t("角色卡自带的正则替换规则与 HTML 美化模板"), true);
				case "scripts":
					return makeMapped(rawName, t("脚本扩展"), t("前端交互脚本、快捷按钮与初始变量清单"), true);
				default:
					return makePlain(rawName);
			}
		}

		const top = parts[0]!;

		if (top === "profile" && parts.length === 2 && kind === "file") {
			switch (rawName) {
				case "description.md":
					return makeMapped(rawName, t("角色描述"), t("角色的外貌、身份与核心设定"), true);
				case "personality.md":
					return makeMapped(rawName, t("性格特征"), t("性格摘要与典型行为倾向"), true);
				case "scenario.md":
					return makeMapped(rawName, t("故事场景"), t("初始处境、时间地点与舞台背景"), true);
				case "mes_example.md":
					return makeMapped(rawName, t("对话示例"), t("角色说话口吻与输出格式示范"), true);
				case "system_prompt.md":
					return makeMapped(rawName, t("卡自带系统提示"), t("角色卡原附系统指令"), true);
				case "post_history.md":
					return makeMapped(rawName, t("后置强调提示"), t("紧贴最新消息之后注入的提醒指令"), true);
				case "creator_notes.md":
					return makeMapped(rawName, t("作者备注"), t("作者留给玩家/创作者的说明，不会发给模型"), true);
				default:
					return makePlain(rawName);
			}
		}

		if (top === "greetings") {
			if (parts.length === 2) {
				if (kind === "file" && rawName === "00-default.md") {
					return makeMapped(rawName, t("默认开场白"), t("开局默认展示的第一条角色开场消息"), true);
				}
				if (kind === "directory" && rawName === "group") {
					return makeMapped(rawName, t("群聊开场白"), t("仅在群聊场景使用的备选开场白"), true);
				}
				if (kind === "file") {
					const altMatch = /^(\d+)-alt\.md$/i.exec(rawName);
					if (altMatch) {
						return makeMapped(
							rawName,
							t("备选开场白 #{n}", { n: Number(altMatch[1]) }),
							t("开局前可切换的备选开场白分支"),
							false,
						);
					}
				}
			} else if (parts.length === 3 && parts[1] === "group" && kind === "file") {
				const grpMatch = /^(\d+)-group\.md$/i.exec(rawName);
				if (grpMatch) {
					return makeMapped(
						rawName,
						t("群聊开场白 #{n}", { n: Number(grpMatch[1]) }),
						t("群聊模式专用的开场白分支"),
						false,
					);
				}
			}
			return makePlain(rawName);
		}

		if (top === "lore") {
			if (parts.length === 2 && kind === "directory" && rawName === "card") {
				return makeMapped(rawName, t("卡自带世界书"), t("随角色卡原包解包出的内置设定集"), true);
			}
			if (parts.length === 3 && kind === "file" && rawName === "book.json") {
				return makeMapped(rawName, t("世界书配置"), t("扫描深度、字数预算与书级元数据"), true);
			}
			return makePlain(rawName);
		}

		if (top === "memory" && parts.length === 2 && kind === "file") {
			if (rawName === "MEMORY.md") {
				return makeMapped(rawName, t("长期记忆总览"), t("每轮常驻注入的核心记忆索引"), true);
			}
			if (rawName === "ST.jsonl") {
				return makeMapped(rawName, t("酒馆聊天记录"), t("原字节导入的 SillyTavern 聊天记录，供 Agent 按需查阅"), false);
			}
			return makePlain(rawName);
		}

		if (top === "ui" && parts.length === 2 && kind === "file" && rawName === "rules.json") {
			return makeMapped(rawName, t("正则规则清单"), t("消息显示美化与提示词替换规则表"), true);
		}

		if (top === "scripts" && parts.length === 2 && kind === "file" && rawName === "manifest.json") {
			return makeMapped(rawName, t("脚本清单"), t("扩展脚本开关、快捷按钮与初始变量"), true);
		}

		if (top === "skills") {
			return resolveSkillSubpath(parts.slice(1), kind) ?? makePlain(rawName);
		}

		return makePlain(rawName);
	}

	// 3. 工作区外全局共享仓库
	if (scope.kind === "library") {
		if (scope.lib === "skills") {
			return resolveSkillSubpath(parts, kind) ?? makePlain(rawName);
		} else if (scope.lib === "lorebooks") {
			if (parts.length === 2 && kind === "file" && rawName === "book.json") {
				return makeMapped(rawName, t("世界书配置"), t("扫描深度、字数预算与书级元数据"), true);
			}
		}
		return makePlain(rawName);
	}

	return makePlain(rawName);
}

/** 构造统一的悬停提示（同时呈现中文名、原始路径与一句话用途） */
export function formatFsTooltip(meta: FsDisplayMeta, fullPath?: string): string {
	const pathText = fullPath || meta.rawName;
	if (meta.isMapped && meta.hint) {
		return `${meta.label} (${pathText}) — ${meta.hint}`;
	}
	if (meta.isMapped) {
		return `${meta.label} (${pathText})`;
	}
	if (meta.hint) {
		return `${pathText} — ${meta.hint}`;
	}
	return pathText;
}

/** 支持中英双搜：同时匹配物理名、路径、中文映射名与用途说明 */
export function matchesFsNodeQuery(scope: FsScope, node: FsTreeNode, queryLower: string): boolean {
	if (!queryLower) return true;
	if (node.name.toLowerCase().includes(queryLower) || node.relPath.toLowerCase().includes(queryLower)) {
		return true;
	}
	const meta = getFsDisplayMeta(scope, node.relPath, node.kind);
	if (meta.label.toLowerCase().includes(queryLower)) return true;
	if (meta.hint && meta.hint.toLowerCase().includes(queryLower)) return true;
	return false;
}

/** 取名称首字用于宣纸朱砂方印占位 */
export function monogramChar(name: string): string {
	const clean = name.replace(/^[\s《「【("'`]+/, "").trim();
	return clean ? Array.from(clean)[0]!.toUpperCase() : t("戏");
}
