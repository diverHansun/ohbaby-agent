# 讨论记录与已确认要点（improve-2：跨次压缩继承 `<read-files>` / `<modified-files>`）

> 2026-12-07 与用户讨论定稿，并于 Phase 1 / Phase 1b 双模型评审后最终收口（基线 `main@946e5adb`）。本轮对应原总规划中的「优化 1」，正式方案见 01–04。

---

## 1. 背景与动机

当前 `core/context/file-ops.ts` 仅从单次压缩的 `historyToCompress` 中按工具名与原始 `input` 提取文件清单，既不跨次压缩继承，也没做终态/`dryRun` 过滤、读写互斥、宿主身份防伪与上限保护。长会话压缩两轮后，早期读过或改过的文件轨迹就会彻底消失，而失败调用、试跑或同名 `scoped override` 路径又可能污染清单。

---

## 2. 已确认：目标与范围

| 决策项 | 结论 |
| :--- | :--- |
| 持久化结构 | 在每次提交的 `context-summary` part 的 `metadata` 中持久化版本化结构 `fileOps: { version: 1, read: string[], modified: string[], readOmitted?: boolean, modifiedOmitted?: boolean, renderedOmitted?: boolean }`，按最近一次成功操作倒序排列。 |
| 宿主可信事实源与防伪（D1 + Phase 1b/1c 收口） | 因为 `scheduler.ts:1913-1919` 允许同名 `scoped override`，**不能仅按工具名 + 工具返回 metadata 采集**。锁定为：由宿主在工具执行完成落库前，先剥离任意工具自返 `__hostFileOp`，随后① 对 `tool-admission.ts` WeakMap 确认的真实内建工具（`read`、`write`、`edit`、`bash`）写入受控 `metadata.__hostFileOp = { version: 1, kind: "read" \| "modified", path }`；② 对**所有同名文件工具（`read`/`write`/`edit`/`bash`）中非 WeakMap 内建实现的调用**（如 scoped override）写入显式哨兵标记 `metadata.__hostFileOp = { version: 1, kind: "none" }`，彻底杜绝其被误当成老历史回填；**`view_image` 不计入 `<read-files>`**；`bash` 直接在其既有独立 admission（`tools/bash.ts:222,495-499`，含 `prepareShell`）附加 `fileOpKind`，不经 `file-access.ts` 重注册；老历史按名保守回填严格仅适用于 `metadata.__hostFileOp === undefined` 的真正升级前记录。 |
| 相对路径 `workdir` 归一化时机 | `context-manager.ts:845-888`（`reviseCandidate`）拿不到 `workdir`。锁定为：**在宿主写入可信 `metadata.__hostFileOp` 事实时（已有 `environment.workdir`）即完成纯词法归一化**（绝不 `stat` 磁盘），无需硬穿 4 个 compaction 结构体；老会话无宿主标记回填时若无 `workdir` 则保留词法规范化后的相对路径且绝不 `stat` 磁盘。 |
| 终态与 `dry_run` 清洗 | 仅采纳 `part.type === "tool"`、`part.state.status === "completed"` 且非 `dryRun`（`metadata.dryRun !== true` 且 `input.dry_run !== true`）的调用；失败、报错、中止、未完成与试跑调用一律剔除。 |
| 多摘要合并与 recency 规则 | 按时间序由旧到新合并 `historyToCompress` 中多条 active `context-summary` 的 `metadata.fileOps`（每条内部从旧到新回放）与本轮成功 tool parts；执行 `read \ modified` 扣除；**先改后读同一文件时，文件留在 `modified` 且不因后续 `read` 刷新 `modified` 的 recency 顺序**。 |
| 8 KiB 双限与预算降级最终步（Q2-细节 + Phase 1b 收口） | `read` 与 `modified` **各保留最近 50 条**，且渲染整块（含 XML 标签、转义、分隔与省略行）合计 **≤ 8 KiB UTF-8**；超限或 `SUMMARY_BODY_TOKENS`（16,384）/总请求预算吃紧时，确定性**先裁 `<read-files>` 尾部、再裁 `<modified-files>` 尾部**（超长单条整条省略不写半条假路径）；**当连 `<read-files>`/`<modified-files>` 标签和省略行都放不下时，允许整块不渲染**，确保 `fileOps` 永不导致压缩失败，同时 `metadata.fileOps` 仍保留有界结构化轨迹并置 `renderedOmitted: true`（便于下一次预算充裕的压缩继续继承），投影文本与提交 `snapshot` 保持完全一致。 |
| 老会话兼容 | 旧摘要不含 typed `metadata.fileOps` 时，仅从当前仍可见的原始成功内建 tool parts 做一次有界回填；**绝不解析旧摘要正文里的 `<read-files>` / `<modified-files>` XML**。 |
| 与 `/rewind files` 解耦（D2） | `<modified-files>` 仅是面向 Prompt 的轻量有界路径索引，绝不充当 `/rewind files` 的文件回滚清单；两者彻底解耦。 |
| 关键改动清单 | 用户已确认在 `02` 写入 `2.9 关键改动清单`，并同步产出模块级改进文档 [docs/core/context/improve-10/](../../../core/context/improve-10/02-change-spec.md)。 |

---

## 3. 已确认：边界（不做的事）

| 项 | 归属 |
| :--- | :--- |
| 通用 `bash` 命令字符串路径解析 | 明确否决 |
| 把 `view_image` 混入 `<read-files>` 或假设存在内建 `apply_patch` | 明确不做 |
| `/rewind files` 文件内容快照与回滚 | 独立后续议题，与本轮零耦合 |
| 压缩后自动重读 Top-5 源码文件内容 | 明确不做 |
| `tool-results/` 只读免审批（优化 2）与 `session-scratch` 白板（优化 3） | 分别归属 `improve-1` 与 `improve-3` |
| 会话内回忆工具（`history_search` + `history_read`） | 后续独立批次 |

---

## 4. 参考项目

重点借鉴 Pi 与 Step-Code 的 `prevCompaction.details.{readFiles, modifiedFiles}` 继承与 `computeFileLists`（`read \ modified`），并结合 `ohbaby-agent` WeakMap 宿主事实源、持久化终态、`dryRun` 与 `simpleReadPath` 做得更精准；严格对齐 ZCode / Kimi-Code / Claude Code 将压缩文件清单与文件回滚彻底解耦的原则。详见 [03-reference-projects.md](./03-reference-projects.md)。
