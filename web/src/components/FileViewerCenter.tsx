/**
 * 统一文件/文件夹查看与编辑器（中栏主工作区）。
 *
 * 借鉴影坊 WorkspaceViewer + DocEditorView 的清晰范式：
 * - 选中文件夹 → 文件夹画廊（子文件夹卡片 + 媒体缩略图网格 + 文件行列表 + 拖拽上传）
 * - 选中 Markdown / 文本 → 默认渲染阅读，右上角切换源码编辑（Ctrl+S 保存）
 * - 选中图片 → 大图预览 + 键盘 ←/→ 切换 + 底部胶片缩略图条
 * - 选中音视频 → 原生播放器
 * - 统一提供「引用到对话」「在资源管理器中定位」「删除」操作
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	apiGetCacheClear,
	checkWorkspaceApi,
	classifyFsCategoryClient,
	formatFsBytes,
	formatFsDiskPath,
	fsDelete,
	fsMkdir,
	fsOpenInOs,
	fsRawUrl,
	fsReadFile,
	fsTree,
	fsUpload,
	fsWriteFile,
	previewWorkspaceApi,
	type FsScope,
	type FsTreeNode,
	type WorkspaceCheckResult,
} from "../api.ts";
import { buildCardAuthoringPreview, CARD_PREVIEW_SANDBOX, cardPreviewUrl } from "../cardAuthoringPreview.ts";
import { fillPanelTemplate } from "../../../src/panelTemplate.ts";
import type { RpPanel, WorldState } from "../wire.ts";
import { PreviewEventList, type PreviewEvent } from "./PreviewRunner.tsx";
import { LoreEntryEditor } from "./LoreEntryEditor.tsx";
import { JsonExplorerView } from "./JsonExplorerView.tsx";
import "./WorkspaceV3.css";
import { renderMarkdown } from "./ArtifactPanel.tsx";
import { ConfirmButton, useAction } from "./kit.tsx";
import {
	IconChevronLeft,
	IconChevronRight,
	IconClose,
	IconDoc,
	IconDownload,
	IconEdit,
	IconExternalLink,
	IconFolder,
	IconFolderOpen,
	IconMusic,
	IconPlus,
	IconQuoteRef,
	IconRefresh,
	IconSave,
	IconTrash,
	IconUpload,
} from "./icons.tsx";
import { formatFsTooltip, getFsDisplayMeta } from "../fsDisplay.ts";
import { t } from "../i18n/index.ts";

export interface FsSelection {
	scope: FsScope;
	/** 作用域显示名（例如「林晚晴 · 初遇篇」或「资料」） */
	scopeLabel: string;
	/** 相对当前 scope 的正斜杠路径；空串表示该 scope 根目录 */
	relPath: string;
	kind: "file" | "directory";
}

function scopeKeyOf(scope: FsScope): string {
	if (scope.kind === "uploads") return "uploads";
	if (scope.kind === "workspace") return `workspace:${scope.workspace}`;
	return `library:${scope.lib}`;
}

function isLoreMarkdownFile(scope: FsScope, relPath: string): boolean {
	if (!/\.md$/i.test(relPath)) return false;
	if (scope.kind === "workspace") return /^lore\/.+\.md$/i.test(relPath);
	if (scope.kind === "library" && scope.lib === "lorebooks") return true;
	return false;
}

function isHtmlOrSvgFile(relPath: string): boolean {
	return /\.(html|htm|svg)$/i.test(relPath);
}

function isJsFile(relPath: string): boolean {
	return /\.(js|mjs|cjs)$/i.test(relPath);
}

function isJsonOrJsonlFile(relPath: string): boolean {
	return /\.(json|jsonl|ndjson)$/i.test(relPath);
}

function isWorkspacePanelFile(scope: FsScope, relPath: string): boolean {
	return scope.kind === "workspace" && /^panels\/[^/]+$/i.test(relPath);
}

function findNodeByPath(nodes: FsTreeNode[], relPath: string): FsTreeNode | null {
	for (const n of nodes) {
		if (n.relPath === relPath) return n;
		if (n.children) {
			const hit = findNodeByPath(n.children, relPath);
			if (hit) return hit;
		}
	}
	return null;
}

function findParentChildren(nodes: FsTreeNode[], relPath: string): FsTreeNode[] {
	const idx = relPath.lastIndexOf("/");
	if (idx < 0) return nodes;
	const parentPath = relPath.slice(0, idx);
	return findNodeByPath(nodes, parentPath)?.children ?? [];
}

function getParentDir(relPath: string): string {
	const idx = relPath.lastIndexOf("/");
	return idx >= 0 ? relPath.slice(0, idx) : "";
}

export function FileViewerCenter({
	selection,
	revisionKey,
	busy = false,
	worldState = null,
	panels = [],
	onOpenCustomPanel,
	onSelect,
	onClose,
	onChanged,
	onQuoteRef,
	toast,
}: {
	selection: FsSelection;
	revisionKey: number;
	busy?: boolean;
	worldState?: WorldState | null;
	panels?: RpPanel[];
	onOpenCustomPanel?: (panelName: string) => void;
	onSelect: (next: FsSelection) => void;
	onClose: () => void;
	onChanged: () => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory", diskPath?: string) => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [tree, setTree] = useState<FsTreeNode[]>([]);
	const [scopeRootRel, setScopeRootRel] = useState("");
	const [treeLoading, setTreeLoading] = useState(true);
	const [localRev, setLocalRev] = useState(0);
	const scopeSig = scopeKeyOf(selection.scope);

	const loadTree = useCallback(async () => {
		setTreeLoading(true);
		try {
			apiGetCacheClear("/api/fs/tree");
			const r = await fsTree(selection.scope);
			setTree(r.tree);
			setScopeRootRel(r.rootRelPath ?? "");
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		} finally {
			setTreeLoading(false);
		}
	}, [scopeSig, toast]);

	useEffect(() => {
		void loadTree();
	}, [loadTree, revisionKey, localRev]);

	const triggerRefresh = useCallback(() => {
		setLocalRev((n) => n + 1);
		onChanged();
	}, [onChanged]);

	const quoteWithDiskPath = useCallback(
		(scope: FsScope, relPath: string, kind: "file" | "directory", diskPath?: string) => {
			const nodeHit = relPath ? findNodeByPath(tree, relPath) : null;
			const resolved = formatFsDiskPath(scope, relPath, scopeRootRel, diskPath ?? nodeHit?.diskPath);
			onQuoteRef(scope, relPath, kind, resolved);
		},
		[tree, scopeRootRel, onQuoteRef],
	);

	// 独立浮层模式下按 Escape 关闭查看器（编辑态由 DocEditorView 优先处理 Escape）
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented) return;
			const tag = (e.target as HTMLElement | null)?.tagName;
			if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
			onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const selectedNode = useMemo(
		() => (selection.relPath ? findNodeByPath(tree, selection.relPath) : null),
		[tree, selection.relPath],
	);
	const siblings = useMemo(
		() => (selection.relPath ? findParentChildren(tree, selection.relPath) : tree),
		[tree, selection.relPath],
	);

	const openInOs = async (relPath?: string) => {
		try {
			await fsOpenInOs(selection.scope, relPath);
			toast("info", t("已在系统文件管理器中打开"));
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	const isDir = selection.kind === "directory" || !selection.relPath || selectedNode?.kind === "directory";
	const crumbs = useMemo(() => {
		if (!selection.relPath) return [];
		const parts = selection.relPath.split("/").filter(Boolean);
		return parts.map((_, i) => {
			const segPath = parts.slice(0, i + 1).join("/");
			const isLast = i === parts.length - 1;
			const segKind: "file" | "directory" = !isLast || isDir ? "directory" : "file";
			const meta = getFsDisplayMeta(selection.scope, segPath, segKind);
			return {
				label: meta.label,
				tooltip: formatFsTooltip(meta, segPath),
				path: segPath,
				isLast,
			};
		});
	}, [selection.relPath, selection.scope, isDir]);
	const currentMeta = useMemo(
		() => (selection.relPath ? getFsDisplayMeta(selection.scope, selection.relPath, isDir ? "directory" : "file") : null),
		[selection.scope, selection.relPath, isDir],
	);
	const category = selectedNode?.category ?? classifyFsCategoryClient(selection.relPath);
	// 首帧尚未拉回 tree 时按扩展名构造占位节点，避免图片/音视频/二进制文件误落入 DocEditorView 触发 512KB 二进制 JSON 读取
	const fallbackFileNode = useMemo<FsTreeNode>(
		() => ({
			name: selection.relPath.split("/").pop() || selection.relPath,
			relPath: selection.relPath,
			diskPath: formatFsDiskPath(selection.scope, selection.relPath, scopeRootRel),
			kind: "file",
			category,
			mtimeMs: 0,
		}),
		[selection.scope, selection.relPath, scopeRootRel, category],
	);
	const effectiveFileNode = selectedNode ?? fallbackFileNode;
	const matchedPanel = useMemo(() => {
		if (!isWorkspacePanelFile(selection.scope, selection.relPath)) return null;
		const byFile = panels.find((p) => p.file === selection.relPath);
		if (byFile) return byFile;
		const stem = (selection.relPath.split("/").pop() ?? "").replace(/\.[^.]+$/, "");
		return panels.find((p) => p.name === stem) ?? null;
	}, [selection.scope, selection.relPath, panels]);
	const matchedPanelData = matchedPanel ? worldState?.panelData?.[matchedPanel.name] : undefined;
	const handleAfterDelete = () => {
		triggerRefresh();
		onSelect({ ...selection, relPath: getParentDir(selection.relPath), kind: "directory" });
	};

	return (
		<div
			className="lore-center-overlay fs-viewer-center"
			role="region"
			aria-label={selection.relPath || selection.scopeLabel}
		>
			<div className="lore-center-card fs-viewer-card">
				{/* 顶部统一面包屑栏 */}
				<div className="fs-crumb-bar">
					<div className="fs-crumbs">
						<button
							type="button"
							className={`fs-crumb ${!selection.relPath ? "cur" : ""}`}
							onClick={() => onSelect({ ...selection, relPath: "", kind: "directory" })}
						>
							{selection.scopeLabel}
						</button>
						{crumbs.map((c) => (
							<span key={c.path} className="fs-crumb-seg">
								<span className="fs-crumb-sep">/</span>
								{c.isLast ? (
									<span className="fs-crumb cur" title={c.tooltip}>{c.label}</span>
								) : (
									<button
										type="button"
										className="fs-crumb"
										title={c.tooltip}
										onClick={() => onSelect({ ...selection, relPath: c.path, kind: "directory" })}
									>
										{c.label}
									</button>
								)}
							</span>
						))}
					</div>
					<div className="fs-crumb-acts">
						{selection.scope.kind === "library" && (
							<span
								className="v3-master-badge"
								title={t("位于工作区外全局共享库；保存或删除将直接修改公共母本（Agent 仅只读）")}
							>
								{t("共享母本")}
							</span>
						)}
						<button
							type="button"
							className="icon-act"
							title={t("刷新")}
							aria-label={t("刷新")}
							onClick={triggerRefresh}
						>
							<IconRefresh size={14} />
						</button>
						<button
							type="button"
							className="icon-act fs-open-os-btn"
							title={t("在系统文件管理器中打开")}
							aria-label={t("在系统文件管理器中打开")}
							onClick={() => void openInOs(selection.relPath || undefined)}
						>
							<IconExternalLink size={14} />
						</button>
						<button
							type="button"
							className="icon-act"
							title={t("关闭")}
							aria-label={t("关闭")}
							onClick={onClose}
						>
							<IconClose size={15} />
						</button>
					</div>
				</div>

				{currentMeta && (currentMeta.isMapped || currentMeta.hint) && (
					<div className="fs-sys-hint">
						<code className="fs-sys-path">{selection.relPath}</code>
						{currentMeta.hint && <span className="fs-sys-desc">{currentMeta.hint}</span>}
					</div>
				)}

				{isDir ? (
					<FolderGalleryView
						scope={selection.scope}
						scopeLabel={selection.scopeLabel}
						dirRelPath={selection.relPath}
						dirNode={selectedNode}
						rootNodes={tree}
						loading={treeLoading}
						revisionKey={revisionKey + localRev}
						onSelect={(relPath, kind) => onSelect({ ...selection, relPath, kind })}
						onRefresh={triggerRefresh}
						onQuoteRef={quoteWithDiskPath}
						toast={toast}
					/>
				) : isHtmlOrSvgFile(selection.relPath) ? (
					<HtmlSplitEditorView
						scope={selection.scope}
						relPath={selection.relPath}
						isProtected={selectedNode?.protected}
						revisionKey={revisionKey + localRev}
						busy={busy}
						panelMode={isWorkspacePanelFile(selection.scope, selection.relPath)}
						panelName={matchedPanel?.name}
						panelData={matchedPanelData}
						onOpenCustomPanel={onOpenCustomPanel}
						onQuoteRef={quoteWithDiskPath}
						onSaved={triggerRefresh}
						onDeleted={handleAfterDelete}
						toast={toast}
					/>
				) : category === "image" ? (
					<ImageViewer
						scope={selection.scope}
						node={effectiveFileNode}
						siblings={siblings}
						revisionKey={revisionKey + localRev}
						onSelect={(relPath) => onSelect({ ...selection, relPath, kind: "file" })}
						onQuoteRef={quoteWithDiskPath}
						onDeleted={handleAfterDelete}
						toast={toast}
					/>
				) : category === "video" ? (
					<MediaViewer
						kind="video"
						scope={selection.scope}
						node={effectiveFileNode}
						revisionKey={revisionKey + localRev}
						onQuoteRef={quoteWithDiskPath}
						onDeleted={handleAfterDelete}
						toast={toast}
					/>
				) : category === "audio" ? (
					<MediaViewer
						kind="audio"
						scope={selection.scope}
						node={effectiveFileNode}
						revisionKey={revisionKey + localRev}
						onQuoteRef={quoteWithDiskPath}
						onDeleted={handleAfterDelete}
						toast={toast}
					/>
				) : category === "other" ? (
					<BinaryFileView
						scope={selection.scope}
						node={effectiveFileNode}
						onQuoteRef={quoteWithDiskPath}
						onOpenInOs={() => void openInOs(effectiveFileNode.relPath)}
						onDeleted={handleAfterDelete}
						toast={toast}
					/>
				) : isLoreMarkdownFile(selection.scope, selection.relPath) ? (
					<LoreEntryEditor
						scope={selection.scope}
						relPath={selection.relPath}
						revisionKey={revisionKey + localRev}
						busy={busy}
						onQuoteRef={quoteWithDiskPath}
						onSaved={triggerRefresh}
						onDeleted={handleAfterDelete}
						toast={toast}
					/>
				) : isJsFile(selection.relPath) ? (
					<JsCodeEditorView
						scope={selection.scope}
						relPath={selection.relPath}
						isProtected={selectedNode?.protected}
						revisionKey={revisionKey + localRev}
						busy={busy}
						onQuoteRef={quoteWithDiskPath}
						onSaved={triggerRefresh}
						onDeleted={handleAfterDelete}
						toast={toast}
					/>
				) : isJsonOrJsonlFile(selection.relPath) ? (
					<JsonExplorerView
						scope={selection.scope}
						relPath={selection.relPath}
						isProtected={selectedNode?.protected}
						revisionKey={revisionKey + localRev}
						busy={busy}
						onQuoteRef={quoteWithDiskPath}
						onDeleted={handleAfterDelete}
						toast={toast}
						renderRawEditor={() => (
							<DocEditorView
								scope={selection.scope}
								relPath={selection.relPath}
								hotInject={selectedNode?.hotInject}
								isProtected={selectedNode?.protected}
								revisionKey={revisionKey + localRev}
								busy={busy}
								panelName={matchedPanel?.name}
								panelData={matchedPanelData}
								onOpenCustomPanel={onOpenCustomPanel}
								onNavigateRel={(targetRel) => onSelect({ ...selection, relPath: targetRel, kind: "file" })}
								onQuoteRef={quoteWithDiskPath}
								onSaved={triggerRefresh}
								onDeleted={handleAfterDelete}
								toast={toast}
							/>
						)}
					/>
				) : (
					<DocEditorView
						scope={selection.scope}
						relPath={selection.relPath}
						hotInject={selectedNode?.hotInject}
						isProtected={selectedNode?.protected}
						revisionKey={revisionKey + localRev}
						busy={busy}
						panelName={matchedPanel?.name}
						panelData={matchedPanelData}
						onOpenCustomPanel={onOpenCustomPanel}
						onNavigateRel={(targetRel) => onSelect({ ...selection, relPath: targetRel, kind: "file" })}
						onQuoteRef={quoteWithDiskPath}
						onSaved={triggerRefresh}
						onDeleted={handleAfterDelete}
						toast={toast}
					/>
				)}
			</div>
		</div>
	);
}

function FolderGalleryView({
	scope,
	scopeLabel,
	dirRelPath,
	dirNode,
	rootNodes,
	loading,
	revisionKey,
	onSelect,
	onRefresh,
	onQuoteRef,
	toast,
}: {
	scope: FsScope;
	scopeLabel: string;
	dirRelPath: string;
	dirNode: FsTreeNode | null;
	rootNodes: FsTreeNode[];
	loading: boolean;
	revisionKey: number;
	onSelect: (relPath: string, kind: "file" | "directory") => void;
	onRefresh: () => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const missingDir = Boolean(dirRelPath && !dirNode && !loading);
	const isUploadsRoot = scope.kind === "uploads" && !dirRelPath;
	const children = dirRelPath ? (dirNode?.children ?? []) : rootNodes;
	const uploadRef = useRef<HTMLInputElement>(null);
	const [creating, setCreating] = useState<"file" | "dir" | null>(null);
	const [createName, setCreateName] = useState("");
	const [dragOver, setDragOver] = useState(false);

	useEffect(() => {
		setCreating(null);
		setCreateName("");
	}, [scope, dirRelPath]);

	const dirs = children.filter((c) => c.kind === "directory");
	const visibleFiles = (() => {
		if (!isUploadsRoot) return children.filter((c) => c.kind === "file");
		const flat: FsTreeNode[] = [];
		const walk = (nodes: FsTreeNode[]) => {
			for (const n of nodes) {
				if (n.kind === "file") flat.push(n);
				else if (n.children?.length) walk(n.children);
			}
		};
		walk(children);
		return flat.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
	})();
	const mediaFiles = visibleFiles.filter((c) => c.category === "image" || c.category === "video");
	const otherFiles = visibleFiles.filter((c) => c.category !== "image" && c.category !== "video");

	const handleUploadFiles = async (files: FileList | File[]) => {
		const list = Array.from(files);
		if (!list.length) return;
		let ok = 0;
		const targetDir = scope.kind === "uploads" && !dirRelPath ? "uploads" : dirRelPath;
		for (const f of list) {
			try {
				await fsUpload(scope, targetDir, f);
				ok += 1;
			} catch (err) {
				toast("error", err instanceof Error ? err.message : String(err));
			}
		}
		if (ok > 0) {
			toast("info", t("已导入 {n} 个文件", { n: ok }));
			onRefresh();
		}
	};

	const handleCreate = async (e: React.FormEvent) => {
		e.preventDefault();
		if (!creating) return;
		const rawClean = createName.trim().replace(/^\/+|\/+$/g, "");
		if (!rawClean) return;
		// 新建文件未填扩展名时自动补 .md，避免落成无法内嵌编辑的二进制占位文件
		const clean =
			creating === "file" && !/\.[a-z0-9]{1,8}$/i.test(rawClean.split("/").pop() ?? "")
				? `${rawClean}.md`
				: rawClean;
		const baseDir = scope.kind === "uploads" && !dirRelPath ? "uploads" : dirRelPath;
		const rel = baseDir ? `${baseDir}/${clean}` : clean;
		try {
			if (creating === "dir") {
				await fsMkdir(scope, rel);
				onRefresh();
				onSelect(rel, "directory");
			} else {
				await fsWriteFile(scope, rel, "", { createOnly: true });
				onRefresh();
				onSelect(rel, "file");
			}
			setCreating(null);
			setCreateName("");
		} catch (err) {
			toast("error", err instanceof Error ? err.message : String(err));
		}
	};

	return (
		<div
			className={`fs-viewer-body ${dragOver ? "fs-drop-active" : ""}`}
			onDragOver={(e) => {
				e.preventDefault();
				setDragOver(true);
			}}
			onDragLeave={(e) => {
				if (e.currentTarget === e.target) setDragOver(false);
			}}
			onDrop={(e) => {
				e.preventDefault();
				setDragOver(false);
				if (e.dataTransfer.files?.length) void handleUploadFiles(e.dataTransfer.files);
			}}
		>
			<input
				ref={uploadRef}
				type="file"
				multiple
				hidden
				onChange={(e) => {
					if (e.target.files?.length) void handleUploadFiles(e.target.files);
					e.target.value = "";
				}}
			/>

			<div className="fs-toolbar">
				<div className="fs-toolbar-meta">
					<strong>
						{dirRelPath
							? getFsDisplayMeta(scope, dirRelPath, "directory").label
							: scopeLabel}
					</strong>
					<span>{t("{dirs} 个文件夹 · {files} 个文件", { dirs: dirs.length, files: visibleFiles.length })}</span>
				</div>
				<div className="fs-toolbar-acts">
					{!isUploadsRoot && (
						<>
							<button type="button" className="drawer-btn" onClick={() => { setCreating("file"); setCreateName(""); }}>
								<IconPlus size={13} /> {t("新建文件")}
							</button>
							<button type="button" className="drawer-btn" onClick={() => { setCreating("dir"); setCreateName(""); }}>
								<IconFolder size={13} /> {t("新建文件夹")}
							</button>
						</>
					)}
					<button type="button" className="drawer-btn" onClick={() => uploadRef.current?.click()}>
						<IconUpload size={13} /> {t("导入文件")}
					</button>
					{dirRelPath && (
						<button type="button" className="drawer-btn" onClick={() => onQuoteRef(scope, dirRelPath, "directory")}>
							<IconQuoteRef size={13} /> {t("引用到对话")}
						</button>
					)}
				</div>
			</div>

			{!isUploadsRoot && creating && (
				<form className="fs-inline-create" onSubmit={(e) => void handleCreate(e)}>
					<input
						className="panel-search"
						autoFocus
						value={createName}
						onChange={(e) => setCreateName(e.target.value)}
						placeholder={creating === "dir" ? t("输入文件夹名…") : t("输入文件名（如 笔记.md）…")}
						onKeyDown={(e) => {
							if (e.key === "Escape") {
								setCreating(null);
								setCreateName("");
							}
						}}
					/>
					<button type="submit" className="drawer-btn spv2-modal-ok">
						{t("创建")}
					</button>
					<button type="button" className="drawer-btn" onClick={() => setCreating(null)}>
						{t("取消")}
					</button>
				</form>
			)}

			{loading && children.length === 0 ? (
				<div className="fs-empty-state">{t("读取中…")}</div>
			) : missingDir ? (
				<div className="fs-empty-state">
					<p>{t("文件夹不存在或已被移除")}</p>
				</div>
			) : children.length === 0 ? (
				<div className="fs-empty-state">
					<p>{t("空文件夹")}</p>
					<p className="fs-empty-sub">{t("可拖拽本地文件到此处，或点击上方按钮新建。")}</p>
				</div>
			) : (
				<div className="fs-gallery-scroll">
					{dirs.length > 0 && (
						<div className="fs-folder-grid">
							{dirs.map((d) => {
								const dMeta = getFsDisplayMeta(scope, d.relPath, "directory");
								return (
									<button
										key={d.relPath}
										type="button"
										className="fs-folder-card"
										title={formatFsTooltip(dMeta, d.relPath)}
										onClick={() => onSelect(d.relPath, "directory")}
									>
										<IconFolder size={16} />
										<span className="fs-folder-card-text">
											<span className="fs-folder-card-name">{dMeta.label}</span>
											{dMeta.isMapped && <span className="fs-folder-card-raw">{d.name}</span>}
										</span>
										<span className="fs-folder-card-count">{d.children?.length ?? 0}</span>
									</button>
								);
							})}
						</div>
					)}

					{mediaFiles.length > 0 && (
						<div className="fs-media-grid">
							{mediaFiles.map((f) => {
								const fMeta = getFsDisplayMeta(scope, f.relPath, "file");
								return (
									<button
										key={f.relPath}
										type="button"
										className="fs-media-card"
										title={formatFsTooltip(fMeta, f.relPath)}
										onClick={() => onSelect(f.relPath, "file")}
									>
										<div className="fs-media-thumb">
											{f.category === "image" ? (
												<img src={fsRawUrl(scope, f.relPath, revisionKey)} alt={fMeta.label} loading="lazy" />
											) : (
												<video src={`${fsRawUrl(scope, f.relPath, revisionKey)}#t=0.1`} preload="metadata" muted />
											)}
										</div>
										<span className="fs-media-name" title={formatFsTooltip(fMeta, f.relPath)}>
											{fMeta.label}
										</span>
									</button>
								);
							})}
						</div>
					)}

					{otherFiles.length > 0 && (
						<div className="fs-file-list">
							{otherFiles.map((f) => {
								const fMeta = getFsDisplayMeta(scope, f.relPath, "file");
								return (
									<button
										key={f.relPath}
										type="button"
										className="fs-file-row"
										title={formatFsTooltip(fMeta, f.relPath)}
										onClick={() => onSelect(f.relPath, "file")}
									>
										{f.category === "audio" ? <IconMusic size={14} /> : <IconDoc size={14} />}
										<span className="fs-file-row-name">{fMeta.label}</span>
										{fMeta.isMapped && <span className="fs-file-row-raw">{f.name}</span>}
										{f.hotInject && <span className="fs-hot-pill">{t("常驻")}</span>}
										<span className="fs-file-row-size">{formatFsBytes(f.sizeBytes)}</span>
									</button>
								);
							})}
						</div>
					)}
				</div>
			)}
		</div>
	);
}

function DocEditorView({
	scope,
	relPath,
	hotInject,
	isProtected,
	revisionKey,
	busy,
	panelName,
	panelData,
	onOpenCustomPanel,
	onNavigateRel,
	onQuoteRef,
	onSaved,
	onDeleted,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	hotInject?: boolean;
	isProtected?: boolean;
	revisionKey: number;
	busy: boolean;
	panelName?: string;
	panelData?: Record<string, unknown>;
	onOpenCustomPanel?: (panelName: string) => void;
	onNavigateRel: (targetRel: string) => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory", diskPath?: string) => void;
	onSaved: () => void;
	onDeleted: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const [content, setContent] = useState("");
	const [saved, setSaved] = useState("");
	const [loading, setLoading] = useState(true);
	const [truncated, setTruncated] = useState(false);
	const [editing, setEditing] = useState(false);
	const { busy: saving, run } = useAction(toast);
	const editingRef = useRef(false);
	const dirtyRef = useRef(false);
	const loadedFileKeyRef = useRef("");
	const skipSelfRefreshRef = useRef(false);

	const isMarkdown = /\.(md|markdown)$/i.test(relPath);
	const isJsonText = /\.json$/i.test(relPath);
	const prettyPreview = useMemo(() => {
		if (!isJsonText || editing || truncated || !content.trim()) return content;
		try {
			return JSON.stringify(JSON.parse(content), null, 2);
		} catch {
			return content;
		}
	}, [isJsonText, editing, truncated, content]);
	const dirty = content !== saved;
	editingRef.current = editing;
	dirtyRef.current = dirty;
	const fileKey = `${scopeKeyOf(scope)}:${relPath}`;

	useEffect(() => {
		const isSameFile = loadedFileKeyRef.current === fileKey;
		// 同一文件正在编辑或存在未保存修改时，忽略后台 revisionKey 刷新，避免冲掉用户输入
		if (isSameFile && (editingRef.current || dirtyRef.current)) return;
		if (isSameFile && skipSelfRefreshRef.current) {
			skipSelfRefreshRef.current = false;
			return;
		}
		loadedFileKeyRef.current = fileKey;
		let alive = true;
		if (!isSameFile) {
			setLoading(true);
			setEditing(false);
		}
		apiGetCacheClear("/api/fs/file");
		void fsReadFile(scope, relPath)
			.then((r) => {
				if (!alive) return;
				setContent(r.content);
				setSaved(r.content);
				setTruncated(r.truncated);
			})
			.catch((err) => {
				if (alive) toast("error", err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (alive) setLoading(false);
			});
		return () => {
			alive = false;
		};
	}, [fileKey, revisionKey]);

	const handleSave = useCallback(
		() =>
			run(async () => {
				await fsWriteFile(scope, relPath, content);
				setSaved(content);
				setEditing(false);
				skipSelfRefreshRef.current = true;
				onSaved();
			}, t("已保存")),
		[scope, relPath, content, run, onSaved],
	);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && editing && !saving && !busy && dirty) {
				e.preventDefault();
				handleSave();
			} else if (e.key === "Escape" && editing && !saving) {
				e.preventDefault();
				if (dirty && !window.confirm(t("当前文档有未保存的修改，确定放弃并退出编辑吗？"))) {
					return;
				}
				setContent(saved);
				setEditing(false);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [editing, saving, busy, dirty, saved, handleSave]);

	const handleDelete = () =>
		run(async () => {
			await fsDelete(scope, relPath);
			onDeleted();
		}, t("已删除"));

	const handleMdLink = useCallback(
		(href: string) => {
			const stripped = href.trim().split("#")[0]?.split("?")[0]?.trim() ?? "";
			if (!stripped || /^https?:\/\//i.test(stripped) || /^mailto:/i.test(stripped)) return;
			let decoded = stripped;
			try {
				decoded = decodeURIComponent(stripped);
			} catch {
				/* 保留原样 */
			}
			const isRootRel = decoded.startsWith("/");
			const baseParts = isRootRel ? [] : getParentDir(relPath).split("/").filter(Boolean);
			const segs = decoded.replace(/^\/+/, "").split("/");
			const stack = [...baseParts];
			for (const s of segs) {
				if (!s || s === ".") continue;
				if (s === "..") {
					if (stack.length > 0) stack.pop();
				} else {
					stack.push(s);
				}
			}
			const target = stack.join("/");
			if (target) onNavigateRel(target);
		},
		[relPath, onNavigateRel],
	);

	return (
		<div className="fs-viewer-body">
			<div className="fs-toolbar">
				<div className="fs-toolbar-meta">
					{hotInject && <span className="fs-hot-pill">{t("常驻")}</span>}
					<span style={{ fontVariantNumeric: "tabular-nums" }}>
						{t("{n} 字", { n: content.length })}
						{dirty ? t(" · 未保存") : ""}
					</span>
				</div>
				<div className="fs-toolbar-acts">
					{panelName && onOpenCustomPanel && (
						<button
							type="button"
							className="drawer-btn"
							onClick={() => onOpenCustomPanel(panelName)}
						>
							{t("浮窗实时查看")}
						</button>
					)}
					<button
						type="button"
						className="drawer-btn"
						onClick={() => onQuoteRef(scope, relPath, "file")}
					>
						<IconQuoteRef size={13} /> {t("引用到对话")}
					</button>
					{editing ? (
						<>
							<button
								type="button"
								className="drawer-btn"
								disabled={saving}
								onClick={() => {
									setContent(saved);
									setEditing(false);
								}}
							>
								{t("取消")}
							</button>
							<button
								type="button"
								className="drawer-btn spv2-modal-ok"
								disabled={saving || busy || !dirty}
								onClick={handleSave}
							>
								<IconSave size={13} /> {saving ? t("保存中…") : t("保存")}
							</button>
						</>
					) : (
						<button
							type="button"
							className="drawer-btn"
							disabled={loading || busy || truncated}
							onClick={() => setEditing(true)}
						>
							<IconEdit size={13} /> {t("编辑")}
						</button>
					)}
					{!hotInject && !isProtected && (
						<ConfirmButton
							className="drawer-btn danger"
							disabled={saving || busy}
							confirmText={t("确认删除")}
							onConfirm={handleDelete}
						>
							<IconTrash size={13} />
						</ConfirmButton>
					)}
				</div>
			</div>

			{truncated && (
				<div className="fs-warn-banner">
					{t("文件较大，仅展示前 512KB 内容（只读预览）。")}
				</div>
			)}

			{loading ? (
				<div className="fs-empty-state">{t("读取中…")}</div>
			) : editing ? (
				<textarea
					className="fs-doc-textarea"
					value={content}
					onChange={(e) => setContent(e.target.value)}
					spellCheck={false}
				/>
			) : content.trim() ? (
				isMarkdown ? (
					<div
						className="fs-doc-preview md-body"
						onClick={(e) => {
							const a = (e.target as HTMLElement).closest("a");
							if (!a) return;
							const href = a.getAttribute("href") ?? "";
							if (href && !/^https?:\/\//i.test(href) && !href.startsWith("#")) {
								e.preventDefault();
								handleMdLink(href);
							}
						}}
					>
						{renderMarkdown(panelData ? fillPanelTemplate(content, panelData, { escapeMarkup: false }) : content, handleMdLink)}
					</div>
				) : (
					<pre className={`fs-doc-pre ${isJsonText ? "fs-doc-pre-wrap" : ""}`}>{prettyPreview}</pre>
				)
			) : (
				<div className="fs-empty-state">
					<p>{t("文件还是空的")}</p>
					<p className="fs-empty-sub">{t("点击右上角「编辑」直接编写。")}</p>
				</div>
			)}
		</div>
	);
}

function ImageViewer({
	scope,
	node,
	siblings,
	revisionKey,
	onSelect,
	onQuoteRef,
	onDeleted,
	toast,
}: {
	scope: FsScope;
	node: FsTreeNode;
	siblings: FsTreeNode[];
	revisionKey: number;
	onSelect: (relPath: string) => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onDeleted: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const imgSiblings = useMemo(
		() => siblings.filter((s) => s.kind === "file" && s.category === "image"),
		[siblings],
	);
	const curIdx = imgSiblings.findIndex((s) => s.relPath === node.relPath);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			const tag = (e.target as HTMLElement | null)?.tagName;
			if (tag === "INPUT" || tag === "TEXTAREA") return;
			if (e.key === "ArrowLeft" && curIdx > 0) onSelect(imgSiblings[curIdx - 1]!.relPath);
			else if (e.key === "ArrowRight" && curIdx >= 0 && curIdx < imgSiblings.length - 1) onSelect(imgSiblings[curIdx + 1]!.relPath);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [curIdx, imgSiblings, onSelect]);

	const handleDelete = () =>
		run(async () => {
			await fsDelete(scope, node.relPath);
			onDeleted();
		}, t("已删除"));

	const display = getFsDisplayMeta(scope, node.relPath, "file");

	return (
		<div className="fs-viewer-body">
			<div className="fs-toolbar">
				<div className="fs-toolbar-meta">
					<strong>{display.label}</strong>
					<span>
						{formatFsBytes(node.sizeBytes)}
						{imgSiblings.length > 1 ? ` · ${curIdx + 1}/${imgSiblings.length}` : ""}
					</span>
				</div>
				<div className="fs-toolbar-acts">
					<button type="button" className="drawer-btn spv2-modal-ok" onClick={() => onQuoteRef(scope, node.relPath, "file")}>
						<IconQuoteRef size={13} /> {t("附到对话")}
					</button>
					<a className="drawer-btn" href={fsRawUrl(scope, node.relPath, revisionKey)} download={node.name}>
						<IconDownload size={13} /> {t("下载")}
					</a>
					<ConfirmButton className="drawer-btn danger" disabled={busy} confirmText={t("确认删除")} onConfirm={handleDelete}>
						<IconTrash size={13} />
					</ConfirmButton>
				</div>
			</div>

			<div className="fs-media-stage">
				{curIdx > 0 && (
					<button
						type="button"
						className="fs-stage-nav left"
						onClick={() => onSelect(imgSiblings[curIdx - 1]!.relPath)}
						aria-label={t("上一张")}
					>
						<IconChevronLeft size={18} />
					</button>
				)}
				<img className="fs-stage-img" src={fsRawUrl(scope, node.relPath, revisionKey)} alt={node.name} />
				{curIdx >= 0 && curIdx < imgSiblings.length - 1 && (
					<button
						type="button"
						className="fs-stage-nav right"
						onClick={() => onSelect(imgSiblings[curIdx + 1]!.relPath)}
						aria-label={t("下一张")}
					>
						<IconChevronRight size={18} />
					</button>
				)}
			</div>

			{imgSiblings.length > 1 && (
				<div className="fs-filmstrip">
					{imgSiblings.map((img) => (
						<button
							key={img.relPath}
							type="button"
							className={`fs-filmstrip-item ${img.relPath === node.relPath ? "active" : ""}`}
							onClick={() => onSelect(img.relPath)}
							title={img.name}
						>
							<img src={fsRawUrl(scope, img.relPath, revisionKey)} alt={img.name} loading="lazy" />
						</button>
					))}
				</div>
			)}
		</div>
	);
}

function MediaViewer({
	kind,
	scope,
	node,
	revisionKey,
	onQuoteRef,
	onDeleted,
	toast,
}: {
	kind: "video" | "audio";
	scope: FsScope;
	node: FsTreeNode;
	revisionKey: number;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onDeleted: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const handleDelete = () =>
		run(async () => {
			await fsDelete(scope, node.relPath);
			onDeleted();
		}, t("已删除"));

	const display = getFsDisplayMeta(scope, node.relPath, "file");

	return (
		<div className="fs-viewer-body">
			<div className="fs-toolbar">
				<div className="fs-toolbar-meta">
					<strong>{display.label}</strong>
					<span>{formatFsBytes(node.sizeBytes)}</span>
				</div>
				<div className="fs-toolbar-acts">
					<button type="button" className="drawer-btn" onClick={() => onQuoteRef(scope, node.relPath, "file")}>
						<IconQuoteRef size={13} /> {t("引用到对话")}
					</button>
					<a className="drawer-btn" href={fsRawUrl(scope, node.relPath, revisionKey)} download={node.name}>
						<IconDownload size={13} /> {t("下载")}
					</a>
					<ConfirmButton className="drawer-btn danger" disabled={busy} confirmText={t("确认删除")} onConfirm={handleDelete}>
						<IconTrash size={13} />
					</ConfirmButton>
				</div>
			</div>
			<div className="fs-media-stage">
				{kind === "video" ? (
					<video className="fs-stage-video" src={fsRawUrl(scope, node.relPath, revisionKey)} controls playsInline />
				) : (
					<div className="fs-audio-box">
						<IconMusic size={32} />
						<div className="fs-audio-name">{display.label}</div>
						<audio src={fsRawUrl(scope, node.relPath, revisionKey)} controls />
					</div>
				)}
			</div>
		</div>
	);
}

function BinaryFileView({
	scope,
	node,
	onQuoteRef,
	onOpenInOs,
	onDeleted,
	toast,
}: {
	scope: FsScope;
	node: FsTreeNode;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onOpenInOs: () => void;
	onDeleted: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy, run } = useAction(toast);
	const handleDelete = () =>
		run(async () => {
			await fsDelete(scope, node.relPath);
			onDeleted();
		}, t("已删除"));

	const display = getFsDisplayMeta(scope, node.relPath, "file");

	return (
		<div className="fs-viewer-body">
			<div className="fs-toolbar">
				<div className="fs-toolbar-meta">
					<strong>{display.label}</strong>
					<span>{formatFsBytes(node.sizeBytes)}</span>
				</div>
				<div className="fs-toolbar-acts">
					<button type="button" className="drawer-btn" onClick={() => onQuoteRef(scope, node.relPath, "file")}>
						<IconQuoteRef size={13} /> {t("引用到对话")}
					</button>
					<a className="drawer-btn" href={fsRawUrl(scope, node.relPath)} download={node.name}>
						<IconDownload size={13} /> {t("下载")}
					</a>
					<button type="button" className="drawer-btn" onClick={onOpenInOs}>
						<IconFolderOpen size={13} /> {t("在资源管理器中定位")}
					</button>
					<ConfirmButton className="drawer-btn danger" disabled={busy} confirmText={t("确认删除")} onConfirm={handleDelete}>
						<IconTrash size={13} />
					</ConfirmButton>
				</div>
			</div>
			<div className="fs-empty-state">
				<p>{display.label}</p>
				<p className="fs-empty-sub">{t("该文件类型暂不支持内嵌预览，可下载、引用到对话或在系统资源管理器中打开。")}</p>
			</div>
		</div>
	);
}

function HtmlSplitEditorView({
	scope,
	relPath,
	isProtected = false,
	revisionKey,
	busy = false,
	panelMode = false,
	panelName,
	panelData,
	onOpenCustomPanel,
	onQuoteRef,
	onSaved,
	onDeleted,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	isProtected?: boolean;
	revisionKey: number;
	busy?: boolean;
	panelMode?: boolean;
	panelName?: string;
	panelData?: Record<string, unknown>;
	onOpenCustomPanel?: (panelName: string) => void;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onSaved: () => void;
	onDeleted: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy: saving, run } = useAction(toast);
	const [loading, setLoading] = useState(true);
	const [content, setContent] = useState("");
	const [saved, setSaved] = useState("");
	const [debouncedHtml, setDebouncedHtml] = useState("");
	const [viewMode, setViewMode] = useState<"split" | "code" | "preview">("split");
	const [previewScope, setPreviewScope] = useState<"card" | "raw">(
		!panelMode && scope.kind === "workspace" && relPath.startsWith("ui/") ? "card" : "raw",
	);
	const [theme, setTheme] = useState<"light" | "dark">(() =>
		typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "dark"
			? "dark"
			: "light",
	);
	const [wsPreview, setWsPreview] = useState<import("../../../src/card-authoring-types.ts").CardProjectPreview | null>(null);
	const [events, setEvents] = useState<PreviewEvent[]>([]);
	const token = useMemo(() => `html-${Math.random().toString(36).slice(2, 10)}`, [relPath]);

	const dirty = content !== saved;
	const dirtyRef = useRef(false);
	dirtyRef.current = dirty;
	const loadedFileKeyRef = useRef("");
	const skipSelfRefreshRef = useRef(false);
	const fileKey = `${scopeKeyOf(scope)}:${relPath}`;
	const fileName = relPath.split("/").pop() ?? relPath;
	const displayLabel = getFsDisplayMeta(scope, relPath, "file").label;

	const load = useCallback(async (isSameFile: boolean) => {
		if (!isSameFile) setLoading(true);
		try {
			apiGetCacheClear("/api/fs/file");
			const res = await fsReadFile(scope, relPath);
			setContent(res.content);
			setSaved(res.content);
			setDebouncedHtml(res.content);
			if (!panelMode && scope.kind === "workspace") {
				try {
					const pv = await previewWorkspaceApi(scope.workspace);
					setWsPreview(pv.preview);
				} catch {
					setWsPreview(null);
				}
			} else {
				setWsPreview(null);
			}
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [scope, relPath, panelMode, toast]);

	useEffect(() => {
		const isSameFile = loadedFileKeyRef.current === fileKey;
		if (isSameFile && dirtyRef.current) return;
		if (isSameFile && skipSelfRefreshRef.current) {
			skipSelfRefreshRef.current = false;
			return;
		}
		loadedFileKeyRef.current = fileKey;
		void load(isSameFile);
	}, [fileKey, revisionKey, load]);

	useEffect(() => {
		const timer = setTimeout(() => setDebouncedHtml(content), 280);
		return () => clearTimeout(timer);
	}, [content]);

	useEffect(() => {
		setEvents([]);
		const onMsg = (ev: MessageEvent) => {
			const p = (ev.data as { liyuanCardPreview?: PreviewEvent } | null)?.liyuanCardPreview;
			if (!p || p.token !== token || typeof p.message !== "string") return;
			setEvents((prev) => [...prev.slice(-30), p]);
		};
		window.addEventListener("message", onMsg);
		return () => window.removeEventListener("message", onMsg);
	}, [token]);

	const handleSave = useCallback(() => {
		return run(async () => {
			await fsWriteFile(scope, relPath, content);
			setSaved(content);
			skipSelfRefreshRef.current = true;
			onSaved();
			if (!panelMode && scope.kind === "workspace") {
				try {
					const pv = await previewWorkspaceApi(scope.workspace);
					setWsPreview(pv.preview);
				} catch {
					/* ignore */
				}
			}
		}, t("已保存"));
	}, [scope, relPath, content, panelMode, run, onSaved]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
				e.preventDefault();
				if (dirty && !saving && !busy) void handleSave();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [dirty, saving, busy, handleSave]);

	const handleDelete = () =>
		run(async () => {
			await fsDelete(scope, relPath);
			onDeleted();
		}, t("已删除"));

	const previewDoc = useMemo(() => {
		if (panelMode) {
			const filled = fillPanelTemplate(debouncedHtml, panelData, { escapeMarkup: true });
			const bg = theme === "dark" ? "#1c1917" : "#fff";
			const fg = theme === "dark" ? "#e6dfd7" : "#3f3f3f";
			const bd = theme === "dark" ? "#3a342e" : "#ddd";
			return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>:root{color-scheme:${theme}}html,body{margin:0;padding:12px;background:${bg};color:${fg};font:13.5px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Noto Sans SC","Segoe UI",sans-serif}svg{max-width:100%;height:auto;display:block}table{border-collapse:collapse;max-width:100%}td,th{border:1px solid ${bd};padding:4px 10px;text-align:left}</style></head><body>${filled}</body></html>`;
		}
		return null;
	}, [panelMode, debouncedHtml, panelData, theme]);

	const previewUrl = useMemo(() => {
		if (panelMode) return "";
		if (previewScope === "card" && wsPreview) {
			// 未保存时也实时把当前 HTML 替换进对应正则规则，实现真正的所改即所见
			const patchedRules = wsPreview.front.rules.map((r) =>
				saved && r.replace === saved ? { ...r, replace: debouncedHtml } : r,
			);
			const patched = {
				...wsPreview,
				front: { ...wsPreview.front, rules: patchedRules },
			};
			const sampleMsg = wsPreview.greetings[0] ?? debouncedHtml;
			const doc = buildCardAuthoringPreview(patched, sampleMsg, wsPreview.variables, token, {
				theme,
				viewportWidth: 680,
			});
			return cardPreviewUrl(doc);
		}
		const bg = theme === "dark" ? "#141110" : "#fffcfa";
		const fg = theme === "dark" ? "#e8e2da" : "#2e2a26";
		const wrapped = /<!doctype|<html/i.test(debouncedHtml)
			? debouncedHtml
			: `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:12px;background:${bg};color:${fg};font-family:sans-serif;}svg{max-width:100%;height:auto;display:block;}</style></head><body>${debouncedHtml}</body></html>`;
		return cardPreviewUrl(wrapped);
	}, [panelMode, previewScope, wsPreview, saved, debouncedHtml, token, theme]);

	return (
		<div className="fs-viewer-body">
			<div className="fs-toolbar">
				<div className="fs-toolbar-meta">
					<strong>{displayLabel}</strong>
					{dirty && <span className="v3-badge accent">{t("未保存")}</span>}
				</div>
				<div className="fs-toolbar-acts">
					<div className="v3-seg-group">
						<button type="button" className={`v3-seg-btn ${viewMode === "code" ? "active" : ""}`} onClick={() => setViewMode("code")}>
							{t("源码")}
						</button>
						<button type="button" className={`v3-seg-btn ${viewMode === "split" ? "active" : ""}`} onClick={() => setViewMode("split")}>
							{t("分屏")}
						</button>
						<button type="button" className={`v3-seg-btn ${viewMode === "preview" ? "active" : ""}`} onClick={() => setViewMode("preview")}>
							{t("即时预览")}
						</button>
					</div>
					{panelName && onOpenCustomPanel && (
						<button type="button" className="drawer-btn" onClick={() => onOpenCustomPanel(panelName)}>
							{t("浮窗实时查看")}
						</button>
					)}
					<button type="button" className="drawer-btn" onClick={() => onQuoteRef(scope, relPath, "file")}>
						<IconQuoteRef size={13} /> {t("引用")}
					</button>
					<button type="button" className="drawer-btn spv2-modal-ok" disabled={saving || busy || !dirty} onClick={() => void handleSave()}>
						<IconSave size={13} /> {saving ? t("保存中…") : t("保存")}
					</button>
					{!isProtected && (
						<ConfirmButton className="drawer-btn danger" disabled={saving || busy} confirmText={t("确认删除")} onConfirm={handleDelete}>
							<IconTrash size={13} />
						</ConfirmButton>
					)}
				</div>
			</div>

			{loading ? (
				<div className="fs-empty-state">{t("读取中…")}</div>
			) : (
				<div className="v3-html-split">
					{viewMode !== "preview" && (
						<div className="v3-html-pane">
							<textarea
								className="v3-html-code"
								value={content}
								onChange={(e) => setContent(e.target.value)}
								spellCheck={false}
							/>
						</div>
					)}
					{viewMode !== "code" && (
						<div className="v3-html-pane">
							<div className="v3-html-preview-head">
								<span>{t("沙箱即时预览")}</span>
								<div style={{ display: "flex", gap: 6, alignItems: "center" }}>
									{wsPreview && (
										<div className="v3-seg-group">
											<button
												type="button"
												className={`v3-seg-btn ${previewScope === "card" ? "active" : ""}`}
												onClick={() => setPreviewScope("card")}
											>
												{t("整卡上下文")}
											</button>
											<button
												type="button"
												className={`v3-seg-btn ${previewScope === "raw" ? "active" : ""}`}
												onClick={() => setPreviewScope("raw")}
											>
												{t("纯片段")}
											</button>
										</div>
									)}
									<div className="v3-seg-group">
										<button type="button" className={`v3-seg-btn ${theme === "light" ? "active" : ""}`} onClick={() => setTheme("light")}>
											{t("浅色")}
										</button>
										<button type="button" className={`v3-seg-btn ${theme === "dark" ? "active" : ""}`} onClick={() => setTheme("dark")}>
											{t("深色")}
										</button>
									</div>
								</div>
							</div>
							{panelMode && previewDoc !== null ? (
								<iframe
									className="v3-html-iframe"
									srcDoc={previewDoc}
									sandbox=""
									title={fileName}
								/>
							) : (
								<iframe
									className="v3-html-iframe"
									src={previewUrl}
									sandbox={previewScope === "card" ? CARD_PREVIEW_SANDBOX : "allow-scripts"}
									title={fileName}
								/>
							)}
							<PreviewEventList events={events} />
						</div>
					)}
				</div>
			)}
		</div>
	);
}

function JsCodeEditorView({
	scope,
	relPath,
	isProtected = false,
	revisionKey,
	busy = false,
	onQuoteRef,
	onSaved,
	onDeleted,
	toast,
}: {
	scope: FsScope;
	relPath: string;
	isProtected?: boolean;
	revisionKey: number;
	busy?: boolean;
	onQuoteRef: (scope: FsScope, relPath: string, kind: "file" | "directory") => void;
	onSaved: () => void;
	onDeleted: () => void;
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { busy: acting, run } = useAction(toast);
	const [loading, setLoading] = useState(true);
	const [content, setContent] = useState("");
	const [saved, setSaved] = useState("");
	const [checkRes, setCheckRes] = useState<WorkspaceCheckResult | null>(null);
	const dirty = content !== saved;
	const dirtyRef = useRef(false);
	dirtyRef.current = dirty;
	const loadedFileKeyRef = useRef("");
	const skipSelfRefreshRef = useRef(false);
	const loadSeqRef = useRef(0);
	const fileKey = `${scopeKeyOf(scope)}:${relPath}`;
	const fileName = relPath.split("/").pop() ?? relPath;
	const displayLabel = getFsDisplayMeta(scope, relPath, "file").label;

	const load = useCallback(async (isSameFile: boolean) => {
		const seq = ++loadSeqRef.current;
		if (!isSameFile) setLoading(true);
		try {
			apiGetCacheClear("/api/fs/file");
			const res = await fsReadFile(scope, relPath);
			if (loadSeqRef.current !== seq) return;
			setContent(res.content);
			setSaved(res.content);
			setCheckRes(null);
		} catch (e) {
			if (loadSeqRef.current !== seq) return;
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			if (loadSeqRef.current === seq) setLoading(false);
		}
	}, [scope, relPath, toast]);

	useEffect(() => {
		const isSameFile = loadedFileKeyRef.current === fileKey;
		if (isSameFile && dirtyRef.current) return;
		if (isSameFile && skipSelfRefreshRef.current) {
			skipSelfRefreshRef.current = false;
			return;
		}
		loadedFileKeyRef.current = fileKey;
		void load(isSameFile);
	}, [fileKey, revisionKey, load]);

	const handleSave = useCallback(() => {
		return run(async () => {
			await fsWriteFile(scope, relPath, content);
			setSaved(content);
			skipSelfRefreshRef.current = true;
			onSaved();
		}, t("已保存"));
	}, [scope, relPath, content, run, onSaved]);

	const handleCheck = () =>
		run(async () => {
			if (dirty) {
				await fsWriteFile(scope, relPath, content);
				setSaved(content);
				skipSelfRefreshRef.current = true;
				onSaved();
			}
			if (scope.kind === "workspace") {
				const res = await checkWorkspaceApi(scope.workspace);
				setCheckRes(res);
			}
		});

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
		}, t("已删除"));

	const fileIssues = useMemo(() => {
		if (!checkRes) return [];
		return [...checkRes.errors, ...checkRes.warnings].filter((i) => i.file === relPath || i.file.endsWith(fileName));
	}, [checkRes, relPath, fileName]);

	return (
		<div className="fs-viewer-body">
			<div className="fs-toolbar">
				<div className="fs-toolbar-meta">
					<strong>{displayLabel}</strong>
					{dirty && <span className="v3-badge accent">{t("未保存")}</span>}
				</div>
				<div className="fs-toolbar-acts">
					{scope.kind === "workspace" && (
						<button type="button" className="drawer-btn" disabled={acting || busy} onClick={() => void handleCheck()}>
							{t("检查语法")}
						</button>
					)}
					<button type="button" className="drawer-btn" onClick={() => onQuoteRef(scope, relPath, "file")}>
						<IconQuoteRef size={13} /> {t("引用")}
					</button>
					<button type="button" className="drawer-btn spv2-modal-ok" disabled={acting || busy || !dirty} onClick={() => void handleSave()}>
						<IconSave size={13} /> {acting ? t("保存中…") : t("保存")}
					</button>
					{!isProtected && (
						<ConfirmButton className="drawer-btn danger" disabled={acting || busy} confirmText={t("确认删除")} onConfirm={handleDelete}>
							<IconTrash size={13} />
						</ConfirmButton>
					)}
				</div>
			</div>

			{checkRes && (
				<div className={`v3-check-banner ${fileIssues.length === 0 ? "ok" : "error"}`}>
					{fileIssues.length === 0 ? (
						<span>{t("语法检查通过（当前工作区共检查 {n} 个脚本文件）", { n: checkRes.checked.scriptFiles })}</span>
					) : (
						fileIssues.map((iss, idx) => (
							<div key={idx}>
								[{iss.severity}] {iss.message}
							</div>
						))
					)}
				</div>
			)}

			{loading ? (
				<div className="fs-empty-state">{t("读取中…")}</div>
			) : (
				<textarea
					className="v3-html-code"
					value={content}
					onChange={(e) => setContent(e.target.value)}
					spellCheck={false}
				/>
			)}
		</div>
	);
}
