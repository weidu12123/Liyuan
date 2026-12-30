/**
 * 世界线 V2：基于会话树自动生长的可交互画布（从左到右）。
 * - 底层 SVG 绘制平滑贝塞尔分叉连线；上层 HTML 节点卡片展示楼层、用户输入与角色回复摘要。
 * - 支持鼠标拖拽平移、滚轮/按钮缩放、定位当前节点、单击预览详情、双击或点按钮无损跳转。
 * - 手动 /store 存档自动融合为节点上的金色书签徽章。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiGet, apiPost } from "../api.ts";
import { useAction, usePanelData, usePanelTopicTick } from "./kit.tsx";
import { IconClose } from "./icons.tsx";
import { t } from "../i18n/index.ts";

export interface AutoWorldlineBookmarkDto {
	id: string;
	name: string;
	worldlineId: string;
	worldlineName: string;
}

export interface AutoWorldlineNodeDto {
	id: string;
	parentId: string | null;
	kind: "greeting" | "turn" | "reply";
	jumpEntryId: string;
	floor: number;
	userPreview: string;
	replyPreview: string;
	createdAt: number;
	onCurrentBranch: boolean;
	isCurrent: boolean;
	bookmark?: AutoWorldlineBookmarkDto;
}

export interface AutoWorldlineGraphDto {
	nodes: AutoWorldlineNodeDto[];
	currentNodeId: string | null;
	branchCount: number;
	leafEntryId: string | null;
}

export interface WorldlineViewDto {
	lines: Array<{
		id: string;
		name: string;
		forkFromSaveId?: string;
		saves: Array<{
			id: string;
			name: string;
			entryId: string;
			createdAt: number;
			parentSaveId?: string;
			onCurrentBranch: boolean;
			worldlineId: string;
		}>;
	}>;
	currentSaveId: string | null;
	leafEntryId: string | null;
	graph?: AutoWorldlineGraphDto;
}

interface PlacedNode extends AutoWorldlineNodeDto {
	col: number;
	row: number;
	x: number;
	y: number;
}

interface Props {
	toast: (level: "info" | "warning" | "error", text: string) => void;
	runCommand: (text: string) => void;
	onStore: () => void;
	streamingBusy?: boolean;
}

const CARD_W = 196;
const CARD_H = 80;
const GAP_X = 56;
const GAP_Y = 24;
const PAD_X = 32;
const PAD_Y = 32;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 1.4;

/** 左→右树形布局：列 = 深度，行 = 分支轨（当前分支优先置顶） */
function layoutAutoGraph(graph: AutoWorldlineGraphDto): {
	nodes: PlacedNode[];
	edges: Array<{ from: string; to: string; onBranch: boolean }>;
	width: number;
	height: number;
} {
	const byId = new Map<string, PlacedNode>();
	for (const n of graph.nodes) {
		byId.set(n.id, { ...n, col: 0, row: 0, x: 0, y: 0 });
	}

	const children = new Map<string, string[]>();
	const roots: string[] = [];
	for (const n of byId.values()) {
		if (!n.parentId || !byId.has(n.parentId)) {
			roots.push(n.id);
		} else {
			const list = children.get(n.parentId) ?? [];
			list.push(n.id);
			children.set(n.parentId, list);
		}
	}

	const sortIds = (ids: string[]) =>
		ids.sort((a, b) => {
			const na = byId.get(a)!;
			const nb = byId.get(b)!;
			if (na.onCurrentBranch !== nb.onCurrentBranch) return na.onCurrentBranch ? -1 : 1;
			return na.createdAt - nb.createdAt;
		});

	sortIds(roots);
	for (const kids of children.values()) sortIds(kids);

	const depthOf = (id: string, guard = new Set<string>()): number => {
		if (guard.has(id)) return 0;
		guard.add(id);
		const n = byId.get(id);
		if (!n?.parentId || !byId.has(n.parentId)) return 0;
		return 1 + depthOf(n.parentId, guard);
	};
	for (const n of byId.values()) n.col = depthOf(n.id);

	let nextRow = 0;
	const assignRow = (id: string): { min: number; max: number } => {
		const kids = children.get(id) ?? [];
		if (kids.length === 0) {
			const r = nextRow++;
			byId.get(id)!.row = r;
			return { min: r, max: r };
		}
		const ranges = kids.map(assignRow);
		const min = ranges[0].min;
		const max = ranges[ranges.length - 1].max;
		byId.get(id)!.row = (min + max) / 2;
		return { min, max };
	};
	for (const r of roots) assignRow(r);

	const nodes = [...byId.values()];
	let maxCol = 0;
	let maxRow = 0;
	for (const n of nodes) {
		n.x = PAD_X + n.col * (CARD_W + GAP_X);
		n.y = PAD_Y + n.row * (CARD_H + GAP_Y);
		maxCol = Math.max(maxCol, n.col);
		maxRow = Math.max(maxRow, n.row);
	}

	const edges: Array<{ from: string; to: string; onBranch: boolean }> = [];
	for (const n of nodes) {
		if (!n.parentId || !byId.has(n.parentId)) continue;
		const parent = byId.get(n.parentId)!;
		edges.push({
			from: n.parentId,
			to: n.id,
			onBranch: parent.onCurrentBranch && n.onCurrentBranch,
		});
	}

	const width = PAD_X * 2 + (maxCol + 1) * CARD_W + maxCol * GAP_X + 40;
	const height = PAD_Y * 2 + (maxRow + 1) * CARD_H + maxRow * GAP_Y + 40;
	return { nodes, edges, width: Math.max(width, 320), height: Math.max(height, 180) };
}

/** 平滑三次贝塞尔连线：父卡片右中 → 子卡片左中 */
function bezierEdgePath(from: PlacedNode, to: PlacedNode): string {
	const x1 = from.x + CARD_W;
	const y1 = from.y + CARD_H / 2;
	const x2 = to.x;
	const y2 = to.y + CARD_H / 2;
	const dx = Math.max(24, (x2 - x1) * 0.5);
	return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
}

const fmtTime = (ts: number) => {
	if (!ts) return "";
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const fmtDateTime = (ts: number) => {
	if (!ts) return "";
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export function WorldlinePanel({ toast, onStore, streamingBusy = false }: Props) {
	const load = useCallback(() => apiGet<WorldlineViewDto>("/api/worldline"), []);
	const { data, error, loading, refreshing, reload } = usePanelData(load, {
		watchAgent: true,
		topics: ["worldline"],
		cacheKey: "/api/worldline",
	});
	const wlTopicTick = usePanelTopicTick("worldline");
	const { busy, run } = useAction(toast);

	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [zoom, setZoom] = useState(0.92);
	const [pan, setPan] = useState({ x: 0, y: 0 });
	const [dragging, setDragging] = useState(false);

	const stageRef = useRef<HTMLDivElement | null>(null);
	const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
	const centeredOnceRef = useRef(false);

	// 切换会话/世界线重绘时，清理选中并允许自动重新居中到新会话的当前节点
	useEffect(() => {
		centeredOnceRef.current = false;
		setSelectedId(null);
	}, [wlTopicTick]);

	const graph = data?.graph ?? null;
	const layout = useMemo(() => (graph && graph.nodes.length > 0 ? layoutAutoGraph(graph) : null), [graph]);

	const nodeById = useMemo(() => {
		const m = new Map<string, PlacedNode>();
		if (layout) for (const n of layout.nodes) m.set(n.id, n);
		return m;
	}, [layout]);

	const selectedNode = selectedId ? nodeById.get(selectedId) ?? null : null;

	const centerOnNode = useCallback(
		(target: PlacedNode | null, targetZoom = zoom) => {
			const el = stageRef.current;
			if (!el || !target) return;
			const rect = el.getBoundingClientRect();
			const cx = target.x + CARD_W / 2;
			const cy = target.y + CARD_H / 2;
			setPan({
				x: Math.round(rect.width * 0.55 - cx * targetZoom),
				y: Math.round(rect.height * 0.45 - cy * targetZoom),
			});
		},
		[zoom],
	);

	// 首次加载数据时自动定位到当前节点
	useEffect(() => {
		if (!layout || centeredOnceRef.current) return;
		const cur = (graph?.currentNodeId && nodeById.get(graph.currentNodeId)) || layout.nodes[layout.nodes.length - 1] || null;
		if (cur) {
			centeredOnceRef.current = true;
			centerOnNode(cur, zoom);
		}
	}, [layout, graph?.currentNodeId, nodeById, centerOnNode, zoom]);

	const jumpToNode = (node: PlacedNode, requireConfirm = false) => {
		if (node.isCurrent || busy || streamingBusy) return;
		if (requireConfirm && !window.confirm(t("切换到世界线节点「{label}」？当前进度仍保留在会话树中，可随时切回。", { label: kindLabel(node) }))) {
			return;
		}
		void run(async () => {
			await apiPost("/api/worldline/jump", { entryId: node.jumpEntryId });
			setSelectedId(null);
			reload();
		}, t("已切换到世界线节点"));
	};

	const removeBookmark = (saveId: string, name: string) => {
		void run(async () => {
			await apiPost("/api/worldline/delete-save", { saveId });
			reload();
		}, t("已删除存档「{name}」", { name }));
	};

	const clampZoom = (z: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(z * 100) / 100));

	// 使用原生非 passive wheel 监听以允许 preventDefault 缩放画布且避免浏览器控制台 passive 警告
	useEffect(() => {
		const el = stageRef.current;
		if (!el || !layout) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			const delta = e.deltaY > 0 ? -0.08 : 0.08;
			setZoom((z) => clampZoom(z + delta));
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, [layout]);

	const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
		if (e.button !== 0) return;
		if ((e.target as HTMLElement).closest(".wl-card")) return;
		e.currentTarget.setPointerCapture(e.pointerId);
		dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y };
		setDragging(true);
	};

	const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
		if (!dragRef.current) return;
		setPan({
			x: dragRef.current.origX + (e.clientX - dragRef.current.startX),
			y: dragRef.current.origY + (e.clientY - dragRef.current.startY),
		});
	};

	const handlePointerUp = () => {
		dragRef.current = null;
		setDragging(false);
	};

	const locateCurrent = () => {
		if (!layout) return;
		const cur = (graph?.currentNodeId && nodeById.get(graph.currentNodeId)) || layout.nodes[layout.nodes.length - 1] || null;
		centerOnNode(cur, zoom);
	};

	const kindLabel = (n: PlacedNode) =>
		n.kind === "greeting" ? t("开场") : n.kind === "reply" ? t("变体") : `#${n.floor}`;

	return (
		<div className="panel-body worldline-panel">
			<div className="wl-toolbar">
				<div className="wl-toolbar-left">
					{graph && graph.nodes.length > 0 && (
						<span className="wl-stats">
							{t("{n} 节点 · {b} 分支", { n: graph.nodes.length, b: graph.branchCount })}
						</span>
					)}
					<button type="button" className="drawer-btn" onClick={locateCurrent} disabled={!layout}>
						{t("定位当前")}
					</button>
					<button type="button" className="drawer-btn primary" onClick={onStore} disabled={busy}>
						{t("＋ 存档")}
					</button>
				</div>
				<div className="wl-toolbar-right">
					<div className="wl-zoom-group" role="group" aria-label={t("画布缩放")}>
						<button type="button" className="wl-zoom-btn" onClick={() => setZoom((z) => clampZoom(z - 0.12))} title={t("缩小")}>
							−
						</button>
						<button type="button" className="wl-zoom-pct" onClick={() => setZoom(1)} title={t("重置缩放")}>
							{Math.round(zoom * 100)}%
						</button>
						<button type="button" className="wl-zoom-btn" onClick={() => setZoom((z) => clampZoom(z + 0.12))} title={t("放大")}>
							＋
						</button>
					</div>
					<button type="button" className="drawer-btn" onClick={reload} disabled={loading || refreshing}>
						{refreshing ? t("刷新中…") : t("刷新")}
					</button>
				</div>
			</div>

			{loading && !data && <div className="panel-empty">{t("加载中…")}</div>}
			{error && <div className="panel-error">{error}</div>}
			{data && (!layout || layout.nodes.length === 0) && (
				<div className="panel-empty">{t("尚无对话节点。发送消息后世界线会自动生长，回退或重生成会自动画出分叉。")}</div>
			)}

			{layout && layout.nodes.length > 0 && (
				<div
					ref={stageRef}
					className={`wl-stage${dragging ? " dragging" : ""}`}
					onPointerDown={handlePointerDown}
					onPointerMove={handlePointerMove}
					onPointerUp={handlePointerUp}
					onPointerCancel={handlePointerUp}
					role="region"
					aria-label={t("世界线画布")}
				>
					<div
						className="wl-world"
						style={{
							width: layout.width,
							height: layout.height,
							transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
						}}
					>
						<svg className="wl-edges-svg" width={layout.width} height={layout.height} aria-hidden="true">
							{layout.edges
								.slice()
								.sort((a, b) => Number(a.onBranch) - Number(b.onBranch))
								.map((e) => {
									const a = nodeById.get(e.from)!;
									const b = nodeById.get(e.to)!;
									return (
										<path
											key={`${e.from}-${e.to}`}
											className={`wl-edge${e.onBranch ? " on-branch" : ""}`}
											d={bezierEdgePath(a, b)}
											fill="none"
										/>
									);
								})}
						</svg>

						{layout.nodes.map((n) => {
							const isSelected = n.id === selectedId;
							return (
								<button
									key={n.id}
									type="button"
									className={`wl-card${n.onCurrentBranch ? " on-branch" : ""}${n.isCurrent ? " current" : ""}${isSelected ? " selected" : ""}`}
									style={{ left: n.x, top: n.y, width: CARD_W, minHeight: CARD_H }}
									onClick={() => setSelectedId(isSelected ? null : n.id)}
									onDoubleClick={() => jumpToNode(n, true)}
								>
									<div className="wl-card-head">
										<span className="wl-card-floor">{kindLabel(n)}</span>
										{n.bookmark && (
											<span className="wl-card-bm" title={n.bookmark.name}>
												★ {n.bookmark.name}
											</span>
										)}
										<span className="wl-card-time">{fmtTime(n.createdAt)}</span>
										{n.isCurrent && <span className="wl-card-cur">{t("当前")}</span>}
									</div>
									{n.userPreview && <div className="wl-card-user">{n.userPreview}</div>}
									{n.replyPreview && <div className="wl-card-reply">{n.replyPreview}</div>}
									{!n.userPreview && !n.replyPreview && (
										<div className="wl-card-reply">{t("（无正文预览）")}</div>
									)}
								</button>
							);
						})}
					</div>
				</div>
			)}

			{selectedNode && (
				<div className="wl-inspector" role="region" aria-label={t("节点详情")}>
					<div className="wl-inspector-head">
						<div className="wl-inspector-title">
							<span className="wl-card-floor">{kindLabel(selectedNode)}</span>
							{selectedNode.bookmark && <span className="wl-card-bm">★ {selectedNode.bookmark.name}</span>}
							<span className="wl-inspector-time">{fmtDateTime(selectedNode.createdAt)}</span>
						</div>
						<button type="button" className="wl-inspector-close" onClick={() => setSelectedId(null)} aria-label={t("关闭")}>
							<IconClose size={14} />
						</button>
					</div>
					<div className="wl-inspector-body">
						{selectedNode.userPreview && (
							<div className="wl-inspector-line">
								<strong>{t("我")}：</strong>
								<span>{selectedNode.userPreview}</span>
							</div>
						)}
						{selectedNode.replyPreview && (
							<div className="wl-inspector-line muted">
								<strong>{t("回复")}：</strong>
								<span>{selectedNode.replyPreview}</span>
							</div>
						)}
					</div>
					<div className="wl-inspector-actions">
						<button
							type="button"
							className="drawer-btn primary"
							onClick={() => jumpToNode(selectedNode)}
							disabled={busy || selectedNode.isCurrent}
						>
							{selectedNode.isCurrent ? t("已在当前节点") : t("跳转到此节点")}
						</button>
						{selectedNode.bookmark && (
							<button
								type="button"
								className="drawer-btn danger"
								onClick={() => removeBookmark(selectedNode.bookmark!.id, selectedNode.bookmark!.name)}
								disabled={busy}
							>
								{t("删除书签")}
							</button>
						)}
					</div>
				</div>
			)}
		</div>
	);
}

/** 存档命名弹窗（保留为手动书签入口） */
export function StoreModal({
	defaultName,
	onCancel,
	onConfirm,
}: {
	defaultName: string;
	onCancel: () => void;
	onConfirm: (name: string) => void;
}) {
	const [name, setName] = useState(defaultName);
	return (
		<div className="wl-menu-backdrop" role="presentation" onClick={onCancel}>
			<div
				className="wl-menu store-modal"
				role="dialog"
				aria-modal="true"
				aria-labelledby="store-modal-title"
				onClick={(e) => e.stopPropagation()}
			>
				<h4 id="store-modal-title">{t("存档")}</h4>
				<p className="field-hint">{t("给当前节点加一个书签名称，方便在世界线画布上快速识别。")}</p>
				<input
					className="field-input"
					value={name}
					onChange={(e) => setName(e.target.value)}
					autoFocus
					onKeyDown={(e) => {
						if (e.key === "Enter") {
							e.preventDefault();
							onConfirm(name.trim() || defaultName);
						}
						if (e.key === "Escape") onCancel();
					}}
				/>
				<div className="panel-row" style={{ marginTop: 12 }}>
					<button type="button" className="drawer-btn primary" onClick={() => onConfirm(name.trim() || defaultName)}>
						{t("保存")}
					</button>
					<button type="button" className="drawer-btn" onClick={onCancel}>
						{t("取消")}
					</button>
				</div>
			</div>
		</div>
	);
}
