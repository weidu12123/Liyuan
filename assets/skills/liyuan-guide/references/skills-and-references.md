# 两级 Skill 体系与参考文本挂载指南

## 一、两级落点与覆盖顺序

梨园遵循 `agentskills.io` 目录布局，每个技能都是一个文件夹 `<dir>/SKILL.md`（可附带 `references/` 等只读参考文件）。引擎每回合现读磁盘，保存即生效。

按优先级从低到高分为两级，**同名（`name` 相同）时后者覆盖前者**：

1. **全局技能库**：`skills/<dir>/SKILL.md`（随仓发行模板位于 `assets/skills/`，首次启动自动幂等播种到 `skills/`，不覆盖用户已改版本）
   - 适合：跨作品通用的推演方法、工作手册与通用参考包（随仓内置写作推演 `scene-character-analysis`、扮演默认版推演 `rp-scene-analysis`、扮演 user 版推演 `rp-scene-analysis-user` [默认 `disable-model-invocation: true` 关闭]，以及工程参考手册 `liyuan-guide`、`card-authoring`）。
   - **同 `guard` 互斥约定**：扮演模式下 `rp-scene-analysis`（盘点名单不含 `{{user}}`）与 `rp-scene-analysis-user`（盘点名单含 `{{user}}`）共用 `guard: rp-beat`，前端面板开启其中一份时会自动关闭另一份（允许全关）；若你通过 `POST /api/stage-skills` 帮用户切换两版，务必把另一份设为 `disabled: true` 避免双份同开打架。
2. **工作区局部技能**：`cards/<wsId>/skills/<dir>/SKILL.md`
   - 适合：只服务当前这一部作品的专有文风范本、专有设定考据、本作专用推演或写作守则（自动随工作区进 `WorkspaceRepo` 版本历史与 `.liyuan-ws.zip` 归档）。

## 二、`SKILL.md` Frontmatter 完整字段

`SKILL.md` 必须以 `---` 包裹 YAML frontmatter（按行解析，所有值写单行）：

```yaml
---
name: my-style-ref
description: 撰写古风权谋对白或新开章节定调前阅读，按场景翻阅 references/ 中对应原文范本。
mode: authoring
guard: new-story
---
```

| 字段 | 必填 | 语义说明 |
|---|---|---|
| `name` | 是 | 技能唯一标识，`skill_read(name=...)` 按它寻址；同名按 全局 → 工作区 覆盖。 |
| `description` | 是 | **模型决定何时调用 `skill_read` 的唯一依据**（最多 1,024 字）。写清「什么时候触发」，不要把全文结论剧透进简介。 |
| `mode` | 否 | 可见模式过滤：`authoring` 或 `agent` 仅写作模式可见；`roleplay` 仅扮演模式可见；省略则双模式可见。 |
| `guard` | 否 | 支持 `guard: new-story`（写作模式新建 `story/*.md` 前的 Two-Try 守卫）与 `guard: rp-beat`（扮演模式调用 `stage_perform` 前的 Two-Try 守卫）。 |
| `disable-model-invocation` | 否 | 设为 `true` 时对模型隐身（不上 `skill_read` 清单也读不到），但前端编辑器与管理接口仍可见。 |

## 三、把参考文本 / 小说原文做成 Skill 的标准做法

不要把几千上万字的参考原文塞进全局系统提示词（每轮白烧上下文且污染非写作轮），也**不要**把超长原文直接塞进 `SKILL.md` 正文。按下面四步最稳：

### 1. 守住 6,000 字跨轮红线（短索引 + `references/*.md`）
- 在启用 `tool-desc` 中转打包时，跨轮历史中单次 `skill_read` 最多保留 **6,000 字**；超出的正文会在下一跳被截断，而且带 `guard: new-story` / `guard: rp-beat` 的技能若超出 6,000 字，守卫会判定它已移出有效视野。
- **推荐包结构**：
  ```text
  <skill-dir>/
  ├── SKILL.md                  # ≤ 2,000 字：触发时机 + 用法提示 + 分册索引表
  └── references/
      ├── dialogue-sample.md    # 参考文本 1（如对白/群像范本，可数千至上万字）
      └── action-sample.md      # 参考文本 2（如打斗/景物范本）
  ```
- 模型先 `skill_read(name="my-style-ref")` 读薄索引以确认有哪些参考文件；临动笔起草正文时，**直接把命中的参考文件路径写入 `story_compose` / `stage_perform` 的 `include_skills`（如 `["my-style-ref/references/dialogue-sample.md"]`）**——梨园会把原件原字直喂在脱壳执笔动笔前的最后一步，既完全绕开跨轮 6,000 字截断，又避免主模型把原文转述成二手口号（若范文直接存放在工作区 `memory/` 下，也可走 `style_files`）。仅在局部 `edit` 润色既有章时，主模型才按需 `skill_read(..., file=...)` 自行翻阅。

### 2. 决定要不要加 `guard`
- **加 `guard: new-story` / `guard: rp-beat`**：希望每次新建章节或演前都稳定提醒模型先读索引（例如核心推演框架或本书核心参考入口）。此时务必保证 `SKILL.md` 本体 ≤ 5,500 字，长文本全放 `references/`。
- **不加 `guard`**：只在特定桥段才需要（如打斗、审讯、抒情、特定题材参考），靠写精准的 `description` 按需触发即可，避免日常轮多一跳开销。

### 3. 按作用域选正确的写入途径（避免沙箱弹窗与丢字段）

| 想放哪里 | 推荐写入方式 |
|---|---|
| **当前工作区局部技能**<br>`cards/<wsId>/skills/<dir>/` | 直接用内置 `write` 写 `skills/<dir>/SKILL.md` 与 `skills/<dir>/references/*.md`（工作区内免审批，最快）。 |
| **全局技能库**<br>`skills/<dir>/` | 用 `project_control` 调 `POST /api/stage-skills`，一次传入 `scope: "global"`、`name`、`description`、`body`、`mode`、`guard` 及 `references: { "references/sample.md": "原文..." }`（传 `null` 可删某参考文件）；编辑已有技能时省略 `mode`/`guard`/`disabled` 会自动保留现值，传 `null` 才清除；内置技能传 `{ scope: "global", name, reset: true }` 可恢复随仓默认正本（保留当前启停态）。也可配合 `PUT /api/fs/file`（`scope: "library", lib="skills", path: "<dir>/references/xxx.md"`）单独改参考文件。 |

### 4. 节点 2 条目级开关与核查生效技能
- `SKILL.md` 正文支持与节点 1/3 相同的 `##` 条目注释开关（`<!--\n## 标题\n...\n-->`，保留内部 `###` 子标题与代码块）：`skill_read` 送模前会自动剔除被注释停用的条目，前端节点 2 仅管理带 `guard`（`new-story` / `rp-beat`）的推演文档并实时监控有效字数（> 5,500 字预警）。
- 查验当前生效技能、遮蔽关系、`guard` 标记、`enabledChars`、`hasBuiltinDefault` 与 `referenceFiles` 清单：用 `project_control` 调 `GET /api/stage-skills`。
