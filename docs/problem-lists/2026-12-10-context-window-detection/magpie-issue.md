# Magpie issue 记录：部署路由报告的是模型规格上限

> 2026-12-10 记录。本议题不处理，后续阅读 Magpie 源码后再提 issue。来源：[improve-1 讨论 C4](./improve-1/00-discussion.md)。

---

## 1. 现象

Magpie 登记了本地 Basalt 服务（`basalt-local`），Basalt 实例的上下文上限配置为 16,384。Magpie 的 `/v1/models` 却对这条路由报告 1,048,576：

```json
{
  "id": "basalt-local/Qwen4-35B-A3B (MTP)",
  "context_length": 1048576,
  "context_window": 1048576,
  "max_input_tokens": 1048576,
  "max_output_tokens": 65536
}
```

客户端（ohbaby）按 1M 规划预算，请求被 Basalt 以超限拒绝，压缩也无法恢复。

## 2. 上游实际提供的信息

Basalt 的 `/v1/models` 每一行都在 `meta.n_ctx` 里报告实际运行上限，模型没加载时也会用配置值填上。例如：

```json
{ "id": "Qwen4-35B-A3B (MTP)", "owned_by": "basalt", "meta": { "n_ctx": 16384 } }
```

Basalt 超限时返回错误码 `context_length_exceeded`，报错原文带有上限，例如 `prompt (11951 tokens) + max tokens (24560) exceeds the context (16384)`。

## 3. 期望

Magpie 对部署路由优先报告上游的实际运行上限（如 `meta.n_ctx`），没有时再用模型目录的规格值。

## 4. 待查（提 issue 前）

- Magpie 的 1,048,576 从哪里来：模型目录、手动登记，还是别的来源。
- Magpie 有没有读取上游 `/v1/models` 的逻辑，读了哪些字段。
- Basalt 日志里，超限后的下一次请求，输出上限正好降到报错提示的 `at most N`（例如 24560 → 4425）。ohbaby 不解析这段提示，所以推测是 Magpie 按提示重试的，未核实。如属实，可以在 issue 里一并说明：这种重试只能缩小输出，输入本身超限时无效。
