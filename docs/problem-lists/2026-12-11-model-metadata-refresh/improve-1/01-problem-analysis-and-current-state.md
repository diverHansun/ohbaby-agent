# 现状与问题分析（improve-1：模型元数据的事件驱动静默刷新）

> 代码基线 `main@ed8c4081`。下文路径省略前缀 `packages/ohbaby-agent/src/` 的均在该目录下；行号为基线快照，定位以符号为准。

---

## 1. 现状

### 1.1 探测与写回（`ohbaby-agent`）

- **探测状态机**（`config/llm/apply-active-model-config.ts`）：
  - `activeDiscoveries`（L499–L526）以 `${resolve(modelJsonPath)}\0${id}` 为键保存发现状态（`context` 与 `reasoning`），只 `set` 不 `delete`。一旦某次显式探测失败（例如 oMLX 关着时点了「Detect again」），该条目会长期保留 `context: { status: "unknown", reason: ... }`，除非再次发起显式发现或改动连接字段。
  - `startModelEntryDiscovery(id, options)`（L545–L745）启动时会无条件中止同一条目的旧显式任务，把 `context` 与 `reasoning` 置为 `"detecting"`，立刻调用 `options.onDiscovery?.()`（L601）；随后先执行 Phase 1 的 `probeContextWindow`（`GET /models`，L623–L655），再在没有内置/手工/缓存推理能力且未被阻断时执行 Phase 2 的 `probeReasoningCapabilities`（`POST` 对话接口，L656–L721）。
  - 注意：`probeModelEntry`（`writer.ts:548–560`、「Detect again」）、`selectModelEntry`（L482–494）与 `selectSubagentModel`（L541–543）都**不自增 `generation`**，仅修改连接字段（L425–450）和新增条目（L407）会 `bumpGeneration`。
- **元数据请求**（`config/llm/context-window-probe.ts`）：
  - `probeContextWindow`（L55–L156）每次独立请求 `buildModelMetadataUrl`（L272–L288），按 `has_more` 翻页（带 15s 总超时与重复 URL 保护），找到精确匹配的 `input.model` 后立即停止翻页并返回；`catalogMediaInputs`（L158–L188）在目录缺少媒体字段时会返回全 `unknown`。
- **写回与持久化**（`config/llm/writer.ts`）：
  - `writeModelEntryMetadata`（L731–L794）在进程内 `coordinateModelConfig` 锁内校验 `generation` 与 `routeKey` 后更新探测字段，随后会调用 `clearIncompatibleReasoningPreference`（L186–L195）与 `validateEntryReasoning`（L785–L790，捕获 `ConfigError` 并删除不兼容的 `entry.reasoning`），**最后在 L791 无条件调用 `persistDocument(document, options)` 并返回 `true`**，即使条目没有任何变化。
  - `persistDocument`（L350–L389）通过原子重命名重写整份全局 `~/.ohbaby/model.json`（`loaders.ts:25–26`）并调用 `LLMConfigManager.getInstance().invalidate()`（L387）；其协调锁与 `generation` 仅在单进程内有效（`config-coordination.ts:15–43`）。

### 1.2 现有触发时机、调用链与宿主结构

- **现有触发点**：仅在新建模型（`writer.ts:408`）、修改连接字段或未知能力保存（`writer.ts:475`）、切换默认/子代理模型（`writer.ts:493, 543`）、`/connect` 保存（`apply-active-model-config.ts:331`）及手动点击「Detect again」（`writer.ts:557`）时触发。
- **宿主与入口区分**：
  - **长驻 daemon**（`packages/ohbaby-server/src/runtime/daemon/server.ts:1298–1327`）：多工作区模式有 `instanceStore`，挂载全局 settings REST（L470–L479），广播入口 `DaemonHttpServer.notifySettingsChanged(domains)`（L288–L299）会遍历所有已加载工作区的 backend；单工作区模式没有 `instanceStore`，不挂载全局 settings REST（返回 404），仅持有 `this.options.backend`。
  - **独立交互 TUI**（`packages/ohbaby-cli/src/bin.ts:533–538`）：显式传 `watchModelConfig: true` 进入 `buildCoreAPIImpl` → `createCoreAPIHost`（`host/core-api-factory.ts:62–141`），并在 L89–L103 挂 `fs.watchFile(modelPath, { interval: 250 })` 将磁盘变化转发为 `rawClient.notifySettingsChanged(["model"])`。
  - **短命非交互命令**：`ohbaby run`（`packages/ohbaby-cli/src/cli/commands/run.ts:71–99` → `bin.ts:498–510`）也走 `buildCoreAPIImpl`（不启用 `watchModelConfig`）；`serve status`（`daemon/main.ts:784–795`）只读状态文件；单测中大量直接实例化 `createCoreAPIHost` 或 `DaemonHttpServer`。若在通用构造点无条件发起外网刷新，会污染单测与短命进程。
- **执行与只读调用链区分**：
  - 真实发消息执行点在 `adapters/ui-inprocess.ts:5331–5338`（`submitPromptWork` 内，位于 `beforePromptSubmit` 之后），按 `model-document.ts:593–617` 规则解析会话冻结选中项 / 默认 / 删除兜底并冻结本轮不可变 `RunModel`（`adapters/ui-runtime/run-model.ts:13–44`）。
  - 共享函数 `resolveRunModel`（`ui-inprocess.ts:3530–3581`）不仅被发消息调用，还被 `composition.ts:1515–1521`（子代理无父快照兜底）、`composition.ts:1833–1838`（手动 `compactSession`）和 `composition.ts:1881–1890`（`ui-inprocess.ts:4914–4921` 压缩后只读估算）调用。
  - 独立子代理模型路径走 `adapters/ui-inprocess/subagent-model.ts:8–55` → `modelClients.resolveSubagent`（`model-client-pool.ts:171–203`），不经过 `resolveRunModel`；继承父快照时复用父 `RunModel`。
  - 日常通知：`notifySettingsChanged(["model"])`（`ui-inprocess.ts:6276–6279`）仅通知当前 workspace 的 backend（`create-app.ts:204–208` 每个 workspace 各自订阅自己的 backend）；内部 `publishModelInvalidation()`（L2857–L2869）会 `await` 重算该 workspace 下所有已跟踪会话的 `getContextWindowUsageInternal` 并推送 SSE `context.window.updated`。

### 1.3 前端行为（Web 与 TUI）

- **Web 的自然触发点与前提**：
  - 打开 Settings → Models 时，`apps/ohbaby-web/src/ui/settings/useSettingsResource.ts:31` 执行 `settings.load("models", { force: true })` 请求 `GET /v1/settings/models`。
  - 当 Web 已连接且挂载 `SessionScreen`（`AppController.tsx:549–577`，非未连接/无工作区的 `DraftFallback`）时，输入区的 `useSettingsModels`（`SessionScreen.tsx:177`、`model-choice.ts:13–26`）持续 `watch("models")`。用户从 oMLX 等外部应用切回浏览器标签页时，`runtime/index.ts:1008–1018` 同时监听 `focus` 和 `visibilitychange` 并调用 `settings.reactivate()`（`settings-layer.ts:171–174`），会立刻发出 1–2 个并发的 `GET /v1/settings/models`。
  - 打开模型选择器（`ModelMenu.tsx:142–149`）在本地缓存超过 30 秒时也会请求 `GET /v1/settings/models`。
  - 收到 SSE `settings.changed` 或 `model.invalidated` 后，`settings-layer.ts:153–168` 经 50 ms 合并后重拉 `GET /v1/settings/models`；`eventReducer.ts:390–398` 将 `context.window.updated` 写进顶部 `MainHeader` 上下文占比环。
- **Web 的草稿与加载态保护**：
  - `modelDetecting(model)`（`model-form.ts:307–312`）只看 `activeDiscoveries` 中的 `detecting`，只要静默刷新不写 `detecting`，列表（`ModelsSection.tsx:382`）、编辑页（`ModelEditor.tsx:619–653`）和模型菜单（`ModelMenu.tsx:349–373`）都不会闪加载圈或禁用控件。
  - `ModelEditor.tsx:133–144` 按 `view.id` 稳定挂载，表单草稿独立存在 `useState` 中，SSE 更新时只刷新 `contextEvidence` 占位文字，不会覆盖未保存草稿；但若 `activeDiscoveries` 留有旧失败原因，`ModelEditor.tsx:641–647` 会持续显示「Context window: Detection failed. Try again.」。
  - 若用户手填了较大的 `maxOutputTokens` 而未填上下文，窗口静默缩小后 `resolveEntryTokenLimits` 会产出 `tokenBudgetIssue`，列表行如实显示「Check settings」（`ModelsSection.tsx:377–385`），编辑页显示警告（`ModelEditor.tsx:82–97`），发消息时 `createRunModel` 抛出 `MODEL_TOKEN_LIMITS_INCOMPATIBLE`（`run-model.ts:31–43`）。
- **TUI `/connect`**：
  - `packages/ohbaby-cli/src/tui/components/dialog/connect-panel.tsx:177–204` 监听 `model.invalidated` 自动更新占位提示，通过 `hasLocalEditRef` 与 `generation` 保护本地草稿；`use-footer-model.ts:53` 同步刷新底部模型展示。

---

## 2. 问题

### 问题 1：上游动态调整上下文窗口或输出上限后，ohbaby 长期停留在过期值
本地推理服务（如 oMLX 调整 Context Window）或云端网关更新上限后，只要用户没去 ohbaby 里手动点「Detect again」或改连接字段，ohbaby 就会一直按旧值算预算和压缩阈值——窗口调小时反复撞 400 溢出，窗口调大时又提前压缩。

### 问题 2：历史模型条目在新探测能力上线后不会静默补齐
例如 `detectedMaxOutputTokens` 上线前已经保存好的模型（如 Magpie 条目），因为已经存在路由匹配的上下文探测值，启动和日常使用都不会自动补齐。

### 问题 3：直接复用现有发现与写回路径存在多处隐患
1. `startModelEntryDiscovery` 会触发 `POST` 推理主动探测并广播 `detecting` 态，导致前端每次切回窗口或开设置页都闪加载圈。
2. `writeModelEntryMetadata` 既会无条件重写磁盘触发 SSE / `watchFile` 噪声，又会在推理预算冲突时静默删除用户的 `entry.reasoning`。
3. 仅靠 `generation + routeKey` 拦不住同路由的显式 `Detect again` / `selectModelEntry` 与迟到静默结果的竞态，也清不掉 `activeDiscoveries` 里残留的旧失败提示。

---

## 3. 约束

- **KISS 与零外部持久化变更**：不给 `model.json` 增加新字段，不修改 REST / SDK 对外 schema。
- **不改用户意图**：静默刷新只更新 `detectedContextWindowTokens` 与 `detectedMaxOutputTokens`；绝不覆盖用户手填值，绝不静默删除用户的 `entry.reasoning`，绝不用 `unknown` 覆盖已知媒体能力。
- **默认不联网，显式宿主启停**：通用工具函数、单测、注入 client 和短命非交互命令默认不发静默请求；长驻宿主关闭时必须取消所有在途请求和定时器。
- **遵守现有标准目录约束**：继续只请求标准 `/models`（Anthropic 为 `/v1/models`），不依赖引擎私有接口。
