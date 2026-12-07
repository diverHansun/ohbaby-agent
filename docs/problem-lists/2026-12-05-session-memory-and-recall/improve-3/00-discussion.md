# 讨论记录与已确认要点（improve-3：session-scratch 白板防失忆、并行交接与活动态指针）

> 2026-12-07 与用户讨论定稿，并于 Phase 1 / Phase 1b 双模型评审后最终收口（基线 `main@946e5adb`）。本轮对应原总规划中的「优化 3」加放大器 3，正式方案见 01–04。

---

## 1. 背景与动机

`2026-11-27-dual-workspace-files` 已将 `session-scratch`（`~/.ohbaby/sessions/<ownerId>/scratch`）建成与项目 Workspace 并列的双工作区体系（主/子/side chat 共享、免外部目录审批、右侧 Files 面板可见）。但在超长多轮压缩会话里仍有三处短板：
1. **压缩后失忆**：`services/reminder/environment.ts` 只告诉模型一行 `Session scratch directory: <abs path>`，压完一轮后模型不知道白板里已有哪些交接文件或调研笔记。
2. **并行同名子代理易撞名**：宿主未把每次子执行的唯一 `executionId` 从 `subagent-host.ts` 完整穿透 `agents → run-manager → lifecycle → context-manager` 并在首次模型请求前交给子代理，并行派发多个同名写角色时容易在根目录撞名覆盖。
3. **压缩后易忘未完成后台工作**：若压缩瞬间仍有 `queued`/`running` 子代理或未结清后台 shell 作业，模型容易重复启动任务或漏掉追踪。

---

## 2. 已确认：目标与范围

| 决策项 | 结论 |
| :--- | :--- |
| 并行交接防覆盖深度（Q4 = A） | **宿主分配确定性前缀 + 协作约定**：从真实 `subagent-host.ts:1894` `instance.turn` 入口完整穿透 `core/agents → runtime/run-manager → core/lifecycle → core/context → services/reminder`，在首次模型请求前为子代理提供按本 run 固定的 `<scratch>/handoffs/<safeExecId>/`（安全清洗并截断 ≤120 字节）；保留现有共享 `scratch/` 与右侧 Files 面板体验，不加重量级文件写锁；并行写交接验收使用可写 `generic` 子代理，另用只读 `explore` 验证收到目录后仍保持只读。 |
| `latestActiveCompactionId` 语义隔离 + 三态空采样去重（Q3 + Phase 1b 收口） | **不合并 `todo.ts`**（`todo.ts:50-65,144` 读取含 retired part 的 `context.fullHistory`，语义不同，保持不变）；仅抽出 `latestActiveCompactionId`（沿用 `goal.ts:11-29` 读 `context.history` 语义）供 `goal.ts`、`scratch-manifest.ts`、`active-work.ts` 共用。空采样凭据复用现有 `app_state` 表（零 DB 迁移），严格区分三态：**完整空**（0 错、`!truncated`、`!signal?.aborted`）、**部分失败**、**中止**（在 `ReminderContext` 透传 `signal`），**仅完整空写凭据**；按 `context-manager.ts:1888-1895` 实际可见投影判定 `anchorAssistantId` 存活；`services/session/archive.ts:198-228` 删除整棵会话树时对树内每个 session 精确清理 `app_state` 键并保留相邻会话。重启验收明确区分“0 次扫盘 / 0 次任务账本查询”与“读取 SQLite `app_state` 凭据”。 |
| 有界 I/O、缺省保守策略与转义 | 新增专用有界扫描 `listSessionScratchManifest()`（不动供 UI 面板使用的 `listSessionFiles()`）：使用逐项 `fs.opendir()` 而非全量 `readdir`，优先路径 `stat`、目录条目与重试共享同一预算（**≤128 项、深度 ≤4、单调时钟 50ms 与 `AbortSignal`**），跳过 symlink 与非常规文件；**无 workspace（`scratchIsWorkingDirectory === true`）或无法确认是否同根（缺省且身份未证）时一律保守，只查 `handoffs/` 与显式优先项，绝不扫全根**；输出按实际 wire 包装后硬限 **≤20 条 / ≤2 KiB UTF-8**，在 `escapeReminderValue` 之外另行清洗 `\r`/`\n`/控制字符；超限时给出 `list` 入口，绝不伪称“全局最新 20 个”。 |
| 放大器 3 · 压缩后活动态后台指针 | 新增独立异步 `ReminderProvider`（`active-work`），复用相同空采样去重机制：① 子代理在 `InMemorySubagentExecutionStore` 与 `DatabaseSubagentExecutionStore` **两份存储**同步实现 `listActiveByRequester`（数据源层先按 `rewound_at IS NULL` + `parentSessionId` + `requesterScopeId`（主代理字面量 `'primary'`）+ `queued`/`running` 筛选再限量 10）；② shell 作业**严禁使用按 `root_session_id` 会串兄弟 scope 的 `shellJobStore.listUnsettled`**，改用 `registry.list(sessionId, { includeFinished: false }, contextScopeId)`（不传 `statuses` 过滤，经 `query.ts:59-70,134-140,218-222` 一次返回同 scope 的 `running` + 未结清终态清理项）并结合 `registry.ts:815-838` `pendingStartCount` 去重计数，限量 10；wire 后 ≤1.5 KiB，文案注明“Observed while preparing this request”；全空闲 0 字节。 |
| 提示词微调（由 Neon 按 `humanizer` 亲写） | 小幅精炼 `primary/base.md`、`subagents/base.md` 及新提醒文案，说人话、直奔要害，同步 `prompt:generate` 与 `prompt:check`。 |
| 关键改动清单与模块级文档 | 用户已确认在 `02` 写入 `2.9 关键改动清单`，并同步维护 [docs/services/session-storage/improve-1/](../../../services/session-storage/improve-1/02-change-spec.md) 与 [docs/core/context/improve-10/](../../../core/context/improve-10/02-change-spec.md)。 |

---

## 3. 已确认：边界（不做的事）

| 项 | 归属 |
| :--- | :--- |
| 新增独立笔记 CRUD 工具或后台第二模型摘要器 | 明确不做 |
| 强制物理写隔离 / 多进程文件写锁 | 本轮不做（已选 Q4 = A） |
| 改动 `todo.ts` 既有的 `fullHistory` 压缩 ID 语义 | 明确不做（保持不变） |
| 修改普通对话轮次的 system prompt 或重排历史消息 | 严禁（零前缀缓存破坏红线） |
| `tool-results/` 免审批（优化 2）与跨压缩文件轨迹（优化 1） | 分别归属 `improve-1` 与 `improve-2` |
| 会话内回忆工具（`history_search` + `history_read`）与 `/rewind files` | 后续独立批次 |

---

## 4. 参考项目

重点借鉴 Codex（`notes.thread_hint` 有界提示）、ZCode（确定性 `artifacts/exec/<nodeId>.md` 交接路径）、OpenCode（`compaction-subagents` / `compaction-background` 压缩态活动工作清单）与 Claude Code（`scratchpadDir` 共享协作）；明确拒绝 Step-Code 的实验性 CLM `LIVE_CONTEXT.md`。详见 [03-reference-projects.md](./03-reference-projects.md)。
