# Improve 06 · Pi 和 DeepSeek Harness 的做法

参考本地源码快照 Pi `e5f16d57a` 和 DeepSeek Harness `bb6cdc38265`。路径从各项目仓库根目录算起。下表只描述列出的调用路径。

| 问题 | 参考实现 | 在 [02](./02-optimization-plan-and-change-scope.md) 里怎样用 |
| --- | --- | --- |
| 工具从哪里取执行能力 | Pi 的 `packages/durable/src/tools/env.ts` 提供 `requireEnv`。同目录的 `write.ts`、`edit.ts` 和 `bash.ts` 复用环境。DeepSeek 的 `packages/fs/tool-fs/src/exec-host.ts` 中，`CallFileSelection.files` 按当次目标选文件服务，缺少已选目标的服务时报告不可用 | A 在资源计划和审批前绑定。靠宿主提供的标识选择工作区，工具不解析 SSH 地址，选定目标失败不回退本机 |
| 同名文件是否要排队 | Pi 的 `packages/durable/src/tools/file-mutation-queue.ts` 用环境标识和规范路径组成同进程队列的键 | A 复用现有资源计划。C 保留 Rust 提交锁和版本复核，解决不同执行器进程之间的提交竞争 |
| 前台和后台怎样共用命令能力 | DeepSeek 的 `packages/shell/tool-bash/src/index.ts` 使用 `execHostBashRunners`，前台调用 `run`，后台通过 `start` 接回任务管理 | B 保留 `ProcessHandle` 和 `ShellJobRegistry`，按原任务编号查停，不另建远端任务中心 |
| 旧文件是否进入本机会话历史 | DeepSeek 的 `packages/deliverables/workspace-changes/src/index.ts` 在 `tools/pre-execute` 跳过已绑定远端的调用。`packages/fs/tool-fs/src/write.ts` 仍可使用写前内容生成差异。Pi 的 `packages/env/daemon/src/fs.rs` 中 `write` 直接打开文件写入 | C 让远端改动绕开本机历史，保留必要的预览和 Edit 读取。ohbaby 仍采用原子替换，不照搬直接覆盖 |

这些实现只能说明相关工具怎样路由和记录操作，不能推断整个项目从不传回旧文本。ohbaby 不建两端备份目录，是基于首版不提供远端撤销作出的产品取舍。
