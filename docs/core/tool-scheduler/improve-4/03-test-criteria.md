# Tool Scheduler improve-4：测试与验收标准

> 对齐 [长会话记忆增强 improve-1/04](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-1/04-test-and-acceptance.md)。

- **权限三态、子项 `deny` 直拒与同源取参**：5 个内建实现对象显式传参读同 owner `tool-results/` 零 `external_directory_read`；目录工具命中子路径 `deny` 直接拒绝（即使父目录已获批也不执行）；既有运行时 `ask` 必问；参数走私、缺省 `"."`、`write`/`edit`/`bash`/MCP/`scoped override`/`subagents/`/兄弟 owner/fork/同步 `ENOENT` 软链逃逸/`O_NOFOLLOW`+`(dev, ino)` 替换均拦截或回落（未授权放行 0 次）。
- **双层 `spillExempt` 与历史回放**：`glob`/`list` 触层一 + 超限成功/错误样本触层二产生二次文本 spill **0 个**；伪造 `metadata.spillExempt: true` 无效；旧尾注与 JSON 错误封装重放零重复、零失配；`view_image` 媒体快照独立核对。
- **根目录逐文件验证命令（每条须通过且用例数 > 0）**：
  - `pnpm exec vitest run packages/ohbaby-agent/src/tools/session-storage.scheduler.integration.test.ts`
  - `pnpm exec vitest run packages/ohbaby-agent/src/core/tool-scheduler/scheduler.unit.test.ts`
  - `pnpm exec vitest run packages/ohbaby-agent/src/tools/tool-output-persistence.integration.test.ts`
  - `pnpm exec vitest run packages/ohbaby-agent/src/utils/capped-output-file.unit.test.ts`（待新建）
  - `pnpm exec vitest run packages/ohbaby-agent/src/core/context/tool-metadata-projection.unit.test.ts`
