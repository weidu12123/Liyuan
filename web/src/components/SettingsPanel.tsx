/**
 * 设置面板：外观（昼夜）+ 世界书扫描 + agent 行为 + 内置向量记忆。
 * 主题立刻生效、只存本机 localStorage，不写 rp.config。
 * 记忆配置写 `.liyuan-memory/config.json`，不必重载 agent。
 */

import { useEffect, useRef, useState } from "react";
import {
	api,
	apiGet,
	apiPut,
	createBackup,
	downloadBackup,
	fetchWorkspaceSandboxGrants,
	importBackup,
	saveWorkspaceSandboxGrants,
	type RelayPolicyView,
	type RpConfigView,
} from "../api.ts";
import { bumpPanelTopic, ConfirmButton, PanelStatus, SliderField, Toggle, useAction, usePanelData, usePanelManualRefreshTick, usePanelTopicTick } from "./kit.tsx";
import { AssetProtectSection } from "./AssetProtectSection.tsx";
import { t } from "../i18n/index.ts";

type MemoryStoreStats = {
	id: string;
	name: string;
	kind: string;
	enabled: boolean;
	everyNTurns: number;
	chunkCount: number;
	maxChunks: number;
};

type MemoryStatus = {
	config: {
		enabled: boolean;
		searchTopK: number;
		injectOnTurn?: boolean;
		embedMode?: "local" | "cloud";
		cloudEmbed?: { baseUrl: string; apiKey: string; model: string };
		cloudEmbedConfigured?: boolean;
		stores: Array<{ id: string; everyNTurns: number; enabled: boolean }>;
	};
	stores: MemoryStoreStats[];
	/** 当前对话作用域（角色卡 + 会话） */
	scope?: { sessionId: string; card?: string; scopeId: string };
};

type MemoryChunkRow = {
	id: string;
	text: string;
	textLen: number;
	meta?: { source?: string; title?: string; fileName?: string; mergeCount?: number };
	createdAt: string;
};

/** 条目管理列表：刷新 + 单条删除 */
function MemoryChunkManager({
	storeId,
	label,
	enabled,
	busy,
	run,
	toast,
	onChanged,
}: {
	storeId: string;
	label: string;
	enabled: boolean;
	busy: boolean;
	run: (fn: () => Promise<void>, doneText?: string) => Promise<void>;
	toast: (level: "info" | "warning" | "error", text: string) => void;
	onChanged: () => void;
}) {
	const [open, setOpen] = useState(false);
	const [chunks, setChunks] = useState<MemoryChunkRow[]>([]);
	const [loading, setLoading] = useState(false);
	const manualTick = usePanelManualRefreshTick();
	const memoryTopicTick = usePanelTopicTick("memory");

	const refresh = async (bypassCache = true) => {
		setLoading(true);
		try {
			const r = await apiGet<{ chunks: MemoryChunkRow[] }>(
				`/api/memory/chunks?storeId=${encodeURIComponent(storeId)}`,
				{ bypassCache },
			);
			setChunks(r.chunks ?? []);
		} catch (e) {
			toast("error", e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		if (open) void refresh(true);
	}, [open, storeId, manualTick, memoryTopicTick]);

	const del = (id: string) =>
		run(async () => {
			await api("/api/memory/chunk/delete", {
				method: "POST",
				body: JSON.stringify({ storeId, id }),
			});
			setChunks((cs) => cs.filter((c) => c.id !== id));
			onChanged();
		}, t("已删除条目"));

	return (
		<div className="memory-chunk-mgr" style={{ marginTop: 8 }}>
			<div className="access-actions" style={{ gap: 8 }}>
				<button
					type="button"
					className="drawer-btn"
					disabled={!enabled}
					onClick={() => setOpen((v) => !v)}
				>
					{open ? t("收起条目") : t("管理「{label}」条目", { label })}
				</button>
				{open ? (
					<button type="button" className="drawer-btn" disabled={busy || loading} onClick={() => void refresh(true)}>
						{loading ? t("加载中…") : t("刷新列表")}
					</button>
				) : null}
			</div>
			{open && (
				<div className="memory-chunk-list">
					{loading && !chunks.length ? <div className="field-hint">{t("加载中…")}</div> : null}
					{!loading && chunks.length === 0 ? <div className="field-hint">{t("暂无条目")}</div> : null}
					<ul className="memory-hits">
						{chunks.map((c) => {
							const src =
								c.meta?.source === "import"
									? t("导入")
									: c.meta?.source === "manual"
										? t("手动")
										: c.meta?.source === "narrative"
											? t("剧情")
											: c.meta?.source || "";
							const title = c.meta?.title || c.meta?.fileName || "";
							const merge = c.meta?.mergeCount && c.meta.mergeCount > 1 ? t(" · 合并×{n}", { n: c.meta.mergeCount }) : "";
							return (
								<li key={c.id} className="memory-chunk-item">
									<div className="memory-chunk-meta">
										<span className="memory-score">
											{src}
											{title ? ` · ${title}` : ""}
											{merge} · {t("{n}字", { n: c.textLen })}
										</span>
										<button
											type="button"
											className="drawer-btn"
											disabled={busy}
											onClick={() => void del(c.id)}
											style={{ marginLeft: 8, padding: "2px 8px", fontSize: 12 }}
										>
											{t("删除")}
										</button>
									</div>
									<div className="memory-chunk-text">
										{c.text.slice(0, 220)}
										{c.text.length > 220 ? "…" : ""}
									</div>
								</li>
							);
						})}
					</ul>
				</div>
			)}
		</div>
	);
}

/** 内置向量记忆：剧情库（agent 合并）+ 额外库（导入/手动 + 条目管理） */
function MemorySection({ toast }: { toast: (level: "info" | "warning" | "error", text: string) => void }) {
	const { data, error, loading, reload } = usePanelData(() => apiGet<MemoryStatus>("/api/memory"), {
		cacheKey: "/api/memory",
		topics: ["memory"],
	});
	const { busy, run } = useAction(toast);
	const [open, setOpen] = useState(false);
	const [enabled, setEnabled] = useState(false);
	const [searchTopK, setSearchTopK] = useState(5);
	const [injectOnTurn, setInjectOnTurn] = useState(true);
	const [embedMode, setEmbedMode] = useState<"local" | "cloud">("local");
	const [cloudBase, setCloudBase] = useState("https://api.openai.com/v1");
	const [cloudKey, setCloudKey] = useState("");
	const [cloudModel, setCloudModel] = useState("text-embedding-3-small");
	const [keyConfigured, setKeyConfigured] = useState(false);
	const [narrativeEvery, setNarrativeEvery] = useState(3);
	const [narrativeOn, setNarrativeOn] = useState(true);
	const [externalOn, setExternalOn] = useState(true);
	const [probeQ, setProbeQ] = useState("");
	const [probeHits, setProbeHits] = useState<Array<{ text: string; score: number }>>([]);
	const [manualText, setManualText] = useState("");
	const [manualTitle, setManualTitle] = useState("");
	const fileRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!data) return;
		setEnabled(data.config.enabled);
		setSearchTopK(data.config.searchTopK);
		setInjectOnTurn(data.config.injectOnTurn !== false);
		setEmbedMode(data.config.embedMode === "cloud" ? "cloud" : "local");
		setCloudBase(data.config.cloudEmbed?.baseUrl || "https://api.openai.com/v1");
		setCloudModel(data.config.cloudEmbed?.model || "text-embedding-3-small");
		setKeyConfigured(data.config.cloudEmbedConfigured === true);
		setCloudKey("");
		const nar = data.stores.find((s) => s.id === "narrative");
		const ext = data.stores.find((s) => s.id === "external");
		if (nar) {
			setNarrativeOn(nar.enabled);
			setNarrativeEvery(nar.everyNTurns);
		}
		if (ext) setExternalOn(ext.enabled);
		if (data.config.enabled) setOpen(true);
	}, [data]);

	const save = () =>
		run(async () => {
			await apiPut("/api/memory", {
				enabled,
				searchTopK,
				injectOnTurn,
				embedMode,
				cloudEmbed: {
					baseUrl: cloudBase,
					apiKey: cloudKey.trim() || (keyConfigured ? "••••••••" : ""),
					model: cloudModel,
				},
				stores: [
					{ id: "narrative", enabled: narrativeOn, everyNTurns: narrativeEvery },
					{ id: "external", enabled: externalOn },
				],
			});
			reload();
		}, t("记忆设置已保存"));

	const probeEmbed = () =>
		run(async () => {
			await apiPut("/api/memory", {
				embedMode: "cloud",
				cloudEmbed: {
					baseUrl: cloudBase,
					apiKey: cloudKey.trim() || (keyConfigured ? "••••••••" : ""),
					model: cloudModel,
				},
			});
			const r = await api<{ ok: boolean; dim?: number; error?: string }>("/api/memory/probe-embed", {
				method: "POST",
				body: "{}",
			});
			if (!r.ok) throw new Error(r.error || t("探测失败"));
			reload();
		}, t("云端 embedding 正常"));

	const clearStore = (storeId: string, label: string) =>
		run(async () => {
			await api("/api/memory/clear", { method: "POST", body: JSON.stringify({ storeId }) });
			reload();
			bumpPanelTopic("memory");
		}, t("已清空「{label}」", { label }));

	const reembedAll = () =>
		run(async () => {
			await apiPut("/api/memory", {
				enabled,
				searchTopK,
				injectOnTurn,
				embedMode,
				cloudEmbed: {
					baseUrl: cloudBase,
					apiKey: cloudKey.trim() || (keyConfigured ? "••••••••" : ""),
					model: cloudModel,
				},
				stores: [
					{ id: "narrative", enabled: narrativeOn, everyNTurns: narrativeEvery },
					{ id: "external", enabled: externalOn },
				],
			});
			const r = await api<{
				totalUpdated?: number;
				totalChunks?: number;
				mode?: string;
				model?: string;
			}>("/api/memory/reembed", {
				method: "POST",
				body: "{}",
			});
			reload();
			const n = r.totalUpdated ?? 0;
			const total = r.totalChunks ?? 0;
			if (total === 0) toast("info", t("当前对话库为空，无需重向量化"));
			else toast("info", t("重向量化完成：{n}/{total} 条（{mode}）", { n, total, mode: r.mode === "cloud" ? r.model : t("本地") }));
		});

	const onImportFile = async (file: File) => {
		const text = await file.text();
		await run(async () => {
			await api("/api/memory/import", {
				method: "POST",
				body: JSON.stringify({ storeId: "external", text, fileName: file.name }),
			});
			reload();
			bumpPanelTopic("memory");
		}, t("已导入到额外库"));
	};

	const manualAdd = () =>
		run(async () => {
			const text = manualText.trim();
			if (text.length < 8) throw new Error(t("内容太短"));
			await api("/api/memory/manual", {
				method: "POST",
				body: JSON.stringify({
					text,
					title: manualTitle.trim() || undefined,
					storeId: "external",
				}),
			});
			setManualText("");
			reload();
			bumpPanelTopic("memory");
		}, t("已写入额外库"));

	const probe = () =>
		run(async () => {
			const r = await api<{ hits: Array<{ text: string; score: number }> }>("/api/memory/search", {
				method: "POST",
				body: JSON.stringify({ storeId: "narrative", query: probeQ, topK: searchTopK }),
			});
			setProbeHits(r.hits ?? []);
		}, t("检索完成"));

	const narCount = data?.stores.find((s) => s.id === "narrative")?.chunkCount ?? 0;
	const narMax = data?.stores.find((s) => s.id === "narrative")?.maxChunks ?? "—";
	const extCount = data?.stores.find((s) => s.id === "external")?.chunkCount ?? 0;
	const extMax = data?.stores.find((s) => s.id === "external")?.maxChunks ?? "—";

	return (
		<section className="sp-section">
			<h4>{t("向量记忆")}</h4>
			<div className="field-hint">
				{t("按当前工作区隔离，扮演与写作模式共享检索。")}
				<strong>{t("剧情数据库")}</strong>{t("随正文改动自动增量同步；")}
				<strong>{t("额外数据库")}</strong>{t("用于导入与手动向量化（每段可成条目，可逐条删除）。")}
			</div>
			{data?.scope?.card ? (
				<div className="field-hint">
					{t("当前工作区库：{name}", { name: data.scope.card.split(/[/\\]/).pop() ?? data.scope.card })}
				</div>
			) : data?.scope?.sessionId ? (
				<div className="field-hint">
					{t("当前库作用域：会话 {id}…", { id: data.scope.sessionId.slice(0, 8) })}
				</div>
			) : null}
			{loading && !data ? <div className="field-hint">{t("加载中…")}</div> : null}
			{error ? <div className="field-hint" style={{ color: "var(--danger, #c44)" }}>{error}</div> : null}
			<div className="toggle-row">
				<span>{t("启用向量记忆")}</span>
				<Toggle
					checked={enabled}
					onChange={(v) => {
						setEnabled(v);
						setOpen(v);
						void run(async () => {
							await apiPut("/api/memory", { enabled: v });
							reload();
						}, t("记忆设置已保存"));
					}}
				/>
			</div>
			{(open || enabled) && data && (
				<div className="memory-panel">
					<div className="field-label" style={{ marginBottom: 6 }}>
						{t("嵌入模式")}
					</div>
					<div className="access-actions" style={{ gap: 8, marginBottom: 8 }}>
						<button
							type="button"
							className={`drawer-btn ${embedMode === "local" ? "save-btn" : ""}`}
							onClick={() => setEmbedMode("local")}
						>
							{t("本地（免模型）")}
						</button>
						<button
							type="button"
							className={`drawer-btn ${embedMode === "cloud" ? "save-btn" : ""}`}
							onClick={() => setEmbedMode("cloud")}
						>
							{t("云端 embedding")}
						</button>
					</div>
					<div className="field-hint">
						{t("换模式后用「重向量化」保留原文只重算向量（云端只花 embedding 费）。")}
					</div>
					{embedMode === "cloud" && (
						<div className="memory-cloud">
							<input
								className="field-input"
								placeholder={t("Base URL（如 https://api.openai.com/v1）")}
								value={cloudBase}
								onChange={(e) => setCloudBase(e.target.value)}
							/>
							<input
								className="field-input"
								type="password"
								placeholder={keyConfigured ? t("API Key（已保存，留空不改）") : "API Key"}
								value={cloudKey}
								autoComplete="off"
								onChange={(e) => setCloudKey(e.target.value)}
							/>
							<input
								className="field-input"
								placeholder={t("模型名（如 text-embedding-3-small）")}
								value={cloudModel}
								onChange={(e) => setCloudModel(e.target.value)}
							/>
							<button type="button" className="drawer-btn" disabled={busy} onClick={() => void probeEmbed()}>
								{t("测试 embedding 连接")}
							</button>
						</div>
					)}
					<div className="access-actions" style={{ marginTop: 8 }}>
						<button
							type="button"
							className="drawer-btn save-btn"
							disabled={busy || !enabled}
							onClick={() => void reembedAll()}
						>
							{t("按当前模式重向量化")}
						</button>
					</div>

					{/* —— 剧情数据库 —— */}
					<div className="toggle-row" style={{ marginTop: 14 }}>
						<span>{t("剧情数据库")}</span>
						<Toggle checked={narrativeOn} onChange={setNarrativeOn} />
					</div>
					<div className="field-hint">
						{t("条数 {count} / {max}。V3 工作区随 story 正文改动自动增量同步，扮演与写作共享检索。", { count: narCount, max: narMax })}
					</div>
					{narrativeOn && (
						<SliderField
							label={t("旧存档轮次入库频率")}
							hint={t("仅用于未迁移的旧存档（V3 工作区按正文自动增量同步）；0=不自动写")}
							value={narrativeEvery}
							min={0}
							max={20}
							onChange={setNarrativeEvery}
						/>
					)}
					<div className="access-actions">
						<ConfirmButton
							className="drawer-btn"
							disabled={busy}
							confirmText={t("确认清空剧情库")}
							onConfirm={() => clearStore("narrative", t("剧情数据库"))}
						>
							{t("清空剧情库")}
						</ConfirmButton>
					</div>
					<MemoryChunkManager
						storeId="narrative"
						label={t("剧情")}
						enabled={enabled}
						busy={busy}
						run={run}
						toast={toast}
						onChanged={reload}
					/>

					{/* —— 额外数据库 —— */}
					<div className="toggle-row" style={{ marginTop: 14 }}>
						<span>{t("额外数据库")}</span>
						<Toggle checked={externalOn} onChange={setExternalOn} />
					</div>
					<div className="field-hint">
						{t("条数 {count} / {max}。导入文件会切块成多条；手动向量化短文 1 条、长文多条。可逐条删除。", { count: extCount, max: extMax })}
					</div>
					<div className="access-actions">
						<button type="button" className="drawer-btn" disabled={busy || !enabled} onClick={() => fileRef.current?.click()}>
							{t("导入文本文件")}
						</button>
						<input
							ref={fileRef}
							type="file"
							accept=".txt,.md,.text,text/plain,text/markdown"
							hidden
							onChange={(e) => {
								const f = e.target.files?.[0];
								if (f) void onImportFile(f);
								if (fileRef.current) fileRef.current.value = "";
							}}
						/>
						<ConfirmButton
							className="drawer-btn"
							disabled={busy}
							confirmText={t("确认清空额外库")}
							onConfirm={() => clearStore("external", t("额外数据库"))}
						>
							{t("清空额外库")}
						</ConfirmButton>
					</div>
					<div className="field-label" style={{ marginTop: 10, marginBottom: 4 }}>
						{t("手动向量化（写入额外库）")}
					</div>
					<input
						className="field-input"
						placeholder={t("可选标题")}
						value={manualTitle}
						onChange={(e) => setManualTitle(e.target.value)}
						disabled={!enabled || busy}
					/>
					<textarea
						className="field-input"
						placeholder={t("粘贴要记住的设定/摘录…")}
						value={manualText}
						onChange={(e) => setManualText(e.target.value)}
						rows={4}
						disabled={!enabled || busy}
						style={{ resize: "vertical", minHeight: 72 }}
					/>
					<div className="access-actions">
						<button
							type="button"
							className="drawer-btn save-btn"
							disabled={busy || !enabled || manualText.trim().length < 8}
							onClick={() => void manualAdd()}
						>
							{t("写入额外库")}
						</button>
					</div>
					<MemoryChunkManager
						storeId="external"
						label={t("额外")}
						enabled={enabled}
						busy={busy}
						run={run}
						toast={toast}
						onChanged={reload}
					/>

					<div className="toggle-row" style={{ marginTop: 12 }}>
						<span>{t("每轮自动检索并注入模型")}</span>
						<Toggle checked={injectOnTurn} onChange={setInjectOnTurn} />
					</div>
					<div className="field-hint">
						{t("开=用户发言后检索剧情库+额外库，以【剧情记忆】注入。关=只入库不注入。")}
					</div>
					<SliderField
						label={t("检索 / 注入条数 top-k")}
						hint={t("试检索与每轮注入共用上限")}
						value={searchTopK}
						min={1}
						max={15}
						onChange={setSearchTopK}
					/>
					<div className="access-actions" style={{ flexWrap: "wrap", gap: 8 }}>
						<input
							className="field-input"
							placeholder={t("试检索剧情库…")}
							value={probeQ}
							onChange={(e) => setProbeQ(e.target.value)}
							style={{ flex: 1, minWidth: 120 }}
						/>
						<button type="button" className="drawer-btn" disabled={busy || !probeQ.trim() || !enabled} onClick={() => void probe()}>
							{t("检索")}
						</button>
					</div>
					{probeHits.length > 0 && (
						<ul className="memory-hits">
							{probeHits.map((h, i) => (
								<li key={i}>
									<span className="memory-score">{h.score.toFixed(2)}</span> {h.text.slice(0, 160)}
									{h.text.length > 160 ? "…" : ""}
								</li>
							))}
						</ul>
					)}

					<div className="access-actions" style={{ marginTop: 12 }}>
						<button type="button" className="drawer-btn save-btn" disabled={busy} onClick={() => void save()}>
							{t("保存向量记忆参数")}
						</button>
					</div>
				</div>
			)}
		</section>
	);
}

/** 访问密码区：未设置=开放（首次零门槛），设置后全端登录才可用 */
function AccessSection({ toast }: { toast: (level: "info" | "warning" | "error", text: string) => void }) {
	const [required, setRequired] = useState<boolean | null>(null);
	const [oldPw, setOldPw] = useState("");
	const [newPw, setNewPw] = useState("");
	const [newPw2, setNewPw2] = useState("");
	const { busy, run } = useAction(toast);

	useEffect(() => {
		void api<{ required: boolean }>("/api/access/status")
			.then((r) => setRequired(r.required))
			.catch(() => setRequired(false));
	}, []);

	const submit = (turningOff: boolean) =>
		run(async () => {
			if (!turningOff) {
				if (newPw.length < 4) throw new Error(t("新密码至少 4 位"));
				if (newPw !== newPw2) throw new Error(t("两次输入的新密码不一致"));
			}
			const r = await api<{ required: boolean }>("/api/access/set", {
				method: "POST",
				body: JSON.stringify({ oldPassword: oldPw, newPassword: turningOff ? "" : newPw }),
			});
			setRequired(r.required);
			setOldPw("");
			setNewPw("");
			setNewPw2("");
		}, turningOff ? t("已关闭访问密码") : t("已设置访问密码（其他设备需重新登录）"));

	return (
		<section className="sp-section">
			<h4>{t("访问密码")}</h4>
			<div className="field-hint">
				{required
					? t("已开启：所有设备访问本站都需输入密码。修改或关闭需先验证当前密码。")
					: t("未开启：任何能连到本站的人都可直接使用。部署到公网 / 局域网共享时建议设置。")}
			</div>
			{required === null ? null : (
				<>
					{required && (
						<input
							className="field-input"
							type="password"
							placeholder={t("当前密码")}
							value={oldPw}
							autoComplete="current-password"
							onChange={(e) => setOldPw(e.target.value)}
						/>
					)}
					<input
						className="field-input"
						type="password"
						placeholder={required ? t("新密码（至少 4 位）") : t("设置密码（至少 4 位）")}
						value={newPw}
						autoComplete="new-password"
						onChange={(e) => setNewPw(e.target.value)}
					/>
					<input
						className="field-input"
						type="password"
						placeholder={t("再输一次新密码")}
						value={newPw2}
						autoComplete="new-password"
						onChange={(e) => setNewPw2(e.target.value)}
					/>
					<div className="access-actions">
						<button className="drawer-btn save-btn" disabled={busy || !newPw} onClick={() => submit(false)}>
							{required ? t("修改密码") : t("设置密码")}
						</button>
						{required && (
							<button className="drawer-btn" disabled={busy || !oldPw} onClick={() => submit(true)}>
								{t("关闭密码")}
							</button>
						)}
					</div>
				</>
			)}
		</section>
	);
}

/** 项目完整备份：本机备份 / 导出下载 / 导入恢复（恢复覆盖当前项目，先留恢复前快照） */
function BackupSection({ toast }: { toast: (level: "info" | "warning" | "error", text: string) => void }) {
	const { busy, run } = useAction(toast);
	const fileRef = useRef<HTMLInputElement>(null);
	const [pendingFile, setPendingFile] = useState<File | null>(null);

	const onBackup = () =>
		run(async () => {
			const r = await createBackup();
			toast("info", t("已在本机备份 {n} 个文件（.liyuan-cache/backup/{file}）", { n: r.files, file: r.filename }));
		});

	const onPickImport = (e: React.ChangeEvent<HTMLInputElement>) => {
		const f = e.target.files?.[0];
		if (f) setPendingFile(f);
		if (fileRef.current) fileRef.current.value = "";
	};

	const doImport = () =>
		run(async () => {
			if (!pendingFile) return;
			const r = await importBackup(pendingFile);
			setPendingFile(null);
			toast("info", r.note || t("已导入，正在重启应用…"));
		});

	return (
		<section className="sp-section">
			<h4>{t("备份与恢复")}</h4>
			<div className="field-hint">
				{t("完整备份本项目的角色卡、世界书、预设、会话、向量记忆、面板、知识库、素材与配置（含 API 密钥与访问密码，请妥善保管）。恢复会")}<strong>{t("整体覆盖")}</strong>{t("当前项目，并自动先留一份恢复前快照。")}
			</div>
			<div className="access-actions" style={{ flexWrap: "wrap" }}>
				<button type="button" className="drawer-btn" disabled={busy} onClick={onBackup}>
					{t("备份")}
				</button>
				<button type="button" className="drawer-btn" disabled={busy} onClick={() => downloadBackup()}>
					{t("导出")}
				</button>
				<button type="button" className="drawer-btn" disabled={busy} onClick={() => fileRef.current?.click()}>
					{t("导入")}
				</button>
				<input
					ref={fileRef}
					type="file"
					accept=".zip,application/zip"
					hidden
					onChange={onPickImport}
				/>
			</div>
			{pendingFile && (
				<div className="memory-chunk-mgr" style={{ marginTop: 8 }}>
					<div className="field-hint">
						{t("待导入：{name}（覆盖当前项目全部数据）", { name: pendingFile.name })}
					</div>
					<div className="access-actions">
						<ConfirmButton className="drawer-btn" disabled={busy} confirmText={t("确认覆盖当前项目")} onConfirm={() => void doImport()}>
							{t("开始导入")}
						</ConfirmButton>
						<button type="button" className="drawer-btn" disabled={busy} onClick={() => setPendingFile(null)}>
							{t("取消")}
						</button>
					</div>
				</div>
			)}
		</section>
	);
}

function WorkspaceSandboxGrantsSection({
	toast,
}: {
	toast: (level: "info" | "warning" | "error", text: string) => void;
}) {
	const { data, loading, error, reload } = usePanelData(() => fetchWorkspaceSandboxGrants(), {
		cacheKey: "/api/workspaces/sandbox-grants",
		topics: ["workspaces"],
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);
	const dirs = data?.sandboxAllow ?? [];
	const bashAllow = data?.sandboxBashAllow ?? [];
	const hasAny = dirs.length > 0 || bashAllow.length > 0;

	const saveGrants = (nextDirs: string[], nextBash: string[], okMsg: string) => {
		if (!data?.workspaceId) return;
		void run(async () => {
			await saveWorkspaceSandboxGrants({
				workspaceId: data.workspaceId!,
				sandboxAllow: nextDirs,
				sandboxBashAllow: nextBash,
			});
			reload();
		}, okMsg);
	};

	return (
		<section className="sp-section">
			<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
				<h4 style={{ margin: 0 }}>{t("当前工作区永久授权")}</h4>
				{hasAny && (
					<ConfirmButton
						className="rc-btn"
						disabled={busy}
						confirmText={t("确认清空")}
						onConfirm={() => saveGrants([], [], t("已清空工作区永久授权"))}
					>
						{t("全部清空")}
					</ConfirmButton>
				)}
			</div>
			<div className="field-hint">
				{data?.workspaceId
					? t("工作区「{name}」已永久放行的工作区外目录与终端命令前缀，可随时撤销。", {
							name: data.workspaceName || data.workspaceId,
						})
					: t("当前尚未进入 V3 工作区，暂无工作区级沙箱授权记录。")}
			</div>
			{loading && !data ? <div className="field-hint">{t("加载中…")}</div> : null}
			{error ? <div className="field-hint" style={{ color: "var(--danger, #c44)" }}>{error}</div> : null}
			{data?.workspaceId && !hasAny && (
				<div className="field-hint">{t("暂无额外永久放行项（默认仅开放当前工作区内读写）。")}</div>
			)}
			{dirs.length > 0 && (
				<div style={{ marginTop: 8 }}>
					<div className="field-label" style={{ marginBottom: 4 }}>{t("已放行目录")}</div>
					<div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
						{dirs.map((dir) => (
							<div
								key={dir}
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									gap: 8,
									padding: "6px 10px",
									borderRadius: 8,
									border: "1px solid var(--hairline)",
									background: "var(--surface)",
								}}
							>
								<code style={{ fontSize: 12, wordBreak: "break-all" }}>{dir}</code>
								<button
									type="button"
									className="rc-btn"
									style={{ flex: "none" }}
									disabled={busy}
									onClick={() => saveGrants(dirs.filter((d) => d !== dir), bashAllow, t("已撤销目录授权"))}
								>
									{t("撤销")}
								</button>
							</div>
						))}
					</div>
				</div>
			)}
			{bashAllow.length > 0 && (
				<div style={{ marginTop: 10 }}>
					<div className="field-label" style={{ marginBottom: 4 }}>{t("已免问终端命令前缀")}</div>
					<div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
						{bashAllow.map((cmd) => (
							<div
								key={cmd}
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "space-between",
									gap: 8,
									padding: "6px 10px",
									borderRadius: 8,
									border: "1px solid var(--hairline)",
									background: "var(--surface)",
								}}
							>
								<code style={{ fontSize: 12, wordBreak: "break-all" }}>{cmd}</code>
								<button
									type="button"
									className="rc-btn"
									style={{ flex: "none" }}
									disabled={busy}
									onClick={() => saveGrants(dirs, bashAllow.filter((c) => c !== cmd), t("已撤销命令授权"))}
								>
									{t("撤销")}
								</button>
							</div>
						))}
					</div>
				</div>
			)}
		</section>
	);
}

export function SettingsPanel({
	toast,
	onOpenAbout,
	onOpenDenylist,
	currentVersion,
}: {
	toast: (level: "info" | "warning" | "error", text: string) => void;
	onOpenAbout?: () => void;
	onOpenDenylist?: () => void;
	currentVersion?: string;
}) {
	const { data, error, loading, reload } = usePanelData(() => apiGet<{ config: RpConfigView }>("/api/config"), {
		cacheKey: "/api/config",
		topics: ["config"],
	});
	const { busy, run } = useAction(toast);

	const [scanDepth, setScanDepth] = useState(4);
	const [maxLore, setMaxLore] = useState(3);
	const [compactEvery, setCompactEvery] = useState(30);
	const [rpDelayGuard, setRpDelayGuard] = useState(true);
	const [novelDelayGuard, setNovelDelayGuard] = useState(true);
	const [cardFrontSidecar, setCardFrontSidecar] = useState(true);
	const [relayPolicy, setRelayPolicy] = useState<RelayPolicyView>({});
	const [backendControl, setBackendControl] = useState(true);
	const [turboMode, setTurboMode] = useState(false);
	const [turboConfirmOpen, setTurboConfirmOpen] = useState(false);
	const [dirty, setDirty] = useState(false);
	const [settingsTab, setSettingsTab] = useState<"engine" | "security" | "sandbox">("engine");

	const dirtyRef = useRef(false);
	dirtyRef.current = dirty;

	useEffect(() => {
		if (data) {
			setRelayPolicy(data.config.relayPolicy ?? {});
			if (!dirtyRef.current) {
				setScanDepth(data.config.scanDepth);
				setMaxLore(data.config.maxLoreInjections);
				setCompactEvery(data.config.compactEveryNTurns ?? 30);
				setRpDelayGuard(data.config.rpDelayGuard !== false);
				setNovelDelayGuard(data.config.novelDelayGuard !== false);
				setCardFrontSidecar(data.config.cardFrontSidecar !== false);
				setBackendControl(data.config.backendControl !== false);
				setTurboMode(data.config.turboMode === true);
			}
		}
	}, [data]);

	const touch = () => setDirty(true);

	const saveRelay = (patch: Partial<RelayPolicyView>) => {
		const prev = relayPolicy;
		const next = { ...relayPolicy, ...patch };
		setRelayPolicy(next);
		void run(async () => {
			try {
				await apiPut("/api/config", { relayPolicy: next });
			} catch (err) {
				setRelayPolicy(prev);
				throw err;
			}
		}, t("中转设置已保存，下一拍生效"));
	};

	const save = () =>
		run(async () => {
			// 只改本面板可见项；不碰 greeting / lorebook 等由别处处理的配置
			await apiPut("/api/config", {
				scanDepth,
				maxLoreInjections: maxLore,
				compactEveryNTurns: compactEvery,
				rpDelayGuard,
				novelDelayGuard,
				cardFrontSidecar,
				backendControl: turboMode ? true : backendControl,
				turboMode,
			});
			setDirty(false);
			reload();
		}, t("已保存并重载会话"));

	return (
		<div className="panel-body panel-body-sticky">
			<div className="v3-settings-tabs" role="tablist" aria-label={t("设置分类")}>
				<button
					type="button"
					role="tab"
					aria-selected={settingsTab === "engine"}
					className={`v3-settings-tab ${settingsTab === "engine" ? "active" : ""}`}
					onClick={() => setSettingsTab("engine")}
				>
					{t("引擎与记忆")}
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={settingsTab === "security"}
					className={`v3-settings-tab ${settingsTab === "security" ? "active" : ""}`}
					onClick={() => setSettingsTab("security")}
				>
					{t("安全与备份")}
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={settingsTab === "sandbox"}
					className={`v3-settings-tab ${settingsTab === "sandbox" ? "active" : ""}`}
					onClick={() => setSettingsTab("sandbox")}
				>
					{t("沙箱与行为")}
				</button>
			</div>

			<PanelStatus loading={loading} error={error} hasData={!!data} />

			{settingsTab === "security" && (
				<>
					<AccessSection toast={toast} />
					<BackupSection toast={toast} />
					<section className="sp-section">
						<h4>{t("资料保护")}</h4>
						<AssetProtectSection toast={toast} />
					</section>
					<section className="sp-section">
						<h4>{t("关于")}</h4>
						<div className="field-hint">
							{t("梨园 Liyuan v{v} · 基于 pi 构建的 RP Agent", { v: currentVersion || "—" })}
						</div>
						{onOpenAbout && (
							<div className="access-actions" style={{ marginTop: 6 }}>
								<button type="button" className="drawer-btn" onClick={onOpenAbout}>
									{t("查看完整关于")}
								</button>
							</div>
						)}
					</section>
				</>
			)}

			{settingsTab === "engine" && (
				<>
					{data && (
						<>
							<section className="sp-section">
								<h4>{t("推演守卫与角色卡前端")}</h4>
								<div className="toggle-row">
									<span>{t("扮演演前推演守卫")}</span>
									<Toggle
										checked={rpDelayGuard}
										onChange={(v) => {
											setRpDelayGuard(v);
											touch();
										}}
									/>
								</div>
								<div className="field-hint">
									{t("开启后，扮演模式未读推演技能或未落盘演前笔记就直接调 stage_perform 时，会先提醒一次（二次必定放行）。")}
								</div>
								<div className="toggle-row" style={{ marginTop: 8 }}>
									<span>{t("写作新建章延时守卫")}</span>
									<Toggle
										checked={novelDelayGuard}
										onChange={(v) => {
											setNovelDelayGuard(v);
											touch();
										}}
									/>
								</div>
								<div className="field-hint">
									{t("开启后，写作模式新建章节前若尚未读推演技能或落盘本章笔记，会先提醒一次（局部改稿与二次必定放行）。")}
								</div>
								<div className="toggle-row" style={{ marginTop: 8 }}>
									<span>{t("旁路补全角色卡前端")}</span>
									<Toggle
										checked={cardFrontSidecar}
										onChange={(v) => {
											setCardFrontSidecar(v);
											touch();
										}}
									/>
								</div>
								<div className="field-hint">
									{t("开启后，当角色卡含状态栏或自定义前端正则且纯正文未输出对应标签时，由后台旁路模型照开场白范本自动补全并仅在展示层渲染（不污染原稿与上下文）。")}
								</div>
							</section>

							<section className="sp-section">
								<h4>{t("发包与中转策略")}</h4>
								<div className="field-hint">{t("点选即刻保存，下一拍生效（无需再点底部保存）。")}</div>
								<div className="field-label" style={{ marginTop: 8, marginBottom: 4 }}>{t("工具参数交稿")}</div>
								<div className="seg-row">
									{(["auto", "on", "off"] as const).map((m) => (
										<button
											key={m}
											type="button"
											className={`seg ${(relayPolicy.toolOutputMode ?? "auto") === m ? "active" : ""}`}
											disabled={busy}
											onClick={() => saveRelay({ toolOutputMode: m })}
										>
											{m === "auto" ? t("自动") : m === "on" ? t("强制") : t("关闭")}
										</button>
									))}
								</div>
								<div className="field-hint">{t("把正文装进工具参数流式写出，减少审查拦截。直连无拦截选「自动/关闭」；易被拦截的中转选「强制」。")}</div>
								<div className="field-label" style={{ marginTop: 10, marginBottom: 4 }}>{t("上下文打包")}</div>
								<div className="seg-row">
									{(["auto", "tool-desc", "off"] as const).map((m) => (
										<button
											key={m}
											type="button"
											className={`seg ${(relayPolicy.contextPackMode ?? "auto") === m ? "active" : ""}`}
											disabled={busy}
											onClick={() => saveRelay({ contextPackMode: m })}
										>
											{m === "auto" ? t("自动") : m === "tool-desc" ? t("始终打包") : t("关闭")}
										</button>
									))}
								</div>
								<div className="field-hint">{t("把历史消息与设定打包进虚拟工具描述，避开上游对对话体的输入审核。易撞 400 审核的渠道建议「始终打包」。")}</div>
								<div className="field-label" style={{ marginTop: 10, marginBottom: 4 }}>{t("防路由混淆")}</div>
								<div className="seg-row">
									{(["off", "head", "deep", "scramble"] as const).map((m) => (
										<button
											key={m}
											type="button"
											className={`seg ${(relayPolicy.antiRouteShield ?? "off") === m ? "active" : ""}`}
											disabled={busy}
											onClick={() => saveRelay({ antiRouteShield: m })}
										>
											{m === "off"
												? t("关闭")
												: m === "head"
													? t("轻度")
													: m === "deep"
														? t("深度")
														: t("乱序")}
										</button>
									))}
								</div>
								<div className="field-hint">{t("给请求加入无害扰动以避开中转按特征降智/路由分流；常规直连选「关闭」，遇中转限流降智再选「轻度/深度」。")}</div>
							</section>

							<section className="sp-section">
								<h4>{t("世界书与上下文压缩")}</h4>
								<SliderField
									label={t("关键词扫描深度")}
									hint={t("被动触发回看最近几条消息")}
									value={scanDepth}
									min={1}
									max={20}
									onChange={(v) => {
										setScanDepth(v);
										touch();
									}}
								/>
								<SliderField
									label={t("每轮注入条目上限")}
									hint={t("0 = 关闭被动注入（常驻条目不受影响）")}
									value={maxLore}
									min={0}
									max={10}
									onChange={(v) => {
										setMaxLore(v);
										touch();
									}}
								/>
								<SliderField
									label={t("固定楼层压缩周期")}
									hint={t("每 N 个剧情轮把早期正文压成接力摘要（原文归档进剧情库可召回）；0 = 仅在上下文吃紧时被动压缩")}
									value={compactEvery}
									min={0}
									max={100}
									onChange={(v) => {
										setCompactEvery(v);
										touch();
									}}
								/>
							</section>
						</>
					)}
					<MemorySection toast={toast} />
				</>
			)}

			{settingsTab === "sandbox" && data && (
				<>
					<section className="sp-section">
						<h4>{t("agent 行为")}</h4>
						<div className="toggle-row">
							<span>{t("后端操控（bash / 文件等通用工具）")}</span>
							<Toggle
								checked={backendControl || turboMode}
								onChange={(v) => {
									setBackendControl(v);
									if (!v && turboMode) setTurboMode(false);
									touch();
								}}
							/>
						</div>
						<div className="field-hint">
							{t("开启后 agent 能操作本机（调用你的其他项目、查资料）；全部调用都会显示在过程条。仅在自己的设备上开启。")}
						</div>
						<div className="toggle-row" style={{ marginTop: 8 }}>
							<span>{t("Turbo 模式（完全开放权限）")}</span>
							<Toggle
								checked={turboMode}
								onChange={(v) => {
									if (v) {
										setTurboConfirmOpen(true);
									} else {
										setTurboMode(false);
										touch();
									}
								}}
							/>
						</div>
						<div className="field-hint">
							{t("开启后完全放开沙箱目录隔离与命令执行询问，agent 可无需确认直接执行所有文件与终端操作。")}
						</div>
						{turboConfirmOpen && (
							<div className="card-lore-modal" role="dialog" aria-modal="true" aria-label={t("开启 Turbo 模式")} onClick={() => setTurboConfirmOpen(false)}>
								<div className="card-lore-dialog" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
									<div className="card-lore-head">
										<span className="card-lore-title">{t("确认开启 Turbo 模式？")}</span>
									</div>
									<div className="card-lore-body" style={{ padding: "14px 16px", lineHeight: 1.65 }}>
										<div>
											{t("开启 Turbo 模式后，Agent 将获得完全操作权限：")}
										</div>
										<ul style={{ margin: "8px 0 0", paddingLeft: 18 }}>
											<li>{t("跨目录读写文件不再受项目沙箱限制，也不再弹出授权确认；")}</li>
											<li>{t("执行任意 bash 终端命令不再询问、不受黑名单拦截；")}</li>
										</ul>
										<div style={{ marginTop: 10, color: "var(--danger, #c44)", fontWeight: 600 }}>
											{t("请仅在完全信任当前角色卡/提示词且在个人设备上时开启。确认开启并立即保存吗？")}
										</div>
									</div>
									<div className="card-lore-foot" style={{ display: "flex", justifyContent: "flex-end", gap: 8, padding: "10px 16px" }}>
										<button
											type="button"
											className="drawer-btn"
											onClick={() => setTurboConfirmOpen(false)}
										>
											{t("取消")}
										</button>
										<button
											type="button"
											className="drawer-btn save-btn"
											disabled={busy}
											onClick={() => {
												setTurboConfirmOpen(false);
												setTurboMode(true);
												setBackendControl(true);
												void run(async () => {
													await apiPut("/api/config", {
														scanDepth,
														maxLoreInjections: maxLore,
														compactEveryNTurns: compactEvery,
														rpDelayGuard,
														novelDelayGuard,
														cardFrontSidecar,
														backendControl: true,
														turboMode: true,
													});
													setDirty(false);
													reload();
												}, t("已开启 Turbo 模式"));
											}}
										>
											{t("确认开启")}
										</button>
									</div>
								</div>
							</div>
						)}
						{onOpenDenylist && (
							<>
								<div className="access-actions" style={{ marginTop: 6 }}>
									<button type="button" className="drawer-btn" onClick={onOpenDenylist}>
										{t("命令黑名单")}
									</button>
								</div>
								<div className="field-hint">
									{t("命中即拒绝执行，agent 拿不到任何执行结果。名单是一份可改的文件，在中间栏展开查看与编辑。")}
								</div>
							</>
						)}
					</section>
					<WorkspaceSandboxGrantsSection toast={toast} />
				</>
			)}

			{data && (settingsTab === "engine" || settingsTab === "sandbox") && (
				<div className="sticky-save">
					<button className="drawer-btn save-btn" disabled={busy || !dirty} onClick={save}>
						{dirty ? t("保存并重载会话") : t("已保存")}
					</button>
				</div>
			)}
		</div>
	);
}
