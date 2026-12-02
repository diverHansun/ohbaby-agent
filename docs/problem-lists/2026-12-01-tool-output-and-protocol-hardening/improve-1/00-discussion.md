# 讨论记录与已确认要点（improve-1：LLM 协议与发送层加固）

> 2026-12-01 启动讨论，2026-12-02 补充盲区核查定稿。正式分析与实施契约见同目录 `01`–`04`。

---

## 1. 背景与动机

在逐项排查「工具输出 → 落库 → 下一轮请求」链路时，发现 `packages/ohbaby-llm` 协议适配层与 `ohbaby-agent` 序列化/落盘接线处存在七处直接影响请求成功率与跨厂商兼容性的隐患：

1. Anthropic 协议未透传原生 `is_error: true` 语义位，且 `openai-responses.ts` 对 `role: "tool"` 消息有严格白名单校验，必须统一协议字段契约。
2. Anthropic 摘要请求在 `messageBoundary` 处直接拼接，可能产生相邻的 `user`。另一个边界来自历史回放：已提交的无工具步骤若另有一条取消说明，序列化会生成相邻的 `assistant`。流式输出中途取消时只回放中断说明。
3. 当工具正文和可见投影都为空白时，当前适配器可能把空结果直接发给网关。Anthropic 还会把空文本块数组编码成字面量 `"[]"`。空正文也可能伴随真实的结构化返回值，此时模型已有可见结果。
4. Anthropic 历史回放 `parseToolInput` 没有异常兜底，一旦历史中存在畸形或非对象 `argumentsJson`，切到 Anthropic 会永久毒死整条会话。
5. `ohbaby-agent` 支持会话中途跨厂商切换模型，但 `tool_call_id` 目前全量原样透传（如 Kimi 带 `.`/`:` 切 Anthropic 报 400、Responses 64 字符 ID 切 OpenAI Chat 报 400），且 `lifecycle.ts` 的默认补 ID 计数器每轮重置导致跨轮重名。
6. OpenAI 兼容代理在同一轮内吐出重复 `callId`（如两个 `call_0`）会导致 `lifecycle.ts:2011` 当场抛 `ToolDeliveryError` 并留下孤儿 `pending`；省略或复用 `toolCall.index` 时，`streaming.ts:603-629` 会直接覆盖前一条调用并把两段 JSON 拼在一起。
7. `ohbaby-llm` 发送层缺少 UTF-16 孤立代理字符清洗，一旦历史或外部输出混入非法代理字符，会引发持久性 HTTP 400。

由于 `packages/ohbaby-llm` 位于依赖最底层（零上游 workspace 依赖），本轮先将其协议与发送护栏一次性改透，为 `improve-2` 和 `improve-3` 提供稳定底座。

---

## 2. 已确认：目标与范围

| 决策项 | 结论 |
|---|---|
| 议题落点与分轮方式 | 落在 `docs/problem-lists/2026-12-01-tool-output-and-protocol-hardening/`，按方案 C 一次规划 `improve-1/2/3`，本轮为 `improve-1`（先于 `improve-2/3` 实施） |
| `ModelMessage` 工具错误语义 | `role: "tool"` 增加可选 `readonly isError?: boolean`；仅在错误态显式写入 `isError: true`（成功时省略该键） |
| `isError` 业务语义边界 | 仅映射 `ToolPart.state.status === "error" \| "aborted"` 及未完成中断兜底；`bash` 正常结束但 exit code 非 0 保持 `status: "completed"`，**不设 `isError: true`**（同 `dsh` / `opencode`） |
| Provider `isError` 处理 | Anthropic 透传 `is_error: true`；`openai-responses.ts` 在 `allowedKeys` 白名单中放行并校验 `isError` 类型（允许 `undefined` 或 `boolean`，wire 不发送）；`openai-compatible.ts` 保持忽略不泄漏 |
| 空工具结果兜底 | 按共享投影后的 `role: "tool"` 内容判断。正文和可见字段均为空白时，三种协议的文本结果使用 `"(no tool output)"`。正文为空但含有效投影（包括结构化假值）时保留该结果。 |
| Anthropic 摘要边界与取消说明 | 摘要请求的相邻 `user` 合并，摘要块放在已有 `cache_control` 块之后，空串前缀直接替换，独立追加 `tail.system`。回放已提交的无工具步骤时，只把同一步紧邻的取消说明放在原块之后，保留每个独立模型轮次的边界和原生块顺序。有工具时先发齐配对结果；取消半步只发中断说明。 |
| Anthropic `parseToolInput` 回放兜底 | 拆分专用 `parseToolInputForReplay()`，历史非 native 路径回放遇到畸形或非对象 `argumentsJson` 时降级为 `{}`，本轮保持流式 `AnthropicNativeAccumulator.finalize()` 行为不变 |
| 跨厂商 + 同轮 `tool_call_id` 合法化与 `index` 容错 | ① 2026-12-02 确认：历史回放时保留合法且不冲突的 ID。必须改写时从完整原 ID 生成稳定短后缀，调用和结果一起改。真实碰撞时优先保留同源原生 ID 并保证配对，接受受影响的历史前缀重新计算；② 2026-12-02 确认：流式参数只在归属唯一时拼接。归属有歧义时按协议异常结束本步，本步所有工具都不执行；③ `lifecycle.ts` 在 `commitModelStep` 之前统一对省略 `callId` 用 `randomUUID()` 补齐并对**同轮重复 `callId`** 追加 `__2`/`__3` 去重 |
| 发送层 `sanitizeSurrogates()` | 在 3 个 Provider 的 `buildRequestParams()` 之后、`client.*.create()` 之前统一递归清洗孤立 UTF-16 代理字符，基于 Node 24 原生 `isWellFormed()`/`toWellFormed()` 零拷贝快路径，不修改调用方入参 |
| 关键改动清单 | **不写**（用户明确要求省略 `02` §2.9） |
| 模块级改进文档 | 为受主要影响的 `docs/services/providers/improve-1/`、`docs/core/llm-client/improve-4/`、`docs/core/lifecycle/improve-5/`、`docs/core/context/improve-8/` 撰写精简模块级文档并双向链接 |

---

## 3. 已确认：边界（不做的事）

| 项 | 处理去向 |
|---|---|
| 畸形工具参数 JSON 与空/非法工具名软容错、`AnthropicNativeAccumulator` 流式改造 | 归入 [improve-2](../improve-2/00-discussion.md) |
| 源头 10 处 `.slice()` 代理对安全截断与 `\x00`/控制字符清洗 | 归入 [improve-2](../improve-2/00-discussion.md) |
| 在 `ToolState` 中持久化真原始 `argumentsJson` 字符串以保非原生兼容层的空格/键序格式 | **明确不做**（保持 `serializer.ts` 直接 `JSON.stringify(part.state.input)` 回放，遵循 KISS，与 `opencode`/`pi`/`ZCode` 一致） |
| Anthropic `model_context_window_exceeded` 拆分与 `finishReason === "length"` 工具重发 | 归属 `2026-12-01-agent-loop-hardening` `improve-2`，本议题不碰 |
| 跨厂商切模型时的 `reasoning` 跨协议合成（如为 DeepSeek/Kimi 捏造 `reasoning_content` 或给 Anthropic 捏造 `thinking`） | 不做（避免伪造推理块，保持现有跨源丢弃 `modelState` 策略） |
| 事后历史剪枝 / Microcompact / CacheWarmer | 明确不做 |

---

## 4. 已确认：与关联议题的关系

- 继承 [2026-10-10-compact-cache-and-tool-output](../../2026-10-10-compact-cache-and-tool-output/README.md) 的前缀缓存不变式（`PreparedModelRequest` 冻结不可变、摘要复用前缀缓存）。
- 补齐 [2026-10-25-session-model](../../2026-10-25-session-model/README.md) 引入会话中途切模型后的跨厂商 `tool_call_id` 协议兼容缺口。
- 遵守 [2026-10-21-llm-package-extraction](../../2026-10-21-llm-package-extraction/README.md) 的包边界：`packages/ohbaby-llm` 保持零 workspace 上游依赖。

---

## 5. 参考项目

本轮重点对照 `deepseek-harness`（`dsh`）、`opencode`、`kimi-code`、`ZCode`、`pi` 在 Anthropic `is_error`、`tool_call_id` 双射合法化、摘要边界缓存断点以及 `sanitizeSurrogates()` 落点上的实现，详见 [03-reference-projects.md](./03-reference-projects.md)。
