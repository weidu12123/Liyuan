/**
 * V3 角色卡工作区结构化表单视图（PLAN-CARD-WORKSPACE-V3 §6.4）：
 *
 * 与左侧「文件树」共享同一套磁盘明文文件（card.json / profile/*.md / greetings/*.md /
 * lore/**\/*.md / ui/* / scripts/*）。彻底删除旧版影子草稿（prepare/apply/rebase/conflict/undo），
 * 每次保存直接落盘并即时生效，并集成：静态体检、沙箱实时预览、打包回角色卡库、导出 PNG/JSON 与检查点回滚。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	apiGetCacheClear,
	checkWorkspaceApi,
	downloadPackedWorkspace,
	downloadWorkspaceArchive,
	fetchWorkspaceHistory,
	fetchWorkspaceOverview,
	fetchWorkspaces,
	fsDelete,
	fsReadFile,
	fsWriteFile,
	packWorkspaceToLibraryApi,
	previewWorkspaceApi,
	restoreWorkspaceHistoryApi,
	saveWorkspaceLoreToLibraryApi,
	setWorkspaceCoverApi,
	updateWorkspaceMetaApi,
	type FsScope,
	type WorkspaceCheckResult,
	type WorkspaceCheckpointInfo,
	type WorkspaceOverviewResponse,
} from "../api.ts";
import { buildCardAuthoringPreview, CARD_PREVIEW_SANDBOX, cardPreviewUrl } from "../cardAuthoringPreview.ts";
import { LoreEntryEditor } from "./LoreEntryEditor.tsx";
import { PreviewEventList, type PreviewEvent } from "./PreviewRunner.tsx";
import { ConfirmButton } from "./kit.tsx";
import { IconBack, IconClose, IconDownload, IconList, IconPlus, IconSave, IconTrash } from "./icons.tsx";
import { t } from "../i18n/index.ts";
import "./WorkspaceV3.css";

type SectionId = "meta" | "profile" | "lore" | "rules" | "greetings" | "ui" | "scripts" | "export";

interface SectionDef {
	id: SectionId;
	num: string;
	title: () => string;
}

const SECTIONS: SectionDef[] = [
	{ id: "meta", num: "00", title: () => t("作品设置与封面") },
	{ id: "profile", num: "01", title: () => t("世界与角色设定") },
	{ id: "lore", num: "02", title: () => t("世界书条目") },
	{ id: "rules", num: "03", title: () => t("系统与协作规则") },
	{ id: "greetings", num: "04", title: () => t("开场白与分支") },
	{ id: "ui", num: "05", title: () => t("状态栏与显示正则") },
	{ id: "scripts", num: "06", title: () => t("脚本与变量") },
	{ id: "export", num: "07", title: () => t("体检、打包与回滚") },
];

interface CardJsonData {
	name: string;
	nickname?: string;
	creator?: string;
	character_version?: string;
	tags?: string[];
	[k: string]: unknown;
}

interface UiRuleItem {
	id?: string;
	scriptName: string;
	findRegex: string;
	templateFile?: string;
	replaceString?: string;
	placement: number[];
	disabled: boolean;
	markdownOnly: boolean;
	promptOnly: boolean;
	[k: string]: unknown;
}

interface ScriptItem {
	id: string;
	name: string;
	file: string;
	enabled: boolean;
	type?: string;
	[k: string]: unknown;
}

const PROFILE_FILES = [
	{ file: "profile/description.md", label: () => t("角色/世界观描述 (description)") },
	{ file: "profile/personality.md", label: () => t("性格与特质 (personality)") },
	{ file: "profile/scenario.md", label: () => t("场景与处境 (scenario)") },
	{ file: "profile/mes_example.md", label: () => t("对话示范 (mes_example)") },
	{ file: "profile/creator_notes.md", label: () => t("作者备注 (creator_notes)") },
];

const RULE_FILES = [
	{ file: "profile/system_prompt.md", label: () => t("系统提示词 (system_prompt)") },
	{ file: "profile/post_history.md", label: () => t("末端指令 (post_history_instructions)") },
];

async function safeReadText(scope: FsScope, relPath: string): Promise<string> {
	try {
		return (await fsReadFile(scope, relPath)).content;
	} catch {
		return "";
	}
}

export function CardStudio({
	cardPath = null,
	onClose,
	onBack,
	onApplied,
}: {
	cardPath?: string | null;
	onClose: () => void;
	onBack?: () => void;
	onApplied: () => void;
}) {
	const [workspaceId, setWorkspaceId] = useState<string>("");
	const [overview, setOverview] = useState<WorkspaceOverviewResponse | null>(null);
	const [section, setSection] = useState<SectionId>("meta");
	const [mobileNavOpen, setMobileNavOpen] = useState(false);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const [error, setError] = useState("");
	const [coverBust, setCoverBust] = useState(0);
	const [hasCover, setHasCover] = useState(false);
	const [coverFailed, setCoverFailed] = useState(false);
	const coverInputRef = useRef<HTMLInputElement>(null);

	// 00: card.json + workspace meta
	const [cardJson, setCardJson] = useState<CardJsonData>({ name: "" });
	const [tagsInput, setTagsInput] = useState("");
	const [wsSkinEnabled, setWsSkinEnabled] = useState(true);

	// 01 & 03: markdown slot texts
	const [fileTexts, setFileTexts] = useState<Record<string, string>>({});
	const [activeProfileFile, setActiveProfileFile] = useState(PROFILE_FILES[0]!.file);
	const [activeRuleFile, setActiveRuleFile] = useState(RULE_FILES[0]!.file);

	// 02: lore
	const [selectedBookFolder, setSelectedBookFolder] = useState<string>("");
	const [selectedLoreFile, setSelectedLoreFile] = useState<string>("");
	const [loreRev, setLoreRev] = useState(0);

	// 04: greetings
	const [selectedGreetingFile, setSelectedGreetingFile] = useState<string>("");
	const [greetingContent, setGreetingContent] = useState<string>("");

	// 05: ui rules（保留原始外层无损字段如 namespace/containerShape）
	const [uiRules, setUiRules] = useState<UiRuleItem[]>([]);
	const [uiRulesEnvelope, setUiRulesEnvelope] = useState<Record<string, unknown>>({ version: 1 });
	const [selectedUiIdx, setSelectedUiIdx] = useState(0);
	const [uiTemplateText, setUiTemplateText] = useState("");

	// 06: scripts（保留原始外层无损字段如 folderTree/variables/containerShape）
	const [scripts, setScripts] = useState<ScriptItem[]>([]);
	const [scriptsEnvelope, setScriptsEnvelope] = useState<Record<string, unknown>>({ version: 1 });
	const [selectedScriptIdx, setSelectedScriptIdx] = useState(0);
	const [scriptCode, setScriptCode] = useState("");

	const selectedBookFolderRef = useRef(selectedBookFolder);
	selectedBookFolderRef.current = selectedBookFolder;
	const selectedGreetingFileRef = useRef(selectedGreetingFile);
	selectedGreetingFileRef.current = selectedGreetingFile;
	const selectedUiIdxRef = useRef(selectedUiIdx);
	selectedUiIdxRef.current = selectedUiIdx;
	const selectedScriptIdxRef = useRef(selectedScriptIdx);
	selectedScriptIdxRef.current = selectedScriptIdx;

	// 07: check / pack / history
	const [checkResult, setCheckResult] = useState<WorkspaceCheckResult | null>(null);
	const [checkpoints, setCheckpoints] = useState<WorkspaceCheckpointInfo[]>([]);
	const [packFormat, setPackFormat] = useState<"png" | "json">("png");
	const [packLoreMode, setPackLoreMode] = useState<"card" | "all" | "none">("all");
	const [packOverwrite, setPackOverwrite] = useState(false);
	const [archiveIncludeHistory, setArchiveIncludeHistory] = useState(false);
	const [packStem, setPackStem] = useState("");

	// 实时沙箱预览弹窗
	const [preview, setPreview] = useState<{ url: string; token: string; loading?: boolean; error?: string } | null>(null);
	const [previewEvents, setPreviewEvents] = useState<PreviewEvent[]>([]);

	const scope = useMemo<FsScope | null>(
		() => (workspaceId ? { kind: "workspace", workspace: workspaceId } : null),
		[workspaceId],
	);

	const showNotice = (msg: string) => {
		setError("");
		setNotice(msg);
		setTimeout(() => setNotice((cur) => (cur === msg ? "" : cur)), 4000);
	};

	const loadWorkspace = useCallback(async (explicitWsId?: string) => {
		setLoading(true);
		setError("");
		try {
			const list = await fetchWorkspaces();
			let wsId = explicitWsId || "";
			if (!wsId && cardPath && cardPath.startsWith("cards/")) {
				wsId = cardPath.replace(/^cards\//i, "").replace(/\/.*$/, "");
			}
			if (!wsId) {
				wsId = list.currentWorkspaceId || list.workspaces[0]?.id || "";
			}
			if (!wsId) {
				throw new Error(t("当前没有可用的角色卡工作区，请先从角色卡原包库导入或新建空白工作区。"));
			}
			setWorkspaceId(wsId);
			const matchedWs = list.workspaces.find((w) => w.id === wsId);
			setWsSkinEnabled(matchedWs?.skinEnabled !== false);
			setHasCover(Boolean(matchedWs?.hasCover));
			setCoverFailed(false);
			const sc: FsScope = { kind: "workspace", workspace: wsId };

			const [ov, cardRaw] = await Promise.all([
				fetchWorkspaceOverview(wsId, "lore"),
				safeReadText(sc, "card.json"),
			]);
			setOverview(ov);

			let parsedCard: CardJsonData = { name: ov.cardName };
			try {
				if (cardRaw.trim()) parsedCard = JSON.parse(cardRaw) as CardJsonData;
			} catch {
				/* ignore */
			}
			setCardJson(parsedCard);
			setTagsInput(Array.isArray(parsedCard.tags) ? parsedCard.tags.join(", ") : "");
			setPackStem(parsedCard.name || ov.cardName);

			// 并行预读 profile & rules 文件
			const allSlotFiles = [...PROFILE_FILES, ...RULE_FILES].map((x) => x.file);
			const slotEntries = await Promise.all(
				allSlotFiles.map(async (f) => [f, await safeReadText(sc, f)] as const),
			);
			setFileTexts(Object.fromEntries(slotEntries));

			// 世界书默认定位第一本第一条
			const firstBook = ov.loreBooks[0];
			if (firstBook) {
				const curBookFolder = selectedBookFolderRef.current;
				const nextBookFolder = ov.loreBooks.some((b) => b.folder === curBookFolder) ? curBookFolder : firstBook.folder;
				setSelectedBookFolder(nextBookFolder);
				const activeBook = ov.loreBooks.find((b) => b.folder === nextBookFolder) ?? firstBook;
				if (activeBook.entries[0]) {
					setSelectedLoreFile((cur) =>
						activeBook.entries.some((e) => e.file === cur) ? cur : activeBook.entries[0]!.file,
					);
				}
			}

			// 开场白：保持选中项与正文同步，默认文件名 00-default.md
			const firstGreet = ov.files.greetings[0]?.file ?? "greetings/00-default.md";
			const curGreet = selectedGreetingFileRef.current;
			const nextGreet = ov.files.greetings.some((g) => g.file === curGreet) ? curGreet : firstGreet;
			setSelectedGreetingFile(nextGreet);
			setGreetingContent(await safeReadText(sc, nextGreet));

			// UI 正则：保留原始外层字段并保持选中索引与模板正文严格对齐
			const uiRaw = await safeReadText(sc, "ui/rules.json");
			if (uiRaw.trim()) {
				try {
					const parsed = JSON.parse(uiRaw) as Record<string, unknown> & { rules?: UiRuleItem[] };
					const { rules: rawRules, ...envelope } = parsed;
					const rules = Array.isArray(rawRules) ? rawRules : [];
					setUiRulesEnvelope(Object.keys(envelope).length ? envelope : { version: 1 });
					setUiRules(rules);
					const nextUiIdx = selectedUiIdxRef.current < rules.length ? selectedUiIdxRef.current : 0;
					setSelectedUiIdx(nextUiIdx);
					const targetRule = rules[nextUiIdx];
					setUiTemplateText(
						targetRule
							? targetRule.templateFile
								? await safeReadText(sc, `ui/${targetRule.templateFile}`)
								: String(targetRule.replaceString ?? "")
							: "",
					);
				} catch {
					setUiRulesEnvelope({ version: 1 });
					setUiRules([]);
					setSelectedUiIdx(0);
					setUiTemplateText("");
				}
			} else {
				setUiRulesEnvelope({ version: 1 });
				setUiRules([]);
				setSelectedUiIdx(0);
				setUiTemplateText("");
			}

			// 脚本：保留原始外层字段并保持选中索引与脚本源码严格对齐
			const scRaw = await safeReadText(sc, "scripts/manifest.json");
			if (scRaw.trim()) {
				try {
					const parsed = JSON.parse(scRaw) as Record<string, unknown> & { scripts?: ScriptItem[] };
					const { scripts: rawScripts, ...envelope } = parsed;
					const list = Array.isArray(rawScripts) ? rawScripts : [];
					setScriptsEnvelope(Object.keys(envelope).length ? envelope : { version: 1 });
					setScripts(list);
					const nextScriptIdx = selectedScriptIdxRef.current < list.length ? selectedScriptIdxRef.current : 0;
					setSelectedScriptIdx(nextScriptIdx);
					const targetScript = list[nextScriptIdx];
					setScriptCode(targetScript ? await safeReadText(sc, `scripts/${targetScript.file}`) : "");
				} catch {
					setScriptsEnvelope({ version: 1 });
					setScripts([]);
					setSelectedScriptIdx(0);
					setScriptCode("");
				}
			} else {
				setScriptsEnvelope({ version: 1 });
				setScripts([]);
				setSelectedScriptIdx(0);
				setScriptCode("");
			}

			// 检查点历史
			try {
				const hist = await fetchWorkspaceHistory(wsId);
				setCheckpoints(hist.checkpoints ?? []);
			} catch {
				setCheckpoints([]);
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [cardPath]);

	useEffect(() => {
		void loadWorkspace();
	}, [loadWorkspace]);

	useEffect(() => {
		if (section !== "export" || !workspaceId) return;
		let alive = true;
		void fetchWorkspaceHistory(workspaceId)
			.then((hist) => {
				if (alive) setCheckpoints(hist.checkpoints ?? []);
			})
			.catch(() => {});
		return () => {
			alive = false;
		};
	}, [section, workspaceId]);

	useEffect(() => {
		if (!preview) return;
		setPreviewEvents([]);
		const onMessage = (e: MessageEvent) => {
			const p = (e.data as { liyuanCardPreview?: PreviewEvent } | null)?.liyuanCardPreview;
			if (!p || p.token !== preview.token || typeof p.message !== "string") return;
			setPreviewEvents((prev) => [...prev.slice(-39), p]);
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [preview]);

	const runAct = async (fn: () => Promise<void>, okMsg?: string, opts?: { skipApplied?: boolean }) => {
		setBusy(true);
		setError("");
		try {
			await fn();
			if (okMsg) showNotice(okMsg);
			if (!opts?.skipApplied) onApplied();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const saveCardJson = () => {
		if (!scope) return;
		const next: CardJsonData = {
			...cardJson,
			name: (cardJson.name || "").trim() || t("未命名角色"),
			tags: tagsInput
				.split(/[,，]/)
				.map((s) => s.trim())
				.filter(Boolean),
		};
		return runAct(async () => {
			await fsWriteFile(scope, "card.json", `${JSON.stringify(next, null, "\t")}\n`);
			setCardJson(next);
			apiGetCacheClear("/api/workspaces");
		}, t("已保存 card.json"));
	};

	const saveSlotFile = (relPath: string) => {
		if (!scope) return;
		return runAct(async () => {
			await fsWriteFile(scope, relPath, fileTexts[relPath] ?? "");
		}, t("已保存 {file}", { file: relPath }));
	};

	const selectGreeting = async (file: string) => {
		if (!scope) return;
		setSelectedGreetingFile(file);
		setGreetingContent(await safeReadText(scope, file));
	};

	const saveGreeting = () => {
		if (!scope || !selectedGreetingFile) return;
		return runAct(async () => {
			await fsWriteFile(scope, selectedGreetingFile, greetingContent);
		}, t("已保存开场白"));
	};

	const addGreeting = () => {
		if (!scope || !overview) return;
		const idx = overview.files.greetings.length;
		const nextFile = `greetings/${String(idx).padStart(2, "0")}-alt.md`;
		return runAct(async () => {
			await fsWriteFile(scope, nextFile, "");
			await loadWorkspace(workspaceId);
			setSelectedGreetingFile(nextFile);
			setGreetingContent("");
		}, t("已新增备选开场白"));
	};

	const deleteGreeting = (file: string) => {
		if (!scope) return;
		return runAct(async () => {
			await fsDelete(scope, file);
			await loadWorkspace(workspaceId);
		}, t("已删除备选开场白"));
	};

	const addLoreEntry = () => {
		if (!scope) return;
		const folder = selectedBookFolder || "card";
		const book = overview?.loreBooks.find((b) => b.folder === folder);
		const nextIdx = (book?.entries.length ?? 0) + 1;
		const fileName = `${String(nextIdx).padStart(3, "0")}-new-entry.md`;
		const relPath = folder === "." ? `lore/${fileName}` : `lore/${folder}/${fileName}`;
		const stub = `---\nuid: ${nextIdx}\ntitle: ${t("新设定条目")}\nkeys: []\nenabled: true\nconstant: false\norder: 100\nposition: before_char\n---\n\n`;
		return runAct(async () => {
			await fsWriteFile(scope, relPath, stub);
			await loadWorkspace(workspaceId);
			setSelectedBookFolder(folder);
			setSelectedLoreFile(relPath);
			setLoreRev((n) => n + 1);
		}, t("已新增世界书条目"));
	};

	const saveLoreBookToSharedLibrary = () => {
		if (!workspaceId || !selectedBookFolder) return;
		return runAct(async () => {
			const res = await saveWorkspaceLoreToLibraryApi({
				workspaceId,
				folder: selectedBookFolder,
			});
			showNotice(t("已另存到共享世界书库 assets/lorebooks/{folder}/（{n} 条）", { folder: res.folder, n: res.entryCount }));
		});
	};

	const selectUiRule = async (idx: number) => {
		setSelectedUiIdx(idx);
		const rule = uiRules[idx];
		if (!scope || !rule) {
			setUiTemplateText("");
			return;
		}
		setUiTemplateText(
			rule.templateFile
				? await safeReadText(scope, `ui/${rule.templateFile}`)
				: String(rule.replaceString ?? ""),
		);
	};

	const saveUiRule = () => {
		if (!scope || !uiRules[selectedUiIdx]) return;
		const rule = uiRules[selectedUiIdx]!;
		return runAct(async () => {
			const nextRules = uiRules.map((r, i) =>
				i === selectedUiIdx ? (r.templateFile ? r : { ...r, replaceString: uiTemplateText }) : r,
			);
			await fsWriteFile(
				scope,
				"ui/rules.json",
				`${JSON.stringify({ version: 1, ...uiRulesEnvelope, rules: nextRules }, null, "\t")}\n`,
			);
			if (rule.templateFile) {
				await fsWriteFile(scope, `ui/${rule.templateFile}`, uiTemplateText);
			}
			setUiRules(nextRules);
		}, t("已保存状态栏与显示正则"));
	};

	const selectScript = async (idx: number) => {
		setSelectedScriptIdx(idx);
		const sc = scripts[idx];
		if (!scope || !sc) {
			setScriptCode("");
			return;
		}
		setScriptCode(await safeReadText(scope, `scripts/${sc.file}`));
	};

	const saveScript = () => {
		if (!scope || !scripts[selectedScriptIdx]) return;
		const item = scripts[selectedScriptIdx]!;
		return runAct(async () => {
			await fsWriteFile(scope, `scripts/${item.file}`, scriptCode);
			await fsWriteFile(
				scope,
				"scripts/manifest.json",
				`${JSON.stringify({ version: 1, ...scriptsEnvelope, scripts }, null, "\t")}\n`,
			);
		}, t("已保存脚本"));
	};

	const updateWorkspaceMetaField = (patch: { skinEnabled?: boolean }, okMsg: string) => {
		if (!workspaceId) return;
		return runAct(async () => {
			await updateWorkspaceMetaApi(workspaceId, patch);
			if (patch.skinEnabled !== undefined) setWsSkinEnabled(patch.skinEnabled);
			apiGetCacheClear("/api/workspaces");
		}, okMsg);
	};

	const openLivePreview = async () => {
		if (!workspaceId) return;
		const token = `studio-${Date.now().toString(36)}`;
		setPreview({ url: "", token, loading: true });
		try {
			const res = await previewWorkspaceApi(workspaceId);
			const theme =
				typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "dark"
					? "dark"
					: "light";
			const doc = buildCardAuthoringPreview(
				res.preview,
				res.preview.greetings[0] ?? "",
				res.preview.variables,
				token,
				{ theme, viewportWidth: 720 },
			);
			setPreview({ url: cardPreviewUrl(doc), token });
		} catch (e) {
			setPreview({ url: "", token, error: e instanceof Error ? e.message : String(e) });
		}
	};

	const runCheck = () =>
		runAct(
			async () => {
				const res = await checkWorkspaceApi(workspaceId);
				setCheckResult(res);
			},
			undefined,
			{ skipApplied: true },
		);

	const runPackToLibrary = () =>
		runAct(async () => {
			const res = await packWorkspaceToLibraryApi({
				workspaceId,
				format: packFormat,
				loreMode: packLoreMode,
				overwriteSource: packOverwrite,
				fileNameStem: packStem.trim() || undefined,
			});
			apiGetCacheClear("/api/library/cards");
			showNotice(t("已打包写入角色卡库：{path}", { path: res.archiveRelPath }));
		});

	const runDownloadExport = () =>
		runAct(
			async () => {
				await downloadPackedWorkspace({
					workspaceId,
					format: packFormat,
					loreMode: packLoreMode,
					fallbackName: packStem.trim() || cardJson.name || "card",
				});
			},
			t("已开始下载导出文件"),
			{ skipApplied: true },
		);

	const runDownloadArchive = () =>
		runAct(
			async () => {
				await downloadWorkspaceArchive(workspaceId, {
					includeHistory: archiveIncludeHistory,
					fallbackName: cardJson.name || workspaceId,
				});
			},
			t("已开始下载整工作区压缩包"),
			{ skipApplied: true },
		);

	const runRestoreCheckpoint = (cpId: string, scope: "card" | "all") =>
		runAct(async () => {
			await restoreWorkspaceHistoryApi(workspaceId, cpId, { scope });
			await loadWorkspace(workspaceId);
		}, scope === "card" ? t("已仅恢复设定与界面（正文不受影响）") : t("已恢复全部工作区文件"));

	const activeBook = overview?.loreBooks.find((b) => b.folder === selectedBookFolder) ?? overview?.loreBooks[0];
	const activeUiRule = uiRules[selectedUiIdx];
	const activeScript = scripts[selectedScriptIdx];

	return (
		<div className="studio-shell">
			<header className="studio-topbar">
				<div className="studio-top-left">
					{onBack && (
						<button type="button" className="icon-act" onClick={onBack} title={t("返回")}>
							<IconBack size={16} />
						</button>
					)}
					<button
						type="button"
						className="icon-act studio-nav-toggle"
						onClick={() => setMobileNavOpen((v) => !v)}
						title={t("目录")}
					>
						<IconList size={16} />
					</button>
					<div className="studio-title-wrap">
						<strong>{cardJson.name || overview?.cardName || t("工作区表单视图")}</strong>
						{workspaceId && <span className="v3-badge">{`cards/${workspaceId}`}</span>}
					</div>
				</div>
				<div className="studio-top-right">
					<button type="button" className="drawer-btn" disabled={busy || !workspaceId} onClick={() => void openLivePreview()}>
						{t("沙箱预览")}
					</button>
					<button type="button" className="drawer-btn" disabled={busy || !workspaceId} onClick={() => { setSection("export"); void runCheck(); }}>
						{t("静态体检")}
					</button>
					<button type="button" className="icon-act" onClick={onClose} title={t("关闭")}>
						<IconClose size={16} />
					</button>
				</div>
			</header>

			{error && <div className="v3-check-banner error">{error}</div>}
			{notice && <div className="v3-check-banner ok">{notice}</div>}

			{loading ? (
				<div className="fs-empty-state">{t("正在读取工作区明文文件…")}</div>
			) : (
				<div className="studio-body">
					<aside className={`studio-nav ${mobileNavOpen ? "open" : ""}`}>
						{SECTIONS.map((s) => (
							<button
								key={s.id}
								type="button"
								className={`studio-nav-item ${section === s.id ? "active" : ""}`}
								onClick={() => {
									setSection(s.id);
									setMobileNavOpen(false);
								}}
							>
								<span className="studio-nav-num">{s.num}</span>
								<span>{s.title()}</span>
							</button>
						))}
					</aside>

					<main className="studio-main" style={{ padding: 18, overflow: "auto", flex: 1 }}>
						{section === "meta" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 14, maxWidth: 720 }}>
								<div style={{ display: "flex", gap: 16, alignItems: "flex-start", flexWrap: "wrap" }}>
									{hasCover && !coverFailed ? (
										<img
											src={`/api/cards/image?workspace=${encodeURIComponent(workspaceId)}&v=${coverBust}`}
											alt={cardJson.name}
											className="v3-studio-cover"
											onError={() => setCoverFailed(true)}
										/>
									) : (
										<div className="v3-studio-cover-placeholder" aria-hidden="true">
											<span className="v3-studio-cover-seal">
												{(cardJson.name || workspaceId || "?").replace(/^[《「【(\s]+/, "").slice(0, 1) || "?"}
											</span>
											<span className="v3-studio-cover-sub">{t("暂无封面")}</span>
										</div>
									)}
									<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
										<input
											ref={coverInputRef}
											type="file"
											accept="image/png,image/jpeg,image/webp"
											style={{ display: "none" }}
											onChange={(e) => {
												const f = e.target.files?.[0];
												if (!f) return;
												void runAct(async () => {
													await setWorkspaceCoverApi(workspaceId, f);
													setHasCover(true);
													setCoverFailed(false);
													setCoverBust((n) => n + 1);
												}, t("已更新工作区封面 cover.png"));
												e.target.value = "";
											}}
										/>
										<button type="button" className="drawer-btn" disabled={busy} onClick={() => coverInputRef.current?.click()}>
											{t("更换封面 (cover.png)")}
										</button>
										<div className="field-hint">{t("所有修改均直接写入工作区明文文件，实时生效。")}</div>
									</div>
								</div>

								<div className="v3-lore-grid">
									<div className="v3-field">
										<label>{t("角色名称")}</label>
										<input
											type="text"
											value={cardJson.name ?? ""}
											onChange={(e) => setCardJson({ ...cardJson, name: e.target.value })}
										/>
									</div>
									<div className="v3-field">
										<label>{t("作者")}</label>
										<input
											type="text"
											value={cardJson.creator ?? ""}
											onChange={(e) => setCardJson({ ...cardJson, creator: e.target.value })}
										/>
									</div>
									<div className="v3-field">
										<label>{t("版本号")}</label>
										<input
											type="text"
											value={cardJson.character_version ?? ""}
											onChange={(e) => setCardJson({ ...cardJson, character_version: e.target.value })}
										/>
									</div>
									<div className="v3-field">
										<label>{t("标签（逗号分隔）")}</label>
										<input
											type="text"
											value={tagsInput}
											onChange={(e) => setTagsInput(e.target.value)}
										/>
									</div>
								</div>
								<div>
									<button type="button" className="drawer-btn spv2-modal-ok" disabled={busy} onClick={() => void saveCardJson()}>
										<IconSave size={13} /> {t("保存基本信息")}
									</button>
								</div>

								<div className="v3-lore-grid" style={{ paddingTop: 12, borderTop: "1px solid var(--border)" }}>
									<div className="v3-field">
										<label>{t("一档卡面皮肤")}</label>
										<label style={{ display: "inline-flex", alignItems: "center", gap: 8, cursor: "pointer", padding: "6px 0" }}>
											<input
												type="checkbox"
												checked={wsSkinEnabled}
												disabled={busy}
												onChange={(e) =>
													void updateWorkspaceMetaField(
														{ skinEnabled: e.target.checked },
														e.target.checked ? t("已开启卡面皮肤") : t("已关闭卡面皮肤"),
													)
												}
											/>
											<span>{t("启用显示正则与卡面装饰")}</span>
										</label>
									</div>
								</div>
							</div>
						)}

						{section === "profile" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 10, height: "100%" }}>
								<div className="ws-quick-actions">
									{PROFILE_FILES.map((item) => (
										<button
											key={item.file}
											type="button"
											className={`ws-pill-btn ${activeProfileFile === item.file ? "primary" : ""}`}
											onClick={() => setActiveProfileFile(item.file)}
										>
											{item.label()}
										</button>
									))}
								</div>
								<textarea
									className="v3-lore-textarea"
									style={{ minHeight: 360 }}
									value={fileTexts[activeProfileFile] ?? ""}
									onChange={(e) => setFileTexts((p) => ({ ...p, [activeProfileFile]: e.target.value }))}
									spellCheck={false}
								/>
								<div>
									<button type="button" className="drawer-btn spv2-modal-ok" disabled={busy} onClick={() => void saveSlotFile(activeProfileFile)}>
										<IconSave size={13} /> {t("保存到 {file}", { file: activeProfileFile })}
									</button>
								</div>
							</div>
						)}

						{section === "lore" && scope && (
							<div style={{ display: "flex", flexDirection: "column", gap: 10, height: "100%" }}>
								<div className="ws-quick-actions" style={{ justifyContent: "space-between" }}>
									<div className="ws-quick-actions">
										{(overview?.loreBooks ?? []).map((b) => (
											<button
												key={b.folder}
												type="button"
												className={`ws-pill-btn ${activeBook?.folder === b.folder ? "primary" : ""}`}
												onClick={() => {
													setSelectedBookFolder(b.folder);
													setSelectedLoreFile(b.entries[0]?.file ?? "");
												}}
											>
												{b.name} ({b.count})
											</button>
										))}
									</div>
									<div className="ws-quick-actions">
										<button type="button" className="ws-pill-btn" disabled={busy} onClick={() => void addLoreEntry()}>
											<IconPlus size={12} /> {t("新建条目")}
										</button>
										{activeBook && (
											<button type="button" className="ws-pill-btn" disabled={busy} onClick={() => void saveLoreBookToSharedLibrary()}>
												{t("另存到共享世界书库")}
											</button>
										)}
									</div>
								</div>

								<div className="studio-lore-split">
									<div style={{ borderRight: "1px solid var(--hairline)", paddingRight: 8, overflow: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
										{(activeBook?.entries ?? []).map((ent) => (
											<button
												key={ent.file}
												type="button"
												className={`ws-session-row ${selectedLoreFile === ent.file ? "active" : ""}`}
												onClick={() => setSelectedLoreFile(ent.file)}
											>
												<span className="ws-session-name">{ent.title || ent.file}</span>
												{!ent.enabled && <span className="v3-badge">{t("停")}</span>}
											</button>
										))}
									</div>
									<div style={{ minWidth: 0, display: "flex", flexDirection: "column" }}>
										{selectedLoreFile ? (
											<LoreEntryEditor
												scope={scope}
												relPath={selectedLoreFile}
												revisionKey={loreRev}
												onSaved={() => void loadWorkspace(workspaceId)}
												onDeleted={() => {
													setSelectedLoreFile("");
													void loadWorkspace(workspaceId);
												}}
												toast={(lvl, msg) => (lvl === "error" ? setError(msg) : showNotice(msg))}
											/>
										) : (
											<div className="fs-empty-state">{t("从左侧选择条目或点击「新建条目」。")}</div>
										)}
									</div>
								</div>
							</div>
						)}

						{section === "rules" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								<div className="ws-quick-actions">
									{RULE_FILES.map((item) => (
										<button
											key={item.file}
											type="button"
											className={`ws-pill-btn ${activeRuleFile === item.file ? "primary" : ""}`}
											onClick={() => setActiveRuleFile(item.file)}
										>
											{item.label()}
										</button>
									))}
								</div>
								<textarea
									className="v3-lore-textarea"
									style={{ minHeight: 360 }}
									value={fileTexts[activeRuleFile] ?? ""}
									onChange={(e) => setFileTexts((p) => ({ ...p, [activeRuleFile]: e.target.value }))}
									spellCheck={false}
								/>
								<div>
									<button type="button" className="drawer-btn spv2-modal-ok" disabled={busy} onClick={() => void saveSlotFile(activeRuleFile)}>
										<IconSave size={13} /> {t("保存到 {file}", { file: activeRuleFile })}
									</button>
								</div>
							</div>
						)}

						{section === "greetings" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								<div className="ws-quick-actions">
									{(overview?.files.greetings ?? []).map((g) => (
										<button
											key={g.file}
											type="button"
											className={`ws-pill-btn ${selectedGreetingFile === g.file ? "primary" : ""}`}
											onClick={() => void selectGreeting(g.file)}
										>
											{g.index === 0 ? t("默认开场白") : t("备选 #{n}", { n: g.index })}
										</button>
									))}
									<button type="button" className="ws-pill-btn" disabled={busy} onClick={() => void addGreeting()}>
										<IconPlus size={12} /> {t("新增分支")}
									</button>
								</div>
								<textarea
									className="v3-lore-textarea"
									style={{ minHeight: 360 }}
									value={greetingContent}
									onChange={(e) => setGreetingContent(e.target.value)}
									spellCheck={false}
								/>
								<div style={{ display: "flex", gap: 8 }}>
									<button type="button" className="drawer-btn spv2-modal-ok" disabled={busy} onClick={() => void saveGreeting()}>
										<IconSave size={13} /> {t("保存开场白")}
									</button>
									{selectedGreetingFile &&
										!selectedGreetingFile.endsWith("00-default.md") &&
										overview?.files.greetings[0]?.file !== selectedGreetingFile && (
										<ConfirmButton className="drawer-btn danger" disabled={busy} confirmText={t("确认删除")} onConfirm={() => deleteGreeting(selectedGreetingFile)}>
											<IconTrash size={13} /> {t("删除此分支")}
										</ConfirmButton>
									)}
								</div>
							</div>
						)}

						{section === "ui" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								<div className="ws-quick-actions">
									{uiRules.map((r, i) => (
										<button
											key={`${r.id ?? i}`}
											type="button"
											className={`ws-pill-btn ${selectedUiIdx === i ? "primary" : ""}`}
											onClick={() => void selectUiRule(i)}
										>
											{r.scriptName || t("规则 #{n}", { n: i + 1 })}
										</button>
									))}
								</div>
								{!activeUiRule ? (
									<div className="fs-empty-state">{t("当前工作区暂无 ui/rules.json 显示正则规则。")}</div>
								) : (
									<>
										<div className="v3-lore-grid">
											<div className="v3-field">
												<label>{t("规则名称")}</label>
												<input
													type="text"
													value={activeUiRule.scriptName}
													onChange={(e) =>
														setUiRules((prev) =>
															prev.map((r, i) => (i === selectedUiIdx ? { ...r, scriptName: e.target.value } : r)),
														)
													}
												/>
											</div>
											<div className="v3-field">
												<label>{t("匹配正则 (findRegex)")}</label>
												<input
													type="text"
													value={activeUiRule.findRegex}
													onChange={(e) =>
														setUiRules((prev) =>
															prev.map((r, i) => (i === selectedUiIdx ? { ...r, findRegex: e.target.value } : r)),
														)
													}
												/>
											</div>
										</div>
										<div style={{ display: "flex", gap: 10, fontSize: 12.5 }}>
											<label style={{ display: "flex", alignItems: "center", gap: 4 }}>
												<input
													type="checkbox"
													checked={!activeUiRule.disabled}
													onChange={(e) =>
														setUiRules((prev) =>
															prev.map((r, i) => (i === selectedUiIdx ? { ...r, disabled: !e.target.checked } : r)),
														)
													}
												/>
												{t("启用规则")}
											</label>
											{activeUiRule.templateFile && (
												<span className="v3-badge">{`ui/${activeUiRule.templateFile}`}</span>
											)}
										</div>
										<textarea
											className="v3-lore-textarea"
											style={{ minHeight: 320 }}
											value={uiTemplateText}
											onChange={(e) => setUiTemplateText(e.target.value)}
											spellCheck={false}
										/>
										<div style={{ display: "flex", gap: 8 }}>
											<button type="button" className="drawer-btn spv2-modal-ok" disabled={busy} onClick={() => void saveUiRule()}>
												<IconSave size={13} /> {t("保存规则与模板")}
											</button>
											<button type="button" className="drawer-btn" disabled={busy} onClick={() => void openLivePreview()}>
												{t("沙箱实时预览")}
											</button>
										</div>
									</>
								)}
							</div>
						)}

						{section === "scripts" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								<div className="ws-quick-actions">
									{scripts.map((s, i) => (
										<button
											key={s.id}
											type="button"
											className={`ws-pill-btn ${selectedScriptIdx === i ? "primary" : ""}`}
											onClick={() => void selectScript(i)}
										>
											{s.name}
										</button>
									))}
								</div>
								{!activeScript ? (
									<div className="fs-empty-state">{t("当前工作区暂无 scripts/ 扩展脚本。")}</div>
								) : (
									<>
										<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
											<span className="v3-badge">{`scripts/${activeScript.file}`}</span>
											<label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12.5 }}>
												<input
													type="checkbox"
													checked={activeScript.enabled}
													onChange={(e) =>
														setScripts((prev) =>
															prev.map((s, i) => (i === selectedScriptIdx ? { ...s, enabled: e.target.checked } : s)),
														)
													}
												/>
												{t("启用脚本")}
											</label>
										</div>
										<textarea
											className="v3-lore-textarea"
											style={{ minHeight: 360 }}
											value={scriptCode}
											onChange={(e) => setScriptCode(e.target.value)}
											spellCheck={false}
										/>
										<div>
											<button type="button" className="drawer-btn spv2-modal-ok" disabled={busy} onClick={() => void saveScript()}>
												<IconSave size={13} /> {t("保存脚本")}
											</button>
										</div>
									</>
								)}
							</div>
						)}

						{section === "export" && (
							<div style={{ display: "flex", flexDirection: "column", gap: 16, maxWidth: 740 }}>
								{/* 1. 静态体检 */}
								<div className="v3-lib-card">
									<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
										<strong>{t("工作区静态体检")}</strong>
										<button type="button" className="ws-pill-btn primary" disabled={busy} onClick={() => void runCheck()}>
											{t("运行体检")}
										</button>
									</div>
									{checkResult ? (
										<div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5 }}>
											<div>
												{checkResult.ok
													? t("体检通过：世界书 {lore} 篇 · HTML {html} 个 · 脚本 {js} 个 · 正则 {rx} 条", {
															lore: checkResult.checked.loreFiles,
															html: checkResult.checked.htmlTemplates,
															js: checkResult.checked.scriptFiles,
															rx: checkResult.checked.regexRules,
														})
													: t("发现 {err} 项错误、{warn} 项警告", {
															err: checkResult.errors.length,
															warn: checkResult.warnings.length,
														})}
											</div>
											{[...checkResult.errors, ...checkResult.warnings].map((iss, i) => (
												<div key={i} style={{ color: iss.severity === "error" ? "var(--danger)" : "var(--warn)" }}>
													[{iss.file}] {iss.message}
												</div>
											))}
										</div>
									) : (
										<div className="field-hint">{t("校验 card.json、世界书 YAML Frontmatter、正则编译、HTML 标签与 JS 语法。")}</div>
									)}
								</div>

								{/* 2. 打包回角色卡库 / 导出下载 */}
								<div className="v3-lib-card">
									<strong>{t("打包回角色卡库 / 导出酒馆兼容卡")}</strong>
									<div className="v3-lore-grid">
										<div className="v3-field">
											<label>{t("输出格式")}</label>
											<select value={packFormat} onChange={(e) => setPackFormat(e.target.value as "png" | "json")}>
												<option value="png">{t("PNG 角色卡（双 chunk V3/V2 无损）")}</option>
												<option value="json">{t("JSON 角色卡")}</option>
											</select>
										</div>
										<div className="v3-field">
											<label>{t("世界书打入策略")}</label>
											<select value={packLoreMode} onChange={(e) => setPackLoreMode(e.target.value as "card" | "all" | "none")}>
												<option value="all">{t("合并工作区全部世界书")}</option>
												<option value="card">{t("仅打入卡自带世界书 (lore/card)")}</option>
												<option value="none">{t("不打入世界书")}</option>
											</select>
										</div>
										<div className="v3-field">
											<label>{t("入库文件名（另存时）")}</label>
											<input type="text" value={packStem} onChange={(e) => setPackStem(e.target.value)} />
										</div>
									</div>
									<label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
										<input type="checkbox" checked={packOverwrite} onChange={(e) => setPackOverwrite(e.target.checked)} />
										{t("覆盖原来源原包（不勾选则另存为新版本，不破坏原包）")}
									</label>
									<div className="v3-lib-actions">
										<button type="button" className="drawer-btn spv2-modal-ok" disabled={busy} onClick={() => void runPackToLibrary()}>
											<IconSave size={13} /> {t("打包回角色卡库")}
										</button>
										<button type="button" className="drawer-btn" disabled={busy} onClick={() => void runDownloadExport()}>
											<IconDownload size={13} /> {t("导出下载")}
										</button>
									</div>
								</div>

								{/* 2b. 整工作区迁移包导出（含进度/会话/状态/记忆） */}
								<div className="v3-lib-card">
									<strong>{t("导出完整工作区迁移包（.liyuan-ws.zip）")}</strong>
									<div className="field-hint">
										{t("打包当前工作区全部文件、正文章节、双模式会话记录、世界状态、前情摘要与记忆，适合跨设备完整迁移。")}
									</div>
									<label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
										<input
											type="checkbox"
											checked={archiveIncludeHistory}
											onChange={(e) => setArchiveIncludeHistory(e.target.checked)}
										/>
										{t("一并包含版本历史仓（.liyuan/repo/，体积会略增）")}
									</label>
									<div className="v3-lib-actions">
										<button type="button" className="drawer-btn" disabled={busy} onClick={() => void runDownloadArchive()}>
											<IconDownload size={13} /> {t("导出整工作区 (.zip)")}
										</button>
									</div>
								</div>

								{/* 3. 工作区版本历史 */}
								<div className="v3-lib-card">
									<strong>{t("工作区版本历史（.liyuan/repo/）")}</strong>
									{checkpoints.length === 0 ? (
										<div className="field-hint">{t("尚无版本记录。扮演、写作或手动修改文件后都会自动记一条。")}</div>
									) : (
										<>
											{checkpoints.slice(0, 12).map((cp, idx) => (
												<div key={cp.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, paddingTop: 6, borderTop: "1px dashed var(--hairline)" }}>
													<div style={{ fontSize: 12 }}>
														<strong>{cp.message || cp.id}</strong>{" "}
														<span className="v3-badge">{t("{n} 个文件", { n: cp.fileCount })}</span>{" "}
														<span style={{ color: "var(--text-soft)" }}>{new Date(cp.at).toLocaleString()}</span>
													</div>
													<div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
														<ConfirmButton className="ws-pill-btn" disabled={busy || idx === 0} confirmText={t("确认仅恢复设定")} onConfirm={() => runRestoreCheckpoint(cp.id, "card")}>
															{t("仅恢复设定")}
														</ConfirmButton>
														<ConfirmButton className="ws-pill-btn" disabled={busy || idx === 0} confirmText={t("确认恢复全部")} onConfirm={() => runRestoreCheckpoint(cp.id, "all")}>
															{t("恢复全部")}
														</ConfirmButton>
													</div>
												</div>
											))}
											{checkpoints.length > 12 && (
												<div className="field-hint" style={{ paddingTop: 6 }}>
													{t("仅显示最近 12 条（共 {n} 条，完整时间线与 Diff 可在「历史」面板查看）", { n: checkpoints.length })}
												</div>
											)}
										</>
									)}
								</div>
							</div>
						)}
					</main>
				</div>
			)}

			{preview && (
				<div className="ws-modal-backdrop" onClick={() => setPreview(null)}>
					<div className="ws-modal-card" style={{ width: "min(860px, 95vw)", height: "82vh" }} onClick={(e) => e.stopPropagation()}>
						<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
							<h4 className="ws-modal-title">{t("卡面沙箱实时预览")}</h4>
							<button type="button" className="icon-act" onClick={() => setPreview(null)} aria-label={t("关闭")}>
								<IconClose size={15} />
							</button>
						</div>
						{preview.loading ? (
							<div className="fs-empty-state">{t("正在构建预览沙箱…")}</div>
						) : preview.error ? (
							<div className="v3-check-banner error">{preview.error}</div>
						) : (
							<iframe
								style={{ flex: 1, width: "100%", border: "1px solid var(--border)", borderRadius: 8 }}
								src={preview.url}
								sandbox={CARD_PREVIEW_SANDBOX}
								title={t("卡面沙箱实时预览")}
							/>
						)}
						<PreviewEventList events={previewEvents} />
					</div>
				</div>
			)}
		</div>
	);
}
