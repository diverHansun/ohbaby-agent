# 2. 优化方案与改动面（improve-3：session-scratch 白板防失忆、并行交接与活动态指针）

> 本页为交给后续实施分支的**执行契约**，对应总规划「优化 3」+ 放大器 3。模块级精简投影见 [docs/services/session-storage/improve-1/02-change-spec.md](../../../services/session-storage/improve-1/02-change-spec.md) 与 [docs/core/context/improve-10/02-change-spec.md](../../../core/context/improve-10/02-change-spec.md)。

---

## 2.1 方案总览

围绕“**写不撞名、压完不忘、空首轮不重扫、闲时不扰、大目录不卡**”五个硬目标，落地三条正交轻链路：

```mermaid
flowchart TD
  subgraph Sub["1. 首轮前完整 executionId 透传链（写不撞名）"]
    Host["subagent-host.ts:1894 instance.turn"] --> Ag["core/agents/{types,instance,runner}"]
    Ag --> RM["runtime/run-manager/{types,manager,worker}"]
    RM --> LC["core/lifecycle/{types,lifecycle}"]
    LC --> CM["core/context/context-manager → environment.ts<br/>Subagent handoff directory: &lt;scratch&gt;/handoffs/&lt;safeExecId&gt;/"]
  end

  subgraph Compact["2. 压缩后每代最多一次恢复 + 三态空采样去重"]
    Comp["latestActiveCompactionId(context.history)<br/>（todo.ts 保持原样不动）"] --> Short{"无压缩 / previousKey 命中 /<br/>app_state 凭据且投影锚点存活?"}
    Short -->|"是"| Zero["立即返回 undefined<br/>0 次扫盘 / 0 次任务账本查询 / 0 字节"]
    Short -->|"否（压缩首轮或锚点失败重试）"| P1["scratch-manifest (async + signal)<br/>fs.opendir 共享 128 项/深度 4/50ms<br/>仅完整空写 app_state 凭据"]
    Short -->|"否（压缩首轮或锚点失败重试）"| P2["active-work (async + signal)<br/>listActiveByRequester + registry.list(includeFinished:false)<br/>+ pendingStartCount；仅完整空写 app_state 凭据"]
  end
```

---

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
| :--- | :--- | :--- | :--- | :--- |
| 压缩 ID 助手与 `todo.ts` 隔离 | 仅抽出 `latestActiveCompactionId(history)`（沿用 `goal.ts:11-29` 语义，只看 `context.history` 的 active `context-summary`）供 `goal.ts`、`scratch-manifest.ts`、`active-work.ts` 共用；**`todo.ts`（`L50-65, L144`，读 `context.fullHistory`）保持原样不动** | 两者语义不同，强行合并会破坏 `todo.ts` 既有恢复契约 | 合并改动 `todo.ts` | 无 |
| 三态空采样去重、投影锚点与树清理 | 复用既有 `app_state` 表（`scope = "reminder-empty-sample"`，零 DB 迁移），键为 `[sessionId, contextScopeId ?? null, compactionId, providerType]`，值 `{ anchorAssistantId, sampledAt }`：① 在 `ReminderContext` 透传 `signal?: AbortSignal`，严格区分 **完整空**（0 错、`!truncated`、`!signal?.aborted`）、**部分失败**、**中止**三态，**仅完整空写凭据**；② 核验 `anchorAssistantId` 是否存在于 `context-manager.ts:1888-1895` 对应的实际可见投影历史（非裸原始历史），锚点因失败被隐藏时自动失效允许重试；③ 在 `services/session/archive.ts:198-228` 删除整棵会话树时，对树内每一个 session ID 精确清理 `app_state` 键（保留相邻会话） | 彻底解决空首轮重扫、中止/部分失败误锁定与删树残留，并保证零可见空提醒 | 仅靠 `previousKey` 或只清单个 root session 键 | `ReminderContext` 增传 `signal` 与 `reminderAnchorId` |
| `executionId` 完整透传链 | 显式贯通全部 12 个调用/类型文件：`agents/subagent-host.ts:1894` → `core/agents/types.ts:25-61,186-208`（含 `AgentRunInput`）→ `core/agents/instance.ts:28-53` → `core/agents/runner.ts:196-240` → `runtime/run-manager/types.ts:34-59,106-128`（含 `RunContext`）→ `runtime/run-manager/manager.ts:500-528` → `runtime/run-manager/worker.ts:260-324` → `core/lifecycle/types.ts:66-91` → `core/lifecycle/lifecycle.ts:700-731` → `core/context/types.ts` → `core/context/context-manager.ts:1876-1901` → `services/reminder/environment.ts`；安全化并长度截断 ≤120 字节，缺失时省略该行 | 从真实 `instance.turn` 入口确保首轮模型请求即获唯一交接目录；复用子实例跨委派时只追加新 `environment` 快照，绝不改旧消息字节 | 漏掉中间 `agents`/`run-manager` 层或拖到工具调度点取 `executionId` | 需给中间参数类型补可选 `executionId?: string` |
| `active-work` Shell 数据源（严禁 `listUnsettled`） | **彻底不用 `shell-jobs/store.ts:300,907-913` `listUnsettled`**（按 `root_session_id` 会串兄弟 scope/side chat）；改用 **`registry.list(sessionId, { includeFinished: false }, contextScopeId)`**（不传 `statuses` 过滤，经 `shell-jobs/query.ts:59-70,134-140,218-222` 一次返回同 scope 的 `running` + 未结清终态清理项）结合 `registry.ts:815-838` `pendingStartCount` 去重计数；子代理在 `InMemorySubagentExecutionStore` 与 `DatabaseSubagentExecutionStore` **两份实现**同步新增 `listActiveByRequester`（主代理 `requesterScopeId` 为字面量 `'primary'`） | 零跨 scope / side chat 串味，不漏老运行任务，内存/数据库单测与生产行为完全一致 | 调 `shellJobStore.listUnsettled` 或只改 Database 存储 | 无 |
| 有界扫描与行清洗 | `fs.opendir()` 逐项读取共享 128 项/深度 4/50ms/`signal` 预算；`scratchIsWorkingDirectory` 为 `true` 或缺省无法证伪同根时保守仅查 `handoffs/`；`sanitizeReminderLine` 在 `escapeReminderValue` 之外清洗 `\r`/`\n`/控制字符，按 `renderReminderText()` 实际 wire 字节核算 ≤2 KiB / ≤1.5 KiB | 杜绝万文件卡死、源码误曝、控制字符注入与 wire 超限 | 全量 `readdir` 或仅按纯正文算字节 | 无 |

---

## 2.3 分阶段实施（均属 `improve-3` 同一轮次）

> **实施前环境备注**：实施前须确认当前 worktree 已执行 `pnpm install`。

### Stage 1：有界 `scratch` 逐项扫描（`services/session-storage.ts`）
- **改动文件**：
  - `packages/ohbaby-agent/src/services/session-storage.ts`：新增导出 `listSessionScratchManifest(input)`（保持 `listSessionFiles()` 与 `countSessionFiles()` 不变）：
    - 入参：`{ ownerSessionId, scratchIsWorkingDirectory?: boolean, cwd?: string, priorityRelativePaths?: readonly string[], maxEntries?: number (20), maxVisited?: number (128), maxDepth?: number (4), timeoutMs?: number (50), signal?: AbortSignal }`。
    - 缺省保守：`scratchIsWorkingDirectory === true` 或缺省且无法经 `canonicalizeResourcePath` 证伪 `cwd !== scratch` 时，仅查 `priorityRelativePaths` 与 `handoffs/` 子树。
    - 使用 `fs.opendir()` 逐项遍历，优先 `stat`、目录条目与重试共享同一 `visited <= 128` / `depth <= 4` / `50ms` / `signal` 预算；返回 `{ entries, truncated, partialFailure, aborted, scannedCount }` 以精确支持上层三态空采样判定（文档诚实记录单次慢 OS syscall 不可在 `await` 中途抢占）。
- **DoD**：万文件目录 ≤128 项、本地 SSD P95 ≤50ms、`truncated: true`；缺省保守不扫全根；symlink 100% 跳过；准确返回 `aborted` / `partialFailure` 标志。

### Stage 2：`latestActiveCompactionId`、三态空采样凭据与双异步 `ReminderProvider`
- **改动文件**：
  - `packages/ohbaby-agent/src/services/reminder/compaction-id.ts`（新建）：导出 `latestActiveCompactionId(history)`（严格沿用 `goal.ts:11-29` 对 `context.history` 的 active `context-summary` 语义）；`goal.ts` 改用该 helper，**`todo.ts` 保持不变**。
  - `packages/ohbaby-agent/src/services/reminder/empty-sample-store.ts`（新建）：实现 `ReminderEmptySampleStore`（生产接现有 `app_state` 表 `scope = "reminder-empty-sample"`，单测支持内存实现），提供 `get / record / deleteBySessions(sessionIds)`。
  - `packages/ohbaby-agent/src/services/session/archive.ts`（`L198-228`）：删除整棵会话树时，传入树内全部 session ID 精确清理 `app_state` 对应 `reminder-empty-sample` 键，绝不影响其他会话。
  - `packages/ohbaby-agent/src/services/reminder/index.ts`（`L8-52`）：
    - `REMINDER_ORDER` 在 `"todo"` 后加入 `"scratch-manifest"` 与 `"active-work"`；
    - `ReminderContext` 增 `readonly sessionOwnerId?: string`、`readonly subagentHandoffDirectory?: string`、`readonly reminderAnchorId?: string`、`readonly signal?: AbortSignal`；
    - 导出 `sanitizeReminderLine(text)`（清洗 `\r`/`\n`/控制字符后接 `escapeReminderValue`）。
  - `packages/ohbaby-agent/src/agents/subagents/execution-store.ts`（`L50-75, L131-143`）：在 **`InMemorySubagentExecutionStore` 与 `DatabaseSubagentExecutionStore` 两份实现**同步新增 `listActiveByRequester({ parentSessionId, requesterScopeId, limit })`（先按 `rewound_at IS NULL` + `parentSessionId` + `requesterScopeId`（主代理传字面量 `'primary'`）+ `status IN ('queued','running')` 筛选，再 `running` 优先排序限量）。
  - `packages/ohbaby-agent/src/services/reminder/scratch-manifest.ts`（新建）与 `active-work.ts`（新建）：
    - 短路链：无 `latestActiveCompactionId(context.history)` → `undefined`；`previousKey === expectedKey` → `undefined`；`emptySampleStore` 命中且 `anchorAssistantId` 在当前实际可见投影（与 `context-manager.ts:1888-1895` 同一可见集合）中存活 → `undefined`（0 次扫盘 / 0 次任务账本查询）；
    - 三态落凭据：**仅完整空**（0 错、`!truncated`、`!partialFailure`、`!context.signal?.aborted`）且 `context.reminderAnchorId` 存在时写入 `app_state` 凭据并返 `undefined`；部分失败或中止均不写凭据；
    - `active-work` 的 shell 作业调用 `registry.list(context.sessionId, { includeFinished: false }, context.contextScopeId)`（不传 `statuses`）结合 `registry.ts:815-838` `pendingStartCount` 去重计数，总量 ≤10 子代理 + ≤10 shell 作业，文案明确标明“Observed while preparing this request”；
    - 按 `renderReminderText()` 实际 wire 字节硬限 **≤2 KiB（`scratch-manifest`）** / **≤1.5 KiB（`active-work`）**，所有行经 `sanitizeReminderLine` 清洗。
- **DoD**：空首轮后连续 5 轮及重启触发 0 次扫盘 / 0 次任务账本查询（明确区分于读取 SQLite `app_state` 凭据）；部分失败与中止不误锁；删会话树清净且保留相邻会话；锚点失败隐藏允许重试；shell 作业零兄弟 scope / side chat 串味。

### Stage 3：完整 12 文件 `executionId` 透传链与提示词优化（由 Neon 按 `humanizer` 亲自撰写）
- **改动文件**：
  - 完整透传 `executionId?: string`（按 run 固定，缺失时省略）：
    1. `packages/ohbaby-agent/src/agents/subagent-host.ts`（`L467-475, L1871-1912`，尤其 `L1894` `instance.turn` 传参）
    2. `packages/ohbaby-agent/src/core/agents/types.ts`（`L25-61` `AgentRunInput`、`L186-208`）
    3. `packages/ohbaby-agent/src/core/agents/instance.ts`（`L28-53`）
    4. `packages/ohbaby-agent/src/core/agents/runner.ts`（`L196-240`）
    5. `packages/ohbaby-agent/src/runtime/run-manager/types.ts`（`L34-59`、`L106-128` `RunContext`）
    6. `packages/ohbaby-agent/src/runtime/run-manager/manager.ts`（`L500-528`）
    7. `packages/ohbaby-agent/src/runtime/run-manager/worker.ts`（`L260-324`）
    8. `packages/ohbaby-agent/src/core/lifecycle/types.ts`（`L66-91`）
    9. `packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts`（`L700-731`）
    10. `packages/ohbaby-agent/src/core/context/types.ts`
    11. `packages/ohbaby-agent/src/core/context/context-manager.ts`（`L1876-1901`，同步透传 `sessionOwnerId`、`reminderAnchorId`、`signal` 与清洗且 ≤120 字节的 `subagentHandoffDirectory`）
    12. `packages/ohbaby-agent/src/services/reminder/environment.ts`（`L10-44`）
  - `packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts`（`L1124-1158`）：装配根注册两新 provider 并接入 `app_state` 与异步账本回调。
  - `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md`（`L162-170`）与 `subagents/base.md`（`L30-43`）：**由 Neon 按 `humanizer` 亲写微调**，运行 `pnpm --filter ohbaby-agent run prompt:generate` 与 `prompt:check` 同步 `templates.generated.ts`。
- **DoD**：从真实 `instance.turn` 入口验证首轮模型请求即获 `handoffs/<safeExecId>/`；2 个 `generic` 并行写零覆盖、2 个 `explore` 零写盘；复用子实例连续两次委派旧前缀字节 100% 不变。

---

## 2.4 按包/目录的改动面

| 包/目录 | 新增 | 修改 | 删除 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `packages/ohbaby-agent/src/services/` | — | `session-storage.ts`、`session/archive.ts` | — | 逐项 `fs.opendir()` 扫描；删会话树时清理树内全部 session 的 `app_state` 键 |
| `packages/ohbaby-agent/src/services/reminder/` | `compaction-id.ts`、`empty-sample-store.ts`、`scratch-manifest.ts`、`active-work.ts`、`scratch-manifest.unit.test.ts`、`active-work.unit.test.ts`、`scratch-handoff-compaction.integration.test.ts` | `index.ts`、`environment.ts`、`goal.ts` | — | `latestActiveCompactionId`（不动 `todo.ts`）、三态空采样、`signal` 透传、双异步 provider、`sanitizeReminderLine` |
| `packages/ohbaby-agent/src/agents/` | — | `subagents/execution-store.ts`、`subagent-host.ts` | — | InMemory & Database 双实现 `listActiveByRequester`；`instance.turn` 传 `executionId` |
| `packages/ohbaby-agent/src/core/agents/`、`runtime/run-manager/`、`core/lifecycle/`、`core/context/` | — | `core/agents/{types,instance,runner}.ts`、`runtime/run-manager/{types,manager,worker}.ts`、`core/lifecycle/{types,lifecycle}.ts`、`core/context/{types,context-manager}.ts` | — | 完整透传 `executionId`、`sessionOwnerId`、`reminderAnchorId`、`signal` |
| `packages/ohbaby-agent/src/adapters/ui-runtime/` & `core/system-prompt/` | — | `composition.ts`、`prompts/primary/base.md`、`prompts/subagents/base.md`、`prompts/templates.generated.ts` | — | 装配注册两新 provider；Neon 按 `humanizer` 亲写白板提示词 |

---

## 2.5 API / 协议 / 迁移与兼容

- **数据库迁移**：无（复用现有 `app_state` 表存储空采样凭据）。
- **UI / Files 面板与 `todo.ts` 兼容**：`listSessionFiles()`、`countSessionFiles()` 与 `todo.ts` 行为完全不变。
- **前缀缓存兼容**：`scratch-manifest` 与 `active-work` 仅压缩首轮锚定落盘（空记 `app_state` 不发消息）；复用子实例跨委派仅追加新 `environment` 快照，绝不改写旧前缀。

---

## 2.6 风险与回滚

- **风险 1（单次慢 OS syscall 突破 50ms）**：`fs.opendir()` + `maxVisited = 128` + `signal` 收敛，单次不可中断 syscall 作为明确 OS 边界；异常时返回 `partialFailure` 不误写空凭据且不阻断对话。
- **风险 2（`app_state` 删树残留）**：在 `services/session/archive.ts:198-228` 对整棵树每个 session 清理并配相邻会话保留测试。
- **回滚**：无 schema 变更，回退 `improve-3` 子分支 merge commit 即可。

---

## 2.7 与 00 边界对齐检查

- 12 文件完整 `executionId` 透传链 + `generic`/`explore` 分离验收：Stage 3 满足。
- `latestActiveCompactionId` 不动 `todo.ts` + 三态空采样 + `signal` + 投影锚点 + 删树清理：Stage 2 满足。
- `registry.list(sessionId, { includeFinished: false }, contextScopeId)` + `pendingStartCount`（严禁 `listUnsettled`）+ `listActiveByRequester` 双存储实现：Stage 2 满足。

---

## 2.8 不在本轮

- 强制文件写锁 / 独立笔记 CRUD 工具；改动 `todo.ts` 压缩 ID 语义。
- 会话内回忆（`history_search` + `history_read`）→ 后续独立批次。
- `/rewind files` → 后续独立议题。

---

## 2.9 关键改动清单

> 行号为规划基线快照（`main@946e5adb`），定位以符号为准。本表不是进度表；实施中不勾选、不回写。

| ID | 类型 | 路径 | 符号/小节 | 行号快照 | 要改什么 | 为何承重 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| C1 | 代码 | `packages/ohbaby-agent/src/services/session-storage.ts` | `listSessionFiles` 旁新增导出 | L204–293 | 新增逐项 `fs.opendir()` 有界扫描 `listSessionScratchManifest`（共享 128 项/深度 4/50ms/`signal` 预算、缺省保守仅查 `handoffs/`、返回三态标志） | 防大目录/无 workspace 卡死并支撑三态空采样 |
| C2 | 代码 | `packages/ohbaby-agent/src/services/reminder/{index.ts,compaction-id.ts,empty-sample-store.ts,goal.ts}` & `services/session/archive.ts` | `REMINDER_ORDER`、`ReminderContext`、`latestActiveCompactionId`、空采样凭据与删树清理 | `index.ts` L8–52、`goal.ts` L11–29、`archive.ts` L198–228 | 抽 `latestActiveCompactionId`（不动 `todo.ts`）；透传 `signal`/`reminderAnchorId`/`sessionOwnerId`/`subagentHandoffDirectory`；`app_state` 凭据 + 投影锚点核验 + 删树精确清理；`sanitizeReminderLine` | 解决空首轮重扫、中止误锁与删树残留 |
| C3 | 代码 | `packages/ohbaby-agent/src/services/reminder/{scratch-manifest.ts,active-work.ts}` | `createScratchManifestReminderProvider`、`createActiveWorkReminderProvider` | 新建 | 双异步 provider：三态空采样去重、wire 后 ≤2 KiB / ≤1.5 KiB；`active-work` 调 `listActiveByRequester` + `registry.list(sessionId, { includeFinished: false }, contextScopeId)` + `pendingStartCount`（严禁 `listUnsettled`） | 压缩后白板防失忆与零串味后台指针 |
| C4 | 代码 | `packages/ohbaby-agent/src/agents/subagents/execution-store.ts` | `InMemorySubagentExecutionStore` & `DatabaseSubagentExecutionStore` | L50–75、L131–143、L702、L897 | **两份存储**同步实现 `listActiveByRequester`（数据源层先按 `rewound_at IS NULL` + 归属 + `queued`/`running` 筛选再限量，主代理 `'primary'`） | 防漏老运行任务且内存/DB 一致 |
| C5 | 代码 | `agents/subagent-host.ts`、`core/agents/{types,instance,runner}.ts`、`runtime/run-manager/{types,manager,worker}.ts`、`core/lifecycle/{types,lifecycle}.ts`、`core/context/{types,context-manager}.ts` | `instance.turn` → `AgentRunInput` → `RunContext` → `stepInput` → `collectReminders` | `subagent-host` L1894、`core/agents/types` L25–61, L186–208、`instance` L28–53、`runner` L196–240、`run-manager/types` L34–59, L106–128、`manager` L500–528、`worker` L260–324、`lifecycle/types` L66–91、`lifecycle` L700–731、`context-manager` L1876–1901 | 完整显式透传 `executionId`（≤120 字节安全化）、`sessionOwnerId`、`reminderAnchorId`、`signal`（含 `environment.ts` 共 12 文件） | 保障从真实 `instance.turn` 首轮请求即获唯一交接路径 |
| C6 | 代码 | `packages/ohbaby-agent/src/services/reminder/environment.ts` & `adapters/ui-runtime/composition.ts` | `createEnvironmentReminderProvider`、`createContextManager` 装配 | `environment.ts` L10–44、`composition.ts` L1124–1158 | 子代理环境提醒附 `Subagent handoff directory`；装配根注册两新 provider、接入 `app_state` 与异步账本回调 | 装配根收口，维持模块解耦 |
| C7 | 提示词 | `packages/ohbaby-agent/src/core/system-prompt/prompts/{primary/base.md,subagents/base.md,templates.generated.ts}` | `# Workspace and session scratch`、`# Returning Your Result` | `primary` L162–170、`subagents` L30–43 | 由 Neon 按 `humanizer` 亲写白板协作与交接前缀说明并重新生成模板 | 决定模型协作意愿与只读/反垃圾纪律 |

### 连带影响面（不逐行列出）
- `packages/ohbaby-agent/src/services/reminder/scratch-manifest.unit.test.ts`（新建）、`active-work.unit.test.ts`（新建）、`scratch-handoff-compaction.integration.test.ts`（新建）、`reminder.unit.test.ts`、`services/session-storage.integration.test.ts`、`services/session/archive.integration.test.ts`、`core/system-prompt/__tests__/prompt-assets.unit.test.ts`。
