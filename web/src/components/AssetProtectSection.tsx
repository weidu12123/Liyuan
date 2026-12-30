/**
 * 折叠式回收站与资料快照（从世界书面板迁入设置面板，避免打断共享资源库浏览）。
 */

import { useState } from "react";
import { apiGet, apiGetCacheClear, apiPost } from "../api.ts";
import { bumpWatchPanels, ConfirmButton, PanelStatus, useAction, usePanelData } from "./kit.tsx";
import { IconChevronDown, IconChevronRight } from "./icons.tsx";
import { t } from "../i18n/index.ts";

interface TrashItemView {
	file: string;
	from: string;
	name: string;
	ts: number;
	size: number;
	present: boolean;
}

interface VaultCheckpointView {
	id: string;
	ts: number;
	reason: string;
	files: number;
	changed: { added: string[]; modified: string[]; renamed: Array<[string, string]>; removed: string[] };
}

const REASON_LABEL: Record<string, string> = {
	startup: "启动", // i18n-ignore：用时 t()
	timer: "定时", // i18n-ignore：用时 t()
	api: "改动后", // i18n-ignore：用时 t()
};

function fmtWhen(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function AssetProtectSection({ toast }: { toast: (level: "info" | "warning" | "error", text: string) => void }) {
	const [open, setOpen] = useState(false);
	const trash = usePanelData(() => apiGet<{ items: TrashItemView[] }>("/api/assets/trash"), {
		cacheKey: "/api/assets/trash",
		watchAgent: true,
	});
	const vault = usePanelData(() => apiGet<{ checkpoints: VaultCheckpointView[]; keep: number }>("/api/assets/vault"), {
		cacheKey: "/api/assets/vault",
		watchAgent: true,
	});
	const { busy, run } = useAction(toast);
	const [snaps, setSnaps] = useState(false);
	const items = trash.data?.items ?? [];
	const checkpoints = vault.data?.checkpoints ?? [];

	const refreshAll = () => {
		apiGetCacheClear("/api/assets/trash");
		apiGetCacheClear("/api/assets/vault");
		apiGetCacheClear("/api/library");
		trash.reload();
		vault.reload();
		bumpWatchPanels();
	};

	const restore = (file: string) =>
		run(async () => {
			await apiPost("/api/assets/trash/restore", { file });
			refreshAll();
		}, t("已还原"));

	const purge = (file: string) =>
		run(async () => {
			await apiPost("/api/assets/trash/purge", { file });
			trash.reload();
		}, t("已真删"));

	const purgeAll = () =>
		run(async () => {
			await apiPost("/api/assets/trash/purge", { all: true });
			trash.reload();
		}, t("回收站已清空"));

	const rollback = (id: string) =>
		run(async () => {
			await apiPost("/api/assets/vault/restore", { id });
			refreshAll();
		}, t("已按快照写回"));

	const changeText = (c: VaultCheckpointView["changed"]) =>
		[
			c.added.length ? t("新增 {n}", { n: c.added.length }) : "",
			c.modified.length ? t("修改 {n}", { n: c.modified.length }) : "",
			c.renamed.length ? t("改名 {n}", { n: c.renamed.length }) : "",
			c.removed.length ? t("删除 {n}", { n: c.removed.length }) : "",
		]
			.filter(Boolean)
			.join(" · ") || t("无改动");

	return (
		<div className="lore-protect-box">
			<button
				type="button"
				className={`lore-protect-trigger ${open ? "open" : ""}`}
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
			>
				<span className="lore-protect-chev">
					{open ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
				</span>
				<span className="lore-protect-title">{t("回收站与资料快照")}</span>
				<span className="ch-count-pill">{t("{n} 个文件", { n: items.length })}</span>
			</button>

			{open && (
				<div className="lore-protect-body">
					<div className="field-hint">
						{t("删掉的世界书 / 预设 / 卡先移到这里（项目里 assets/.回收站/），可以还原；「清空」才是真删。")}
					</div>
					<PanelStatus loading={trash.loading} error={trash.error} hasData={!!trash.data} />
					{trash.data && items.length === 0 && <div className="sp-empty">{t("回收站是空的。")}</div>}
					{items.map((it) => (
						<div key={it.file} className="book-item-wrap">
							<div className="book-row">
								<span className="book-name">{it.name}</span>
								<button type="button" className="act" disabled={busy || !it.present} onClick={() => restore(it.file)}>
									{t("还原")}
								</button>
								<ConfirmButton disabled={busy} confirmText={t("确认真删")} onConfirm={() => purge(it.file)}>
									{t("真删")}
								</ConfirmButton>
							</div>
							<div className="lore-keys">
								{fmtWhen(it.ts)} · {fmtBytes(it.size)} · {it.from}
							</div>
						</div>
					))}
					{items.length > 0 && (
						<div className="panel-row">
							<ConfirmButton disabled={busy} confirmText={t("确认清空")} onConfirm={purgeAll}>
								{t("清空回收站")}
							</ConfirmButton>
						</div>
					)}
					<div className="panel-row">
						<button type="button" className="drawer-btn" onClick={() => setSnaps((v) => !v)}>
							{snaps ? t("收起资料快照") : t("资料快照（可写回）")}
						</button>
					</div>
					{snaps && (
						<>
							<div className="field-hint">
								{t("每 10 分钟、以及每次改动素材之后各记一条（保留最近 {n} 条）。出事了挑一条整体写回——比该条多出来的文件进回收站，不硬删。", { n: vault.data?.keep ?? 50 })}
							</div>
							<PanelStatus loading={vault.loading} error={vault.error} hasData={!!vault.data} />
							{vault.data && checkpoints.length === 0 && <div className="sp-empty">{t("还没有快照。")}</div>}
							{checkpoints.map((c) => (
								<div key={c.id} className="book-item-wrap">
									<div className="book-row">
										<span className="book-name">{fmtWhen(c.ts)}</span>
										<ConfirmButton disabled={busy} confirmText={t("确认写回")} onConfirm={() => rollback(c.id)}>
											{t("写回")}
										</ConfirmButton>
									</div>
									<div className="lore-keys">
										{c.reason.startsWith("restore:") ? t("写回之后") : REASON_LABEL[c.reason] ? t(REASON_LABEL[c.reason]) : c.reason}
										{" · "}
										{t("{n} 个文件", { n: c.files })}
										{" · "}
										{changeText(c.changed)}
									</div>
								</div>
							))}
						</>
					)}
				</div>
			)}
		</div>
	);
}
