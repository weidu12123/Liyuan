import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { discoverControlCatalog } from "../server/inprocess-api.ts";
import { getUiLocale, setUiLocale } from "../src/i18n/index.ts";
import { seedBuiltinSkills } from "../src/paths.ts";
import { appendEntry, toggleEntry } from "../src/prompt-entries.ts";
import { modelVisibleSkillFiles, readStageSkill, scanSkillFiles } from "../src/stage/materials.ts";
import {
	deleteStageSkill,
	hasBuiltinSkillDefault,
	resetStageSkillToBuiltin,
	sanitizeSkillDir,
	saveStageSkill,
} from "../src/stage/skill-store.ts";

const mkcwd = () => mkdtempSync(join(tmpdir(), "liyuan-skillstore-"));

test("saveStageSkill：新建撞已有同名 skill 报错（不静默吞占）", () => {
	const cwd = mkcwd();
	try {
		saveStageSkill(cwd, { name: "静场", description: "x", resident: false, body: "y" });
		assert.throws(() => saveStageSkill(cwd, { name: "静场", description: "z", resident: false, body: "w" }), /已有同名/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("saveStageSkill：空名/空说明/空正文各自报错（说明为空点名理由）", () => {
	const cwd = mkcwd();
	try {
		assert.throws(() => saveStageSkill(cwd, { name: "  ", description: "d", resident: false, body: "b" }), /名称为空/);
		assert.throws(() => saveStageSkill(cwd, { name: "n", description: " ", resident: false, body: "b" }), /简要说明为空/);
		assert.throws(() => saveStageSkill(cwd, { name: "n", description: "d", resident: false, body: " " }), /正文为空/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("sanitizeSkillDir：拒绝路径穿越/隐藏/非法字符，放行中文", () => {
	assert.equal(sanitizeSkillDir("打斗"), "打斗");
	assert.equal(sanitizeSkillDir("a/b"), null);
	assert.equal(sanitizeSkillDir("..\\x"), null);
	assert.equal(sanitizeSkillDir(".hidden"), null);
	assert.equal(sanitizeSkillDir("na<me>"), null);
});

test("saveStageSkill：description 里的换行被压平（frontmatter 按行解析，换行会截断）", () => {
	const cwd = mkcwd();
	try {
		saveStageSkill(cwd, { name: "多行", description: "第一行\n第二行", resident: false, body: "正文" });
		const raw = readFileSync(join(cwd, "skills", "多行", "SKILL.md"), "utf8");
		const fm = raw.split("---")[1];
		assert.ok(!fm.includes("第二行\n") || fm.includes("第一行 第二行"), "description 单行化");
		assert.equal(scanSkillFiles(cwd)[0].description, "第一行 第二行");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("deleteStageSkill：删整目录；不存在报错；非 skill 目录不误删", () => {
	const cwd = mkcwd();
	try {
		saveStageSkill(cwd, { name: "删我", description: "d", resident: false, body: "b" });
		deleteStageSkill(cwd, "删我");
		assert.equal(scanSkillFiles(cwd).length, 0);
		assert.throws(() => deleteStageSkill(cwd, "删我"), /不存在/);
		mkdirSync(join(cwd, "skills", "非skill"), { recursive: true });
		writeFileSync(join(cwd, "skills", "非skill", "README.md"), "x");
		assert.throws(() => deleteStageSkill(cwd, "非skill"), /不存在/, "无 SKILL.md 的目录不认");
		assert.ok(existsSync(join(cwd, "skills", "非skill")), "非 skill 目录未被删");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("关掉的 skill：编辑器仍列出，送模那一侧整条消失", () => {
	const cwd = mkcwd();
	try {
		saveStageSkill(cwd, { name: "开着", description: "d", body: "b" });
		saveStageSkill(cwd, { name: "关掉", description: "d", body: "b", disabled: true });
		assert.deepEqual(
			scanSkillFiles(cwd)
				.map((s) => s.name)
				.sort(),
			["关掉", "开着"],
			"编辑器看得见全部（看不见就改不动）",
		);
		assert.deepEqual(modelVisibleSkillFiles(cwd).map((s) => s.name), ["开着"]);
		assert.equal(scanSkillFiles(cwd).find((s) => s.name === "关掉")?.disableModelInvocation, true);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("saveStageSkill：不点名 disabled 时沿用文件现值（改正文不会把用户关掉的开关打开）", () => {
	const cwd = mkcwd();
	try {
		saveStageSkill(cwd, { name: "静场", description: "d", body: "旧正文", disabled: true });
		// agent 的 stage_skill_write 只给 dir/name/description/body，压根不知道有这个键
		saveStageSkill(cwd, { dir: "静场", name: "静场", description: "d", body: "新正文" });
		const after = scanSkillFiles(cwd)[0];
		assert.equal(after.body, "新正文");
		assert.equal(after.disableModelInvocation, true, "开关没被顺手打开");
		// 点名 false 才开回来
		saveStageSkill(cwd, { dir: "静场", name: "静场", description: "d", body: "新正文", disabled: false });
		assert.equal(scanSkillFiles(cwd)[0].disableModelInvocation, undefined);
		assert.equal(modelVisibleSkillFiles(cwd).length, 1);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("saveStageSkill：支持 mode/guard 保活与显式清除，并支持 references 读写删与越界拦截", () => {
	const cwd = mkcwd();
	try {
		saveStageSkill(cwd, {
			name: "style-ref",
			description: "新章动笔前查阅参考范本",
			body: "主索引正文",
			mode: "authoring",
			guard: "new-story",
			references: {
				"references/dialogue.md": "第一段参考对白",
				"references/action.md": "第一段参考动作",
			},
		});

		// 修改正文时不传 mode/guard，原有 frontmatter 标记必须保留不被静默抹掉
		saveStageSkill(cwd, {
			dir: "style-ref",
			name: "style-ref",
			description: "新章动笔前查阅参考范本",
			body: "更新后的主索引正文",
		});
		const kept = scanSkillFiles(cwd, false, "agent").find((s) => s.name === "style-ref");
		assert.equal(kept?.mode, "authoring");
		assert.equal(kept?.guard, "new-story");
		assert.equal(kept?.body, "更新后的主索引正文");

		// readStageSkill 可正常读取写入的 references 文件
		const refPayload = JSON.parse(readStageSkill(cwd, "style-ref", "references/dialogue.md", 0, undefined, "agent")!);
		assert.equal(refPayload.content, "第一段参考对白");

		// 显式传 null 清除 guard/mode 与删除单个参考文件
		saveStageSkill(cwd, {
			dir: "style-ref",
			name: "style-ref",
			description: "新章动笔前查阅参考范本",
			body: "最终正文",
			mode: null,
			guard: null,
			references: {
				"references/action.md": null,
				"references/dialogue.md": "修订后的对白范本",
			},
		});
		const cleared = scanSkillFiles(cwd, false, "agent").find((s) => s.name === "style-ref");
		assert.equal(cleared?.mode, undefined);
		assert.equal(cleared?.guard, undefined);
		assert.equal(existsSync(join(cwd, "skills", "style-ref", "references", "action.md")), false);
		assert.equal(readFileSync(join(cwd, "skills", "style-ref", "references", "dialogue.md"), "utf8"), "修订后的对白范本");

		// 越界路径或试图经 references 覆盖 SKILL.md 必须拒绝
		assert.throws(
			() =>
				saveStageSkill(cwd, {
					dir: "style-ref",
					name: "style-ref",
					description: "d",
					body: "b",
					references: { "../escape.md": "x" },
				}),
			/非法/,
		);
		assert.throws(
			() =>
				saveStageSkill(cwd, {
					dir: "style-ref",
					name: "style-ref",
					description: "d",
					body: "b",
					references: { "SKILL.md": "x" },
				}),
			/非法/,
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("随仓内置全局手册 liyuan-guide 可整包播种、分册可读、不超 6000 字且与控制面目录一致", () => {
	const cwd = mkcwd();
	try {
		const seeded = seedBuiltinSkills(cwd, process.cwd());
		assert.ok(seeded.includes("liyuan-guide"));
		assert.ok(seeded.includes("card-authoring"));
		assert.ok(!seeded.includes("preset-authoring"), "旧 preset-authoring 技能已彻底移除");

		const agentSkills = modelVisibleSkillFiles(cwd, "agent");
		const guide = agentSkills.find((s) => s.name === "liyuan-guide");
		assert.ok(guide, "写作模式应可见 liyuan-guide");
		assert.equal(guide?.mode, "authoring");
		assert.ok(guide!.body.length < 6000, "liyuan-guide SKILL.md 应小于 6000 字截断红线");

		for (const refFile of [
			"references/skills-and-references.md",
			"references/novel-workflow.md",
			"references/workspace-and-runtime.md",
		]) {
			const res = readStageSkill(cwd, "liyuan-guide", refFile, 0, undefined, "agent");
			assert.ok(res, `应能通过 skill_read 读取 ${refFile}`);
			const parsed = JSON.parse(res!) as { content: string };
			assert.ok(parsed.content.length > 200 && parsed.content.length < 6000, `${refFile} 长度应在合理区间`);
		}

		// 验证关键机制在分册中都有明确记录，且旧 V2 card_project 已从 card-authoring 总册移除
		const refSkills = readFileSync(join(cwd, "skills", "liyuan-guide", "references", "skills-and-references.md"), "utf8");
		const refNovel = readFileSync(join(cwd, "skills", "liyuan-guide", "references", "novel-workflow.md"), "utf8");
		assert.ok(refSkills.includes("guard: new-story") && refSkills.includes("6,000") && refSkills.includes("/api/stage-skills"));
		assert.ok(refNovel.includes("novel-delay-guard") && refNovel.includes("novelDelayGuard") && refNovel.includes("memory/notes/"));

		const cardGuide = readFileSync(join(cwd, "skills", "card-authoring", "SKILL.md"), "utf8");
		assert.ok(cardGuide.includes("card_overview") && !cardGuide.includes("`card_project` 工具或") || cardGuide.includes("不再使用旧版"));
		assert.ok(cardGuide.includes("profile/*.md") && cardGuide.includes("card_check"));

		// 验证控制面目录中 /api/stage-skills 参数说明已修正为真实参数
		const stageSkillsCatalog = discoverControlCatalog("stage-skills", "skills");
		const postEntry = stageSkillsCatalog.find((e) => e.method === "POST");
		const delEntry = stageSkillsCatalog.find((e) => e.method === "DELETE");
		assert.ok(postEntry?.params?.includes('"guard?"') && postEntry.params.includes('"references?"') && !postEntry.params.includes('"dirName"'));
		assert.ok(delEntry?.params?.includes("dir=") && !delEntry.params.includes("dirName="));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("内置核心技能：rp-scene-analysis 与 scene-character-analysis 严格按 mode 隔离、不超 6000 字且已清理旧预设壳与冗余技能", async () => {
	const cwd = mkcwd();
	try {
		const { createBlankWorkspace } = await import("../src/workspace.ts");
		const seeded = seedBuiltinSkills(cwd, process.cwd());
		assert.ok(seeded.includes("rp-scene-analysis"), "应自动播种扮演推演核心技能 rp-scene-analysis");
		assert.ok(seeded.includes("scene-character-analysis"), "应自动播种写作推演核心技能 scene-character-analysis");
		for (const removed of [
			"prose-craft",
			"action-conflict",
			"group-choreography",
			"outline-and-beats",
			"chapter-hooks-pacing",
			"continuity-foreshadow",
			"three-pass-revision",
			"preset-authoring",
		]) {
			assert.ok(!seeded.includes(removed), `冗余旧技能 ${removed} 应已彻底移除`);
		}
		assert.equal(
			existsSync(join(process.cwd(), "assets", "builtin-presets")),
			false,
			"旧内置预设目录 assets/builtin-presets 应已彻底移除",
		);

		const ws = createBlankWorkspace(cwd, { name: "测试扮演卡", description: "测试", firstMes: "开场白。" });
		writeFileSync(
			join(cwd, "liyuan.config.json"),
			JSON.stringify({ workspace: ws.id, card: ws.id }),
			"utf8",
		);

		const rpSkills = modelVisibleSkillFiles(cwd, "roleplay");
		const agSkills = modelVisibleSkillFiles(cwd, "agent");

		const rpSkill = rpSkills.find((s) => s.name === "rp-scene-analysis");
		assert.ok(rpSkill, "扮演模式应可见 rp-scene-analysis");
		assert.equal(rpSkill?.scope, "global");
		assert.equal(rpSkill?.mode, "roleplay");
		assert.equal(rpSkill?.guard, "rp-beat");
		assert.ok(!agSkills.some((s) => s.name === "rp-scene-analysis"), "写作模式必须隔离 mode: roleplay 技能");
		assert.ok(!rpSkills.some((s) => s.name === "scene-character-analysis"), "扮演模式必须隔离 mode: authoring 技能");
		assert.ok(!rpSkills.some((s) => s.name === "liyuan-guide"), "扮演模式必须隔离 mode: authoring 技能");

		const rawJson = readStageSkill(cwd, "rp-scene-analysis", "SKILL.md", 0, undefined, "roleplay");
		assert.ok(rawJson, "扮演模式应可通过 readStageSkill 读取 SKILL.md");
		assert.ok(rawJson!.length < 6000, `rp-scene-analysis JSON 包装长度(${rawJson!.length})应小于 6000 字截断红线`);
		assert.equal(readStageSkill(cwd, "rp-scene-analysis", "SKILL.md", 0, undefined, "agent"), undefined, "写作模式不可读取 mode: roleplay 技能");

		const parsed = JSON.parse(rawJson!) as { content: string };
		assert.ok(parsed.content.includes("先做水下反推，锚定本拍客观前提与出场名单（不扮演"), "包含第 1 块：水下反推与客观前提（不含 user）");
		assert.ok(parsed.content.includes("正因为……所以此刻……") && parsed.content.includes("自圆其说"), "融入写作反推步骤与自洽合理化");
		assert.ok(parsed.content.includes("严禁超视距脑补"), "包含防超视距脑补停点约束");
		assert.ok(parsed.content.includes("因果心理分析") && parsed.content.includes("认知隔离墙"), "包含第 2 块：因果心理分析与认知隔离墙");
		assert.ok(parsed.content.includes("此时此刻的纯人物心理") && parsed.content.includes("心理冲动"), "包含第 3 块：纯人物心理（分清心理冲动与行为预写）");
		assert.ok(parsed.content.includes("红楼梦") && parsed.content.includes("倾城之恋"), "包含双经典名著三段式示范");
		assert.ok(parsed.content.includes("落盘与执笔红线"), "包含第 5 块：落盘与执笔红线");
		assert.ok(
			!parsed.content.includes("假设玩家") &&
				!parsed.content.includes("more-examples.md") &&
				!parsed.content.includes("严格控制在 250"),
			"已清除假定玩家输入模板、跨模式示范引用与字数教条",
		);

		// 扮演 user 版默认已随仓播种但处于 disable-model-invocation: true 关闭态，不影响默认可见清单，且模型不可读
		assert.ok(!rpSkills.some((s) => s.name === "rp-scene-analysis-user"), "默认关闭的扮演 user 版不进入默认可见清单");
		assert.equal(readStageSkill(cwd, "rp-scene-analysis-user", "SKILL.md", 0, undefined, "roleplay"), undefined, "关闭态下模型不可读取");
		const allRpScanned = scanSkillFiles(cwd, false, "roleplay");
		const rpUserSkill = allRpScanned.find((s) => s.name === "rp-scene-analysis-user");
		assert.ok(rpUserSkill, "编辑器全量扫描应可见 rp-scene-analysis-user");
		assert.equal(rpUserSkill?.mode, "roleplay");
		assert.equal(rpUserSkill?.guard, "rp-beat");
		assert.equal(rpUserSkill?.disableModelInvocation, true);
		// 开启后可被扮演模型读取，且包装长度 < 6000 字
		saveStageSkill(cwd, {
			dir: rpUserSkill!.dir,
			scope: "global",
			name: rpUserSkill!.name,
			description: rpUserSkill!.description,
			body: rpUserSkill!.body,
			disabled: false,
		});
		const rawUserJson = readStageSkill(cwd, "rp-scene-analysis-user", "SKILL.md", 0, undefined, "roleplay");
		assert.ok(rawUserJson && rawUserJson.length < 6000, `rp-scene-analysis-user JSON 包装长度(${rawUserJson?.length})应小于 6000 字截断红线`);
		assert.ok(rawUserJson!.includes("先做水下反推，锚定本拍客观前提与出场名单（含"), "扮演 user 版应包含水下反推并把 user 列入出场名单与心理推演");

		// 验证 skillReadTool 扮演守卫标签已清除旧「重拍」残渣，与写作客观对齐
		const { skillReadTool } = await import("../src/stage/tools.ts");
		const readTool = skillReadTool("zh", rpSkills.map((s) => ({ name: s.name, description: s.description, ...(s.guard ? { guard: s.guard } : {}) })));
		assert.ok(readTool.description.includes("[演前先读]") && !readTool.description.includes("[重拍演前先读]"), "扮演守卫标签应为客观 [演前先读]");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("节点 2 推演文档条目开关：readStageSkill 仅吐开启条目，且 resetStageSkillToBuiltin 恢复正文并保留启停状态", () => {
	const cwd = mkcwd();
	try {
		seedBuiltinSkills(cwd, process.cwd());
		assert.equal(hasBuiltinSkillDefault("rp-scene-analysis"), true);
		assert.equal(hasBuiltinSkillDefault("rp-scene-analysis-user"), true);
		assert.equal(hasBuiltinSkillDefault("scene-character-analysis"), true);
		assert.equal(hasBuiltinSkillDefault("not-a-builtin-skill"), false);

		// 1. 在 scene-character-analysis 内追加自定义条目并关闭「五、真原文双向示范...」
		const orig = scanSkillFiles(cwd, false, "agent").find((s) => s.name === "scene-character-analysis")!;
		let nextBody = appendEntry(orig.body, "六、悬疑暗线核对", "每章检查一次已埋伏笔。", { maxLevel: 2 })!;
		nextBody = toggleEntry(nextBody, "五、真原文双向示范（水下写前笔记 ↔ 水面成稿）", false, { maxLevel: 2 })!;
		saveStageSkill(cwd, {
			dir: orig.dir,
			scope: "global",
			name: orig.name,
			description: orig.description,
			body: nextBody,
		});

		const readJson = readStageSkill(cwd, "scene-character-analysis", "SKILL.md", 0, undefined, "agent");
		assert.ok(readJson, "应正常读取 scene-character-analysis");
		const parsed = JSON.parse(readJson!) as { content: string; total: number };
		assert.equal(parsed.total, parsed.content.length);
		assert.ok(parsed.content.includes("六、悬疑暗线核对") && parsed.content.includes("每章检查一次已埋伏笔"));
		assert.ok(!parsed.content.includes("借扇机带双敲"), "被关闭的「五、真原文双向示范」及其 ### 示范 1 不得送给模型");

		// 2. 开启默认关闭的 rp-scene-analysis-user 并篡改正文 → 调 resetStageSkillToBuiltin 后恢复默认正文且仍保持启用态
		const rpUser = scanSkillFiles(cwd, false, "roleplay").find((s) => s.name === "rp-scene-analysis-user")!;
		saveStageSkill(cwd, {
			dir: rpUser.dir,
			scope: "global",
			name: rpUser.name,
			description: rpUser.description,
			body: "# 被改乱的正文\n\n临时内容",
			disabled: false,
		});
		resetStageSkillToBuiltin(cwd, "rp-scene-analysis-user", "global");
		const restored = scanSkillFiles(cwd, false, "roleplay").find((s) => s.name === "rp-scene-analysis-user")!;
		assert.equal(restored.disableModelInvocation, undefined, "恢复默认应保留调用前的启用状态");
		assert.ok(restored.body.includes("先做水下反推，锚定本拍客观前提与出场名单（含"), "正文应已恢复为随仓正本");
		assert.ok(!restored.body.includes("被改乱的正文"));
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("内置技能中英文双语自动切换：未手改内置技能随 uiLanguage 切换（保留开关且 < 5500/6000 字），手改后锁定不覆盖", () => {
	const cwd = mkcwd();
	const prevLocale = getUiLocale();
	try {
		seedBuiltinSkills(cwd, process.cwd());
		// 活件目录 skills/<name>/ 仅留单文件 SKILL.md，不向用户目录扩散 SKILL.en.md
		assert.equal(existsSync(join(cwd, "skills", "rp-scene-analysis", "SKILL.en.md")), false);
		assert.equal(existsSync(join(cwd, "skills", "scene-character-analysis", "references", "more-examples.en.md")), true);

		// 切到英文界面：全部 5 份未手改内置技能自动投影英文 description 与正文，同时严格保留磁盘开关状态
		setUiLocale("en");
		const enAll = scanSkillFiles(cwd, false, "all");
		for (const name of ["rp-scene-analysis", "rp-scene-analysis-user", "scene-character-analysis", "liyuan-guide", "card-authoring"]) {
			const sk = enAll.find((s) => s.name === name);
			assert.ok(sk, `英文界面应扫描到内置技能 ${name}`);
			assert.ok(sk!.body.length <= 5500, `${name} 英文正本长度(${sk!.body.length})不得超过 5500 字符预算线`);
			assert.ok(!/[\u4e00-\u9fa5]/.test(sk!.description), `${name} 英文摘要不得残留中文`);
			assert.ok(!/[\u4e00-\u9fa5]/.test(sk!.body), `${name} 英文正文不得残留中文`);
		}
		const enRp = enAll.find((s) => s.name === "rp-scene-analysis")!;
		assert.equal(enRp.disableModelInvocation, undefined, "默认开启的扮演技能切英文后仍保持开启");
		const enRpUser = enAll.find((s) => s.name === "rp-scene-analysis-user")!;
		assert.equal(enRpUser.disableModelInvocation, true, "默认关闭的扮演 user 技能切英文后仍保持关闭");

		// 模型侧 readStageSkill 读取英文正文，JSON 包装严格 < 6000 字，且可正常读英文进阶分册
		const rpJson = readStageSkill(cwd, "rp-scene-analysis", "SKILL.md", 0, undefined, "roleplay")!;
		assert.ok(rpJson.length < 6000 && rpJson.includes("Pride and Prejudice") && rpJson.includes("Portrait of a Lady"));
		const agJson = readStageSkill(cwd, "scene-character-analysis", "SKILL.md", 0, undefined, "agent")!;
		assert.ok(agJson.length < 6000 && agJson.includes("Hills Like White Elephants") && agJson.includes("more-examples.en.md"));
		const refEn = readStageSkill(cwd, "scene-character-analysis", "references/more-examples.en.md", 0, undefined, "agent");
		assert.ok(refEn && refEn.includes("The Sopranos"));

		// 用户在英文界面手改保存后，切回中文绝不被自动覆盖
		saveStageSkill(cwd, {
			dir: enRp.dir,
			scope: "global",
			name: enRp.name,
			description: "Custom EN RP analysis",
			body: "# Custom EN RP Body\n\nKeep my own rules.",
		});
		setUiLocale("zh");
		const locked = scanSkillFiles(cwd, false, "roleplay").find((s) => s.name === "rp-scene-analysis")!;
		assert.equal(locked.description, "Custom EN RP analysis");
		assert.ok(locked.body.includes("Keep my own rules."), "手改过的技能切回中文不得覆盖");

		// 英文界面点击「恢复默认」：落盘英文正本，随后切回中文仍可双向对称自动投影回中文正本
		setUiLocale("en");
		resetStageSkillToBuiltin(cwd, "rp-scene-analysis", "global");
		assert.ok(readFileSync(join(cwd, "skills", "rp-scene-analysis", "SKILL.md"), "utf8").includes("Pre-Beat Psychological Deduction"));
		setUiLocale("zh");
		const backToZh = scanSkillFiles(cwd, false, "roleplay").find((s) => s.name === "rp-scene-analysis")!;
		assert.ok(backToZh.body.includes("演前心理推演"), "恢复为随仓英文正本后切回中文应自动对称切回中文正本");
	} finally {
		setUiLocale(prevLocale);
		rmSync(cwd, { recursive: true, force: true });
	}
});
