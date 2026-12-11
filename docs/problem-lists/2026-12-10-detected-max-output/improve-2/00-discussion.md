# 跨协议网关的输出上限字段（improve-2）

## 1. 2026-12-11 实测发现

这次排查起于 Web 端的 ZenMux（`deepseek-v4.1-flash`）和 OpenAI（`gpt-6.1-terra`）都没有显示检测到的上下文窗口。ZenMux 的模型目录使用带前缀的完整 ID，短 ID 无法精确匹配。改用 `deepseek/deepseek-v4.1-flash` 后，探测立即读出 1,000,000。OpenAI 官方目录能匹配模型，但 `/v1/models` 本身不返回上下文窗口或输出上限。两种情况都不需要改上下文探测。[OpenAI Models API 文档](https://developers.openai.com/api/reference/resources/models/methods/list)

排查时发现，`extractMaxOutputTokens` 会漏掉两个网关已经返回的输出上限。

| 网关与协议 | 目录实测 | 漏读原因 |
| :--- | :--- | :--- |
| Magpie，Anthropic，`auto/claude-opus-5-5` | `/v1/models` 返回 `max_output_tokens: 128000`，没有 `max_tokens` | Anthropic 分支只读 `max_tokens` |
| ZenMux，OpenAI Chat / Responses，`deepseek/deepseek-v4.1-flash` 等 | `/api/v1/models` 返回 `context_length: 1000000` 和 `max_tokens: 384000` | 两种 OpenAI 接口共用的分支只读 `max_output_tokens` 和 `max_completion_tokens` |

## 2. 三种协议的字段与参考项目

- Anthropic 官方 `/v1/models` 用 `max_tokens` 表示输出上限。本次实测的 Magpie Anthropic 接口则用 `max_output_tokens`。[Anthropic Models API 文档](https://platform.claude.com/docs/en/api/cli/models/list)
- OpenAI Chat 和 Responses 共用的官方 `/v1/models` 不报告输出上限。兼容服务各有自己的扩展字段，DeepSeek 和 Magpie 用 `max_output_tokens`，部分网关用 `max_completion_tokens`，ZenMux 和 Vercel AI Gateway 用 `max_tokens`。[Vercel 网关字段示例](https://github.com/vercel/ai/issues/15894)
- 在首轮对照的 `code-cli/` 项目中，只有 deepseek-harness 通用解析跨协议的 `/models`。它在 `packages/llm/llm-pi-ai/src/discovery.ts` 中按优先级读多个字段，不因协议而排除 `max_tokens`，并把上下文和输出分开读。[首轮参考项目对照](../improve-1/03-reference-projects.md)

本次调研未发现模型目录用 `max_tokens` 表示上下文窗口的实测案例。ohbaby 也不会把读到的值直接用作默认输出。用户未手填时，默认值仍取 `min(32768, 窗口/4, 探测到的输出上限)`。

## 3. 已确认方案 A

本规则更新 [首轮 M1](../improve-1/00-discussion.md#2-已确认) 的输出字段范围和优先级。依次读取顶层字段，取第一个有效正整数，数字字符串也接受。字段缺失或无效时继续往后找。

| 协议 | 优先级（从高到低） |
| :--- | :--- |
| `anthropic` | `max_tokens` → `max_output_tokens` → `max_completion_tokens` |
| `openai-compatible` / `openai-responses` | `max_output_tokens` → `max_completion_tokens` → `max_tokens` |

`extractContextWindowTokens` 保持不变，不把 `max_tokens` 当作上下文窗口。输出探测继续忽略 `top_provider.max_completion_tokens` 和 `limit.output` 等嵌套字段。老条目不在启动时自动重探，本轮也不引入内置官方模型目录。
