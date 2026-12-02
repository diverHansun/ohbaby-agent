# Tool Scheduler 测试与验收标准（improve-3）

> 对应全局验收文档：[improve-2 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/04-test-and-acceptance.md)（T5）、[improve-3 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/04-test-and-acceptance.md)（T5、T6、T7）。

## 1. 关键验证场景

- **`parseError` 批处理验收**：坏参数的 `list` 与合法 `read` 同批提交。验证前者返回参数错误，资源规划、审批与执行次数均为零；后者照常执行一次。
- **64 KiB 双分支安全网**：200 KiB 英文与纯中文成功文本、200 KiB 异常 `error.message`（含 `McpToolExecutionError` 的来源字段与大 `error.details`）均被溢写落盘并压回严格 **≤ 64 KiB UTF-8 字节**（预览 ≤ 32 KiB 字节）；原有 `error.metadata.source` 合并保留且大 `error.details` 剥离/封顶；落盘失败时 fail-open 仍能截断返回；`success` 与 `error` 两条分支落盘 `await` 期间触发 `AbortSignal` 均返回 `cancelled`。
- **零误伤保护**：`read`（50 KiB + cursor）、`grep`（含极限输出确认 ≤ 64 KiB）、`agent(monitor)`（16 KiB JSON）在完整投影未超限时保持原格式。已有 `outputFile` 且元数据 JSON 转义或路径提示令结果超限时，复用已有文件并缩短预览；检查最终结果（含标签）≤ 64 KiB。

## 2. 验收命令

- `pnpm vitest run packages/ohbaby-agent/src/core/tool-scheduler`
