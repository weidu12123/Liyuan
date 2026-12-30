/** 创作预览 V2：复用正式消息/脚本宿主，在独立的外层 data: 沙箱内运行，补齐主题/宽度对齐、几何硬体检、交互探针与静态渲染快照序列化。 */
import type { CardProjectPreview } from "../../src/card-authoring-types.ts";
import { buildSrcDoc, htmlDeclaresDarkColorScheme, looksLikeDocument, looksLikeProgramApp } from "./frameDoc.ts";
import { buildScriptHostDoc, AUTHOR_SCRIPTS_GLOBAL, SCRIPT_HOST_SANDBOX } from "./scriptHostDoc.ts";
import { splitRichContentParts } from "./richContentParts.ts";
import { rulesAtDepth } from "../../src/cardfront.ts";
import { applyMacros } from "../../src/card-macros.ts";
import { mountMvuPanel } from "../../src/mvu.ts";

export interface CardPreviewRenderOptions {
	theme?: "light" | "dark";
	viewportWidth?: number;
	interactions?: Array<{ click?: string; fill?: { selector: string; value: string }; waitMs?: number }>;
}

/** 外层用 data: 的独立 opaque origin；子 srcdoc 可同源访问预览壳，无法访问真实应用。 */
export const CARD_PREVIEW_SANDBOX = "allow-scripts allow-same-origin";
export const cardPreviewUrl = (doc: string): string => "data:text/html;charset=utf-8," + encodeURIComponent(doc);
const json = (v: unknown) =>
	JSON.stringify(v)
		.replace(/</g, "\\u003c")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");

function diagnostics(
	doc: string,
	variables: Record<string, unknown>,
	source: string,
	isProgramApp: boolean,
): string {
	const code = [
		"window.__liyuanVariables=" + json({ stat_data: variables }) + ";",
		"function report(level,message){try{parent.__liyuanPreviewReport(level," + json(source) + ",String(message));}catch(e){}}",
		"addEventListener('error',function(e){report('error',e.message||('资源加载失败：'+(e.target&&e.target.src||'')));},true);",
		"addEventListener('unhandledrejection',function(e){report('error',e.reason&&e.reason.message||e.reason);});",
		"addEventListener('securitypolicyviolation',function(e){report('warning','预览限制：'+e.violatedDirective+' '+e.blockedURI);});",
		"['error','warn'].forEach(function(k){var old=console[k];console[k]=function(){report(k==='warn'?'warning':'error',Array.from(arguments).map(String).join(' '));old.apply(console,arguments);};});",
		"window.__liyuanAuthorVarsRead=function(t){return parent.__liyuanPreviewUi[t]||{};};",
		"window.__liyuanAuthorVarsWrite=function(t,p,mode){var v=mode==='replace'?{}:window.__liyuanAuthorVarsRead(t);return parent.__liyuanPreviewUi[t]=Object.assign({},v,p);};",
		// 几何硬体检：宽度/高度、横向溢出 + Top 5 溢出元素、纵向裁切、坏图、疑似不可见原因
		"function __liyuanSelector(el){if(!el||el.nodeType!==1)return '';var s=el.tagName.toLowerCase();if(el.id)return s+'#'+el.id;if(el.className&&typeof el.className==='string'){var cs=el.className.trim().split(/\\s+/).slice(0,2).join('.');if(cs)s+='.'+cs;}return s;}",
		"function __liyuanSummary(){var b=document.body;if(!b)return null;var docEl=document.documentElement;var els=b.getElementsByTagName('*'),tags={};for(var i=0;i<els.length;i++){var t=els[i].tagName.toLowerCase();tags[t]=(tags[t]||0)+1;}var imgs=b.getElementsByTagName('img'),broken=0;for(var j=0;j<imgs.length;j++){if(imgs[j].complete&&imgs[j].naturalWidth===0)broken++;}var text=(b.innerText||'').replace(/[ \\t]+\\n/g,'\\n').replace(/\\n{3,}/g,'\\n\\n');var cw=docEl.clientWidth||window.innerWidth||0;var ch=window.innerHeight||docEl.clientHeight||0;var sw=Math.max(docEl.scrollWidth||0,b.scrollWidth||0);var sh=Math.max(docEl.scrollHeight||0,b.scrollHeight||0);var hOverflow=Math.max(0,Math.round(sw-cw));var vClip=Math.max(0,Math.round(sh-ch));var overflowList=[];if(hOverflow>4&&cw>0){for(var k=0;k<els.length;k++){try{var rc=els[k].getBoundingClientRect();if(rc.width>0&&rc.height>0&&rc.right>cw+4){overflowList.push({sel:__liyuanSelector(els[k]),over:Math.round(rc.right-cw)});}}catch(x){}}overflowList.sort(function(a,b){return b.over-a.over;});}var overflowSelectors=overflowList.slice(0,5).map(function(o){return o.sel+'(+'+o.over+'px)';});var invisibleReason=undefined;if(els.length>0&&ch<=16){invisibleReason='帧高度过小('+ch+'px)';}else if(els.length>2&&text.trim().length===0&&imgs.length===0&&b.getElementsByTagName('svg').length===0&&b.getElementsByTagName('canvas').length===0){invisibleReason='存在 '+els.length+' 个 DOM 节点但无任何可见文字/图像';}return JSON.stringify({text:text.slice(0,1800),textLength:text.length,elements:els.length,tags:tags,images:imgs.length,brokenImages:broken,width:Math.round(cw),height:Math.round(ch),scrollWidth:Math.round(sw),scrollHeight:Math.round(sh),horizontalOverflowPx:hOverflow,verticalClipPx:vClip,overflowSelectors:overflowSelectors,isProgramApp:" +
			(isProgramApp ? "true" : "false") +
			",invisibleReason:invisibleReason});}",
		// 序列化纯静态渲染态快照（供父页净化后 html-to-image 拍图）：把 <canvas> 试转 <img>，汇总 <style> 与可读 CSSOM
		"function __liyuanCaptureSnapshot(){var b=document.body;if(!b)return null;var styles=[];var styleEls=document.querySelectorAll('style');for(var i=0;i<styleEls.length;i++){if(styleEls[i].textContent)styles.push(styleEls[i].textContent);}try{for(var s=0;s<document.styleSheets.length;s++){var sheet=document.styleSheets[s];if(sheet.ownerNode&&sheet.ownerNode.tagName==='STYLE')continue;try{var rules=sheet.cssRules;if(rules&&rules.length){var buf=[];for(var r=0;r<rules.length;r++)buf.push(rules[r].cssText);if(buf.length)styles.push(buf.join('\\n'));}}catch(e){}}}catch(e){}var clone=b.cloneNode(true);var srcCanvases=b.querySelectorAll('canvas');var dstCanvases=clone.querySelectorAll('canvas');for(var c=0;c<srcCanvases.length;c++){try{var url=srcCanvases[c].toDataURL('image/png');var img=document.createElement('img');img.src=url;img.width=srcCanvases[c].width;img.height=srcCanvases[c].height;img.style.cssText=srcCanvases[c].style.cssText;if(dstCanvases[c]&&dstCanvases[c].parentNode)dstCanvases[c].parentNode.replaceChild(img,dstCanvases[c]);}catch(e){}}var cs=getComputedStyle(b);var htmlCs=getComputedStyle(document.documentElement);var bg=cs.backgroundColor&&cs.backgroundColor!=='rgba(0, 0, 0, 0)'?cs.backgroundColor:htmlCs.backgroundColor;return JSON.stringify({source:" +
			json(source) +
			",width:Math.round(document.documentElement.clientWidth||window.innerWidth||0),height:Math.round(Math.max(window.innerHeight||0,document.documentElement.scrollHeight||0)),bodyHtml:clone.innerHTML.slice(0,300000),styles:styles,bodyBg:bg,bodyColor:cs.color,bodyPadding:cs.padding});}",
		// 按子帧根元素实际计算出的 color-scheme 动态同步给宿主 iframe，保证透明画布绝不被浏览器强铺白底
		"function __liyuanSyncColorScheme(){try{var raw=(getComputedStyle(document.documentElement).colorScheme||'').trim().toLowerCase();var used=(raw==='dark'||raw==='only dark')?'dark':'light';parent.postMessage({liyuanFrameColorScheme:used},'*');}catch(e){}}",
		// 交互探针：在帧内按序执行 click / fill
		"function __liyuanRunInteraction(step,act){try{if(act.click){var el=document.querySelector(act.click);if(!el){report('interaction',JSON.stringify({step:step,action:'click '+act.click,ok:false,detail:'未找到匹配元素'}));return;}el.click();report('interaction',JSON.stringify({step:step,action:'click '+act.click,ok:true,detail:'已点击 '+__liyuanSelector(el)}));return;}if(act.fill){var inp=document.querySelector(act.fill.selector);if(!inp){report('interaction',JSON.stringify({step:step,action:'fill '+act.fill.selector,ok:false,detail:'未找到输入元素'}));return;}inp.value=act.fill.value;inp.dispatchEvent(new Event('input',{bubbles:true}));inp.dispatchEvent(new Event('change',{bubbles:true}));report('interaction',JSON.stringify({step:step,action:'fill '+act.fill.selector,ok:true,detail:'已填入值'}));return;}}catch(err){report('interaction',JSON.stringify({step:step,action:act.click?('click '+act.click):('fill '+(act.fill&&act.fill.selector||'')),ok:false,detail:String(err&&err.message||err)}));}}",
		"function __liyuanSnapshot(wantCapture){__liyuanSyncColorScheme();var s=__liyuanSummary();if(s)report('dom',s);if(wantCapture){var cap=__liyuanCaptureSnapshot();if(cap)report('snapshot',cap);}}",
		"addEventListener('DOMContentLoaded',__liyuanSyncColorScheme);",
		"addEventListener('load',function(){__liyuanSyncColorScheme();setTimeout(function(){__liyuanSnapshot(false);},700);});",
		"addEventListener('message',function(e){if(!e.data)return;if(e.data.liyuanPreviewSnapshot)__liyuanSnapshot(Boolean(e.data.capture));if(e.data.liyuanPreviewInteract)__liyuanRunInteraction(e.data.step,e.data.interaction);});",
	].join("\n");
	return doc.replace(/<head([^>]*)>/i, (_m, attrs: string) => `<head${attrs}><script>${code}</script>`);
}

export function buildCardAuthoringPreview(
	data: CardProjectPreview,
	message: string,
	variables: Record<string, unknown>,
	token: string,
	opts?: CardPreviewRenderOptions,
): string {
	const theme: "light" | "dark" = opts?.theme === "dark" ? "dark" : "light";
	const isDark = theme === "dark";
	const viewportPx = 760;
	const containerWidth =
		typeof opts?.viewportWidth === "number" && Number.isFinite(opts.viewportWidth)
			? Math.min(1440, Math.max(320, Math.round(opts.viewportWidth)))
			: undefined;

	// 与正式显示路径同源：宏 → MVU 挂载点补挂 → 显示规则（含预设正则）→ HTML 分块 → 消息帧
	const text = applyMacros(message, { charName: data.front.charName, userName: data.front.userName });
	const mounted = mountMvuPanel(text, data.front.rules);
	const parts = splitRichContentParts(mounted, { ...data.front, rules: rulesAtDepth(data.front.rules, 0) }).map((p, i) => {
		if (p.kind === "text" || p.kind === "details") return p;
		const isProg = looksLikeProgramApp(p.html, p.scripts);
		const isFullDoc = looksLikeDocument(p.html.trim());
		const cardDarkOnly = htmlDeclaresDarkColorScheme(p.html);
		// 与正式 HtmlFrame.tsx:82 & 92 同源：无文档壳片段随宿主明暗，整页文档 iframe color-scheme 与内部文档同侧防白板
		const docDarkOpt = !isFullDoc ? isDark : false;
		let doc = buildSrcDoc(p.html, p.scripts, true, viewportPx, docDarkOpt ? { dark: true } : undefined);
		// 同步把当前宿主主题标在子帧 <html> 的 data-theme 属性上，供卡前端响应昼夜切换
		doc = doc.replace(/<html(\b[^>]*)>/i, (_m, attrs: string) =>
			/\bdata-theme\s*=/i.test(attrs) ? `<html${attrs}>` : `<html data-theme="${theme}"${attrs}>`,
		);
		return {
			kind: "html",
			doc: diagnostics(doc, variables, `消息 ${i + 1}`, isProg),
			height: isProg ? 640 : 240,
			isProgramApp: isProg,
			colorScheme: isFullDoc ? (cardDarkOnly ? "dark" : "light") : isDark ? "dark" : "light",
		};
	});
	const hostDoc = diagnostics(buildScriptHostDoc(), variables, "页面脚本", false);
	const shellBg = isDark ? "#1c1a18" : "#faf8f5";
	const shellColor = isDark ? "#e6dfd7" : "#302d29";

	const boot = [
		"var token=" + json(token) + ",parts=" + json(parts) + ",frames=[],msgFrames=[];",
		"window.__liyuanPreviewUi={global:{},script:{}};",
		"window.__liyuanPreviewVars=" + json({ stat_data: variables }) + ";",
		"window.__liyuanPreviewMessage=" + json(text) + ";",
		"window.__liyuanPreviewReport=function(level,source,message){parent.postMessage({liyuanCardPreview:{token:token,level:level,source:source,message:String(message)}},'*');};",
		"var report=window.__liyuanPreviewReport;",
		"window." + AUTHOR_SCRIPTS_GLOBAL + "=" + json(data.front.scripts) + ";",
		"window.triggerSlash=function(text){report('action','交互',text);return Promise.resolve('');};",
		"window.TavernHelper={",
		"  generate:function(p){report('action','交互',p&&p.user_input||'生成请求');return Promise.resolve('');},",
		"  stopAllGeneration:function(){},",
		"  getVariables:function(){return window.__liyuanPreviewVars;},",
		"  getChatMessages:function(){return [{message_id:0,name:" + json(data.front.charName) + ",is_user:false,message:window.__liyuanPreviewMessage}];},",
		"  getCurrentMessageId:function(){return 0;},",
		"  substitudeMacros:function(s){return String(s||'').replace(/\\{\\{char\\}\\}/gi," + json(data.front.charName) + ").replace(/\\{\\{user\\}\\}/gi," + json(data.front.userName) + ");}",
		"};",
		"var events=new Map();window.eventOn=function(n,f){if(!events.has(n))events.set(n,[]);events.get(n).push(f);};window.eventEmit=function(n){var args=Array.from(arguments).slice(1);(events.get(n)||[]).forEach(function(f){f.apply(null,args);});};",
		"window.__liyuanToast=function(level,text){report(level,'提示',text);};",
		"function frame(doc,height,name,isProg,scheme,isMsg){var f=document.createElement('iframe');f.name=name;f.title=name;f.sandbox=" +
			json(SCRIPT_HOST_SANDBOX) +
			";f.dataset.prog=isProg?'1':'0';f.style.cssText='display:block;width:100%;border:0;background:transparent;height:'+height+'px;color-scheme:'+(scheme||'light');f.srcdoc=doc;frames.push(f);if(isMsg)msgFrames.push(f);document.getElementById('root').appendChild(f);return f;}",
		"parts.forEach(function(p,i){if(p.kind==='text'){var el=document.createElement('div');el.className='text';el.textContent=p.text;document.getElementById('root').appendChild(el);}else if(p.kind==='details'){var det=document.createElement('details');det.className='card-details';if(p.open)det.open=true;var sum=document.createElement('summary');sum.textContent=p.summary||'Details';det.appendChild(sum);if(p.body){var bd=document.createElement('div');bd.className='card-details-body';bd.textContent=p.body;det.appendChild(bd);}document.getElementById('root').appendChild(det);}else frame(p.doc,p.height,'preview-message-'+i,p.isProgramApp,p.colorScheme,true);});",
		"addEventListener('message',function(e){var f=frames.find(function(f){return f.contentWindow===e.source;});if(!f)return;var d=e.data||{};if(d.liyuanFrameColorScheme==='dark'||d.liyuanFrameColorScheme==='light'){f.style.colorScheme=d.liyuanFrameColorScheme;}if(typeof d.liyuanFrameHeight==='number'&&f.dataset.prog!=='1'){var cur=parseInt(f.style.height,10)||80;var next=Math.min(12000,Math.max(80,Math.ceil(d.liyuanFrameHeight)));if(!(next>cur&&next-cur<=8&&cur>140))f.style.height=next+'px';}if(d.liyuanVariablesReady)f.contentWindow.postMessage({liyuanVariables:window.__liyuanPreviewVars},'*');});",
		data.front.scripts.length ? "var host=frame(" + json(hostDoc) + ",0,'preview-script-host',false,'light',false);host.style.visibility='hidden';" : "",
		// 接收父页交互探针或快照命令
		"addEventListener('message',function(e){if(e.source!==parent||!e.data)return;if(e.data.liyuanPreviewInteract){if(msgFrames.length===0){report('interaction',JSON.stringify({step:e.data.step,action:'interact',ok:false,detail:'当前无消息 HTML 帧可交互'}));return;}msgFrames.forEach(function(f){try{f.contentWindow.postMessage({liyuanPreviewInteract:true,step:e.data.step,interaction:e.data.interaction},'*');}catch(x){}});}if(e.data.liyuanPreviewSnapshot){var wantCap=Boolean(e.data.capture);msgFrames.forEach(function(f){try{f.contentWindow.postMessage({liyuanPreviewSnapshot:true,capture:wantCap},'*');}catch(x){}});frames.forEach(function(f){if(msgFrames.indexOf(f)<0){try{f.contentWindow.postMessage({liyuanPreviewSnapshot:true,capture:false},'*');}catch(x){}}});var plain=Array.from(document.querySelectorAll('#root > .text')).map(function(n){return n.innerText||'';}).join('\\n\\n');report('dom','预览',JSON.stringify({text:plain.slice(0,1800),textLength:plain.length,frames:msgFrames.length}));}});",
		"report('ready','预览','已加载');",
	].join("\n");

	const csp =
		"default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https: http: data: blob:; style-src 'unsafe-inline' https: http:; img-src https: http: data: blob:; font-src https: http: data:; media-src https: http: data: blob:; frame-src 'self' about: data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";
	const rootCss = containerWidth ? `max-width:${containerWidth}px;width:100%;margin:0 auto;min-height:100vh` : "min-height:100vh";
	return (
		`<!doctype html><html data-theme="${theme}"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">` +
		`<style>:root{color-scheme:${theme}}html,body{margin:0;background:${shellBg};color:${shellColor};font:14px/1.6 system-ui}*{box-sizing:border-box}.text{white-space:pre-wrap;padding:12px}.card-details{margin:8px 12px;border:1px solid rgba(128,128,128,.28);border-radius:8px;overflow:hidden}.card-details summary{cursor:pointer;padding:8px 12px;font-weight:500}.card-details-body{white-space:pre-wrap;padding:8px 12px;border-top:1px solid rgba(128,128,128,.2)}#root{${rootCss}}</style></head><body><main id="root"></main><script>` +
		boot +
		"</script></body></html>"
	);
}
