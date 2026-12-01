# mcp 模块设计文档（v2 目标态）

> 状态：目标设计（对应 [MCP SDK v2 升级与 core 准拆包解耦](../../problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/README.md) 规划，实施完成后替代 v1 成为模块权威文档）。
> 历史基线：上一代基于 `@modelcontextprotocol/sdk` v1 的模块文档保留在 [docs/mcp/](../goals-duty.md)。

---

## v2 相比 v1 的核心变化

| 维度 | v1（既有基线） | v2（目标态） |
| --- | --- | --- |
| 底层 SDK | `@modelcontextprotocol/sdk@1.29.0`（v1 维护线，最高 `2025-11-25`） | `@modelcontextprotocol/client@^2.4.0`（生产）+ `@modelcontextprotocol/server@^2.4.0`（测试） |
| 协议版本支持 | 仅支持 Legacy Era（`initialize` 握手） | 默认 `auto` 双纪元协商：原生支持 `2026-07-28`（Modern Era），自动回退兼容 `2025-11-25` 及更早服务（Legacy Era） |
| 传输方式 | `stdio`、`http` / `http_streamable`、`sse` | 移除已废弃的 `sse`，仅保留 `stdio` 与 `http` / `http_streamable`；历史 `sse` 条目采用逐条隔离（不拖死其他 MCP、不锁死全局设置 API） |
| 工具结果与变更监听 | 手动注册 v1 `ToolListChangedNotificationSchema`；`structuredContent` 仅限对象 | 通过 SDK v2 构造项 `listChanged.tools` 统一承接 `subscriptions/listen` 与传统通知；`listTools` 显式传 `cacheMode: "refresh"`；`structuredContent` 放宽为 `unknown`（适配层改 `!== undefined`） |
| 模块内部边界 | `src/mcp/core/` 反向 import 了代理、版本号、工具适配、配置加载与配置类型 | `src/mcp/core/` 零业务反向依赖（受导入边界单测守卫），所有宿主细节从外层注入，达到准拆包状态 |
| 动态上下文与缓存 | 已迁移至 `services/reminder/mcp-catalog.ts` + `select_tools`（v1 文档未及时同步） | 在设计文档中如实对齐 `<system-reminder>` 通道与历史重建契约，明确不注入 `metadata.instructions` |

## 文档导航

按 `plan-module-design` 顺序阅读：

1. [goals-duty.md](./goals-duty.md) — 设计目标、职责、非职责与跨模块边界
2. [architecture.md](./architecture.md) — `core/` 零耦合底座 + `integration/` 适配层架构与双纪元策略
3. [data-model.md](./data-model.md) — 核心概念、配置模型、双纪元元数据与错误类型
4. [dfd-interface.md](./dfd-interface.md) — 数据流、依赖注入接口与子进程代理契约
5. [test.md](./test.md) — v2 测试策略、双纪元集成场景与导入边界守卫

## 关联议题与规范

- 改造规划与执行契约：[docs/problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/README.md](../../problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/README.md)
  - 现状诊断：[01-problem-analysis-and-current-state.md](../../problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/improve-1/01-problem-analysis-and-current-state.md)
  - 优化方案：[02-optimization-plan-and-change-scope.md](../../problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/improve-1/02-optimization-plan-and-change-scope.md)
  - 测试验收门：[04-test-and-acceptance.md](../../problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/improve-1/04-test-and-acceptance.md)
- 配置格式决策（v1 延续，仅去除 `sse`）：[../CONFIG_FORMAT_DECISION.md](../CONFIG_FORMAT_DECISION.md)
- 已加载工具从历史重建：[../../problem-lists/2026-11-09-mcp-loaded-tools-from-history/README.md](../../problem-lists/2026-11-09-mcp-loaded-tools-from-history/README.md)
