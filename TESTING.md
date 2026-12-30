# 梨园 · 内测说明（群内测试用）

感谢试玩。这是 **Agent 向角色扮演与小说创作 Web / CLI 客户端**（V3 明文工作区，兼容导入导出 SillyTavern V2/V3 角色卡、世界书与聊天记录，支持沙箱运行卡内显示正则与状态栏）。

## 环境

- **Node.js ≥ 22**
- 任意 OpenAI 兼容 API Key（如 DeepSeek）

## 安装

```bash
git clone <本仓库 URL>
cd Liyuan   # 或仓库根目录若只有这一层
cp liyuan.agent.example.json liyuan.agent.json
cp liyuan.config.example.json liyuan.config.json
# 编辑 liyuan.agent.json，填入 apiKey / 模型 id
npm install
npm run web:build   # 若已有 web/dist 可跳过
npm run web
# Windows 也可双击 start.bat
```

浏览器打开控制台打印的地址（默认 `http://127.0.0.1:7620`）。

**请勿把带 Key 的 `liyuan.agent.json` 提交或发群文件。**

## 建议试用

1. 全局空间 → 模型设置：配好渠道与模型，确认测试连通
2. 角色卡库：导入 ST 卡（PNG/JSON）自动解压为 V3 明文工作区，或直接发起「无工作区独立会话」
3. 工作区内一键切换 `[ 扮演 | 写作 ]`：扮演模式沉浸演绎，写作模式协作写小说/改卡/调前端，共用 `story/*.md` 小说阅读器与实时状态栏
4. 全局空间 → 提示词（三板块纵向面板）：按「1. 启动前加载 → 2. 幕后推演 → 3. 动笔写正文」自由开关与编辑人称/玩家控制/篇幅/去八股等条目，并支持「初始化 / 预设 / 保存」方案快照切换
5. 版本历史与世界线：随时分范围回滚设定或正文，扮演模式支持世界线分叉存档

## 已知边界（预期内）

- 公网裸奔有风险：内测建议本机或内网；公网访问请配置访问密码或反代鉴权
- 无完整多用户账号体系（面向个人单机或自托管）

## 反馈请带

- 系统：Windows / macOS / Linux + Node 版本  
- 复现步骤  
- 控制台 / `_web-err.log` 相关片段（**打码 Key**）  
- 期望 vs 实际  

## 版本

内测版，接口与配置可能变动。请从本仓库拉取更新，勿依赖未备份的会话数据当唯一存档。
