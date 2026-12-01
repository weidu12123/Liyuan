/**
 * 界面语言切换（中 / EN）。
 * persist=true：写进 config.uiLanguage（一个实例一种语言，服务端也跟着换）；
 * persist=false：只改本浏览器显示（登录页——还没登录，写不了配置）。
 */

import { apiGetCacheClear, apiPut } from "../api.ts";
import { bumpWatchPanels } from "./kit.tsx";
import { getLocale, setLocale, t, useLocale, type UiLocale } from "../i18n/index.ts";

export function LocaleSwitch({
	persist = true,
	compact = false,
	onError,
}: {
	persist?: boolean;
	compact?: boolean;
	onError?: (msg: string) => void;
}) {
	const locale = useLocale();
	const pick = (next: UiLocale) => {
		if (next === getLocale()) return;
		setLocale(next);
		if (persist) {
			apiPut("/api/config", { uiLanguage: next })
				.then(() => {
					apiGetCacheClear("/api/commands");
					apiGetCacheClear("/api/rules");
					bumpWatchPanels();
				})
				.catch((e) => onError?.((e as Error).message || t("保存失败")));
		}
	};
	if (compact) {
		const next: UiLocale = locale === "zh" ? "en" : "zh";
		return (
			<button
				type="button"
				className="wb-foot-icon"
				onClick={() => pick(next)}
				aria-label={t("界面语言")}
				title={locale === "zh" ? "Switch to English" : "切换为中文" /* i18n-ignore：语言自己的名字 */}
				style={{ fontSize: 11.5, fontWeight: 600, letterSpacing: "0.02em" }}
			>
				{locale === "zh" ? "EN" : "中" /* i18n-ignore：语言自己的名字 */}
			</button>
		);
	}
	return (
		<div className="seg-row locale-switch" role="group" aria-label={t("界面语言")}>
			<button type="button" className={locale === "zh" ? "seg active" : "seg"} onClick={() => pick("zh")}>
				{"中文" /* i18n-ignore：语言自己的名字 */}
			</button>
			<button type="button" className={locale === "en" ? "seg active" : "seg"} onClick={() => pick("en")}>
				EN
			</button>
		</div>
	);
}
