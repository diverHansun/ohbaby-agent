# 模型元数据的事件驱动静默刷新

本议题于 2026-12-11 开启，代码基线为 `main@ed8c4081`。

起因是用户在使用本地 oMLX 推理服务时发现：oMLX 允许随时修改模型的 Context Window（修改后 `GET /v1/models` 里的 `max_model_len` 立即反映新值），但 ohbaby 只在新增、改连接字段、切模型或手动点击「Detect again」时探测一次，没有自动刷新机制。同样地，云端网关调整模型窗口或输出上限、或老配置在功能升级后补齐字段时，也会长期停留在旧的探测缓存上。

本议题采用「事件驱动 + 短 TTL 静默刷新」方案：不区分本地服务与云端 API，一套统一机制覆盖全部模型；只做零 token 成本的 `GET /models` 窗口与输出上限刷新，绝不触发高成本的 `POST` 推理主动试探，也绝不悄悄删除或覆盖用户的推理偏好。

相关议题：

- [上下文窗口识别](../2026-12-10-context-window-detection/README.md)：建立了 `GET /models` 的上下文窗口读取（含 `meta.n_ctx` 与 `max_model_len`）和默认输出公式。
- [探测模型的输出上限](../2026-12-10-detected-max-output/README.md)：扩展读取 `detectedMaxOutputTokens`，并在 `improve-2`（`ed8c4081`）补齐了跨协议网关字段兼容。

---

## 1. 范围

**本轮做**：

- 增加**纯 token 上限静默刷新**能力：只发 `GET /models`，只更新 `detectedContextWindowTokens` 与 `detectedMaxOutputTokens`，不触碰 `reasoningCapabilities`、`mediaCapabilities`，绝不发 `POST` 推理试探，不向前端广播 `detecting` 态（避免列表与表单反复闪烁加载圈），也绝不静默删除用户的 `entry.reasoning`。
- 为写回入口 `writeModelEntryMetadata` 增加结构级「无变化跳过写盘与广播」保护（`isDeepStrictEqual`），避免静默刷新造成无意义磁盘重写、缓存失效和 SSE 风暴；并在静默刷新成功后清掉同一路由残留的历史失败原因（`activeDiscoveries` 中非 `detecting` 的旧 `context.reason`）。
- 默认关闭（保护单测、注入 client 和短命非交互命令），仅在长驻 `DaemonHttpServer` 和独立交互 TUI 宿主显式开启，并随宿主关闭取消在途请求。
- 以统一内存 TTL（60 秒，成功与失败均计时以自带退避；同步登记 `inFlight` 支持并发 join）在三类自然时机静默触发：
  1. 真实长驻 daemon / 独立交互 TUI 启动时（后台刷新当前默认模型与独立子代理模型）。
  2. 读取模型列表 `GET /v1/settings/models` 时（后台批量静默刷新已过期且配置完整的模型，按实际端点与凭证合并 `/models` 分页并在全部目标命中后即停；Web 在挂载会话页且已连接时切回窗口的 `reactivate()`、打开设置页与打开模型选择器均已复用该接口）。
  3. 发起新一轮对话（`submitPromptWork`）及独立子代理执行入口前（仅针对该轮实际选中的目标模型；若已超过 TTL，给拿到并提交该条证据的过程最多 500 ms 等待预算，尊重取消信号，超时即放行并用旧缓存，后台跑完供下一轮使用；通知走 fire-and-forget 宿主级广播，不阻塞发送）。
- 刷新失败或模型暂时下线时保留上次有效探测值；用户手填的上下文与输出上限始终优先。

**本轮不做**：

- 不新增常驻后台定时器（`setInterval` 轮询）。
- 不把 `checkedAt` 时间戳写入 `model.json`（只保存在进程内存中）。
- 不区分「本地服务」与「云端 API」做差异化 TTL 或协议特判。
- 不在自动刷新里触发 `POST` 推理主动探测（`probeReasoningCapabilities`），也不随静默刷新改动推理能力或媒体能力。
- 不做跨进程 `model.json` 文件锁或跨进程 TTL 同步（文档中显式标明并发共存限制）。
- 不在收到上下文溢出 400 报错后自动重探重试。
- 不新增前端轮询、不改设置页交互结构或 REST/SDK 契约字段。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-11 | 首轮 | 事件驱动 + 短 TTL 的纯元数据静默刷新 | 已完成并验收 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 | 状态 |
| :--- | :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 讨论记录、双审收敛与已确认要点（R1–R7） | 已完成 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 现状与问题分析（含后端与前端精确代码锚点） | 已完成 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 优化方案与改动面（单个纵切 Stage） | 已完成 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | 上级 `code-cli/` 项目刷新机制对照 | 已完成 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试策略、关键场景与验收标准 | 已完成 |
| 05-implementation-acceptance.md | 实施验收，实施完成后由验收模式写入 | 预留 |

---

## 4. 实施契约

本目录文档为规划期产物，供用户终审确认后在独立实施会话中按 `02` 动手、按 `04` 验证。规划会话不写产品代码。
