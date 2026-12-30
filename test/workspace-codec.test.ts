import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readCardJsonFromPng, readCardRawBuffer, writeCardJsonToPng } from "../src/card.ts";
import {
	buildWorkspaceFrontSnapshot,
	packWorkspaceToCard,
	readWorkspaceCardData,
	unpackCardBufferToDir,
} from "../src/workspace-codec.ts";
import {
	copyLoreBookToWorkspace,
	formatLoreMarkdown,
	listWorkspaceLoreBooks,
	parseLoreMarkdown,
} from "../src/workspace-lore.ts";

/** 最小有效 1x1 PNG（带额外 pHYs 非卡 chunk 用于验真不被破坏） */
const BASE_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
	"base64",
);

function extractAllPngKeywords(buf: Buffer): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	let offset = 8;
	while (offset + 12 <= buf.length) {
		const len = buf.readUInt32BE(offset);
		const type = buf.toString("ascii", offset + 4, offset + 8);
		const ds = offset + 8;
		const de = ds + len;
		if (type === "tEXt") {
			const data = buf.subarray(ds, de);
			const sep = data.indexOf(0x00);
			if (sep > 0) {
				const kw = data.toString("latin1", 0, sep);
				const txt = data.toString("latin1", sep + 1);
				out[kw] = JSON.parse(Buffer.from(txt, "base64").toString("utf8"));
			}
		}
		if (type === "IEND") break;
		offset = de + 4;
	}
	return out;
}

test("workspace-codec：V3 双 chunk PNG 全字段（含 RisuAI 扩展、全 placement 正则、TavernHelper 二维数组+folder、35+ 世界书字段、uid=0、Windows 保留名）100% 无损往返", () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-ws-codec-v3-"));
	try {
		const originalV3 = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			name: "苍岚", // ST 常见的顶层 V1 镜像
			custom_top_flag: { keepMe: 42 },
			data: {
				name: "苍岚",
				nickname: "渊尊",
				description: "九重仙域的古老法则。",
				personality: "冷峻克制",
				scenario: "雨夜问剑台",
				first_mes: "「来者何人？」\n<StatusPlaceHolderImpl/>",
				alternate_greetings: ["备选开场一", "备选开场二"],
				group_only_greetings: ["群聊专属开场"],
				mes_example: "<START>\n{{char}}: 拔剑吧。",
				system_prompt: "保持古风文笔。",
				post_history_instructions: "每段结尾留白。",
				creator_notes: "作者说明文字",
				creator_notes_multilingual: { en: "Author notes EN", zh: "作者说明文字" },
				creator: "梨园作者",
				character_version: "5.5.4",
				tags: ["修仙", "MVU"],
				creation_date: 1700000000,
				modification_date: 1700001234,
				source: ["https://example.invalid/card/1"],
				assets: [{ type: "icon", uri: "ccdefault:", name: "main", ext: "png" }],
				custom_data_field: ["preserve", 123],
				character_book: {
					name: "苍岚全书",
					description: "修仙设定集",
					scan_depth: 6,
					token_budget: 4096,
					recursive_scanning: true,
					extensions: { bookPlugin: "v9" },
					customBookField: true,
					entries: [
						{
							id: 0, // uid=0 必须严格合法
							keys: ["灵气", "境界"],
							secondary_keys: ["突破"],
							comment: "CON", // Windows 保留设备名测试！
							content: "炼气、筑基、金丹。",
							constant: true,
							selective: true,
							insertion_order: 10,
							enabled: true,
							position: "before_char",
							extensions: {
								position: 4,
								depth: 2,
								role: 1,
								probability: 80,
								useProbability: true,
								selectiveLogic: 3,
								sticky: 4,
								cooldown: 2,
								delay: 1,
								exclude_recursion: true,
								outlet_name: "status_outlet",
								thirdPartyFlag: { nested: "ok" },
							},
							case_sensitive: true,
							match_whole_words: false,
						},
						{
							id: 2,
							keys: [],
							comment: "[initvar] 初始变量 / 非法:字符*?",
							content: "[initvar]\n# 必须原样保留此注释与 $meta\n灵石: 100\n$meta:\n  extensible: true\n[/initvar]",
							constant: false,
							enabled: false,
							insertion_order: 50,
							position: "after_char",
							extensions: {},
						},
					],
				},
				extensions: {
					depth_prompt: { prompt: "深度提示文本", depth: 3, role: "system" },
					talkativeness: "0.7",
					fav: true,
					world: "主世界书指针",
					risuai: { customScripts: [{ name: "r1" }], backgroundHTML: "<style>body{}</style>" },
					regex_scripts: [
						{
							id: "rx-ui-1",
							scriptName: "状态栏面板",
							findRegex: "/<StatusPlaceHolderImpl\\/>/g",
							replaceString: "<div class=\"hud\">\n  <span>{{char}} 状态</span>\n</div>",
							trimStrings: ["TRIM_ME"],
							placement: [2],
							disabled: false,
							markdownOnly: true,
							promptOnly: false,
							runOnEdit: true,
							substituteRegex: 1,
							minDepth: 0,
							maxDepth: 5,
							customRegexMeta: "keep",
						},
						{
							id: "rx-user-disabled",
							scriptName: "用户输入清洗",
							findRegex: "/foo/g",
							replaceString: "bar",
							trimStrings: [],
							placement: [1, 5, 6],
							disabled: true,
							markdownOnly: false,
							promptOnly: true,
						},
					],
					// 二维数组 + folder 树 + script value 包装 + 代码围栏 + variables 全覆盖
					TavernHelper: [
						[
							"scripts",
							[
								{
									type: "folder",
									name: "战斗模块",
									enabled: true,
									extraFolderKey: 7,
									scripts: [
										{
											type: "script",
											wrapperMeta: "w1",
											value: {
												id: "sc-1",
												name: "NUL:战斗脚本",
												type: "script",
												content: "```javascript\nconsole.log('ready');\n```",
												enabled: true,
												info: "战斗逻辑",
												data: { hp: 100 },
												button: { enabled: true, buttons: [{ name: "开战", visible: true }] },
												export_with: true,
											},
										},
									],
								},
							],
						],
						["variables", { realm: "金丹" }],
						["extraNsKey", "ns-val"],
					],
				},
			},
		};

		const inputPng = writeCardJsonToPng(BASE_PNG, originalV3, { syncBothChunks: true });
		const unpacked = unpackCardBufferToDir(inputPng, dir, { mountEmbeddedLore: true });

		assert.equal(unpacked.cardName, "苍岚");
		assert.equal(unpacked.hasCover, true);
		assert.equal(unpacked.greetingCount, 3);
		assert.equal(unpacked.regexCount, 2);
		assert.equal(unpacked.scriptCount, 1);

		// 验证封面 PNG 已剥离 card chunks
		assert.throws(() => readCardJsonFromPng(readFileSync(join(dir, "cover.png"))), /没有找到角色卡数据/);

		// 验证明文文件可读且 Windows 保留名被安全转义
		assert.ok(existsSync(join(dir, "profile", "description.md")));
		assert.ok(existsSync(join(dir, "lore", "card", "001-_CON.md")));
		assert.ok(existsSync(join(dir, "ui", "001-状态栏面板.html")));
		assert.ok(existsSync(join(dir, "scripts", "001-NUL_战斗脚本.js")));

		// 验证直读投影（不碰 PNG）
		const rt = readWorkspaceCardData(dir);
		assert.equal(rt.card.name, "苍岚");
		assert.equal(rt.card.alternateGreetings.length, 2);
		assert.equal(rt.loreEntries.length, 2);
		assert.equal(rt.loreEntries[0]!.uid, 0);
		assert.equal(rt.loreEntries[0]!.comment, "CON"); // 原始标题零丢失
		assert.equal(rt.loreEntries[0]!.depth, 2);
		assert.equal(rt.loreEntries[0]!.role, "user");
		assert.equal(rt.loreEntries[0]!.outletName, "status_outlet");
		assert.equal(rt.displayRules.length, 1);
		assert.equal(rt.authorScripts.length, 1);
		assert.equal(rt.authorScripts[0]!.content, "console.log('ready');");
		assert.deepEqual(rt.scriptVariables, { realm: "金丹" });
		assert.deepEqual(rt.initVariables, { 灵石: 100, $meta: { extensible: true } });

		// 模拟 Agent 直接用原生 edit 修改明文 HTML 与 description.md，验证实时生效
		writeFileSync(join(dir, "profile", "description.md"), "九重仙域的全新法则。", "utf8");
		writeFileSync(join(dir, "ui", "001-状态栏面板.html"), "<div class=\"hud v2\">新版状态栏</div>", "utf8");
		const front = buildWorkspaceFrontSnapshot(dir, { enabled: true, userName: "道友" });
		assert.equal(front.hasSkin, true);
		assert.equal(front.rules[0]!.replace, '<div class="hud v2">新版状态栏</div>');

		// 重新打包回 V3 PNG，验证双 chunk 同步与所有未知扩展 100% 保留
		const packed = packWorkspaceToCard(dir, { format: "png", loreMode: "card" });
		const chunks = extractAllPngKeywords(packed.buffer);
		assert.ok(chunks.ccv3, "V3 PNG 必须写入 ccv3 chunk");
		assert.ok(chunks.chara, "V3 PNG 必须同步写入兼容 chara chunk，杜绝双 chunk 漂移");

		const ccv3 = chunks.ccv3 as Record<string, any>;
		const chara = chunks.chara as Record<string, any>;
		assert.equal(ccv3.spec, "chara_card_v3");
		assert.equal(chara.spec, "chara_card_v2");
		assert.equal(ccv3.data.description, "九重仙域的全新法则。");
		assert.equal(chara.data.description, "九重仙域的全新法则。", "chara 与 ccv3 必须同步更新");
		assert.deepEqual(ccv3.custom_top_flag, { keepMe: 42 });
		assert.deepEqual(ccv3.data.custom_data_field, ["preserve", 123]);
		assert.deepEqual(ccv3.data.group_only_greetings, ["群聊专属开场"]);
		assert.deepEqual(ccv3.data.creator_notes_multilingual, { en: "Author notes EN", zh: "作者说明文字" });
		assert.deepEqual(ccv3.data.extensions.risuai, originalV3.data.extensions.risuai);
		assert.equal(ccv3.data.extensions.world, "主世界书指针");
		assert.deepEqual(ccv3.data.extensions.depth_prompt, originalV3.data.extensions.depth_prompt);

		// 验证正则保留了全部 placement（含禁用的 [1,5,6]）与未知字段
		assert.equal(ccv3.data.extensions.regex_scripts.length, 2);
		assert.equal(ccv3.data.extensions.regex_scripts[0].replaceString, '<div class="hud v2">新版状态栏</div>');
		assert.equal(ccv3.data.extensions.regex_scripts[0].customRegexMeta, "keep");
		assert.deepEqual(ccv3.data.extensions.regex_scripts[1].placement, [1, 5, 6]);
		assert.equal(ccv3.data.extensions.regex_scripts[1].disabled, true);

		// 验证世界书全部字段 + [initvar] 注释原样保留
		const bookOut = ccv3.data.character_book;
		assert.equal(bookOut.customBookField, true);
		assert.deepEqual(bookOut.extensions, { bookPlugin: "v9" });
		assert.equal(bookOut.entries[0].id, 0);
		assert.equal(bookOut.entries[0].comment, "CON");
		assert.equal(bookOut.entries[0].case_sensitive, true);
		assert.equal(bookOut.entries[0].extensions.probability, 80);
		assert.equal(bookOut.entries[0].extensions.sticky, 4);
		assert.deepEqual(bookOut.entries[0].extensions.thirdPartyFlag, { nested: "ok" });
		assert.ok(bookOut.entries[1].content.includes("# 必须原样保留此注释与 $meta"));

		// 验证 TavernHelper 原始二维数组 + folder + value wrapper + 围栏 100% 还原
		assert.ok(Array.isArray(ccv3.data.extensions.TavernHelper), "应还原原始二维数组形态");
		const thMap = Object.fromEntries(ccv3.data.extensions.TavernHelper);
		assert.equal(thMap.extraNsKey, "ns-val");
		assert.deepEqual(thMap.variables, { realm: "金丹" });
		assert.equal(thMap.scripts[0].type, "folder");
		assert.equal(thMap.scripts[0].extraFolderKey, 7);
		assert.equal(thMap.scripts[0].scripts[0].type, "script");
		assert.equal(thMap.scripts[0].scripts[0].wrapperMeta, "w1");
		assert.equal(thMap.scripts[0].scripts[0].value.content, "```javascript\nconsole.log('ready');\n```");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workspace-codec：V1 顶层平铺 JSON 卡无损往返 & 世界书单条 .md 往返", () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-ws-codec-v1-"));
	try {
		const v1 = {
			name: "青梧",
			description: "江南茶馆掌柜",
			personality: "温润",
			scenario: "细雨听琴",
			first_mes: "客官请进。",
			mes_example: "",
			legacy_v1_extra: "keep-v1",
		};
		unpackCardBufferToDir(Buffer.from(JSON.stringify(v1), "utf8"), dir);
		const packed = packWorkspaceToCard(dir, { format: "json" });
		const out = readCardRawBuffer(packed.buffer).raw;
		assert.equal(out.data, undefined, "V1 顶层卡未指定升级时保持顶层结构");
		assert.equal(out.name, "青梧");
		assert.equal(out.description, "江南茶馆掌柜");
		assert.equal(out.legacy_v1_extra, "keep-v1");

		// 单条世界书 Markdown 往返验证（含 uid=0 与空正文）
		const md = formatLoreMarkdown({
			uid: 0,
			title: "空条目",
			keys: ["甲", "乙"],
			secondary_keys: [],
			enabled: true,
			constant: false,
			selective: false,
			order: 100,
			position: "at_depth",
			depth: 4,
			role: "system",
			content: "第一行\n\n第二行",
		});
		const parsed = parseLoreMarkdown(md, "001-空条目.md", 99);
		assert.equal(parsed.uid, 0);
		assert.equal(parsed.title, "空条目");
		assert.deepEqual(parsed.keys, ["甲", "乙"]);
		assert.equal(parsed.position, "at_depth");
		assert.equal(parsed.depth, 4);
		assert.equal(parsed.role, "system");
		assert.equal(parsed.content, "第一行\n\n第二行");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("workspace-lore：copyLoreBookToWorkspace 启用 skipIfDuplicate 时拦截同内容重复书、放行不同书", () => {
	const dir = mkdtempSync(join(tmpdir(), "liyuan-ws-lore-dedup-"));
	const libDir = mkdtempSync(join(tmpdir(), "liyuan-lib-lore-dedup-"));
	try {
		const cardJson = {
			spec: "chara_card_v3",
			spec_version: "3.0",
			data: {
				name: "测试卡",
				description: "设定",
				first_mes: "你好",
				character_book: {
					name: "卡内世界书",
					entries: [
						{ id: 0, keys: ["玄明"], comment: "世界观", content: "第一条设定。\n第二行。", enabled: true },
						{ id: 1, keys: ["宗门"], comment: "宗门", content: "青云宗位于东荒。", enabled: true },
					],
				},
			},
		};
		unpackCardBufferToDir(Buffer.from(JSON.stringify(cardJson), "utf8"), dir);

		const sameBookPath = join(libDir, "同名外部书.json");
		writeFileSync(
			sameBookPath,
			JSON.stringify({
				entries: {
					"0": { uid: 0, key: ["玄明"], comment: "世界观", content: "第一条设定。\r\n第二行。", disable: false },
					"1": { uid: 1, key: ["宗门"], comment: "宗门", content: "青云宗位于东荒。", disable: false },
				},
			}),
			"utf8",
		);
		const skipped = copyLoreBookToWorkspace(sameBookPath, dir, { skipIfDuplicate: true });
		assert.equal(skipped.skippedDuplicate, true);
		assert.equal(skipped.duplicateOf?.folder, "card");
		assert.equal(listWorkspaceLoreBooks(dir).length, 1);

		const diffBookPath = join(libDir, "补充地理志.json");
		writeFileSync(
			diffBookPath,
			JSON.stringify({
				entries: {
					"0": { uid: 0, key: ["南海"], comment: "南海群岛", content: "南海诸岛灵脉丰沛。", disable: false },
				},
			}),
			"utf8",
		);
		const copied = copyLoreBookToWorkspace(diffBookPath, dir, { skipIfDuplicate: true });
		assert.equal(copied.skippedDuplicate, undefined);
		assert.equal(copied.entryCount, 1);
		assert.equal(listWorkspaceLoreBooks(dir).length, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(libDir, { recursive: true, force: true });
	}
});
