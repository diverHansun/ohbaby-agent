# 03 · 五个项目如何执行工具和限制进程

以下路径相对本地 `code-cli/`。版本号用于复查源码。具体方案见 [02](02-optimization-plan-and-change-scope.md)。

## 本机执行与评测分开看

以下结论来自 2026-12-16 的本地源码，未运行各项目的隔离后端。重点看普通会话里一条 Shell 命令如何启动，再单独看评测入口。仓库包含 Dockerfile，不能说明用户执行一条命令就要启动容器。

| 项目和本地提交 | 核实的执行路径 | ohbaby 借鉴什么 |
| --- | --- | --- |
| Pi `e5f16d57a3` | coding-agent 的 Bash 默认使用本机 Shell，可替换执行操作。另有独立评测程序使用 Docker | 工具保留统一入口，本机用户无需为运行命令准备容器 |
| OpenCode `6eb077c8f8` | Shell 工具收集权限请求，确认工作目录，交给目标环境。本机分支启动子进程 | 审批针对具体操作，进程交给选定环境启动 |
| DeepSeek Harness `bb6cdc3826` | 未覆盖配置的新 CLI 会话默认 `workspace-write + ask`。本机按平台选择系统隔离，SSH 在远端请求限制 | 分开表达审批和运行限制，说明实际生效程度 |
| Codex `8b7448bd14` | 按策略和平台选用系统沙箱，本机的这条路径无需 Docker | 区分用户授权与进程能否执行 |
| mini-swe-agent `04d809ceab` | 交互入口默认本机，SWE-bench 入口默认 Docker，均可通过配置选择环境 | 需要为评测准备独立环境时再引入容器管理 |

**2B 采用的做法**　沿用 Pi 和 OpenCode 的本机执行思路。借鉴 DeepSeek Harness 和 Codex 对审批与隔离的区分，本轮只报告现有的本机能力。代码能核实命令的目标，不代表能限制脚本启动后的每次文件访问。

## 本机 Shell 与评测的源码依据

- Pi 的 `pi/packages/coding-agent/src/core/tools/bash.ts:292` 选择默认本机操作，第 134 行调用 `spawn`。另一条执行路径 `pi/packages/durable/src/env/node.ts:857` 也在目标环境里启动进程。评测入口 `pi/packages/evals/src/cli.ts:134` 创建 Docker 上下文，`pi/packages/evals/src/docker.ts:45` 构建镜像。
- OpenCode 的 `opencode/packages/core/src/tool/plugin/shell.ts:460–478` 按目标生成权限请求并调用 `permission.assert`。`opencode/packages/core/src/shell.ts:1162–1175` 在本机分支通过目标环境启动 Shell。这里的结论只覆盖本机分支。
- mini-swe-agent 的 `mini-swe-agent/src/minisweagent/run/mini.py:100` 默认选择 `local`，同目录的 `benchmarks/swebench.py:81` 默认选择 `docker`。同一个项目根据任务选择不同的环境。

## DeepSeek Harness 如何限制进程

在 `deepseek-harness/packages/bundle/base/cordis.patch.yml:256–295` 中，CLI 分别配置沙箱模式和审批方式。`packages/shell/bash-sandbox/src/index.ts:89–104` 在完全访问模式直接运行，受限模式先请求进程隔离。

`packages/sandbox/sandbox-local/src/index.ts:175–202` 列出各平台可用的实现。Linux 优先用 bwrap，再尝试 Landlock，macOS 用 Seatbelt，Windows 使用 ACL 和受限令牌。实际支持程度取决于后端。`packages/ssh/sandbox-ssh/src/index.ts:10–20` 把请求交给目标机器处理。仅靠控制端的路径检查无法提供这种限制。

## Pi 把文件系统和工作目录分开标识

本地版本 `e5f16d57a`。在 `pi/packages/durable/src/env/index.ts` 中，`FileSystem.id` 表示一套文件命名空间，`cwd` 单独表示工作目录。两个本机工作目录可以看到同一份文件。在 `pi/packages/env/src/remote-env.ts` 中，`RemoteExecutionEnv` 获取目标平台和用户目录后再解析路径。

Pi 还有一个与本次讨论很接近的示例。`pi/packages/durable/test/examples/28-sandbox-per-conversation.ts:48–60` 给每个会话创建临时目录，每次工具调用都查会话记录，再用该目录构造 `NodeExecutionEnv`。`pi/packages/durable/src/env/node.ts:655–658` 明确让这些本机环境共享文件系统标识。这个示例演示如何选择当前目录，不提供进程隔离，也不代表 Pi 默认给每个会话创建目录。

ohbaby 可以借鉴按次取环境的做法。会话提供最新的已选目录，主工作区作为默认起点，调用可明确指定附加工作区。Sandbox 只核对本次操作的实际目标。已排队的写入按原目标复核，不能因目录移除而重新选择主工作区。

这解释了为什么不能简单拿工作区编号做文件锁的前缀。例如 `/repo` 和 `/repo/src` 都能访问 `/repo/src/a.ts`，两边写入应当互斥。在两台机器上，恰好相同的路径通常代表两个文件。

2B 借用这一区分，沿用 ohbaby 现有文件查询、资源锁和版本记录。本轮用模拟环境验证，不引入 Pi 的执行器或通信协议。

## Codex 分别处理审批和运行限制

本地版本 `8b7448bd14`。在 `codex/codex-rs/core/src/tools/orchestrator.rs` 中，工具编排会读取文件系统沙箱策略，计算 `exec_approval_requirement`，再为执行选择沙箱配置。审批需求和实际执行限制分别表达。

`codex/codex-rs/sandboxing/src/manager.rs:51–65` 按平台选择 macOS Seatbelt、Linux 沙箱或启用时的 Windows 受限令牌。这里列出支持的后端，具体调用是否启用还取决于配置。

ohbaby 可以沿用这种分工。举例来说，即使 Permission 已准许写入，目标目录在复查时发生变化，Sandbox 仍须停止使用旧的批准结果。当前本机后端没有系统级隔离，本轮也不引入 Codex 的沙箱升级或重试流程。
