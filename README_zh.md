[English](README.md) · **简体中文**

# 梨园 Liyuan

**面向角色扮演与长篇小说创作的 Agent 工作台**  
Liyuan is an Agent-native Role-Play & Creative Writing workspace, bringing coding-agent superpowers to interactive fiction.

📖 **[使用文档](https://docs.liyuan.pro)** · 🚀 **[下载发布版](https://github.com/weidu12123/Liyuan/releases)**

![梨园主界面](docs/images/home.png)

---

## 梨园是什么

梨园是一款面向角色扮演与小说创作的 Agent 工作台，将 coding agent 的核心能力（明文项目工作区、统一内核循环、分范围版本回退、按需技能库与沙箱工具）RP 化，从架构层面解决传统 RP 前端上下文膨胀、设定漂移、黑盒卡难维护等问题。

---

## 梨园的 RP 化

梨园的整个创作思路可以被概括为 agent 的 RP 化，通过类比 coding agent 的诸多能力并将其 RP 化。

| Coding Agent | 梨园 RP 化 |
|---|---|
| 项目文件夹（Workspace / cwd） | 角色卡独立空间（一卡一目录） |
| 代码 | 剧情正文 |
| 代码局部修改（Edit / Patch） | 局部定点改稿 |
| 代码匹配工具（Grep / Search） | 文本匹配工具 |
| 代码版本回退（Rewind / Checkpoint） | 稿件回滚与上一拍修订 |
| 上下文压缩（Compact） | 剧情向压缩（前情提要） |
| 跨会话记忆（Codex Memories） | 卡级记忆（复盘、合并与遗忘） |
| 关键操作确认（Permission Gate） | 剧情分岔决策卡 |
| 提示词分层 | 三板块提示词体系（启动前加载 → 幕后推演 Skills → 脱壳执笔规则，支持预设方案快照） |

---

## 核心能力

### 1. 记忆能力
- **纯净上下文与剧情压缩**：harness 确定性过滤过程数据，长篇对话按叙事逻辑汇总为前情提要。
- **即时状态与登场名录**：旁路自动记账时间、地点、物品与人物在场状态，每拍锚定防止设定漂移。
- **设定集按需检索**：世界书与知识库不占常驻窗口，模型在需要时主动按需检索设定原文。
- **卡级跨会话记忆与遗忘**：局复盘自动合并沉淀为卡级记忆，删除对话同步触发事实的物理遗忘。

![角色设定与登场名录状态](docs/images/character-detail-roster.png)

### 2. 高度自定义
- **V3 明文工作区与双模式融合**：导入角色卡自动解包为透明明文目录（`profile/`、`greetings/`、`lore/`、`story/`、`memory/`、`panels/`、`ui/`、`scripts/`、`skills/`）；同一工作区内一键切换 **扮演** 与 **写作（Agent）** 双模式共用正文阅读器，也支持不绑定工作区的**独立全局会话**。
- **三板块提示词与方案快照**：按真实调用顺序收敛为「**1. 启动前加载**（`SYSTEM.md` + 模式底盘）→ **2. 幕后推演**（按需 `skill_read`）→ **3. 动笔写正文**（`RP_WRITER.md` / `AGENT_WRITER.md` 脱壳执笔）」，支持一键初始化、自定义预设快照保存/切换、大蓝灯世界书 32k 自动转索引安全阀，以及中立酒馆参考预设编译预览（`assets/presets/`）。
- **角色卡协同制作平台**：内置工作区表单视图、真实浏览器正则/状态栏沙箱预览与完整 CLI 控制，支持用户与 Agent 协同写卡、调试与无损打包导出。

![4:6 双轨角色卡工坊](docs/images/card-studio.png)

### 3. 数据迁移性
- **卡空间物理独立迁移**：每张卡作为一个完整工作空间，会话、状态与记忆物理聚合，单卡目录支持跨设备直接拷贝即用。
- **通用数据资产导入导出**：支持标准角色卡、世界书与历史会话直接导入续玩，知识资产可自由导出为通用格式，无数据锁定。
- **纯透明本地文件存储**：全量数据以明文 JSON 与 Markdown 落地，不依赖数据库黑盒，支持随时归档、备份与手动管理。

### 4. 用户沉浸感
- **关键岔口停笔共创**：关键剧情转折处主动调用 ask 工具征询，提供分支选项与自由输入，由用户决定故事走向。
- **正文意图化修改与替换**：支持直接输入修改建议让 Agent 定向调整或替换最新正文，告别推翻整篇重新生成。

---

## 快速开始

> 完整图文上手与界面详解请参阅 **[梨园使用文档 (docs.liyuan.pro)](https://docs.liyuan.pro)**。

### 环境要求
- **Node.js ≥ 22**
- 任一 OpenAI 兼容格式 API Key（如 DeepSeek 等）

### 本地运行

```bash
# 生成本地配置文件
cp liyuan.agent.example.json liyuan.agent.json
cp liyuan.config.example.json liyuan.config.json

# 编辑 liyuan.agent.json 填入 apiKey 与模型 ID

# 安装依赖并启动
npm install
npm run web:build    # 编译前端（已有 web/dist 可跳过）
npm run web          # 启动服务
```

- **Windows**：双击 `start.bat`
- **Linux / macOS**：执行 `chmod +x start.sh && ./start.sh`
- 浏览器访问 `http://127.0.0.1:7620`

> 7620 端口服务默认无鉴权，请勿直接裸暴露至公网。公网访问请配置反向代理与身份验证。

---

## 部署

### Docker 运行

```bash
git clone --depth 1 https://github.com/weidu12123/Liyuan.git && cd Liyuan
docker compose up -d --build
```
数据与配置持久化保存于本地映射卷中。

也可直接拉预构建镜像，免去服务器构建：

```bash
mkdir -p liyuan && cd liyuan
curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/weidu12123/Liyuan/master/deploy/compose.ghcr.yml
docker compose up -d
```

---

## 开发者

```
内核层  src/kernel/                 统一会话循环、关卡插件、统一账本与沙箱工具管道
领域层  src/                        V3 明文工作区、三板块提示词与快照、世界书、记忆、世界线与统一版本库
服务层  server/ + web/              WebSocket/REST 调度、进程内控制总线、CLI 与 Web 界面
基础库  packages/@liyuan/*          本地维护的底层会话存储、模型流与工具基础包（MIT）
```

单元测试执行：
```bash
node --test test/*.test.ts
```

---

## 许可证

- 主项目采用 **[PolyForm Noncommercial 1.0.0](LICENSE)** 许可：个人与非商业用途可自由使用、修改与分发。任何商业用途需单独联系作者取得授权。
- 内核代码基于 [pi](https://github.com/earendil-works/pi)（MIT 协议）二次开发，完整保留其原版权声明与许可。

---

## 友链

[linux.do](https://linux.do)
