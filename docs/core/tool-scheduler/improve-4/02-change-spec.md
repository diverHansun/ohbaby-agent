# Tool Scheduler improve-4：改动规格说明（WeakMap 白名单、同源取参、句柄绑定与双层 spillExempt）

> 本页与 [长会话记忆增强 improve-1/02](../../../problem-lists/2026-12-05-session-memory-and-recall/improve-1/02-optimization-plan-and-change-scope.md) 严格对齐，是其在 `core/tool-scheduler` 及直接关联工具边界上的投影。

---

## 1. 具体改动点（文件与符号）

- **`packages/ohbaby-agent/src/core/tool-scheduler/tool-admission.ts`（`L48-70`）、`tools/utils/file-access.ts`（`L46-65`）、`tools/builtin.ts`（`L41-69`）**：
  - 在 `ToolAdmission` 增加 `readonly toolResultsReadOnly?: boolean` 与 `readonly pathParam?: "file_path" | "path"`，经 `withFileAccess` options 一次注入（**避免二次调用 `withToolAdmission` 造成双层包裹 `execute`**），仅标记 `read`/`grep`/`glob`/`list`/`view_image` 五个内建实现对象。
- **`packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts`（`L284-291, L509-542, L915, L1481-1539, L1650, L1795, L1826, L1959-2087`）**：
  - 在 `createPermissionContext`：对 WeakMap 标记的 5 工具**仅读取 `admission.pathParam` 唯一路径字段**（排除缺省 `"."` 与别名走私）；对目录型工具（`glob`/`grep`/`list`）扫描 `sessionRules`，若存在匹配目标目录或其任一子路径的 `deny` 规则，**直接拒绝整次调用（不回落审批，哪怕父目录此前已获批）**；经 `verifyToolResultsDirectory` + canonical containment 通过（Windows 大小写不确定时保守回落审批）后置 `externalRead = false`、`toolResultsReadPath`、`toolResultsRootDir`；既有运行时 `ask` 照常生效。
  - 在 `executionEnvironmentFor`：独立返回 `createToolResultsReadEnvironment(environment, toolResultsRootDir)`（不复用词法版 `createExternalReadEnvironment`）：同步 `resolvePath` 用 `verifyToolResultsDirectorySync` + `fs.realpathSync.native` 做 containment（失败/逃逸抛错，封闭 `ENOENT` 逃逸口）；异步 `resolvePathForExisting` 用 `verifyToolResultsDirectory` + `fs.realpath.native` 复核并向受控读取提供 `(dev, ino)` 身份；绝不放宽 `resolvePathForWrite`。
  - 在 `executeToolWithTimeout`（`L915`）及 `contextFor`（`L1650`）构造 `ToolExecutionContext` 时注入 per-call `spillExempt`，并在两处 `guardToolOutput`（`L1795, L1826`）透传 `{ spillExempt }`。
- **`packages/ohbaby-agent/src/tools/read.ts`（`L77-85`）、`tools/utils/read-file-page.ts`（`L104-125`）、`tools/utils/text-files.ts`（`L273-310`，`openRegularFile` / `readBoundedFile`）、`tools/view-image.ts`（`L27-35`）**：POSIX 下打开最终路径分量加 `O_NOFOLLOW`（Windows 保守）并将 containment `(dev, ino)` 绑定到句柄 `fstat` 校验；`text-files.ts` 采用 opt-in 参数（`{ noFollow?: boolean; expectedDeviceInode?: { dev: number; ino: number } }`），仅 `view_image` 命中 `tool-results/` 受控环境时启用，`edit.ts:93` 与 `write.ts:79` 行为 100% 保持不变。
- **`packages/ohbaby-agent/src/core/tool-scheduler/types.ts`（`ToolExecutionContext`, `L96-120`）、`output-guard.ts`（`L17-103`）、`tools/utils/output.ts`（`L17-55`）**：双层支持宿主 `spillExempt`（跳过写盘、严守 64 KiB/32 KiB 预算与错误封装，绝不读 `result.metadata`）。
- **`packages/ohbaby-agent/src/utils/capped-output-file.ts`（`L155-168`）与 `core/context/tool-metadata-projection.ts`（`L550-610`）**：升级 `outputFileNotice()`（`unavailable` 无路径指引）+ 导出 `legacyOutputFileNotice()` 兼容历史重放 `endsWith` 剥离。

## 2. 改完后的关键不变量

- 权限与执行取参严格同源；子项 `deny` 直接拒绝绝不降级成父目录审批；`resolvePath` 保持同步签名且无词法绕过。
- 实施验收后，在 `docs/core/tool-scheduler/architecture.md` 补充指向本页的演进链接。
