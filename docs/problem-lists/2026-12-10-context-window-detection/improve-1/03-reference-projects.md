# 3. 参考项目借鉴

> 2026-12-10 由子代理只读调研 `/Users/hansun025/Projects/code-cli/` 下的项目，主代理核对后整理。

---

## 3.1 做法对比

| 项目 | 上限来源 | 本地推理服务 | 溢出时 |
| :--- | :--- | :--- | :--- |
| pi | models.dev 目录、OpenRouter 的 `top_provider.context_length`、用户配置（默认 128000） | llama.cpp 扩展依次读 `meta.n_ctx` → 启动参数 `--ctx-size` → 缓存 → `meta.n_ctx_train` / `context_length` → 128000（`packages/coding-agent/src/extensions/llama/provider.ts:70-79`） | 识别溢出后压缩一次再试，不解析上限 |
| opencode | models.dev 目录、配置覆盖 | vLLM 读 `max_model_len`；LM Studio 读已加载的 `context_length`；Ollama 读 `/api/show`（`packages/core/src/plugin/provider/`） | 压缩后重试，不解析上限 |
| codex | 内置与远端的模型信息，未知模型按 272000 | 本地服务只取模型名 | 压缩后重试，不解析上限 |
| kimi-code | 配置必填、models.dev、Moonshot 自家 `/models` | 不读本地服务字段 | 不重试 |
| claude-code（本地副本） | 内置表、Anthropic `/v1/models` 的 `max_input_tokens` | 不检测 | 从 Anthropic 报错里解析上限，调整输出预算或压缩量（`services/api/withRetry.ts`、`services/api/errors.ts`） |

---

## 3.2 ohbaby 的取舍

| 做法 | 取舍 | 说明 |
| :--- | :--- | :--- |
| pi 优先读运行上限 `meta.n_ctx` | **采用** | 对应 D1、D2 |
| pi 不读训练上限作为首选 | **采用** | ohbaby 完全不读 `meta.n_ctx_train` |
| 各引擎的专用接口（pi、opencode） | **不采用** | 与模型发现议题的原则一致：只读标准 `/v1/models` 里的字段 |
| claude-code 解析报错里的上限 | **不采用** | 用户选择方案 A（C4）；各家报错措辞不同，claude-code 也只认 Anthropic 的格式 |
| 默认值 128000 / 272000 | **不采用** | 用户决定保持 1M（C2） |
