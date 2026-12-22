# Improve 06 · 集成分支的现状

代码基线为 `temp/remote-execution@f0db99f2`。下文源码路径相对该提交的 `packages/ohbaby-agent/src/`。主工作区保留[设计文档](../../../ohbaby-exec/client/host-integration.md)，不能仅凭主分支目录判断前置模块是否存在。

## 已经具备的能力

`execution/remote/environment.ts` 的 `remoteExecution(client, binding)` 接收已握手的客户端、文件系统标识和授权根，返回文件、搜索、进程和占用管理能力。它还需要宿主提供每次调用的边界。`execution/remote/pipe.test-utils.ts` 能连真实 Rust 子进程，`execution/ssh/` 已能核实登录身份。现有管道用例覆盖适配器和部分工具，仍需验证真实调度与审核链路。

## 三处接入缺口

| 编号 | 现有代码和数据流 | 用户会遇到的风险 |
| --- | --- | --- |
| A · 目标归属 | `services/session/workspace-selection.ts` 保存目录，`adapters/ui-runtime/session-workspaces.ts` 绑定到 `local`。`runtime/run-manager/worker.ts` 的 `toToolExecutionEnvironment` 在开轮时要求完整环境。`core/tool-scheduler/scheduler.ts` 的批量准备与资源计划分开执行，按原环境的文件系统标识判断冲突，正式执行才调用 `retain()` | 仅在工具内部切换环境会让排队、审批和执行看到不同文件。慢连接可能让同批的别名读取越过前一项写入。整轮等远端连接也会拖住本机调用 |
| B · 命令生命周期 | `execution/remote/process.ts` 已提供目标 Shell、关闭详情和迟到清理通知。`tools/bash.ts` 的 `prepareShell` 仍取宿主解释器。`shell-jobs/registry.ts` 的 `attach` 只消费关闭通知的退出码和信号。调度器会把正常返回的工具结果当成成功 | 没有 Shell 的设备可能用错解释器。断线时，已知退出、输出截断和清理未知可能被合并为成功。只修改 Bash 的 `executionOutcome` 无法保证下一步模型读到错误 |
| C · 写入依据 | `sandbox/facts.ts` 采集版本，`boundaryIdentity` 不比较完整版本。`tools/write.ts` 取执行时的 `existing.version`。`tools/utils/text-files.ts` 的 `writeWithFileHistory` 在写入前调用历史记录器，异常时丢弃待处理项 | 首次 Write 即使没有先 Read，也可能覆盖审批期间的修改。远端文件可能混入本机备份。末块发出后丢回执，宿主重启后缺少核查依据 |

还有两处跨模块约束。Sandbox 的 `sandbox/manager.ts` 与 `session-boundary.ts` 在创建边界时绑定环境，共享对象上替换文件系统会影响并发调用。`shell-jobs/store.ts` 对待通知任务限批，若在取完一批后才过滤不应唤醒的任务，后面正常完成的任务可能被挡住。

## 保留现有分工

`execution/remote/client.ts` 的 `finish` 已区分 `ExecError.sent` 和 `outcomeUnknown`。写请求已经发出，与最后一块可能已送达是两个不同事实。`execution/remote/files.ts` 的 `writeAtomic` 已接受预期版本。接入重点是把审批依据向下传、把执行证据向上传。无需再建一套 SSH 工具、任务管理器或文件传输协议。

对照 `execution/workspace.integration.test.ts`、`execution/remote/*.e2e.test.ts` 和 `adapters/ui-inprocess/background-task-wakeup.unit.test.ts`，当前最缺的证据是两个会话并用时的真实审批目标、模型收到的结果和宿主重启后的持久记录。[验收标准](./04-test-and-acceptance.md)按这三条路径组织。
