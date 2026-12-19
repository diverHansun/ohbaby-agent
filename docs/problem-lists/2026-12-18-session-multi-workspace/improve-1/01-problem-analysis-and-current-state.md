# 01 · 现状与问题

2026-12-19，基于 `main@5ca1e43d` 的源码。本文只说明当前行为和缺口，改法见 [02](02-optimization-plan-and-change-scope.md)。规则以 [00](00-discussion.md) 为准。

## 总体判断

工具层已经为多目录留好位置，会话层还没有。[执行环境](../../../../packages/ohbaby-agent/src/execution/types.ts)有 `workspaces()`，[Sandbox](../../../../packages/ohbaby-agent/src/sandbox/facts.ts) 的 `currentRoots` 收到列表后会用它替换原有工作区根，但没有任何生产代码提供这个列表。会话只能保存一个主目录，授权实际取自本轮的执行目录。

因此不需要重做权限或实例管理。缺的是一份会话级的目录选择，以及让工具、Files 和页面都读取它。

| 编号 | 问题 | 影响 |
| --- | --- | --- |
| P1 | 用户选择的子目录被换成 Git 根 | 授权范围比用户选择的大，同仓库的两个子目录无法区分 |
| P2 | 会话只能保存一个目录，写入和读取入口分散 | 附加目录无处保存。只改其中一个入口会留下旧值或丢失新值 |
| P3 | 工作区授权取自执行目录，而非会话选择 | 在 B 中修改文件仍要询问。增删目录无法立即生效 |
| P4 | 一次调用只有一个目录，命令目录与归属混用 | 在 B 执行命令时，审批和任务记录可能仍指向 A，或归错实例 |
| P5 | Files 只认识一个工作区根 | 无法浏览 B，A 和 B 的同名文件会互相覆盖缓存 |
| P6 | 页面缺少提交、读取和同步完整选择的接口 | 首条消息带不上附加目录，失败时也无法指出是哪一个目录 |

## P1 · 子目录被换成 Git 根

同一个仓库里选 `packages/ohbaby-server`，最终得到的是仓库根。折叠发生在多处，只改一处仍会被其他位置改回去。

| 位置 | 当前行为 |
| --- | --- |
| [`resolveWorkspaceScope`](../../../../packages/ohbaby-server/src/runtime/workspace-scope.ts) | 校验真实路径后返回 Git 根。登记目录、请求路由、终端、Move 和恢复归档都经过这里 |
| [`resolveDaemonScope`](../../../../packages/ohbaby-server/src/runtime/daemon/scope.ts) | `serve` 启动时把当前目录换成 Git 根，同一个值还用于查找旧版状态文件 |
| [`resolvePersistentProjectRoot`](../../../../packages/ohbaby-agent/src/adapters/ui-persistent.ts) 与 [`resolveProjectRoot`](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts) | 显式传入目录时原样保留，未传入时换成 Git 根。普通 TUI 不传目录，所以总是得到 Git 根 |
| [`createPersistentProjectResolver`](../../../../packages/ohbaby-agent/src/adapters/ui-persistent.ts) | 只保留启动时的那一个目录，同仓库的其他子目录仍返回 Git 根 |
| [`SessionManager`](../../../../packages/ohbaby-agent/src/services/session/manager.ts) | `createSessionRecord` 用 `project.rootPath` 填写工作目录和主目录。切换目录后的第一轮启动时，`recordWorkingDirectory` 会再写回一次。列表和空会话查询也按它匹配 |

**项目配置依赖这次折叠。** `.ohbaby/` 下的 MCP、Skills 和 Agent 配置直接从实例目录读取，不会向上查找。当前实例目录是 Git 根，因此能读到仓库根的配置。只取消折叠，从子目录启动的用户会丢失这些配置。[`configScopeForWorkspace`](../../../../packages/ohbaby-agent/src/config/session-scope.ts) 还直接比较主目录与配置目录，两者分开后会把会话误判为只用全局配置。启动时的 [`.env` 加载](../../../../packages/ohbaby-agent/src/utils/project-env.ts)会单独查找 Git 根，但[模型配置](../../../../packages/ohbaby-agent/src/config/llm/manager.ts)直接读取配置目录下的 `.env`，同样受影响。

**同一个值还承担了两种含义。** [`ui-inprocess.ts`](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts) 用 `resolveInstanceConfigProjectDirectory` 的结果加载配置，也把它写成没有持久化存储时的会话主目录，并用它判断配置范围。把它整体改成 Git 根，会让主目录重新变成仓库根。

## P2 · 会话选择的保存和读取

### 写入入口

[`Session`](../../../../packages/ohbaby-agent/src/services/session/types.ts) 只有 `workspaceDirectory`。数据库中三个目录各占一列，其余字段放在 JSON 列 `data` 中。新增附加目录时，以下写入都要处理。

| 写入 | 位置 | 说明 |
| --- | --- | --- |
| 创建、整行更新 | [`database-store.ts`](../../../../packages/ohbaby-agent/src/services/session/database-store.ts) | 读出整行再写回，需要完整映射新字段 |
| Move | 同文件的 `writeSessionWorkspaceBinding` | 直接更新两个目录列，不经过整行映射 |
| 恢复归档 | [`archive.ts`](../../../../packages/ohbaby-agent/src/services/session/archive.ts) | 主目录不可用时直接清空该列 |
| Fork 与 Side Chat | [`copy-history.ts`](../../../../packages/ohbaby-agent/src/services/session/copy-history.ts) | 用单独的 `INSERT` 复制各列，只挑选 `data` 中的部分字段 |
| 启动修正 | `clearDefaultDirectoryWorkspaceBindings` | 主目录是默认目录时清空 |

[`planSessionWorkspaceMove`](../../../../packages/ohbaby-agent/src/services/session/workspace-move.ts) 提前算好要写入的值，提交时只检查会话能否移动，不再按最新数据计算。目前只有一个目录，影响很小。旧 Move 需要根据原有附加目录补齐结果，提前计算可能用旧列表覆盖新列表。同一个 daemon 内的 Move 已按会话排队，但轮次启动时的 `recordWorkingDirectory` 和新消息入队不在这个队列中。例如当前在 A 执行、下一轮待切到 B，此时 Move 回 A。若提交前新一轮已在 B 启动，按旧计划写入后，主目录是 A，下一轮却仍在 B。是否需要移交消息同样在提交前判断，提交前新排入的消息可能留在旧实例。

### 读取入口

- 子会话创建时复制父会话的 `workspaceDirectory`，这是一份快照。子代理和 Side Chat 若读自己的记录，就看不到根会话后来的变更。
- 空会话复用只比较 `workingDirectory`，分散在 [`session-controller.ts`](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/session-controller.ts) 的两个判断、`ui-inprocess.ts` 的两个判断和 `SessionManager.findReusableEmptyPrimary`。空会话移到 B 但尚未运行时，`workingDirectory` 仍是 A，会被 A 的新会话误用。附加目录不同时也是如此。
- Side Chat 的所属根会话要用 [`findSessionOwner`](../../../../packages/ohbaby-agent/src/paths/execution-directory.ts) 查找。`RunManager` 现有的 `rootSessionId` 只看父会话，遇到 Side Chat 会停在它自己。

## P3 · 授权跟着执行目录走

[`RunManager`](../../../../packages/ohbaby-agent/src/runtime/run-manager/manager.ts) 在每轮开始时组装执行环境，默认使用进程共享的 `localExecution`，其中没有 `workspaces`。于是 Sandbox 把本轮执行目录当作唯一的工作区根。

- 换主目录后，正在运行的一轮仍按旧执行目录授权。
- 执行前的[复核](../../../../packages/ohbaby-agent/src/sandbox/facts.ts)已经能识别根目录变化，现有测试用模拟的 `workspaces()` 覆盖了移除目录的情况。缺的只是真实数据来源。
- `workspaces()` 是同步函数，数据来源必须能同步读取。[数据库](../../../../packages/ohbaby-agent/src/services/session/database-store.ts)的 `readSessionRow` 满足这一点。

**无工作区会话不能简单传空列表。** 这类会话在临时目录中执行，临时目录目前同时被登记为工作区根。[权限判断](../../../../packages/ohbaby-agent/src/permission/evaluator.ts)只对工作区根内的 `npm test` 等仓库任务免审批。2026-12-19 用真实调度器实测如下。

| 传入的列表 | `npm test` | 写入普通文件 |
| --- | --- | --- |
| 未提供（当前行为） | 免审批 | 免审批 |
| `[]` | **需要审批** | 免审批 |
| 只含临时目录 | 免审批 | 免审批 |

直接传空列表会让现有的无工作区聊天多出审批，与 00 的“会话临时目录仍按原规则处理”不符。

**文件恢复**由 [`rewindFileAccess`](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts) 单独判断，只比较一个目录。B 中的文件总被当作工作区外，没有其他授权时会被拒绝恢复。

## P4 · 命令目录与归属

[Bash](../../../../packages/ohbaby-agent/src/tools/bash.ts) 没有 `cwd` 参数，`commandContextFor` 总是返回本轮目录。分析、预检、启动和 `OHBABY_WORKDIR` 都使用这一份结果，命令目录有统一的来源。但这个函数是同步的，也不接收工具参数，而确认真实目录需要异步访问磁盘。以下两处没有使用它。

- [自动审核](../../../../packages/ohbaby-agent/src/permission/auto-review.ts)优先使用 Sandbox 检查结果中的 `facts.cwd`，它固定为本轮目录。在 B 执行命令时，审核模型看到的目录仍是 A。这个字段还用于复核执行环境是否变化，不能直接改成命令目录。
- Bash 缺少任务归属信息时，用命令目录充当 `workspaceKey`。命令目录变为 B 后，[清理检查](../../../../packages/ohbaby-agent/src/core/tool-scheduler/source-cleanup.ts)按 A 查找会漏掉该任务。

[环境提醒](../../../../packages/ohbaby-agent/src/services/reminder/environment.ts)只列出当前工作目录，内容取自开轮时冻结的快照。模型看不到附加目录，也不知道运行中发生的变化。

## P5 · Files 只有一个工作区根

[Files 协议](../../../../packages/ohbaby-sdk/src/contract/files.ts)用 `root: "workspace" | "session"` 区分两个区域，没有字段表示哪一个工作区。[服务端路由](../../../../packages/ohbaby-server/src/protocols/web/routes/files.ts)的 `workspaceOf` 只返回主目录，[监听键](../../../../packages/ohbaby-server/src/files/file-watch-manager.ts)由区域和相对路径组成。Web 的[缓存键](../../../../apps/ohbaby-web/src/ui/side-panel/files/file-paths.ts)相同，B 中的 `src/index.ts` 会命中 A 的缓存。

目录变化后，[`FileGenerationRegistry`](../../../../packages/ohbaby-server/src/files/generation.ts) 签发新代次，让旧请求和监听失效。这套机制可以沿用。Web 收到新代次后会清空全部工作区状态，未变化的目录也要重新展开。

## P6 · 页面接口

| 能力 | 当前情况 |
| --- | --- |
| 首条消息携带选择 | 普通消息和 Skill 命令都没有目录字段。两者都已支持 `initialPermission`，从页面到会话创建的传递路径可以参照 |
| 读取完整选择 | [`active-owner`](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts) 是全局接口，主目录失效时仍可访问，但只返回主目录。Web 目前只在会话有待切换目录时调用它，用来选择连接 |
| 保存完整选择 | `POST /v1/sessions/:sessionId/workspace` 只接受一个目录 |
| 指出失败的目录 | [`WorkspaceScopeError`](../../../../packages/ohbaby-server/src/runtime/workspace-scope.ts) 只有错误码和通用说明 |
| 通知其他页面 | 写入成功后，各实例已通过现有事件流向其客户端发送 `files.scope-changed`，内容只有主目录，目前只有 Files 面板处理 |

`files.scope-changed` 是临时事件，没有序号。页面断线期间的变化不会补发，重连后必须重新读取。

## 已有基础，不必重做

- Move 的队列交接已经在一个事务内完成，失败时保持原状态。
- 同一会话的目录变更已按顺序提交，权限复核发生在拿到文件锁之后、写入之前。
- 一个主目录对应一个实例，同目录的并发加载会合并。附加目录不需要新实例。
- 指令文件只读取本轮项目目录。取消折叠后，它会自然变为主目录的实际路径。
