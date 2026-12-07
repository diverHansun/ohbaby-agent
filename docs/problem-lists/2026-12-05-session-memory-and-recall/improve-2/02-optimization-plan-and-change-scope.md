# 2. 优化方案与改动面（improve-2：跨次压缩继承 `<read-files>` / `<modified-files>`）

> 本页为交给后续实施分支的**执行契约**，对应总规划「优化 1」。模块级精简投影见 [docs/core/context/improve-10/02-change-spec.md](../../../core/context/improve-10/02-change-spec.md)。

---

## 2.1 方案总览

在工具执行完成落库前由宿主写入**经 WeakMap 认证且已词法归一化的不可伪造内部事实 `metadata.__hostFileOp`**，再由 `file-ops.ts` 与 `context-manager.ts` 做确定性跨代继承与可整块降级的有界渲染：

```mermaid
flowchart LR
  Exec["工具执行完成（scheduler.ts）<br/>1. 剥离任意工具自填的 __hostFileOp<br/>2. WeakMap 确认内建 read/write/edit/bash<br/>3. 仅 completed & !dryRun<br/>4. 用 environment.workdir 纯词法归一化写入 __hostFileOp"] --> Store["ToolPart.state.metadata.__hostFileOp<br/>（模型投影白名单排除，零 wire 变化）"]
  Store --> Merge["extractFileOps(historyToCompress)<br/>1. 按时间由旧到新回放多条 active 摘要 metadata.fileOps<br/>2. 采集带 __hostFileOp 的本轮事实（老会话无标记保守回填内建）<br/>3. 排除 view_image；read \\ modified；先改后读不刷新 modified 排序<br/>4. 每类 ≤50 条 + 整块 ≤8 KiB（先裁 read 再裁 modified）"]
  Merge --> Cand["CommittableSummaryCandidate<br/>SUMMARY_BODY_TOKENS 吃紧时：<br/>先裁 read → 再裁 modified → 仍放不下则整块不渲染<br/>（metadata.fileOps 保留轨迹并置 renderedOmitted: true）"]
```

---

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
| :--- | :--- | :--- | :--- | :--- |
| 宿主可信事实源与哨兵防伪 | 在 `ToolAdmission`（WeakMap）标明真实内建文件操作角色（`read`/`write`/`edit` 经 `withFileAccess` options 一次写入；**`bash` 直接在其 `tools/bash.ts:222,495-499` 既有独立 admission（含 `prepareShell`）上附加 `fileOpKind`，绝不经 `file-access.ts` 重注册**）；调度器完成后先剥离工具自填 `__hostFileOp`，随后① WeakMap 确认的真实内建且成功非 `dryRun` 调用写 `metadata.__hostFileOp = { version: 1, kind: "read" \| "modified", path: normalizedPath }`；② **所有同名文件工具（`read`/`write`/`edit`/`bash`）中非 WeakMap 内建实现的调用**（如 scoped override）写入显式哨兵 `metadata.__hostFileOp = { version: 1, kind: "none" }`；老历史按名保守回填严格仅适用于 `metadata.__hostFileOp === undefined` 的升级前记录 | 彻底防范 `scheduler.ts:1913-1919` 同名 `scoped override` 伪造轨迹或被误当成老历史回填入账 | 仅按 `part.tool` 字符串提取，或只剥离不写哨兵导致重启压缩时被老历史回填误收 | 调度器完成态多约 5 行哨兵写入逻辑 |
| 相对路径 `workdir` 归一化时机 | **在调度器写入 `metadata.__hostFileOp` 当下**（已有 `request.environment?.workdir`）完成纯词法 `path.resolve(workdir, rawPath)` / `path.normalize`（绝不 `stat` 磁盘）；老会话无宿主标记回填时若无 `workdir` 则保留词法规范化后的相对路径且绝不 `stat` 磁盘 | `context-manager.ts:845-888` 拿不到 `workdir`，在源头一次归一化免于把 `workdir` 穿透 4 个无关压缩结构体 | 改造 `CompactionRequest`/`AcceptedCompactionRequest`/`AssembledContext`/`CommittableSummaryCandidate` 强塞 `workdir` | 极旧无标记历史里的相对路径保留原样（诚实无误报） |
| 持久化载体与整块不渲染一致性 | 在 `context-summary` part 的 `metadata.fileOps` 存 `{ version: 1, read, modified, readOmitted?, modifiedOmitted?, renderedOmitted? }`；当 `SUMMARY_BODY_TOKENS`（`context-manager.ts:1027-1031,1207-1215,1657-1665`）或总请求预算连 `<read-files>`/`<modified-files>` 标签和省略行都放不下时，**允许整块不渲染**，此时 `snapshot` 与投影文本完全一致（均不含该块），而 `metadata.fileOps` 仍保留有界结构化轨迹并标 `renderedOmitted: true` 供下次压缩继承 | 保证 `fileOps` 永不导致 `prepare()` 让整轮压缩失败，同时不丢跨代记忆且投影与提交 100% 等价 | 压缩失败，或为了对齐正文而把 `metadata.fileOps` 清空导致记忆永久断层 | 下一次压缩有空间时会重新渲染继承到的轨迹 |
| 多摘要合并、互斥与 recency | 按时间由旧到新处理 `historyToCompress` 中所有 active `context-summary`（每条内部从尾部到头部回放），再处理本轮工具事实；缺一类或纯 omitted 基线照常继承 `*Omitted`；`view_image` 排除；`read \ modified` 扣除；**先改后读同一文件时不刷新 `modified` 的 recency 排序** | 贴合 `partitionSummary` 多摘要真实形态，避免读操作扰乱最近修改排序 | 只读最后一条摘要，或让后续 `read` 顶置 `modified` | 无 |
| 双上限与单条超长 | 每类上限 50 条，渲染整块（含标签、转义、分隔与省略行）**≤ 8 KiB UTF-8**；超限时确定性**先裁 `<read-files>` 尾部、再裁 `<modified-files>` 尾部**；超长单条整条省略并置 `*Omitted = true`，绝不写回截断半条假路径 | 改过文件优先级高于只读文件，且绝不伪造路径 | 截断单条路径或交替裁剪 | 无 |

---

## 2.3 分阶段实施（均属 `improve-2` 同一轮次）

> **实施前环境备注**：实施前须确认当前 worktree 已执行 `pnpm install`。

### Stage 1：`bash` 观察事实与宿主受控 `metadata.__hostFileOp` 写入
- **目标**：在调度器完成态由宿主基于 WeakMap 身份与 `environment.workdir` 写入不可伪造的规范化 `metadata.__hostFileOp`，零模型 wire 变化。
- **改动文件**：
  - `packages/ohbaby-agent/src/tools/bash.ts`（`L356-362, L451-482`）：放宽观察条件为 `!runInBackground ? binding.readPath : undefined`；完整保留 `promotion === "converted"` 前台转后台提前返回；在 `status === "completed"`、`outputComplete === true`、`!result.truncated` 且 `observeShellFile` 5 元组一致的同一分支记录内部 `observedReadPath: after.path`（仍照常调用 `options.fileVersions?.remember(...)`）。
  - `packages/ohbaby-agent/src/core/tool-scheduler/tool-admission.ts`（`L48-70`）、`tools/builtin.ts`（`L41-69`）& `tools/bash.ts`（`L222, L495-499`）：在 `ToolAdmission` 增加 `readonly fileOpKind?: "read" | "modified" | "bash-read"`；`read`/`write`/`edit` 经 `withFileAccess` options 一次注入（避免双层包裹 `withToolAdmission`），**`bash` 直接在其既有的独立 admission（`tools/bash.ts:222,495-499`，含 `prepareShell`）上附加 `fileOpKind: "bash-read"`，不经 `tools/utils/file-access.ts` 重注册**。
  - `packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts`：在工具结果返回进入持久化前：
    1. **强制剥离**工具自返 metadata 中的 `__hostFileOp` 键（彻底防 `scoped override`/MCP/自定义工具伪造）；
    2. 若 `trustedToolAdmission(tool)?.fileOpKind` 存在且调用终态成功、非 `dryRun`（`metadata.dryRun !== true && input.dry_run !== true`）：取对应真实路径（`read`/`write`/`edit` 取 `metadata.path` 回退 `input.file_path`，`bash-read` 仅取 `metadata.observedReadPath`），使用 `request.environment?.workdir` 做纯词法归一化（绝不 `stat` 磁盘），写入宿主受控 `metadata.__hostFileOp = { version: 1, kind: fileOpKind === "modified" ? "modified" : "read", path: normalizedPath }`；
    3. **显式哨兵防误回填**：若工具名命中同名文件工具集合（`read`/`write`/`edit`/`bash`）但**非** WeakMap 内建实现（如 `scoped override`），宿主写入显式哨兵 `metadata.__hostFileOp = { version: 1, kind: "none" }`，防止该记录在重启或压缩时因缺少标记而被误当作升级前老历史回填。
  - `packages/ohbaby-agent/src/core/context/tool-metadata-projection.ts`（`L169-172` 及公共投影）：核验并配单测确保 `__hostFileOp` 与 `observedReadPath` 均绝不进入模型可见 `<tool_metadata>`。
- **DoD**：内建 `read`/`write`/`edit`/合规 `bash` 成功完成时写入规范化 `__hostFileOp`；`scoped override`/MCP/自定义工具尝试自填 `__hostFileOp` 被剥离；模型 wire 输出零变化。

### Stage 2：`file-ops.ts` 重构（多摘要继承、保守老会话回填、双限与整块省略支持）
- **改动文件**：
  - `packages/ohbaby-agent/src/core/context/file-ops.ts`（`L1-81`）：
    - 导出 `PersistedFileOps`（含 `version: 1`、`read`、`modified`、`readOmitted?`、`modifiedOmitted?`、`renderedOmitted?`）与 `FILE_OPS_MAX_ENTRIES = 50`、`FILE_OPS_MAX_BYTES = 8 * 1024`；
    - `extractFileOps(history, options?: { readonly maxEntries?: number; readonly maxBytes?: number })`：
      1. 按时间由旧到新合并 `history` 中所有 active `context-summary` 的 `version === 1` `metadata.fileOps`（每条内部从尾部到头部回放，完整保留 `*Omitted` 标志；绝不解析摘要正文 XML）；
      2. 采集本轮非摘要且 `part.state.status === "completed"`、非 `dryRun` 的 tool parts：
         - **首选路径**：存在宿主写入的 `part.state.metadata?.__hostFileOp` 时，若 `kind === "none"`（同名非内建哨兵）直接跳过忽略；若 `kind === "read" | "modified"` 且结构合法则直接采纳其已归一化 `path`；
         - **老会话保守回填路径**（严格仅适用于 `part.state.metadata?.__hostFileOp === undefined` 的真正升级前历史记录）：仅保守识别标准内建名 `read`、`write`、`edit`（绝不采纳 `apply_patch` 等非内建/未知别名，明确排除 `view_image`），取 `metadata.path` 回退 `input.file_path`，做纯词法 `path.normalize` 保留相对路径且绝不 `stat` 磁盘；
      3. Windows 去重键忽略大小写；`modified` 置顶并从 `read` 扣除；`read` 若已在 `modified` 则忽略（**不刷新 `modified` 的 recency**）；
      4. 50 条/类 + 整块 8 KiB（或调用方传入的更紧 `maxBytes`，包含标签、转义、换行、分隔与省略行）：超限时先裁 `read` 尾部、再裁 `modified` 尾部；超长单条整条省略并置 `*Omitted = true`；若连最小合法空块+省略行都放不下 `maxBytes`，返回 `renderedText = ""` 并将 `renderedOmitted: true` 供调用方安全跳过渲染。
    - 安全渲染：清洗/转义 `\r`/`\n` 及 `<`/`>`，截断或继承 `*Omitted === true` 时末尾附 `- ... and earlier files omitted`。
- **DoD**：新建 `file-ops.unit.test.ts` 覆盖宿主事实优先、伪造拦截、多摘要合并、老会话保守回填、先改后读、8 KiB 整块与超长整条省略、以及极窄预算下整块不渲染契约。

### Stage 3：`context-manager.ts` 候选快照统一与极限预算降级
- **改动文件**：
  - `packages/ohbaby-agent/src/core/context/context-manager.ts`（`L106-135, L822-890, L1027-1031, L1207-1215, L1286-1388, L1632-1665`）：
    - 在 `CommittableSummaryCandidate`（及初始构造对象）新增 `readonly fileOps: PersistedFileOps`；
    - `reviseCandidate` 计算一次 `fileOps` 同步供给 `candidateText`、`newTokens` 与 `candidate.fileOps`；
    - 在 `SUMMARY_BODY_TOKENS`（16,384）与 `prepare()` 预算检查吃紧时：按“常规 8 KiB → 逐步收紧 `maxBytes`（先裁 `read` 再裁 `modified`）→ **整块不渲染（`renderedOmitted: true`）**”顺序降级，确保仅正文可通过时绝不因 `fileOps` 失败；
    - `projectSummaryCandidate` 与 `commitSummaryCandidate` 均复用同一 `candidate.snapshot` 与 `candidate.fileOps`（落库至 `summary.metadata.fileOps`），提交失败/乐观锁冲突不污染上一代。
- **DoD**：新建 `file-ops-compaction.integration.test.ts` 验证 5/10 次连续压缩+重启、Mode B 缩尾、以及“仅正文可通过、加 `<read-files>` 标签即超预算”时整块不渲染且压缩成功的边界用例。

---

## 2.4 按包/目录的改动面

| 包/目录 | 新增 | 修改 | 删除 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `packages/ohbaby-agent/src/tools/` | — | `bash.ts`、`builtin.ts` | — | `observedReadPath` 5 元组记录；WeakMap 标记 4 个内建文件操作角色 |
| `packages/ohbaby-agent/src/core/tool-scheduler/` | — | `tool-admission.ts`、`scheduler.ts` | — | 剥离自填 `__hostFileOp`；为 WeakMap 内建工具写入已归一化 `__hostFileOp` |
| `packages/ohbaby-agent/src/core/context/` | `file-ops.unit.test.ts`、`file-ops-compaction.integration.test.ts` | `file-ops.ts`、`context-manager.ts`、`tool-metadata-projection.unit.test.ts` | — | 跨代继承、极限整块不渲染降级、候选快照一致与零 wire 泄漏校验 |

---

## 2.5 API / 协议 / 迁移与兼容

- **数据库迁移**：无（直接写入 `ToolPart.state.metadata.__hostFileOp` 与 `context-summary` `metadata.fileOps`）。
- **向后兼容**：老会话无 `__hostFileOp` 与 `metadata.fileOps` 时走保守内建回填，绝不解析正文 XML；旧客户端忽略未知 metadata 字段。
- **前缀缓存兼容**：`__hostFileOp` 与 `observedReadPath` 均不进入模型 wire `<tool_metadata>`。

---

## 2.6 风险与回滚

- **风险 1（同名 `scoped override` 伪造轨迹）**：**缓解**：调度器统一先剥离任何工具自返 `__hostFileOp`，仅 WeakMap 内建对象可由宿主写入。
- **风险 2（窄预算下 `fileOps` 标签挤爆 `SUMMARY_BODY_TOKENS`）**：**缓解**：最终步允许整块不渲染（`renderedOmitted: true`），确保压缩 100% 成功。
- **回滚**：无 schema 迁移，回退 `improve-2` 子分支 merge commit 即可。

---

## 2.7 与 00 边界对齐检查

- 宿主 WeakMap 认证 + 源头 `environment.workdir` 归一化 + `scoped override` 防伪：Stage 1 满足。
- 50 条/类 + 8 KiB 整块 + 先裁读后裁改 + 极限整块不渲染且 `metadata.fileOps` 保持一致：Stage 2 & 3 满足。
- 与 `/rewind files` 彻底解耦：全程满足。

---

## 2.8 不在本轮

- `tool-results/` 免审批与 `spillExempt` → `improve-1`。
- `session-scratch` 白板防失忆、交接前缀与活动态指针 → `improve-3`。
- 会话内回忆工具与 `/rewind files` → 后续独立批次。

---

## 2.9 关键改动清单

> 行号为规划基线快照（`main@946e5adb`），定位以符号为准。本表不是进度表；实施中不勾选、不回写。

| ID | 类型 | 路径 | 符号/小节 | 行号快照 | 要改什么 | 为何承重 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| C1 | 代码 | `packages/ohbaby-agent/src/tools/bash.ts` | `execute` 内 `readPath` / `observeShellFile` 段及既有独立 admission | L222、L356–362、L451–482、L495–499 | 不依赖 `options.fileVersions` 即可观察并在完整性与 5 元组一致分支写内部 `observedReadPath`（保留转后台提前返回）；在其既有独立 admission（含 `prepareShell`）直接附加 `fileOpKind: "bash-read"`（不经 `file-access.ts` 重注册） | 零误报采集 `bash` 单文件只读并保留 shell 预处理链路 |
| C2 | 代码 | `packages/ohbaby-agent/src/core/tool-scheduler/tool-admission.ts`、`tools/builtin.ts`、`core/tool-scheduler/scheduler.ts` | `ToolAdmission`、`createBuiltinTools`、工具完成结果归一化出口 | `tool-admission.ts` L48–70、`builtin.ts` L41–69、`scheduler.ts` L1790–1835, L1913–1919 | WeakMap 标明真实内建文件角色；完成态先剥离外部自填 `__hostFileOp`，对内建写受控归一化 `__hostFileOp`，对非内建同名文件工具写 `{ version: 1, kind: "none" }` 哨兵防误当老历史回填 | 杜绝 `scoped override` 伪造与重启误回填，并消除压缩阶段缺 `workdir` 断链 |
| C3 | 代码 | `packages/ohbaby-agent/src/core/context/file-ops.ts` | `extractFileOps`、`appendFileOpsSummary` | L1–81 | 支持多 active 摘要跨代继承、宿主事实优先 + 老会话保守回填、排除 `view_image`、先改后读不刷新 `modified` 排序、50 条 + 8 KiB 整块双限（先读后改、超长整条省略、极窄预算整块不渲染）与转义 | 本轮核心算法与数据契约 |
| C4 | 代码 | `packages/ohbaby-agent/src/core/context/context-manager.ts` | `SummaryCandidate`、`candidateText`、`reviseCandidate`、`commitSummaryCandidate`、`projectSummaryCandidate`、`prepare` 预算段 | L106–135、L822–890、L1027–1031、L1207–1215、L1286–1388、L1632–1665 | 候选挂载单一 `fileOps` 快照；`SUMMARY_BODY_TOKENS` 吃紧时降级直至整块不渲染（`renderedOmitted: true`），同步落库 `metadata.fileOps` | 保障压缩永不因 `fileOps` 失败且快照一致 |
| C5 | 代码 | `packages/ohbaby-agent/src/core/context/tool-metadata-projection.ts` | `bash` 与通用投影白名单 | L169–172 | 核验并补测 `__hostFileOp` 与 `observedReadPath` 零泄漏到模型 wire | 保护 Prompt Prefix Cache 零漂移 |
| D1 | 文档 | `docs/core/context/improve-10/02-change-spec.md` | §1 跨压缩文件轨迹 | 已建同步 | 与本页双向对齐的模块级规格 | 权威模块演进记录 |

### 连带影响面（不逐行列出）
- `packages/ohbaby-agent/src/core/context/file-ops.unit.test.ts`（新建）、`packages/ohbaby-agent/src/core/context/file-ops-compaction.integration.test.ts`（新建）、`packages/ohbaby-agent/src/core/context/summary-serialization.unit.test.ts`、`packages/ohbaby-agent/src/core/context/tool-metadata-projection.unit.test.ts`、`packages/ohbaby-agent/src/tools/bash.unit.test.ts`。
