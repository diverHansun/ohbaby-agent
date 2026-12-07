# Sandbox improve-3：改动规格说明（tool-results/ 只读路径判定）

> 本页与 [长会话记忆增强 improve-1/02](../../problem-lists/2026-12-05-session-memory-and-recall/improve-1/02-optimization-plan-and-change-scope.md) 严格对齐，是其在 `sandbox` 模块的精简投影。

---

## 1. 具体改动点（文件与符号）

- **`packages/ohbaby-agent/src/sandbox/trusted-roots.ts`**：
  - 新增纯判定导出函数 `resolveSessionToolResultsDir(roots: readonly TrustedRoot[]): string | undefined`：从 `kind === "session-storage"` 的可信根推导 `<storage>/tool-results` 绝对路径。
  - 新增纯判定导出函数 `isInsideSessionToolResults(roots: readonly TrustedRoot[], target: string): boolean`：调用 `containsOrEqualPath(toolResultsDir, target)` 做基础 containment 判定（防同前缀兄弟目录）；执行期真实物理根一致性由 `services/session-storage.ts` 的异步 `verifyToolResultsDirectory` / 同步 `verifyToolResultsDirectorySync` 与 `createToolResultsReadEnvironment` 经 `realpath.native` / `realpathSync.native` 二次确认（Windows 大小写敏感目录无法确认同一物理根时保守回落审批）。
  - **保持不变（安全不变量）**：不新增 `TrustedRootKind`，不修改 `TrustedRootRegistry.contains()`、`isSessionSystemPath()`、`isShellTrustedRootKind()` 与 `SandboxLease.resolvePathForWrite()`。

## 2. 改完后的模块边界

- `sandbox` 保持对写与 Shell 的零放宽；`tool-results/` 只读访问仅通过 `core/tool-scheduler` 对 WeakMap 绑定的 5 个内建只读工具构造的受控只读环境生效。
- 实施验收后，在 `docs/sandbox/architecture.md` 补充指向本页的演进链接。
