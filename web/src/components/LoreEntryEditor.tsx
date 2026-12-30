/**
 * V3 世界书单条 .md 文件（YAML Frontmatter + 正文）结构化编辑器。
 *
 * 用于 FileViewerCenter（点击工作区 `lore/<书>/*.md` 或共享世界书库 `.md` 时直出），
 * 支持「表单视图」与「原始 .md 源码」一键切换，保持所有 ST/V3 高级字段（raw_extra）无损往返。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	fetchWorkspaceLoreEntry,
	fsDelete,
	fsWriteFile,
	saveWorkspaceLoreEntry,
	type FsScope,
	type WorkspaceLoreEntryDoc,
} from "../api.ts";
import { ConfirmButton, useAction } from "./kit.tsx";
import { IconQuoteRef, IconSave, IconTrash } from "./icons.tsx";
import { t } from "../i18n/index.ts";
import "./WorkspaceV3.css";

const POSITIONS = [
	{ value: "before_char", label: () => t("角色卡之前") },
	{ value: "after_char", label: () => t("角色卡之后") },
	{ value: "an_top", label: () => t("作者注之前") },
	{ value: "an_bottom", label: () => t("作者注之后") },
	{ value: "at_depth", label: () => t("按深度插入 (@D)") },
	{ value: "em_top", label: () => t("对话示例之前") },
	{ value: "em_bottom", label: () => t("对话示例之后") },
	{ value: "outlet", label: () => t("具名出口 (Outlet)") },
];

function splitCommaKeys(raw: string): string[] {
	return raw
		.split(/[,，\n]/)
		.map((s) => s.trim())
		.filter(Boolean);
}

export function LoreEntryEditor({
	scope,
	relPath,
	revisionKey,
	busy = false,
	onQuoteRef,
	onSaved,
	onDeleted,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	revisionKey: number;
	busy?: boolean;
	onQuoteRef?: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onSaved: () => void;
	onDeleted: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy: acting, run } = useAction(toast);
	const [loading, setLoading] = useState(true);
	const [mode, setMode] = useState<"form" | "raw">("form");
	const [doc, setDoc] = useState<WorkspaceLoreEntryDoc | null>(null);
	const [keysText, setKeysText] = useState("");
	const [secondaryText, setSecondaryText] = useState("");
	const [rawText, setRawText] = useState("");
	const [savedRaw, setSavedRaw] = useState("");
	const [dirty, setDirty] = useState(false);

	const scopeKind = scope.kind;
	const scopeWorkspace = scope.kind === "workspace" ? scope.workspace : "";
	const scopeLib = scope.kind === "library" ? scope.lib : "";
	const stableScope = useMemo<FsScope>(
		() =>
			scopeKind === "workspace"
				? { kind: "workspace", workspace: scopeWorkspace }
				: { kind: "library", lib: scopeLib as "cards" | "lorebooks" | "presets" },
		[scopeKind, scopeWorkspace, scopeLib],
	);
	const targetKey = `${scopeKind}:${scopeWorkspace}:${scopeLib}:${relPath}`;
	const lastTargetKeyRef = useRef<string>("");
	const dirtyRef = useRef(dirty);
	dirtyRef.current = dirty;
	const toastRef = useRef(toast);
	toastRef.current = toast;

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const res = await fetchWorkspaceLoreEntry(stableScope, relPath);
			setDoc(res.entry);
			setKeysText((res.entry.keys ?? []).join(", "));
			setSecondaryText((res.entry.secondary_keys ?? []).join(", "));
			setRawText(res.raw);
			setSavedRaw(res.raw);
			setDirty(false);
		} catch (e) {
			toastRef.current("error", e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [stableScope, relPath]);

	useEffect(() => {
		const isSameTarget = lastTargetKeyRef.current === targetKey;
		lastTargetKeyRef.current = targetKey;
		// 同一条目正在编辑且有未保存改动时，不因父重渲染或外部 revisionKey 刷新而静默清空草稿
		if (isSameTarget && dirtyRef.current) return;
		void load();
	}, [load, targetKey, revisionKey]);

	const patchDoc = (patch: Partial<WorkspaceLoreEntryDoc>) => {
		setDoc((prev) => (prev ? { ...prev, ...patch } : prev));
		setDirty(true);
	};

	const handleSave = useCallback(() => {
		if (!doc && mode === "form") return;
		return run(async () => {
			if (mode === "raw") {
				await fsWriteFile(scope, relPath, rawText);
				await load();
				onSaved();
				return;
			}
			const nextDoc: WorkspaceLoreEntryDoc = {
				...doc!,
				keys: splitCommaKeys(keysText),
				secondary_keys: splitCommaKeys(secondaryText),
			};
			const res = await saveWorkspaceLoreEntry(scope, relPath, nextDoc);
			setDoc(nextDoc);
			setRawText(res.content);
			setSavedRaw(res.content);
			setDirty(false);
			onSaved();
		}, t("已保存世界书条目"));
	}, [doc, mode, scope, relPath, rawText, keysText, secondaryText, run, load, onSaved]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
				e.preventDefault();
				if (dirty && !acting && !busy) void handleSave();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [dirty, acting, busy, handleSave]);

	const handleDelete = () =>
		run(async () => {
			await fsDelete(scope, relPath);
			onDeleted();
		}, t("已删除世界书条目"));

	if (loading || !doc) {
		return <div className="fs-empty-state">{t("读取世界书条目中…")}</div>;
	}

	const posStr = String(doc.position ?? "before_char");
	const showDepth = posStr === "at_depth" || posStr === "4";
	const showOutlet = posStr === "outlet";

	return (
		<div className="v3-lore-editor">
			<div className="fs-toolbar">
				<div className="fs-toolbar-meta">
					<strong>{doc.title || relPath.split("/").pop()}</strong>
					{dirty && <span className="v3-badge accent">{t("未保存")}</span>}
				</div>
				<div className="fs-toolbar-acts">
					<div className="v3-seg-group">
						<button
							type="button"
							className={`v3-seg-btn ${mode === "form" ? "active" : ""}`}
							onClick={() => {
								if (mode === "form") return;
								if (dirty && !window.confirm(t("源码视图有未保存的修改，切换回表单会丢失源码改动。建议先点保存，确定放弃并切换吗？"))) {
									return;
								}
								if (dirty) {
									setRawText(savedRaw);
									setDirty(false);
								}
								setMode("form");
							}}
						>
							{t("表单视图")}
						</button>
						<button
							type="button"
							className={`v3-seg-btn ${mode === "raw" ? "active" : ""}`}
							onClick={() => {
								if (mode === "raw") return;
								if (dirty && !window.confirm(t("表单视图有未保存的修改，切换到源码不会包含未保存的表单改动。建议先点保存，确定放弃并切换吗？"))) {
									return;
								}
								if (dirty) {
									void load();
								}
								setMode("raw");
							}}
						>
							{t("源码 (.md)")}
						</button>
					</div>
					{onQuoteRef && (
						<button
							type="button"
							className="drawer-btn"
							onClick={() => onQuoteRef(scope, relPath, "file")}
						>
							<IconQuoteRef size={13} /> {t("引用")}
						</button>
					)}
					<button
						type="button"
						className="drawer-btn spv2-modal-ok"
						disabled={acting || busy || !dirty}
						onClick={() => void handleSave()}
					>
						<IconSave size={13} /> {acting ? t("保存中…") : t("保存")}
					</button>
					<ConfirmButton
						className="drawer-btn danger"
						disabled={acting || busy}
						confirmText={t("确认删除")}
						onConfirm={handleDelete}
					>
						<IconTrash size={13} />
					</ConfirmButton>
				</div>
			</div>

			{mode === "raw" ? (
				<textarea
					className="fs-doc-textarea"
					value={rawText}
					onChange={(e) => {
						setRawText(e.target.value);
						setDirty(e.target.value !== savedRaw);
					}}
					spellCheck={false}
				/>
			) : (
				<div className="v3-lore-form">
					<div className="v3-lore-top-row">
						<button
							type="button"
							className={`v3-light-toggle ${doc.constant ? "constant" : "keyword"}`}
							onClick={() => patchDoc({ constant: !doc.constant })}
							title={t("点击切换常驻注入或关键词触发")}
						>
							<span className="v3-light-dot" />
							{doc.constant ? t("常驻注入") : t("关键词触发")}
						</button>
						<label className="ws-pill-btn" style={{ cursor: "pointer" }}>
							<input
								type="checkbox"
								checked={doc.enabled}
								onChange={(e) => patchDoc({ enabled: e.target.checked })}
							/>
							{doc.enabled ? t("已启用") : t("已停用")}
						</label>
						{!doc.constant && (
							<label className="ws-pill-btn" style={{ cursor: "pointer" }}>
								<input
									type="checkbox"
									checked={doc.selective}
									onChange={(e) => patchDoc({ selective: e.target.checked })}
								/>
								{t("同时命中副关键词")}
							</label>
						)}
					</div>

					<div className="v3-lore-grid">
						<div className="v3-field">
							<label>{t("条目名称")}</label>
							<input
								type="text"
								value={doc.title}
								onChange={(e) => patchDoc({ title: e.target.value })}
								placeholder={t("条目名称或注释")}
							/>
						</div>
						<div className="v3-field">
							<label>{t("排序权重")}</label>
							<input
								type="number"
								value={Number.isFinite(doc.order) ? doc.order : 100}
								onChange={(e) => patchDoc({ order: Number(e.target.value) || 0 })}
							/>
						</div>
						<div className="v3-field">
							<label>{t("注入位置")}</label>
							<select
								value={POSITIONS.some((p) => p.value === posStr) ? posStr : "before_char"}
								onChange={(e) => patchDoc({ position: e.target.value })}
							>
								{POSITIONS.map((p) => (
									<option key={p.value} value={p.value}>
										{p.label()}
									</option>
								))}
							</select>
						</div>
						{showDepth && (
							<div className="v3-field">
								<label>{t("注入深度")}</label>
								<input
									type="number"
									min={0}
									value={doc.depth ?? 4}
									onChange={(e) => patchDoc({ depth: Number(e.target.value) || 0 })}
								/>
							</div>
						)}
						{showDepth && (
							<div className="v3-field">
								<label>{t("消息角色")}</label>
								<select
									value={doc.role ?? "system"}
									onChange={(e) =>
										patchDoc({ role: e.target.value as "system" | "user" | "assistant" })
									}
								>
									<option value="system">system</option>
									<option value="user">user</option>
									<option value="assistant">assistant</option>
								</select>
							</div>
						)}
						{showOutlet && (
							<div className="v3-field">
								<label>{t("出口名称 (Outlet)")}</label>
								<input
									type="text"
									value={doc.outlet ?? ""}
									onChange={(e) => patchDoc({ outlet: e.target.value })}
								/>
							</div>
						)}
					</div>

					{!doc.constant && (
						<div className="v3-lore-grid">
							<div className="v3-field">
								<label>{t("主关键词（逗号分隔）")}</label>
								<input
									type="text"
									value={keysText}
									onChange={(e) => {
										setKeysText(e.target.value);
										setDirty(true);
									}}
									placeholder={t("例：青云峰, 剑宗")}
								/>
							</div>
							<div className="v3-field">
								<label>{t("副关键词（可选，逗号分隔）")}</label>
								<input
									type="text"
									value={secondaryText}
									onChange={(e) => {
										setSecondaryText(e.target.value);
										setDirty(true);
									}}
									placeholder={t("配合「同时命中副关键词」生效")}
								/>
							</div>
						</div>
					)}

					<div className="v3-lore-body-wrap">
						<div className="v3-lore-body-head">
							<span>{t("条目正文")}</span>
							<span>{t("{n} 字", { n: doc.content.length })}</span>
						</div>
						<textarea
							className="v3-lore-textarea"
							value={doc.content}
							onChange={(e) => patchDoc({ content: e.target.value })}
							spellCheck={false}
						/>
					</div>
				</div>
			)}
		</div>
	);
}
