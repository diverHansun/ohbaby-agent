# 参考项目（improve-1：探测模型的输出上限）

> 2026-12-10 由子代理只读调研 `code-cli/` 下的项目，路径相对 `/Users/hansun025/Projects/code-cli/`。

---

## 1. 对照表

| 项目 | 输出上限从哪来 | 默认 max_tokens | 是否从 `/v1/models` 读输出上限 | 界面是否显示 |
| :--- | :--- | :--- | :--- | :--- |
| opencode | models.dev `limit.output`、用户配置；Copilot 读 `capabilities.limits.max_output_tokens`，Modal 读 `max_output_length` | `min(输出上限 或 32,000, 256,000)`，再按窗口剩余夹紧，下限 1,024（`packages/core/src/session/model-request.ts:97-105`） | 只读个别厂商 | 否 |
| pi | 内置目录（models.dev `limit.output`）、OpenRouter `top_provider.max_completion_tokens`、用户 `models.json` | 调用方 > 用户配置 > 目录 > 16,384/4,096，再按窗口夹紧（`packages/ai/src/api/simple-options.ts:15-35`） | 只读 OpenRouter | CLI `--list-models` 有 maxOut 列 |
| kimi-code | models.dev、自定义注册表 `limit.output`、配置、环境变量 | 用户上限 > `maxOutputSize`，再按窗口夹紧 | 否 | 否 |
| codex | 无 | 不发输出上限 | — | — |
| claude-code（重建版） | 内置按模型族的表；官方 Anthropic `/v1/models` 的 `max_tokens`（≥ 4,096 才采用） | 默认值与上限取小，环境变量可覆盖（`src/utils/context.ts:178-243`） | 只读官方 Anthropic | 部分 |
| deepseek-harness | `/v1/models` 通用读取：`maxOutputTokens`、`max_output_tokens`、`maxTokens`、`max_tokens`、`limit.output`、`top_provider.max_completion_tokens`（`packages/llm/llm-pi-ai/src/discovery.ts:225-232`） | 只有显式配置的值才作为请求默认 | 是，覆盖最广 | 设置页可编辑 |
| minimax-code | 内置目录、用户配置 `limit.output` | 按窗口剩余动态夹紧 | 否 | TUI 显示 |
| ZCode | 内置 provider JSON | 上限或 32,000，按窗口剩余夹紧 | 否 | 设置页可编辑 |

---

## 2. 本议题的取舍

| 做法 | 借鉴 | 不借鉴及原因 |
| :--- | :--- | :--- |
| 从 `/v1/models` 读输出上限 | deepseek-harness、claude-code（Anthropic `max_tokens`） | ohbaby 没有内置目录，`/v1/models` 是唯一来源 |
| 只读顶层 `max_output_tokens`、`max_completion_tokens` 和 Anthropic `max_tokens` | claude-code 只认官方字段 | deepseek-harness 读 OpenAI 兼容 `max_tokens`：各服务端含义不一，可能误读成上下文 |
| 不读嵌套第三方字段 | — | OpenRouter、models.dev 目前没有用例，YAGNI |
| 用户手填优先 | 所有项目一致 | — |
| 不按每次请求的剩余窗口动态夹紧 | — | ohbaby 的输入预算按固定最大输出计算，改成动态是另一类改动，不在本议题 |
