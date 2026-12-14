# 1. 现状与问题分析

> 时间口径：main 分支，提交 `775093c6`（2026-12-14）。路径相对 `packages/ohbaby-agent/src/`，其他包写全路径。行号是这个基线上的快照，定位以函数名为准。

## 1.1 问题陈述

1. **撤销只撤对话。** 用户发现 AI 改错了，撤销那几轮之后，AI 改过的文件还留在磁盘上。用户要么自己用 git 改回去，要么让 AI 重新改一遍。没有 git 的目录（比如 `downloads/`）只能靠手工。
2. **现有的 `snapshot` 模块用不上。** 它给整个目录拍 git 快照，恢复时用 `read-tree -u --reset` 覆盖整个目录，不检查冲突，也不清理旧快照。它从没在生产环境开启过。codex 的同类功能已经因为磁盘占用、卡顿等问题下架。
3. **edit/write 写文件前没有留原样。** edit 读了完整原文，但只放在内存里；write 分块检查全文，只在差异预览预算内保留原文。写完以后，原来的内容就找不回来了。
4. **撤销后模型不知道文件状态。** 不管文件改没改回去，模型都不会收到任何说明，可能以为被撤销的那几轮改动还在，也可能以为已经没了。
5. **没有 git 的目录没有提醒。** 环境提醒里有 `Git repository: false` 这一行，但没告诉模型这意味着改坏了没法用 git 恢复。

## 1.2 已确认的分界

```
            撤销那几轮里的改动
                    │
   ┌────────────────┼──────────────────────┐
   │                │                      │
edit/write 改的文件   bash / MCP 改的文件      用户手动改的文件
   │                │                      │
本议题备份、可恢复     不备份，弹窗和提醒里说明   不备份；如果它碰到了 AI 改过的文件，
                                           恢复整份文件可能覆盖它的修改
```

分界依据见 [00](00-discussion.md) 第 2、3 节。

## 1.3 撤销流程现状

### 1.3.1 职责

撤销重发由 `adapters/ui-inprocess.ts` 的 `rewindSessionInternal`（L4713）编排，辅助函数在 `adapters/ui-inprocess/session-rewind.ts`：

| 步骤 | 位置 | 做什么 |
|---|---|---|
| 取切点 | `readRewindCut`（L81） | 找到目标 prompt 和它的用户消息；查压缩摘要，在摘要之前就报 `REWIND_BEFORE_COMPACTION`；收集切点之后主上下文消息上的 `runId` 和被撤销 prompt 的 `runId`，得到 `runIds` |
| 停止 | `stopForRewind`（L298），以及 `ui-inprocess.ts` L4809 起的 `stopRewoundRunWork` | 取消排队、暂停 goal、中断当前轮，逐个停掉被撤销轮次的子代理和后台 shell 任务 |
| 提交 | `commitRewind`（L167） | 一个写事务：复查切点，确认 `runIds` 都已停止，标记消息、prompt、子代理调用为已撤销，`session.rewind_revision` 加一 |
| 刷新 | `ui-inprocess.ts` L4836 起 | 发事件、清缓存、重算统计；失败只发警告，不回滚撤销 |
| 发送修改稿 | `ui-inprocess.ts` L4869 起 | 带 `text` 时接收新 prompt；失败返回 `sendError` |

**诊断：** 停止之后、提交之前，被撤销的轮次已经不会再写文件，正好是恢复文件的位置。`commitRewind` 是同步的数据库事务，文件写入不能放进事务里，只能放在它之前，并在它失败时回滚。这就是 00 里“先写文件、再提交对话”的落点。

### 1.3.2 数据与接口

- SDK：`UiRewindSessionInput { sessionId, promptId, text? }`（`packages/ohbaby-sdk/src/contract/client.ts` L105），结果是 `{ sessionId, restoredText, prompt?, sendError? }`。参数由 `parseRewindSessionInput`（`packages/ohbaby-sdk/src/contract/global-sessions.ts` L60）校验。
- HTTP：`packages/ohbaby-server/src/protocols/web/routes/sessions.ts` L173 起，`fork` 和 `rewind` 共用一段路由。
- JSON-RPC：`packages/ohbaby-server/src/protocols/jsonrpc/rpc-route.ts` L329，独立 TUI 连后台时走这里。

**诊断：** 撤销重发规划时已经约定“接口以后加 `files` 参数”，现在的契约可以直接加一个可选字段，老客户端不传就是只撤销对话。缺一个只读的预览入口，前端没法在撤销之前知道有没有文件改动。

### 1.3.3 界面

- Web：`apps/ohbaby-web/src/ui/session/SessionScreen.tsx` 的 `sendEdit`（L274）直接调 `rewindSession`。编辑框下的提示由 `ConversationStream.tsx` 的 `editHints`（L462）生成，第一行固定是 “File changes won't be undone”。
- TUI：`packages/ohbaby-cli/src/tui/components/rewind/RewindPanel.tsx` 选目标，`rewind-model.ts` 的 `rewindConfirmation`（L34）生成确认行，同样固定写着 “File changes won't be undone.”。

**诊断**　Web 的 `UserMessageEditor.tsx` 把 Enter 和 Send 绑定到同一个动作。保留这条路径，统一在 `SessionScreen.tsx` 的 `sendEdit` 中先预览，有文件才询问。不在气泡或编辑框新增回退按钮。TUI 的 `app.tsx:1523–1534` 已经会把 `restoredText` 放回主输入框，等待用户发送。

### 1.3.4 Undo 能复用什么

迁移 `029_message_rewind` 为消息、prompt 和子代理执行记录增加了 `rewound_at`。联合回退可以继续使用 `commitRewind`，不传 `text` 就不会重发。Undo 要恢复本次隐藏的记录，早先撤回的消息必须保持隐藏。

- `core/message/database-store.ts:197–214` 和 `runtime/prompt-scheduler/database-store.ts:204–217` 已返回本次隐藏的消息 ID 和 prompt 记录。时间戳可能相同，单靠时间戳无法区分两次回退。
- `agents/subagents/execution-store.ts:896–920` 标记子代理执行时还会清除待投递或已投递状态。恢复历史可见性时，要避免重发结果、重启任务。
- `adapters/ui-inprocess.ts:4834–4853` 已有刷新缓存、统计和会话视图的逻辑。Undo 也要让其他窗口看到新的修订号。Web 的 `apps/ohbaby-web/src/store/store.ts:403–428,524–528,565–573` 会过滤已删除的 ID，恢复同一批 ID 后要验证较早的分页消息也能重新出现。
- `ui-inprocess.ts:4866–4889` 根据有无 `text` 决定是否提交替代消息，立即重发时沿用原图。发送失败会返回 `sendError`，此时回退已经提交。TUI 的 `restoredText` 本身不含附件。

### 1.3.5 如何判断用户有没有继续对话

`ui-inprocess.ts` 的 `submitPromptAcceptedWork` 会把 `clientRequestId` 交给调度器。`runtime/prompt-scheduler/database-store.ts:258–340` 在同一事务里去重、分配接收顺序并插入 prompt。发起一次编辑重发时，可以预先给替代消息分配请求 ID，避免把它误判为用户后来又发的一条消息。不能靠回答文本、网络返回时间或前端计时判断。

`session-rewind.ts:49–77` 已用接收顺序和主轮次记录识别其他客户端的操作。仅检查“此刻空闲”会漏掉另一个窗口已经发完的提问。另一个边界是主会话压缩。`core/message/database-store.ts:732–762` 会写入摘要并修改被压缩的消息片段，恢复可见性无法撤回这些修改。要让用户看完长回答仍能反悔，需要记下回退期间新增的摘要和压缩标记，见 02 的 Stage 2 第 7 步。

### 1.3.6 回答操作栏和文件变动

Web 的 `ui/conversation/ConversationStream.tsx:484–553` 已在回答下方排列 Copy、Fork 和时间。`ui/shared/IconButton.tsx` 用同一个 `label` 设置 `aria-label` 和 `title`，传入 `Undo revert` 即可。

`ui/side-panel/files/use-files-panel.ts:207–218,232–249` 只监听已打开的当前 Files 页签，并在窗口重新聚焦时补查。服务端 `packages/ohbaby-server/src/files/file-watch-manager.ts` 按客户端替换整份目录订阅。Undo 可以沿用聚焦补查的方式，另起一份订阅会干扰 Files 面板。

## 1.4 edit/write 写入路径现状

| 工具 | 读原文件 | 写入 |
|---|---|---|
| edit（`tools/edit.ts` L65 起） | 拿到文件锁后用 `readTextFileContent` 读完整内容（上限 `EDIT_MAX_BYTES` = 10 MiB），核对 `FileVersions` | `writeTextFileAtomic`，带上读到的版本 |
| write（`tools/write.ts` L49 起） | 拿到文件锁后用 `readWriteTarget` 流式读一遍，仅在新旧内容合计不超过 256 KiB 时保留完整原文 | 同上；新文件用 `fs.link` 发布，名字被占就失败 |

共同点：

- 都在 `withFileLock`（`tools/utils/file-locks.ts` L16）里完成读和写。文件锁按解析后的绝对路径加锁，是进程内的锁。
- `writeTextFileAtomic`（`tools/utils/text-files.ts` L493）先写临时文件，再核对版本、保留原权限、改名发布。它只接受字符串。
- `FileVersions`（`tools/utils/file-versions.ts`）按会话作用域在内存里记“AI 看到的版本”，版本不对就拒绝写入。
- 两个工具都拒绝二进制文件。write 的新内容上限是 `WRITE_MAX_BYTES` = 20 MiB，但对被覆盖的旧文件大小没有限制。
- 工具上下文里有 `owner`（`core/tool-scheduler/types.ts` L365）：`sessionId`、`runId`、`rootRunId`、`rootSessionId`、`executionId` 等，没有 promptId。

**诊断：**

- 备份点必须在锁内、版本核对之后、写入之前，否则备份到的可能不是 AI 覆盖掉的那个版本。
- `readTextFileContent` 解码前已有原始 Buffer，edit 可直接交给记录器。`readWriteTarget` 逐块验证旧文件，write 可复用未去 BOM 的完整 `previewText`，缺失时才补读。
- 旧文件没有上限，备份要自己设上限。
- 恢复写入需要一个按字节写的原子写函数，最好和 `writeTextFileAtomic` 共用一套实现，不另写一份。
- 没有 promptId，就用 `rootRunId` 当锚点。后台 shell 任务已经这么做：`shell-jobs/registry.ts` L399 记 `owner.rootRunId`，撤销时 `commitRewind` 再通过 `subagent_execution` 把子代理的轮次并进来（`session-rewind.ts` L199 的 `affected` 查询）。

## 1.5 存储与清理现状

- 会话目录：`~/.ohbaby/sessions/<ownerId>/`，由 `paths/session-storage.ts` 的 `resolveSessionStorageDir`（L25）解析，下面已有 `scratch/`、`tool-results/`、`subagents/` 等。子代理和 side chat 共用主会话的目录；fork 出来的会话有自己的目录。
- 删会话：只能删已归档的根会话。`packages/ohbaby-server/src/runtime/daemon/main.ts` L580 起，`sessionCatalog.delete` 先调 `deleteArchivedSession`（`services/session/archive.ts`，其中 `deleteTree` 删数据库行），再调 `cleanupDeletedSessionFiles`（`services/session/archive-files.ts`）删整个会话目录。数据库连接打开了外键约束（`services/database/index.ts` 的 `PRAGMA foreign_keys = ON`）。
- 外键：`shell_job` 等表的 `session_id` 用 `REFERENCES session(id) ON DELETE CASCADE`（`services/database/migrations.ts` 的 `031_shell_job`），删会话时自动删除。
- 迁移：最新是 `035_history_fts`，下一个是 `036`。
- 压缩：完成时发 `ContextEvent.CompactionFinished`（`core/context/events.ts` L70，`core/context/context-manager.ts` L1755 发出），目前没有订阅者。摘要以 `metadata.kind = 'context-summary'` 的文本片段存在消息里，撤销正是用它判断边界。

**诊断：** 新建 `file-history/` 子目录不需要改删会话的代码；新表照 `shell_job` 加级联外键，记录也会随会话删除。压缩后的清理需要一个订阅者，事件已经有了。

## 1.6 system reminder 现状

- 注册表 `services/reminder/index.ts`：`REMINDER_ORDER`（L11）是封闭的类型列表；`snapshot` 类提醒在键变化时重发，`event` 类提醒按键去重，同一个键只发一次，压缩后也不会重发（依据是 `fullHistory` 里保留的旧提醒）。
- `event` 类的例子：`repeat-tool.ts`（L52）、`skill-usage.ts`（L111）。
- 环境提醒 `services/reminder/environment.ts` 是 `snapshot` 类，文本里有 `Git repository: ${String(info.isGitRepo)}`（L62），键就是整段文本。

**诊断：** 撤销后的提醒用 `event` 类、键带上 `rewind_revision`，就能保证每次撤销只提醒一次，不需要新机制。提醒内容要在撤销提交时就算好存下来，因为仅撤对话时会删除相应的备份记录；也因为这样，连续撤销时不能简单覆盖上一条还没发出去的提醒（00 的 P19）。非 git 的提醒只需在环境提醒里加一行，文本变了键就变，会自然重发一次。

还有一点和提醒有关：撤销提交后，`adapters/ui-runtime/composition.ts` 的 `resetRewoundSessionState`（L1535）会调用 `fileVersions.releaseSession` 清空这个会话的 `FileVersions`。`assertFileVersion` 在没有记录时直接放行，所以撤销后 edit/write 不先读文件也能写。本议题不改这一点，靠提醒让模型知道实情，见 00 的 P17。

## 1.7 `snapshot` 模块现状

- 位置 `snapshot/`，约 2700 行（含测试）。做法同 opencode：独立 git 仓库，按轮次记录，恢复时 `read-tree -u --reset`。
- `adapters/ui-persistent.ts` L922：`enabled: options.enableSnapshots === true`，只有测试里会打开。
- 文档 `docs/snapshot/` 的目标是“整目录、轮次级检查点”。

| 文档说 | 代码做 | 和本议题的关系 |
|---|---|---|
| 为消息回滚、文件恢复提供统一账本 | 生产环境从未开启 | 本议题不接入，也不删除。两个模块职责不同：`snapshot` 管整目录检查点，`file-history` 只管 edit/write 的逐文件备份 |
| 恢复整个工作区 | 覆盖整个目录，不查冲突 | 正是本议题要避开的做法 |

## 1.8 跨模块一致性

| 关联方 | 一致性检查 |
|---|---|
| 撤销重发 | 沿用切点、停止、提交三步，只在停止和提交之间插入文件恢复。撤销失败时“已停止的任务不会自动恢复”的现有约定不变 |
| side chat、fork | side chat 不能撤销；fork 有自己的会话目录和新的轮次 ID。见 00 的 P14、P15 |
| 工具调度 | 宿主只有一个工具调度器（`adapters/ui-runtime/composition.ts` L694），工具上下文在 `core/tool-scheduler/scheduler.ts` 统一组装。子代理在独立的子会话里运行，`owner.sessionId` 是子会话，`owner.rootSessionId` 才是主会话，`owner.rootRunId` 是子代理自己的轮次（`composition.ts` 的 `resolveOwner`）；默认的 owner 不带这两个字段（`scheduler.ts` L2359）。side chat 是带 `sideChat` 标记的独立会话，现有的 `accessGuard`（`composition.ts` L705）每次调用时查这个标记。所以记录器做成可选的上下文能力，由它在调用时自己判断要不要记录 |
| [会话多工作区计划](../../../plans/2026-12-14-session-workspaces-and-remote-execution.md) | 阶段 1 要把文件操作移到执行环境接口下，阶段 2 要让文件标识能区分设备。本议题的文件读写只走 `tools/utils/text-files.ts` 里的函数，文件标识用文件锁的同一个路径，到时候跟着迁移。见 00 第 4 节 |

## 1.9 改动影响面

| 位置 | 会动到什么 |
|---|---|
| `packages/ohbaby-agent/src/` | 新模块 `services/file-history/`；`tools/edit.ts`、`tools/write.ts` 的写入点；`tools/utils/text-files.ts` 抽出按字节原子写；`core/tool-scheduler/types.ts` 加可选记录器；撤销编排；`services/reminder/`；迁移 `036` |
| `packages/ohbaby-sdk/` | 撤销参数加 `files`，新增预览、Undo、会话可撤销状态和错误码 |
| `packages/ohbaby-server/` | HTTP 和 JSON-RPC 各加预览、Undo 可用性检查和执行入口 |
| `apps/ohbaby-web/` | 编辑提交后按文件情况显示确认框，支持 Undo，刷新历史页 |
| `packages/ohbaby-cli/` | `/rewind` 增加文件确认和 Undo 入口 |

不需要数据迁移：老会话没有备份记录，撤销时就不弹窗，和现在一样。

## 1.10 SWE 原则审视

- **复杂度放在哪：** 恢复的难点是“检查完到写入之间文件又变了”和“写到一半失败”。用写入时核对版本加日志回滚，把复杂度关在恢复这一步里，不扩散到工具和调度。
- **耦合方向：** 工具只依赖一个可选的记录器接口，不知道撤销的存在；撤销编排调用 `file-history`，`file-history` 不反过来依赖撤销。
- **范围控制。** 只提供联合回退及针对本次操作的 Undo，不做只撤代码、通用版本管理或 bash 跟踪。
- **可逆性。** 迁移 `036` 增加表和三个可空字段。功能关闭后要保留还在使用的 Undo 文件，不能把存储目录当作临时缓存删除。

## 1.11 与既有文档关系

| 文档 | 关系 |
|---|---|
| [撤销重发 improve-1](../../2026-11-04-conversation-undo/README.md) | 权威的撤销流程。本议题扩展它，不改它的已确认决定 |
| [`docs/snapshot/`](../../../snapshot/goals-duty.md) | 保持不变，与本议题无冲突 |
| [`docs/file-history/`](../../../file-history/goals-duty.md) | 本议题新建的模块设计文档 |
