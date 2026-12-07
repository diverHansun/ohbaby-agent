# Context improve-10：测试与验收标准

> 对齐 [improve-2/04](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-2/04-test-and-acceptance.md) 与 [improve-3/04](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-3/04-test-and-acceptance.md)。

- **`improve-2`**：5/10 次压缩 + 持久化重启预算内召回 100%、分类 100%；`scoped override` 自填 `__hostFileOp` 被剥离并写 `{ version: 1, kind: "none" }` 哨兵（重启 + 压缩后同名 scoped override 零入账）；失败/`dryRun`/`view_image`/读写重复/伪 XML/半条假路径 0 条；先改后读不刷新 `modified` 排序；“仅正文可通过、加标签即超预算”时整块不渲染且压缩成功；`__hostFileOp` / `observedReadPath` 零泄漏 wire。
- **`improve-3`**：仅完整空写 `app_state` 凭据（部分失败/中止不误锁），后续 5 轮及重启 0 次扫盘 / 0 次任务账本查询（区别于读 SQLite 凭据）；删会话树精确清树内全部 session 键且保留相邻会话；真实 `instance.turn` 首轮获交接目录；2 个 `generic` 并行零覆盖、2 个 `explore` 零写盘、复用子实例旧前缀 100% 不变；`active-work` 双存储 + `registry.list` 零跨 scope 串味。
- **根目录逐文件验证命令（每条须独立通过且用例数 > 0）**：
  - `pnpm exec vitest run packages/ohbaby-agent/src/core/context/file-ops.unit.test.ts`（待新建）
  - `pnpm exec vitest run packages/ohbaby-agent/src/core/context/file-ops-compaction.integration.test.ts`（待新建）
  - `pnpm exec vitest run packages/ohbaby-agent/src/core/context/summary-serialization.unit.test.ts`
  - `pnpm exec vitest run packages/ohbaby-agent/src/core/context/tool-metadata-projection.unit.test.ts`
  - `pnpm exec vitest run packages/ohbaby-agent/src/core/context/prompt-cache-wire.contract.test.ts`
  - `pnpm exec vitest run packages/ohbaby-agent/src/services/reminder/scratch-manifest.unit.test.ts`（待新建）
  - `pnpm exec vitest run packages/ohbaby-agent/src/services/reminder/active-work.unit.test.ts`（待新建）
  - `pnpm exec vitest run packages/ohbaby-agent/src/services/reminder/scratch-handoff-compaction.integration.test.ts`（待新建）
  - `pnpm exec vitest run packages/ohbaby-agent/src/services/reminder/reminder.unit.test.ts`
  - `pnpm exec vitest run packages/ohbaby-agent/src/services/reminder/goal.unit.test.ts`
  - `pnpm exec vitest run packages/ohbaby-agent/src/services/session/archive.integration.test.ts`
