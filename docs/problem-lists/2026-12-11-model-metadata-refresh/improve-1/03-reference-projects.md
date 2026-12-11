# 参考项目（improve-1：模型元数据的事件驱动静默刷新）

> 2026-12-11 由只读子代理核查上级目录 `/Users/hansun025/Projects/code-cli/` 下 9 个项目，重点看动态模型元数据（尤其是 `context_window` / `max_model_len` / `n_ctx`）的刷新触发、TTL 缓存、防抖与失败保底做法。

---

## 1. 对照表

| 项目 | 常驻后台定时器 | 触发时机与缓存策略 | 变化检测与失败保底 | 溢出报错后重探 |
| :--- | :--- | :--- | :--- | :--- |
| **opencode** | 有（本地插件 30s，models.dev 5m） | `local.ts` 共享本地插件框架（vLLM / LM Studio / Ollama）按 30s 轮询 + 信号量 + TTL；配置/凭证变更立即刷 | JSON hash 比对（无变化不重载）；失败保留上次成功结果 | 否 |
| **codex** | 有（`app-server` 每 4m30s） | 磁盘缓存 5m TTL（`models_cache.json`）+ 会话启动 / turn / 模型选择器按 `OnlineIfUncached` 触发 + 响应头 `x-models-etag` | ETag 匹配直接续期 TTL，变化才在线重拉 | 否 |
| **deepseek-harness** | 官方列表有（10m）；自定义网关无 | 官方列表首次访问懒启动（最多等 5s），之后过 TTL（10m）触发 stale-while-revalidate 后台刷新；自定义网关仅手动拉取 | 深比较无变化不通知；失败保留上次有效值 | 否 |
| **pi** | 否 | 启动（允许联网时）、打开模型选择器、`/login`、`/llama` 显式装卸载；远程目录 4h TTL + ETag，本地 `llama.cpp` 刷 `/models` 且仅对已加载模型查 `/props` | 304 续期；不唤醒未加载本地模型 | 否 |
| **claude-code** | 否 | CLI 启动时 fire-and-forget 拉一次官方 Anthropic `/v1/models` 写入本地缓存 | `!isEqual` 比对无变化不重写磁盘 | 否 |
| **kimi-code** | 有（6h `setInterval`） | 启动刷新 + 6 小时周期刷新 | — | 否 |
| **minimax-code** | 否 | 内置快照 + 本地缓存 + 按需后台 ETag 刷新 | ETag 协商 | 否 |
| **Step-Code / ZCode** | 否 | 登录 / 启动 / 设置动作刷新，无后台轮询 | — | 否 |

---

## 2. 本议题的取舍

| 做法 | 借鉴来源 | 在 ohbaby 中的取舍理由 |
| :--- | :--- | :--- |
| **事件驱动 + 内存 TTL，不上常驻定时器** | `pi`、`codex` 的 `OnlineIfUncached`、`deepseek-harness` 的 stale-while-revalidate | ohbaby 统一覆盖本地与云端，不养空转定时器即可避免挂机打云端 API；配合 Web 切回窗口 `reactivate()` 与发消息前检查，比 5 分钟定时器响应更快 |
| **发消息前给 500 ms 极短等待预算** | 借鉴 `deepseek-harness` 首载短超时阻塞、超时回退缓存的思路，收敛为 500 ms | 解决「刚在 oMLX 调小窗口，第一条消息就撞旧上限」的真实痛点，同时把慢网最坏延迟封死在 500 ms 内 |
| **无变化不写盘、不发通知** | `opencode` hash 比对、`deepseek-harness` 深比较、`claude-code` `!isEqual` | 防止 Web 的 `watch("models")` 产生无效重拉循环，并消除独立 TUI `fs.watchFile` 的误触发 |
| **失败保留上次有效值** | `opencode`、`deepseek-harness`、`pi` | oMLX 暂时关停或云端偶发抖动时，不破坏既有配置 |
| **不按本地/云端分套逻辑** | —（不照搬 `opencode` 拆出独立 `local.ts` 插件） | ohbaby 中 Magpie、Tailscale、局域网都会打破「localhost = 本地」的假设，统一 60s TTL 更简单可靠 |
| **不做 ETag / 磁盘时间戳持久化 / 溢出重探** | 全部 9 个项目均不做溢出重探；ETag 仅适用于支持协商的特定服务端 | YAGNI：oMLX 和多数兼容网关不返回 ETag，内存 `checkedAt` 已满足单 daemon 场景 |
