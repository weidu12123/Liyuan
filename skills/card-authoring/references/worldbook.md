# 世界书分册

## 梨园实际消费的条目字段

条目在梨园里的身份与行为由这些字段决定（`src/lorebook.ts` normalizeEntries）：`keys`（或 v1 的 `key`）、`secondary_keys`（或 `keysecondary`）、`constant`、`enabled`（或 `disable` 取反）、`selective`、`insertion_order`（或 `order`）、`comment`（或 `name`）、`content`、`uid`（或 `id`）。

**不消费**：`position / depth / role / probability` 只影响酒馆的插入位置；梨园按自己的版式注入，保留这些字段仅为了酒馆导出兼容，不改变梨园的行为。

## 注入规则（这决定你写的条目有没有用）

- **蓝灯（`constant: true`）**：受工作区 `constantLoreMode`（`workspace.json`）安全阀控制——默认 `auto` 下总量 ≤ 32,000 字时全文常驻 system（进 `# 世界设定（常驻事实）`，按 `order` 排序并求值 `{{char}}/{{user}}` 与 EJS）；超过 32,000 字时按 `order` 整条打包直注，溢出条目自动降级为带精确 `lore/.../*.md` 路径的索引供按需 `read`（也可在世界书抽屉切为 `inline` 全量常驻或 `index` 全部按需索引）。
- **绿灯（`constant: false`）**：正文**不进** system，V3 工作区也不再执行酒馆关键词自动扫描；它们以明文 `.md` 文件存放在 `lore/<书目录>/` 下，system 里附轻量目录导览，模型靠内置只读文件工具（`ls`/`find`/`grep`/`read`）按需查阅。条目文件名与 `title` 清晰易懂会大幅提升命中率。
- **停用（`enabled: false`）**：不注入常驻区；导出为酒馆卡时原样保留。
- 共享世界书库（`assets/lorebooks/`）按值复制到工作区 `lore/` 下独立维护，修改工作区副本不影响共享库原件。

## V3 工作区直读机制

V3 工作区下，`profile/*.md` 与蓝灯 `lore/` 永远直接从明文目录装载生效，不再生成或维护旧版 `AGENTS.md` 卡投影与 `（世界书·…）` 镜像条目。

## 用户的停用清单与指纹

用户停用条目按条目 `enabled: false`（V3 工作区直接改明文 Frontmatter）或内容指纹（未迁移旧单卡的 config 记录）生效。在 V3 工作区里直接编辑条目文件即可，保存即生效。

## 协议条目会被整体剥除

第三方插件协议条目（要求模型每拍输出 `<UpdateVariable>`＋JSON Patch 之类、`[mvu_update]` 命名约定的）由协议识别器按多签名共现判定，**对主模型整条退场**——写给酒馆插件的指令协议在梨园没有解析器，留着只会造成双份记账和正文污染。MVU 的更新规则条目是例外：它们保留给场记读（见 MVU 分册），对主模型剥除。写新卡时不要发明这类协议，梨园的原生通道是场记记账。

## V3 工作区 `lore/<书名>/*.md` Frontmatter 真实键名

`src/workspace-lore.ts`（`parseLoreMarkdown`）实际解析以下 YAML Frontmatter 字段：

- `uid`：条目标识（数字或字符串）
- `title`：条目标题/备注（对应酒馆的 `comment`；不要写成 `comment`，否则会回退为文件名）
- `keys`：主关键词数组（如 `["关键词1", "关键词2"]`）
- `secondary_keys`：次级关键词数组
- `enabled`：`true` / `false`
- `constant`：`true`（蓝灯常驻）/ `false`（绿灯按需）
- `selective`：`true` / `false`
- `order`：排序权重整数（对应酒馆的 `insertion_order`；不要写成 `insertion_order`，否则会回退 `100`）
- `position`、`depth`、`role`、`outlet`：保留给酒馆导出兼容的定位字段
- `raw_extra`：对象，用于保真保留酒馆扩展字段（如 `probability`、`case_sensitive`、`sticky`、`group` 等；不要把 `probability` 写在顶层）
