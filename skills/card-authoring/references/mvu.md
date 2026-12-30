# MVU 变量分册（原理 + 双端完整可运行模板）

MVU 是酒馆生态通用的变量框架协议。梨园采用**双端兼容、架构无侵入**的接管方式：
- **在梨园**：初值由工作区懒建播种进账本，每拍正文定稿后由**场记（scribe）**对照变量更新规则判断变化并执行落值；协议指令条目自动对主模型剥除，避免污染正文。
- **导出酒馆**：原样保留完整 MVU 条目与正则，导入 SillyTavern + MVU 插件后照常运行。

## 一、先定克制的变量树（不要把树做成 Excel 表）

只在 MVU 里放**玩法真正会变动、且前端状态栏真的要展示**的数据。
- **推荐规模**：3–5 个一级分组、2–3 层嵌套、总共 **10–40 个叶子字段**（例如：时间/地点、主角或玩家核心资源、关键人物好感与状态、物品栏、当前任务/线索）。
- **字段名自解释**：直接用清晰的中文键名（如 `时间`、`地点`、`好感度`、`银两`、`当前状态`），既方便场记判断，又方便前端直接读。
- **集合优先用对象而不是数组**：例如 `物品栏` 用 `{ 断玉簪: { 数量: 1, 说明: "刻着旧纹" } }`，比数组更容易按路径精准增删改。

## 二、完整双端 MVU 套件（5 件套，直接照改即跑）

### 1. 初始变量：`lore/card/090-initvar.md`
`title` 必须含 `[initvar]`，设为 **`enabled: false, constant: false`**（酒馆不发送给主模型，梨园 `findInitVar` 直接解析播种）。正文写标准缩进 YAML（支持嵌套对象、数字、布尔、字符串、`{}`、`[]`、`{{user}}`/`{{char}}` 宏；**不要使用 YAML 锚点 `&`/`*`**）：

```markdown
---
uid: 90
title: "[initvar]初始变量"
keys: []
secondary_keys: []
enabled: false
constant: false
selective: true
order: 100
position: before_char
depth: 4
role: system
---
世界:
  日期: "第一日 · 申时"
  地点: "城南旧书肆"
  天气: "细雨微寒"
主角:
  姓名: "{{user}}"
  体力: 80
  银两: 25
  当前任务: "查清匿名信的来路"
角色:
  沈昭宁:
    好感度: 20
    信任度: 15
    状态: "暗中打量，尚未松口"
    所在: "书肆内室"
物品栏:
  无名信笺:
    数量: 1
    说明: "火漆未干，落款仅有一枚残印"
```

### 2. 变量更新规则：`lore/card/091-mvu-rules.md`
梨园 `isMvuRulesEntry` 通过正文含 **`check:`** 识别该条目：**自动对主模型隐藏，专门喂给场记读**（上限 2,000 字，因此务必写得精炼，**正文严控在 1,800 字以内**）：

```markdown
---
uid: 91
title: "[mvu_update]变量更新规则"
keys: []
secondary_keys: []
enabled: true
constant: true
selective: true
order: 200
position: at_depth
depth: 0
role: system
raw_extra:
  excludeRecursion: true
  preventRecursion: true
---
变量更新规则:
  世界:
    日期:
      check:
        - 场景跨时段或跨日时推进时间
    地点:
      check:
        - 角色实际移动到新场景时更新
    天气:
      check:
        - 天气明显转变时更新
  主角:
    体力:
      range: 0~100
      check:
        - 激烈行动或受伤扣减 5~20，休整进食恢复 10~25
    银两:
      range: 0~99999
      check:
        - 明确发生消费、打赏、交易或拾获时按实际数额增减
    当前任务:
      check:
        - 仅在阶段目标明确完成或出现新主线目标时改写
  角色:
    沈昭宁:
      好感度:
        range: 0~100
        check:
          - 依互动反应微调 ±1~5，关键抉择可调 ±6~12
      信任度:
        range: 0~100
        check:
          - 仅在兑现承诺、共渡危机或暴露隐瞒时变化
      状态:
        check:
          - 用简短一句话概括此刻神态或心境变化
  物品栏:
    check:
      - 获得新物品时新增键（含数量与简短说明），消耗归零时移除该键
```

### 3. & 4. 兼容酒馆导出的两条配套条目（可选但推荐，梨园自动剥除不占主模型上下文）
- **`lore/card/092-mvu-current.md`**（`title: "变量列表"`, `enabled: true`, `constant: true`, `position: at_depth`, `depth: 1`, `order: 200`）：
  ```markdown
  <status_current_variable>
  {{format_message_variable::stat_data}}
  </status_current_variable>
  ```
- **`lore/card/093-mvu-format.md`**（`title: "[mvu_update]变量输出格式"`, `enabled: true`, `constant: true`, `position: at_depth`, `depth: 0`, `order: 201`）：
  写标准的 `<UpdateVariable>` + `<JSONPatch>`（RFC 6902 `replace`/`delta`/`insert`/`remove`）输出协议，供导出酒馆时 MVU 插件消费。

### 5. 状态栏挂载与送模隐藏正则：`ui/rules.json`
MVU 状态栏依赖全生态统一的字面量占位符 **`<StatusPlaceHolderImpl/>`**。`findRegex` 必须恰好是该字面量（**一个正则元字符都不能加**，否则梨园 `isMvuPanelMount` 不会自动补挂）：

```json
{
  "version": 1,
  "rules": [
    {
      "id": "mvu-hide-update",
      "scriptName": "[隐藏]对模型隐藏变量更新块",
      "findRegex": "/<UpdateVariable>[\\s\\S]*?<\\/UpdateVariable>/gi",
      "replaceString": "",
      "placement": [2],
      "disabled": false,
      "markdownOnly": false,
      "promptOnly": true,
      "runOnEdit": true
    },
    {
      "id": "mvu-hide-placeholder",
      "scriptName": "[隐藏]对模型隐藏状态栏占位符",
      "findRegex": "<StatusPlaceHolderImpl/>",
      "replaceString": "",
      "placement": [2],
      "disabled": false,
      "markdownOnly": false,
      "promptOnly": true,
      "runOnEdit": true
    },
    {
      "id": "mvu-status-panel",
      "scriptName": "[界面]MVU状态栏",
      "findRegex": "<StatusPlaceHolderImpl/>",
      "templateFile": "01-status.html",
      "placement": [2],
      "disabled": false,
      "markdownOnly": true,
      "promptOnly": false,
      "runOnEdit": true
    }
  ]
}
```

并在默认开场白（如 `greetings/00-default.md`）末尾空一行补上 `<StatusPlaceHolderImpl/>`，配合 `ui/01-status.html` 即可构成完整闭环（前端写法与模板见 `references/frontend-craft.md`、`references/tpl-mvu-status.md`）。

## 三、可选：Zod Schema 脚本（`scripts/`）

如果需要数值强约束（如自动 clamp 好感度、自动清除数量为 0 的物品）或在酒馆端使用 Zod 校验，可在 `scripts/01-mvu-schema.js` 编写并登记在 `scripts/manifest.json` 中（`z` 与 `_` 已全局预置，且梨园内置了 `mvu_zod.js` 的离线 importmap）：

```javascript
import { registerMvuSchema } from 'https://testingcf.jsdelivr.net/gh/StageDog/tavern_resource/dist/util/mvu_zod.js';

export const Schema = z.object({
  主角: z.object({
    体力: z.coerce.number().prefault(80).transform((v) => _.clamp(v, 0, 100)),
    银两: z.coerce.number().prefault(25).transform((v) => Math.max(0, v)),
  }).prefault({}),
});

$(() => {
  registerMvuSchema(Schema);
});
```

> 初值优先级：`[initvar]` 条目高于 Zod `prefault`。建议以 `[initvar]` 为主、Zod Schema 为可选校验层，简单清晰、不易出错。

## 四、常见踩坑提醒

- **不要把 `<StatusPlaceHolderImpl/>` 写进给主模型的规则提示里**，主模型绝不该自己输出占位符；只在开场白末尾放一份，后续每轮由梨园/MVU 插件自动补挂。
- **改了 `[initvar]` 后已有会话不会自动覆盖**：当前会话账本随剧情演进，开新会话或调用 `card_preview`（可传 `variables` 覆盖测试树）即可立即验证。
- **不要只写 `[initvar]` 不写 `ui/rules.json` + `ui/01-status.html`**：缺少任意一件，玩家都看不到状态栏。
