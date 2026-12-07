# 讨论记录与已确认要点（improve-1：tool-results/ 受控只读免审批与结构化回执）

> 2026-12-07 与用户讨论定稿，并于 Phase 1 / Phase 1b 双模型评审后最终收口（基线 `main@946e5adb`）。本轮对应原总规划中的「优化 2」，正式方案见 01–04。

---

## 1. 背景与动机

`2026-12-01-tool-output-and-protocol-hardening` 落地了 64 KiB 工具输出截断安全网与 `<session-storage>/tool-results/` 落盘机制，但当前 `TrustedRootRegistry` 和 `ToolScheduler` 仍将 `tool-results/` 视为不可信系统路径。模型按截断回执用 `read` / `grep` 回查刚落盘的大输出时，每次都会触发 `external_directory_read` 审批弹窗，打断长任务流；且缺少防二次落盘（`spillExempt`）兜底，存在“检索大落盘文件再次触发落盘”的循环风险。

---

## 2. 已确认：目标与范围

| 决策项 | 结论 |
| :--- | :--- |
| 归属与隔离粒度（Q1 = A） | **按 owner 共享**：与现有 `session-scratch` 一致，同一根会话下的主代理、子代理、side chat 可只读访问同 owner 的 `<session-storage>/tool-results/`；`fork` 出的新会话拥有新 owner，**不继承**源会话 `tool-results/` 权限。 |
| 只读工具白名单与取参同源（Q4） | 仅绑定实际注册的 5 个内建只读工具实现对象：**`read`、`grep`、`glob`、`list`、`view_image`**（通过 `core/tool-scheduler/tool-admission.ts` 既有的 `WeakMap` 绑定具体实现对象，并注意避免 `withToolAdmission` 双层包裹 `execute`）。白名单、路径 `deny` 与 `spillExempt` 必须**严格读取该内建工具实际消费的唯一路径字段**（与 `tools/utils/file-access.ts:51-55` 完全同源：`read`/`view_image` 取 `file_path`，`glob`/`grep`/`list` 取 `path`），拒绝额外别名字段走私。`scoped override`、module、skill、自定义工具与全部 MCP 工具默认无豁免。 |
| 缺省路径与权限三态（含子项 `deny` 直接拒绝） | `glob`/`grep`/`list` 缺省 `path`（工具内默认 `"."`）时不走 `tool-results/` 白名单，沿用常规工作区判定。仅取消上述 5 工具显式访问当前 owner `tool-results/` 的默认 `external_directory_read` 询问；工具/路径显式 `deny` 规则必须拒绝——**尤其对目录型读取工具（`glob`/`grep`/`list`），显式扫描 `sessionRules`，若存在匹配目标目录或其任一子路径的 `deny` 规则，直接拒绝整次递归调用（绝不回落审批，哪怕父目录此前已获外部读审批也不放行）**；既有运行时 `ask`（如 `requireExplicitApproval` 或模式询问）照常询问；Windows 大小写敏感目录无法证同时回落既有审批。 |
| 读写与 Shell 硬分离 | `write`、`edit` 与 `bash` 对 `tool-results/` 继续走原有外部审批/拦截契约（不豁免）；`TrustedRootRegistry.contains()`、`isShellTrustedRootKind()`、`isWriteTrustedRootKind()` 与 `SandboxLease.resolvePathForWrite()` 严禁放行 `tool-results/`。 |
| 同步/异步校验与打开时点句柄绑定 | `createToolResultsReadEnvironment.resolvePath` 为同步签名，使用同步 `fs.realpathSync` 校验（对存在路径或最深存在父目录做 containment，失败/逃逸直接抛错），异步 `resolvePathForExisting` 走 `verifyToolResultsDirectory` + `fs.realpath`；`read`（`read-file-page.ts` + `read.ts`）与 `view_image` 打开最终路径分量时加 POSIX `O_NOFOLLOW`（Windows 保守处理）并将 containment 核验的 `(dev, ino)` 绑定到句柄 `fstat` 校验，同时诚实注明父目录并发替换及 `list`/`grep`/`glob`（含 `rg` 子进程）的 OS 级残余 TOCTOU 边界。 |
| 双层 `spillExempt` | 在工具层 `persistDisplayedOutput`（`tools/utils/output.ts`）与调度器外层 `guardToolOutput`（`core/tool-scheduler/output-guard.ts`）两层同时支持内部防二次落盘标志；由调度器在 `executeToolWithTimeout` 构造 `ToolExecutionContext` 时按本次调用是否命中 `toolResultsReadPath` 注入，**绝不从工具或 MCP 返回的 `metadata` 读取**；生效时仅跳过写新文本 spill 文件，仍严守 64 KiB 模型输出上限与错误封装。 |
| 媒体与历史回放兼容 | `view_image` 照常通过 `writeSessionMedia` 写入 `tool-results/images/` 展示副本，不计入“重复文本 spill”；`outputFileNotice()` 文案升级须兼容 `tool-metadata-projection.ts` 的历史重放 `endsWith` 尾注识别；`unavailable` 无路径时绝不要求模型检索不存在的文件。 |
| 关键改动清单 | 用户已确认在 `02` 写入 `2.9 关键改动清单`（承重路径 + 符号 + 行号快照），并同步产出模块级改进文档。 |

---

## 3. 已确认：边界（不做的事）

| 项 | 归属 |
| :--- | :--- |
| 放开整个 `<session-storage>/`（包括 `subagents/` 等其他内部目录） | 明确禁止，只放开 `tool-results/` 子目录 |
| 按单次子执行（per-execution）拆分 `tool-results/` 磁盘授权 | 本轮不做；首版采用 owner 级共享 |
| 新增可配置持久化 `ask` 规则类型（当前持久规则仅 `allow`/`deny`） | 不在本轮 |
| 允许 `bash` 或 `write`/`edit` 免审批访问 `tool-results/` | 明确禁止 |
| 跨次压缩文件清单继承（优化 1）与 `session-scratch` 白板（优化 3） | 分别归属 `improve-2` 与 `improve-3` |
| 会话内回忆工具（`history_search` + `history_read`）与 `/rewind files` | 均不在本批次内 |

---

## 4. 已确认：与关联议题及模块文档的关系

- 承接 [2026-12-01-tool-output-and-protocol-hardening](../../2026-12-01-tool-output-and-protocol-hardening/README.md) 登记的「`tool-results/` 豁免 `external_directory_read`」遗留专项。
- 同步修复已过期的 [docs/services/session-storage/README.md](../../../services/session-storage/README.md) 中关于 `tool-results/` 权限的旧表述。
- 双向关联模块级改进文档：[docs/sandbox/improve-3/](../../../sandbox/improve-3/02-change-spec.md)、[docs/core/tool-scheduler/improve-4/](../../../core/tool-scheduler/improve-4/02-change-spec.md)、[docs/services/session-storage/improve-1/](../../../services/session-storage/improve-1/02-change-spec.md)。

---

## 5. 参考项目

重点借鉴 Claude Code（`checkReadableInternalPath` 读写分离）、Kimi-Code（`spillExempt` 防二次落盘与码点边界回执）、MiniMax Code（`ToolResultArchiver.buildReceipt` 区分可用/截断状态），明确拒绝 OpenCode 全局跨会话 `tool-output/` 边界。详见 [03-reference-projects.md](./03-reference-projects.md)。
