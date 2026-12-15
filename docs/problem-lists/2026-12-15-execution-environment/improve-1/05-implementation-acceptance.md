# 05 · 实施与验收记录

2026-12-15。基线 `main@7bbf1475`，功能分支 `diverHansun/execution-environment`。本次实施严格落在[总规划](../../../plans/2026-12-14-session-workspaces-and-remote-execution.md)阶段 1 边界内，不改变工具参数、用户界面、审批规则、沙箱策略、SDK、数据库协议或 `snapshot/`。

## 5.1 交付提交链

| 批次 | 提交 | 范围 | 对抗性审查（Claude Opus-5.5 High） |
| --- | --- | --- | --- |
| Phase 0 | `99713071` | 提交阶段 1 规划文档（00–04、`README.md`）与关联总规划 | — |
| Batch 1（Step 1 + 2） | `19bd223d` | 提取 `ToolExecutionEnvironment` 至 `packages/ohbaby-agent/src/execution/`，落地本机实现与测试替身；统一调度规划、审批、加锁、可信根与预检查路径查询；搜索方法改 `async` | PASS（0 必改） |
| Batch 2A（Step 3A） | `829bd2fc` | 迁移 Read、Write、Edit、List、`view_image`、父目录创建与 `FileHistoryRecorder` 补读原文；保留本机 `restore.ts` | PASS（0 必改） |
| Batch 2A（Step 3B） | `1ed33697` | 迁移 Grep、Glob 至 `environment.fs.stat` 与 `environment.search`，保留流式停止与清理报告 | PASS（0 必改） |
| Batch 2B（Step 3C） | `67ac967a` | 迁移 Bash `observeShellFile`、进程启动与 `ShellJobRegistry` 至 `ProcessHandle`，移除生产路径对 `ChildProcess` 直接依赖，保留 `recovery.ts` | PASS（0 必改） |
| Step 4（T9） | `96e32bed` | 补齐真实调度器贯穿全部 8 个内建工具的双模拟环境联合验收测试 | 已复核通过 |
| Lint 收尾 | `9e38425e` | 将 `FileHistoryRecorder.prepare` 的 `readBounded` 改为函数属性，消除全仓 ESLint `unbound-method` 告警 | 已复核通过 |

## 5.2 T1–T10 验收对照

| ID | 对应步骤 | 实测位置与结果 | 结论 |
| --- | --- | --- | --- |
| T1 | 1 | `execution/local.integration.test.ts`：真实 `RunManager`/`RunWorker` 主子作用域、独立工作目录、租约保留/释放、缺租约报错、本机默认目录与会话隔离均通过 | 通过 |
| T2 | 2 | `execution/admission.integration.test.ts`、`tools/resource-admission.integration.test.ts`、`core/tool-scheduler/preparation.integration.test.ts`：别名/真实路径、已有与新建目标、锁申请与锁内复查、并发读/串行写、宿主 A vs 替身 B 均通过 | 通过 |
| T3 | 2 | `execution/admission.integration.test.ts`、`tools/files.scheduler.integration.test.ts`、`tools/session-storage.scheduler.integration.test.ts`、`sandbox/path-boundary.integration.test.ts`：工作区外拒绝/单次允许/记住授权、等待期间链接改指、目录/单文件 Grep、Shell 与 Sandbox 预检查、宿主工具结果只读边界均通过 | 通过 |
| T4 | 3A | `execution/workspace.integration.test.ts`：分页 Read、List、`view_image`（64 MiB 限额、身份校验、快照留宿主）、Edit/Write 预览不建目录、嵌套新建、版本冲突与新建冲突均通过 | 通过 |
| T5 | 3A | `services/file-history/recorder.integration.test.ts` + `adapters/ui-persistent.integration.test.ts`：替身补读走目标 `readBounded`（原版本、20 MiB、`noFollow`）、备份存宿主、失败不入账；真实持久化本机会话结束 Run 重启后界面撤销恢复原文件并删除新建文件 | 通过 |
| T6 | 3B | `execution/workspace.integration.test.ts` + `tools/{grep,glob}.unit.test.ts` + `tools/glob-cleanup.contract.test.ts`：命中、忽略规则、无结果、达到上限提前停止、取消、启动失败与清理报告均通过，替身下 0 次本机 `spawn` | 通过 |
| T7 | 3C | `execution/{workspace,process}.integration.test.ts` + `tools/bash.unit.test.ts`：分批输出、非零退出、超时、主动取消、启动失败不漏引用；前台 `cat x` 后接 Edit 验证版本冲突与截断/变化/查询失败不记已读 | 通过 |
| T8 | 3C | `execution/process.integration.test.ts` + `shell-jobs/registry.integration.test.ts` + `shell-jobs/recovery.{integration,unit}.test.ts`：后台接管、Run 结束后读取与停止、延迟 exit/close/stop 确认分离、无 `local` 身份句柄、排空超时、每份引用仅释放一次；本机重启恢复 24/24 全过 | 通过 |
| T9 | 4 | `execution/workspace.integration.test.ts`（`only.txt` 与 `same.txt` 两组参数化联合用例）：真实调度器贯穿全部 8 个内建工具，后验监测目标路径 0 次本机 fs 访问（含被捕获异常）与 0 次本机进程启动，宿主原文件与目录未改动 | 通过 |
| T10 | 4 | 使用本分支构建产物 `node packages/ohbaby-cli/dist/bin.js` 与隔离环境，在两份相同临时目录分别执行 **本机 `ohbaby serve` + Orca 内置浏览器视觉交互（15 张截图全审）** 和 **普通本机进程内 TUI（Orca PTY 交互）**：默认工作目录、List/Read/Grep/Glob、Edit/Write 审批与落盘、工作区外拒绝/单次允许、Bash 执行与 Stop/Ctrl+C 整组杀停、Rewind + Undo 均与改造前基线一致，Console 0 报错 | 通过 |

## 5.3 功能分支全仓门禁记录

执行于 `diverHansun/execution-environment@9e38425e`（macOS，Node v24.20.0，pnpm 9.15.0）：

```sh
env -u CODEX_HOME VITEST_MIN_FORKS=1 VITEST_MAX_FORKS=4 pnpm preflight
env -u CODEX_HOME VITEST_MIN_FORKS=1 VITEST_MAX_FORKS=4 pnpm test:contract
```

- `format:check`：通过
- `lint`：0 错误
- `typecheck`：通过
- `test`（全仓 857 个测试文件）：**10,825 通过 / 0 失败 / 28 跳过**（含 `unit` 6,864 通过、`integration` 3,160 通过 / 13 跳过、`contract` 657 通过；跳过项为 Windows 专用、仅 SQLite、长时手动测试与真实云端 smoke）
- `build`：LLM、SDK、Agent、Server、Web、CLI 6 个包构建通过

## 5.4 留给后续阶段的契约备忘

对抗性审查中确认的 4 条非本阶段问题，留作阶段 2B / 4 / 6 的输入：

1. **远端 `ProcessHandle` 硬约束**（已写入 `execution/types.ts` JSDoc）：调用 `closeOutput()` 后必须最终回调 `close`，`stop()` 必须在有界时间内 settle。
2. **错误码契约**（已写入 `execution/types.ts` JSDoc）：非本机 `WorkspaceFiles` / `ExecutionBoundary` 需保留 Node 风格错误码（`ENOENT`、`EEXIST`、`ENOTDIR`、`ELOOP`）。
3. **跨目标隔离（阶段 2B / 6）**：共享 `SandboxContext` 需绑定目标身份，进程级资源锁表的 `resourcePath` 需增加目标前缀，且 `RunManager` 组装根应改为显式传入执行能力而非默认本机。
4. **本地隔离测试提示**：单独设置 `OHBABY_HOME` 不会隔离 macOS 默认数据库路径（`~/Library/Application Support/ohbaby/ohbaby.db`），后续实机联调需同时设置 `XDG_DATA_HOME` 或 `--db-path`。

## 5.5 合并后复验

2026-12-15 在 `main@68aa590b` 复验。与上次通过全仓检查的 `9e38425e` 相比，合并后的差异仅涉及本议题文档。此次按阶段 1 的范围复测。

- `pnpm typecheck` 和 `pnpm build` 通过。
- [04](04-test-and-acceptance.md) 所列目录加 `adapters/ui-persistent.integration.test.ts`，61 个文件、982 项通过。另跑 TUI 主链、会话恢复、撤销与 UI Runtime 的 Bash 清理，6 个文件、22 项通过。TUI 使用进程内真实后端和模拟模型，覆盖审批后 Write 实际落盘。
- 用本次构建运行 `node scripts/run-compiled-web-e2e.mjs`，在隔离的本机 serve 中用 Chrome 提交两轮消息。脚本化模型触发真实 Read，工具面板显示成功并返回测试文件内容。刷新后会话地址不变，两轮回复和追问均只出现一次。UI、后端、诊断与清理检查均通过，进程和端口已释放。

本次未重复全仓测试、真实云端模型调用或手工终端交互。
