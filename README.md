<div align="center">

<img src="assets/images/lychee-logo.png" alt="ohbaby-agent" width="120">

# ohbaby-agent

<p>An open-source AI coding agent for the desktop, terminal, and browser.<br>Use your own model API, and plug in MCP servers or skills when you need more tools.</p>

<a href="https://github.com/diverHansun/ohbaby-agent/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/diverHansun/ohbaby-agent/ci.yml?style=flat-square&label=CI&logo=github"></a>
<a href="https://www.npmjs.com/package/ohbaby-cli"><img alt="npm" src="https://img.shields.io/npm/v/ohbaby-cli?style=flat-square&color=cb3837&logo=npm"></a>
<a href="./LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square"></a>
<img alt="node" src="https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square&logo=node.js">
<img alt="typescript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript">

**[Install](#install)** &nbsp;·&nbsp; **[Quick start](#quick-start)** &nbsp;·&nbsp; **[Web UI](#web-ui)** &nbsp;·&nbsp; **[Docs](docs/)** &nbsp;·&nbsp; **English** · [简体中文](README.zh.md)

<br>

<img src="assets/images/ohbaby-web.png" alt="ohbaby web UI" width="900">

</div>

## Features

- **Multi-protocol model support**: speaks `openai-compatible`, `openai-responses`, and `anthropic`, so it works with major API providers as well as local model servers.
- The **desktop app**, [Ink](https://github.com/vadimdemedes/ink) terminal UI, and local web UI share your sessions on the same computer. In the app or web UI, choose an SSH host to work on a remote project.
- **Built-in tools**: file read/edit, code search, shell execution, web search, and a todo list.
- **Permissions**. Agents can read ordinary files the account can access across the same device. Selected workspaces set the starting directory and where ordinary edits can run without approval. Use `/permission` to [choose how this chat handles other writes, sensitive files and scripts](docs/releases/v0.1.27.md#workspace-permissions).
- **MCP and skills**: connect [MCP](https://modelcontextprotocol.io) servers for external tools, and load skills as `/` slash commands.
- **Subagents**: hand off multi-step searches or subtasks to separate subagents.

## Install

**Upgrading from v0.1.24?** Back up your data before opening v0.1.27 in any interface. The older version cannot read the upgraded database. See the [upgrade notes](https://github.com/diverHansun/ohbaby-agent/releases/tag/v0.1.25).

### Desktop app

| Platform | Desktop download |
| --- | --- |
| macOS (Apple silicon) | [DMG](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-mac-arm64.dmg) · [ZIP](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-mac-arm64.zip) |
| Windows x64 | [EXE](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-win-x64.exe) |
| Linux (Ubuntu) | [x64 DEB](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-linux-amd64.deb) · [ARM64 DEB](https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.27/ohbaby-0.1.27-linux-arm64.deb) |

The desktop app includes its own runtime. It leaves your PATH alone and does not install the CLI. If you use v0.1.25, download and install v0.1.27 manually. The macOS app is not notarized and the Windows installer is unsigned. Your OS may warn you or block launch. Check the file against the release checksums before opening it.

Starting with v0.1.26, the app and web UI can share one local service. Install the CLI separately and run `ohbaby serve` to open the web UI. The default TUI runs independently. While one window is running a task, other windows can read the conversation and draft the next message.

Check **Settings → About** or use the sidebar update notice. Starting with 0.1.28, the app can also prepare an older CLI installed by the official script if the CLI supports this feature and shares the same data directory. You can retry the CLI download or update only the app. For global npm installs, the app only shows a reminder. Closing the update window during download lets you choose **Restart to update** later. Finish active tasks and close built-in terminals first. If the service is shared, the app asks before disconnecting other clients. Only the app restarts. Run `ohbaby serve` again to reopen web access.

### Terminal and web UI

Choose one of the following methods. Each installs both interfaces.

**macOS and Linux**

```sh
curl -fsSL https://cdn.jsdelivr.net/npm/ohbaby-cli/install.sh | sh
```

**Windows (PowerShell)**

```powershell
irm https://cdn.jsdelivr.net/npm/ohbaby-cli/install.ps1 | iex
```

The install script sets up its own Node.js runtime, so you don't need Node installed ahead of time.

**npm** (requires **Node.js 24** or later)

```bash
npm install -g ohbaby-cli
```

Once installed, the CLI is available as `ohbaby`. Use `ohbaby update` to upgrade and `ohbaby uninstall` to remove it.

`ohbaby update` updates the CLI, TUI and web UI. Update the desktop app from within the app. If the previous service exited without confirming cleanup, check for leftover tasks before accepting the warning during a manual update. If cleanup fails during this update, installation stops. The app keeps the download. Retrying and accepting the warning updates only the app. Run `ohbaby serve` again to resume web access after a CLI upgrade.

## Quick start

Start `ohbaby` in your project directory:

```bash
ohbaby
```

1. Run `/connect`, fill in your provider, base URL, and model name, then save.
2. Enter your task in the prompt, or run a one-off prompt from the shell with `ohbaby run "..."`.

<p align="center">
  <img src="assets/images/dashboard.png" alt="ohbaby terminal UI" width="760">
</p>

<details>
<summary><b>/connect fields and CLI flags</b></summary>

<br>

| Field | Description |
| --- | --- |
| Provider | `openai`, `anthropic`, `zhipu`, etc. |
| Base URL | SDK base URL without the `/chat/completions` suffix |
| API key env | Optional. Environment variable that holds the key, e.g. `OPENAI_API_KEY` |
| API key value | Optional. Leave empty for local endpoints without auth (such as LM Studio) |
| Model name | Model ID from your provider, e.g. `gpt-6.2-sol`, `claude-opus-5-5`, `glm-5.3` |
| Context window / Max output tokens | Optional |

API keys entered in the panel are saved to `~/.ohbaby/.env`.

You can also skip the panel and pass flags directly to `/connect`. In flag mode, the key is read from an environment variable rather than passed inline:

```bash
/connect --provider openai --base-url https://api.openai.com/v1 --model gpt-6.2-sol --api-key-env OPENAI_API_KEY --interface-provider openai-responses
```

`--interface-provider` accepts `openai-compatible`, `openai-responses`, or `anthropic`. When omitted, ohbaby infers it from the URL (OpenAI URLs default to Chat Completions).

</details>

## Web UI

From your project directory, run:

```bash
ohbaby serve
```

From v0.1.26, the first command starts or reuses the daemon, stays in the foreground and opens the browser once. Use `--no-open` to skip the browser. Repeating the command prints the address and exits. Closing the browser leaves the service running. Ctrl+C closes access for web and remote TUI clients while keeping the desktop app and active tasks running. Use `ohbaby serve stop` to stop the entire service.

On Windows and Linux, close the main window to quit. On macOS, closing the window or pressing ⌘W hides it. Press ⌘Q to quit. If a foreground `ohbaby serve` is connected, quitting the app leaves work running, but you lose terminal tabs in unsent drafts. Otherwise, the app asks before interrupting work or closing terminals.

```bash
ohbaby serve status  # check daemon status and URL
ohbaby serve stop    # stop the daemon
```

<details>
<summary><b>Ports</b></summary>

<br>

`ohbaby serve` uses port `4096` by default. If `4096` is already in use, it picks a free port and prints the actual URL. Passing `--port` explicitly disables fallback, so `ohbaby serve --port 4096` exits with an error if that port is busy.

</details>

## Configuration

<details>
<summary><b>Web search</b></summary>

<br>

Built-in web search uses [Tavily](https://app.tavily.com). Get a free API key, then run `/connect-search` in the TUI or paste it under Settings → Web search in the web UI. ohbaby saves it as `TAVILY_API_KEY` in `~/.ohbaby/.env`.

You can also set it manually in `~/.ohbaby/.env` (global) or `<your-project>/.env` (project):

```dotenv
TAVILY_API_KEY=tvly-...
```

Precedence: shell environment variables > project `.env` > global `.env`.

If you want to use a different search provider, connect it through MCP or a skill.

</details>

<details>
<summary><b>MCP and skills</b></summary>

<br>

MCP servers are configured in `~/.ohbaby/mcp/settings.json` (global) or `<project>/.ohbaby/mcp/settings.json` (project). Skills are loaded from `.ohbaby/skills/` as well as compatible `.claude/skills/` and `.agents/skills/` directories, and register as `/` slash commands. Run `/mcps` to check server status and `/skills` to list loaded skills. The model can search installed skills with `find_skills` and load a matching skill with `skill(name)`.

</details>

<details>
<summary><b>Instruction files</b></summary>

<br>

ohbaby reads both `AGENTS.md` and `CLAUDE.md` from `~/.ohbaby/` and the project root. The main agent and subagents receive the same file instructions in a low-priority reminder. Project rules take precedence over global rules. Edits take effect on the next model request.

</details>

<details>
<summary><b>Config and data locations</b></summary>

<br>

Configuration is stored in `~/.ohbaby` (`%USERPROFILE%\.ohbaby` on Windows), including models, keys, MCP, skills, subagents, tool settings, and daemon state. Set `OHBABY_HOME` to an absolute path to relocate it. Project-level configuration lives in `<project>/.ohbaby`.

Runtime data (such as sessions and SQLite storage) lives in the platform data directory:

- Linux: `${XDG_DATA_HOME:-~/.local/share}/ohbaby`
- macOS: `~/Library/Application Support/ohbaby`
- Windows: `%LOCALAPPDATA%\ohbaby`

</details>

## Development

```bash
git clone https://github.com/diverHansun/ohbaby-agent.git
cd ohbaby-agent
pnpm install
pnpm build
pnpm exec:prepare  # for SSH workspaces when running from source
pnpm start       # run the built CLI
pnpm test        # run tests
pnpm preflight   # format + lint + typecheck + test + build
```

| Package | Description |
| --- | --- |
| `packages/ohbaby-cli` | Terminal UI and CLI entry point (`ohbaby`), bundling the built web assets |
| `apps/ohbaby-web` | Browser frontend served by `ohbaby serve` |
| `apps/ohbaby-desktop` | Electron app with a local server and a browser panel |
| `packages/ohbaby-exec` | Rust executable for file operations, search, and shell commands on SSH hosts |
| `packages/ohbaby-agent` | Core runtime: agent loop, tools, sessions, permissions, MCP, skills, subagents |
| `packages/ohbaby-llm` | Multi-protocol LLM clients and streaming |
| `packages/ohbaby-server` | Local daemon server and client transport |
| `packages/ohbaby-sdk` | Shared TypeScript types and RPC contracts across runtime and UIs |

Architecture notes and module docs are in [`docs/`](docs/).

## License

[MIT](./LICENSE)
