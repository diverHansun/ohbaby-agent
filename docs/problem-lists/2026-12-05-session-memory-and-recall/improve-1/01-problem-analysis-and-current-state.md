# 1. 问题基线与当前实施状态（improve-1：tool-results/ 只读免审批与结构化回执）

> 时间口径：分析基线为 `main@946e5adb`（2026-12-07），代码路径除注明外均相对 `packages/ohbaby-agent/src/`。

---

## 1.1 问题陈述

1. **回查自己落盘的输出会卡审批**：工具结果超过 64 KiB 安全网落盘到 `<session-storage>/tool-results/` 后，提示模型用 `read` 或 `grep` 查看，但模型一调用就会触发 `external_directory_read` 审批弹窗，打断长会话自主工作。
2. **权限取参、同步/异步路径校验与打开句柄之间存在五处隐蔽缺口**：
   - `TrustedRootRegistry` 与 `SandboxLease` 仅靠单一 `contains()` 判定读写信任，`isShellTrustedRootKind()` 采用排除式名单；直接向 `TrustedRootKind` 追加新 kind 会让 `bash` 意外获得 `tool-results/` 信任。
   - **取参不同源**：`core/tool-scheduler/scheduler.ts:284-291` 从 3 个字段（`file_path`/`filePath`/`path`）取首值且 `:334-361` 未排除额外字段，而 `tools/utils/file-access.ts:51-55` 每种工具只消费唯一指定字段（`read`/`write` 取 `file_path`，`list`/`glob`/`grep` 取 `path`），且 `glob`/`grep`/`list` 缺省 `path` 默认 `"."`。
   - **同步 `resolvePath` 不可 `await`**：`core/tool-scheduler/types.ts:78` 的 `resolvePath(inputPath: string): string` 为同步签名，`scheduler.ts:517-529` 的 `createExternalReadEnvironment.resolvePath` 是纯词法判定；而 `tools/utils/file-access.ts:30-43,81-104` 的 `readTarget()` 遇 `ENOENT` 会回退调用 `resolvePath()`。
   - **打开时点未绑定 `O_NOFOLLOW` 与 containment 身份**：`tools/utils/read-file-page.ts:104-118` 当前仅有 `O_RDONLY | O_NONBLOCK`（无 `O_NOFOLLOW`），`assertVersion` 仅比较打开前 `stat` 与打开后 `fstat`（两者均跟随软链），且 `tools/read.ts:77-85` 未把 containment 核验时的 `(dev, ino)` 传入打开阶段；`tools/view-image.ts:27-35` 同样另行打开文件；`list`（`tools/list.ts:54-55`）与 `grep`/`glob`（调用外部 `rg`，`tools/grep.ts:184-187`、`tools/utils/ripgrep-files.ts:98-102`）另行枚举或交给子进程。
   - **子项 `deny` 规则与父目录审批冲突**：`scheduler.ts:1481-1491,1529-1539` 允许普通外部读审批放行父目录；对目录型递归工具，仅校验目录根无法兑现 `sessionRules` 中针对子路径的 `deny` 规则（`permission/matcher.ts:284-294`、`scheduler.ts:2251-2285`）。Windows 下 `sandbox/boundary.ts:4-26` 的 `containsOrEqualPath` 统一转小写，对大小写敏感目录无法单独证同。
3. **落盘链路存在两处文本写入点与历史尾注兼容风险**：
   - 文本落盘点：① `tools/utils/output.ts:17-55`（`persistDisplayedOutput`，供 `glob.ts:105`、`list.ts:73`、`web.ts:490` 调用）；② `core/tool-scheduler/output-guard.ts:17-103`（`guardToolOutput`，在 `scheduler.ts:1795,1826` 调用）。另有 MCP 二进制落盘点 `mcp/integration/content-renderer.ts:195`（`writeToolBinaryOutput`）与 `view_image` 的 `writeSessionMedia`（`tools/view-image.ts:42`）。
   - `ToolExecutionContext` 在 `scheduler.ts:915,1650`（`executeToolWithTimeout`）单独构造，改 admission 的 `contextFor` 不会自动透传标志。
   - `core/context/tool-metadata-projection.ts:550-572,586-610` 在重放历史超预算结果时用 `endsWith("\n\n" + fileNotice)` 识别旧尾注，直接改文案不兼容旧格式会导致重复尾注或错误封装失配。
4. **回执指引偏简略**：`utils/capped-output-file.ts:155-168`（`outputFileNotice`）已完整区分 4 种状态（`full`/`partial`/`in-progress`/`unavailable`）及 3 种 `partial` 原因，真实缺口仅在于对有路径状态补充“先 `grep(pattern, path)` 定位，再 `read(file_path, offset, limit)` 分页”的指引。

---

## 1.2 已确认的产品/技术分界

依据 [00-discussion.md](./00-discussion.md)：
- 仅放行当前归属 owner 的 `<session-storage>/tool-results/`，仅限经 `tool-admission.ts` WeakMap 绑定的 5 个内置只读实现对象，且必须与 `file-access.ts:51-55` 严格同源取参（缺省 `"."` 不进白名单）。
- 持久权限规则仅含 `allow`/`deny`（`permission/types.ts:13-29`），`ask` 为运行时决定；目录型读取工具命中目标目录或其任一子路径的 `deny` 规则直接拒绝，不回落审批。
- `spillExempt` 仅由调度器按本次调用生成，不信任工具或 MCP 返回的 `metadata`。

---

## 1.3 `sandbox`、`core/tool-scheduler`、`tools` 现状锚点

- `sandbox/trusted-roots.ts:5-13,58-69,86-110` & `sandbox/lease.ts:31-71` & `sandbox/boundary.ts:4-26`：统一 `contains()` 排除 `session-storage`，`isShellTrustedRootKind()` 为排除式，`containsOrEqualPath` 在 `win32` 统一小写。
- `core/tool-scheduler/tool-admission.ts:48-70`：`WeakMap<Tool, ToolAdmission>` 绑定实现对象；注意 `withToolAdmission` 当 `admission.resolve` 存在时会包裹 `tool.execute`，重复调用 `withToolAdmission` 会产生双层包裹。
- `core/tool-scheduler/scheduler.ts:284-291,334-361,509-542,915,1481-1539,1650,1795,1826,1959-2087`：`createPermissionContext`（L1959-2064）、`executionEnvironmentFor`（L2066-2087）、`executeToolWithTimeout`（L915, L1650）、`guardToolOutput` 两处调用点（L1795, L1826）。
- `tools/read.ts:77-85`、`tools/utils/read-file-page.ts:17,104-125`、`tools/view-image.ts:27-42`、`tools/grep.ts:25,184-187,277`、`tools/glob.ts:60,105`、`tools/list.ts:47,54-55,73`。
- `tools/session-storage.scheduler.integration.test.ts:107-120` 覆盖当前 `tool-results/` 触发 `external_directory_read` 的旧行为。

## 1.4 跨模块一致性与既有文档差距

| 文档 | 文档表述 | 代码真实实现 | Gap |
| :--- | :--- | :--- | :--- |
| `docs/services/session-storage/README.md:48` | 曾将 `tool-results/` 描述为可直接读取 | `trusted-roots.ts:58-69` 排除 `session-storage`，实际弹 `external_directory_read` | 文档已过时，需与 `improve-1` 新合同同步 |
| `docs/sandbox/architecture.md` | 仅定义统一 `contains()` 与 `isShellTrustedRootKind` 排除列表 | 未定义 `tool-results/` 只读专用边界 | 需在 `docs/sandbox/improve-3/` 补齐 |
| `docs/core/tool-scheduler/architecture.md` | 记录了 `guardToolOutput` 64 KiB 安全网 | 未记录 WeakMap 白名单、同源取参、打开时点绑定与双层 `spillExempt` | 需在 `docs/core/tool-scheduler/improve-4/` 补齐 |

## 1.5 SWE 原则审视摘要

- **接口诚实与单一真源**：尊重 `resolvePath` 同步签名用 `fs.realpathSync` 闭环，不写自相矛盾的异步描述；权限校验与工具执行读同一个路径参数字段，杜绝参数走私；目录子项 `deny` 直接拒绝，绝不把拒绝降级成可放行的父目录审批。
- **纵深防御与诚实边界**：`read`/`view_image` 用 `O_NOFOLLOW` + `(dev, ino)` 句柄绑定收紧消费时点，同时明文界定父目录并发替换与 `rg`/目录枚举的 OS 级残余边界。
