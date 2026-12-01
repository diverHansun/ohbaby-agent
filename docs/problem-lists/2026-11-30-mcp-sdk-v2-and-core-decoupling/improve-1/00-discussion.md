# 讨论记录与已确认要点

> 2026-11-30 与用户讨论定稿。正式现状分析、改造方案与验收标准见 01–04。

---

## 1. 背景与动机

1. `ohbaby-agent` 当前依赖的 `@modelcontextprotocol/sdk@1.29.0` 属于官方 v1 维护分支，不支持 MCP `2026-07-28` 正式规范，且落后于近期安全修复版本；官方 v1 的安全维护承诺窗口预计到 2027 年 1 月底前后。
2. 官方 TypeScript SDK 已稳定发布 v2（`@modelcontextprotocol/client@2.4.0` 与 `@modelcontextprotocol/server@2.4.0`），原生支持 `2026-07-28`（Modern Era）及面向存量 `2025-11-25` 及更早服务端（Legacy Era）的双纪元自动协商。
3. 当前 MCP 模块中纯协议层代码不足 1,000 行，且工作区内仅有 `ohbaby-agent` 一个运行时消费者，但 `src/mcp/core/` 内部仍存在 4 处指向 `ohbaby-agent` 业务层的反向依赖和 3 处配置类型引用，尚未达到独立拆包条件。

---

## 2. 已确认：目标与范围

| 决策项 | 结论 |
| --- | --- |
| 拆包策略 | 采用**方案 A**：暂不新建 `packages/ohbaby-mcp`，在 `packages/ohbaby-agent` 内升级 SDK v2，同时对 `src/mcp/core/` 做准拆包级解耦并加导入边界守卫测试。 |
| SDK 版本与包形态 | 生产依赖改为 `@modelcontextprotocol/client@^2.4.0`；测试侧（`devDependencies`）改为 `@modelcontextprotocol/server@^2.4.0`；彻底移除 `@modelcontextprotocol/sdk` v1。 |
| 协议版本兼容 | 支持 `2026-07-28`（Modern Era），同时通过 SDK v2 双纪元自动协商（默认 `auto`）兼容 `2025-11-25` 及更早的 Legacy Era 服务（如 `firecrawl-mcp@3.42.0`、`@playwright/mcp`、`@notionhq/notion-mcp-server` 等）；配置层支持可选 `protocol?: "auto" \| "2026-07-28" \| "legacy"`（默认 `"auto"`），并端到端对齐 `config/mcp`、`ohbaby-sdk` 与 `ohbaby-server` OpenAPI 契约（Web UI 本轮不新增表单项）。 |
| 传输方式收敛 | 删除已废弃的 `sse` 传输方式（移除 `SSEClientTransport`、`McpSseConfigSchema`、`McpSseConfig` 及跨包 `sse` 枚举），仅保留 `stdio` 与 `http` / `http_streamable`。老配置采用**逐条隔离（方案 A）**：合并全局与项目原始条目后再逐条校验，旧 `type: "sse"` 条目若已禁用则归为 `disabled`、若启用则仅该条标 `failed` 并提示文件路径、条目名与「换成服务商提供的 Streamable HTTP 地址（或 `mcp-remote` 桥接）」，不拖死同文件或跨工作区的其他 MCP；全局设置 `writer.ts` 与 API（`GET/PUT/DELETE`）容忍既有旧 `sse` 条目以防锁死（仍拒绝新写入 `sse`），`settings-errors.ts` 保留明确迁移提示不洗成 `"Is not valid"`；Web UI 不新增旧 SSE 表单状态。 |
| `metadata.instructions` | **不注入**到静态系统提示词或上下文提醒中，避免破坏 Prompt Cache 前缀命中、增加上下文负担或引入未审计的外部提示词注入面；`McpClient` 继续读取并保存在元数据对象上。 |
| 渐进披露机制 | 保持现有 `<system-reminder>`（`services/reminder/mcp-catalog.ts`）+ `select_tools` + BM25 检索与历史重建机制不变。 |
| 默认超时 `DEFAULT_MCP_TIMEOUT` | 本轮保持代码默认值 `10_000` ms 不变；全局用户配置（如 `~/.ohbaby/mcp/settings.json` 中的 `firecrawl-mcp`）按需单独配置 `timeout` 与 `trust`。 |
| 工具列表缓存模式 | `listTools` 固定传 `cacheMode: "refresh"`（每次真拉并写回 SDK 缓存），不用 `bypass`。理由：SDK v2 的 `callTool` 依赖缓存里的工具定义做 `outputSchema` 校验和 `Mcp-Param-*` 请求头镜像；`bypass` 不写缓存，会让 v1 现有的输出校验静默失效。`ohbaby-agent` 不像 `opencode` 那样每次自传 `toolDefinition`。 |
| 列表分页 | 删除自写的 `collectPaginated` / `listParams`，工具、资源、Prompt 列表都改为一次不带 `cursor` 的调用，由 SDK v2 自动拉完全部页。理由：升级后第一次调用就拿到全部结果，自写循环成了摆设；而且只有这条路径会写 SDK 缓存，`refresh` 才能生效。代价：服务端来回绕圈时要拉满 64 页才报错，可以接受。 |
| stdio 探测兜底 | 不写。`ohbaby-agent` 使用 SDK 原生 `StdioClientTransport`，SDK 会另起临时进程探测，超时或进程退出都自动判为 legacy；`opencode` 的 stdio 兜底只对自写传输有用。只保留 HTTP 超时回退。测试改为验证“原生传输连接收到探测就退出的老服务能连上”。 |
| stdio 探测进程 | 如实记录：`auto` 模式下每个 stdio 服务每次连接都会多启动一次临时探测进程（新老服务都一样，SDK 原文 “one extra spawn per connect”）。默认仍为 `auto`（第 5 条另议），有启动副作用的服务可配 `protocol: "legacy"` 跳过探测；`settings-global` 测试固定 `legacy`，计数断言不变；用 `prior` 缓存探测结论本轮不做，登记到 02 §2.8。 |
| 默认协议模式 | 默认 `auto`，不跟随 SDK 自身默认的 `legacy`。理由：本轮目标就是适配新协议，默认 `legacy` 等于升级后仍跑老协议；只支持新协议的服务（SDK 已提供 `serveStdio({ legacy: "reject" })`）在 `legacy` 下会连不上；`auto` 的代价只是变慢（stdio 多一个探测进程、HTTP 多一个来回），且每个服务都能配 `protocol: "legacy"` 绕过。不按传输分别设默认值，避免规则变复杂。 |
| 连接总超时与 HTTP 探测回退 | `McpClient.connect()` 全程共用单一总截止时间（`deadline = Date.now() + config.timeout`），外层套统一总超时守卫并在超时时立即关闭清理（避免 SDK v2 对探测与 `initialize` 各自重启计时导致总耗时超过 `config.timeout`）；`auto` 下 `probe.timeoutMs` 取 `Math.min(5_000, Math.max(1, Math.floor(config.timeout / 2)))`（至少留一半给握手）。HTTP 的额外 `legacy` 重试严格限定在**探测阶段超时**（`SdkErrorCode.RequestTimeout` 且消息匹配探测超时，排除 `initialize` 超时、`SdkHttpError` 与网络错误）且 `remaining > 0`，重试前关闭旧连接并新建 `Client` 与 transport，只给剩余时间且受同一外层 `deadline` 约束。 |
| `structuredContent` 结果类型 | 在 Stage 2 中同步放宽 `McpCallToolResult.structuredContent` 为 `unknown`（适配 `2026-07-28` / SEP-2106 允许任意 JSON 值），并将 `integration/tool-adapter.ts` 的真假值判断 `if (result.structuredContent)` 改为 `if (result.structuredContent !== undefined)`，防止丢弃合法的 `0`、`false`、`""`、`null`（下游 `tool-metadata-projection.ts` 已用 `!== undefined`，无需改动）。 |
| Stage 3 解耦范围与提交时机 | Stage 3 在 Stage 1、2 提交并全绿后单独提交（优先单独 PR）；除 4 处业务反向依赖外，3 处 `McpServerConfig` 类型引用改用 core 自己定义的 `McpCoreServerConfig`，由 `defaults.ts` 处的 TypeScript 结构检查兜住字段漂移。 |
| core 管理器类型 | `core/types.ts` 自己定义带来源的配置类型与 `McpCoreManagerOptions<TTool>`；`McpManager` 改为泛型 `McpManager<TTool>`，工具适配函数 `adaptTool` 由外部注入，`defaults.ts` 绑定为 `McpManager<McpTool>`。不采用“把 manager 移出 core”，因为那样连接池和配置管理不在准拆包范围内，9 处调用方也要多改一轮路径。 |
| 轮次划分 | 仅一轮（`improve-1/`），内部按 Stage 推进，不预开 `improve-2/`。 |
| 文档落点 | 议题规划放 `docs/problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/improve-1/`；模块级目标设计新开 `docs/mcp/v2/`；既有 `docs/mcp/` 文档保留 v1 内容并在顶部补充 v2 导航说明。 |
| `02` 关键改动清单 | **不写**（按用户明确要求省略 `02` 中的行号级关键改动清单）。 |

---

## 3. 已确认：边界（不做的事）

| 项 | 归属 |
| --- | --- |
| 独立发布 `packages/ohbaby-mcp` 包 | 后续按需评估（须满足第二个独立运行时消费者或内嵌 MCP Server / OAuth 扩张等条件） |
| 注入 MCP Server `metadata.instructions` | 本轮不做；未来若有刚需，须结合长度上限、安全扫描与按需披露机制另开议题 |
| 调整 `select_tools` 返回结构或 `<mcp_tool_catalog>` 展示上限 | 本轮不做 |
| OAuth 2.1（PKCE / CIMD / 凭证存储与交互授权） | 本轮不做，继续作为独立后续议题 |
| Elicitation（MRTR `input_required` 用户弹窗交互） | 本轮不做 |
| MCP Resource 订阅、事件流（SEP-3415）与 Tasks 扩展 | 本轮不做 |
| `stdio` 进程树清理与 Windows Job Object 替换 | 本轮不做 |

---

## 4. 已确认：与关联议题的关系

- **与 [docs/ohbaby-cli/refactor/package-design.md](../../../ohbaby-cli/refactor/package-design.md)**：符合其阶段 C 原则（只在量级或复用诉求明确时才拆出独立 MCP 包）与 P2 叶子包零 workspace 依赖原则；本次先在 `src/mcp/core/` 内达成同样的依赖纯度。
- **与 [抽出 ohbaby-llm 包](../../2026-10-21-llm-package-extraction/README.md)**：沿用“先在 agent 内剪断反向耦合，再视需要平移为叶子包”的两步节奏，但不强制本轮物理建包。
- **与 [已加载 MCP 工具从历史重建](../../2026-11-09-mcp-loaded-tools-from-history/README.md) 及 [mcp improve-1](../../../mcp/improve-1/README.md)**：完全保留已落地的 `select_tools`、BM25、历史重建与 `<system-reminder>` 前缀缓存契约，不做回归修改。
- **与既有 `docs/mcp/`、`docs/config/mcp/`**：`docs/mcp/` 保留 v1 原文并补充指向 `docs/mcp/v2/` 的导航；`docs/mcp/v2/` 记录本次改造后的目标设计；实施 Stage 1 后需同步清理 `docs/config/mcp/` 中的 `sse` 描述。

---

## 5. 参考项目

本轮参考了上级目录 `code-cli/` 中的 8 个 TypeScript / Rust 项目实现（`opencode`、`ZCode`、`deepseek-harness`、`pi`、`minimax-code`、`kimi-code`、`claude-code`、`codex`），重点吸收了 `opencode` 与 `ZCode` 的 SDK v2 双纪元协商与兜底策略、`opencode`/`pi`/`deepseek-harness` 淘汰旧 SSE 传输的做法，以及 `opencode`/`kimi-code` 的导入边界测试守卫。详细对照与取舍见 [03-reference-projects.md](03-reference-projects.md)。

---

## 6. 用户确认记录

- **2026-11-30**：确认采用方案 A（不拆独立 `ohbaby-mcp` 包，先升级 SDK v2 并解耦 `core`）；确认 SDK 升级至 v2 的同时兼容 v1 协议并删除废弃的 `sse` 传输；确认不注入 `metadata.instructions`；确认文档落点为 `docs/problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/improve-1/` 与 `docs/mcp/v2/`（保留 v1 并在旧文档简要说明 v2）；确认不需要关键改动清单，写完后通过子代理辅助审查。
- **2026-12-01**：复审时对照 `@modelcontextprotocol/client@2.4.0` 源码，确认工具列表缓存模式由 `bypass` 改为 `refresh`，同步修订 01–04 与 `docs/mcp/v2/`。
- **2026-12-01**：确认删除自写分页循环，改由 SDK 拉全部页，同步修订 02、04 与 `docs/mcp/v2/`。
- **2026-12-01**：确认删除 stdio 自定义兜底，只保留 HTTP 超时回退，同步修订 01–04 与 `docs/mcp/v2/`。
- **2026-12-01**：确认改正“只有老服务多一个探测进程”的说法，`settings-global` 测试固定 `legacy`，探测结论缓存登记为后续候选。
- **2026-12-01**：确认默认协议模式为 `auto`，不跟随 SDK 默认 `legacy`，也不按传输分别设默认值。
- **2026-12-01**：确认保留 HTTP 超时回退，补充“新建连接对象、只认 `RequestTimeout`”两条细节与对应测试。
- **2026-12-01**：确认 Stage 3 单独提交，3 处配置类型引用改用 core 自有的 `McpCoreServerConfig`，反向依赖计数改为“4 处业务依赖 + 3 处配置类型引用”。
- **2026-12-01**：子代理独立审查后，确认 `McpManager` 改为泛型 `McpManager<TTool>`、core 自带配置与管理器选项类型，补上 Stage 3 拆完后 manager 缺类型的漏洞；审查提出的其余 9 条已同步修订 02、03、04 与 `docs/mcp/v2/`。
- **2026-12-01**：采纳 Codex 审核第 1 项（方案 A）：确认废弃 `type: "sse"` 改为逐条隔离（先合并全局与项目原始条目再逐条校验，保留同名项目覆盖，单个旧条目不拖死其他 MCP；`enabled: false` 直接归 `disabled`，启用条目仅该条标 `failed` 并附文件路径、条目名与更换服务商 Streamable HTTP 地址提示）；全局设置 `writer.ts` 与 `GET/PUT/DELETE` API 容忍历史 `sse` 条目不锁死、`settings-errors.ts` 保留明确迁移文案，Web UI 不加旧 SSE 表单。
- **2026-12-01**：采纳 Codex 审核第 2 项：确认 `McpClient.connect()` 外层统一总截止时间（总耗时严格不超过 `config.timeout`）、`probe.timeoutMs` 改为 `Math.min(5_000, Math.max(1, Math.floor(config.timeout / 2)))`、HTTP 额外 `legacy` 重试严格限定在探测阶段超时（不误重试 `initialize` 超时），并收敛“100% 兼容”表述到可验证范围。
- **2026-12-01**：采纳 Codex 审核第 3 项：确认在 Stage 2 同步将 `McpCallToolResult.structuredContent` 改为 `unknown`，将 `tool-adapter.ts` 的真假值判断改为 `!== undefined`，并补全旧协议对象结果与新协议标量/假值结果的测试。
- **2026-12-01**：采纳 Codex 审核第 4 项：确认在验收中补充本地回环真实 Streamable HTTP 现代集成用例（T13，走 `ohbaby` 默认入口，验证自定义请求头、双纪元协商、`callTool` 与现代 `subscriptions/listen` 变更通知），并将 Firecrawl 冒烟测试锁定到 `firecrawl-mcp@3.42.0`（支持环境变量覆盖）且显式断言 `protocolEra === "legacy"`。
- **2026-12-01**：采纳 Codex 审核第 5 项：确认在 `02` 回滚方案中写明“若配置文件已保存 `protocol` 字段，降级回滚到旧版代码前须先恢复旧配置或移除 `protocol` 字段以通过旧版 `.strict()` 校验”，并修正 `docs/mcp/CONFIG_FORMAT_DECISION.md` 中 VS Code（顶层键为 `servers`）、Claude Code（`${VAR}` 环境变量展开需手工替换）及 GitHub 官方远程 MCP 示例地址（`https://api.githubcopilot.com/mcp/`）。
