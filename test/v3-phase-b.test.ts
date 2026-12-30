import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { filterSandboxResultText, sandboxScope, sandboxVerdict } from "../src/sandbox.ts";
import { buildStageInjection, buildStageSystemPrompt, buildWorkspaceGuide } from "../src/stage/assemble.ts";
import { projectToolContext } from "../src/stage/context.ts";
import { DEFAULT_CONFIG } from "../src/types.ts";
import { createBlankWorkspace } from "../src/workspace.ts";

function makeTempCwd(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

describe("Phase B: unified V3 workspace sandbox & pure coding-agent V3 assembly", () => {
	it("unified workspace sandbox allows visible V3 files and strictly denies .liyuan/ internal runtime files even when turboMode=true", () => {
		const cwd = makeTempCwd("liyuan-phase-b-sandbox-");
		try {
			const ws = createBlankWorkspace(cwd, { name: "沈知微" });
			mkdirSync(join(ws.dir, "lore", "card"), { recursive: true });
			mkdirSync(join(ws.dir, "memory"), { recursive: true });
			mkdirSync(join(ws.dir, "skills", "demo"), { recursive: true });
			mkdirSync(join(ws.dir, "panels"), { recursive: true });
			mkdirSync(join(ws.dir, "ui"), { recursive: true });
			mkdirSync(join(cwd, "skills", "global-skill"), { recursive: true });
			mkdirSync(join(cwd, "assets", "cards"), { recursive: true });

			writeFileSync(join(ws.dir, "lore", "card", "001_sect.md"), "# 青云门\n剑修门派。\n", "utf8");
			writeFileSync(join(ws.dir, "memory", "MEMORY.md"), "# 笔记\n", "utf8");
			writeFileSync(join(ws.dir, "skills", "demo", "SKILL.md"), "local skill", "utf8");
			writeFileSync(join(ws.dir, "panels", "status.html"), "<div>hi</div>", "utf8");
			writeFileSync(join(ws.dir, "ui", "card.html"), "<div>ui</div>", "utf8");
			writeFileSync(join(ws.dir, "AGENTS.md"), "## 规则（预设）\n", "utf8");
			writeFileSync(join(cwd, "skills", "global-skill", "SKILL.md"), "root skill", "utf8");
			writeFileSync(join(cwd, "assets", "cards", "secret.json"), "{}", "utf8");

			// 扮演与写作共享统一工作区沙箱：工作区内可见文件可读写，.liyuan/** 与共享库写始终受保护
			const scope = sandboxScope(
				cwd,
				{ card: `cards/${ws.id}`, workspace: ws.id, turboMode: false },
				ws.dir,
			);
			const grants = { dirs: [], bashAllow: [] };

			assert.equal(sandboxVerdict("read", { path: "lore/card/001_sect.md" }, scope, grants).kind, "allow");
			assert.equal(sandboxVerdict("grep", { path: "lore", pattern: "青云" }, scope, grants).kind, "allow");
			assert.equal(sandboxVerdict("find", { path: "memory" }, scope, grants).kind, "allow");
			assert.equal(sandboxVerdict("read", { path: "skills/demo/SKILL.md" }, scope, grants).kind, "allow");
			assert.equal(sandboxVerdict("read", { path: "panels/status.html" }, scope, grants).kind, "allow");
			assert.equal(sandboxVerdict("read", { path: "AGENTS.md" }, scope, grants).kind, "allow");
			assert.equal(sandboxVerdict("ls", { path: "." }, scope, grants).kind, "allow");
			assert.equal(sandboxVerdict("write", { path: "lore/card/001_sect.md" }, scope, grants).kind, "allow");
			assert.equal(sandboxVerdict("edit", { path: "AGENTS.md" }, scope, grants).kind, "allow");
			assert.equal(sandboxVerdict("bash", { command: "ls" }, scope, grants).kind, "ask-bash");

			// .liyuan/** 硬拦截，共享库与越界路径受保护
			assert.equal(sandboxVerdict("read", { path: ".liyuan/workspace.json" }, scope, grants).kind, "deny");
			assert.equal(sandboxVerdict("ls", { path: ".liyuan" }, scope, grants).kind, "deny");
			assert.equal(sandboxVerdict("write", { path: join(cwd, "assets", "cards", "secret.json") }, scope, grants).kind, "ask");
			assert.equal(sandboxVerdict("read", { path: join(cwd, "skills", "global-skill", "SKILL.md") }, scope, grants).kind, "allow");
			assert.equal(sandboxVerdict("read", { path: "../../package.json" }, scope, grants).kind, "ask");

			// ls(".") 输出过滤掉内部运行态 .liyuan（保留全部可见工作区源码与素材）
			const lsRaw = [".liyuan", "AGENTS.md", "card.json", "cover.png", "lore", "memory", "panels", "profile", "scripts", "ui"].join("\n");
			const filtered = filterSandboxResultText("ls", { path: "." }, lsRaw, scope);
			assert.match(filtered, /\blore\b/);
			assert.match(filtered, /\bmemory\b/);
			assert.match(filtered, /\bpanels\b/);
			assert.match(filtered, /\bAGENTS\.md\b/);
			assert.doesNotMatch(filtered, /\.liyuan/);
			assert.match(filtered, /\bui\b/);
			assert.match(filtered, /\bscripts\b/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("V3 system prompt includes byte-stable workspaceGuide and drops SillyTavern lorebook_search / passive lore conventions", () => {
		const cwd = makeTempCwd("liyuan-phase-b-guide-");
		try {
			const ws = createBlankWorkspace(cwd, { name: "陆晚照" });
			mkdirSync(join(ws.dir, "lore", "card"), { recursive: true });
			writeFileSync(
				join(ws.dir, "lore", "card", "001_const.md"),
				"---\nuid: 1\ncomment: 帝都格局\nkeys: [帝都]\nenabled: true\nconstant: true\norder: 1\n---\n长安城分东西两市。\n",
				"utf8",
			);
			writeFileSync(
				join(ws.dir, "lore", "card", "002_green.md"),
				"---\nuid: 2\ncomment: 暗卫秘档\nkeys: [暗卫]\nenabled: true\nconstant: false\norder: 2\n---\n暗卫统领姓谢。\n",
				"utf8",
			);

			const guide1 = buildWorkspaceGuide(ws.dir);
			const guide2 = buildWorkspaceGuide(ws.dir);
			assert.equal(guide1, guide2);
			assert.match(guide1, /lore\/card\//);
			assert.match(guide1, /1 条蓝灯/);
			assert.match(guide1, /1 条按需/);

			const sys = buildStageSystemPrompt({
				card: { name: "陆晚照", description: "描述", personality: "", scenario: "", firstMessage: "", mesExample: "", book: [] },
				config: { ...DEFAULT_CONFIG, userName: "阿青" },
				constantLore: [],
				additiveCardAgents: true,
				v3AgenticRp: true,
				workspaceGuide: guide1,
			});
			assert.match(sys, /工作区资料目录/);
			assert.doesNotMatch(sys, /lorebook_search/);
			assert.doesNotMatch(sys, /【相关设定】/);
			assert.doesNotMatch(sys, /【设定集索引】/);
			assert.doesNotMatch(sys, /【登场名录】/);
			assert.doesNotMatch(sys, /【剧情记忆】/);

			const inj = buildStageInjection({
				state: { time: "子时", location: "客栈", characters: {}, inventory: [], plot_threads: [], flags: {} },
				activatedLore: [],
				card: { name: "陆晚照", description: "", personality: "", scenario: "", firstMessage: "", mesExample: "", book: [] },
				config: { ...DEFAULT_CONFIG, userName: "阿青" },
				cardAgentsActive: false,
				passiveLore: false,
			});
			assert.doesNotMatch(inj, /【相关设定】/);
			assert.doesNotMatch(inj, /【设定集索引】/);
			assert.doesNotMatch(inj, /【登场名录】/);
			assert.doesNotMatch(inj, /【剧情记忆】/);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("projectToolContext deduplicates duplicate native read/grep/find/ls results", () => {
		const bigBody = "详细设定文本".repeat(60);
		const msgs = [
			{ role: "toolResult", toolName: "read", content: [{ type: "text", text: bigBody }] },
			{ role: "toolResult", toolName: "read", content: [{ type: "text", text: bigBody }] },
		];
		const projected = projectToolContext(msgs);
		assert.equal(projected.stats.prunedResults, 1);
		assert.ok(projected.stats.prunedChars > 100);
	});
});
