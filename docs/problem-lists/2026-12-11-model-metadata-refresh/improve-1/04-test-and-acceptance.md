# 测试与验收（improve-1：模型元数据的事件驱动静默刷新）

> 方案见 [02](./02-optimization-plan-and-change-scope.md)。测试围绕真实风险（静默不删用户配置、同路由竞态、防循环与并发 join、只读与压缩零等待、默认不联网、前端无闪烁与草稿安全），不为覆盖率堆砌无意义用例。

---

## 4.1 测试范围

| 类型 | 覆盖重点 |
| :--- | :--- |
| 单元 | `writeModelEntryMetadata` 结构无变化短路（含纯键序重排）与 `preserveUserReasoning`；60s TTL / 失败退避 / 同步 `inFlight` join；端点合并（命中即停、多页、20 页上限、真实凭证分组、后页部分失败）；仅写 token 上限不碰推理/媒体、不触发 `POST` |
| 集成（后端） | 启动触发与关闭取消（及单测/注入 client/短命 `run` 默认零外网）；`GET /v1/settings/models` 并发双 GET 与防 SSE 循环；同路由「Detect again」与静默迟到回包竞态；发消息前 500 ms 预算（快/慢/Stop 取消/非 active 会话模型）；只读与手动 `compact` 零刷新；独立子代理路径；跨工作区 SSE 广播与单工作区无 `instanceStore` 行为；独立 TUI 不重复通知；运行中轮次快照隔离 |
| 集成（前端 Web / TUI） | 静默刷新零加载圈；旧失败提示随静默成功清除；SSE 更新后 `ModelEditor` 草稿不丢失、placeholder 更新；手填输出与缩窗冲突如实显示 `Check settings`；TUI `/connect` 草稿安全 |
| 端到端（本地实测） | 本地模拟或真实 oMLX 修改 `max_model_len` 后，切回 Web 或直接发消息验证自动拿到新窗口 |

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 |
| :--- | :--- | :--- | :--- |
| T1 | `writeModelEntryMetadata` 传入语义完全相同的探测值（含对象键序重排但结构一致） | 单元 | `isDeepStrictEqual` 判无变化，返回 `false`，不重写 `model.json`，不调用 `LLMConfigManager.invalidate()` |
| T2 | `writeModelEntryMetadata` 任一探测值真实变化（上下文变小/变大、输出上限变更或匹配行不再报告时传 `null` 清理、首次补齐 `detectedRouteKey`） | 单元 | 返回 `true`，原子写盘并触发 `invalidate()` |
| T3 | 静默刷新单条目（首次或过 60s TTL） | 单元 | 只发起 `GET /models`；绝不调用 `probeReasoningCapabilities`（无 `POST`）；不写 `reasoningCapabilities` / `mediaCapabilities`（保留已有媒体能力不被 `unknown` 覆盖）；不向 `activeDiscoveries` 写 `detecting` |
| T4 | 静默刷新 TTL 命中（60s 内重复触发） | 单元 | 直接跳过，不发任何 HTTP 请求 |
| T5 | 静默刷新失败退避（500 / 429 / 断网 / 超时 / `model-not-found`） | 单元 | 保留已有 `detectedContextWindowTokens` 与 `detectedMaxOutputTokens` 不清空；不调用 `onChange`；记录 `checkedAt`，60s 内不再打上游 |
| T6 | 批量刷新端点合并：4 个模型共享同一 `(interfaceProvider, normalizedMetadataUrl, actualApiKey)`，覆盖单页、多页与不同真实凭证（即便 `apiKeyEnv` 同名） | 单元 | 同组单页仅发 1 次上游 GET、多页走 1 条分页链且 4 个目标全部命中即提前停止翻页；不同真实凭证分开请求；超过 20 页上限或后页失败时，前页已命中条目可正常更新，未命中条目保留旧值并计退避；单模型显式 `probeContextWindow` 不受 20 页限制 |
| T7 | 并发与路由/删除竞态：条目已有显式 `startModelEntryDiscovery` 在途时触发静默刷新；静默在途期间用户改连接字段、换 key 或删除条目 | 集成 | 显式在途时静默直接跳过且不中止显式任务；改路由/换 key/删除后，迟到静默回包被丢弃且不影响同组其他条目，也不更新新任务 TTL |
| T7b | 同路由显式「Detect again」/ 切换模型与迟到静默刷新竞态（`generation + routeKey` 相同，静默回包在显式完成后晚到并等锁） | 集成 | `startModelEntryDiscovery` 在锁内取消了该条目静默 token，迟到静默写回被拦下，不覆盖显式探测结果、不污染新槽位 TTL |
| T8 | `GET /v1/settings/models` 变更与防 SSE 循环：上游窗口由 `1,048,576` 改为 `65,536` | 集成 | 首次 GET 立即返回旧值并后台刷新；写盘后仅触发 1 次宿主广播；随后 Web 重拉的第二次 GET 返回 `65,536` 且因 TTL 有效不再发上游请求（总计 1 次上游 GET） |
| T8b | `GET /v1/settings/models` 并发双 GET + 中途发消息 join（模拟切回标签页 `focus` + `visibilitychange` 同时到达，且上游可控延迟） | 集成 | 两次并发 GET 与中途发消息全部 join 同一个 `inFlight` Promise，上游只收到 1 次 `GET /models`，发消息在预算内直接拿到更新后的窗口 |
| T9 | `GET /v1/settings/models` 无变化场景 | 集成 | 上游返回相同窗口时，不写盘、不触发通知（0 次 SSE） |
| T10 | `submitPromptWork` 前刷新（快上游 < 500 ms）：覆盖会话选中了非 active 模型，上游窗口由 `1,048,576` 缩为 `32,768` | 集成 | 500 ms 内完成刷新并写盘，**本轮**实际发出的请求快照与 `RunModel` 直接使用 `32,768` 窗口及收紧后的默认输出 |
| T11 | `submitPromptWork` 前刷新（慢上游 > 500 ms，如延迟 1.5s）与 Stop 取消 | 集成 | 正常发送在 ~500 ms 放行并用旧缓存，后台跑完后下一轮用新窗口；等待期间收到 `submitOptions.signal` 取消时立刻退出等待，且不中止共享后台刷新；`onChange` 通知不阻塞发送 |
| T11b | 非发消息路径零刷新与运行中轮次隔离 | 集成 | 只读用量查询、手动 `compactSession`、压缩后估算均不触发 500 ms 等待和静默刷新；轮次运行中若后台刷新改了 `model.json`，正在跑的这一轮请求快照保持旧窗口，下一轮才用新窗口 |
| T12 | 独立子代理模型（`subagentModel` 指向非 active 条目）过期后启动子代理，及继承父快照场景 | 集成 | 独立子代理路径走 60s TTL + 500 ms 预算拿到新窗口；继承父快照时不重复刷新 |
| T13 | Daemon 启动、跨工作区广播与独立交互 TUI 通知去重 | 集成 | 真实 daemon 启动后台刷新 active + 独立 subagent（历史缺 `detectedMaxOutputTokens` 条目被补齐），变化时经宿主广播通知所有已加载工作区（跨工作区空闲会话均收到 `context.window.updated`）；单工作区无 `instanceStore` 模式 `/v1/settings/models` 仍为 404；独立交互 TUI 仅经 `watchFile` 触发一次 `model.invalidated`（不重复通知） |
| T13b | 默认不联网与宿主退出取消 | 集成 | 默认构造的 `createCoreAPIHost`、`DaemonHttpServer`、注入 client、短命 `ohbaby run` 与 `serve status` 均不发静默外网请求；启用静默刷新的宿主在慢请求在途时执行 `stop()` / `dispose()`，所有在途请求与定时器被立即取消，不挂起退出、不在退出后落盘 |
| T14 | 用户手填上下文优先：条目已手填 `contextWindowTokens: 65536`，上游窗口变为 `262144` | 集成 | `detectedContextWindowTokens` 更新为 `262144`，有效窗口仍为 `65,536` |
| T14b | 用户手填 `maxOutputTokens: 131072`（未填上下文），上游窗口从 `1,048,576` 缩为 `65,536` | 集成 | 探测值正常更新为 `65,536`，不删用户手填值；列表行出现 `Check settings`，编辑页显示预算警告，发消息如实抛 `MODEL_TOKEN_LIMITS_INCOMPATIBLE` |
| T14c | 用户保存了 Anthropic 固定思考预算，上游静默缩窗会导致 `validateEntryReasoning` 报错 | 集成 | 静默刷新（`preserveUserReasoning: true`）放弃本次冲突写回，**绝不删除用户的 `entry.reasoning`**，保留旧探测值等待显式处理 |
| T15 | Web 前端：静默刷新期间、完成跳变与草稿保护 | 集成（Web） | 刷新期间 `ModelsSection` 零 `Detecting` 加载圈；窗口变化后约 1 秒内（SSE + 50 ms 合并）`ModelEditor` placeholder 从旧值平滑跳变为新 `(detected)` 值且不覆盖未保存草稿、不跳光标；聊天页顶部上下文占比环按新窗口重算（接受轮次运行中短暂显示新窗口再被本轮实时用量刷新回旧快照的既有边界） |
| T15b | Web 前端：清理残留旧失败提示 | 集成（Web + 后端） | 模拟上游离线点「Detect again」留下 `Detection failed` 后，上游恢复并触发静默刷新成功；编辑页显示新 `(detected)` 且不再残留 `Context window: Detection failed. Try again.` |
| T16 | TUI `/connect`：收到静默刷新触发的 `model.invalidated` | 集成（TUI） | 占位文字自动更新，正在编辑的本地草稿不被覆盖 |
| T17 | 本地端到端视觉验收（oMLX 或本地兼容 mock 服务） | E2E（浏览器） | 初始探测到 `1,048,576 (detected)`；在服务端调小为 `65,536`；切回已连接会话页的浏览器标签页或直接发一条消息，无需手动点「Detect again」，约 1 秒内即可看到 `65,536 (detected)`，控制台 0 报错 |

---

## 4.3 回归清单

- `packages/ohbaby-agent/src/config/llm/__tests__/` 全量测试通过（含 `model-entry-refresh-race`、`model-entry-discovery`、`model-entry-probe`、`model-settings-automation`、`session-model-config`）。
- `packages/ohbaby-server/src/app/settings-global.integration.test.ts` 与 daemon 启动/单实例/关闭测试通过。
- `tests/integration/core/context/detected-max-output.integration.test.ts` 通过。
- Web `SettingsDialog.integration.test.tsx`、`model-numeric-input.integration.test.tsx`（含 `PATCH` 并发读写缓存回归注意项）与 TUI `connect-panel.unit.test.tsx`、`bin.unit.test.ts` 通过。

---

## 4.4 验收标准

| 项 | 标准 |
| :--- | :--- |
| 自动化测试 | 新增 T1–T16（含 T7b/T8b/T11b/T13b/T14b/T14c/T15b）全部通过；`pnpm test:unit`、`pnpm test:contract`、`pnpm test:integration`、`pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` 全部通过 |
| 视觉验收 | T17 在 Orca 内置浏览器完成实操验证并确认控制台 0 报错 |
| 静默无扰约束 | 抓包/日志确认：60s TTL 内零重复上游请求；无变化时 `model.json` 零写入、SSE 零推送；全过程零 `POST` 推理主动探测、零用户 `entry.reasoning` 被静默删除 |

---

## 4.5 对抗性审查要点

- 静默刷新有没有任何分支会误入 `probeReasoningCapabilities`（发 `POST`）、把 `activeDiscoveries` 标成 `detecting`，或静默删除用户的 `entry.reasoning`？
- 同路由点击「Detect again」时，在途静默刷新回包（包括正在等锁的写回）是否 100% 被取消拦截，且不污染同组其他条目？
- 浏览器切回标签页触发 `focus` + `visibilitychange` 双 GET、且随后变化推 SSE 引起二次 GET 时，上游是否严格只收到 1 次 `GET /models`？
- 共享 `resolveRunModel`、`compactSession`、只读估算、单测与短命 `ohbaby run` 是否 100% 零静默外网请求、零 500 ms 等待？
- 宿主关闭时在途的 15s `fetch` 与 500 ms timer 是否全部被及时清理，绝不挂起进程或越过 `dispose` 写盘？
- `activeDiscoveries` 残留的旧 `Detection failed` 在静默刷新成功后是否确实被清除？
