import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { cardFileIn, createChat, listChats, migrateLegacyCardChats, renameChat, cardDirOfChatDir, chatModeOfSessionDir } from "../src/cardspace.ts";
import { CHATS_AGENT_DIR, CHATS_DIR, CHATS_RP_DIR, chatDirOf } from "../src/paths.ts";
import {
	deleteFsEntry,
	listCardChatsByMode,
	mkdirFsDir,
	readFsFile,
	renameFsPath,
	scanFsScopeTree,
	uploadFsBuffer,
	writeFsFile,
} from "../src/workspace-fs.ts";

function makeTempCardRoot(): { cwd: string; cardDir: string; folder: string } {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-fs-test-"));
	const folder = "林晚晴";
	const cardDir = join(cwd, "cards", folder);
	mkdirSync(cardDir, { recursive: true });
	writeFileSync(join(cardDir, `${folder}.json`), JSON.stringify({ name: folder, first_mes: "你好" }), "utf8");
	writeFileSync(join(cardDir, "AGENTS.md"), "# 卡档案\n", "utf8");
	writeFileSync(join(cardDir, "APPEND_SYSTEM.md"), "## 身份\n", "utf8");
	return { cwd, cardDir, folder };
}

test("对话目录拆分：扮演落 扮演对话/、写作落 写作对话/，旧 对话/ 可兼容读取与平滑迁移", () => {
	const { cwd, cardDir, folder } = makeTempCardRoot();
	try {
		const rp = createChat(cardDir, { name: "初遇篇" });
		const agent = createChat(cardDir, { name: "大纲重构", mode: "agent" });

		assert.ok(rp.dir.includes(CHATS_RP_DIR), "扮演项目应落入 扮演对话/");
		assert.ok(agent.dir.includes(CHATS_AGENT_DIR), "写作项目应落入 写作对话/");
		assert.equal(cardDirOfChatDir(rp.dir), cardDir);
		assert.equal(cardDirOfChatDir(agent.dir), cardDir);
		assert.equal(chatModeOfSessionDir(rp.sessionsDir), undefined);
		assert.equal(chatModeOfSessionDir(agent.sessionsDir), "agent");

		// 模拟历史旧目录 对话/ 下各有一条扮演与写作项目
		const legacyRp = join(cardDir, CHATS_DIR, "20260901-000001-aaaa");
		const legacyAgent = join(cardDir, CHATS_DIR, "20260901-000002-bbbb");
		mkdirSync(join(legacyRp, "会话"), { recursive: true });
		mkdirSync(join(legacyAgent, "会话"), { recursive: true });
		writeFileSync(join(legacyRp, "对话.json"), JSON.stringify({ createdAt: "2026-09-01T00:00:00Z", name: "老扮演" }), "utf8");
		writeFileSync(join(legacyAgent, "对话.json"), JSON.stringify({ createdAt: "2026-09-01T00:00:01Z", name: "老写作", mode: "agent" }), "utf8");

		// 迁移前 listChats 应同时列出 4 个项目
		assert.equal(listChats(cardDir).length, 4);
		const beforeGrouped = listCardChatsByMode(cardDir);
		assert.equal(beforeGrouped.rpChats.length, 2);
		assert.equal(beforeGrouped.agentChats.length, 2);

		// 执行启动期迁移：旧 对话/ 归类清空
		const logs = migrateLegacyCardChats(cwd);
		assert.equal(logs.length, 1);
		assert.ok(!existsSync(join(cardDir, CHATS_DIR)), "搬空后的旧 对话/ 应自动删除");
		assert.ok(existsSync(join(cardDir, CHATS_RP_DIR, "20260901-000001-aaaa")));
		assert.ok(existsSync(join(cardDir, CHATS_AGENT_DIR, "20260901-000002-bbbb")));
		assert.equal(chatDirOf(cardDir, "20260901-000002-bbbb"), join(cardDir, CHATS_AGENT_DIR, "20260901-000002-bbbb"));

		// 幂等再跑一次无日志、不丢数据
		assert.deepEqual(migrateLegacyCardChats(cwd), []);
		const afterGrouped = listCardChatsByMode(cardDir);
		assert.equal(afterGrouped.rpChats.length, 2);
		assert.equal(afterGrouped.agentChats.length, 2);
		assert.equal(folder, "林晚晴");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("workspace-fs：三域真实目录树扫描、文件增删改重命名上传与安全边界拦截", () => {
	const { cwd, cardDir, folder } = makeTempCardRoot();
	try {
		const agent = createChat(cardDir, { name: "正文工程", mode: "agent" });
		writeFileSync(join(agent.dir, "世界状态.json"), "{}", "utf8");
		writeFileSync(join(agent.dir, "正文", "001-雨夜.md"), "# 雨夜\n\n灯火阑珊。\n", "utf8");

		const chatScope = { kind: "chat" as const, card: folder, chatId: agent.id };
		const cardScope = { kind: "card" as const, card: folder };
		const uploadsScope = { kind: "uploads" as const };

		// 1. 项目树 1:1 真实展示全部目录与文件（含 会话/、历史/、世界状态.json、对话.json），且 正文/ 优先靠前
		const chatTree = scanFsScopeTree(cwd, chatScope);
		assert.equal(chatTree[0]?.name, "正文");
		assert.ok(chatTree.some((n) => n.name === "会话"));
		assert.ok(chatTree.some((n) => n.name === "世界状态.json"));
		assert.ok(chatTree.some((n) => n.name === "对话.json"));

		// 2. 新建文件夹、写入文件、读取、重命名、上传、删除
		mkdirFsDir(cwd, chatScope, "设定/人物");
		writeFsFile(cwd, chatScope, "设定/人物/阿青.md", "# 阿青\n剑客");
		assert.equal(readFsFile(cwd, chatScope, "设定/人物/阿青.md").content, "# 阿青\n剑客");
		renameFsPath(cwd, chatScope, "设定/人物/阿青.md", "设定/人物/沈青.md");
		assert.equal(readFsFile(cwd, chatScope, "设定/人物/沈青.md").content, "# 阿青\n剑客");
		const up = uploadFsBuffer(cwd, chatScope, "设定", "参考图.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
		assert.equal(up.relPath, "设定/参考图.png");
		deleteFsEntry(cwd, chatScope, "设定/参考图.png");
		assert.ok(!existsSync(join(agent.dir, "设定", "参考图.png")));

		// 3. 写入 记忆/*.md 自动同步 MEMORY.md 索引
		writeFsFile(cwd, chatScope, "记忆/初见之约.md", "# 初见之约\n约定立秋再会");
		assert.ok(readFileSync(join(agent.dir, "记忆", "MEMORY.md"), "utf8").includes("初见之约.md"));

		// 4. 卡级树隐藏 扮演对话/写作对话 根容器（由项目树单独展示），真实露出 卡.json 与普通文件 AGENTS.md（不再标热注入）
		writeFileSync(join(cardDir, "卡.json"), "{}", "utf8");
		const cardTree = scanFsScopeTree(cwd, cardScope);
		assert.ok(!cardTree.some((n) => n.name === CHATS_RP_DIR || n.name === CHATS_AGENT_DIR));
		assert.ok(cardTree.some((n) => n.name === "卡.json"));
		const agentsNode = cardTree.find((n) => n.name === "AGENTS.md");
		assert.equal(Boolean(agentsNode?.hotInject), false);

		// 5. 资料库支持上传与树扫描
		const upGlobal = uploadFsBuffer(cwd, uploadsScope, "uploads", "备忘.txt", Buffer.from("hello", "utf8"));
		assert.equal(upGlobal.relPath, "uploads/备忘.txt");
		const upTree = scanFsScopeTree(cwd, uploadsScope);
		assert.equal(upTree.length, 2);
		assert.ok(upTree[0]?.children?.some((c) => c.name === "备忘.txt"));

		// 6. 越界与受管根桶拦截；项目内引擎 JSON 与子目录可真实读取
		assert.throws(() => readFsFile(cwd, chatScope, "../AGENTS.md"));
		assert.equal(readFsFile(cwd, chatScope, "世界状态.json").content, "{}");
		assert.throws(() => deleteFsEntry(cwd, uploadsScope, "uploads"));

		// 7. 节点携带真实相对数据根路径 diskPath；createOnly 不覆盖已有文件；核心托管项拒绝删改
		const storyNode = chatTree.find((n) => n.name === "正文");
		assert.equal(storyNode?.diskPath, `cards/${folder}/${CHATS_AGENT_DIR}/${agent.id}/正文`);
		assert.equal(agentsNode?.diskPath, `cards/${folder}/AGENTS.md`);
		assert.equal(upTree[0]?.diskPath, ".liyuan-uploads");
		assert.equal(upTree[0]?.children?.find((c) => c.name === "备忘.txt")?.diskPath, ".liyuan-uploads/备忘.txt");
		assert.throws(() => writeFsFile(cwd, chatScope, "设定/人物/沈青.md", "", { createOnly: true }));
		assert.equal(readFsFile(cwd, chatScope, "设定/人物/沈青.md").content, "# 阿青\n剑客", "createOnly 失败不得清空原文件");
		assert.throws(() => deleteFsEntry(cwd, chatScope, "世界状态.json"));
		assert.throws(() => deleteFsEntry(cwd, chatScope, "会话"));
		assert.throws(() => deleteFsEntry(cwd, cardScope, `${folder}.json`));
		assert.throws(() => renameFsPath(cwd, cardScope, "AGENTS.md", "AGENTS2.md"));

		// 8. 删除 记忆/*.md 同步清理 MEMORY.md 死链；手改 MEMORY.md 不会被强制回填
		deleteFsEntry(cwd, chatScope, "记忆/初见之约.md");
		assert.ok(!readFileSync(join(agent.dir, "记忆", "MEMORY.md"), "utf8").includes("初见之约.md"));
		writeFsFile(cwd, chatScope, "记忆/二遇.md", "# 二遇\n重逢");
		writeFsFile(cwd, chatScope, "记忆/MEMORY.md", "# 自定义索引\n");
		assert.equal(readFileSync(join(agent.dir, "记忆", "MEMORY.md"), "utf8"), "# 自定义索引\n");

		// 9. 向卡目录放一张排序靠前的 01.png 不得劫持主卡本体识别；无 对话.json 的旧项目支持重命名
		writeFileSync(join(cardDir, "01.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
		assert.equal(cardFileIn(cardDir), join(cardDir, `${folder}.json`));
		const bareChatId = "20260902-000001-bare";
		mkdirSync(join(cardDir, CHATS_RP_DIR, bareChatId, "会话"), { recursive: true });
		renameChat(cardDir, bareChatId, "补回名字");
		assert.ok(readFileSync(join(cardDir, CHATS_RP_DIR, bareChatId, "对话.json"), "utf8").includes("补回名字"));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("workspace-fs：全局共享仓库（cards/lorebooks/presets/skills）真实树与 diskPath", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-fs-lib-"));
	try {
		mkdirSync(join(cwd, "assets", "presets", "default"), { recursive: true });
		writeFileSync(join(cwd, "assets", "presets", "default", "preset.json"), '{"version":1,"name":"默认"}', "utf8");
		writeFileSync(join(cwd, "assets", "presets", "raw-st.json"), '{"prompts":[]}', "utf8");
		mkdirSync(join(cwd, "assets", "presets", ".hidden"), { recursive: true });
		writeFileSync(join(cwd, "assets", "presets", ".hidden", "secret.json"), "{}", "utf8");
		mkdirSync(join(cwd, "skills", "preset-authoring"), { recursive: true });
		writeFileSync(join(cwd, "skills", "preset-authoring", "SKILL.md"), "# authoring\n", "utf8");

		const presetsTree = scanFsScopeTree(cwd, { kind: "library", lib: "presets" });
		assert.ok(presetsTree.some((n) => n.name === "default" && n.diskPath === "assets/presets/default"));
		const rawSt = presetsTree.find((n) => n.name === "raw-st.json");
		assert.equal(rawSt?.diskPath, "assets/presets/raw-st.json");
		assert.ok(!presetsTree.some((n) => n.name === ".hidden"), "点目录应对文件树隐藏");

		const skillsTree = scanFsScopeTree(cwd, { kind: "library", lib: "skills" });
		const skillDir = skillsTree.find((n) => n.name === "preset-authoring");
		assert.equal(skillDir?.diskPath, "skills/preset-authoring");
		assert.equal(skillDir?.children?.[0]?.diskPath, "skills/preset-authoring/SKILL.md");
		assert.equal(readFsFile(cwd, { kind: "library", lib: "skills" }, "preset-authoring/SKILL.md").content, "# authoring\n");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
