<div align="center">

<img src="assets/images/lychee-logo.png" alt="ohbaby-agent" width="120">

# ohbaby-agent

<p>一个开源的 AI 编程 Agent，支持桌面、终端和浏览器。<br>接上自己的模型 API 就能用，支持接入 MCP 和 skills。</p>

<a href="https://github.com/diverHansun/ohbaby-agent/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/diverHansun/ohbaby-agent/ci.yml?style=flat-square&label=CI&logo=github"></a>
<a href="https://www.npmjs.com/package/ohbaby-cli"><img alt="npm" src="https://img.shields.io/npm/v/ohbaby-cli?style=flat-square&color=cb3837&logo=npm"></a>
<a href="./LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square"></a>
<img alt="node" src="https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square&logo=node.js">
<img alt="typescript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript">

**[安装](#安装)** &nbsp;·&nbsp; **[快速开始](#快速开始)** &nbsp;·&nbsp; **[Web UI](#web-ui)** &nbsp;·&nbsp; **[文档](docs/)** &nbsp;·&nbsp; [English](README.md) · **简体中文**

<br>

<img src="assets/images/ohbaby-web.png" alt="ohbaby Web UI" width="900">

</div>

## 主要功能

- **多协议接入**：支持 `openai-compatible`、`openai-responses` 和 `anthropic` 三种协议，主流厂商 API 或本地跑的模型都能接。
- 桌面版、[Ink](https://github.com/vadimdemedes/ink) 终端界面和本地 Web 界面共用这台电脑上的会话记录。在桌面版或 Web 界面中，还可以通过 SSH 打开远端项目。
- **内置工具**：包含文件读写、代码检索、Shell 命令执行、联网搜索和待办列表。
- **权限控制**。Agent 可以读取同一设备上当前账号有权读取的普通文件。工作区决定默认目录和可直接修改普通文件的范围。用 `/permission` 选择本会话如何[审批工作区外写入、敏感访问和脚本执行](docs/releases/v0.1.27.md#workspace-permissions)。
- **MCP 与 skills**：可以连接 [MCP](https://modelcontextprotocol.io) server 引入外部工具，本地配好的 skill 会注册成 `/` 斜杠命令。
- **子 Agent**：遇到耗时的代码搜索或多步任务，可以拆给独立的子 Agent 去跑。

## 安装

**从 v0.1.24 升级时，请先备份数据。** 首次启动 v0.1.27 时，ohbaby 会升级三种界面共用的数据库。升级后，v0.1.24 无法再打开它。详见[升级说明](https://github.com/diverHansun/ohbaby-agent/releases/tag/v0.1.25)。

### 桌面版

| 平台 | 桌面版下载 |
| --- | --- |
| macOS（Apple 芯片） | [DMG](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-mac-arm64.dmg) · [ZIP](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-mac-arm64.zip) |
| Windows x64 | [EXE](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-win-x64.exe) |
| Linux（Ubuntu） | [x64 DEB](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-linux-amd64.deb) · [ARM64 DEB](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-linux-arm64.deb) |

桌面版自带运行环境，可以单独使用。安装 App 不会安装终端命令或修改 PATH。如果你用的是 v0.1.25，请手动下载安装 v0.1.27。macOS 安装包未经 Apple 公证，Windows 安装包没有发布者签名。系统可能会提示风险或阻止启动，打开前请核对发布页的校验值。

从 v0.1.26 起，桌面版和 Web 可以同时打开，共用本机后台。需要 Web 时请单独安装 CLI，再运行 `ohbaby serve`。默认 TUI 独立运行。多个窗口可以查看同一会话，发起任务的窗口负责操作，其他窗口可以先写草稿。

在 **Settings → About** 检查更新，或点击侧栏的新版提示。从 0.1.28 起，App 可以同时更新官方脚本安装的 CLI。CLI 也需支持这项功能，并与 App 共用数据目录。准备失败时可重试或仅更新 App。npm 全局安装的 CLI 只提示。下载期间关闭更新窗口会继续下载，稍后点击 **Restart to update** 即可安装。请先等任务结束并关闭内置终端。共享后台时会先请你确认断开连接。升级只重启 App，需要 Web 时请重新运行 `ohbaby serve`。

### 终端和 Web 界面

以下三种安装方式任选一种，都会装好终端和 Web 界面。

**macOS 和 Linux**

```sh
curl -fsSL https://cdn.jsdelivr.net/npm/ohbaby-cli/install.sh | sh
```

**Windows（PowerShell）**

```powershell
irm https://cdn.jsdelivr.net/npm/ohbaby-cli/install.ps1 | iex
```

安装脚本会自动拉取独立的 Node.js 运行时，不需要提前安装 Node。

**npm**（需要 **Node.js 24** 及以上版本）

```bash
npm install -g ohbaby-cli
```

装好后直接用 `ohbaby` 命令启动，后续可用 `ohbaby update` 更新、`ohbaby uninstall` 卸载。

`ohbaby update` 更新 CLI、TUI 和 Web，桌面版请在 App 内更新。若上次服务已退出但未能确认清理结果，请先检查遗留任务。手动升级时可以确认风险后继续。如果本次停服清理异常，安装会中止。App 会保留下载，重试并确认风险后只更新 App。CLI 升级后如需继续使用 Web，请重新运行 `ohbaby serve`。

## 快速开始

在项目目录下运行：

```bash
ohbaby
```

1. 输入 `/connect`，填好 provider、base URL 和模型名称后保存。
2. 直接输入你的需求开始对话，也可以在命令行用 `ohbaby run "..."` 单次执行。

<p align="center">
  <img src="assets/images/dashboard.png" alt="ohbaby 终端界面" width="760">
</p>

<details>
<summary><b>/connect 字段说明与命令行参数</b></summary>

<br>

| 字段 | 说明 |
| --- | --- |
| Provider | `openai`、`anthropic`、`zhipu` 等 |
| Base URL | SDK 的 base URL，不要带 `/chat/completions` 后缀 |
| API key env | 可选。存放 API Key 的环境变量名，如 `OPENAI_API_KEY` |
| API key value | 可选。连接 LM Studio 这类免鉴权的本地服务时可留空 |
| Model name | 服务商提供的模型 ID，如 `gpt-6.2-sol`、`claude-opus-5-5`、`glm-5.3` |
| Context window / Max output tokens | 可选 |

在面板里填写的 API Key 会保存到 `~/.ohbaby/.env`。

不想打开面板的话，也可以直接带参数执行 `/connect`。参数模式只从环境变量读取密钥，不支持把明文 Key 直接写在命令里：

```bash
/connect --provider openai --base-url https://api.openai.com/v1 --model gpt-6.2-sol --api-key-env OPENAI_API_KEY --interface-provider openai-responses
```

`--interface-provider` 可选 `openai-compatible`、`openai-responses` 或 `anthropic`。不传时会按 URL 自动判断，OpenAI 官方地址默认走 Chat Completions。

</details>

## Web UI

在项目目录下执行：

```bash
ohbaby serve
```

从 v0.1.26 起，第一个命令启动或复用后台，保持前台运行，默认打开一次浏览器。用 `--no-open` 可以跳过这一步。重复执行只显示服务地址。关闭浏览器不会停止服务。按 Ctrl+C 会关闭 Web 和远程 TUI 的接入，已打开的 App 和正在运行的任务继续工作。要停止整个后台，请用 `ohbaby serve stop`。

在 Windows 和 Linux 上，关闭主窗口会请求退出。macOS 上，关窗或按 ⌘W 会隐藏窗口，按 ⌘Q 才退出。如果前台 `ohbaby serve` 仍在运行，退出 App 会保留后台工作，未发送草稿中的终端标签会丢失。否则，App 会在中断工作或关闭终端前请你确认。

```bash
ohbaby serve status  # 查看 daemon 状态和地址
ohbaby serve stop    # 停止 daemon
```

<details>
<summary><b>端口说明</b></summary>

<br>

默认使用 `4096` 端口。如果该端口已被占用，ohbaby 会自动换一个空闲端口并打印实际地址。显式传入 `--port` 时不做自动切换，`ohbaby serve --port 4096` 遇到端口占用会直接报错退出。

</details>

## 配置

<details>
<summary><b>联网搜索</b></summary>

<br>

内置联网搜索用的是 [Tavily](https://app.tavily.com)。申请免费 API Key 后，可以在终端输入 `/connect-search` 粘贴保存，也可以在 Web 界面的 Settings → Web search 中填写，Key 会以 `TAVILY_API_KEY` 写入 `~/.ohbaby/.env`。

也可以直接写进 `~/.ohbaby/.env`（全局）或 `<你的项目>/.env`（项目）：

```dotenv
TAVILY_API_KEY=tvly-...
```

读取优先级：Shell 环境变量 > 项目 `.env` > 全局 `.env`。

如果想换其他搜索服务，可以通过 MCP 或 skill 接入。

</details>

<details>
<summary><b>MCP 与 skills</b></summary>

<br>

MCP server 配置文件放在全局的 `~/.ohbaby/mcp/settings.json` 或项目的 `.ohbaby/mcp/settings.json`。Skills 会从 `.ohbaby/skills/` 以及兼容的 `.claude/skills/`、`.agents/skills/` 目录加载，加载后直接通过 `/` 斜杠命令调用。可以用 `/mcps` 查看连接状态，用 `/skills` 查看已加载的列表。模型可以用 `find_skills` 搜索当前会话可调用的技能，再用 `skill(name)` 加载正文。

</details>

<details>
<summary><b>说明文件</b></summary>

<br>

ohbaby 会读取 `~/.ohbaby/` 和项目根目录下的 `AGENTS.md` 与 `CLAUDE.md`。主代理和子代理通过低优先级提醒收到文件指令，项目规则优先于全局规则。修改会在下一次模型请求时生效。

</details>

<details>
<summary><b>配置与数据目录</b></summary>

<br>

配置文件统一放在 `~/.ohbaby`（Windows 上为 `%USERPROFILE%\.ohbaby`），包含模型、密钥、MCP、skills、子 Agent、工具设置和 daemon 状态。想换位置可以把 `OHBABY_HOME` 设为绝对路径。项目级配置放在 `<project>/.ohbaby`。

会话等运行数据存放在系统数据目录：

- Linux：`${XDG_DATA_HOME:-~/.local/share}/ohbaby`
- macOS：`~/Library/Application Support/ohbaby`
- Windows：`%LOCALAPPDATA%\ohbaby`

</details>

## 开发

```bash
git clone https://github.com/diverHansun/ohbaby-agent.git
cd ohbaby-agent
pnpm install
pnpm build
pnpm exec:prepare  # 从源码运行并使用 SSH 工作区时执行
pnpm start       # 运行构建后的 CLI
pnpm test        # 运行测试
pnpm preflight   # format + lint + typecheck + test + build
```

| 包 / 目录 | 说明 |
| --- | --- |
| `packages/ohbaby-cli` | 终端 TUI 与 CLI 入口，提供 `ohbaby` 命令并内置打包后的 Web 静态资源 |
| `apps/ohbaby-web` | `ohbaby serve` 托管的浏览器前端界面 |
| `apps/ohbaby-desktop` | 基于 Electron 的桌面版，内置本地服务和侧栏浏览器 |
| `packages/ohbaby-exec` | 用 Rust 编写的执行器，负责 SSH 远端的文件读写、搜索和命令执行 |
| `packages/ohbaby-agent` | 核心运行时：Agent 循环、工具、会话、权限策略、MCP、skills、子 Agent |
| `packages/ohbaby-llm` | 多协议 LLM 客户端与流式解析 |
| `packages/ohbaby-server` | 本地 daemon 服务端与客户端通信层 |
| `packages/ohbaby-sdk` | 运行时与各端界面共用的 TypeScript 类型和 RPC 契约 |

各模块的设计文档见 [`docs/`](docs/)。

## 许可证

[MIT](./LICENSE)
