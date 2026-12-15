# 01 · 工作区工具在哪里访问本机

基线为 2026-12-15 的 `main@7bbf1475`，已包含文件撤销。本轮尚未改动代码。下文路径相对 [packages/ohbaby-agent/src](../../../../packages/ohbaby-agent/src/)，行号用于定位这一版源码。

## 1.1 一次 Edit 暴露的三个问题

假设测试环境里有一份配置文件，本机没有。即便替换了最后的写入函数，调度器也可能已经按本机文件确定了并发顺序，审批可能查询了本机的真实路径，备份还可能从本机补读原文。当前使用本机环境时，这些差异很难从执行结果看出来。

| 问题 | 当前调用路径与证据 | 影响 |
| --- | --- | --- |
| P1 环境的来源和使用范围 | `runtime/run-manager/manager.ts` 在 481 行取得租约，结束时释放。`worker.ts` 的 `toToolExecutionEnvironment` 从租约挑选方法，信息不完整时返回 `undefined`。另有 `adapters/ui-runtime/host-local-environment.ts` 的默认环境，`core/agents/runner.ts` 取其工作目录供子代理兜底 | 只改 UI 构造点覆盖不到实际运行。只改 Worker 也要检查其余调用者的类型和默认行为 |
| P2 调度与审批先查本机 | `core/tool-scheduler/scheduler.ts` 的批量规划传入了环境，但 `tools/utils/file-access.ts` 的 `plan` 仍调用 `canonicalizeResourcePath`，`resolve` 用本机 `stat` 判断搜索范围。调度器在 590、624 行用本机 `realpath` 复查获批路径。审批、加锁和预检查中的其他查询见下方“容易漏掉的第二次查询” | 规划出的资源标识、获批文件和最后打开的文件可能不一致。规划失败还有保守调度分支，单测只断言最终成功会漏掉问题 |
| P3 文件操作散落在不同位置 | `tools/utils/read-file-page.ts` 直接打开文件，`tools/list.ts` 直接列目录。`tools/edit.ts` 与 `tools/write.ts` 共用 `tools/utils/text-files.ts` 的 `writeWithFileHistory`。原文缺失时 `services/file-history/recorder.ts` 还会调用 `readBackupBytes` | 替换一处读写仍不能覆盖分页、备份和写前版本检查。恢复流程也复用 `writeTextFileAtomic`，改动会影响撤销 |

### 容易漏掉的第二次查询

- **审批和授权复查。** `core/tool-scheduler/scheduler.ts` 的 `canonicalizeForPermission` 处理读、写两条路径（2096、2191 行）。`externalPermissionAskPattern` 查询目录类型（520 行），Grep 还会判断目标是否为单文件（2120 行）。获批后的真实路径和可写路径复查见 590、624、636 行。只替换获批后的查询会漏掉审批前的判断。
- **申请锁和复用锁。** `core/tool-scheduler/resources.ts` 的 `acquireResources`、`leaseCoversResources` 都会调用 `canonicalize`。后者又用本机 `canonicalizeResourcePath`。即使规划已经使用了替身，`tool-admission.ts` 和 `tools/utils/file-locks.ts` 中的 `withResources` 仍会经过这一步。
- **边界与预检查。** `sandbox/lease.ts` 的真实路径查询、`sandbox/trusted-roots.ts` 的可信根登记、`sandbox/preflight.ts` 与 `shell/preflight.ts` 的命令路径检查均有本机查询。租约和调用者若使用不同的文件系统，可能对同一个链接得出相反结论。
- **图片、目录和版本。** `tools/view-image.ts` 用 `readBoundedFile` 读原图，再向宿主保存媒体快照。`resolveWritableFile` 调用 `tools/utils/files.ts` 的 `ensureWritableParent` 创建父目录。`tools/bash.ts` 在可识别的前台读命令前后调用 `tools/utils/bash-read.ts` 的 `observeShellFile`，版本一致才可能记入 `FileVersions`。

## 1.2 搜索与进程

| 问题 | 现有实现 | 要保住的行为 |
| --- | --- | --- |
| P4 搜索依赖本机程序 | `tools/grep.ts` 和 `tools/glob.ts` 先查文件类型，再定位随包提供的 ripgrep。`tools/utils/ripgrep-search.ts`、`ripgrep-files.ts` 启动进程并逐条交付结果 | 达到上限时提前停止，区分无匹配、结果不完整与程序失败。不能先收集整个仓库的匹配结果再截断 |
| P5 Bash 与本机进程绑定 | `tools/bash.ts` 的 `prepareShell` 选择 Shell，`sandbox/preflight.ts` 查询路径。若环境和上下文方法都缺失，Bash 会采用 `process.cwd()`。启动时直接 `spawn`。`shell-jobs/registry.ts` 保存 `ChildProcess`，监听输出并调用 `killTree` | 前台返回、后台接管、输出结束和进程清理有各自的时间点。只抽出启动函数，任务管理仍依赖本机进程 |

**运行中的进程与重启后的恢复有不同的输入。** `shell-jobs/registry.ts` 在启动时先预留任务，再接收子进程，关闭标准输入并分别观察输出、退出、流关闭和进程树。它还保存 pid、进程组和启动身份。`shell-jobs/recovery.ts` 重启后只能根据持久化记录复核身份。运行中的句柄无法替代这些记录。

**界面撤销也有独立入口。** `services/file-history/restore.ts` 用已有的本机访问检查、`hashFile`、`writeTextFileAtomic` 和 `deleteFileIfUnchanged` 恢复文件。用户可以在原 Run 结束后撤销，此时没有那次工具调用的租约。

## 1.3 设计与实现对照

| 既有设计 | 当前实现 | 本轮影响 |
| --- | --- | --- |
| [Sandbox 职责](../../../sandbox/goals-duty.md)和[早期数据流](../../../sandbox/improve-1/data-flow.md)让租约提供工作目录和边界 | `sandbox/lease.ts` 保存可信目录与引用计数，Worker 将其转换为工具环境 | 保留租约的生命周期。目标文件查询需要贯穿租约和工具，避免两边各查一次不同的文件系统 |
| [调度器历史设计](../../../core/tool-scheduler/improve-1/2026-05-29-design.md)曾暂缓移出环境类型 | `core/tool-scheduler/types.ts` 的环境只有路径、信任、命令上下文等能力。调用请求和执行上下文都可携带环境 | 本轮处理这项暂缓的工作。已有工具和运行入口都引用该类型 |
| [会话存储](../../../services/session-storage/dfd-interface.md)和[工具结果只读访问](../../../core/tool-scheduler/improve-4/02-change-spec.md)有独立规则 | `core/tool-scheduler/tool-results-read.ts` 验证结果目录及文件身份，`services/session-storage.ts` 管理宿主存储 | 区分工作区目标和宿主保存的输出。不能把所有文件访问机械迁入同一个目标 |
| [后台任务](../../../tools/2026-11-13-background-tasks/improve-1/00-discussion.md)要求分别确认任务结果和进程清理 | `scheduler.ts` 及 `tools/bash.ts` 分别保留环境，`registry.ts` 承接任务释放责任 | 复用已有状态和任务记录。把 Node.js 进程对象换个名字仍会留下平台依赖 |

## 1.4 现有测试能证明什么

`tools/resource-admission.integration.test.ts` 覆盖符号链接别名和并发写入，`files.scheduler.integration.test.ts` 覆盖工作区外审批，`bash-cleanup.scheduler.integration.test.ts` 覆盖取消和清理。`services/file-history/` 的 recorder、restore 集成测试覆盖备份与恢复。

这些本机用例适合检查行为回归。它们不能单独证明规划、审批、工具、备份读到的是同一份目标文件。尤其是本机恰好存在同名文件时，读错文件也可能成功。[04](04-test-and-acceptance.md) 用两个内容不同的同名文件检查这条路径，并记录被吞掉的本机查询。

以上问题集中在目标选择和系统调用的边界。重新实现文本编辑、搜索算法或任务管理会增加维护成本，对这些问题没有帮助。
