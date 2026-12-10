# 讨论记录与已确认要点（improve-1：上下文窗口识别）

> 2026-12-10 与用户讨论。背景排查来自用户与 Codex 在 hansun-desktop 上的会话，并由 agent 经 tailscale 登录该机器补充核实。

---

## 1. 背景与核实结果

- **Magpie 的报告**：2026-12-10 实测 `GET http://127.0.0.1:3425/v1/models`，`basalt-local/Qwen4-35B-A3B (MTP)` 这一行的 `context_length`、`context_window`、`max_input_tokens` 都是 1,048,576，`max_output_tokens` 是 65,536。ohbaby 读到的 1M 就来自这里。
- **Basalt 的实际配置**：`D:\Projects\basalt\pack\qwen4-web.json` 里两个模型条目的 `max-context` 都是 16384。Basalt 日志第 3 行也是 `ctx=16384`。
- **Basalt 的 `/v1/models` 字段**：读 Basalt 源码确认，每一行模型只在嵌套字段 `meta.n_ctx` 里报告上下文上限，顶层没有 `context_length` 一类字段（`serve/service.py` 的 `model_entry`，`serve/startup.py` 的 `placeholder`）。模型还没加载时，也会用配置里的上限填 `meta.n_ctx`。
- **ohbaby 现状**：只读顶层的 8 个字段，读不到 `meta.n_ctx`（`packages/ohbaby-agent/src/config/llm/context-window-probe.ts:10-19`）。所以直连 Basalt 时，ohbaby 检测不到上限，会退回默认的 1,000,000。
- **本机 omlx**：`/v1/models` 在顶层返回 `max_model_len`（例如 `Qwen4-35B-A3B-oQ4e-mtp` 为 65536），ohbaby 现有逻辑能读到。
- **溢出日志**（`C:\Users\Hansun2026\OneDrive\桌面\log.txt`）：Basalt 的报错原文形如 `prompt (11951 tokens) + max tokens (24560) exceeds the context (16384)`，返回的错误码是 `context_length_exceeded`。后几次输入本身就有 16,436 token，超过了 16,384，再缩小输出预算也没用。
- **未完成的直连实测**：经 ssh 启动 Basalt 时，它的 Python 层报 `uv trampoline failed to spawn Python child process`。原因是 ssh 会话里访问不了 uv 的目录联接（junction）。用户桌面上的启动方式不受影响。所以这次没能拿到运行中的 `/v1/models` 响应，上面的字段结论来自源码，另有 Codex 早先的直连实测（`meta.n_ctx: 16384`）作为佐证。

---

## 2. 已确认

| 编号 | 决策项 | 结论 | 来源 |
| :--- | :--- | :--- | :--- |
| C1 | 适配原则 | 不针对 Basalt 做特殊适配，先把 ohbaby 自己能做的做好；Magpie 的问题提 issue | 用户 |
| C2 | 检测不到时的默认值 | 仍按 1,000,000 计算，不改默认值 | 用户 |
| C3 | 压缩救不回来的原因 | ohbaby 把上限识别成了 1M，压缩按 1M 的预算判断，压完照样塞不进 16K | 用户与 agent 共同判断 |
| C4 | 经网关拿到错误上限 | 走方案 A：用户在模型设置里手动填上限（现有功能），ohbaby 不从报错里解析上限。Magpie 为什么报 1M 涉及 Magpie 源码，不在本批次处理，记录在 [Magpie issue 记录](../magpie-issue.md)，后续去提 issue | 用户 |
| C5 | 新增读取的字段与优先级 | 新增嵌套字段 `meta.n_ctx`，排在所有顶层字段之前；0、负数、非数字视为没有报告；不读 `meta.n_ctx_train` | 用户确认（agent 建议） |
| C6 | 直连实测 | 实施完成后，在用户桌面会话里启动 Basalt，让 ohbaby 直连检测一次，确认显示 16,384（见 04 T6） | agent，用户同意 |
| C7 | 小窗口下的默认最大输出 | 用户没填最大输出时，默认值取「32,768 和上下文的四分之一」中较小的一个。16K 窗口得到 4,096，128,000 得到 32,000，131,072 及以上不变；用户填过的值照旧优先 | 用户确认（agent 方案 B） |

---

## 3. 待讨论

| 编号 | 问题 | agent 建议 |
| :--- | :--- | :--- |
| Q4 | 压缩本身在小窗口里放不下（审查发现，见 01 问题 5）：生成摘要的请求固定要 16,384 token 输出，开思考时再加 16,384，16K 窗口连一个字的输入都放不下，压缩必然失败 | 摘要请求的输出总量（含思考）不超过上下文的四分之一，与 C7 同一个比例。131,072 及以上的窗口不受影响；16K 窗口的摘要输出为 4,096 |
