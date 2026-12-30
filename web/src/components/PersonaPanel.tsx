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
	type PersonaInfo,
	type PersonasResponse,
} from "../api.ts";
import { IconCheck, IconChevronLeft, IconClose, IconPersona, IconPlus, IconSearch, IconTrash } from "./icons.tsx";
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

/** 右侧 420px 配置界面（作为展示栏右扩副栏） */
export function PersonaEditorPane({
	target,
	hasWorkspace = true,
	onClose,
	onCreated,
	onPersonasChanged,
	toast,
}: {
	target: PersonaEditTarget;
	hasWorkspace?: boolean;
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

								{hasWorkspace && (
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
								)}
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

