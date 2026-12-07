# Sandbox improve-3：测试与验收标准

> 对齐 [长会话记忆增强 improve-1/04](../../problem-lists/2026-12-05-session-memory-and-recall/improve-1/04-test-and-acceptance.md)。

- **路径 containment 单测**：`isInsideSessionToolResults` 对 `<storage>/tool-results` 及子文件返回 `true`；对 `<storage>/tool-results-evil/a.txt`、`<storage>/subagents/x`、`<otherOwner>/tool-results/a.txt`、`..` 逃逸均返回 `false`；原生 Windows 大小写敏感目录不确定时保守回落审批。
- **写与 Shell 隔离回归**：`TrustedRootRegistry.contains()` 与 `SandboxLease.resolvePathForWrite()` 对 `tool-results/` 继续返回 `false` / 抛 `SandboxBoundaryError`；`lease.preflight()` 对访问 `tool-results/` 的 `bash` 命令继续判外部路径。
- **根目录逐文件验证命令（每条须通过且用例数 > 0）**：
  - `pnpm exec vitest run packages/ohbaby-agent/src/sandbox/path-boundary.integration.test.ts`
  - `pnpm exec vitest run packages/ohbaby-agent/src/sandbox/preflight.unit.test.ts`
