import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { writeCardJsonToPng } from "../src/card.ts";
import {
	cloneWorkspace,
	createBlankWorkspace,
	deleteWorkspace,
	importCardArchive,
	listLibraryLoreBooks,
	listWorkspaces,
	packWorkspaceToLibrary,
	renameWorkspace,
	resolveWorkspace,
	unpackArchiveToNewWorkspace,
	workspaceContentStamp,
} from "../src/workspace.ts";
import { readWorkspaceCardData } from "../src/workspace-codec.ts";
import { WorkspaceRepo } from "../src/workspace-store/repo.ts";
import { copyLoreBookToWorkspace, listWorkspaceLoreBooks, loadWorkspaceLoreEntries } from "../src/workspace-lore.ts";

const BASE_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

function makeSamplePngCard(name: string, loreContent: string): Buffer {
	return writeCardJsonToPng(
		BASE_PNG,
		{
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name,
				description: `${name} 的描述`,
				personality: "正直",
				scenario: "城门",
				first_mes: `你好，我是${name}。`,
				character_book: {
					name: `${name}世界书`,
					entries: [
						{
							id: 1,
							keys: ["灵脉"],
							comment: "灵脉设定",
							content: loreContent,
							constant: false,
							enabled: true,
							insertion_order: 100,
						},
					],
				},
			},
		},
		{ syncBothChunks: true },
	);
}

test("importCardArchive：原包入库、自带世界书自动复制入共享库、解压可选不挂载且不丢母本", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-ws-import-"));
	try {
		const buf = makeSamplePngCard("太虚剑尊", "太虚灵脉源自上古星辰。");
		// 导入时选择 mountEmbeddedLore: false（不挂载自带世界书）
		const imported = importCardArchive(cwd, buf, {
			fileName: "taixu.png",
			createWorkspace: true,
			mountEmbeddedLore: false,
		});

		assert.equal(imported.cardName, "太虚剑尊");
		assert.ok(existsSync(imported.archiveAbsPath), "原包必须保留在 assets/cards/");
		assert.ok(imported.archivedLoreBook, "卡自带世界书必须自动复制一份入共享世界书库");
		assert.equal(imported.archivedLoreBook!.entryCount, 1);

		const libBooks = listLibraryLoreBooks(cwd);
		assert.equal(libBooks.length, 1);
		assert.equal(libBooks[0]!.source, "card-import");

		// 工作区未挂载自带世界书，但卡主体完整
		const ws = imported.workspace!;
		assert.equal(listWorkspaceLoreBooks(ws.dir).length, 0, "取消勾选挂载时工作区 lore/ 为空");
		assert.equal(readWorkspaceCardData(ws.dir).card.name, "太虚剑尊");

		// 再开第二张卡，从共享世界书库复制太虚剑尊的世界书进卡 2，并在卡 2 魔改 -> 互不污染！
		const ws2 = createBlankWorkspace(cwd, { name: "魔道师妹", firstMes: "师兄好。" });
		const copied = copyLoreBookToWorkspace(libBooks[0]!.absPath, ws2.dir);
		assert.equal(copied.entryCount, 1);
		assert.equal(loadWorkspaceLoreEntries(ws2.dir).length, 1);

		// 修改卡 2 里的那条 .md 世界书
		const entryFile = join(copied.dir, "001-灵脉设定.md");
		writeFileSync(entryFile, readFileSync(entryFile, "utf8").replace("上古星辰", "魔渊血海"), "utf8");

		// 验证：卡 2 生效，共享库母本毫发无损！
		assert.match(loadWorkspaceLoreEntries(ws2.dir)[0]!.content, /魔渊血海/);
		assert.match(readFileSync(join(libBooks[0]!.absPath, "001-灵脉设定.md"), "utf8"), /上古星辰/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("工作区克隆隔离、重命名、从卡库再解压、打包回库、目录指纹与检查点一键回滚", () => {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-ws-life-"));
	try {
		const buf = makeSamplePngCard("清梧", "茶馆暗藏江湖消息网。");
		const imported = importCardArchive(cwd, buf, { fileName: "qingwu.png", mountEmbeddedLore: true });
		const ws1 = imported.workspace!;

		// 从卡库再解压一份全新独立工作区（正道线）
		const wsFromArchive = unpackArchiveToNewWorkspace(cwd, imported.archiveRelPath, {
			name: "清梧-正道线",
			mode: "agent",
		});
		assert.equal(wsFromArchive.meta.mode, "agent");
		assert.equal(existsSync(wsFromArchive.paths.storyDir), true);

		// 克隆工作区（魔道线）并修改描述，验证物理隔离
		const wsClone = cloneWorkspace(cwd, ws1.id, { name: "清梧-魔道线" });
		const stampBefore = workspaceContentStamp(wsClone.dir);
		writeFileSync(join(wsClone.paths.profileDir, "description.md"), "黑化后的茶馆掌柜", "utf8");
		const stampAfter = workspaceContentStamp(wsClone.dir);
		assert.notEqual(stampAfter, stampBefore, "修改可见文件后工作区内容指纹必须立即变化");
		assert.equal(readWorkspaceCardData(ws1.dir).card.description, "清梧 的描述", "原工作区绝不被克隆体污染");

		// 工作区检查点回滚（含新增/修改/删除文件）
		const hist = new WorkspaceRepo(wsClone.dir);
		const cp1 = hist.latest()!;
		assert.ok(cp1, "克隆工作区应自动创建初始检查点");
		writeFileSync(join(wsClone.paths.profileDir, "extra.md"), "临时草稿", "utf8");
		const cp2 = hist.commit({ actor: "user", message: "魔改人设并加草稿", coalesceWindowMs: 0 });
		assert.ok(cp2);
		assert.ok(cp2!.changed.modified.includes("profile/description.md"));
		assert.ok(cp2!.changed.added.includes("profile/extra.md"));

		hist.restore(cp1.id, { scope: "all" });
		assert.equal(readFileSync(join(wsClone.paths.profileDir, "description.md"), "utf8"), "清梧 的描述");
		assert.equal(existsSync(join(wsClone.paths.profileDir, "extra.md")), false, "恢复后多余文件应被移除");

		// 打包回卡库（另存为新版本）并验证二次解压一致
		writeFileSync(join(ws1.paths.profileDir, "description.md"), "清梧 v2 新设定", "utf8");
		const packed = packWorkspaceToLibrary(cwd, ws1.id, {
			format: "png",
			loreMode: "all",
			fileNameStem: "清梧-v2",
		});
		assert.ok(existsSync(packed.archiveAbsPath));
		const wsVerify = unpackArchiveToNewWorkspace(cwd, packed.archiveRelPath, { name: "验收副本" });
		assert.equal(readWorkspaceCardData(wsVerify.dir).card.description, "清梧 v2 新设定");

		// 改名、解析、列举与删除
		const renamed = renameWorkspace(cwd, wsVerify.id, "验收副本-已改名");
		assert.equal(renamed.meta.name, "验收副本-已改名");
		assert.equal(resolveWorkspace(cwd, `cards/${wsVerify.id}`)?.id, wsVerify.id);
		assert.equal(listWorkspaces(cwd).length, 4);
		deleteWorkspace(cwd, wsVerify.id);
		assert.equal(listWorkspaces(cwd).length, 3);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
