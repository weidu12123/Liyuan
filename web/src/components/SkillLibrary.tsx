/**
 * 技能库面板（读写 /api/stage-skills —— 与引擎 scanSkillFiles 共用 `skills/<目录>/SKILL.md`）：
 * 保存后下一拍装载即生效；支持新建、导入/导出 .md、展开预览正文与对模型显隐开关。
 */

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { apiDelete, apiGet, apiPost, downloadText } from "../api.ts";
import { IconChevronLeft, IconDownload, IconPencil, IconPlus, IconTrash, IconUploads } from "./icons.tsx";
import { bumpWatchPanels, ConfirmButton, PanelRefreshContext, SearchInput, Toggle, usePanelManualRefreshTick, useWatchPanelsTick } from "./kit.tsx";
import { t } from "../i18n/index.ts";

type Scope = "global" | "card";
type SkillMode = "roleplay" | "agent" | "authoring";
type SkillGuard = "new-story" | "rp-beat";
type StageSkill = {
	dir: string;
	name: string;
	description: string;
	chars: number;
	body: string;
	disabled: boolean;
	scope: Scope;
	shadowed?: boolean;
	shadowedBy?: Scope;
	mode?: SkillMode;
	guard?: SkillGuard;
};
type EditState = {
	dir: string | null;
	name: string;
	description: string;
	body: string;
	scope: Scope;
	mode?: SkillMode;
	guard?: SkillGuard;
};

/** 从导入的 .md 解析可选 frontmatter 与正文 */
function parseImportedSkillMd(
	raw: string,
	fallbackName: string,
): { name: string; description: string; body: string; mode?: SkillMode; guard?: SkillGuard } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
	if (!m) {
		return { name: fallbackName, description: "", body: raw.trim() };
	}
	const head = m[1];
	const pick = (k: string) => new RegExp(`^${k}:\\s*(.*)$`, "m").exec(head)?.[1]?.trim().replace(/^["']|["']$/g, "") ?? "";
	const rawMode = pick("mode");
	const rawGuard = pick("guard");
	const mode: SkillMode | undefined =
		rawMode === "roleplay" || rawMode === "agent" || rawMode === "authoring" ? rawMode : undefined;
	const guard: SkillGuard | undefined =
		rawGuard === "new-story" || rawGuard === "rp-beat" ? rawGuard : undefined;
	return {
		name: pick("name") || fallbackName,
		description: pick("description"),
		body: m[2].trim(),
		...(mode ? { mode } : {}),
		...(guard ? { guard } : {}),
	};
}

export function SkillLibrary({
	toast,
	onBackToPresets,
}: {
	toast: (level: "info" | "warning" | "error", text: string) => void;
	onBackToPresets?: () => void;
}) {
	const [skills, setSkills] = useState<StageSkill[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [edit, setEdit] = useState<EditState | null>(null);
	const [expandedKey, setExpandedKey] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const [busy, setBusy] = useState(false);
	const [defaultScope, setDefaultScope] = useState<Scope>("global");
	const fileRef = useRef<HTMLInputElement>(null);
	const agentTick = useContext(PanelRefreshContext);
	const panelTick = useWatchPanelsTick();
	const manualTick = usePanelManualRefreshTick();

	const reload = useCallback(async () => {
		try {
			const r = await apiGet<{ skills: StageSkill[]; defaultScope: Scope }>("/api/stage-skills", { bypassCache: true });
			setSkills(r.skills);
			setDefaultScope(r.defaultScope);
			setError(null);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, []);

	useEffect(() => {
		void reload();
	}, [reload, agentTick, panelTick, manualTick]);

	const save = async () => {
		if (!edit) return;
		setBusy(true);
		try {
			await apiPost("/api/stage-skills", {
				dir: edit.dir ?? undefined,
				scope: edit.scope,
				name: edit.name,
				description: edit.description,
				body: edit.body,
				mode: edit.mode ?? null,
				guard: edit.guard ?? null,
			});
			toast("info", t("已保存，下一拍装载即生效"));
			setEdit(null);
			await reload();
			bumpWatchPanels();
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const setExposed = async (s: StageSkill, exposed: boolean) => {
		setBusy(true);
		try {
			// 开启带 guard 的推演文档时，自动关闭同 guard 的互斥文档，避免双份 rp-beat/new-story 冲突
			if (exposed && s.guard && skills) {
				const siblings = skills.filter(
					(other) =>
						other.guard === s.guard &&
						!other.disabled &&
						!(other.dir === s.dir && other.scope === s.scope),
				);
				for (const other of siblings) {
					await apiPost("/api/stage-skills", {
						dir: other.dir,
						scope: other.scope,
						name: other.name,
						description: other.description,
						body: other.body,
						disabled: true,
					});
				}
			}
			await apiPost("/api/stage-skills", {
				dir: s.dir,
				scope: s.scope,
				name: s.name,
				description: s.description,
				body: s.body,
				disabled: !exposed,
			});
			await reload();
			bumpWatchPanels();
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const remove = async (dir: string, scope: Scope) => {
		setBusy(true);
		try {
			await apiDelete(`/api/stage-skills?dir=${encodeURIComponent(dir)}&scope=${scope}`);
			toast("info", t("已删除「{name}」", { name: dir }));
			if (edit?.dir === dir && edit.scope === scope) setEdit(null);
			await reload();
			bumpWatchPanels();
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const handleImportMd = async (file: File) => {
		try {
			const raw = await file.text();
			const baseName = file.name.replace(/\.md$/i, "").trim() || "skill";
			const parsed = parseImportedSkillMd(raw, baseName);
			setEdit({
				dir: null,
				name: parsed.name,
				description: parsed.description,
				body: parsed.body,
				scope: defaultScope,
				...(parsed.mode ? { mode: parsed.mode } : {}),
				...(parsed.guard ? { guard: parsed.guard } : {}),
			});
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			if (fileRef.current) fileRef.current.value = "";
		}
	};

	const exportSkillMd = (s: StageSkill) => {
		const fm = [
			"---",
			`name: ${s.name}`,
			...(s.description ? [`description: ${s.description}`] : []),
			...(s.mode ? [`mode: ${s.mode}`] : []),
			...(s.guard ? [`guard: ${s.guard}`] : []),
			...(s.disabled ? ["disable-model-invocation: true"] : []),
			"---",
			"",
			s.body,
		].join("\n");
		downloadText(`${s.name || s.dir}.md`, fm);
	};

	const renderForm = () => {
		if (!edit) return null;
		return (
			<div className="skill-edit-form">
				<label className="field-label">{t("适用范围")}</label>
				<select
					className="panel-search"
					aria-label={t("技能适用范围")}
					value={edit.scope}
					disabled={busy || edit.dir !== null}
					onChange={(e) => setEdit({ ...edit, scope: e.target.value as Scope })}
				>
					{defaultScope === "card" && <option value="card">{t("当前工作区")}</option>}
					<option value="global">{t("全局")}</option>
				</select>
				<label className="field-label" style={{ marginTop: 8 }}>
					{t("名称（模型用它点名 skill_read）")}
				</label>
				<input
					className="panel-search"
					value={edit.name}
					disabled={busy}
					placeholder={t("如：打斗、我的文风")}
					onChange={(e) => setEdit({ ...edit, name: e.target.value })}
				/>
				<label className="field-label" style={{ marginTop: 8 }}>
					{t("简要说明（检索触发面）")}
				</label>
				<input
					className="panel-search"
					value={edit.description}
					disabled={busy}
					placeholder={t("只写什么时候用（触发场面）；别写做法摘要——模型会照摘要走捷径不读正文")}
					onChange={(e) => setEdit({ ...edit, description: e.target.value })}
				/>
				<label className="field-label" style={{ marginTop: 8 }}>
					{t("适用模式")}
				</label>
				<select
					className="panel-search"
					aria-label={t("适用模式")}
					value={edit.mode === "agent" ? "authoring" : (edit.mode ?? "")}
					disabled={busy}
					onChange={(e) => {
						const v = e.target.value;
						setEdit({
							...edit,
							mode: v === "roleplay" || v === "authoring" || v === "agent" ? v : undefined,
						});
					}}
				>
					<option value="">{t("双模式通用")}</option>
					<option value="roleplay">{t("仅扮演模式")}</option>
					<option value="authoring">{t("仅写作模式")}</option>
				</select>
				<label className="field-label" style={{ marginTop: 8 }}>
					{t("推演守卫（开启后纳入提示词节点 2 管理）")}
				</label>
				<select
					className="panel-search"
					aria-label={t("推演守卫")}
					value={edit.guard ?? ""}
					disabled={busy}
					onChange={(e) => {
						const v = e.target.value;
						setEdit({
							...edit,
							guard: v === "rp-beat" || v === "new-story" ? v : undefined,
						});
					}}
				>
					<option value="">{t("无守卫（普通按需技能）")}</option>
					<option value="rp-beat">{t("扮演前必读（rp-beat）")}</option>
					<option value="new-story">{t("写新章前必读（new-story）")}</option>
				</select>
				<label className="field-label" style={{ marginTop: 8 }}>
					{t("正文")}
				</label>
				<textarea
					className="panel-search ta preset-block-ta"
					rows={12}
					spellCheck={false}
					value={edit.body}
					disabled={busy}
					placeholder={t("写给模型看的正文：何时用/怎么写/一两段示范。Markdown。")}
					onChange={(e) => setEdit({ ...edit, body: e.target.value })}
				/>
				<div className="panel-row list-toolbar skill-edit-acts">
					<button
						className="drawer-btn save-btn"
						disabled={busy || !edit.name.trim() || !edit.description.trim() || !edit.body.trim()}
						title={!edit.description.trim() ? t("请先填写简要说明（模型靠它决定何时读取该技能）") : undefined}
						onClick={() => void save()}
					>
						{t("保存")}
					</button>
					<button className="drawer-btn" disabled={busy} onClick={() => setEdit(null)}>
						{t("取消")}
					</button>
				</div>
			</div>
		);
	};

	const filteredSkills = (skills ?? []).filter((s) => {
		const q = query.trim().toLowerCase();
		if (!q) return true;
		return (
			s.name.toLowerCase().includes(q) ||
			s.description.toLowerCase().includes(q) ||
			(s.guard ?? "").toLowerCase().includes(q)
		);
	});

	return (
		<div className="panel-body">
			<section className="sp-section">
				<div className="panel-row list-toolbar" style={{ marginBottom: 10 }}>
					{onBackToPresets && (
						<button
							type="button"
							className="drawer-btn"
							disabled={busy}
							onClick={onBackToPresets}
						>
							<IconChevronLeft size={14} />
							<span>{t("返回提示词")}</span>
						</button>
					)}
					<button
						type="button"
						className="drawer-btn save-btn"
						disabled={busy || !!edit}
						onClick={() => setEdit({ dir: null, name: "", description: "", body: "", scope: defaultScope })}
					>
						<IconPlus size={14} />
						<span>{t("新建技能")}</span>
					</button>
					<button
						type="button"
						className="drawer-btn"
						disabled={busy || !!edit}
						onClick={() => fileRef.current?.click()}
					>
						<IconUploads size={14} />
						<span>{t("导入 .md")}</span>
					</button>
					<input
						ref={fileRef}
						type="file"
						accept=".md,text/markdown"
						hidden
						onChange={(e) => {
							const f = e.target.files?.[0];
							if (f) void handleImportMd(f);
						}}
					/>
				</div>
				{skills && skills.length > 4 && !edit && (
					<div style={{ marginBottom: 10 }}>
						<SearchInput value={query} onChange={setQuery} placeholder={t("搜索技能名、说明或守卫…")} />
					</div>
				)}

				{error && <div className="panel-error">{error}</div>}
				{skills && skills.length === 0 && !edit && (
					<div className="sp-empty">{t("还没有 skill。点「新建」写第一个（写作方法/场面写法/文风示范都可以）。")}</div>
				)}

				{edit && edit.dir === null && renderForm()}

				<div className="skill-card-list">
					{filteredSkills.map((s) => {
						const rowKey = `${s.scope}:${s.dir}`;
						const isEditing = Boolean(edit && edit.dir === s.dir && edit.scope === s.scope);
						const isExpanded = expandedKey === rowKey;
						const scopeLabel = s.scope === "card" ? t("当前工作区") : t("全局");
						const shadowedLabel = s.shadowedBy === "card" ? t("已被工作区覆盖") : t("已被覆盖");
						const guardLabel =
							s.guard === "rp-beat"
								? t("扮演守卫")
								: s.guard === "new-story"
									? t("写作守卫")
									: null;
						const modeLabel =
							s.mode === "roleplay"
								? t("扮演")
								: s.mode === "authoring" || s.mode === "agent"
									? t("写作")
									: null;
						if (isEditing) {
							return <div key={rowKey}>{renderForm()}</div>;
						}
						return (
							<div key={rowKey} className={`skill-card-item ${!s.disabled ? "on" : "muted"}`}>
								<div className="skill-card-head">
									<button
										type="button"
										className="skill-card-main"
										onClick={() => setExpandedKey(isExpanded ? null : rowKey)}
									>
										<div className="skill-card-title-row">
											<span className="skill-card-name">{s.name}</span>
											<span className={`skill-scope-badge ${s.scope}`}>{scopeLabel}</span>
											{guardLabel && <span className="skill-scope-badge">{guardLabel}</span>}
											{modeLabel && !guardLabel && <span className="skill-scope-badge">{modeLabel}</span>}
											{s.shadowed && <span className="skill-scope-badge shadowed">{shadowedLabel}</span>}
											<span className="skill-card-chars">{t("{n} 字", { n: s.chars.toLocaleString() })}</span>
										</div>
										{s.description && <div className="skill-card-desc">{s.description}</div>}
									</button>
									<label
										className="expose-toggle"
										title={t("开＝名字与说明上 skill_read 清单，剧情模型按需读；关＝对模型隐身（本页仍在，随时开回来）")}
									>
										<Toggle checked={!s.disabled} disabled={busy || !!edit} onChange={(v) => void setExposed(s, v)} />
									</label>
								</div>

								{isExpanded && (
									<div className="skill-card-body">
										<pre className="skill-card-preview">{s.body}</pre>
										<div className="skill-card-acts">
											<button
												type="button"
												className="act"
												disabled={busy || !!edit}
												onClick={() =>
													setEdit({
														dir: s.dir,
														name: s.name,
														description: s.description,
														body: s.body,
														scope: s.scope,
														...(s.mode ? { mode: s.mode } : {}),
														...(s.guard ? { guard: s.guard } : {}),
													})
												}
											>
												<IconPencil size={12} /> {t("编辑")}
											</button>
											<button type="button" className="act" onClick={() => exportSkillMd(s)}>
												<IconDownload size={12} /> {t("导出 .md")}
											</button>
											<ConfirmButton
												className="act"
												disabled={busy || !!edit}
												confirmText={t("确认删除")}
												onConfirm={() => void remove(s.dir, s.scope)}
											>
												<IconTrash size={12} /> {t("删除")}
											</ConfirmButton>
										</div>
									</div>
								)}
							</div>
						);
					})}
				</div>
			</section>
		</div>
	);
}
