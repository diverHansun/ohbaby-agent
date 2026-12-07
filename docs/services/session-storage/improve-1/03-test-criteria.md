# Session Storage improve-1：测试与验收标准

> 对齐 [improve-1/04](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-1/04-test-and-acceptance.md) 与 [improve-3/04](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-3/04-test-and-acceptance.md)。

- **`verifyToolResultsDirectory` / `verifyToolResultsDirectorySync`**：目录不存在返回 `undefined` 且不建目录；`tool-results` 或其父目录为 symlink 时返回 `undefined`；合法真实目录返回规范路径；Windows 大小写敏感不确定场景保守返回 `undefined`。
- **`listSessionScratchManifest`**：
  - 10,000+ 文件目录经 `fs.opendir()` 共享预算严格 ≤128 项、本地 SSD P95 ≤50ms、`truncated: true`，且优先路径精准命中；
  - `scratchIsWorkingDirectory: true` 或缺省无法证伪时仅返回 `handoffs/` 与显式优先项，绝不暴露根目录普通文件；
  - 区分完整空、部分失败（`partialFailure`）与中止（`aborted`）；symlink、嵌套超深目录、非法 `..` 路径 100% 跳过；
  - `listSessionFiles()` 存量集成测试全绿。
- **根目录逐文件验证命令（须通过且用例数 > 0）**：
  - `pnpm exec vitest run packages/ohbaby-agent/src/services/session-storage.integration.test.ts`
