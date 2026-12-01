# MCP SDK v2 升级与 core 准拆包解耦

2026-11-30 开启第一轮。规划基线为 `codex/dual-workspace-files@5fb4b187`。

本议题把 `ohbaby-agent` 的 MCP 客户端底层从维护期的 `@modelcontextprotocol/sdk@1.29.0` 升级到官方 v2 客户端包 `@modelcontextprotocol/client@^2.4.0`，在支持最新 `2026-07-28` 协议的同时通过双纪元自动协商兼容存量 `2025-11-25` 及更早的服务端；同时删除已废弃的 `sse` 传输方式，并在 `packages/ohbaby-agent/src/mcp/core/` 内完成准拆包级解耦，为未来按需独立抽出 `ohbaby-mcp` 包做好边界准备。

本轮在本地分支 `codex/mcp-v2-implementation` 实施。方案见 `02`，验收标准见 `04`，实测结果见 [05-implementation-acceptance.md](improve-1/05-implementation-acceptance.md)。

## 轮次地图

| 轮次 | 开启日期 | 触发事件 | 状态 | 内容摘要 |
| --- | --- | --- | --- | --- |
| [improve-1](improve-1/00-discussion.md) | 2026-11-30 | 首轮规划 | 已实施，待合并 | 移除废弃 `sse` 传输、升级 SDK v2 并兼容双纪元、剪断 `src/mcp/core/` 对 `ohbaby-agent` 的 4 处业务反向依赖与 3 处配置类型引用 |

## 本轮范围

**In scope（本轮包含）：**

- 将生产依赖从 `@modelcontextprotocol/sdk` 切换为 `@modelcontextprotocol/client@^2.4.0`，测试依赖接入 `@modelcontextprotocol/server@^2.4.0`。
- 接入 SDK v2 双纪元自动协商（默认 `auto`：优先探测 `2026-07-28`，遇到老服务自动回退 `initialize` 握手），兼容现有 `firecrawl-mcp`、`@playwright/mcp` 等存量服务，并可选支持单服务显式指定协议模式。
- 适配 SDK v2 客户端行为变化：通过构造项 `listChanged` 统一承接双纪元工具变更通知（`subscriptions/listen` 与 `notifications/tools/list_changed`）、在 `listTools` 上显式传 `cacheMode: "refresh"`（每次真拉并写回 SDK 缓存，保留 `callTool` 的 `outputSchema` 校验）、将 `McpCallToolResult.structuredContent` 放宽为 `unknown` 并修正 `tool-adapter.ts` 的字段存在判断（避免丢弃 `0`、`false`、`""`、`null`）、适配新错误类型（`ProtocolError` / `SdkError` / `SdkHttpError`）。
- 删除已废弃的 `sse` 传输方式（移除 `SSEClientTransport`、`McpSseConfigSchema`、`McpSseConfig` 以及 `ohbaby-sdk`、`ohbaby-server` OpenAPI、`apps/ohbaby-web` 中的 `sse` 枚举）；老配置中的 `type: "sse"` 改为**逐条隔离**（普通配置维持逐文件校验，合并后仅隔离生效的旧 SSE 条目，不拖死其他 MCP，并保留文件路径、条目名与换成服务商 Streamable HTTP 地址的迁移提示），同时确保全局设置 API（查/改/删）不被旧条目锁死、错误提示不被过滤。
- 解耦 `packages/ohbaby-agent/src/mcp/core/` 的 4 处业务反向依赖（代理环境、包版本号、`integration/tool-adapter.ts`、配置加载与路径模块）和 3 处 `McpServerConfig` 配置类型引用，并补齐导入边界守卫测试。
- 新建 [docs/mcp/v2/](../../mcp/v2/README.md) 目标设计文档，并在既有 `docs/mcp/` 文档顶部补充 v2 说明（保留 v1 原文）。

**Out of scope（本轮不做）：**

- 物理拆出独立的 `packages/ohbaby-mcp` workspace 包（见 [02 §2.8](improve-1/02-optimization-plan-and-change-scope.md#28-不在本轮) 触发判据）。
- 注入 MCP Server 返回的 `metadata.instructions` 到上下文或系统提示词。
- 改动 `select_tools` 与 BM25 渐进披露机制。
- OAuth 2.1（PKCE / CIMD / 凭证存储）、Elicitation（MRTR `input_required`）、资源订阅与事件流、stdio 进程树 / Windows Job Object 治理。

## 本轮文档地图

推荐阅读顺序：`00 → 01 → 02 → 03 → 04`。实施以 `02 + 04` 为准；如与 `00` 冲突，先修订文档再改代码。

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [00-discussion.md](improve-1/00-discussion.md) | 与用户确认的决策、范围与边界 | 已定稿 |
| [01-problem-analysis-and-current-state.md](improve-1/01-problem-analysis-and-current-state.md) | 现有 MCP 与配置模块七维诊断、跨包影响面与 SWE 审视 | 已定稿 |
| [02-optimization-plan-and-change-scope.md](improve-1/02-optimization-plan-and-change-scope.md) | 改造方案、分阶段计划、兼容迁移与风险回滚（不含关键改动清单） | 已定稿 |
| [03-reference-projects.md](improve-1/03-reference-projects.md) | `code-cli/` 下 8 个参考项目的 MCP 设计对照与取舍 | 已定稿 |
| [04-test-and-acceptance.md](improve-1/04-test-and-acceptance.md) | 测试策略、关键场景、发布门与对抗性审查要点 | 已定稿 |
| [05-implementation-acceptance.md](improve-1/05-implementation-acceptance.md) | 本轮实施和验收记录 | 已记录 |

## 关联文档

- **目标模块设计（v2）**：[docs/mcp/v2/README.md](../../mcp/v2/README.md)（含 `goals-duty.md`、`architecture.md`、`data-model.md`、`dfd-interface.md`、`test.md`）
- **历史模块设计（v1 基线）**：[docs/mcp/goals-duty.md](../../mcp/goals-duty.md)、[docs/mcp/architecture.md](../../mcp/architecture.md)、[docs/mcp/data-model.md](../../mcp/data-model.md)、[docs/mcp/dfd-interface.md](../../mcp/dfd-interface.md)、[docs/mcp/test.md](../../mcp/test.md)、[docs/mcp/CONFIG_FORMAT_DECISION.md](../../mcp/CONFIG_FORMAT_DECISION.md)
- **配置模块设计**：[docs/config/mcp/architecture.md](../../config/mcp/architecture.md)
- **包架构规范与前例**：[docs/ohbaby-cli/refactor/package-design.md](../../ohbaby-cli/refactor/package-design.md)、[抽出 ohbaby-llm 包](../2026-10-21-llm-package-extraction/README.md)
- **近期 MCP 演进**：[已加载 MCP 工具从历史重建](../2026-11-09-mcp-loaded-tools-from-history/README.md)、[mcp improve-1 BM25 发现增强](../../mcp/improve-1/README.md)

## 实施契约声明

本目录的 `02-optimization-plan-and-change-scope.md` 与 `04-test-and-acceptance.md` 是后续开发会话的执行契约，[docs/mcp/v2/](../../mcp/v2/README.md) 是改造完成后的目标模块设计说明。开发前若代码基线演进，以符号名与模块职责为准核对改动点。
