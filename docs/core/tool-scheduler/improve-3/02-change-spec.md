# Tool Scheduler 改动说明（improve-3）

> 本文是全局方案在 `packages/ohbaby-agent/src/core/tool-scheduler/` 的模块投影，详见 [improve-2 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/02-optimization-plan-and-change-scope.md) 与 [improve-3 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/02-optimization-plan-and-change-scope.md)。

## 1. 目标改动（按议题轮次对应）

1. **`prepareCall` 增加 `parseError` 最高优先级短路**（`types.ts`、`scheduler.ts` — 对应 `improve-2`）：
   - `ToolCallRequest` 新增可选 `readonly parseError?: string` 与 `readonly rawArgumentsExcerpt?: string`。
   - 带 `parseError` 的项同时在两处短路：`prepareCall()` 的基础校验通过后返回现有 `ValidationError` 和有界摘录；`executeBatch()` 的独立规划路径跳过该项的工具查找与资源规划，用显式空资源列表标明该项不会占用资源。该项不申请锁、不进审批和执行，同批合法项照常执行。
2. **`runTool` 建立 64 KiB 双分支兜底安全网**（`scheduler.ts`、可选 `output-guard.ts` — 对应 `improve-3`）：
   - 明确修订分工：**领域分页与格式化仍归 `tools`，调度器负责新结果的溢写和预览，普通回放与摘要共用的投影负责最终字节检查**。
   - 在 `runTool()` 成功分支（`if (isStopped)` 之后、`transition("success")` 之前）与异常捕获分支（`catch (error)` 组装 `ToolCallResult` 之前）统一调用 `guardToolOutputSize`：
     - 成功和失败的模型结果均按 UTF-8 计量，正文、投影字段的 JSON 转义、`<tool_metadata>` 标签、截断标记和路径提示合计最多 64 KiB。已有 `outputFile` 且带有效路径时可复用，超过预算时仍缩短模型结果。
     - 超限且没有可用文件时通过 `writeToolOutput()`（10 MiB 上限）落盘至 `sessions/<ownerId>/tool-results/` 并返回**按 UTF-8 字节封顶（≤ 32 KiB）**的代理对安全头尾预览 + `outputFileNotice`；写盘失败 fail-open 退化为纯头尾预览；**`success` 与 `error` 两条分支在 `await` 写盘后均复检 `isStopped`** 并在决定终态之前完成复检，防止已取消调用提交完成或错误态。
     - `error` 分支将落盘后的 `outputFile` **合并**进原有 `error.metadata`（保留已有的 `source: "mcp"` 等字段），并在溢写或 `details` 超限时剥离/封顶 `error.details`，防止自定义 Error 属性绕过截断。

## 2. 改完后需同步的权威文档

- [../goals-duty.md](../goals-duty.md)（`#L163-L165`）与 [../dfd-interface.md](../dfd-interface.md)（`#L452-L462`）以及 [docs/tools/dfd-interface.md](../../../tools/dfd-interface.md)（`#L484`）：明确「领域分页归 `tools`，新结果溢写归 `ToolScheduler`，共享投影在普通和摘要回放中复核单条模型结果 64 KiB 上限」。
- [../data-model.md](../data-model.md)（`#L108-L115`）与 [../architecture.md](../architecture.md)（`#L189-L199`）：补充 `ToolCallRequest.parseError`/`rawArgumentsExcerpt` 与 `prepareCall` `makeImmediateErrorResult` 短路流程。
