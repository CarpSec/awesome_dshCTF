<p align="center">
  <img src="icon.svg" width="96" height="96" alt="awesome_dshCTF 图标">
</p>

<h1 align="center">awesome_dshCTF</h1>

<p align="center">
  <strong>在 DeepSeek Harness 里的一站式 CTF 工作台 —— 从平台拉题到题解成稿。</strong>
</p>

<p align="center">
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img alt="DeepSeek Harness 插件" src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-4f8ff7"></a>
  <img alt="版本 1.0.0" src="https://img.shields.io/badge/version-1.0.0-2ea44f">
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-2ea44f"></a>
  <a href="https://github.com/CarpSec/awesome_dshCTF/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/CarpSec/awesome_dshCTF"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文
  <br>
  <a href="#功能">功能</a> · <a href="#安装">安装</a> · <a href="#使用">使用</a> · <a href="#工作原理">工作原理</a> · <a href="#限制">限制</a>
</p>

<p align="center">
  <img src="docs/preview.png" width="464" alt="awesome_dshCTF 文件侧边栏：上方是按方向分组的 WP 索引，下方是可折叠的目录树">
</p>

## 功能

- **三个工作区，一个侧栏。** `理论题`、`CTF`、`最终题解wp` 都放在同一个 CTF 根目录下，普通侧栏会切换成只导航这三个工作区的导航栏。
- **自动拉题。** 在 CTF 板块点「接入平台」：agent0 会话登录平台、读取所有实战题、把附件下载到 `CTF/导入缓存/<importId>/`，再通过 `ctf_challenge_publish` 发布（每批最多 20 题）。每道题都按与手动建题完全相同的方式创建目录，并立即获得一个解题会话，不设并发上限。
- **多智能体理论题流程。** 一个全卷会话和两个相互重叠的分段会话独立作答；只有当最低置信度不低于 0.9 时，一致答案才会被自动采用；出现分歧或置信度不足时，立即交给唯一的裁决会话。
- **flag 流程由你掌控。** 解题会话上报的 flag 在用户确认前始终只是候选。打开「自动提交（agent0 代为提交）」后由 agent0 代为提交；候选与提交状态跟着每道题保存。
- **检查新题。** 首次导入后，「检查新题」会唤醒同一个平台会话，只抓取新放出的题；已导入的平台题号自动跳过，尚未完成的自动提交队列会继续保留。
- **带 WP 索引和目录树的文件侧边栏。** DSH 会话标题栏的「▤ 目录」按钮会打开文件面板：上方是按方向分组的 WP 索引，下方是带题目状态和 wp 标记的可折叠目录树。两个板块、每个分组、每个节点都能折叠，展开状态按根目录记忆；点击条目会在系统文件管理器中打开所在目录。
- **三种格式的题解。** 在「最终题解wp」上传比赛模板，生成 `总WP.md`、`总WP.docx`、`总WP.pdf`；生成器还会在每个题目录里写入 `<方向>-<题目>-wp2.md`。

## 安装

**需要：** DeepSeek Harness 桌面端。导出题解还需要带 `python-docx` 的 Python 3（DOCX）以及 Chrome 或 Chromium（PDF）。

1. 克隆或下载本仓库，保持文件夹完整：

   ```bash
   git clone https://github.com/CarpSec/awesome_dshCTF.git
   ```

2. 在 DeepSeek Harness 中打开 **插件 → 添加插件**，选择这个文件夹，然后启用 bundle。
3. 点击侧栏底部的 **CTF 模式**。首次进入时选好存放 `理论题/`、`CTF/`、`最终题解wp/` 的根目录。

之后更新时，在文件夹里 `git pull` 并重新加载插件即可。

## 使用

| 工作区 | 用途 |
| --- | --- |
| **理论题** | 平台上的理论题：让 agent0 自适应平台，Host 运行三路 + 全卷作答流程，把最终答案交回 agent0 提交。 |
| **CTF** | 实战题：可手动新建，也可用「接入平台」；每道题都有自己的目录、附件、解题会话、状态和 flag 验证流程。 |
| **最终题解wp** | 最终题解：上传比赛模板，生成三个总稿文件。 |

### 理论题

填写平台 URL 和账号密码，由 agent0 自适应平台。Host 执行三路 + 全卷作答流程，把最终答案交回 agent0 提交。

理论题作答以小批方式读取和提交。三个分段会话相互重叠，使每道题得到三份独立答案：全卷答案加两份分段答案。只有当最低置信度不低于 0.9 时，一致答案才会被自动采用；有分歧或置信度偏低的一致答案会立刻送给唯一的裁决会话，而不用等全部 100 题结束。裁决对不同类型的问题有各自独立的有限检索预算，每确定一题就立即记录，置信度低于 0.8 时必须先询问用户。平台会话一次批量记录提交结果。

### CTF

从输入框 dock 或侧栏按钮创建题目。附件、远程环境门控、候选 flag、用户验证和已解出高亮都存放在 CTF 根目录下。

**从平台拉题：** CTF 板块有「接入平台」动作。填写平台 URL、账号和密码；`challenge-platform` agent0 会话自适应地登录平台、读取全部实战题、把附件下载到 `CTF/导入缓存/<importId>/`，再通过 `ctf_challenge_publish` 每次最多发布 20 题。控制器创建与手动建题完全相同的目录，并为每道题立即启动解题会话，不设并发上限。

agent0 不提交 flag、不启动远程实例。平台未说明时 `needsRemote` 可以是 `null`，此时解题会话先做本地分析。

同一场比赛再次导入（比赛中途放新题）会复用平台会话并带入尚未完成的自动提交队列；已导入过的平台题号会被跳过，只新增新题（同场比赛多次导入不会产生带后缀的重复题）。首次导入后，侧栏会保留一个「检查新题」按钮：点一下唤醒同一个平台 agent0 会话，只发布新出现的题并派发解题会话。`ctf_challenge_finish_import` 之后插件写 `CTF/导入结果.json`（记录该根目录所有平台导入的题目）并清理暂存目录。

flag 验证和远程环境处理仍由用户手动完成。

### 最终题解wp

上传比赛模板，生成 `总WP.md`、`总WP.docx`、`总WP.pdf`。

## 工作原理

- `index.js` 负责插件的路由、工具与 agent 角色绑定。
- `client.js` 是界面：侧栏、文件面板、对话框与 toast。
- `lib/controller.js` 是 Host 端的状态机与流程控制器；`lib/export.js` 和 `scripts/export_docx.py` 负责生成题解。
- 插件把权威状态放在 `<root>/.ctf/` 下，不会从 Markdown 正文回读状态。题目文件位于 `CTF/<方向>/<题目>/`，报告生成器写入 `最终题解wp/`。

```text
<root>/
├─ .ctf/                    状态、设置、会话（JSON）
├─ 理论题/
├─ CTF/<方向>/<题目>/        附件、笔记、wp.md
└─ 最终题解wp/               总WP.md · 总WP.docx · 总WP.pdf
```

`state.json` 记录了它所属的根目录路径。如果把 `.ctf` 目录移动或复制到其他根目录，这份状态不会被复用：下次初始化时，其状态和 secrets 会被移到 `.ctf/stale-<timestamp>/`，并为新根目录建立全新状态。

## 限制

- 平台发现由 agent0 会话使用其常规浏览器/shell/网络工具完成，刻意不做固定平台适配器。
- 在用户确认之前，候选 flag 永远不会被当作已解；插件不会联系比赛平台去确认 flag。
- Word/PDF 导出使用本机转换工具；PDF 由合并后的 Markdown 渲染，而不是从 Word 文件转换。
- Word 导出需要带有 `python-docx` 的 Python；PDF 导出需要 Chrome 或 Chromium。
- 进行中流程的自动回调是进程内的。Host 重启后状态、文件和会话仍然保留，但被中断的流程不会自动继续。

## 贡献

欢迎提交 issue 和 pull request。较大的改动请先开 issue 讨论方案。如果这个插件帮上了你的下一场比赛，欢迎点个 ⭐。

## 许可证

[MIT](LICENSE) © CarpSec
