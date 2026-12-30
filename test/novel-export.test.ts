import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { exportChatZip, importChatZip } from "../src/cardspace.ts";
import { authoringHistory, contextText } from "../src/conversation-mode.ts";
import {
	exportChatTranscript,
	exportNovelManuscript,
	markdownToPlainNovelText,
	normalizeChapterFileName,
	stripCardFrontendForExport,
} from "../src/novel-export.ts";
import { agentHistory } from "../src/stage/discussion.ts";
import { STORY_CHECKPOINT_TYPE, StoryHistory, storyDirectory } from "../src/stage/story-history.ts";
import { extractZipFile } from "../src/ziplite.ts";

describe("novel-export & user manuscript checkpoint replay", () => {
	it("normalizes external .txt/.md filenames into valid .md chapter names", () => {
		assert.equal(normalizeChapterFileName("第一章 初雪.txt", 1), "001-第一章 初雪.md");
		assert.equal(normalizeChapterFileName("003-夜雨精修版.txt", 5), "003-夜雨精修版.md");
		assert.equal(normalizeChapterFileName("dir/sub/02_风起.md"), "02_风起.md");
	});

	it("strips duplicate markdown heading & formatting cleanly for .txt export", () => {
		const plain = markdownToPlainNovelText("# 初雪\n\n**风雪**落在*屋檐*上。<div class='x'>隐秘批注</div>", "初雪");
		assert.equal(plain, "风雪落在屋檐上。隐秘批注");
	});

	it("exports novel chapters into merged txt, md, standalone offline html with TOC, and zip", () => {
		const chapters = [
			{ name: "001-初雪.md", title: "初雪", text: "# 初雪\n\n长安下了第一场雪。\n\n「进来喝茶吧。」" },
			{ name: "002-夜雨.md", title: "夜雨", text: "檐角滴水不止，灯花轻爆。" },
		];

		const txtOut = exportNovelManuscript({ bookTitle: "雪夜行", author: "沈砚", chapters, format: "txt", lang: "zh" });
		const txt = txtOut.data.toString("utf8");
		assert.equal(txtOut.fileName, "雪夜行.txt");
		assert.match(txt, /《雪夜行》/);
		assert.match(txt, /第 1 章  初雪/);
		assert.match(txt, /第 2 章  夜雨/);
		assert.doesNotMatch(txt, /# 初雪/);

		const mdOut = exportNovelManuscript({ bookTitle: "雪夜行", chapters, format: "md", lang: "zh" });
		const md = mdOut.data.toString("utf8");
		assert.match(md, /^# 雪夜行/m);
		assert.match(md, /## 第 2 章 夜雨/);

		const htmlOut = exportNovelManuscript({ bookTitle: "雪夜行", chapters, format: "html", lang: "zh" });
		const html = htmlOut.data.toString("utf8");
		assert.match(html, /<!DOCTYPE html>/);
		assert.match(html, /data-target="ch-1"/);
		assert.match(html, /data-target="ch-2"/);
		assert.match(html, /长安下了第一场雪/);

		const zipOut = exportNovelManuscript({ bookTitle: "雪夜行", chapters, format: "zip", lang: "zh" });
		const tmp = mkdtempSync(join(tmpdir(), "liyuan-novel-zip-"));
		try {
			const zf = join(tmp, "out.zip");
			const ex = join(tmp, "ex");
			writeFileSync(zf, zipOut.data);
			extractZipFile(zf, ex);
			assert.ok(true);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("exports roleplay chat transcript into standalone offline html with floor TOC", () => {
		const out = exportChatTranscript({
			title: "长安夜话",
			charName: "沈砚",
			userName: "旅人",
			turns: [
				{ floor: 1, role: "assistant", speaker: "沈砚", text: "风雪夜归人，请坐。" },
				{ floor: 2, role: "user", speaker: "旅人", text: "温一壶热酒。" },
			],
			format: "html",
			lang: "zh",
		});
		const html = out.data.toString("utf8");
		assert.match(html, /data-target="floor-1"/);
		assert.match(html, /data-target="floor-2"/);
		assert.match(html, /风雪夜归人/);
	});

	it("replays user chapter import/replacement/deletion checkpoints into agentHistory while skipping agent checkpoints", () => {
		const tmp = mkdtempSync(join(tmpdir(), "liyuan-story-replay-"));
		try {
			const sdir = storyDirectory(tmp);
			mkdirSync(sdir, { recursive: true });
			writeFileSync(join(sdir, "001-初稿.md"), "旧的第一章内容", "utf8");
			const history = new StoryHistory(tmp);
			const cpAgent = history.commit({ author: "agent", message: "写出第一章", turnId: "u1" })!;
			assert.ok(cpAgent);

			// 用户在外部精修后导入 001-精修版.md 并删除旧章 001-初稿.md
			rmSync(join(sdir, "001-初稿.md"));
			writeFileSync(join(sdir, "001-精修版.md"), "外部修改后的全新第一章内容", "utf8");
			const cpUser = history.commit({
				author: "user",
				message: "导入 001-精修版.md 并删除旧章 001-初稿.md",
			})!;
			assert.deepEqual(cpUser.changed.added, ["001-精修版.md"]);
			assert.deepEqual(cpUser.changed.removed, ["001-初稿.md"]);

			const { files: _f1, ...liteAgent } = cpAgent;
			const { files: _f2, ...liteUser } = cpUser;
			const branch = [
				{ id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "帮我写第一章" }] } },
				{ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "已写好第一章。" }] } },
				{ id: "c1", type: "custom", customType: STORY_CHECKPOINT_TYPE, data: liteAgent },
				{ id: "c2", type: "custom", customType: STORY_CHECKPOINT_TYPE, data: liteUser },
				{ id: "u2", type: "message", message: { role: "user", content: [{ type: "text", text: "接着我改好的第一章写第二章" }] } },
			];

			const replayed = authoringHistory(branch);
			assert.equal(replayed.length, 4); // u1, a1, user-checkpoint, u2 (agent checkpoint is NOT duplicated)
			const cpMsg = contextText(replayed[2]!.content);
			assert.match(cpMsg, /【用户正文操作】导入 001-精修版\.md 并删除旧章 001-初稿\.md/);
			assert.match(cpMsg, /新增 001-精修版\.md/);
			assert.match(cpMsg, /删除 001-初稿\.md/);

			const agentMsgs = agentHistory(branch);
			assert.equal(agentMsgs.length, 4);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("exports and re-imports agent/rp project zip into target card directory", () => {
		const tmp = mkdtempSync(join(tmpdir(), "liyuan-chat-zip-"));
		try {
			const cardA = join(tmp, "cards", "CardA");
			const cardB = join(tmp, "cards", "CardB");
			const projDir = join(cardA, "写作对话", "20261130-120000-abcd");
			mkdirSync(join(projDir, "会话"), { recursive: true });
			mkdirSync(join(projDir, "正文"), { recursive: true });
			writeFileSync(join(projDir, "对话.json"), JSON.stringify({ name: "长篇测试", mode: "agent", createdAt: "2026-11-30" }), "utf8");
			writeFileSync(join(projDir, "正文", "001-序章.md"), "序章正文", "utf8");
			writeFileSync(
				join(projDir, "会话", "s1.jsonl"),
				`${JSON.stringify({ id: "e1", parentId: null, type: "custom", customType: "rp-card", data: { card: "cards/CardA", name: "CardA" } })}\n`,
				"utf8",
			);

			const exported = exportChatZip(cardA, "20261130-120000-abcd");
			mkdirSync(cardB, { recursive: true });
			const imported = importChatZip(cardB, exported.data, "cards/CardB");
			assert.equal(imported.fileCount, 1);
			assert.ok(imported.chatId);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("strips card frontend blocks, <details> status panels, and --!> hidden comments for pure novel export", () => {
		const raw = [
			'<!--{"type":"character","name":"隐藏设定"}--!>',
			"<details><summary>【状态栏】</summary>👤 姓名: 林远\n💰 资产: 45两</details>",
			"<status_card>HP: 100 | 好感: 60</status_card>",
			"下了无名青山，天地陡然宽阔。",
			"```html\n<!DOCTYPE html><html><body><div>交互面板</div></body></html>\n```",
			"晚风拂过茶棚。",
		].join("\n\n");

		const blockRule = {
			name: "状态卡美化",
			source: String.raw`<status_card>[\s\S]*?<\/status_card>`,
			flags: "g",
			replace: `<div class="status-card">$&</div>`,
		};

		const cleaned = stripCardFrontendForExport(raw, {
			displayRules: [blockRule],
			macros: { charName: "苏婉", userName: "林远" },
		});
		assert.equal(cleaned.includes("隐藏设定"), false, "剥除 --!> 隐藏注释");
		assert.equal(cleaned.includes("45两"), false, "剥除 <details> 状态栏");
		assert.equal(cleaned.includes("HP: 100"), false, "按卡显示正则剥除前端块");
		assert.equal(cleaned.includes("交互面板"), false, "剥除围栏 HTML 面板");
		assert.ok(cleaned.includes("下了无名青山") && cleaned.includes("晚风拂过茶棚"), "纯净正文完整保留");

		const plain = markdownToPlainNovelText(cleaned);
		assert.equal(plain, "下了无名青山，天地陡然宽阔。\n\n晚风拂过茶棚。");
	});
});
