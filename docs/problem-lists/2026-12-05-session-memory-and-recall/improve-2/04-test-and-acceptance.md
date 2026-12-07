# 4. 测试与验收标准（improve-2：跨次压缩继承 `<read-files>` / `<modified-files>`）

> **执行命令约定**：实施前确认当前 worktree 已完成 `pnpm install`。全部定向门禁**必须从仓库根目录逐文件执行 `pnpm exec vitest run <单个文件>`**（或核对 Vitest 输出中实际通过测试文件集合与期望清单 **100% 集合一致**且每个文件通过用例数 > 0）。

---

## 4.1 测试范围

- **单元测试**：`core/context/file-ops.unit.test.ts`（**待新建**，宿主事实优先 + 老会话保守回填、多 active 摘要合并、终态/`dryRun` 清洗、排除 `view_image`、先改后读不刷新 `modified` 排序、50 条 + 8 KiB 整块先裁读后裁改、超长单条整条省略、极窄预算整块不渲染、Windows 大小写去重、换行与伪 XML 转义）、`tools/bash.unit.test.ts`（`observedReadPath` 5 元组一致与前台转后台提前返回）、`core/context/tool-metadata-projection.unit.test.ts`（`__hostFileOp` 与 `observedReadPath` 零泄漏到模型 wire）。
- **集成测试**：`core/context/file-ops-compaction.integration.test.ts`（**待新建**，基于真实持久化存储跑 5/10 次连续压缩 + 重启、`scoped override` 伪造 `__hostFileOp` 被调度器剥离、源头 `environment.workdir` 相对路径归一化、Mode B 缩尾、“仅正文可通过、加 `<read-files>` 标签即超预算”整块不渲染边界、乐观锁冲突不污染上一代）。

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 | 对应 02 Stage |
| :--- | :--- | :--- | :--- | :--- |
| T1 | 连续 5 次 & 10 次压缩 + 持久化重启（每类 ≤50 条、整块 ≤8 KiB） | 集成 | 预算内金标读/改路径确定性召回 **100%**、分类 **100%**、按最后成功操作倒序；投影文本、token 数与落库 `metadata.fileOps` 完全一致 | Stage 2 & 3 |
| T2 | 宿主防伪、哨兵防误回填与脏数据过滤（同名 `scoped override` 自填 `__hostFileOp` + 重启后压缩、失败/报错/中止/未完成、`edit`/`write` `dry_run`、`view_image`） | 单测/集成 | `scoped override`（同名 `read`/`write`/`edit`/`bash`）自填的 `__hostFileOp` 被宿主剥离并写入 `{ version: 1, kind: "none" }` 哨兵，**重启 + 压缩后同名 `scoped override` 零入账（不触发老历史按名回填）**；失败/试跑/`view_image` 混入 **0 条** | Stage 1 & 2 |
| T3 | 源头 `workdir` 归一化、多 active 摘要合并 & “先改后读” recency | 单测/集成 | 内建工具相对路径在写入 `__hostFileOp` 当下由 `environment.workdir` 纯词法归一化（不 `stat` 磁盘）；多 active 摘要按旧到新合并（含缺一类/纯 omitted 基线）；T1 `edit` 后 T2 `read` 仅留 `<modified-files>` 且不刷新 `modified` 排序 | Stage 1 & 2 |
| T4 | `bash` 精准观察边界（成功 vs 截断 vs 失败 vs 管道 vs 文件中途被改 vs 前台转后台） | 单测 | 仅 `simpleReadPath` 命中且成功、完整、未截断、5 元组一致时写入 `observedReadPath` 并由宿主转成 `__hostFileOp`；转后台提前返回；`observedReadPath` 与 `__hostFileOp` 零泄漏到 `<tool_metadata>` | Stage 1 & 2 |
| T5 | **8 KiB 整块预算、单条超长与“仅正文可通过、加标签即超预算”整块不渲染边界** | 单测/集成 | 8 KiB 含标签/转义/分隔/省略行；超限严格**先裁 `<read-files>` 再裁 `<modified-files>`**；超长单条整条省略不写半条路径；**当 `SUMMARY_BODY_TOKENS` 或总预算仅够正文、加 `<read-files>` 标签即超限时，整块不渲染使压缩成功，且 `metadata.fileOps` 保持结构化轨迹并标 `renderedOmitted: true`** | Stage 2 & 3 |
| T6 | 恶意路径与老会话无宿主标记保守回填 | 单测 | 路径含 `\r`/`\n`/`</read-files>` 安全转义（伪标签逃逸 **0 次**）；老会话无 `__hostFileOp` 时仅保守回填标准内建 `read`/`write`/`edit`（忽略未知别名与摘要正文 XML） | Stage 2 |
| T7 | 候选修订（Mode B 缩尾）与提交失败/乐观锁冲突 | 集成 | 修订后最终提交 `metadata.fileOps` 与最终 `snapshot` 严格一致；提交失败不污染上一代 | Stage 3 |

---

## 4.3 集成边界与回归清单

- `tools/bash.ts` → `scheduler.ts` → `tool-metadata-projection.ts` → `file-ops.ts` → `context-manager.ts` 零数据库 schema 迁移、零结构前缀缓存破坏。
- 回归：压缩摘要 6 节格式、`<image-snapshots>`、`<earlier_user_messages>`、20K 保留尾、`bash` 内存 `fileVersions` 乐观锁与 `/rewind` 现有行为不变。

---

## 4.4 验收标准（发布门 · 逐文件执行防漏跑）

> 下列命令均从仓库根目录运行，每一条必须独立退出 0 且打印通过用例数 > 0：

| 项 | 套件状态 | 根目录逐文件验证命令 |
| :--- | :--- | :--- |
| `fileOps` 继承、防伪、双限与整块不渲染单测 | **待新建** | `pnpm exec vitest run packages/ohbaby-agent/src/core/context/file-ops.unit.test.ts` |
| 5/10 次压缩重启、防伪与极限预算集成测试 | **待新建** | `pnpm exec vitest run packages/ohbaby-agent/src/core/context/file-ops-compaction.integration.test.ts` |
| 摘要序列化回归 | 存量回归 | `pnpm exec vitest run packages/ohbaby-agent/src/core/context/summary-serialization.unit.test.ts` |
| `bash` 精准观察与转后台保护 | 存量更新 | `pnpm exec vitest run packages/ohbaby-agent/src/tools/bash.unit.test.ts` |
| `__hostFileOp` / `observedReadPath` 零泄漏 wire | 存量更新 | `pnpm exec vitest run packages/ohbaby-agent/src/core/context/tool-metadata-projection.unit.test.ts` |
| 全协议结构前缀缓存契约 | 存量回归 | `pnpm exec vitest run packages/ohbaby-agent/src/core/context/prompt-cache-wire.contract.test.ts` |
| 类型与代码检查 | 全仓门禁 | `pnpm typecheck && pnpm lint` |
| 独立复核 | 人工/Agent 门禁 | Codex GPT-6.2-Astra High 在 `improve-2` 子分支逐条实跑并确认 100% 文件集合命中且用例数 > 0 |

---

## 4.5 对抗性审查要点

1. **攻击面：同名 `scoped override` 自填 `__hostFileOp` 伪造轨迹** — 防御：调度器在写入前一律先剥离工具自返 `__hostFileOp`，仅 WeakMap 内建对象由宿主写入。
2. **攻击面：预算仅够摘要正文，强行拼 `<read-files>` 导致整轮压缩 fail** — 防御：极限预算下整块不渲染并置 `renderedOmitted: true`，保压缩成功且不断代。
3. **攻击面：旧摘要正文内引用的 `<modified-files>` 被当真** — 防御：绝不解析摘要正文 XML，只认 `version === 1` 的 typed `metadata.fileOps`。
4. **攻击面：`bash` 读取期间文件被改写或输出截断** — 防御：严格在 `observeShellFile` 5 元组一致 + `outputComplete && !truncated` 分支才写入 `observedReadPath`。
