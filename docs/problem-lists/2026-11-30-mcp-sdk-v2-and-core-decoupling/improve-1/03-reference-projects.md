# 3. 优秀项目借鉴

> 调研范围：上级目录 `/Users/hansun025/Projects/code-cli/` 下的主流 AI Coding Agent 项目（2026-11-30 实地勘测源码）。

---

## 3.1 借鉴来源

| 项目 | 本地路径 | 调研范围 |
| --- | --- | --- |
| `opencode` | `/Users/hansun025/Projects/code-cli/opencode/packages/core/src/mcp/` | SDK v2（`2.4.0`）接入、双纪元 `auto` 协商与兜底、`listChanged`、`cacheMode: "bypass"`、延迟导入边界测试 |
| `ZCode` | `/Users/hansun025/Projects/code-cli/ZCode/apps/zcode-cli/packages/adapters/src/mcp/` | SDK v2（`2.0.0`）接入、双纪元协商超时控制、六边形 Port/Adapter 解耦方式 |
| `deepseek-harness` | `/Users/hansun025/Projects/code-cli/deepseek-harness/packages/mcp/` | SDK v2（`2.2.0`）接入、仅保留 `stdio` + Streamable HTTP、环境变量清洗 |
| `pi` | `/Users/hansun025/Projects/code-cli/pi/packages/mcp/` | 零上层依赖的协议底座接口设计、彻底淘汰旧 SSE、`instructions` 绝不直塞系统提示词 |
| `minimax-code` | `/Users/hansun025/Projects/code-cli/minimax-code/packages/agent-modules/mcp/` | 极薄底层协议包（`@mavis/mcp`）与上层运行时编排解耦的分界线 |
| `kimi-code` | `/Users/hansun025/Projects/code-cli/kimi-code/packages/agent-core-v2/src/mcpCore/` | 包内分层 + 自动化 `check-import-boundaries.mjs` 边界守卫 |
| `claude-code` | `/Users/hansun025/Projects/code-cli/claude-code/src/services/mcp/` 与 `packages/mcp-client/` | 反面样本：半途拆包留下的重复维护；以及 `mcp_instructions_delta` 避开系统提示词缓存失效的思路 |
| `codex` | `/Users/hansun025/Projects/code-cli/codex/codex-rs/codex-mcp/` | 多宿主复用场景下才把协议客户端、连接池、扩展贡献拆成独立 crate 的时机判据 |

---

## 3.2 可借鉴点

| 项目 | 做法 | 为何相关 | `ohbaby-agent` 取舍 |
| --- | --- | --- | --- |
| `opencode`、`ZCode`、`deepseek-harness` | 升级 `@modelcontextprotocol/client` v2，默认使用 `versionNegotiation: { mode: "auto" }`，并处理 SDK 不共享总超时的问题：`ZCode` 外层加 `withTimeout` 并将 `probe.timeoutMs` 限在 `Math.min(5_000, Math.floor(timeout / 2))`；`deepseek-harness` 外层套 `withDeadline` | 实测 SDK `2.4.0` 会给探测和 `initialize` 各发一次完整 `timeout`（总时间超标），且 `firecrawl-mcp@3.42.0` 等主流工具仍走 Legacy Era | **Adopt（采用）**：外层统一总截止时间 `deadline` + `probe.timeoutMs = Math.min(5_000, Math.max(1, Math.floor(timeout / 2)))`，并允许配置可选 `protocol` 覆盖 |
| `opencode` | 在 `auto` 模式下，对 HTTP 遭遇 `RequestTimeout` 以及自定义 stdio 传输遭遇 `ConnectionClosed` / `EraNegotiationFailed` 补一次 `legacy` 回退 | 规避 SDK v2 对 HTTP 静默超时不回退的边界缺陷；但实测 SDK 探测超时与 `initialize` 超时同为 `RequestTimeout`，需加阶段区分；stdio 那段仅对自写传输有用 | **Adapt（适配）**：只采用 HTTP **探测阶段**超时回退（校验消息匹配探测超时且 `remaining > 0`，不误重试 `initialize` 超时）；stdio 走 SDK 原生 `StdioClientTransport`，不写兜底 |
| `opencode` | 通过 `new Client(info, { listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged } } })` 统一监听变更，并在 `listTools` 显式传 `cacheMode: "bypass"`、每次 `callTool` 自传 `toolDefinition` | 一套代码同时兼容 `2026-07-28` 的 `subscriptions/listen` 与旧版通知 | **Adapt（适配）**：`listChanged` 构造项直接采用；缓存模式改用 `"refresh"`，因为 `ohbaby-agent` 不自传 `toolDefinition`，用 `bypass` 会让 `outputSchema` 校验静默失效 |
| `opencode`、`pi`、`deepseek-harness` | 彻底删除废弃的 `SSEClientTransport`，只保留 `stdio` 与 `StreamableHTTPClientTransport` | 清理跨包死代码与废弃告警，减少配置面和回归测试负担 | **Adopt（采用）**：在 Stage 1 全仓移除 `sse` |
| `pi`、`opencode`、`ZCode` | 配置加载时对单个无效/废弃的 MCP 条目做**逐条隔离**（如 `pi/apps/p2/plugins/mcp/config.ts:54` 与 `pi/packages/mcp/src/config.ts:123` 跳过旧 `sse` 条目并记错误，不阻塞同文件其他正常条目） | 避免全局 `settings.json` 里残留一个旧 `sse` 条目（哪怕已禁用或被项目覆盖）导致全部工作区 MCP 一起瘫痪，并避免锁死设置 API | **Adopt（采用）**：在 Stage 1 改为先合并全局与项目原始条目、再逐条校验与单条目失败隔离，`writer.ts` 允许改/删历史旧条目 |
| `kimi-code`、`opencode` | 不急于物理建包，先在包内划出 `mcpCore/` 边界并用自动化测试/脚本强制校验 import 方向 | 符合 KISS 与当前体量，同时保证边界不会随后续提交腐化 | **Adopt（采用）**：在 Stage 3 对 `src/mcp/core/` 加 `core-import-boundary.unit.test.ts` |
| `minimax-code`、`pi` | 底层协议底座只保留 transport、client、连接池、纯错误与纯类型；磁盘配置、工具适配、渐进披露留在上层，经窄接口注入 | 定义了“准拆包”的精确切面，未来一旦需要抽出 `ohbaby-mcp` 可直接平移 | **Adapt（适配）**：结合 `ohbaby-agent` 现有目录，将默认依赖装配放在 `src/mcp/defaults.ts`、经 `src/mcp/index.ts` 导出，以保持调用方零改动 |
| `claude-code`、`pi` | 明确避免把 MCP `instructions` 塞进静态系统提示词（`claude-code` 改用 `<system-reminder>` delta，`pi` 改为按需查询） | 印证了本轮不往静态系统提示词拼 `metadata.instructions` 的判断 | **Adopt（思想采纳）**：本轮不注入 `instructions`，保留 Prompt Cache 与安全边界 |

---

## 3.3 明确不借鉴

| 项目 | 做法 | 不借鉴的原因 |
| --- | --- | --- |
| `claude-code` | 在主仓库仍有 30+ 处全局单例耦合时强行新建 `packages/mcp-client`，结果主流程只引用其中 3 个工具函数 | 典型过度提前拆包，导致双份代码与同步负担；这正是本轮坚持“先在包内剪断 4 处业务依赖与 3 处配置类型引用”的反面教材 |
| `pi` | 放弃官方 MCP SDK，完全手写 JSON-RPC、Streamable HTTP 与 OAuth 客户端 | `pi` 需要极小体积和深度定制的 `PipeTransport`；`ohbaby-agent` 仅需标准客户端能力，自研协议栈反而增加跟进 `2026-07-28` 演进的维护成本 |
| `deepseek-harness` | 把 MCP 拆成 `mcp-client`、`mcp-resources`、`mcp-manager`、`mcp-account` 4 个 Cordis 微内核插件包 | 依赖其全仓库 Cordis DI 架构；照搬进 `ohbaby-agent` 属于严重过度设计 |
| `opencode` | 对 `@modelcontextprotocol/client@2.4.0` 打本地 patch 并在 MCP 层全面接入 Effect 调度与 SEP-3415 事件流 | `ohbaby-agent` 不使用 Effect，也不需要事件流或自定义 SDK patch；保持上游原版依赖最稳 |
| `ZCode` | 自行继承 `StdioClientTransport` 实现跨平台进程树终止与 Windows Job Object，同时保留 `SSEClientTransport` | 进程树治理超出本轮范围；旧 `sse` 已确认彻底清理 |

---

## 3.4 对 02 方案的影响

1. **确定 Stage 1 彻底移除 `sse` 并做逐条隔离**：对标 `opencode`、`pi`、`deepseek-harness` 淘汰旧 `sse`，并吸收 `pi`、`opencode`、`ZCode` 的单条目隔离做法，避免全局一个旧 `sse` 条目拖死所有工作区 MCP 或锁死全局设置 API。
2. **确定 Stage 2 的关键实现细节**：外层单一总截止时间 + `probe.timeoutMs = Math.min(5_000, Math.max(1, Math.floor(timeout / 2)))`（来自 `ZCode` 与 `deepseek-harness`）、仅限 HTTP **探测阶段**超时的 legacy 回退（改造自 `opencode`，排除 `initialize` 超时）、构造项 `listChanged.tools`、`listTools(..., { cacheMode: "refresh" })`（按 `ohbaby-agent` 不自传 `toolDefinition` 调整），以及 `structuredContent?: unknown` + `!== undefined`（对标 `opencode`/`ZCode`/`deepseek-harness`）。
3. **确定 Stage 3 的“包内解耦 + 边界守卫测试”**：吸收 `kimi-code` 与 `minimax-code` 的分层切面，并避开 `claude-code` 过早物理拆包的陷阱。
