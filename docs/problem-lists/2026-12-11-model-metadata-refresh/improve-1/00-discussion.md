# 讨论记录与已确认要点（improve-1：模型元数据的事件驱动静默刷新）

> 2026-12-11 与用户讨论，并经 Claude Opus 5.5（high，前端）与 Codex（`gpt-6.2-sol`，xhigh，后端）只读双审收敛。

---

## 1. 背景与核实结果

- **用户痛点**：在 oMLX 设置页里，用户可以随时调整模型的 Context Window（例如从 `1,048,576` 改为更小值以节省显存，或按需调大）。实测本机 `GET http://127.0.0.1:8000/v1/models` 会立刻返回最新的 `max_model_len`（如 `Qwen4-35B-A3B-Uncensored-AD-Q4_K_M` 为 `1048576`）。但 ohbaby 此前只在新增、改连接字段、切换模型或用户手动点击「Detect again」时探测一次，无法及时感知变化。
- **与推理探测的区别**：推理能力（`reasoning effort`）相对稳定，且主动探测需要向对话接口发 `POST`（耗时、耗 token、易撞限流）；上下文窗口和最大输出上限在本地推理引擎和聚合网关上更容易变化，且只需只读 `GET /models`，零 token 成本。
- **统一原则**：用户明确要求「不区分本地服务与云端 API，要做都做」。本机 Magpie（`127.0.0.1:3425`）既转发云端模型也转发本地模型，跨机器局域网 / Tailscale 地址同样存在，统一一套机制最简单可靠。
- **双审关键收敛（2026-12-11）**：
  - **后端评审（Codex `gpt-6.2-sol` xhigh）**与**前端评审（Claude Opus 5.5 high）**独立核实了真实源码并收敛出 6 处必改收口：
    1. 静默刷新**只更新 `detectedContextWindowTokens` 与 `detectedMaxOutputTokens`**，不写 `reasoningCapabilities` 和 `mediaCapabilities`，且**绝不静默删除用户的 `entry.reasoning`**（若缩窗导致 Anthropic 固定思考预算与新上限冲突，静默刷新保留旧值、交由显式发现或用户处理）。
    2. 500 ms 等待预算只放在**真实对话执行点**（`submitPromptWork`）与**独立子代理执行路径**，绝不塞进共享 `resolveRunModel`（避免误伤 `compactSession` 和只读用量估算），且遵守调用方 `AbortSignal`，通知走 fire-and-forget 宿主级广播。
    3. 同路由的 `Detect again` / `selectModelEntry` 不自增 `generation`，因此在同一协调锁内登记静默槽位并允许显式发现同步取消静默写回 token，彻底杜绝迟到静默结果覆盖显式发现。
    4. 静默刷新**默认关闭**，只在真实长驻 `DaemonHttpServer` 与独立交互 TUI 宿主显式启用并随宿主退出取消，避免污染单测、注入 client 和短命 CLI `run`。
    5. 静默刷新成功后，同步清掉 `activeDiscoveries` 中同一路由残留的非 `detecting` 失败原因，防止界面已显示新 `(detected)` 却仍挂着「Detection failed」。
    6. 在 `02` 与 `04` 中明确记录两项客观行为：手填了超大 `maxOutputTokens` 而上游缩窗时如实触发 `Check settings` / `MODEL_TOKEN_LIMITS_INCOMPATIBLE`；以及单进程 `model.json` 写入边界（独立 CLI `/connect` 与运行中 daemon 同时编辑时的共存限制）。

---

## 2. 已确认要点

| 编号 | 决策项 | 结论 | 来源 |
| :--- | :--- | :--- | :--- |
| R1 | 总体策略 | 采用**方案 2：事件驱动 + 短 TTL 静默刷新**。不养常驻空转定时器，不区分本地服务与云端 API，一套机制统一覆盖 | 用户确认（agent 推荐） |
| R2 | 探测与写入边界 | 静默刷新**只执行 `GET /models` 并只更新 `detectedContextWindowTokens` 与 `detectedMaxOutputTokens`**；不写 `reasoningCapabilities` / `mediaCapabilities`，绝不触发 `POST` 推理主动探测，绝不广播 `detecting` 态，绝不静默删除用户 `entry.reasoning`；成功后清掉同路由残留的非 `detecting` 失败原因 | 用户确认 + 双审收敛 |
| R3 | TTL、并发去重与触发时机 | 统一内存 TTL 为 **60 秒**（按 `${resolve(modelJsonPath)}\0${entryId}` 存在进程内存，不写进 `model.json`；同步登记 `inFlight` 支持并发 join；请求完成无论成功失败均计时退避，被取消/陈旧不计时）。默认关闭，仅在长驻 daemon 与独立交互 TUI 显式开启，随宿主关闭取消。三个触发点：① 宿主启动时刷 active 与 subagent 模型；② `GET /v1/settings/models` 时后台静默刷已过期且配置完整的模型（按实际协议、规范化 URL 与真实凭证合并，命中全部目标即停）；③ `submitPromptWork` 与独立子代理执行前检查实际目标模型 | 用户确认 + 双审收敛 |
| R4 | 发消息前的等待预算 | 发起新一轮对话（或独立子代理）前若目标模型已过 TTL，给拿到并提交该条证据的过程**最多 500 ms 等待预算**（并响应调用方取消信号，取消等待不取消共享后台任务）。预算内完成则本轮直接生效；超时放行用旧缓存，后台跑完供下一轮使用；通知走 fire-and-forget 宿主级广播，绝不阻塞发送 | 用户确认 + 双审收敛 |
| R5 | 写盘、通知与保底 | `writeModelEntryMetadata` 用结构相等（`isDeepStrictEqual`）判断无变化则跳过 `persistDocument` 并返回 `false`，仅实际变化才写盘并通知（daemon 走宿主级全工作区广播，独立 TUI 仅依赖既有 `watchFile` 避免重复通知）。探测失败、超时、429 或未匹配模型时保留上次有效值；用户手填值永远优先 | 用户确认 + 双审收敛 |
| R6 | 前端范围 | Web 与 TUI 复用既有 `GET /v1/settings/models` 与 SSE 刷新链路，不新增前端轮询、不改 UI 结构、不改 REST/SDK 契约 | 用户确认 + Opus 5.5 核实 |
| R7 | 冲突与单写方边界 | 若用户手填 `maxOutputTokens` 大于缩窗后的新上限，如实呈现既有 `Check settings` / `MODEL_TOKEN_LIMITS_INCOMPATIBLE`；本轮不引入跨进程文件锁，明示运行中 daemon 与独立 CLI 同时写全局 `model.json` 的共存限制 | 用户确认（双审收敛） |
