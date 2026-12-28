<div align="center">

<img src="https://raw.githubusercontent.com/diverHansun/ohbaby-agent/v0.1.25/assets/images/lychee-logo.png" alt="ohbaby-agent" width="120">

# ohbaby-agent

### An open-source AI coding agent for the terminal and browser

Use your own model API and connect MCP servers or skills.

<a href="https://github.com/diverHansun/ohbaby-agent/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/diverHansun/ohbaby-agent/ci.yml?style=flat-square&label=CI&logo=github"></a>
<a href="https://www.npmjs.com/package/ohbaby-cli"><img alt="npm" src="https://img.shields.io/npm/v/ohbaby-cli?style=flat-square&color=cb3837&logo=npm"></a>
<a href="https://github.com/diverHansun/ohbaby-agent/blob/v0.1.25/LICENSE"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square"></a>
<img alt="node" src="https://img.shields.io/badge/node-%3E%3D24-339933?style=flat-square&logo=node.js">
<img alt="typescript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript">

**[Install](#install)** &nbsp;·&nbsp; **[Quick start](#quick-start)** &nbsp;·&nbsp; **[Web UI](#web-ui)** &nbsp;·&nbsp; **[Docs](https://github.com/diverHansun/ohbaby-agent/tree/v0.1.25/docs)** &nbsp;·&nbsp; **English** · [简体中文](https://github.com/diverHansun/ohbaby-agent/blob/v0.1.25/README.zh.md)

<br>

<img src="https://raw.githubusercontent.com/diverHansun/ohbaby-agent/v0.1.25/assets/images/ohbaby-web.png" alt="The ohbaby web UI: the agent adds a --units flag to a small CLI, then reports what it changed and how it verified it" width="900">

</div>

## Highlights

- **Any model**: OpenAI, Anthropic, Zhipu, DeepSeek, Qwen/DashScope, or any OpenAI-compatible endpoint, local ones included.
- Run `ohbaby` in the terminal or `ohbaby serve` in your browser. The [desktop app](https://github.com/diverHansun/ohbaby-agent/releases/tag/v0.1.25) shares the same local session history.
- **Built-in tools**: read and edit files, run shell commands, search the web, and keep a todo list.
- **Permissions**: risky actions wait for your approval; switch to Full access with `/permission` when you trust the task.
- **MCP and skills**: connect [MCP](https://modelcontextprotocol.io) servers, and add skills that show up as slash commands.
- **Subagents**: hand larger, multi-step work to focused subagents.

## Install

**Upgrading from v0.1.24?** Back up your data before opening v0.1.25. The older version cannot read the upgraded database. See the [upgrade notes and desktop downloads](https://github.com/diverHansun/ohbaby-agent/releases/tag/v0.1.25).

Each method below installs the terminal and web interfaces. Compatible versions of the desktop app and `ohbaby serve` share one local service.

**macOS and Linux**

```sh
curl -fsSL https://cdn.jsdelivr.net/npm/ohbaby-cli/install.sh | sh
```

**Windows (PowerShell)**

```powershell
irm https://cdn.jsdelivr.net/npm/ohbaby-cli/install.ps1 | iex
```

The scripts bring their own Node.js, so you don't need to install it first.

**npm** (requires **Node.js 24** or later)

```bash
npm install -g ohbaby-cli
```

This installs the `ohbaby` command. Run `ohbaby update` to update the CLI, bundled web UI and service. Update the desktop app from **Settings → About**. Run `ohbaby uninstall` to remove the CLI.

Finish active work and close built-in terminals before updating. If a previous shutdown couldn't be verified, check your tasks and run `ohbaby update` without `-y` to review the warning. If this update stops the service but can't confirm cleanup, it cancels the installation. Once you've checked the service, run the command again. To restore web access, run `ohbaby serve` from the original directory with the same options.

## Quick start

```bash
ohbaby
```

1. Type `/connect`, fill in the provider, base URL and model name, and save.
2. Describe what you want done. That's it.

<p align="center">
  <img src="https://raw.githubusercontent.com/diverHansun/ohbaby-agent/v0.1.25/assets/images/dashboard.png" alt="The ohbaby terminal UI with the slash-command menu open" width="760">
</p>

<details>
<summary><b>/connect fields and argument mode</b></summary>

<br>

| Field | Description |
| --- | --- |
| Provider | `openai`, `anthropic`, `zhipu`, … |
| Base URL | The SDK base URL, without a `/chat/completions` suffix |
| API key env | Optional. The environment variable that holds the key, such as `OPENAI_API_KEY` |
| API key value | Optional. Leave it blank for keyless local endpoints such as LM Studio |
| Model name | Such as `gpt-5.5`, `claude-sonnet-4-5`, `glm-5.1`, or your provider's model id |
| Context window / Max output tokens | Optional |

Keys you enter here are saved to `~/.ohbaby/.env`.

Argument mode skips the panel. It reads the key from an environment variable and never takes it inline:

```bash
/connect --provider openai --base-url https://api.openai.com/v1 --model gpt-5.5 --api-key-env OPENAI_API_KEY --interface-provider openai-responses
```

`--interface-provider` takes `openai-compatible`, `openai-responses` or `anthropic`. Leave it out and ohbaby infers it from the URL; OpenAI URLs default to Chat Completions.

</details>

## Web UI

Run this from your project root:

```bash
ohbaby serve
```

It starts or reuses the local service and opens the URL it prints, usually `http://127.0.0.1:4096`. If startup times out after 45 seconds, run the command again. The service may still be starting.

If ohbaby can't verify the previous service, even `serve stop` and uninstall will leave it alone. Save your work and quit the original app or press Ctrl+C in the terminal running `ohbaby serve`. This disconnects web and remote TUI clients. Then retry. If you can't find the original process, save your work and restart your computer. If the problem persists, note the process ID and log location. Keep the startup files private and leave them in place.

```bash
ohbaby serve status  # show the daemon status and URL
ohbaby serve stop    # stop the daemon
```

<details>
<summary><b>Ports</b></summary>

<br>

Port `4096` is the default. If it's taken, ohbaby picks a free port and prints the URL. An explicit `--port` is strict: `ohbaby serve --port 4096` fails if that port is in use.

</details>

## Configuration

<details>
<summary><b>Web search</b></summary>

<br>

Built-in search uses Tavily. Get a free API key from [Tavily](https://app.tavily.com), then type `/connect-search` and paste the key, or add it under Settings → Web search in the web UI. ohbaby saves it as `TAVILY_API_KEY` in `~/.ohbaby/.env`.

You can also put the key in `~/.ohbaby/.env` (global) or `<your-project>/.env` (project):

```dotenv
TAVILY_API_KEY=tvly-...
```

Shell environment variables win over the project `.env`, which wins over the global one.

To use another search service, add it as an MCP server or a skill.

</details>

<details>
<summary><b>MCP and skills</b></summary>

<br>

Configure MCP servers globally or per project under `.ohbaby/mcp/`. Skills are found in ohbaby-compatible skill directories and show up as slash commands. Use `/mcps` to see connected servers and `/skills` to list skills.

</details>

<details>
<summary><b>Instruction files</b></summary>

<br>

ohbaby reads both `AGENTS.md` and `CLAUDE.md` from `~/.ohbaby/` and the project root. The main agent and subagents receive the same file instructions in a low-priority reminder. Project rules take precedence over global rules. Edits take effect on the next model request.

</details>

<details>
<summary><b>Config and data locations</b></summary>

<br>

Configuration lives in `~/.ohbaby` (`%USERPROFILE%\.ohbaby` on Windows): models, keys, MCP, skills, agents, tools and daemon state. Set `OHBABY_HOME` to an absolute path to move all of it. Project configuration lives in `<project>/.ohbaby`.

Runtime data lives in the platform data directory:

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
pnpm start       # run the built CLI
pnpm test        # run tests
pnpm preflight   # format + lint + typecheck + test + build
```

| Package | What it is |
| --- | --- |
| `ohbaby-cli` | The terminal UI and bundled web UI; installs the `ohbaby` command |
| `ohbaby-agent` | The runtime: adapters, tools, sessions, policy, MCP, skills |
| `ohbaby-exec` | Rust executable for file operations, search, and shell commands on SSH hosts |
| `ohbaby-llm` | Provider-neutral LLM clients, streaming and configuration |
| `ohbaby-server` | The local server and remote client transport |
| `ohbaby-sdk` | Stable TypeScript contracts shared by the runtime and its interfaces |

Design notes and module docs live in [`docs/`](https://github.com/diverHansun/ohbaby-agent/tree/v0.1.25/docs).

## License

[MIT](https://github.com/diverHansun/ohbaby-agent/blob/v0.1.25/LICENSE)
