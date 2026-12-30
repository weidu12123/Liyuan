/** 角色卡实时沙箱预览的浏览器/服务端共用数据；不依赖文件系统或运行时。 */
import type { CardFrontSnapshot } from "./cardfront.ts";

export interface CardProjectBuild {
	hash: string;
	base: string;
	changed: string[];
	errors: Array<{ resource: string; message: string }>;
	checkedScripts: string[];
	checkedPatterns: string[];
	added: string[];
	removed: string[];
	meta: string[];
	cover: boolean;
	stale: string[];
}

export interface CardProjectPreview {
	build: CardProjectBuild;
	front: CardFrontSnapshot;
	greetings: string[];
	variables: Record<string, unknown>;
}
