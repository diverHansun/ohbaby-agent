# Session Storage improve-1：改动规格说明（只读校验与有界白板扫描）

> 本页与 [长会话记忆增强 improve-1/02](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-1/02-optimization-plan-and-change-scope.md) 及 [improve-3/02](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-3/02-optimization-plan-and-change-scope.md) 严格对齐。

---

## 1. 具体改动点（文件与符号）

### 1.1 `improve-1` 投影：`tool-results/` 纯只读目录验证（异步 + 同步）
- **`packages/ohbaby-agent/src/services/session-storage.ts`**：新增导出异步 `verifyToolResultsDirectory(environment)` 与同步 `verifyToolResultsDirectorySync(environment)`：
  - 读取 `session-storage` root，以 `lstat` + `fs.realpath.native`（及同步版）校验其本身非 symlink 重定向；
  - `<root>/tool-results` 不存在时返回 `undefined`（**绝不自动创建目录**）；存在时校验为真实目录且非软链重定向，返回规范绝对路径；Windows 大小写敏感目录无法确认同一真实根时保守返回 `undefined`。
- **`docs/services/session-storage/README.md`**：同步更新 `tool-results/` 权限说明（仅限同 owner 经 WeakMap 绑定的 5 个内建只读工具显式传参时免默认 `external_directory_read` 询问，目录子项 `deny` 直拒，写与 `bash` 仍受限）。

### 1.2 `improve-3` 投影：逐项有界 `scratch/` 清单采样
- **`packages/ohbaby-agent/src/services/session-storage.ts`**：新增导出 `listSessionScratchManifest(input)`（**保持现有 `listSessionFiles()` 与 `countSessionFiles()` 行为不变**）：
  - 复用 `sessionScratch(ownerSessionId)` 校验根目录安全，不存在时返回完整空结果；
  - 当 `scratchIsWorkingDirectory === true` 或缺省且无法经 `canonicalizeResourcePath` 证伪与 `cwd` 不同根时，一律保守仅查 `priorityRelativePaths` 与 `handoffs/` 子树，绝不扫根目录；
  - 使用 `fs.opendir()` 逐项读取（禁止全量 `fs.readdir()` 再切片），优先路径 `stat`、目录条目与重试共享同一预算（`maxVisited = 128` 项、`maxDepth = 4`、`timeoutMs = 50` + `signal?: AbortSignal`），跳过 symlink 与非常规文件，触达任一上限立即关闭句柄并置 `truncated: true`；
  - 返回 `{ entries, truncated, partialFailure, aborted, scannedCount }`，优先组在前、采样组按 `mtimeMs` 倒序，最多返回 `maxEntries`（默认 20），精确支撑上层三态空采样判定。

## 2. 改完后的关键不变量

- UI 右侧 Files 面板仍使用 `listSessionFiles()`，不受采样上限影响。
- 模型压缩提醒始终走逐项有界 `listSessionScratchManifest()`，大目录/无 workspace 永不扫全根。
