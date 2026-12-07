# 2. 优化方案与改动面（improve-1：tool-results/ 只读免审批与结构化回执）

> 本页为交给后续实施分支的**执行契约**，对应总规划「优化 2」。模块级精简投影见 [docs/sandbox/improve-3/02-change-spec.md](../../../sandbox/improve-3/02-change-spec.md)、[docs/core/tool-scheduler/improve-4/02-change-spec.md](../../../core/tool-scheduler/improve-4/02-change-spec.md)、[docs/services/session-storage/improve-1/02-change-spec.md](../../../services/session-storage/improve-1/02-change-spec.md)。

---

## 2.1 方案总览

不向 `TrustedRootKind` 新增会被 `bash`/写路径误认的通用 root kind，而是依托现有 `tool-admission.ts` WeakMap 与 `scheduler.ts` 受控环境机制，建立**同源取参、同步/异步双闭环、打开时点绑定的 `tool-results/` 只读免外部读询问通道**：

```mermaid
flowchart LR
  Call["工具调用"] --> Param["同源提取唯一路径字段<br/>（与 file-access.ts:51-55 一致；缺省 '.' 不进白名单）"]
  Param --> DenyCheck{"目录工具命中目标或任一子路径 deny?"}
  DenyCheck -->|"是"| HardDeny["直接拒绝整次调用<br/>（绝不回落审批，哪怕父目录曾获批）"]
  DenyCheck -->|"否"| Id{"1. WeakMap 绑定 5 内建实现对象?<br/>2. 命中 owner canonical tool-results?<br/>3. 非 Windows 大小写不确定根?"}
  Id -->|"否（write/edit/bash/MCP/override/缺省 '.'）"| Normal["沿用既有审批/拦截规则<br/>（普通允许 / deny 拒绝 / 运行时 ask / 外部读审批）"]
  Id -->|"是"| Perm["取消默认 external_directory_read 询问<br/>（工具级 deny 与既有运行时 ask 照常生效）"]
  Perm --> Env["createToolResultsReadEnvironment<br/>- resolvePath: 同步 fs.realpathSync containment<br/>- resolvePathForExisting: 异步 verifyToolResultsDirectory + realpath<br/>- read/view_image 打开时点 O_NOFOLLOW + (dev,ino) fstat 绑定"]
  Env --> Exec["executeToolWithTimeout 注入宿主 spillExempt=true"]
  Exec --> L1["层 1: persistDisplayedOutput (glob/list)<br/>spillExempt 时不写盘、严守 64 KiB"]
  L1 --> L2["层 2: guardToolOutput<br/>spillExempt 时不写盘、严守 32 KiB 预览<br/>兼容历史 endsWith 回放识别"]
```

---

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
| :--- | :--- | :--- | :--- | :--- |
| 内建工具身份与防双层包裹 | 在 `ToolAdmission`（`tool-admission.ts:48-55` WeakMap）新增 `readonly toolResultsReadOnly?: boolean` 与 `readonly pathParam?: "file_path" \| "path"`，由 `withFileAccess` options 一次写入（**禁止对同一 tool 二次调用 `withToolAdmission` 以避免双层包裹 `tool.execute`**），仅在 `tools/builtin.ts` 注册 `read`/`grep`/`glob`/`list`/`view_image` 五个实际实现对象时开启 | 宿主对象引用不可伪造，`scoped override`/module/skill/自定义工具/MCP 天然无豁免，且无双层 `execute` 包裹风险 | 按工具名/非 MCP 判断，或在 `withFileAccess` 外再套一层 `withToolAdmission` | `withFileAccess` 需接受极简可选标志 |
| 权限与执行取参严格同源 | `createPermissionContext` 对 WeakMap 标记的 5 个内建工具，**只读取该工具实际消费的唯一路径字段**（`read`/`view_image` 仅取 `file_path`；`glob`/`grep`/`list` 仅取 `path`，且缺省 `"."` 不进白名单），不走 `scheduler.ts:284-291` 三字段首值兜底；白名单、路径 `deny` 与 `spillExempt` 均基于同一字段判定 | 彻底杜绝同时传 `path` 与 `file_path` 的参数走私与判定/执行脱钩 | 沿用 `getFilePathParam` 三字段首值匹配 | 需在 `scheduler.ts` 为白名单工具按 `admission.pathParam` 取参 |
| 同步 `resolvePath` vs 异步 `resolvePathForExisting` | `createToolResultsReadEnvironment` **独立实现**（不复用纯词法的 `createExternalReadEnvironment.resolvePath`）：① 同步 `resolvePath(inputPath): string` 使用同步 `fs.realpathSync` 核验 `session-storage` 与 `tool-results/` 非重定向，并对目标路径或最深存在父目录做同步 containment，失败或逃逸立即抛错（彻底封闭 `file-access.ts:30-43` `readTarget()` 的 `ENOENT` 回退口）；② 异步 `resolvePathForExisting` 调用 `verifyToolResultsDirectory` + `fs.realpath` 复核；③ **绝不覆写放宽 `resolvePathForWrite`** | 严格遵守 `core/tool-scheduler/types.ts:78` 的同步 `resolvePath` 签名，消除异步伪代码矛盾与词法绕过 | 在同步方法里写 `await` 或沿用词法 `path.resolve` | 同步 `realpathSync` 仅在受控 `tool-results/` 路径的 `ENOENT`/词法路径调用，单次开销微秒级 |
| 打开时点句柄绑定（`read` / `view_image`） | 将 `tools/read.ts:77-85` 与 `tools/utils/read-file-page.ts:104-125` 以及 `tools/view-image.ts:27-35` 正式纳入 Stage 1：在 POSIX 下打开最终路径分量加 `O_NOFOLLOW`（Windows 侧保守处理），并将 containment 核验时取得的 `(dev, ino)` 传入打开阶段与句柄 `fstat` 严格比对，不一致立即拒绝 | 弥补现有 `read-file-page.ts:104-118` 缺少 `O_NOFOLLOW` 及 `assertVersion` 双跟随软链的缺口 | 仅依赖 `resolvePathForExisting` 返回字符串后再另行 `open` | 需给 `readFilePage` 增加可选期望身份参数 `(expectedIdentity?: { dev, ino })` |
| 目录子项 `deny` 规则直接拒绝 | 对目录型读取工具（`glob`/`grep`/`list`），在 `createPermissionContext` / 权限评估阶段显式扫描 `sessionRules`：若存在匹配目标目录或其任一子路径（如 `tool-results/**`、`tool-results/secret*`）的持久 `deny` 规则，**直接拒绝整次递归调用（绝不回落审批，哪怕父目录此前已获外部读审批也不放行）** | `scheduler.ts:1481-1491,1529-1539` 普通外部读审批可放行父目录，若仅回落审批会绕过子项 `deny` | 回落到普通外部读审批 | 存在局部子项 `deny` 时需改用具体单文件 `read` 访问未被拒文件 |
| `spillExempt` 与历史尾注兼容 | 在 `executeToolWithTimeout`（`scheduler.ts:915,1650`）构造 `ToolExecutionContext` 时按本次调用是否命中 `toolResultsReadPath` 注入 per-call `spillExempt`，并同参透传两处 `guardToolOutput`（`L1795, L1826`）；升级 `outputFileNotice()`（`unavailable` 无检索路径指引）并导出 `legacyOutputFileNotice()`，让 `tool-metadata-projection.ts:550-610` 同时识别新旧尾注 `endsWith` | MCP `writeToolBinaryOutput` 与 `web.ts:490` 因 per-call 隔离绝不受误伤；老会话重放零重复尾注、零错误封装破坏 | 从 `result.metadata` 读取或仅替换新文案 | 多维护约 15 行旧尾注兼容匹配 |

### 2.2.1 五个读取入口的对象绑定与残余窗口契约

| 工具 | 准备期与执行期校验 | 消费时点与 OS 级残余边界 |
| :--- | :--- | :--- |
| **`read`** | 同源取 `file_path`；`createToolResultsReadEnvironment` 校验 `tool-results/` 非重定向与目标 `realpath`；在 containment 校验同时记录目标 `(dev, ino)`，传入 `read.ts` → `read-file-page.ts`，POSIX 下以 `O_RDONLY \| O_NONBLOCK \| O_NOFOLLOW` 打开并核对句柄 `fstat` 的 `(dev, ino)` 一致（Windows 保守处理，无法证同则拒绝）。 | 最终路径分量防软链替换已闭合；**残余 OS 边界**：POSIX 无逐段 `openat(O_DIRECTORY\|O_NOFOLLOW)` 遍历前，父目录组件若被非调度外部进程在 `realpath` 与 `open` 极短间隙并发替换仍存在 OS 级残余窗口。 |
| **`view_image`** | 同源取 `file_path`；同上 containment 校验与 `(dev, ino)` 绑定 + POSIX `O_NOFOLLOW` 打开并核对句柄 `fstat`；产物照常经 `writeSessionMedia` 写入 `tool-results/images/`（不计入文本二次 spill）。 | 同 `read`：最终路径分量已闭合，父目录组件并发替换属 OS 级残余边界。 |
| **`list`** | 同源取 `path`（缺省 `"."` 不豁免）；目录及子项 `deny` 直接拒绝；双次 `realpath` 复核目录与 `tool-results/` 根未重定向；列目录跳过 symlink 子项。 | 存在 `realpath` 复核到 `fs.readdir` 之间的 OS 级残余 TOCTOU 窗口；不跟随软链。 |
| **`grep` / `glob`** | 同源取 `path`（缺省 `"."` 不豁免）；目录及子项 `deny` 直接拒绝；双次 `realpath` 复核目录/文件与 `tool-results/` 根未重定向；传给 `rg` 子进程禁用 `--follow`/`-L`。 | 因调用外部 `rg` 子进程，存在 `realpath` 校验到 `rg` 实际打开之间的 OS 级残余 TOCTOU 窗口；子项 `deny` 已通过直接拒绝整次递归收敛。 |

> **Windows 大小写敏感目录保守策略**：执行期以 `fs.realpath.native`（同步 `fs.realpathSync.native`）核验真实物理路径；在 `win32` 上若无法证明 `tool-results/` 根与目标处于同一真实物理根（如目录启用大小写敏感属性导致大小写路径不一致或系统调用异常），保守判定为非白名单并回落既有审批。

---

## 2.3 分阶段实施（均属 `improve-1` 同一轮次）

> **实施前环境备注**：当前干净 worktree 尚无 `node_modules`，实施前须确认已执行 `pnpm install` 再运行门禁测试。

### Stage 1：WeakMap 同源白名单、同步/异步受控环境、句柄绑定与子项 `deny` 直拒
- **改动文件**：
  - `packages/ohbaby-agent/src/sandbox/trusted-roots.ts`：新增纯判定辅助 `resolveSessionToolResultsDir(roots)` 与 `isInsideSessionToolResults(roots, target)`；**不改动 `TrustedRootKind`、`TrustedRootRegistry.contains()`、`isSessionSystemPath()`、`isShellTrustedRootKind()`**。
  - `packages/ohbaby-agent/src/services/session-storage.ts`：导出无副作用校验 `verifyToolResultsDirectory(environment)`（异步）及配套同步校验 `verifyToolResultsDirectorySync(environment)`（供同步 `resolvePath` 调用），均使用 `lstat`/`realpath.native`（及同步版）校验 `<session-storage>` 与 `<session-storage>/tool-results` 存在、为真实目录且非软链重定向，**绝不自动创建目录**。
  - `packages/ohbaby-agent/src/core/tool-scheduler/tool-admission.ts`、`tools/utils/file-access.ts`、`tools/builtin.ts`：在 `ToolAdmission` 增加 `readonly toolResultsReadOnly?: boolean` 与 `readonly pathParam?: "file_path" | "path"`；通过 `withFileAccess` options 一次注入（**严禁二次调用 `withToolAdmission` 造成双层包裹 `execute`**），仅对 `tools/builtin.ts` 注册的 `read`/`grep`/`glob`/`list`/`view_image` 五个实际实现对象置 `true`。
  - `packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts`：
    - 在 `createPermissionContext`（`L1959-2064`，`category === "readonly"` 分支）：
      1. 校验 `admission = trustedToolAdmission(tool)`；若 `admission?.toolResultsReadOnly === true`，**仅提取 `admission.pathParam` 对应的唯一路径参数**（忽略/不借用其他别名参数；缺省 `"."` 时不进白名单）；
      2. 对目录型读取工具（`glob`/`grep`/`list`），显式扫描 `sessionRules`：若存在匹配目标目录或其任一子路径的 `deny` 规则，**标记直接拒绝（绝不回落审批，哪怕父目录此前已获外部读审批）**；
      3. 调用 `verifyToolResultsDirectory(request.environment)` 与 canonical `realpath.native` containment 校验；Windows 大小写不确定时保守回落审批；
      4. 全部通过时置 `externalRead = false`、`toolResultsReadPath = canonicalPath`、`toolResultsRootDir = verifiedDir`；工具级 `deny` 与既有运行时 `ask` 照常生效。
    - 独立新增 `createToolResultsReadEnvironment(environment, toolResultsRootDir)` 并在 `executionEnvironmentFor`（`L2066-2087`）启用：
      - 同步 `resolvePath(inputPath): string`：调用 `verifyToolResultsDirectorySync` 与 `fs.realpathSync.native` 对目标路径或最深存在父目录做同步 containment，失败或逃逸立即抛错（彻底封闭 `file-access.ts:30-43` `readTarget()` `ENOENT` 回退口）；
      - 异步 `resolvePathForExisting(inputPath)`：调用 `verifyToolResultsDirectory` 与 `fs.realpath.native` 复核 containment，同时记录核验时的文件身份 `(dev, ino)` 供受控文件读取工具消费；
      - 绝不放宽 `resolvePathForWrite`。
  - `packages/ohbaby-agent/src/tools/read.ts`（`L77-85`）、`packages/ohbaby-agent/src/tools/utils/read-file-page.ts`（`L104-125`）、`packages/ohbaby-agent/src/tools/utils/text-files.ts`（`L273-310`，`openRegularFile` / `readBoundedFile`）、`packages/ohbaby-agent/src/tools/view-image.ts`（`L27-35`）：
    - POSIX 下打开最终路径分量加 `O_NOFOLLOW`（`O_RDONLY | O_NONBLOCK | O_NOFOLLOW`；Windows 保守处理），并将 containment 核验得到的 `(dev, ino)` 绑定到打开句柄的 `fstat` 校验，不一致立即关闭句柄并报错拒绝；
    - 为避免波及共用 `openRegularFile` 的 `edit.ts:93` 与 `write.ts:79`，`tools/utils/text-files.ts` 采用 **opt-in 参数**（`{ noFollow?: boolean; expectedDeviceInode?: { dev: number; ino: number } }`），仅 `view_image` 在命中 `tool-results/` 受控环境时启用并透传 containment 阶段的 `(dev, ino)`，`edit`/`write` 路径行为 100% 保持不变。
- **DoD**：5 个注册内建只读实现对象显式传参读同 owner `tool-results/` 零 `external_directory_read`；参数走私、缺省 `"."`、子项 `deny`（含已批父目录）、`ENOENT` 同步回退、`O_NOFOLLOW` 软链替换、`scoped override`/MCP/写/`bash`/兄弟 owner/fork/`subagents/` 与既有运行时 `ask` 全部按契约拦截或询问。

### Stage 2：双层 `spillExempt`、历史兼容与结构化回执
- **改动文件**：
  - `packages/ohbaby-agent/src/core/tool-scheduler/types.ts`（`ToolExecutionContext`，`L96-120`）：新增 `readonly spillExempt?: boolean`（per-call 宿主内部态）。
  - `packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts`：在 `executeToolWithTimeout`（`L915`）及 `contextFor`（`L1650`）构造 `ToolExecutionContext` 时按本次调用注入 `spillExempt: Boolean(prepared.permissionContext.toolResultsReadPath)`（因此 `web.ts:490` 与 MCP `writeToolBinaryOutput` 永不获 `spillExempt: true`），并在两处 `guardToolOutput`（`L1795, L1826`）透传 `{ spillExempt }`。
  - `packages/ohbaby-agent/src/tools/utils/output.ts`（`persistDisplayedOutput`，`L17-55`）与 `packages/ohbaby-agent/src/core/tool-scheduler/output-guard.ts`（`guardToolOutput`，`L17-103`）：宿主 `spillExempt === true` 时跳过 `writeToolOutput()`，严守 64 KiB / 32 KiB 预算与错误封装并附简洁不二次落盘提示（文案由 Neon 按 `humanizer` 撰写）；绝不读 `result.metadata.spillExempt`。
  - `packages/ohbaby-agent/src/utils/capped-output-file.ts`（`outputFileNotice`，`L155-168`）与 `packages/ohbaby-agent/src/core/context/tool-metadata-projection.ts`（`L550-610`）：升级回执指引（Neon 按 `humanizer` 亲写，`unavailable` 无检索路径指引）+ 导出 `legacyOutputFileNotice(file)` 供历史重放兼容 `endsWith` 剥离。
- **DoD**：`glob`/`list` 触层一 + 超限成功/错误样本触层二均 0 个二次文本 spill、严守上限；伪造 `metadata.spillExempt: true` 无效；旧尾注与 JSON 错误封装重放零重复、零失配。

### Stage 3：文档同步与逐文件回归验证
- 更新 `docs/services/session-storage/README.md` 与对应单测/集成测试（详见 `04`）。

---

## 2.4 按包/目录的改动面

| 包/目录 | 新增 | 修改 | 删除 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `packages/ohbaby-agent/src/sandbox/` | — | `trusted-roots.ts` | — | `tool-results/` 纯判定辅助，不动 `contains` / `isShellTrustedRootKind` |
| `packages/ohbaby-agent/src/services/` | — | `session-storage.ts` | — | `verifyToolResultsDirectory`（异步）与 `verifyToolResultsDirectorySync`（同步） |
| `packages/ohbaby-agent/src/core/tool-scheduler/` | — | `tool-admission.ts`、`types.ts`、`scheduler.ts`、`output-guard.ts` | — | WeakMap 身份/唯一字段绑定、子项 `deny` 直拒、同步/异步受控环境、`executeToolWithTimeout` 注入 `spillExempt` |
| `packages/ohbaby-agent/src/tools/` | — | `builtin.ts`、`read.ts`、`view-image.ts`、`utils/file-access.ts`、`utils/read-file-page.ts`、`utils/text-files.ts`、`utils/output.ts` | — | 防双层包裹标记 5 内建对象、`O_NOFOLLOW` + `(dev, ino)` 句柄绑定（`text-files.ts` opt-in 不影响 `edit`/`write`）、`persistDisplayedOutput` 支持 `spillExempt` |
| `packages/ohbaby-agent/src/utils/` & `core/context/` | `utils/capped-output-file.unit.test.ts` | `utils/capped-output-file.ts`、`core/context/tool-metadata-projection.ts` | — | 结构化回执 + `legacyOutputFileNotice` 历史 `endsWith` 兼容 |
| `docs/services/session-storage/` | — | `README.md` | — | 同步过期权限说明 |

---

## 2.5 API / 协议 / 迁移与兼容

- **数据库迁移**：无。
- **历史回放兼容**：`tool-metadata-projection.ts` 同时识别新旧 `outputFileNotice` 尾注，升级前后历史会话重放无重复尾注、JSON 错误封装完整保留。

---

## 2.6 风险与回滚

- **风险 1（父目录并发替换与 `rg` 子进程残余 TOCTOU）**：已通过最终路径分量 `O_NOFOLLOW` + `(dev, ino)` 绑定、禁用 `rg --follow` 与子项 `deny` 直拒最大限度收敛，残余 OS 边界已显式登记。
- **风险 2（`withToolAdmission` 误做二次包裹导致 `resolve` 重复执行）**：通过 `withFileAccess` options 一次注入，并加单测验证单层执行。
- **回滚**：无 schema 变更，回退 `improve-1` 子分支 merge commit 零残留回滚。

---

## 2.7 与 00 边界对齐检查

- WeakMap 绑定 + 同源取参 + 缺省 `"."` 不豁免 + 子项 `deny` 直拒：Stage 1 满足。
- 同步 `resolvePath` 用 `fs.realpathSync` 闭环 + `read`/`view_image` `O_NOFOLLOW` + `(dev, ino)` 句柄绑定：Stage 1 满足。
- 双层 `spillExempt`（`executeToolWithTimeout` 注入）+ 历史 `endsWith` 兼容：Stage 2 满足。

---

## 2.8 不在本轮

- `<read-files>` / `<modified-files>` 跨次压缩继承 → `improve-2`。
- `session-scratch` 压缩后 manifest、交接前缀与活动态指针 → `improve-3`。
- 会话内回忆工具与 `/rewind files` → 后续独立批次。

---

## 2.9 关键改动清单

> 行号为规划基线快照（`main@946e5adb`），定位以符号为准。本表不是进度表；实施中不勾选、不回写。

| ID | 类型 | 路径 | 符号/小节 | 行号快照 | 要改什么 | 为何承重 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| C1 | 代码 | `packages/ohbaby-agent/src/sandbox/trusted-roots.ts` | `isSessionSystemPath` 旁新增导出 | L86–110 | 新增 `resolveSessionToolResultsDir` / `isInsideSessionToolResults`，严禁改 `contains` 与 `isShellTrustedRootKind` | 保证 `tool-results/` 与写/Shell 物理隔离 |
| C2 | 代码 | `packages/ohbaby-agent/src/services/session-storage.ts` | `prepareToolOutputDirectory` 旁新增导出 | L20–55 | 新增无副作用异步 `verifyToolResultsDirectory` 与同步 `verifyToolResultsDirectorySync`（`lstat`+`realpath.native` 防重定向） | 支撑同步 `resolvePath` 与异步 `resolvePathForExisting` |
| C3 | 代码 | `packages/ohbaby-agent/src/core/tool-scheduler/tool-admission.ts`、`tools/utils/file-access.ts`、`tools/builtin.ts` | `ToolAdmission`、`withFileAccess`、`createBuiltinTools` | `tool-admission.ts` L48–70、`file-access.ts` L46–65、`builtin.ts` L41–69 | 经 `withFileAccess` options 一次写入 WeakMap `toolResultsReadOnly` 与 `pathParam`（严禁二次包裹 `withToolAdmission`），仅标记 5 个内建对象 | 不可伪造的身份与同源取参真源 |
| C4 | 代码 | `packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts` | `createExternalReadEnvironment` 旁独立新增 `createToolResultsReadEnvironment`、`executeToolWithTimeout`、`contextFor`、`guardToolOutput` 调用点、`createPermissionContext`、`executionEnvironmentFor` | L284–291、L509–542、L915、L1481–1539、L1650、L1795、L1826、L1959–2087 | 同源取唯一路径字段（排除缺省 `"."`）、目录子项 `deny` 扫描直拒、同步 `realpathSync` + 异步 `realpath` 环境包装、在 `executeToolWithTimeout` / `contextFor` 注入 `spillExempt` 并透传两处 `guardToolOutput` | 权限豁免、子项 `deny` 防绕过与 `spillExempt` 总枢纽 |
| C5 | 代码 | `packages/ohbaby-agent/src/tools/read.ts`、`tools/utils/read-file-page.ts`、`tools/utils/text-files.ts`、`tools/view-image.ts` | `read` 执行入口、`readFilePage` 打开段、`openRegularFile` / `readBoundedFile`、`view_image` 打开段 | `read.ts` L77–85、`read-file-page.ts` L104–125、`text-files.ts` L273–310、`view-image.ts` L27–35 | POSIX 打开最终分量加 `O_NOFOLLOW`（Windows 保守）并绑定 containment `(dev, ino)` 到句柄 `fstat` 校验；`text-files.ts` 采用 opt-in 参数仅 `view_image` 命中 `tool-results/` 时启用，保持 `edit.ts:93` / `write.ts:79` 行为不变 | 闭合打开时点软链替换缺口且零波及写路径 |
| C6 | 代码 | `packages/ohbaby-agent/src/core/tool-scheduler/types.ts`、`tools/utils/output.ts`、`core/tool-scheduler/output-guard.ts` | `ToolExecutionContext`、`persistDisplayedOutput`、`guardToolOutput` | `types.ts` L96–120、`output.ts` L17–55、`output-guard.ts` L17–103 | 新增宿主 `spillExempt?: boolean`，双层跳过写盘且严守 64 KiB/32 KiB 预算与错误封装 | 彻底消除二次文本 spill |
| C7 | 代码 | `packages/ohbaby-agent/src/utils/capped-output-file.ts`、`core/context/tool-metadata-projection.ts` | `outputFileNotice`、`formatToolResultContentForModel` | `capped-output-file.ts` L155–168、`tool-metadata-projection.ts` L550–610 | 升级结构化下一跳回执（Neon 亲写，`unavailable` 无路径指引）+ 保留 `legacyOutputFileNotice` 历史 `endsWith` 兼容 | 回执质量与旧会话重放零回归 |
| D1 | 文档 | `docs/services/session-storage/README.md` | 权限说明段 | L40–60 | 修正与当前代码不符的 `tool-results/` 权限描述 | 权威模块文档对齐 |

### 连带影响面（不逐行列出）
- `packages/ohbaby-agent/src/tools/session-storage.scheduler.integration.test.ts`、`packages/ohbaby-agent/src/core/tool-scheduler/scheduler.unit.test.ts`、`packages/ohbaby-agent/src/sandbox/path-boundary.integration.test.ts`、`packages/ohbaby-agent/src/tools/tool-output-persistence.integration.test.ts`、`packages/ohbaby-agent/src/core/context/tool-metadata-projection.unit.test.ts`、`packages/ohbaby-agent/src/utils/capped-output-file.unit.test.ts`（新建）。
