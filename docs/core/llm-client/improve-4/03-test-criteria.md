# LLM Client 测试与验收标准（improve-4）

> 对应全局验收文档：[improve-1 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/04-test-and-acceptance.md)（T3、T12）、[improve-2 04 验收](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/04-test-and-acceptance.md)（T3、T4、T6）。

## 1. 关键验证场景

- **流式参数归属**：验证正常并行调用、单调用省略标识和稍后补 ID 都能还原参数。覆盖两种歧义：多个候选后收到无标识的非空参数片段，或两个调用复用同一编号后收到只带该编号的非空参数片段。两者均报告协议异常，本步所有工具执行次数为零。
- **软解析矩阵**：`""` / `"   "` / 带前导 BOM 合法 JSON → 正常解析且 Responses 原生投影通过，下一轮发出的非空对象保留原字段、无 BOM；`"{bad"`、`"[1]"`、`"null"`、`'"x"'`、`"42"` → 正常完成流，`arguments: {}` + 显式 `parseError` + `<= 1,024` 字符代理对安全的 `rawArgumentsExcerpt`。
- **同轮混合调用与原生投影**：1 条合法 + 1 条归属明确的坏调用时流正常结束。覆盖 Anthropic 完整首段无后续片段，合法对象保留原值，非对象携带错误标记；原生回放投影校验通过。
- **`length` / `content_filter` 边界不回退**：长度截断仍跳过 `parseToolCalls`。

## 2. 验收命令

- `pnpm vitest run packages/ohbaby-llm/src/client`
