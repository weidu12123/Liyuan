/**
 * 轻量工作区目录监听器（PLAN-CARD-WORKSPACE-V3 §5.3）。
 *
 * 替代旧 `softRefreshConfig` + `session.prompt("/rprefresh")` 阻塞刷新：
 * - Windows / macOS 使用原生 `fs.watch(dir, { recursive: true })`；
 * - Linux 仅监听固定子目录列表（最多 8 个目录），杜绝大目录树 FD 泄漏；
 * - 按 180ms 分类去抖：区分 cardfront(ui/scripts)、meta(card/profile/lore/greetings)、story、fs_changed。
 */

import { existsSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";

import {
	WS_GREETINGS_DIR,
	WS_GREETINGS_GROUP_DIR,
	WS_LORE_DIR,
	WS_MEMORY_DIR,
	WS_META_DIR,
	WS_META_FILE,
	WS_PANELS_DIR,
	WS_PROFILE_DIR,
	WS_SCRIPTS_DIR,
	WS_SKILLS_DIR,
	WS_STORY_DIR,
	WS_UI_DIR,
} from "../src/workspace-types.ts";

export interface WorkspaceWatcherHandlers {
	onCardFrontChanged: (workspaceDir: string) => void;
	onWorkspaceMetaChanged: (workspaceDir: string) => void;
	onStoryChanged: (workspaceDir: string) => void;
	onPanelsChanged?: (workspaceDir: string) => void;
	onFsChanged: (workspaceDir: string, relPaths: string[]) => void;
}

const LINUX_WATCH_SUBDIRS = [
	"",
	WS_META_DIR,
	WS_PROFILE_DIR,
	WS_GREETINGS_DIR,
	`${WS_GREETINGS_DIR}/${WS_GREETINGS_GROUP_DIR}`,
	WS_LORE_DIR,
	WS_UI_DIR,
	WS_SCRIPTS_DIR,
	WS_MEMORY_DIR,
	WS_STORY_DIR,
	WS_SKILLS_DIR,
	WS_PANELS_DIR,
];

export class WorkspaceWatcher {
	#watchers: FSWatcher[] = [];
	#watchedSubdirs = new Set<string>();
	#usingRecursive = false;
	#watchedDir: string | null = null;
	#handlers: WorkspaceWatcherHandlers;

	#cardFrontTimer: ReturnType<typeof setTimeout> | null = null;
	#metaTimer: ReturnType<typeof setTimeout> | null = null;
	#storyTimer: ReturnType<typeof setTimeout> | null = null;
	#panelsTimer: ReturnType<typeof setTimeout> | null = null;
	#fsTimer: ReturnType<typeof setTimeout> | null = null;
	#pendingFsPaths = new Set<string>();

	constructor(handlers: WorkspaceWatcherHandlers) {
		this.#handlers = handlers;
	}

	get currentDir(): string | null {
		return this.#watchedDir;
	}

	watch(workspaceDir: string | null): void {
		if (workspaceDir === this.#watchedDir) return;
		this.dispose();
		if (!workspaceDir || !existsSync(workspaceDir)) return;
		this.#watchedDir = workspaceDir;

		const supportsRecursive = process.platform === "win32" || process.platform === "darwin";
		if (supportsRecursive) {
			try {
				const w = watch(workspaceDir, { recursive: true }, (_ev, filename) => {
					if (typeof filename === "string") {
						this.#handlePath(workspaceDir, filename.replace(/\\/g, "/"));
					}
				});
				w.on("error", () => {});
				this.#watchers.push(w);
				this.#usingRecursive = true;
				return;
			} catch {
				// 降级为固定子目录监听
			}
		}

		this.#usingRecursive = false;
		for (const sub of LINUX_WATCH_SUBDIRS) {
			this.#watchSubdir(workspaceDir, sub);
		}
		this.#watchLoreBookSubdirs(workspaceDir);
		this.#watchSkillSubdirs(workspaceDir, WS_SKILLS_DIR);
	}

	/** Linux 非递归模式下补充监听 skills/<dir>/ 一级子目录 */
	#watchSkillSubdirs(workspaceDir: string, relRoot: string): void {
		const root = join(workspaceDir, relRoot);
		if (!existsSync(root)) return;
		try {
			for (const ent of readdirSync(root, { withFileTypes: true })) {
				if (ent.isDirectory() && !ent.name.startsWith(".")) {
					this.#watchSubdir(workspaceDir, `${relRoot}/${ent.name}`);
				}
			}
		} catch {
			/* ignore */
		}
	}

	/** Linux 非递归模式下补充监听 lore/<book>/ 一级子目录 */
	#watchLoreBookSubdirs(workspaceDir: string): void {
		const loreRoot = join(workspaceDir, WS_LORE_DIR);
		if (!existsSync(loreRoot)) return;
		try {
			for (const ent of readdirSync(loreRoot, { withFileTypes: true })) {
				if (ent.isDirectory() && !ent.name.startsWith(".")) {
					this.#watchSubdir(workspaceDir, `${WS_LORE_DIR}/${ent.name}`);
				}
			}
		} catch {
			/* ignore */
		}
	}

	#watchSubdir(workspaceDir: string, sub: string): void {
		if (this.#watchedSubdirs.has(sub)) return;
		const dirAbs = sub ? join(workspaceDir, sub) : workspaceDir;
		if (!existsSync(dirAbs)) return;
		try {
			const w = watch(dirAbs, (_ev, filename) => {
				if (typeof filename === "string") {
					const rel = sub ? `${sub}/${filename}` : filename;
					this.#handlePath(workspaceDir, rel.replace(/\\/g, "/"));
				}
			});
			w.on("error", () => {});
			this.#watchers.push(w);
			this.#watchedSubdirs.add(sub);
		} catch {
			/* 跳过不可监听目录 */
		}
	}

	#handlePath(workspaceDir: string, relRaw: string): void {
		const rel = relRaw.replace(/^\/+/, "");
		if (!rel || rel.endsWith(".tmp") || rel.includes(".tmp-")) return;
		const top = rel.split("/")[0] ?? "";

		if (!this.#usingRecursive) {
			if (top && LINUX_WATCH_SUBDIRS.includes(top) && !this.#watchedSubdirs.has(top)) {
				this.#watchSubdir(workspaceDir, top);
			}
			// 动态挂载新出现的 lore/<book>/ 或 greetings/group/
			if (top === WS_LORE_DIR) {
				const segs = rel.split("/");
				if (segs.length === 2 && segs[1] && !segs[1].startsWith(".")) {
					const bookSub = `${WS_LORE_DIR}/${segs[1]}`;
					if (!this.#watchedSubdirs.has(bookSub)) {
						try {
							if (statSync(join(workspaceDir, bookSub)).isDirectory()) this.#watchSubdir(workspaceDir, bookSub);
						} catch {
							/* ignore */
						}
					}
				}
			} else if (rel === `${WS_GREETINGS_DIR}/${WS_GREETINGS_GROUP_DIR}` && !this.#watchedSubdirs.has(rel)) {
				this.#watchSubdir(workspaceDir, rel);
			}
		}

		if (top === WS_META_DIR) {
			if (rel === `${WS_META_DIR}/${WS_META_FILE}`) {
				this.#scheduleMeta(workspaceDir);
			}
			return;
		}

		this.#pendingFsPaths.add(rel);
		this.#scheduleFs(workspaceDir);

		if (top === WS_UI_DIR || top === WS_SCRIPTS_DIR) {
			this.#scheduleCardFront(workspaceDir);
		} else if (top === WS_STORY_DIR) {
			this.#scheduleStory(workspaceDir);
		} else if (top === WS_PANELS_DIR) {
			this.#schedulePanels(workspaceDir);
		} else if (
			rel === "card.json" ||
			top === WS_PROFILE_DIR ||
			top === WS_GREETINGS_DIR ||
			top === WS_LORE_DIR
		) {
			this.#scheduleMeta(workspaceDir);
		}
	}

	#scheduleCardFront(dir: string): void {
		if (this.#cardFrontTimer) clearTimeout(this.#cardFrontTimer);
		this.#cardFrontTimer = setTimeout(() => {
			this.#cardFrontTimer = null;
			if (this.#watchedDir === dir) this.#handlers.onCardFrontChanged(dir);
		}, 180);
	}

	#scheduleMeta(dir: string): void {
		if (this.#metaTimer) clearTimeout(this.#metaTimer);
		this.#metaTimer = setTimeout(() => {
			this.#metaTimer = null;
			if (this.#watchedDir === dir) this.#handlers.onWorkspaceMetaChanged(dir);
		}, 200);
	}

	#scheduleStory(dir: string): void {
		if (this.#storyTimer) clearTimeout(this.#storyTimer);
		this.#storyTimer = setTimeout(() => {
			this.#storyTimer = null;
			if (this.#watchedDir === dir) this.#handlers.onStoryChanged(dir);
		}, 200);
	}

	#schedulePanels(dir: string): void {
		if (!this.#handlers.onPanelsChanged) return;
		if (this.#panelsTimer) clearTimeout(this.#panelsTimer);
		this.#panelsTimer = setTimeout(() => {
			this.#panelsTimer = null;
			if (this.#watchedDir === dir) this.#handlers.onPanelsChanged?.(dir);
		}, 180);
	}

	#scheduleFs(dir: string): void {
		if (this.#fsTimer) clearTimeout(this.#fsTimer);
		this.#fsTimer = setTimeout(() => {
			this.#fsTimer = null;
			if (this.#watchedDir !== dir) {
				this.#pendingFsPaths.clear();
				return;
			}
			const paths = [...this.#pendingFsPaths].slice(0, 60);
			this.#pendingFsPaths.clear();
			if (paths.length > 0) this.#handlers.onFsChanged(dir, paths);
		}, 350);
	}

	dispose(): void {
		for (const w of this.#watchers) {
			try {
				w.close();
			} catch {
				/* ignore */
			}
		}
		this.#watchers = [];
		this.#watchedSubdirs.clear();
		this.#usingRecursive = false;
		this.#watchedDir = null;
		for (const t of [this.#cardFrontTimer, this.#metaTimer, this.#storyTimer, this.#panelsTimer, this.#fsTimer]) {
			if (t) clearTimeout(t);
		}
		this.#cardFrontTimer = null;
		this.#metaTimer = null;
		this.#storyTimer = null;
		this.#panelsTimer = null;
		this.#fsTimer = null;
		this.#pendingFsPaths.clear();
	}
}
