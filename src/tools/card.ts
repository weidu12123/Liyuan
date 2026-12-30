/**
 * V3 角色卡工作区工具：
 * 在明文工作区架构下，卡内所有字段/世界书/前端/脚本均通过原生文件工具直接读写；
 * 本模块仅保留原生文件工具无法替代的诊断、验收与建卡能力：
 * - card_overview（一页结构雷达图、渲染链路与写卡手册）
 * - card_check（跨文件静态语法与结构体检）
 * - card_preview（真实浏览器环境对齐渲染、几何体检与视觉截图）
 * - card_create（创建规范新工作区）
 * - card_list（列出卡库）
 */

import { getUiLocale, t } from "../i18n/index.ts";
import { errText, strArg, type ToolResult, type ToolSpec } from "./registry.ts";

/** 卡库一项（列举用） */
interface CardLibItemLike {
	path: string;
	name: string;
	tags?: string[];
	fav?: boolean;
}

export interface CardDeps {
	/** V3 工作区诊断与预览路由（overview / check / preview） */
	project?: (args: Record<string, unknown>) => Promise<unknown>;
	/** 创建新角色工作区；同名拒写。返回 (name, path) 或 null=同名已存在 */
	createCard?: (input: {
		name: string;
		description?: string;
		personality?: string;
		scenario?: string;
		firstMes: string;
		mesExample?: string;
		alternateGreetings?: string[];
	}) => { name: string; path: string } | null;
	/** 卡库列表 + 当前路径 */
	listCards?: () => { cards: CardLibItemLike[]; current: string };
}

function unavailableResult(): ToolResult {
	return {
		text: getUiLocale() === "en" ? "Card workspace service is not supported in this environment." : "本环境不支持角色卡工作区诊断服务。",
		isError: true,
	};
}

/** 1. card_overview：一页看清全工作区结构、前端渲染链路图与按需手册 */
const cardOverview: ToolSpec<CardDeps> = {
	name: "card_overview",
	domain: "card",
	mode: "read",
	surfaces: ["authoring"],
	label: "角色卡全貌",
	description: () =>
		getUiLocale() === "en"
			? "Inspect the full architecture of the current character workspace in one compact view: real file paths (`profile/`, `greetings/`, `lore/`, `ui/`, `scripts/`, `panels/`), frontend rendering graph (preset + card display regexes, HTML templates, scripts, MVU variables), and static check summary. Pass `guide` to read the built-in authoring handbook (`index` or `references/<name>.md`). Call this first before editing workspace files with read/edit/write."
			: "一页看清当前角色卡工作区全貌：真实文件路径（`profile/`、`greetings/`、`lore/`、`ui/`、`scripts/`、`panels/`）、前端渲染链路图（预设+卡内显示正则、HTML 模板、脚本与 MVU 变量绑定）及静态体检摘要。传 `guide` 可按需读写卡手册（`index` 或 `references/<名>.md`）。诊断或改卡前先调本工具。",
	parameters: () => {
		const en = getUiLocale() === "en";
		return {
			type: "object",
			properties: {
				section: {
					type: "string",
					description: en
						? "Optional section ID to filter overview focus"
						: "可选板块 ID（聚焦查看某一板块）",
				},
				guide: {
					type: "string",
					description: en
						? "Optional handbook path: 'index' for main guide, or 'references/<name>.md'"
						: "可选：读写卡手册（'index' 读总册，或 'references/<名>.md' 读分册）",
				},
			},
			required: [],
		};
	},
	async run(args, deps): Promise<ToolResult> {
		if (!deps.project) return unavailableResult();
		try {
			const res = await deps.project({ action: "overview", ...args });
			const label = strArg(args, "guide")
				? t("读卡手册 · {file}", { file: strArg(args, "guide") })
				: strArg(args, "section")
					? t("卡全貌 · {section}", { section: strArg(args, "section") })
					: t("卡全貌");
			return { text: JSON.stringify(res, null, 2), details: res, activity: label };
		} catch (err) {
			return { text: errText(err), isError: true };
		}
	},
};

/** 2. card_check：对 V3 明文工作区（card.json / lore/*.md / ui/*.html & rules.json / scripts/*.js）做零副作用静态语法与结构体检 */
const cardCheck: ToolSpec<CardDeps> = {
	name: "card_check",
	domain: "card",
	mode: "read",
	surfaces: ["authoring"],
	label: "卡静态体检",
	description: () =>
		getUiLocale() === "en"
			? "Run static syntax and structure checks across the current workspace card files (card.json, lore/**/*.md YAML frontmatter, ui/rules.json regex compilation, ui/*.html tags & inline <script>, scripts/*.js syntax)."
			: "对当前角色卡工作区全部明文文件做零副作用静态体检（card.json 结构、lore/**/*.md Frontmatter、ui/rules.json 正则编译、ui/*.html 标签与内联 <script>、scripts/*.js 语法）。",
	parameters: () => ({ type: "object", properties: {}, required: [] }),
	async run(_args, deps): Promise<ToolResult> {
		if (!deps.project) return unavailableResult();
		try {
			const res = (await deps.project({ action: "check" })) as { ok?: boolean; errors?: unknown[] };
			const errCnt = Array.isArray(res?.errors) ? res.errors.length : 0;
			return {
				text: JSON.stringify(res, null, 2),
				details: res,
				activity: res?.ok === true ? t("卡体检 · 通过") : t("卡体检 · {n} 项问题", { n: errCnt }),
			};
		} catch (err) {
			return { text: errText(err), isError: true };
		}
	},
};

/** 3. card_preview：真环境对齐渲染 + 正则管线追踪 + 几何硬体检 + 交互探针 + 真视觉 PNG 截图 */
const cardPreview: ToolSpec<CardDeps> = {
	name: "card_preview",
	domain: "card",
	mode: "read",
	surfaces: ["authoring"],
	label: "预览与视觉验收",
	description: () =>
		getUiLocale() === "en"
			? "Render the current workspace card (including active preset display regexes) inside the user's browser with real theme, chat bubble width, and live/initial variables. Returns regex pipeline match trace, JS/CSS errors, layout geometry audit, optional interaction results, and an actual rendered screenshot image for visual inspection. If running in headless CLI mode with no browser open, ok=false is expected and only static regex/pipeline diagnostics are returned—do not loop retrying for a browser screenshot."
			: "在用户浏览器里用真实环境（含当前预设正则、当前昼夜主题、正式气泡宽度与实时/初始变量）渲染当前工作区角色卡，返回正则命中管线追踪、JS/资源错误、布局几何体检、可选交互点击结果，以及真实渲染画面截图供你直接看图验收。注意：若当前运行在无浏览器终端（CLI）模式，返回 `ok: false` 属无头静态校验正常回退，直接依据返回的静态诊断判断即可，切勿循环重试等待浏览器截图。",
	parameters: () => {
		const en = getUiLocale() === "en";
		return {
			type: "object",
			properties: {
				source: {
					type: "string",
					enum: ["auto", "latest", "greeting", "custom"],
					description: en
						? "Message source (default 'auto': prefers latest real session message + live worldState if available, else greeting 0)"
						: "渲染消息来源（默认 'auto'：优先取当前会话最新真实消息+实时世界状态，无正文则用第 0 条开场白）",
				},
				message: { type: "string", description: en ? "Custom message text to render (implies source='custom')" : "自定义要渲染的消息正文" },
				greeting: { type: "number", description: en ? "Greeting index to render (0 = first_mes)" : "要渲染的开场白序号（0 = 默认开场）" },
				variables: { type: "object", description: en ? "Optional test stat_data variables override" : "可选：覆盖测试变量" },
				theme: {
					type: "string",
					enum: ["current", "light", "dark"],
					description: en ? "Theme to render under (default 'current')" : "渲染明暗主题（默认 'current' 跟随用户当前主题，可显式测 'dark'/'light'）",
				},
				viewportWidth: { type: "number", description: en ? "Optional viewport width in px (320-1440; defaults to live chat bubble width, e.g. 390 for mobile)" : "可选渲染宽度 px（320-1440；默认跟随正式气泡宽度，传 390 可测手机端）" },
				wait: { type: "number", description: en ? "Observation delay after ready in ms (500-15000, default 2500)" : "页面就绪后观察毫秒数（500-15000，默认 2500）" },
				interactions: {
					type: "array",
					description: en ? "Optional DOM interactions to test inside preview frames before final audit/screenshot" : "可选：体检拍图前在帧内按序执行的交互动作（测 Tab 切换/展开/按钮）",
					items: {
						type: "object",
						properties: {
							click: { type: "string", description: en ? "CSS selector to click" : "要点击的 CSS 选择器" },
							fill: {
								type: "object",
								properties: {
									selector: { type: "string" },
									value: { type: "string" },
								},
								required: ["selector", "value"],
							},
							waitMs: { type: "number", description: en ? "Wait after action in ms (default 350, max 3000)" : "动作后等待 ms（默认 350，上限 3000）" },
						},
					},
				},
				capture: { type: "boolean", description: en ? "Capture and attach rendered screenshot image (default true)" : "是否拍图附在回执里供视觉验收（默认 true）" },
			},
			required: [],
		};
	},
	async run(args, deps): Promise<ToolResult> {
		if (!deps.project) return unavailableResult();
		try {
			const raw = (await deps.project({ action: "preview", ...args })) as Record<string, unknown> & {
				screenshotImage?: { data: string; mimeType: string };
				ok?: boolean;
				errors?: string[];
				blockingIssues?: string[];
			};
			const { screenshotImage, ...publicResult } = raw && typeof raw === "object" ? raw : { raw };
			const images =
				screenshotImage && typeof screenshotImage.data === "string" && screenshotImage.data.length > 0
					? [{ data: screenshotImage.data, mimeType: screenshotImage.mimeType || "image/png" }]
					: undefined;
			const errCnt = (Array.isArray(raw?.errors) ? raw.errors.length : 0) + (Array.isArray(raw?.blockingIssues) ? raw.blockingIssues.length : 0);
			const activity =
				raw?.ok === true
					? images
						? t("卡预览 · 通过（已附图）")
						: t("卡预览 · 通过")
					: errCnt > 0
						? t("卡预览 · 发现 {n} 项问题", { n: errCnt })
						: t("卡预览");
			return {
				text: JSON.stringify(publicResult, null, 2),
				details: publicResult,
				...(images ? { images } : {}),
				activity,
			};
		} catch (err) {
			return { text: errText(err), isError: true };
		}
	},
};

/** 4. card_create：创建新角色工作区（同名拒写） */
const cardCreate: ToolSpec<CardDeps> = {
	name: "card_create",
	domain: "card",
	mode: "write",
	surfaces: ["authoring"],
	label: "创建角色卡",
	description: () =>
		getUiLocale() === "en"
			? "Create a new character workspace. Refuses to overwrite an existing one with the same name. Fill all fields in the story's language. Does **not** automatically switch to the new workspace."
			: "创建一个新角色卡工作区。同名已存在时拒写。用于用户要求做新卡时。参数全部用剧情原语言填写。创建后**不会自动切换**。",
	parameters: () => {
		const en = getUiLocale() === "en";
		return {
			type: "object",
			properties: {
				name: { type: "string", description: en ? "Card name (any language)" : "卡名（不限语言）" },
				description: { type: "string", description: en ? "Appearance / background description" : "外貌/背景描述" },
				personality: { type: "string", description: en ? "Personality traits" : "性格特征" },
				scenario: { type: "string", description: en ? "Current scenario / setting" : "当前场景/处境" },
				first_mes: { type: "string", description: en ? "Opening greeting (required, first message of a new session)" : "开场白（必填，新会话的首条消息）" },
				mes_example: { type: "string", description: en ? "Dialogue examples demonstrating speech style" : "对话范例（展示说话风格）" },
				alternate_greetings: {
					type: "array",
					items: { type: "string" },
					description: en ? "Alternate greetings (first_mes does not need to be repeated here)" : "备选开场白（多条，第一条即 first_mes 可不重复填）",
				},
			},
			required: ["name", "first_mes"],
		};
	},
	async run(args, deps): Promise<ToolResult> {
		const en = getUiLocale() === "en";
		if (!deps.createCard) return { text: en ? "Creating character cards is not supported in this environment." : "本环境不支持创建角色卡。" };

		const name = strArg(args, "name");
		if (!name) return { text: en ? "Missing required parameter: name." : "缺少 name 参数（卡名 / 文件名）。" };

		const firstMes = strArg(args, "first_mes");
		if (!firstMes) return { text: en ? "Missing required parameter: first_mes (opening greeting)." : "缺少 first_mes 参数（开场白，新会话首条消息）。" };

		const alternates = Array.isArray(args.alternate_greetings)
			? args.alternate_greetings.filter((g): g is string => typeof g === "string" && g.trim().length > 0).map((g) => g.trim())
			: [];

		let r: { name: string; path: string } | null;
		try {
			r = deps.createCard({
				name,
				...(strArg(args, "description") ? { description: strArg(args, "description") } : {}),
				...(strArg(args, "personality") ? { personality: strArg(args, "personality") } : {}),
				...(strArg(args, "scenario") ? { scenario: strArg(args, "scenario") } : {}),
				firstMes,
				...(strArg(args, "mes_example") ? { mesExample: strArg(args, "mes_example") } : {}),
				...(alternates.length ? { alternateGreetings: alternates } : {}),
			});
		} catch (err) {
			return { text: en ? `Failed to create character card: ${errText(err)}` : `创建角色卡失败：${errText(err)}` };
		}
		if (!r) {
			return {
				text: en
					? `Character card "${name}" already exists (overwrite refused); please choose another name.`
					: `角色卡「${name}」已存在（同名卡拒写），请换一个名字。`,
			};
		}

		return {
			text: en
				? `Created character workspace "${r.name}" (${r.path}). Did not switch to it automatically.`
				: `已创建角色卡工作区「${r.name}」（${r.path}）。不会自动切换。`,
			activity: t("创建角色卡「{name}」", { name: r.name }),
			details: { name: r.name, path: r.path },
		};
	},
};

/** 5. card_list：列出卡库 */
const cardList: ToolSpec<CardDeps> = {
	name: "card_list",
	domain: "card",
	mode: "read",
	surfaces: ["authoring"],
	label: "列出卡库",
	description: () =>
		getUiLocale() === "en"
			? "List all character cards in the library (name/tags/path) and mark which one is currently loaded."
			: "列出卡库里的全部角色卡（卡名/标签/路径）并标出当前装载的是哪张。用于换卡前取路径、或答「我有哪些卡」。",
	parameters: () => ({
		type: "object",
		properties: {
			keyword: {
				type: "string",
				description: getUiLocale() === "en"
					? "Only list cards whose name or tags contain this string (omit for all)"
					: "只列卡名或标签含此字样的（缺省列全部）",
			},
		},
		required: [],
	}),
	async run(args, deps): Promise<ToolResult> {
		const en = getUiLocale() === "en";
		if (!deps.listCards) return { text: en ? "Listing the card library is not supported in this environment." : "本环境不支持列举卡库。" };

		let lib: { cards: CardLibItemLike[]; current: string };
		try {
			lib = deps.listCards();
		} catch (err) {
			return { text: en ? `Failed to list cards: ${errText(err)}` : `列举卡库失败：${errText(err)}` };
		}
		const kw = strArg(args, "keyword").toLowerCase();
		const list = kw
			? lib.cards.filter(
					(c) => c.name.toLowerCase().includes(kw) || (c.tags ?? []).some((t) => t.toLowerCase().includes(kw)),
				)
			: lib.cards;
		if (list.length === 0) {
			return {
				text: en
					? kw
						? `${lib.cards.length} card(s) in library; none matched "${kw}".`
						: "The card library is empty."
					: kw
						? `卡库共 ${lib.cards.length} 张，无匹配「${kw}」的卡。`
						: "卡库是空的。",
				activity: t("列卡库 · {n} 张", { n: 0 }),
			};
		}
		const lines = list.map((c) => {
			const marks = [
				c.path === lib.current ? (en ? "**current**" : "**当前**") : "",
				c.fav ? (en ? "favorite" : "收藏") : "",
			]
				.filter(Boolean)
				.join("·");
			const tags = c.tags?.length ? `｜${c.tags.slice(0, 6).join(en ? ", " : "、")}` : "";
			return `- ${c.name}${marks ? `｜${marks}` : ""}${tags}｜${c.path}`;
		});
		return {
			text: en
				? `Card library${kw ? ` matching "${kw}"` : ""} (${list.length}/${lib.cards.length}):\n${lines.join("\n")}`
				: `卡库${kw ? `含「${kw}」的` : ""} ${list.length}/${lib.cards.length} 张：\n${lines.join("\n")}`,
			activity: t("列卡库 · {n} 张", { n: list.length }),
		};
	},
};

/** V3 角色卡工具全集（仅留原生文件工具不可替代的诊断/预览/创建/列举） */
export const cardTools: ToolSpec<CardDeps>[] = [
	cardOverview,
	cardCheck,
	cardPreview,
	cardCreate,
	cardList,
];
