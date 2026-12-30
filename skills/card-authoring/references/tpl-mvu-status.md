# MVU 折叠状态栏参考模板（`ui/01-status.html`）

配合 `ui/rules.json`：`findRegex: "<StatusPlaceHolderImpl/>"`、`templateFile: "01-status.html"`、`placement: [2]`、`markdownOnly: true`、`promptOnly: false`。
零外链、禁 Emoji、昼夜双主题（含 `color-scheme:dark;`）、390px 窄屏适配、自然文档流、差分刷新保住展开与 Tab。

```html
<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><style>
:root{--bg:#faf7f2;--card:#fff;--sub:#f2ede4;--fg:#2b2623;--mut:#756b64;--bd:rgba(43,38,35,.13);--ac:#a83b2e;--acs:rgba(168,59,46,.1);--trk:rgba(43,38,35,.09)}
html[data-theme="dark"]{color-scheme:dark;--bg:#1b1918;--card:#23201e;--sub:#2c2825;--fg:#ebe4da;--mut:#a69c92;--bd:rgba(235,228,218,.13);--ac:#d86e5e;--acs:rgba(216,110,94,.16);--trk:rgba(235,228,218,.11)}
*{box-sizing:border-box}html,body{margin:0;background:0 0;color:var(--fg);font:13.5px/1.55 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
.st{background:var(--bg);border:1px solid var(--bd);border-radius:10px;overflow:hidden}
.hd,.meta,.tabs,.row{display:flex;align-items:center;flex-wrap:wrap;gap:8px}.hd,.row{justify-content:space-between}
.hd{padding:10px 14px;background:var(--card);border-bottom:1px solid var(--bd)}.it,.sm{font-size:12px}
.mut{color:var(--mut)}.num{font-variant-numeric:tabular-nums;font-weight:600}.ac{color:var(--ac)}.mt{margin-top:6px}
.btn{padding:4px 10px;border:1px solid var(--bd);border-radius:999px;background:var(--sub);color:var(--fg);font-size:12px;cursor:pointer}
.bd,.pane{display:none}.st.open .bd,.pane.on{display:block}.bd{padding:12px 14px}
.tabs{gap:6px;margin-bottom:10px;padding-bottom:8px;border-bottom:1px solid var(--bd)}
.tab{padding:4px 11px;border:1px solid transparent;border-radius:6px;background:none;color:var(--mut);font-size:12.5px;cursor:pointer}
.tab.on{background:var(--acs);color:var(--ac);font-weight:600;border-color:rgba(168,59,46,.24)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px}
.box{padding:8px 10px;background:var(--card);border:1px solid var(--bd);border-radius:8px;min-width:0;overflow-wrap:anywhere}
.lb{font-size:11.5px;color:var(--mut);margin-bottom:2px}.vl{font-size:13.5px;font-weight:600}
.bar{height:5px;margin-top:5px;border-radius:999px;background:var(--trk);overflow:hidden}
.fill{height:100%;background:var(--ac);border-radius:999px;transition:width .25s}
.list{display:flex;flex-direction:column;gap:8px}.emp{padding:12px;text-align:center;color:var(--mut);font-size:12px}
@media(max-width:480px){.hd,.bd{padding:9px 11px}.grid{grid-template-columns:1fr}}
</style></head><body>
<div class="st" id="R">
  <div class="hd"><div class="meta" id="S"><span class="mut">读取状态中…</span></div><button type="button" class="btn" id="T" aria-expanded="false">展开</button></div>
  <div class="bd">
    <div class="tabs" role="tablist"><button type="button" class="tab on" data-t="ov">近况</button><button type="button" class="tab" data-t="ch">人物</button><button type="button" class="tab" data-t="bg">行囊</button></div>
    <div class="pane on" id="p-ov"></div><div class="pane" id="p-ch"></div><div class="pane" id="p-bg"></div>
  </div>
</div>
<script>
(function(){
  var $=function(k){return document.getElementById(k)},R=$("R"),T=$("T"),last="";
  var e=function(v){return String(v??"").replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})};
  var bar=function(n){return '<div class="bar"><div class="fill" style="width:'+Math.max(0,Math.min(100,Number(n)||0))+'%"></div></div>'};
  var box=function(l,v,b){return '<div class="box"><div class="lb">'+l+'</div><div class="vl">'+v+'</div>'+(b==null?"":bar(b))+'</div>'};
  function read(){
    try{
      if(typeof getAllVariables==="function"){var a=getAllVariables();if(a&&typeof a==="object")return a.stat_data||a}
      if(window.Mvu&&Mvu.getMvuData){var m=Mvu.getMvuData({type:"message",message_id:-1});if(m&&typeof m==="object")return m.stat_data||m}
    }catch(_){}
    return {};
  }
  function render(){
    var d=read(),sig="";try{sig=JSON.stringify(d)}catch(_){}
    if(sig&&sig===last)return; last=sig;
    var w=d["世界"]||{},p=d["主角"]||{},cs=d["角色"]||{},bag=d["物品栏"]||{};
    $("S").innerHTML=[w["日期"]||"未记时",w["地点"]||"未知处","体力 "+(p["体力"]??"-"),"银两 "+(p["银两"]??"-")].map(function(s){return '<span class="it">'+e(s)+'</span>'}).join('<span class="mut">·</span>');
    $("p-ov").innerHTML='<div class="grid">'+box("天时",e(w["天气"]||"-"))+box("体力",'<span class="num">'+e(p["体力"]??0)+'/100</span>',p["体力"])+box("银两",'<span class="num">'+e(p["银两"]??0)+'</span>')+'</div><div class="mt">'+box("目标",e(p["当前任务"]||"暂无"))+'</div>';
    var ck=Object.keys(cs),bk=Object.keys(bag);
    $("p-ch").innerHTML=ck.length?'<div class="list">'+ck.map(function(k){var c=cs[k]||{};return '<div class="box"><div class="row"><strong>'+e(k)+'</strong><span class="mut">好感 <span class="num ac">'+e(c["好感度"]??0)+'</span></span></div>'+bar(c["好感度"])+'<div class="mut sm mt">'+e(c["状态"]||"")+(c["所在"]?" · "+e(c["所在"]):"")+'</div></div>'}).join("")+'</div>':'<div class="emp">暂无人物</div>';
    $("p-bg").innerHTML=bk.length?'<div class="list">'+bk.map(function(k){var it=bag[k]||{};return '<div class="box row"><div><div class="vl">'+e(k)+'</div><div class="mut sm">'+e(it["说明"]||"")+'</div></div><span class="num">×'+e(it["数量"]??1)+'</span></div>'}).join("")+'</div>':'<div class="emp">行囊空空</div>';
  }
  T.onclick=function(){var o=R.classList.toggle("open");T.setAttribute("aria-expanded",String(o));T.textContent=o?"收起":"展开"};
  R.querySelectorAll(".tab").forEach(function(b){b.onclick=function(){R.querySelectorAll(".tab,.pane").forEach(function(x){x.classList.remove("on")});b.classList.add("on");var el=$("p-"+b.getAttribute("data-t"));if(el)el.classList.add("on")}});
  render();
  try{if(typeof eventOn==="function"&&window.Mvu&&Mvu.events)eventOn(Mvu.events.VARIABLE_UPDATE_ENDED,render)}catch(_){}
  setInterval(render,1500);
})();
</script></body></html>
```
