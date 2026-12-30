import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { unpackCardBufferToDir } from "../src/workspace-codec.ts";
import { traceCardFrontPipeline } from "../src/card-preview-pipeline.ts";
import { buildCardPreviewRequest, buildWorkspacePreview, CardPreviewHub, summarizeCardPreview } from "../server/card-preview.ts";
import { sanitizePreviewCss, sanitizePreviewHtmlString } from "../web/src/capturePreview.ts";

function createTestWorkspace(t: TestContext, raw: Record<string, unknown>) {
	const cwd = mkdtempSync(join(tmpdir(), "liyuan-preview-v2-"));
	const wsDir = join(cwd, "cards", "p");
	mkdirSync(wsDir, { recursive: true });
	unpackCardBufferToDir(Buffer.from(JSON.stringify(raw), "utf8"), wsDir);
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	return { cwd, wsDir };
}

test("buildWorkspacePreview 从 V3 工作区直接预览卡自身显示正则（不再读取酒馆预设正则）", (t) => {
	const { wsDir } = createTestWorkspace(t, {
		spec: "chara_card_v3",
		spec_version: "3.0",
		data: {
			name: "芙蕾雅",
			first_mes: "你好 {{user}}。<StatusPlaceHolderImpl/>",
			extensions: {
				regex_scripts: [
					{
						id: "c1",
						scriptName: "卡状态栏",
						findRegex: "<StatusPlaceHolderImpl/>",
						replaceString: "<div class='hud'>HP: 100</div>",
						placement: [2],
						markdownOnly: true,
						disabled: false,
					},
				],
			},
		},
	});
	const preview = buildWorkspacePreview(wsDir, "旅人");
	assert.equal(preview.front.rules.length, 1);
	assert.equal(preview.front.rules[0]!.origin, "card");

	const trace = traceCardFrontPipeline(preview.greetings[0]!, preview.front, 0);
	assert.equal(trace.macrosReplaced, 1);
	assert.equal(trace.rulesMatched.length, 1);
	assert.equal(trace.rulesMatched[0]!.source, "card");
	assert.equal(trace.htmlDetected, true);
	assert.deepEqual(trace.residualPlaceholders, []);
});

test("假绿灯消灭：零 JS 错误但存在横向溢出、纵向裁切、坏图、残留占位符或交互失败时 ok 必为 false", (t) => {
	const { wsDir } = createTestWorkspace(t, {
		spec: "chara_card_v3",
		spec_version: "3.0",
		data: {
			name: "故障测试卡",
			first_mes: "正文开始<StatusPlaceHolderImpl/>",
			extensions: {
				regex_scripts: [
					{
						id: "bad-depth",
						scriptName: "深层限定规则",
						findRegex: "<StatusPlaceHolderImpl/>",
						replaceString: "<div>HUD</div>",
						placement: [2],
						markdownOnly: true,
						minDepth: 2,
						disabled: false,
					},
				],
			},
		},
	});
	const preview = buildWorkspacePreview(wsDir, "导演");
	// 1. 规则因 minDepth=2 在最新消息 depth=0 被跳过 → 残留 <StatusPlaceHolderImpl/> 必须阻断 ok
	const req1 = buildCardPreviewRequest("p-1", preview, { source: "greeting", greeting: 0 });
	assert.deepEqual(req1.pipeline.rulesSkippedByDepth, ["深层限定规则"]);
	assert.ok(req1.pipeline.residualPlaceholders.includes("<StatusPlaceHolderImpl/>"));

	const res1 = summarizeCardPreview(req1, {
		id: "p-1",
		ready: true,
		themeUsed: "dark",
		viewportWidth: 640,
		events: [
			{
				level: "dom",
				source: "消息 1",
				message: JSON.stringify({
					text: "状态栏",
					textLength: 3,
					elements: 12,
					images: 1,
					brokenImages: 1,
					width: 640,
					height: 200,
					scrollWidth: 820,
					scrollHeight: 460,
					horizontalOverflowPx: 180,
					verticalClipPx: 260,
					overflowSelectors: ["table.stats(+180px)"],
					isProgramApp: false,
				}),
			},
			{
				level: "interaction",
				source: "消息 1",
				message: JSON.stringify({ step: 1, action: "click .missing-tab", ok: false, detail: "未找到匹配元素" }),
			},
		],
		screenshot: {
			data: "AAAA",
			mimeType: "image/png",
			width: 640,
			height: 200,
		},
	});

	assert.equal(res1.ok, false, "即使 errors 为空，硬布局问题和残留占位符必须把 ok 拉成 false");
	assert.equal(res1.errors.length, 0);
	assert.ok(res1.blockingIssues.some((x) => x.includes("StatusPlaceHolderImpl")));
	assert.ok(res1.blockingIssues.some((x) => x.includes("横向溢出 180px")));
	assert.ok(res1.blockingIssues.some((x) => x.includes("纵向裁切 260px")));
	assert.ok(res1.blockingIssues.some((x) => x.includes("brokenImages=1")));
	assert.ok(res1.blockingIssues.some((x) => x.includes("交互第 1 步失败")));
	assert.equal(res1.screenshot.captured, true);
	assert.equal(res1.screenshotImage?.data, "AAAA");
});

test("buildCardPreviewRequest source='auto' 优先使用真实最新消息与实时变量", (t) => {
	const { wsDir } = createTestWorkspace(t, {
		spec: "chara_card_v3",
		spec_version: "3.0",
		data: { name: "实时卡", first_mes: "静态开场白" },
	});
	const preview = buildWorkspacePreview(wsDir, "导演");
	const req = buildCardPreviewRequest("p-live", preview, { theme: "dark", viewportWidth: 390 }, {
		message: "第三轮实时剧情正文",
		variables: { 好感度: 88 },
	});
	assert.equal(req.sourceUsed, "latest");
	assert.equal(req.message, "第三轮实时剧情正文");
	assert.deepEqual(req.variables, { 好感度: 88 });
	assert.equal(req.theme, "dark");
	assert.equal(req.viewportWidth, 390);
});

test("离线无浏览器兜底：CardPreviewHub 立即返回静态管线追踪且 visualVerified=false, ok=false", async (t) => {
	const { wsDir } = createTestWorkspace(t, {
		spec: "chara_card_v3",
		spec_version: "3.0",
		data: { name: "离线卡", first_mes: "你好 {{user}}" },
	});
	const preview = buildWorkspacePreview(wsDir, "导演");
	const req = buildCardPreviewRequest("p-off", preview, {});
	const hub = new CardPreviewHub(() => 0);
	const res = await hub.run(req);
	assert.equal(res.visualVerified, false);
	assert.equal(res.ok, false);
	assert.equal(res.pipeline.macrosReplaced, 1);
	assert.match(res.note ?? "", /没有已连接的浏览器页面/);
});

test("零 XSS 快照净化：彻底剥离 <script> / <iframe> / on* 事件 / javascript: 协议与危险 CSS", () => {
	const malicious = [
		`<div class="hud" onclick="alert(1)" onmouseover='evil()'>`,
		`  <script>window.__pwn = 1;</script>`,
		`  <img src="x" onerror="fetch('/api/card')">`,
		`  <a href="javascript:alert(2)">点我</a>`,
		`  <iframe src="https://evil.test"></iframe>`,
		`  <meta http-equiv="refresh" content="0;url=http://evil.test">`,
		`  <span>安全正文</span>`,
		`</div>`,
	].join("\n");
	const cleaned = sanitizePreviewHtmlString(malicious);
	assert.ok(!/<script/i.test(cleaned));
	assert.ok(!/<iframe/i.test(cleaned));
	assert.ok(!/http-equiv/i.test(cleaned));
	assert.ok(!/\bonclick\s*=/i.test(cleaned));
	assert.ok(!/\bonerror\s*=/i.test(cleaned));
	assert.ok(!/\bonmouseover\s*=/i.test(cleaned));
	assert.ok(!/javascript:/i.test(cleaned));
	assert.ok(cleaned.includes("安全正文"));

	const cleanCss = sanitizePreviewCss(`@import url("https://evil.test/a.css"); .a{ width: expression(alert(1)); background: url(javascript:x); } </style><script>x()</script>`);
	assert.ok(!/@import/i.test(cleanCss));
	assert.ok(!/expression\s*\(/i.test(cleanCss));
	assert.ok(!/javascript:/i.test(cleanCss));
	assert.ok(!/<\/style/i.test(cleanCss));
});
