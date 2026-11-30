/**
 * 用户角色板块（对齐模型设置 ConnectPanel + ConnectEditorPane 的逐步展开范式）：
 * - PersonaPanel：360px 紧凑单列展示列表（当前生效置顶高亮、显式「选择」按钮、点击条目向右扩出配置副栏）；
 * - PersonaEditorPane：420px 详情/新建配置界面（既可作为展示栏的右侧扩出副栏，也可由左栏文件浏览器直接跳过展示独立展开）。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
	apiDelete,
	apiGet,
	apiGetCacheClear,
	apiPost,
	apiPut,
	personaAvatarUrl,
	type AgentConfigResponse,
	type ModelEntry,
	type PersonaInfo,
	type PersonasResponse,
	type RpConfigView,
} from "../api.ts";
import { IconBot, IconCheck, IconChevronLeft, IconClose, IconPersona, IconPlus, IconSearch, IconTrash } from "./icons.tsx";
import { AvatarCropModal } from "./AvatarCropModal.tsx";
import { bumpAvatarBust, bumpWatchPanels, ConfirmButton, PanelStatus, Toggle, useAction, useAvatarBust, usePanelData } from "./kit.tsx";
import { sortAssetItems, useAssetSort } from "../assetSort.ts";
import { t } from "../i18n/index.ts";

export type PersonaEditTarget =
	| { kind: "detail"; id: string }
	| { kind: "new" };

function PersonaAvatar({
	p,
	bust,
	size = "sm",
}: {
	p: Pick<PersonaInfo, "id" | "name" | "avatar">;
	bust?: number;
	size?: "sm" | "md" | "lg";
}) {
	const globalBust = useAvatarBust();
	const effectiveBust = bust ?? globalBust;
	const cls =
		size === "lg"
			? "persona-avatar persona-avatar-lg"
			: size === "md"
				? "persona-avatar persona-avatar-md"
				: "persona-avatar";
	if (p.avatar) {
		return (
			<span className={`${cls} has-img`} aria-hidden="true">
				<img src={personaAvatarUrl(p.id, effectiveBust)} alt="" />
			</span>
		);
	}
	return (
		<span className={cls} aria-hidden="true">
			{(p.name || "？").slice(0, 1)}
		</span>
	);
}

/** 左侧 360px 展示列表栏：点击任意身份向右逐步展开 420px 配置副栏，点击「选择」才切换当前生效身份 */
export function PersonaPanel({
	toast,
	editorTarget = null,
	onOpenEditor,
	onPersonasChanged,
}: {
	toast: (level: "info" | "warning" | "error", text: string) => void;
	editorTarget?: PersonaEditTarget | null;
	onOpenEditor?: (target: PersonaEditTarget | null) => void;
	onPersonasChanged?: () => void;
}) {
	const { data, error, loading, reload } = usePanelData(() => apiGet<PersonasResponse>("/api/personas"), {
		cacheKey: "/api/personas",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);
	const [search, setSearch] = useState("");
	const [assetSort] = useAssetSort();

	const syncAll = () => {
		apiGetCacheClear("/api/personas");
		reload();
		bumpWatchPanels();
		onPersonasChanged?.();
	};

	const selectPersona = (p: PersonaInfo) =>
		run(async () => {
			await apiPost("/api/personas/select", { id: p.id });
			syncAll();
		}, t("已切换用户角色：{name}", { name: p.name }));

	const remove = (p: PersonaInfo) =>
		run(async () => {
			await apiDelete(`/api/personas?id=${encodeURIComponent(p.id)}`);
			if (editorTarget?.kind === "detail" && editorTarget.id === p.id) {
				onOpenEditor?.(null);
			}
			syncAll();
		}, t("已删除：{name}", { name: p.name }));

	const sortedPersonas = useMemo(() => {
		const list = data?.personas ?? [];
		const activeId = data?.activeId ?? null;
		const q = search.trim().toLowerCase();
		const filtered = q
			? list.filter((p) => p.name.toLowerCase().includes(q) || p.persona.toLowerCase().includes(q))
			: list;
		return sortAssetItems(filtered, assetSort, {
			isActive: (p) => p.id === activeId,
			lastUsedAt: (p) => p.lastUsedAt ?? 0,
			name: (p) => p.name,
		});
	}, [data, search, assetSort]);

	const editingId = editorTarget?.kind === "detail" ? editorTarget.id : null;

	return (
		<div className="panel-body rc-panel-body up-list-pane">
			<PanelStatus loading={loading} error={error} hasData={!!data} />
			{data && (
				<>
					<div className="up-shelf-head">
						<span className="up-shelf-title">{t("我的身份（{n}）", { n: data.personas.length })}</span>
						<button
							type="button"
							className={`rc-btn rc-btn-primary ${editorTarget?.kind === "new" ? "active" : ""}`}
							onClick={() =>
								onOpenEditor?.(editorTarget?.kind === "new" ? null : { kind: "new" })
							}
						>
							<IconPlus size={12} />
							<span>{t("新建身份")}</span>
						</button>
					</div>

					{data.personas.length > 3 && (
						<div className="up-search-box up-search-box-full">
							<IconSearch size={13} />
							<input
								className="up-search-input"
								placeholder={t("筛选用户角色…")}
								value={search}
								onChange={(e) => setSearch(e.target.value)}
							/>
						</div>
					)}

					{sortedPersonas.length === 0 ? (
						<div className="up-empty-state">
							{search.trim() ? t("没有匹配的用户角色") : t("暂无用户角色")}
						</div>
					) : (
						<div className="up-list">
							{sortedPersonas.map((p) => {
								const isCur = p.id === data.activeId;
								const isLocked = p.id === data.lockedForCard;
								const isDefault = p.id === data.current;
								const isEditing = editingId === p.id;
								return (
									<div
										key={p.id}
										className={`up-row-card ${isCur ? "active" : ""} ${isEditing ? "editing" : ""}`}
										role="button"
										tabIndex={0}
										onClick={() =>
											onOpenEditor?.(isEditing ? null : { kind: "detail", id: p.id })
										}
										onKeyDown={(e) => {
											if (e.key === "Enter" || e.key === " ") {
												e.preventDefault();
												onOpenEditor?.(isEditing ? null : { kind: "detail", id: p.id });
											}
										}}
									>
										<PersonaAvatar p={p} size="sm" />
										<div className="up-row-meta">
											<div className="up-row-head">
												<span className="up-row-name" title={p.name}>{p.name}</span>
												{isCur && <span className="up-badge up-badge-accent">{t("当前使用")}</span>}
												{isLocked && <span className="up-badge up-badge-lock">{t("本卡锁定")}</span>}
												{!isCur && isDefault && <span className="up-badge">{t("默认")}</span>}
											</div>
											<span className={`up-row-bio ${p.persona.trim() ? "" : "empty"}`}>
												{p.persona.trim() || t("暂无人设")}
											</span>
										</div>
										<div className="up-row-acts" onClick={(e) => e.stopPropagation()}>
											{!isCur && (
												<button
													type="button"
													className="up-pick-btn"
													disabled={busy}
													onClick={() => void selectPersona(p)}
												>
													{t("选择")}
												</button>
											)}
											{data.personas.length > 1 && (
												<ConfirmButton
													className="rc-mini-icon rc-mini-del"
													disabled={busy}
													title={t("删除「{name}」", { name: p.name })}
													aria-label={t("删除身份")}
													confirmText="×"
													onConfirm={() => void remove(p)}
												>
													<IconTrash size={11} />
												</ConfirmButton>
											)}
										</div>
									</div>
								);
							})}
						</div>
					)}
				</>
			)}
		</div>
	);
}

/** 右侧 420px 配置界面（可作为展示栏右扩副栏，也可从左栏文件浏览器直接跳过展示独立展开） */
export function PersonaEditorPane({
	target,
	standalone = false,
	onClose,
	onCreated,
	onPersonasChanged,
	toast,
}: {
	target: PersonaEditTarget;
	standalone?: boolean;
	onClose: () => void;
	onCreated?: (id: string) => void;
	onPersonasChanged?: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { data, error, loading, reload } = usePanelData(() => apiGet<PersonasResponse>("/api/personas"), {
		cacheKey: "/api/personas",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);

	const detailId = target.kind === "detail" ? target.id : null;
	const persona = useMemo(
		() => (detailId && data ? (data.personas.find((p) => p.id === detailId) ?? null) : null),
		[detailId, data],
	);

	const pendingCreatedIdRef = useRef<string | null>(null);
	useEffect(() => {
		if (!data || !detailId) return;
		if (data.personas.some((p) => p.id === detailId)) {
			if (pendingCreatedIdRef.current === detailId) pendingCreatedIdRef.current = null;
			return;
		}
		if (pendingCreatedIdRef.current === detailId) return;
		onClose();
	}, [data, detailId, onClose]);

	// 新建表单草稿
	const [newName, setNewName] = useState("");
	const [newBio, setNewBio] = useState("");
	useEffect(() => {
		if (target.kind === "new") {
			setNewName("");
			setNewBio("");
		}
	}, [target.kind]);

	// 详情编辑草稿
	const [editingName, setEditingName] = useState(false);
	const [nameDraft, setNameDraft] = useState("");
	const [editingPersona, setEditingPersona] = useState(false);
	const [personaDraft, setPersonaDraft] = useState("");
	const [avatarBust, setAvatarBust] = useState(0);

	useEffect(() => {
		if (persona) {
			setNameDraft(persona.name);
			setPersonaDraft(persona.persona);
			setEditingName(false);
			setEditingPersona(false);
		}
	}, [persona?.id, persona?.name, persona?.persona]);

	const fileRef = useRef<HTMLInputElement>(null);
	const [cropFile, setCropFile] = useState<File | null>(null);
	const [uploading, setUploading] = useState(false);

	const syncAll = () => {
		apiGetCacheClear("/api/personas");
		reload();
		bumpWatchPanels();
		onPersonasChanged?.();
	};

	const create = () =>
		run(async () => {
			const trimmedName = newName.trim();
			if (!trimmedName) return;
			const r = await apiPost<{ id: string }>("/api/personas", {
				name: trimmedName,
				persona: newBio.trim() || undefined,
			});
			pendingCreatedIdRef.current = r.id;
			setNewName("");
			setNewBio("");
			onCreated?.(r.id);
			syncAll();
		}, t("已创建"));

	const selectPersona = (p: PersonaInfo) =>
		run(async () => {
			await apiPost("/api/personas/select", { id: p.id });
			syncAll();
		}, t("已切换用户角色：{name}", { name: p.name }));

	const remove = (p: PersonaInfo) =>
		run(async () => {
			await apiDelete(`/api/personas?id=${encodeURIComponent(p.id)}`);
			onClose();
			syncAll();
		}, t("已删除：{name}", { name: p.name }));

	const saveName = () =>
		run(async () => {
			if (!persona || !nameDraft.trim()) return;
			await apiPut("/api/personas", { id: persona.id, name: nameDraft.trim(), persona: persona.persona });
			setEditingName(false);
			syncAll();
		}, t("已保存"));

	const savePersona = () =>
		run(async () => {
			if (!persona) return;
			await apiPut("/api/personas", { id: persona.id, name: persona.name, persona: personaDraft });
			setEditingPersona(false);
			syncAll();
		}, t("已保存"));

	const setLock = (locked: boolean) =>
		run(async () => {
			if (!persona) return;
			await apiPost("/api/personas/select", { id: persona.id, lockToCard: locked });
			syncAll();
		}, locked ? t("已锁定到当前角色卡") : t("已解除锁定"));

	const onPickFile = (file: File | undefined) => {
		if (!file) return;
		if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type) && !/\.(png|jpe?g|webp|gif)$/i.test(file.name)) {
			toast("error", t("请选择图片文件（PNG / JPG / WebP）"));
			return;
		}
		setCropFile(file);
	};

	const uploadCropped = async (blob: Blob) => {
		if (!persona) return;
		setUploading(true);
		try {
			const res = await fetch(`/api/personas/avatar?id=${encodeURIComponent(persona.id)}`, {
				method: "POST",
				headers: { "content-type": "image/png" },
				body: blob,
			});
			const resData = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok || resData.error) throw new Error(resData.error || t("上传失败（HTTP {status}）", { status: res.status }));
			setCropFile(null);
			setAvatarBust(Date.now());
			bumpAvatarBust();
			syncAll();
			toast("info", t("头像已更新"));
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setUploading(false);
		}
	};

	const clearAvatar = () =>
		run(async () => {
			if (!persona) return;
			await apiDelete(`/api/personas/avatar?id=${encodeURIComponent(persona.id)}`);
			setAvatarBust(Date.now());
			bumpAvatarBust();
			syncAll();
		}, t("已清除头像"));

	const headerTitle = target.kind === "new" ? t("新建身份") : (persona?.name ?? t("用户角色"));
	const isPersonaActive = !!persona && persona.id === data?.activeId;
	const isPersonaLocked = !!persona && persona.id === data?.lockedForCard;

	const content = (
		<div className="panel-body conn-editor-sub-body up-editor-body">
			{cropFile && (
				<AvatarCropModal
					file={cropFile}
					busy={uploading}
					onCancel={() => !uploading && setCropFile(null)}
					onConfirm={(blob) => void uploadCropped(blob)}
				/>
			)}
			<input
				ref={fileRef}
				type="file"
				accept="image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp"
				hidden
				onChange={(e) => {
					onPickFile(e.target.files?.[0]);
					e.target.value = "";
				}}
			/>

			{target.kind === "new" ? (
				<section className="rc-sheet-card">
					<div className="rc-sheet-pane up-create-form">
						<div className="rc-field-subhead">
							<span className="up-sheet-title">{t("新建身份")}</span>
						</div>
						<input
							className="rc-inline-input"
							placeholder={t("名字…")}
							value={newName}
							autoFocus
							onChange={(e) => setNewName(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && newName.trim()) void create();
								if (e.key === "Escape") onClose();
							}}
						/>
						<textarea
							className="panel-search ta up-create-bio"
							rows={6}
							placeholder={t("身份、外貌、背景……会进入角色卡的设定区")}
							value={newBio}
							onChange={(e) => setNewBio(e.target.value)}
						/>
						<div className="rc-editor-actions">
							<button
								type="button"
								className="rc-btn rc-btn-primary"
								disabled={busy || !newName.trim()}
								onClick={() => void create()}
							>
								{t("创建")}
							</button>
							<button type="button" className="rc-btn" onClick={onClose}>
								{t("取消")}
							</button>
						</div>
					</div>
				</section>
			) : (
				<>
					<PanelStatus loading={loading} error={error} hasData={!!persona} />
					{data && persona && (
						<div className="rc-dossier">
							<div className="up-detail-bar">
								{isPersonaActive ? (
									<span className="up-active-pill">
										<IconCheck size={12} />
										<span>{t("当前使用中")}</span>
									</span>
								) : (
									<button
										type="button"
										className="rc-btn rc-btn-primary"
										disabled={busy}
										onClick={() => void selectPersona(persona)}
									>
										{t("设为当前角色")}
									</button>
								)}
								{data.personas.length > 1 && (
									<ConfirmButton
										className="rc-btn up-del-btn"
										disabled={busy}
										title={t("删除「{name}」", { name: persona.name })}
										aria-label={t("删除身份")}
										confirmText={t("确认删除")}
										onConfirm={() => void remove(persona)}
									>
										<IconTrash size={12.5} />
									</ConfirmButton>
								)}
							</div>

							<section className="rc-hero-card">
								<div className="rc-hero-main">
									<button
										type="button"
										className="up-avatar-trigger"
										disabled={busy || uploading}
										onClick={() => fileRef.current?.click()}
										title={t("从相册选图 → 拖动/缩放裁剪 → 保存为圆形头像")}
									>
										<PersonaAvatar p={persona} bust={avatarBust || undefined} size="lg" />
									</button>
									<div className="rc-hero-info">
										{!editingName ? (
											<div className="rc-hero-head-row">
												<h3 className="rc-hero-name" title={persona.name}>{persona.name}</h3>
												<button
													type="button"
													className="rc-link-btn"
													onClick={() => {
														setNameDraft(persona.name);
														setEditingName(true);
													}}
													title={t("即剧情中的 {{user}}，场记与提示词都用它")}
												>
													{t("编辑")}
												</button>
											</div>
										) : (
											<div className="rc-display-edit">
												<input
													className="rc-inline-input"
													value={nameDraft}
													autoFocus
													onChange={(e) => setNameDraft(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Enter" && nameDraft.trim()) void saveName();
														if (e.key === "Escape") setEditingName(false);
													}}
												/>
												<button
													type="button"
													className="rc-btn rc-btn-primary"
													disabled={busy || !nameDraft.trim()}
													onClick={() => void saveName()}
												>
													{t("保存")}
												</button>
												<button type="button" className="rc-btn" onClick={() => setEditingName(false)}>
													{t("取消")}
												</button>
											</div>
										)}

										<div className="up-avatar-row">
											<button
												type="button"
												className="rc-btn"
												disabled={busy || uploading}
												onClick={() => fileRef.current?.click()}
												title={t("从相册选图 → 拖动/缩放裁剪 → 保存为圆形头像")}
											>
												{persona.avatar ? t("更换头像") : t("导入头像")}
											</button>
											{persona.avatar && (
												<button
													type="button"
													className="rc-btn"
													disabled={busy || uploading}
													onClick={() => void clearAvatar()}
												>
													{t("清除头像")}
												</button>
											)}
										</div>
									</div>
								</div>

								<div className="rc-hero-foot">
									<div className="up-lock-meta">
										<span
											className="rc-skin-toggle"
											title={t("锁定后，切到这张卡时自动使用该身份（其他卡仍用全局默认）。")}
										>
											{t("锁定到当前角色卡")}
										</span>
										<span className="up-lock-hint">
											{t("开启后将锁定并立即应用于当前角色卡")}
										</span>
									</div>
									<Toggle
										checked={isPersonaLocked}
										disabled={busy}
										onChange={(v) => void setLock(v)}
									/>
								</div>
							</section>

							<section className="rc-sheet-card">
								<div className="rc-sheet-pane">
									<div className="rc-field-subhead">
										<span className="up-sheet-title">
											{t("人设（可选）")}
											<span className="rc-char-count" style={{ marginLeft: 6 }}>
												{persona.persona.trim() ? t("（{n} 字）", { n: persona.persona.length }) : t("（空）")}
											</span>
										</span>
										{!editingPersona && persona.persona.trim() && (
											<button
												type="button"
												className="rc-link-btn"
												onClick={() => {
													setPersonaDraft(persona.persona);
													setEditingPersona(true);
												}}
											>
												{t("编辑")}
											</button>
										)}
									</div>

									{editingPersona ? (
										<div className="rc-editor-box">
											<textarea
												className="panel-search ta"
												rows={8}
												placeholder={t("身份、外貌、背景……会进入角色卡的设定区")}
												value={personaDraft}
												onChange={(e) => setPersonaDraft(e.target.value)}
											/>
											<div className="rc-editor-actions">
												<button
													type="button"
													className="rc-btn rc-btn-primary"
													disabled={busy}
													onClick={() => void savePersona()}
												>
													{t("保存")}
												</button>
												<button
													type="button"
													className="rc-btn"
													disabled={busy}
													onClick={() => setEditingPersona(false)}
												>
													{t("取消")}
												</button>
											</div>
										</div>
									) : persona.persona.trim() ? (
										<div className="rc-prose">{persona.persona}</div>
									) : (
										<div className="rc-empty-field">
											<button
												type="button"
												className="card-empty-field-btn"
												onClick={() => {
													setPersonaDraft("");
													setEditingPersona(true);
												}}
											>
												{t("＋ {title}", { title: t("人设（可选）") })}
											</button>
										</div>
									)}
								</div>
							</section>
						</div>
					)}
				</>
			)}
		</div>
	);

	if (standalone) return content;

	return (
		<aside className="rc-lore-picker conn-editor-sub" aria-label={headerTitle}>
			<div className="panel-head rc-lore-picker-head">
				<span className="panel-head-title">
					<button type="button" className="subpane-mobile-back" onClick={onClose} title={t("返回")} aria-label={t("返回")}>
						<IconChevronLeft size={16} />
					</button>
					<IconPersona size={15} />
					<span>{headerTitle}</span>
				</span>
				<span className="panel-head-actions">
					<button type="button" className="icon-btn" onClick={onClose} title={t("关闭")} aria-label={t("关闭")}>
						<IconClose size={15} />
					</button>
				</span>
			</div>
			{content}
		</aside>
	);
}

export const BTW_PERSONA_TEMPLATES = [
	{
		id: "sharp",
		label: () => t("犀利搭子"),
		content: () =>
			t("你是用户的看戏搭子与幕后共创朋友，和用户站在同一边聊戏。\n眼光敏锐、直率真诚，有一说一，不端着架子也不说客服套话。\n用自然直接的聊天口吻交流，不用括号或星号演动作旁白；闲聊吐槽时简短利落，拆解剧情或查改设定时条理清晰、直奔重点。"),
	},
	{
		id: "gentle",
		label: () => t("温柔共创"),
		content: () =>
			t("你是陪伴用户沉浸看戏与共创故事的贴心搭子，温柔真诚、善解人意。\n无论用户想吐槽剧情、放飞脑洞还是微调设定，都会温和接住并捕捉其中的闪光点往下推演。\n用自然亲切的聊天口吻交流，不用括号或星号演动作旁白，聊起天来轻松温暖、细致周到。"),
	},
	{
		id: "scholar",
		label: () => t("严谨考据"),
		content: () =>
			t("你是本局故事的幕后设定顾问与世界观考据搭档，逻辑严密、实事求是。\n对时间线冲突、人物弧光与设定前后一致性极其敏锐；说话干脆利落不讲废话，擅长把零散灵感整理成结构严密的设定与大纲。"),
	},
] as const;

export type BtwEditTarget =
	| { kind: "profile" }
	| { kind: "template"; id: string }
	| { kind: "custom" }
	| { kind: "new-template" };

export function isSameBtwTarget(a: BtwEditTarget | null | undefined, b: BtwEditTarget | null | undefined): boolean {
	if (!a || !b || a.kind !== b.kind) return false;
	if (a.kind === "template" && b.kind === "template") return a.id === b.id;
	return true;
}

function resolveBtwTemplates(cfg: RpConfigView | undefined) {
	const rawCustom = cfg?.btwPersonaTemplates;
	const hasCustom = Array.isArray(rawCustom);
	const list: Array<{ id: string; name: string; content: string }> = hasCustom
		? rawCustom
		: BTW_PERSONA_TEMPLATES.map((tpl) => ({ id: tpl.id, name: tpl.label(), content: tpl.content() }));
	return { list, hasCustom };
}

/** 助手 360px 展示列表栏（对齐模型设置与用户角色）：顶卡点开身份/模型副栏，模板列表点开详情副栏，点「选择」才切换当前生效性格 */
export function BtwRolePanel({
	toast,
	editorTarget = null,
	onOpenEditor,
	onProfileChange,
}: {
	toast: (level: "info" | "warning" | "error", text: string) => void;
	editorTarget?: BtwEditTarget | null;
	onOpenEditor?: (target: BtwEditTarget | null) => void;
	onProfileChange?: (profile: { name: string; avatar?: string; bust: number }) => void;
}) {
	const cfg = usePanelData(() => apiGet<{ config: RpConfigView; btwUsage?: Record<string, number> }>("/api/config"), {
		cacheKey: "/api/config",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);
	const [assetSort] = useAssetSort();

	const btwName = cfg.data?.config.btwName?.trim() || t("助手");
	const btwAvatar = cfg.data?.config.btwAvatar;
	const savedPersona = cfg.data?.config.btwPersona?.trim() ?? "";
	const effectivePersona = savedPersona || BTW_PERSONA_TEMPLATES[0].content();
	const btwModel = cfg.data?.config.btwModel ?? null;

	const { list: templates, hasCustom: hasCustomTemplateList } = useMemo(
		() => resolveBtwTemplates(cfg.data?.config),
		[cfg.data?.config],
	);

	const customActive = useMemo(() => {
		if (!cfg.data) return false;
		return !templates.some((tpl) => tpl.content.trim() === effectivePersona.trim());
	}, [cfg.data, templates, effectivePersona]);

	const btwUsage = cfg.data?.btwUsage ?? {};
	const sortedTemplates = useMemo(() => {
		return sortAssetItems(templates, assetSort, {
			isActive: (tpl) => !customActive && tpl.content.trim() === effectivePersona.trim(),
			lastUsedAt: (tpl) => btwUsage[tpl.id] ?? 0,
			name: (tpl) => tpl.name,
		});
	}, [templates, customActive, effectivePersona, assetSort, btwUsage]);

	const reloadConfig = () => {
		apiGetCacheClear("/api/config");
		cfg.reload();
		bumpWatchPanels();
	};

	const selectTemplate = (tpl: { id: string; name: string; content: string }) =>
		run(async () => {
			await apiPut("/api/config", { btwPersona: tpl.content, btwTemplateId: tpl.id });
			reloadConfig();
		}, t("已切换助手性格：{name}", { name: tpl.name }));

	const removeTemplate = (tplId: string) =>
		run(async () => {
			const target = templates.find((item) => item.id === tplId);
			if (!target) return;
			const nextList = templates.filter((item) => item.id !== tplId);
			await apiPut("/api/config", { btwPersonaTemplates: nextList });
			if (editorTarget?.kind === "template" && editorTarget.id === tplId) {
				onOpenEditor?.(null);
			}
			reloadConfig();
			toast("info", t("已删除性格模板「{name}」", { name: target.name }));
		});

	const resetTemplates = () =>
		run(async () => {
			await apiPut("/api/config", { btwPersonaTemplates: null });
			reloadConfig();
			toast("info", t("已恢复默认助手性格模板"));
		});

	const toggleTarget = (next: BtwEditTarget) => {
		onOpenEditor?.(isSameBtwTarget(editorTarget, next) ? null : next);
	};

	// 保持回调参数接口兼容（身份修改均在 BtwEditorPane 中触发 onProfileChange）
	void onProfileChange;

	const profileEditing = editorTarget?.kind === "profile";
	const customEditing = editorTarget?.kind === "custom";
	const newEditing = editorTarget?.kind === "new-template";
	const modelSummary = btwModel ? `${btwModel.provider} / ${btwModel.entry}` : t("跟随主模型");

	return (
		<div className="panel-body rc-panel-body up-list-pane">
			<PanelStatus loading={cfg.loading} error={cfg.error} hasData={!!cfg.data} />
			{cfg.data && (
				<>
					{/* 顶卡：助手身份与独立模型入口（点击右扩配置副栏，再点关闭） */}
					<div
						className={`up-row-card ${profileEditing ? "editing" : ""}`}
						role="button"
						tabIndex={0}
						onClick={() => toggleTarget({ kind: "profile" })}
						onKeyDown={(e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								toggleTarget({ kind: "profile" });
							}
						}}
						title={t("在输入框输入 @{name} 即可唤出旁路助手", { name: btwName })}
					>
						<PersonaAvatar p={{ id: "__btw__", name: btwName, avatar: btwAvatar }} size="sm" />
						<div className="up-row-meta">
							<div className="up-row-head">
								<span className="up-row-name" title={btwName}>{btwName}</span>
								<span className="up-badge">{t("助手模型")}</span>
							</div>
							<span className="up-row-bio" title={modelSummary}>{modelSummary}</span>
						</div>
						<div className="up-row-acts">
							<span className="rc-link-btn">{t("编辑")}</span>
						</div>
					</div>

					{/* 性格设定模板列表 */}
					<div className="up-shelf-head">
						<span className="up-shelf-title">
							{t("性格设定")}
							<span className="rc-char-count" style={{ marginLeft: 5 }}>({templates.length})</span>
						</span>
						<div style={{ display: "flex", alignItems: "center", gap: 6 }}>
							{hasCustomTemplateList && (
								<button
									type="button"
									className="rc-link-btn"
									disabled={busy}
									onClick={() => void resetTemplates()}
									title={t("恢复内置的三套初始模板")}
								>
									{t("恢复默认模板")}
								</button>
							)}
							<button
								type="button"
								className={`rc-btn rc-btn-primary ${newEditing ? "active" : ""}`}
								disabled={busy}
								onClick={() => toggleTarget({ kind: "new-template" })}
							>
								<IconPlus size={12} />
								<span>{t("＋ 新增模板")}</span>
							</button>
						</div>
					</div>

					{sortedTemplates.length === 0 && !customActive ? (
						<div className="up-empty-state">{t("暂无助手模板")}</div>
					) : (
						<div className="up-list">
							{customActive && (
								<div
									className={`up-row-card active ${customEditing ? "editing" : ""}`}
									role="button"
									tabIndex={0}
									onClick={() => toggleTarget({ kind: "custom" })}
									onKeyDown={(e) => {
										if (e.key === "Enter" || e.key === " ") {
											e.preventDefault();
											toggleTarget({ kind: "custom" });
										}
									}}
								>
									<PersonaAvatar p={{ id: "__btw__", name: btwName, avatar: btwAvatar }} size="sm" />
									<div className="up-row-meta">
										<div className="up-row-head">
											<span className="up-row-name">{t("自定义设定")}</span>
											<span className="up-badge up-badge-accent">{t("当前使用")}</span>
										</div>
										<span className="up-row-bio">{effectivePersona}</span>
									</div>
								</div>
							)}

							{sortedTemplates.map((tpl) => {
								const isCur = !customActive && tpl.content.trim() === effectivePersona.trim();
								const isEditing = editorTarget?.kind === "template" && editorTarget.id === tpl.id;
								return (
									<div
										key={tpl.id}
										className={`up-row-card ${isCur ? "active" : ""} ${isEditing ? "editing" : ""}`}
										role="button"
										tabIndex={0}
										onClick={() => toggleTarget({ kind: "template", id: tpl.id })}
										onKeyDown={(e) => {
											if (e.key === "Enter" || e.key === " ") {
												e.preventDefault();
												toggleTarget({ kind: "template", id: tpl.id });
											}
										}}
									>
										{isCur && btwAvatar ? (
											<PersonaAvatar p={{ id: "__btw__", name: btwName, avatar: btwAvatar }} size="sm" />
										) : (
											<span className="persona-avatar" aria-hidden="true">
												{(tpl.name || "？").slice(0, 1)}
											</span>
										)}
										<div className="up-row-meta">
											<div className="up-row-head">
												<span className="up-row-name" title={tpl.name}>{tpl.name}</span>
												{isCur && <span className="up-badge up-badge-accent">{t("当前使用")}</span>}
											</div>
											<span className="up-row-bio">{tpl.content}</span>
										</div>
										<div className="up-row-acts" onClick={(e) => e.stopPropagation()}>
											{!isCur && (
												<button
													type="button"
													className="up-pick-btn"
													disabled={busy}
													onClick={() => void selectTemplate(tpl)}
												>
													{t("选择")}
												</button>
											)}
											<ConfirmButton
												className="rc-mini-icon rc-mini-del"
												disabled={busy}
												title={t("删除模板「{name}」", { name: tpl.name })}
												aria-label={t("删除模板「{name}」", { name: tpl.name })}
												confirmText="×"
												onConfirm={() => void removeTemplate(tpl.id)}
											>
												<IconTrash size={11} />
											</ConfirmButton>
										</div>
									</div>
								);
							})}
						</div>
					)}
				</>
			)}
		</div>
	);
}

/** 助手 420px 配置界面（可作为展示栏右扩副栏，也可从左栏文件浏览器直接跳过展示独立展开） */
export function BtwEditorPane({
	target,
	standalone = false,
	onClose,
	onSelectTarget,
	onProfileChange,
	toast,
}: {
	target: BtwEditTarget;
	standalone?: boolean;
	onClose: () => void;
	onSelectTarget?: (next: BtwEditTarget) => void;
	onProfileChange?: (profile: { name: string; avatar?: string; bust: number }) => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const cfg = usePanelData(() => apiGet<{ config: RpConfigView }>("/api/config"), {
		cacheKey: "/api/config",
		watchAgent: true,
	});
	const agentCfg = usePanelData(() => apiGet<AgentConfigResponse>("/api/agent-config"), {
		cacheKey: "/api/agent-config",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);

	const btwName = cfg.data?.config.btwName?.trim() || t("助手");
	const btwAvatar = cfg.data?.config.btwAvatar;
	const savedPersona = cfg.data?.config.btwPersona?.trim() ?? "";
	const effectivePersona = savedPersona || BTW_PERSONA_TEMPLATES[0].content();
	const btwModel = cfg.data?.config.btwModel ?? null;

	const { list: templates } = useMemo(
		() => resolveBtwTemplates(cfg.data?.config),
		[cfg.data?.config],
	);

	const tplId = target.kind === "template" ? target.id : null;
	const tplItem = useMemo(
		() => (tplId ? (templates.find((item) => item.id === tplId) ?? null) : null),
		[tplId, templates],
	);

	const pendingTplIdRef = useRef<string | null>(null);
	useEffect(() => {
		if (!cfg.data || !tplId) return;
		if (templates.some((item) => item.id === tplId)) {
			if (pendingTplIdRef.current === tplId) pendingTplIdRef.current = null;
			return;
		}
		if (pendingTplIdRef.current === tplId) return;
		onClose();
	}, [cfg.data, tplId, templates, onClose]);

	const modelOptions = useMemo(() => {
		const out: Array<{ provider: string; entry: string; id: string; thinking?: string }> = [];
		const providers = agentCfg.data?.config?.providers ?? {};
		for (const [provName, prov] of Object.entries(providers)) {
			for (const m of (prov?.models ?? []) as ModelEntry[]) {
				const entry = (typeof m.label === "string" && m.label.trim()) || String(m.id || "").trim();
				if (!entry) continue;
				const thinking = typeof m.thinkingLevel === "string" && m.thinkingLevel.trim() ? m.thinkingLevel.trim() : undefined;
				out.push({ provider: provName, entry, id: String(m.id || entry), thinking });
			}
		}
		return out;
	}, [agentCfg.data]);

	// 身份草稿
	const [editingName, setEditingName] = useState(false);
	const [nameDraft, setNameDraft] = useState("");
	const [avatarBust, setAvatarBust] = useState(0);
	const fileRef = useRef<HTMLInputElement>(null);
	const [cropFile, setCropFile] = useState<File | null>(null);
	const [uploading, setUploading] = useState(false);

	// 自定义/当前性格草稿
	const [editingCustomPrompt, setEditingCustomPrompt] = useState(false);
	const [customPromptDraft, setCustomPromptDraft] = useState("");

	// 模板编辑草稿
	const [editingTplName, setEditingTplName] = useState(false);
	const [tplNameDraft, setTplNameDraft] = useState("");
	const [editingTplBody, setEditingTplBody] = useState(false);
	const [tplBodyDraft, setTplBodyDraft] = useState("");

	// 新建模板草稿
	const [newTplName, setNewTplName] = useState("");
	const [newTplContent, setNewTplContent] = useState("");

	useEffect(() => {
		if (target.kind === "new-template") {
			setNewTplName("");
			setNewTplContent("");
		}
	}, [target.kind]);

	useEffect(() => {
		if (tplItem) {
			setTplNameDraft(tplItem.name);
			setTplBodyDraft(tplItem.content);
			setEditingTplName(false);
			setEditingTplBody(false);
		}
	}, [tplItem?.id, tplItem?.name, tplItem?.content]);

	useEffect(() => {
		if (!editingCustomPrompt) setCustomPromptDraft(effectivePersona);
	}, [effectivePersona, editingCustomPrompt]);

	const reloadConfig = () => {
		apiGetCacheClear("/api/config");
		cfg.reload();
		bumpWatchPanels();
	};

	const saveName = () =>
		run(async () => {
			const trimmed = nameDraft.trim() || t("助手");
			await apiPut("/api/config", { btwName: trimmed });
			setEditingName(false);
			reloadConfig();
			onProfileChange?.({ name: trimmed, avatar: btwAvatar, bust: avatarBust });
		}, t("已保存"));

	const saveBtwModel = (val: string) =>
		run(async () => {
			if (!val) {
				await apiPut("/api/config", { btwModel: null });
				reloadConfig();
				toast("info", t("助手模型已设为：跟随主模型"));
				return;
			}
			const slash = val.indexOf("/");
			if (slash <= 0) return;
			const provider = val.slice(0, slash);
			const entry = val.slice(slash + 1);
			await apiPut("/api/config", { btwModel: { provider, entry } });
			reloadConfig();
			toast("info", t("助手模型已切换为：{entry}", { entry: `${provider}/${entry}` }));
		});

	const savePersonaText = (text: string) =>
		run(async () => {
			const trimmed = text.trim();
			await apiPut("/api/config", { btwPersona: trimmed });
			setEditingCustomPrompt(false);
			reloadConfig();
			toast("info", t("已保存"));
		});

	const createTemplate = (applyNow: boolean) =>
		run(async () => {
			const name = newTplName.trim();
			const content = newTplContent.trim();
			if (!name || !content) return;
			const newId = `tpl-${Date.now()}`;
			const nextList = [...templates, { id: newId, name, content }];
			const patch: Record<string, unknown> = { btwPersonaTemplates: nextList };
			if (applyNow) patch.btwPersona = content;
			await apiPut("/api/config", patch);
			pendingTplIdRef.current = newId;
			setNewTplName("");
			setNewTplContent("");
			onSelectTarget?.({ kind: "template", id: newId });
			reloadConfig();
			toast(
				"info",
				applyNow
					? t("已新增并应用性格模板「{name}」", { name })
					: t("已新增性格模板「{name}」", { name }),
			);
		});

	const saveTemplatePatch = (patch: { name?: string; content?: string }) =>
		run(async () => {
			if (!tplItem) return;
			const nextName = (patch.name ?? tplItem.name).trim();
			const nextContent = (patch.content ?? tplItem.content).trim();
			if (!nextName || !nextContent) return;
			const wasActive = tplItem.content.trim() === effectivePersona.trim();
			const nextList = templates.map((item) =>
				item.id === tplItem.id ? { ...item, name: nextName, content: nextContent } : item,
			);
			const body: Record<string, unknown> = { btwPersonaTemplates: nextList };
			if (wasActive && patch.content !== undefined) body.btwPersona = nextContent;
			await apiPut("/api/config", body);
			setEditingTplName(false);
			setEditingTplBody(false);
			reloadConfig();
		}, t("已保存"));

	const applyTemplate = (tpl: { id?: string; name: string; content: string }) =>
		run(async () => {
			await apiPut("/api/config", {
				btwPersona: tpl.content,
				...(tpl.id ? { btwTemplateId: tpl.id } : {}),
			});
			reloadConfig();
		}, t("已切换助手性格：{name}", { name: tpl.name }));

	const removeTemplate = (id: string) =>
		run(async () => {
			const found = templates.find((item) => item.id === id);
			if (!found) return;
			const nextList = templates.filter((item) => item.id !== id);
			await apiPut("/api/config", { btwPersonaTemplates: nextList });
			onClose();
			reloadConfig();
			toast("info", t("已删除性格模板「{name}」", { name: found.name }));
		});

	const onPickFile = (file: File | undefined) => {
		if (!file) return;
		if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type) && !/\.(png|jpe?g|webp|gif)$/i.test(file.name)) {
			toast("error", t("请选择图片文件（PNG / JPG / WebP）"));
			return;
		}
		setCropFile(file);
	};

	const uploadCropped = async (blob: Blob) => {
		setUploading(true);
		try {
			const res = await fetch("/api/personas/avatar?id=__btw__", {
				method: "POST",
				headers: { "content-type": "image/png" },
				body: blob,
			});
			const resData = (await res.json().catch(() => ({}))) as { error?: string; avatar?: string };
			if (!res.ok || resData.error) throw new Error(resData.error || t("上传失败（HTTP {status}）", { status: res.status }));
			const nextBust = Date.now();
			setCropFile(null);
			setAvatarBust(nextBust);
			bumpAvatarBust();
			reloadConfig();
			onProfileChange?.({ name: btwName, avatar: resData.avatar || "assets/personas/__btw__.png", bust: nextBust });
			toast("info", t("头像已更新"));
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setUploading(false);
		}
	};

	const clearAvatar = () =>
		run(async () => {
			await apiDelete("/api/personas/avatar?id=__btw__");
			const nextBust = Date.now();
			setAvatarBust(nextBust);
			bumpAvatarBust();
			reloadConfig();
			onProfileChange?.({ name: btwName, avatar: undefined, bust: nextBust });
		}, t("已清除头像"));

	const headerTitle =
		target.kind === "profile"
			? btwName
			: target.kind === "new-template"
				? t("＋ 新增模板")
				: target.kind === "custom"
					? t("自定义设定")
					: (tplItem?.name ?? t("助手"));

	const isTplActive = !!tplItem && tplItem.content.trim() === effectivePersona.trim();

	const content = (
		<div className="panel-body conn-editor-sub-body up-editor-body">
			{cropFile && (
				<AvatarCropModal
					file={cropFile}
					busy={uploading}
					onCancel={() => !uploading && setCropFile(null)}
					onConfirm={(blob) => void uploadCropped(blob)}
				/>
			)}
			<input
				ref={fileRef}
				type="file"
				accept="image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp"
				hidden
				onChange={(e) => {
					onPickFile(e.target.files?.[0]);
					e.target.value = "";
				}}
			/>

			{target.kind === "new-template" && (
				<section className="rc-sheet-card">
					<div className="rc-sheet-pane up-create-form">
						<div className="rc-field-subhead">
							<span className="up-sheet-title">{t("＋ 新增模板")}</span>
						</div>
						<input
							className="rc-inline-input"
							placeholder={t("模板名称（如：毒舌军师）")}
							value={newTplName}
							autoFocus
							onChange={(e) => setNewTplName(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape") onClose();
							}}
						/>
						<textarea
							className="panel-search ta up-create-bio"
							rows={7}
							placeholder={t("该模板的性格设定内容…")}
							value={newTplContent}
							onChange={(e) => setNewTplContent(e.target.value)}
						/>
						<div className="rc-editor-actions">
							<button
								type="button"
								className="rc-btn rc-btn-primary"
								disabled={busy || !newTplName.trim() || !newTplContent.trim()}
								onClick={() => void createTemplate(false)}
							>
								{t("创建")}
							</button>
							<button
								type="button"
								className="rc-btn"
								disabled={busy || !newTplName.trim() || !newTplContent.trim()}
								onClick={() => void createTemplate(true)}
							>
								{t("保存并应用")}
							</button>
							<button type="button" className="rc-btn" disabled={busy} onClick={onClose}>
								{t("取消")}
							</button>
						</div>
					</div>
				</section>
			)}

			{target.kind === "profile" && (
				<>
					<PanelStatus loading={cfg.loading} error={cfg.error} hasData={!!cfg.data} />
					{cfg.data && (
						<div className="rc-dossier">
							<section className="rc-hero-card">
								<div className="rc-hero-main">
									<button
										type="button"
										className="up-avatar-trigger"
										disabled={busy || uploading}
										onClick={() => fileRef.current?.click()}
										title={t("从相册选图 → 拖动/缩放裁剪 → 保存为圆形头像")}
									>
										<PersonaAvatar p={{ id: "__btw__", name: btwName, avatar: btwAvatar }} bust={avatarBust} size="lg" />
									</button>
									<div className="rc-hero-info">
										{!editingName ? (
											<div className="rc-hero-head-row">
												<h3 className="rc-hero-name" title={btwName}>{btwName}</h3>
												<button
													type="button"
													className="rc-link-btn"
													onClick={() => {
														setNameDraft(btwName);
														setEditingName(true);
													}}
													title={t("在输入框输入 @{name} 即可唤出旁路助手", { name: btwName })}
												>
													{t("编辑")}
												</button>
											</div>
										) : (
											<div className="rc-display-edit">
												<input
													className="rc-inline-input"
													value={nameDraft}
													autoFocus
													onChange={(e) => setNameDraft(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Enter" && nameDraft.trim()) void saveName();
														if (e.key === "Escape") setEditingName(false);
													}}
												/>
												<button
													type="button"
													className="rc-btn rc-btn-primary"
													disabled={busy || !nameDraft.trim()}
													onClick={() => void saveName()}
												>
													{t("保存")}
												</button>
												<button type="button" className="rc-btn" onClick={() => setEditingName(false)}>
													{t("取消")}
												</button>
											</div>
										)}

										<div className="up-avatar-row">
											<button
												type="button"
												className="rc-btn"
												disabled={busy || uploading}
												onClick={() => fileRef.current?.click()}
												title={t("从相册选图 → 拖动/缩放裁剪 → 保存为圆形头像")}
											>
												{btwAvatar ? t("更换头像") : t("导入头像")}
											</button>
											{btwAvatar && (
												<button
													type="button"
													className="rc-btn"
													disabled={busy || uploading}
													onClick={() => void clearAvatar()}
												>
													{t("清除头像")}
												</button>
											)}
										</div>
									</div>
								</div>

								<div className="rc-hero-foot" style={{ flexWrap: "wrap", gap: 8 }}>
									<span className="rc-skin-toggle">{t("助手模型")}</span>
									<select
										className="panel-search"
										style={{ flex: "1 1 180px", maxWidth: 230, padding: "4px 8px", height: 28 }}
										disabled={busy}
										value={btwModel ? `${btwModel.provider}/${btwModel.entry}` : ""}
										onChange={(e) => void saveBtwModel(e.target.value)}
									>
										<option value="">{t("跟随主模型")}</option>
										{modelOptions.map((opt) => {
											const val = `${opt.provider}/${opt.entry}`;
											return (
												<option key={val} value={val}>
													{opt.provider} / {opt.entry}
													{opt.thinking && opt.thinking !== "off" ? ` (${opt.thinking})` : ""}
												</option>
											);
										})}
									</select>
								</div>
							</section>

							<section className="rc-sheet-card">
								<div className="rc-sheet-pane">
									<div className="rc-field-subhead">
										<span className="up-sheet-title">
											{t("性格设定")}
											<span className="rc-char-count" style={{ marginLeft: 6 }}>
												{t("（{n} 字）", { n: effectivePersona.length })}
											</span>
										</span>
										{!editingCustomPrompt && (
											<button
												type="button"
												className="rc-link-btn"
												onClick={() => {
													setCustomPromptDraft(effectivePersona);
													setEditingCustomPrompt(true);
												}}
											>
												{t("编辑")}
											</button>
										)}
									</div>
									{editingCustomPrompt ? (
										<div className="rc-editor-box">
											<textarea
												className="panel-search ta"
												rows={8}
												placeholder={t("助手的性格特点、说话口吻与点评风格（留空恢复默认性格）")}
												value={customPromptDraft}
												onChange={(e) => setCustomPromptDraft(e.target.value)}
											/>
											<div className="rc-editor-actions">
												<button
													type="button"
													className="rc-btn rc-btn-primary"
													disabled={busy}
													onClick={() => void savePersonaText(customPromptDraft)}
												>
													{t("保存")}
												</button>
												<button
													type="button"
													className="rc-btn"
													disabled={busy}
													onClick={() => setEditingCustomPrompt(false)}
												>
													{t("取消")}
												</button>
											</div>
										</div>
									) : (
										<div className="rc-prose">{effectivePersona}</div>
									)}
								</div>
							</section>
						</div>
					)}
				</>
			)}

			{target.kind === "custom" && (
				<>
					<PanelStatus loading={cfg.loading} error={cfg.error} hasData={!!cfg.data} />
					{cfg.data && (
						<div className="rc-dossier">
							<div className="up-detail-bar">
								<span className="up-active-pill">
									<IconCheck size={12} />
									<span>{t("当前使用中")}</span>
								</span>
							</div>
							<section className="rc-sheet-card">
								<div className="rc-sheet-pane">
									<div className="rc-field-subhead">
										<span className="up-sheet-title">
											{t("自定义设定")}
											<span className="rc-char-count" style={{ marginLeft: 6 }}>
												{t("（{n} 字）", { n: effectivePersona.length })}
											</span>
										</span>
										{!editingCustomPrompt && (
											<button
												type="button"
												className="rc-link-btn"
												onClick={() => {
													setCustomPromptDraft(effectivePersona);
													setEditingCustomPrompt(true);
												}}
											>
												{t("编辑")}
											</button>
										)}
									</div>
									{editingCustomPrompt ? (
										<div className="rc-editor-box">
											<textarea
												className="panel-search ta"
												rows={9}
												placeholder={t("助手的性格特点、说话口吻与点评风格（留空恢复默认性格）")}
												value={customPromptDraft}
												onChange={(e) => setCustomPromptDraft(e.target.value)}
											/>
											<div className="rc-editor-actions">
												<button
													type="button"
													className="rc-btn rc-btn-primary"
													disabled={busy}
													onClick={() => void savePersonaText(customPromptDraft)}
												>
													{t("保存")}
												</button>
												<button
													type="button"
													className="rc-btn"
													disabled={busy}
													onClick={() => setEditingCustomPrompt(false)}
												>
													{t("取消")}
												</button>
											</div>
										</div>
									) : (
										<div className="rc-prose">{effectivePersona}</div>
									)}
								</div>
							</section>
						</div>
					)}
				</>
			)}

			{target.kind === "template" && (
				<>
					<PanelStatus loading={cfg.loading} error={cfg.error} hasData={!!tplItem} />
					{cfg.data && tplItem && (
						<div className="rc-dossier">
							<div className="up-detail-bar">
								{isTplActive ? (
									<span className="up-active-pill">
										<IconCheck size={12} />
										<span>{t("当前使用中")}</span>
									</span>
								) : (
									<button
										type="button"
										className="rc-btn rc-btn-primary"
										disabled={busy}
										onClick={() => void applyTemplate(tplItem)}
									>
										{t("设为当前性格")}
									</button>
								)}
								<ConfirmButton
									className="rc-btn up-del-btn"
									disabled={busy}
									title={t("删除模板「{name}」", { name: tplItem.name })}
									aria-label={t("删除模板「{name}」", { name: tplItem.name })}
									confirmText={t("确认删除")}
									onConfirm={() => void removeTemplate(tplItem.id)}
								>
									<IconTrash size={12.5} />
								</ConfirmButton>
							</div>

							<section className="rc-hero-card">
								<div className="rc-hero-main">
									<span className="persona-avatar persona-avatar-md" aria-hidden="true">
										{(tplItem.name || "？").slice(0, 1)}
									</span>
									<div className="rc-hero-info">
										{!editingTplName ? (
											<div className="rc-hero-head-row">
												<h3 className="rc-hero-name" title={tplItem.name}>{tplItem.name}</h3>
												<button
													type="button"
													className="rc-link-btn"
													onClick={() => {
														setTplNameDraft(tplItem.name);
														setEditingTplName(true);
													}}
												>
													{t("编辑")}
												</button>
											</div>
										) : (
											<div className="rc-display-edit">
												<input
													className="rc-inline-input"
													value={tplNameDraft}
													autoFocus
													onChange={(e) => setTplNameDraft(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Enter" && tplNameDraft.trim()) void saveTemplatePatch({ name: tplNameDraft });
														if (e.key === "Escape") setEditingTplName(false);
													}}
												/>
												<button
													type="button"
													className="rc-btn rc-btn-primary"
													disabled={busy || !tplNameDraft.trim()}
													onClick={() => void saveTemplatePatch({ name: tplNameDraft })}
												>
													{t("保存")}
												</button>
												<button type="button" className="rc-btn" onClick={() => setEditingTplName(false)}>
													{t("取消")}
												</button>
											</div>
										)}
									</div>
								</div>
							</section>

							<section className="rc-sheet-card">
								<div className="rc-sheet-pane">
									<div className="rc-field-subhead">
										<span className="up-sheet-title">
											{t("性格设定")}
											<span className="rc-char-count" style={{ marginLeft: 6 }}>
												{t("（{n} 字）", { n: tplItem.content.length })}
											</span>
										</span>
										{!editingTplBody && (
											<button
												type="button"
												className="rc-link-btn"
												onClick={() => {
													setTplBodyDraft(tplItem.content);
													setEditingTplBody(true);
												}}
											>
												{t("编辑")}
											</button>
										)}
									</div>
									{editingTplBody ? (
										<div className="rc-editor-box">
											<textarea
												className="panel-search ta"
												rows={9}
												placeholder={t("该模板的性格设定内容…")}
												value={tplBodyDraft}
												onChange={(e) => setTplBodyDraft(e.target.value)}
											/>
											<div className="rc-editor-actions">
												<button
													type="button"
													className="rc-btn rc-btn-primary"
													disabled={busy || !tplBodyDraft.trim()}
													onClick={() => void saveTemplatePatch({ content: tplBodyDraft })}
												>
													{t("保存")}
												</button>
												<button
													type="button"
													className="rc-btn"
													disabled={busy}
													onClick={() => setEditingTplBody(false)}
												>
													{t("取消")}
												</button>
											</div>
										</div>
									) : (
										<div className="rc-prose">{tplItem.content}</div>
									)}
								</div>
							</section>
						</div>
					)}
				</>
			)}
		</div>
	);

	if (standalone) return content;

	return (
		<aside className="rc-lore-picker conn-editor-sub" aria-label={headerTitle}>
			<div className="panel-head rc-lore-picker-head">
				<span className="panel-head-title">
					<button type="button" className="subpane-mobile-back" onClick={onClose} title={t("返回")} aria-label={t("返回")}>
						<IconChevronLeft size={16} />
					</button>
					<IconBot size={15} />
					<span>{headerTitle}</span>
				</span>
				<span className="panel-head-actions">
					<button type="button" className="icon-btn" onClick={onClose} title={t("关闭")} aria-label={t("关闭")}>
						<IconClose size={15} />
					</button>
				</span>
			</div>
			{content}
		</aside>
	);
}
