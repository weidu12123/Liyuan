# 正文卡片与开局选角参考模板

两套零外链、双主题、390px 窄屏适配的单文件骨架，按需套用改色板和文案。

## 模板一：正文内嵌信笺 / 卷宗卡片（`ui/02-note.html`）

配合 `ui/rules.json`：`findRegex: "/<note title=\"([^\"]*)\">([\\s\\S]*?)<\\/note>/gi"`、`templateFile: "02-note.html"`、`placement: [2]`、`markdownOnly: true`、`promptOnly: false`。无脚本、零开销、明暗自适应。

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
:root{--paper:#fcfaf5;--ink:#2c2622;--line:rgba(44,38,34,.16);--seal:#9e362a}
html[data-theme="dark"]{color-scheme:dark;--paper:#221f1c;--ink:#e8e1d5;--line:rgba(232,225,213,.15);--seal:#d66a5c}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:transparent;color:var(--ink);font:14px/1.75 "Songti SC","Noto Serif SC",Georgia,serif}
.sheet{width:100%;max-width:100%;padding:14px 18px;background:var(--paper);border:1px solid var(--line);border-left:3px solid var(--seal);border-radius:6px}
.title{font-size:13px;letter-spacing:.08em;color:var(--seal);font-weight:600;margin-bottom:8px;padding-bottom:6px;border-bottom:1px dashed var(--line)}
.body{white-space:pre-wrap;overflow-wrap:anywhere}
</style>
</head>
<body>
<article class="sheet">
  <header class="title">$1</header>
  <div class="body">$2</div>
</article>
</body>
</html>
```

## 模板二：开局身份 / 路线选择仪式卡（`ui/03-opening.html`）

仅在默认开场白（如 `greetings/00-default.md`）中放专属字面标签 `<OpeningSetup/>`（勿借用 `<StatusPlaceHolderImpl/>`），配合 `ui/rules.json` 对应显示规则。玩家确认后经 `triggerSlash('/send ...|/trigger')` 直接推进首拍。

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
:root{--bg:#faf7f2;--card:#fff;--fg:#252220;--mut:#756d66;--bd:rgba(37,34,32,.13);--ac:#3a5a68;--ac-s:rgba(58,90,104,.1)}
html[data-theme="dark"]{color-scheme:dark;--bg:#181a1d;--card:#212429;--fg:#e7e9ec;--mut:#9aa2ad;--bd:rgba(231,233,236,.13);--ac:#6ea3b8;--ac-s:rgba(110,163,184,.16)}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:transparent;color:var(--fg);font:13.5px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
.op{width:100%;max-width:100%;padding:14px;background:var(--bg);border:1px solid var(--bd);border-radius:10px}
.op-h{margin:0 0 10px;font-size:15px;font-weight:600}
.op-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-bottom:12px}
.op-opt{text-align:left;padding:10px 12px;background:var(--card);border:1px solid var(--bd);border-radius:8px;cursor:pointer;color:var(--fg)}
.op-opt.on{border-color:var(--ac);background:var(--ac-s)}
.op-name{font-weight:600;font-size:13.5px;margin-bottom:3px}
.op-desc{font-size:12px;color:var(--mut)}
.op-ft{display:flex;justify-content:flex-end}
.op-btn{padding:7px 16px;border:none;border-radius:8px;background:var(--ac);color:#fff;font-size:13px;font-weight:600;cursor:pointer}
.op-btn:disabled{opacity:.55;cursor:not-allowed}
</style>
</head>
<body>
<section class="op">
  <h3 class="op-h">选择你的开局身份</h3>
  <div class="op-grid">
    <button type="button" class="op-opt on" data-v="外乡访客：持旧信初入此城，行事谨慎">
      <div class="op-name">外乡访客</div>
      <div class="op-desc">持一封旧信初来，各方尚不知你的底细</div>
    </button>
    <button type="button" class="op-opt" data-v="旧部故人：曾在此地任职，熟知内情但背负旧账">
      <div class="op-name">旧部故人</div>
      <div class="op-desc">熟门熟路，但也更容易被熟人认出</div>
    </button>
  </div>
  <div class="op-ft"><button type="button" class="op-btn" id="opGo">确认开局</button></div>
</section>
<script>
(function () {
  var val = "外乡访客：持旧信初入此城，行事谨慎", sent = false;
  var opts = document.querySelectorAll(".op-opt"), btn = document.getElementById("opGo");
  for (var i = 0; i < opts.length; i++) {
    opts[i].addEventListener("click", function () {
      for (var j = 0; j < opts.length; j++) opts[j].classList.remove("on");
      this.classList.add("on");
      val = this.getAttribute("data-v") || val;
    });
  }
  btn.addEventListener("click", function () {
    if (sent) return;
    sent = true; btn.disabled = true; btn.textContent = "已发送";
    var cmd = "/send 我选择以「" + val + "」的身份开始故事。|/trigger";
    try {
      if (typeof triggerSlash === "function") triggerSlash(cmd);
      else if (window.parent && typeof window.parent.triggerSlash === "function") window.parent.triggerSlash(cmd);
    } catch (e) { sent = false; btn.disabled = false; btn.textContent = "确认开局"; }
  });
})();
</script>
</body>
</html>
```
