/**
 * 多题 / 单多选决策选择卡（`ask`）共享数据结构、入参规范化与答卷格式化。
 *
 * 设计要点：
 * - 单一事实源：扮演 / 写作 / `@助手` / CLI / Web 选择卡全部共用同一套规范化与格式化逻辑；
 * - 100% 向下兼容：同时接受旧单题 `{ question, options }` 与新版多题 `{ questions: [...] }`，
 *   选项元素兼容纯字符串与 `{ label, description?, recommended? }`；
 * - 结构化多题交互语义：自动识别推荐项（`recommended: true` 或 label 含 `(Recommended)` / `（推荐）`）、
 *   支持每题独立单选/多选、自动编号与自由输入（模型无需在选项中手写编号或“其他”）。
 */

export interface AskOptionItem {
	label: string;
	description?: string;
	recommended?: boolean;
}

export interface AskQuestionItem {
	question: string;
	options: AskOptionItem[];
	multiSelect?: boolean;
	placeholder?: string;
}

export interface AskRequest {
	questions: AskQuestionItem[];
}

export interface AskAnswerItem {
	question: string;
	multiSelect?: boolean;
	selected: string[];
	customText?: string;
}

export interface AskReplyOutcome {
	/** 合并后的人类可读摘要（单题单选时与选项原文逐字一致，100% 兼容旧调用方） */
	value?: string;
	/** 结构化逐题答案 */
	answers?: AskAnswerItem[];
	/** 用户点击停止（本轮结束，笔还给用户） */
	stop?: boolean;
}

const RECOMMENDED_SUFFIX_RE = /\s*(?:\((?:recommended|推荐)\)|（(?:推荐|recommended)）)\s*$/i;
const RECOMMENDED_PREFIX_RE = /^\s*(?:\((?:recommended|推荐)\)|（(?:推荐|recommended)）)\s*/i;

/** 规范化单个选项：剥离多余前缀编号/提取推荐标记，保留干净短标题与可选说明 */
export function normalizeAskOption(raw: unknown): AskOptionItem | null {
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		const recommended = RECOMMENDED_SUFFIX_RE.test(trimmed) || RECOMMENDED_PREFIX_RE.test(trimmed);
		const cleanLabel = trimmed.replace(RECOMMENDED_SUFFIX_RE, "").replace(RECOMMENDED_PREFIX_RE, "").trim() || trimmed;
		return {
			label: cleanLabel,
			...(recommended ? { recommended: true } : {}),
		};
	}
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		const rec = raw as Record<string, unknown>;
		const rawLabel = typeof rec.label === "string"
			? rec.label
			: typeof rec.title === "string"
				? rec.title
				: typeof rec.text === "string"
					? rec.text
					: "";
		const trimmed = rawLabel.trim();
		if (!trimmed) return null;
		const explicitRec = rec.recommended === true || rec.is_recommended === true || rec.isRecommended === true;
		const inferredRec = RECOMMENDED_SUFFIX_RE.test(trimmed) || RECOMMENDED_PREFIX_RE.test(trimmed);
		const recommended = explicitRec || inferredRec;
		const cleanLabel = trimmed.replace(RECOMMENDED_SUFFIX_RE, "").replace(RECOMMENDED_PREFIX_RE, "").trim() || trimmed;
		const desc = typeof rec.description === "string" ? rec.description.trim() : "";
		return {
			label: cleanLabel,
			...(desc ? { description: desc } : {}),
			...(recommended ? { recommended: true } : {}),
		};
	}
	return null;
}

function parseMultiFlag(rec: Record<string, unknown>): boolean {
	return rec.multiSelect === true || rec.multi_select === true || rec.is_multi_select === true || rec.isMultiSelect === true;
}

/**
 * 将 `ask` 工具参数（新版 `questions[]` 或旧版 `question` + `options`）规范化为统一的 `AskRequest`。
 * 最多保留 4 题，每题最多保留 6 个选项，空题自动丢弃并兜底单题。
 */
export function normalizeAskInput(input: Record<string, unknown>, fallbackQuestion: string): AskRequest {
	const out: AskQuestionItem[] = [];
	const rawList = Array.isArray(input.questions) ? input.questions : null;
	if (rawList && rawList.length > 0) {
		for (const item of rawList.slice(0, 4)) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const rec = item as Record<string, unknown>;
			const q = typeof rec.question === "string" ? rec.question.trim() : "";
			if (!q) continue;
			const opts = Array.isArray(rec.options)
				? rec.options.map(normalizeAskOption).filter((x): x is AskOptionItem => Boolean(x)).slice(0, 6)
				: [];
			const multiSelect = parseMultiFlag(rec);
			const placeholder = typeof rec.placeholder === "string" && rec.placeholder.trim() ? rec.placeholder.trim() : undefined;
			out.push({
				question: q,
				options: opts,
				...(multiSelect ? { multiSelect: true } : {}),
				...(placeholder ? { placeholder } : {}),
			});
		}
	}
	if (out.length === 0) {
		const q = typeof input.question === "string" && input.question.trim() ? input.question.trim() : fallbackQuestion;
		const opts = Array.isArray(input.options)
			? input.options.map(normalizeAskOption).filter((x): x is AskOptionItem => Boolean(x)).slice(0, 6)
			: [];
		const multiSelect = parseMultiFlag(input);
		const placeholder = typeof input.placeholder === "string" && input.placeholder.trim() ? input.placeholder.trim() : undefined;
		out.push({
			question: q,
			options: opts,
			...(multiSelect ? { multiSelect: true } : {}),
			...(placeholder ? { placeholder } : {}),
		});
	}
	return { questions: out };
}

/** 构造用于旧字符串通道与活动摘要的一行紧凑标题 */
export function askSummaryTitle(req: AskRequest, en = false): string {
	const first = req.questions[0]?.question ?? "";
	if (req.questions.length <= 1) return first;
	return en
		? `${first} (+${req.questions.length - 1} more)`
		: `${first}（共 ${req.questions.length} 题）`;
}

/** 将结构化逐题答案压成人类可读字符串（单题单选时原样返回选项文本，完全兼容旧协议） */
export function formatAskAnswersText(answers: AskAnswerItem[], en = false): string {
	if (answers.length === 0) return "";
	if (answers.length === 1) {
		const a = answers[0]!;
		const parts = [...a.selected];
		if (a.customText?.trim()) parts.push(a.customText.trim());
		if (parts.length <= 1) return parts[0] ?? "";
		return parts.join(en ? "; " : "、");
	}
	const lines: string[] = [];
	answers.forEach((a, idx) => {
		const parts = [...a.selected];
		if (a.customText?.trim()) parts.push(a.customText.trim());
		const ansText = parts.length > 0 ? parts.join(en ? "; " : "、") : en ? "(skipped)" : "（未作答）";
		const tag = a.multiSelect ? (en ? "[multi] " : "[多选] ") : "";
		lines.push(`${idx + 1}. ${a.question} → ${tag}${ansText}`);
	});
	return lines.join("\n");
}

/** 构造回喂给模型的 `ask` 工具结果正文 */
export function formatAskToolResultText(
	req: AskRequest,
	outcome: { value: string; answers?: AskAnswerItem[] },
	opts: { en?: boolean; draftVersion?: number } = {},
): string {
	const en = opts.en === true;
	const draftSuffix =
		opts.draftVersion !== undefined
			? en
				? ` Current draft version v${opts.draftVersion}.`
				: `当前稿件版本 v${opts.draftVersion}。`
			: "";
	const answers = outcome.answers;
	if (answers && answers.length > 1) {
		const body = formatAskAnswersText(answers, en);
		return en
			? `User answered all ${answers.length} questions:\n${body}${draftSuffix}`
			: `用户已完成全部 ${answers.length} 题作答：\n${body}${draftSuffix ? `\n${draftSuffix}` : ""}`;
	}
	if (answers && answers.length === 1 && answers[0]!.multiSelect) {
		const body = formatAskAnswersText(answers, en) || outcome.value;
		return en
			? `User answered (multi-select): "${body}".${draftSuffix}`
			: `用户已作答（多选）：「${body}」。${draftSuffix}`;
	}
	const val = outcome.value.trim() || (answers ? formatAskAnswersText(answers, en) : "");
	return en
		? `User answered: "${val}".${draftSuffix}`
		: `用户已作答：「${val}」。${draftSuffix}`;
}

/** 统一解析 askUser 返回值（兼容旧 string、结构化 AskReplyOutcome 与 undefined/stop） */
export function normalizeAskReply(
	raw: string | AskReplyOutcome | undefined,
	en = false,
): { value: string; answers?: AskAnswerItem[] } | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw === "string") {
		const val = raw.trim();
		return val ? { value: val } : undefined;
	}
	if (raw.stop) return undefined;
	const answers = Array.isArray(raw.answers) && raw.answers.length > 0 ? raw.answers : undefined;
	const val = (raw.value ?? "").trim() || (answers ? formatAskAnswersText(answers, en).trim() : "");
	if (!val && !answers) return undefined;
	return { value: val, ...(answers ? { answers } : {}) };
}

/** 构造可供前端 ChoiceCard 直接渲染的已决只读留痕对象 */
export function buildChoiceRecord(
	req: AskRequest,
	outcome: { value?: string; answers?: AskAnswerItem[]; stopped?: boolean },
): {
	question: string;
	options: string[];
	questions: AskQuestionItem[];
	answer?: string;
	answers?: AskAnswerItem[];
	stopped?: boolean;
} {
	const first = req.questions[0];
	const flatOptions = (first?.options ?? []).map((o) => o.label);
	const normalizedAnswers =
		outcome.answers && outcome.answers.length > 0
			? outcome.answers
			: outcome.value && !outcome.stopped && first
				? [{ question: first.question, ...(first.multiSelect ? { multiSelect: true } : {}), selected: [outcome.value] }]
				: undefined;
	return {
		question: first?.question ?? "",
		options: flatOptions,
		questions: req.questions,
		...(outcome.stopped ? { stopped: true } : outcome.value !== undefined ? { answer: outcome.value } : {}),
		...(normalizedAnswers ? { answers: normalizedAnswers } : {}),
	};
}

/** 统一的 `ask` 工具 JSON Schema（支持 1–4 题、单选/多选、短标题+说明，兼容旧单题写法） */
export function buildAskToolParameters(en: boolean): Record<string, unknown> {
	const optionItemSchema = {
		anyOf: [
			{
				type: "string",
				description: en
					? "Concise option label (<= 18 chars, unnumbered, no 'Other' option; suffix '(Recommended)' for the recommended default)"
					: "简短选项标题（建议 <= 18 字，不加编号、不写「其他」项，推荐项可放首位）", // i18n-ignore
			},
			{
				type: "object",
				properties: {
					label: {
						type: "string",
						description: en ? "Short option title (<= 18 chars)" : "简短选项标题（建议 <= 18 字）", // i18n-ignore
					},
					description: {
						type: "string",
						description: en ? "Optional one-sentence clarification" : "可选：一句话补充说明", // i18n-ignore
					},
					recommended: {
						type: "boolean",
						description: en ? "Mark as recommended option (place first)" : "是否为推荐选项（推荐项放首位）", // i18n-ignore
					},
				},
				required: ["label"],
			},
		],
	};
	return {
		type: "object",
		properties: {
			questions: {
				type: "array",
				minItems: 1,
				maxItems: 4,
				description: en
					? "Preferred form: 1–4 related questions bundled into one interactive card (each supports single-select or multi-select)"
					: "推荐写法：把 1–4 个相关拍板问题合并进一张交互卡片（每题独立支持单选或多选）", // i18n-ignore
				items: {
					type: "object",
					properties: {
						question: {
							type: "string",
							description: en
								? "One crisp question (omit 'select all that apply'—UI shows the multi-select badge automatically)"
								: "一句清晰的问题（不必手写「可多选」，UI 会自动标注）", // i18n-ignore
						},
						is_multi_select: {
							type: "boolean",
							description: en ? "true for multi-select checkboxes; false/omitted for single-select" : "true 表示多选，false 或省略表示单选", // i18n-ignore
						},
						options: {
							type: "array",
							minItems: 2,
							maxItems: 4,
							description: en
								? "2–4 concrete, distinct short options (unnumbered, no 'Other' option—UI adds numbering & freeform input automatically; put recommended option first)"
								: "2–4 个具体、简短、彼此不同的选项（不加序号、不写「其他」——UI 自动编号并附自由输入；推荐项放首位）", // i18n-ignore
							items: optionItemSchema,
						},
					},
					required: ["question", "options"],
				},
			},
			question: {
				type: "string",
				description: en ? "Legacy single-question shorthand (equivalent to a 1-item questions array)" : "单题速写（等价于 1 题的 questions 数组）", // i18n-ignore
			},
			options: {
				type: "array",
				description: en ? "2–4 short options for single-question shorthand" : "单题速写时的 2–4 个简短选项", // i18n-ignore
				items: optionItemSchema,
			},
			is_multi_select: {
				type: "boolean",
				description: en ? "Multi-select flag for single-question shorthand" : "单题速写时的多选开关", // i18n-ignore
			},
		},
	};
}

/** 统一的 `ask` 工具描述（强约束防盲猜、防借 ask 续只读、鼓励合并多题与短选项） */
export function buildAskToolDescription(mode: "agent" | "roleplay", en: boolean): string {
	if (mode === "roleplay") {
		return en
			? "Call ONLY when the user explicitly asks for choices or at a genuine story fork that cannot be deduced from context. Bundle 1–4 related decisions into `questions` (each supports single or multi-select via `is_multi_select`). Give 2–4 concise, concrete options per question (unnumbered, no 'Other' option—UI adds both; put the recommended option first). Never call `ask` because read tools are paused or to ask whether to continue. If the user clicks stop, this beat ends."
			: "仅在用户明确要求给选项，或遇到必须由用户拍板且无法从设定推演的关键岔口时调用。支持在 `questions` 中合并 1–4 题，每题可独立设置单选或多选（`is_multi_select`）；每题给 2–4 个简短具体的选项（不加编号、不写「其他」，UI 会自动编号并附自由输入框，推荐项放首位）。切勿因工具受限或「要不要继续」而弹选择卡；用户点停止则本拍结束。"; // i18n-ignore
	}
	return en
		? "Ask the user 1–4 structured multiple-choice questions (`questions` array, each supporting single-select or `is_multi_select: true`) ONLY when a genuine requirement ambiguity or multi-option trade-off requires user approval. Always finish reading key files BEFORE asking—never guess options blindly or call `ask` because read budget is paused, and never offer 'keep reading' / 'stop' as options (the UI already has Stop and custom input). Keep option labels short (<= 18 chars, unnumbered, no 'Other'), put optional extra detail in `description`, and place the recommended option first. Bundle related decisions into one multi-question card rather than interrupting repeatedly."
		: "仅在真正存在多种合理方案或关键边界待用户拍板时调用，支持在 `questions` 中一次提出 1–4 个相关问题（每题独立支持单选或 `is_multi_select: true` 多选），把关联决策合并成一张卡片而不是连环打断。铁律：务必先读完关键资料再发问，严禁在没看正文时盲猜选项，严禁因只读步数/工具受限弹卡，也不要把「要不要继续查」「先停手」当成选项（UI 自带停止按钮与自由输入）。每个选项标题保持简短（<=18 字，不加编号、不写「其他」），补充说明放 `description`，推荐项放首位。"; // i18n-ignore
}

