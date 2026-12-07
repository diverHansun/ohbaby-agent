# Context improve-10：改动规格说明（跨压缩文件轨迹与白板/活动态恢复）

> 本页与 [长会话记忆增强 improve-2/02](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-2/02-optimization-plan-and-change-scope.md) 及 [improve-3/02](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-3/02-optimization-plan-and-change-scope.md) 严格对齐。

---

## 1. `improve-2` 投影：宿主可信跨压缩文件轨迹

- **宿主事实源与源头归一化（`tool-admission.ts`、`builtin.ts`、`scheduler.ts`、`bash.ts`）**：
  - `read`/`write`/`edit` 经 `withFileAccess` options 标记 WeakMap `fileOpKind`，`bash` 直接在其既有独立 admission（`tools/bash.ts:222,495-499`，含 `prepareShell`）附加 `fileOpKind: "bash-read"`（不经 `file-access.ts` 重注册）；
  - 调度器在工具完成落库前先剥离工具自返的 `__hostFileOp`，随后对 WeakMap 确认的真实内建 `read`/`write`/`edit`/`bash`（成功、非 `dryRun`；`bash` 须过 `observeShellFile` 5 元组一致）用当场 `environment.workdir` 纯词法归一化写入 `metadata.__hostFileOp = { version: 1, kind: "read" | "modified", path }`，并对**所有非 WeakMap 内建的同名文件工具调用**（如 `scoped override`）写入显式哨兵 `metadata.__hostFileOp = { version: 1, kind: "none" }` 防重启/压缩时误当老历史回填；`tool-metadata-projection.ts:169-172` 与通用投影确保 `__hostFileOp` 与 `observedReadPath` 零泄漏到模型 wire。
- **`packages/ohbaby-agent/src/core/context/file-ops.ts`**：
  - 定义 `PersistedFileOps = { version: 1, read, modified, readOmitted?, modifiedOmitted?, renderedOmitted? }`；
  - 按时间由旧到新合并多条 active `context-summary` 的 `metadata.fileOps`（遇 `kind === "none"` 哨兵直接跳过；老历史按名保守回填严格仅适用于 `metadata.__hostFileOp === undefined` 的升级前记录，绝不解析摘要正文 XML，排除 `view_image` 与未知别名）；
  - `read \ modified` 扣除且**先改后读不刷新 `modified` 排序**；强制每类 50 条 + 整块（含标签/转义/分隔/省略行）8 KiB UTF-8 双限，先裁 `<read-files>` 再裁 `<modified-files>`，超长单条整条省略不写半条假路径。
- **`packages/ohbaby-agent/src/core/context/context-manager.ts`**：
  - 在 `CommittableSummaryCandidate` 挂载单一 `fileOps` 快照；在 `SUMMARY_BODY_TOKENS`（`L1027-1031, L1207-1215, L1657-1665`）或总预算极度吃紧、连标签与省略行都放不下时，允许**整块不渲染**（保压缩成功，同时 `metadata.fileOps` 保持结构化轨迹并置 `renderedOmitted: true`，投影文本与提交 `snapshot` 严格一致）。

## 2. `improve-3` 投影：压缩后白板清单、活动态指针与完整透传链

- **`packages/ohbaby-agent/src/services/reminder/` & `services/session/archive.ts`**：
  - 仅抽出 `latestActiveCompactionId`（`compaction-id.ts`，沿用 `goal.ts:11-29` 语义，**不动 `todo.ts`**）；
  - 新建基于 `app_state` 的 `ReminderEmptySampleStore`（`empty-sample-store.ts`，零 schema 迁移），透传 `signal?: AbortSignal` 区分完整空/部分失败/中止三态（仅完整空写凭据），按 `context-manager.ts:1888-1895` 实际可见投影核验锚点存活，并在 `services/session/archive.ts:198-228` 删除会话树时清理树内全部 session 键；
  - `REMINDER_ORDER` 在 `"todo"` 后加入 `"scratch-manifest"` 与 `"active-work"`；`sanitizeReminderLine` 清洗 `\r`/`\n`/控制字符与 `&`/`<`/`>`，wire 后硬限 ≤2 KiB / ≤1.5 KiB；
  - `active-work` 子代理调 InMemory & Database 双实现的 `listActiveByRequester`（主代理 `'primary'`），shell 作业改用 `registry.list(sessionId, { includeFinished: false }, contextScopeId)` + `pendingStartCount`（严禁 `listUnsettled`），文案标明“Observed while preparing this request”。
- **完整 12 文件 `executionId` 透传链**：`agents/subagent-host.ts:1894` → `core/agents/{types(AgentRunInput),instance,runner}.ts` → `runtime/run-manager/{types(RunContext),manager,worker}.ts` → `core/lifecycle/{types,lifecycle}.ts` → `core/context/{types,context-manager}.ts` → `services/reminder/environment.ts`，确保真实 `instance.turn` 首轮模型请求即获 `handoffs/<safeExecId>/`（≤120 字节）。

## 3. 改完后的关键不变量

- `fileOps` 与 `/rewind files` 彻底解耦，且永不因预算导致压缩失败。
- `__hostFileOp`、`observedReadPath`、三态空采样与复用子代理实例跨委派均严守前缀不可变纪律。
- 实施验收后，在 `docs/core/context/architecture.md` 补充指向本页的演进链接。
