# 方案与改动面（improve-1：模型元数据的事件驱动静默刷新）

> 决策见 [00](./00-discussion.md)，现状见 [01](./01-problem-analysis-and-current-state.md)。本方案面向后续实施会话，规划期不写代码。

---

## 2.1 方案总览

不引入常驻轮询定时器，也不区分本地与云端，在 `packages/ohbaby-agent/src/config/llm/` 下新增一个极简的**纯 token 上限静默刷新模块**（`metadata-refresh.ts`：60 秒内存 TTL + 同步 `inFlight` 去重与 join + 显式发现互斥取消 + 端点分页合并），默认关闭、仅在长驻宿主（`DaemonHttpServer` 与独立交互 TUI）显式开启，并接到三个精确的触发点：

```text
显式开启的宿主：DaemonHttpServer / 独立交互 TUI（单测、短命 CLI 默认关闭；关闭时统一 abort）
  ├─ 1. 宿主启动                   ──▶ 后台刷新 active + 独立 subagent 模型
  ├─ 2. GET /v1/settings/models    ──▶ 立即返回当前列表 + 后台按端点合并刷新过期条目
  └─ 3. 对话 / 独立子代理执行点    ──▶ 仅 submitPromptWork / 独立 subagent 解析前，
        （不放进共享 resolveRunModel）  过期时 join/等待至多 500ms（响应 Stop 取消，超时放行）
                                            │
                                            ▼
                  GET /models（仅取 contextWindowTokens & maxOutputTokens）
                  同步登记 inFlight → 失败/未匹配保留旧值并计 60s 退避
                                            │
                                            ▼
          writeModelEntryMetadata（preserveUserReasoning: true + isDeepStrictEqual 短路）
          · 不写 reasoningCapabilities / mediaCapabilities
          · 若缩窗会导致删除用户 entry.reasoning，跳过本次写回保留旧证据
          · 无结构变化直接 return false，不写盘、不失效
          · 成功后清理 activeDiscoveries 中同路由非 detecting 的旧 context.reason
                                            │ 顺序：写盘 → 记 checkedAt → 清 inFlight → 仅变化时通知
                                            ▼
         fire-and-forget 通知（daemon 走宿主级全工作区广播；独立 TUI 走既有 watchFile）
                                            │
                                            ▼
      Web/TUI 经既有 SSE 自动平滑刷新占位文字与上下文占比环（约 1 秒内）；下一轮用新预算
```

---

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
| :--- | :--- | :--- | :--- | :--- |
| 刷新驱动方式（R1） | 事件驱动 + 60s 内存 TTL，默认关闭、仅长驻宿主开启 | 空载 0 请求、不污染单测与短命命令；切回窗口/开设置页/发消息即可拿新值，无需管定时器 | 后台 `setInterval` 轮询；通用构造器无条件开启 | 既不发消息也不切窗口/开设置页时，静态页面不会自发跳动；短命 `ohbaby run` 本轮不参与等待 |
| 写入范围与用户意图保护（R2） | 静默刷新**只写 `contextWindowTokens` 与 `maxOutputTokens`**；`writeModelEntryMetadata` 支持 `preserveUserReasoning: true`，若新上限导致 `validateEntryReasoning` 失败则放弃本次写回 | 严格聚焦动态 token 上限，避免误删用户 `entry.reasoning`、避免目录缺媒体字段把已知媒体覆盖成 `unknown`、避免打断 `ModelEditor` 表单与推理档位 | 顺带写入目录推理能力和媒体能力；沿用静默删 `entry.reasoning` 行为 | 极少数 Anthropic 固定思考预算与缩窗冲突的条目，需用户手改或点「Detect again」解决 |
| 与显式发现的同路由互斥（R2） | 在 `coordinateModelConfig` 锁内维护每条目静默槽位（key = `${resolve(modelJsonPath)}\0${entryId}`，值含 `routeKey`、`generation`、`checkedAt`、`inFlight`、`cancelToken`）；`startModelEntryDiscovery` 启动时同步取消该条目静默 token | `Detect again` / `selectModelEntry` 不自增 `generation`，仅靠 `generation + routeKey` 拦不住同路由迟到静默回包；取消单条 token 不影响同组其他条目 | 仅靠 `generation + routeKey` 校验 | 多维护一个每条目取消标记；陈旧或被取消的任务不更新 `checkedAt`、不清理已被替换的新槽位 |
| 清理残留的旧失败提示（R2） | 静默刷新成功拿到有效上下文窗口后，若 `activeDiscoveries` 中存在同 `generation + routeKey` 且非 `detecting` 的旧状态，将其 `context` 更新为 `{ status: "identified" }`（清除旧 `reason`） | 解决「oMLX 关机时点 Detect again 留下失败提示，重启后静默刷新成功但编辑页仍报错」的矛盾，且全程不设 `detecting` | 完全不碰 `activeDiscoveries` | 需一个轻量内部辅助函数只做非 `detecting` 的 `context.reason` 清理 |
| 无变化短路（R5） | `writeModelEntryMetadata` 在变更前克隆条目、变更后用 `node:util` 的 `isDeepStrictEqual` 比对语义是否变化，无变化跳过 `persistDocument` 并返回 `false` | 比 `JSON.stringify` 更可靠（不受对象键序影响）；一处改动消除无意义写盘、缓存失效、TUI `watchFile` 误唤醒与 Web SSE 风暴 | `JSON.stringify` 比较；只在刷新调用方手写字段 diff | 首次补齐 `detectedRouteKey` 或合法清空 `detectedMaxOutputTokens` 仍属真实变化会写盘；已有 `readModelDocument` 清理的旧数据不借机偷偷迁移 |
| 并发去重与防循环顺序（R3） | 发起网络 I/O 前（锁外执行 `outsideModelConfigCoordination`）同步为每个目标条目登记 `inFlight`；并发到达者（如 `focus` + `visibilitychange` 双 GET、或刷新中途发消息）**join 同一个 `inFlight` Promise**；执行顺序固定为：`写回 → 记 checkedAt → 仅在仍为己槽时清 inFlight → 仅 changed 时 fire-and-forget 通知` | 彻底消灭并发双发和 SSE 重拉循环；发消息撞上正在跑的后台刷新可直接复用结果 | 见 `inFlight` 直接跳过返回；先通知再记 `checkedAt` | 慢上游（如 15s）在途期间，多个连续 turn 可各自等待至多 500 ms join 同一任务（上游 HTTP 仍保证 60s 内只发 1 次） |
| 500 ms 等待预算挂载点（R4） | 仅放在 `submitPromptWork`（`ui-inprocess.ts:5331–5338`）及独立子代理执行点（`subagent-model.ts`），**不放进共享 `resolveRunModel`**；尊重调用方 `AbortSignal` 并 `clearTimeout`（取消等待不取消共享任务）；`notify` 在等待链外 fire-and-forget | `resolveRunModel` 还被 `compactSession`、压缩后用量估算和父快照兜底复用，不改共享函数可保证只读与压缩路径零等待；且按会话实际选中模型（非盲取 active）刷新 | 塞进 `resolveRunModel`；在 `beforePromptSubmit` 过早刷新 | 需在 `submitPromptWork` 先轻量解析目标 `entryId`（复用 `model-document.ts:593–617` 规则） |
| 端点合并拉取（R3） | 在 `context-window-probe.ts` 抽一个接收目标模型 ID `Set<string>` 的分页拉取 helper，按 `(interfaceProvider, normalizedMetadataUrl, actualResolvedApiKey)` 分组；**所有目标模型均命中即提前停止翻页**，不缓存全量目录；20 页上限保护仅用于后台批量刷新，不影响单模型显式探测 | 同一 Magpie / oMLX 端点下多条目共享一次 `/models`（单页 N→1），又避免无意义拉完全部翻页；按真实凭证分组防止同 env 名不同值串台 | 逐条目发 GET；强制拉完整目录并缓存；全局 20 页上限破坏单模型显式探测 | 分页中途某页失败或达 20 页上限时：前几页已命中的条目照常更新，未命中的条目按失败保留旧值并记退避 |
| 宿主级通知分工（R5） | Daemon 模式所有触发点（启动、`GET /v1/settings/models`、对话/子代理执行）统一回调宿主级 `DaemonHttpServer.notifySettingsChanged(["model"])`（不绑定在首个抢到 `inFlight` 的局部回调上）；独立交互 TUI 不额外直推，仅依赖 `core-api-factory.ts` 既有的 `watchFile` | Daemon 下跨工作区空闲会话的上下文占比环也能同步更新；独立 TUI 避免 `onDiscovery` + `watchFile` 双重通知；单工作区无 `instanceStore` 模式保持 REST 404 且若启用则只通知 `this.options.backend` | 执行点只调当前 workspace 的 `notifySettingsChanged`；独立 TUI 同时直推和 `watchFile` | 需要把宿主级 `onModelMetadataChanged` 回调和 `shutdownSignal` 显式透传给 `createPersistentUiBackendClient` |

---

## 2.3 分阶段实施（同一轮内单个纵切 Stage）

### Stage 1：无变化短路 + 纯 token 上限静默刷新 + 长驻宿主三处接入

- **目标**：实现默认关闭、长驻宿主显式开启的 60s 内存 TTL 静默刷新，补齐并发/同路由互斥/防循环/残留错误清理，接通三处精准触发点，并保持前端零生产代码改动。
- **改动文件清单**：
  1. `packages/ohbaby-agent/src/config/llm/writer.ts`
     - `writeModelEntryMetadata` 新增可选参数 `preserveUserReasoning?: boolean`：
       - 当 `preserveUserReasoning` 为 `true` 时，先在克隆的条目副本上应用变更并执行 `validateEntryReasoning`；若抛 `ConfigError`（如 Anthropic 固定思考预算与缩窗后的默认输出冲突），直接放弃本次写回并返回 `false`，不删除 `entry.reasoning`。
       - 变更前后使用 `isDeepStrictEqual`（`node:util`）做结构对比，无实际变化直接返回 `false`，不调用 `persistDocument`、不触发 `LLMConfigManager.invalidate()`。
     - `deleteModelEntry`（`writer.ts:594`）和连接字段改动（`writer.ts:425–450`）同步清理/失效对应条目的静默刷新内存槽位。
  2. `packages/ohbaby-agent/src/config/llm/context-window-probe.ts`
     - 抽出共享分页拉取 helper（接受 `models: ReadonlySet<string>`、实际 `apiKey`、`baseUrl`、`interfaceProvider`、`signal` 与可选 `maxPages`）：按 `has_more` 翻页，每命中一个目标就记录结果，**全部目标命中后立即停止翻页**；保留原有 15s 总超时与重复 URL 保护。
     - `probeContextWindow` 复用该 helper（单模型、不设 `maxPages` 上限，行为与现有完全一致）。
  3. `packages/ohbaby-agent/src/config/llm/apply-active-model-config.ts`
     - `startModelEntryDiscovery` 启动时在 `coordinateModelConfig` 锁内同步取消对应条目的静默刷新 token；Phase 1 结束且 `current()` 仍为真时，同步刷新该条目的 `checkedAt`。
     - 暴露最小内部辅助函数：查询某条目是否处于显式 `detecting`，以及在静默刷新成功后清理同 `generation + routeKey` 且非 `detecting` 的旧 `context.reason`。
  4. `packages/ohbaby-agent/src/config/llm/metadata-refresh.ts`（新增小模块）与 `packages/ohbaby-agent/src/index.ts`
     - 维护内存状态表（按 `${resolve(modelJsonPath)}\0${entryId}`），存储 `{ routeKey, generation, checkedAt, inFlight, cancelToken }`。
     - 导出：
       - `refreshModelEntryMetadataIfStale(id, options)`：单条目 60s TTL 静默刷新；同步登记 `inFlight`（并发直接 join）；网络在 `outsideModelConfigCoordination` 外执行；仅写 `contextWindowTokens` 与 `maxOutputTokens`（显式 `preserveUserReasoning: true`，匹配行缺少输出字段按上一议题 M3 传 `null` 清理旧输出，未匹配或失败保留旧值）；支持 `waitBudgetMs`（`Promise.race` + `clearTimeout` + 尊重调用方 `waitSignal` 而不取消共享任务）和宿主级 `onChange`（仅 `writeModelEntryMetadata` 返回 `true` 且清理旧 `context.reason` 后 fire-and-forget 调用）。
       - `refreshStaleModelMetadata(options)`：批量刷新全部配置完整的过期条目（或指定条目 ID 列表，如 active + subagent），跳过显式 `detecting` 条目，对已在途的条目直接 join，剩余过期条目按 `(interfaceProvider, normalizedMetadataUrl, actualResolvedApiKey)` 合并调用分页 helper（带 `maxPages = 20` 保护），各条目独立校验各自的 `cancelToken + generation + routeKey` 写回。
       - `cancelSilentModelMetadataRefresh(id, options)` / `disposeSilentModelMetadataRefreshes(modelJsonPath?)`：供显式发现、条目删除和宿主退出清理调用。
  5. `packages/ohbaby-server/src/protocols/web/routes/global-settings.ts`
     - `GET /v1/settings/models` 立即返回 `await readModelSettings()`；当宿主启用了静默刷新时，后台触发 `void refreshStaleModelMetadata({ signal, onChange: () => ctx.notify(["model"]) })`（不阻塞 GET 响应）。
  6. `packages/ohbaby-server/src/runtime/daemon/server.ts` 与 `packages/ohbaby-server/src/runtime/daemon/main.ts`
     - 在 `DaemonHttpServer` 选项中显式增加 `enableSilentModelMetadataRefresh?: boolean`（默认 `false`，仅在真实 daemon 启动入口 `daemon/main.ts` 置为 `true`）。
     - 启用时：daemon 启动完成后后台刷一次 active + 独立 subagent 模型；`stop()` / 关闭时通过宿主 `AbortController` 取消所有在途静默刷新；向各工作区 backend 透传宿主级 `onModelMetadataChanged`（调 `this.notifySettingsChanged(["model"])`，单工作区无 `instanceStore` 时回退 `this.options.backend`）与 `shutdownSignal`。
  7. `packages/ohbaby-agent/src/host/core-api-factory.ts`
     - 仅当 `watchModelConfig === true`（真实独立交互 TUI，排除短命 `ohbaby run` 与默认单测）时启用静默刷新：启动时后台刷 active + 独立 subagent 模型，不传额外 `onChange`（完全复用 L89–L103 既有 `watchFile` 推送，零重复通知），并在 host `dispose()` 时取消在途静默刷新。
  8. `packages/ohbaby-agent/src/adapters/ui-inprocess.ts` 与 `packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-model.ts`
     - 仅在宿主启用了静默刷新时：
       - `submitPromptWork`（L5331–L5338 之前）按 `model-document.ts:593–617` 解析本轮目标 `entryId`，调用 `await refreshModelEntryMetadataIfStale(entryId, { waitBudgetMs: 500, waitSignal: submitOptions.signal, signal: hostShutdownSignal, onChange: hostNotify })`，随后再调原 `resolveRunModel`。共享 `resolveRunModel` 本身不变（`compactSession` 与只读估算零等待）。
       - 独立子代理路径（`createSubagentModelResolver`）仅在配置了独立 `subagentModel` 时对子代理 `entryId` 执行同样 500 ms 等待预算，随后保持 `modelClients.resolveSubagent` 原有同步读选择与配置的语义；继承父快照时不再刷新。
- **完成定义（DoD）**：对应 [04](./04-test-and-acceptance.md) 中的全部单元、集成、前端与端到端验收项通过，且现有全量回归绿灯。

---

## 2.4 按包/目录的改动面

| 包/目录 | 新增 | 修改 | 删除 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `packages/ohbaby-agent/src/config/llm/` | `metadata-refresh.ts` + 单元/集成测试 | `writer.ts`、`context-window-probe.ts`、`apply-active-model-config.ts` | 无 | TTL/inFlight 状态、端点合并分页、无变化短路、同路由取消、清旧失败原因 |
| `packages/ohbaby-agent/src/adapters/` & `host/` | 无 | `ui-inprocess.ts`、`subagent-model.ts`、`core-api-factory.ts` | 无 | 接通 `submitPromptWork`、独立 subagent 执行点与独立交互 TUI 启停 |
| `packages/ohbaby-agent/src/index.ts` | 无 | 导出静默刷新与清理函数 | 无 | 供 `ohbaby-server` 调用 |
| `packages/ohbaby-server/src/` | 无 | `routes/global-settings.ts`、`runtime/daemon/server.ts`、`runtime/daemon/main.ts` | 无 | 真实 daemon 显式启用、全工作区广播、关闭取消与 `GET /v1/settings/models` 触发 |
| `apps/ohbaby-web/` | 补充集成测试 | 无生产代码改动 | 无 | 复用现有 `reactivate()` / `useSettingsResource` / SSE 链路 |
| `packages/ohbaby-sdk/` | 无 | 无 | 无 | 契约零变更 |
| `packages/ohbaby-cli/` | 无 | 无 | 无 | 独立 TUI 复用 `core-api-factory` 的 `watchModelConfig: true` 与 `watchFile` |

---

## 2.5 API / 协议 / 迁移与兼容

- **REST / JSON-RPC / SDK**：无新增或修改字段，完全向后兼容；单工作区无 `instanceStore` 模式继续对 `/v1/settings/*` 返回 404。
- **`model.json` 持久化格式**：无新增字段（`checkedAt` 仅存进程内存），无需数据迁移，旧版本可直接读取。
- **单写方与跨进程共存边界**：
  - `model.json` 的协调锁和 `generation` 仅在单进程内生效，`persistDocument` 通过整体原子重命名落盘。
  - 当长驻 daemon 正在运行时，Web 与远程 TUI 的模型编辑均经由同一 daemon 串行化；若用户同时另开独立本地 CLI `/connect` 编辑全局 `model.json`，且恰与 daemon 静默刷新写回并发，仍存在最后写入覆盖风险（因为无变化短路大幅压缩了写入频率，但未在协议层彻底消除）。本轮不引入跨进程文件锁，作为已知共存边界明示。

---

## 2.6 风险与回滚

| 风险 | 影响 | 应对 |
| :--- | :--- | :--- |
| 窗口静默缩小与用户手填 `maxOutputTokens` 冲突（如手填 `131,072`，oMLX 窗口缩到 `65,536`） | 原本可用的模型变为 `Check settings`，发消息抛 `MODEL_TOKEN_LIMITS_INCOMPATIBLE` | 这是如实反映上游新窗口的预期行为，不删用户手填值；用户在设置页看到明确警告后调小输出上限即可（04 T14b 覆盖） |
| 窗口静默缩小与 Anthropic 固定思考预算冲突 | 若沿用 `writer.ts` 旧逻辑会静默删掉用户 `entry.reasoning` | 静默刷新传 `preserveUserReasoning: true`，遇到 `validateEntryReasoning` 冲突时放弃本次静默写回，保留旧证据，交由显式「Detect again」或用户编辑处理（04 T14c 覆盖） |
| `focus` + `visibilitychange` 并发双 GET，或变化推 SSE 引起二次 GET | 重复打上游或死循环 | 同步登记 `inFlight` 让并发者 join；写回后先更新 `checkedAt`、清己槽再通知，第二次 GET 命中 60s TTL 直接跳过（04 T8/T8b 覆盖） |
| 慢上游（如 15s）在途期间多次发消息 | 每次发消息仍可能各自等待至多 500 ms | 均 join 同一个 `inFlight`，上游 HTTP 60s 内仍只发 1 次；单次等待封顶 500 ms 且响应 Stop 取消；失败/超时后记 60s 退避 |
| 同路由显式「Detect again」与在途静默刷新竞态 | 迟到的静默回包覆盖显式结果 | 在 `coordinateModelConfig` 锁内由 `startModelEntryDiscovery` 同步取消静默 token，迟到写回被拦截且不更新新任务 TTL（04 T7b 覆盖） |
| 静默刷新成功后 `activeDiscoveries` 仍挂旧失败原因 | 编辑页显示新 `(detected)` 却仍提示「Detection failed」 | 静默刷新成功拿到有效上下文时，清理同路由非 `detecting` 的旧 `context.reason`（04 T15b 覆盖） |
| 单测或短命 `ohbaby run` 意外发外网请求 / 15s 定时器拖住退出 | CI 抖动或 CLI 退出卡顿 | 默认关闭，仅真实 daemon 与独立交互 TUI 显式开启；宿主关闭时 abort 全部在途任务并 `clearTimeout`（04 T13b 覆盖） |
| 轮次运行中后台刷新改了窗口（已有现象） | 顶部上下文环可能先按新窗口显示，再被正在跑的旧快照本轮更新短暂盖回旧值 | 本轮快照不变以保安全，轮次结束后即恢复新窗口（04 T15 接受该边界） |
| 静默刷新恰好撞上用户正在提交 `PATCH` 设置（已有现象） | `settings-layer` 的 `write()` 会作废写入前发出的读请求，前端缓存可能暂留旧值直到下次切回窗口 | 低概率无数据丢失，已在 04 回归项记明 |

**回滚**：单次提交，整体回滚即恢复原有行为，对 `model.json` 和会话数据无任何残留影响。

---

## 2.7 与 00 边界对齐检查

- 00 R1（统一事件驱动 + 短 TTL，不区分本地/云端）→ 见 2.1、2.2。
- 00 R2（仅 `GET /models`、只写 token 上限、不删用户 `entry.reasoning`、不闪 `detecting`、清同路由旧失败原因）→ 见 2.2、Stage 1。
- 00 R3（60s 内存 TTL + 同步 `inFlight` join + 默认关闭仅长驻宿主开启 + 端点合并命中即停）→ 见 2.2、2.3。
- 00 R4（仅 `submitPromptWork` 与独立子代理前 500 ms 预算，尊重取消信号，通知 fire-and-forget）→ 见 2.2、2.3。
- 00 R5（`isDeepStrictEqual` 无变化短路、daemon 全工作区广播 / 独立 TUI 走 `watchFile`、失败保旧值）→ 见 2.2、2.3。
- 00 R6（前端零生产代码改动）→ 见 2.4、2.5。
- 00 R7（手填输出缩窗冲突如实告警、跨进程单写方边界明示）→ 见 2.5、2.6。

---

## 2.8 不在本轮

- 可配置的 TTL 参数、按触发点区分 TTL（如对批量 GET 采用更长 TTL 或只刷活跃会话模型，后续若用户配了极多云端条目撞限流再作为独立优化考虑）。
- 跨进程文件锁、跨进程共享 `checkedAt` 文件或 `If-None-Match` ETag 缓存。
- 上下文溢出报错（400）后的自动重探与自动重试。
- 常驻后台轮询定时器。
