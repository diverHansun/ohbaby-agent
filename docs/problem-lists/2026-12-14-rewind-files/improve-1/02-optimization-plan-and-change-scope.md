# 2. 方案与改动面

> [交互和范围](00-discussion.md)已确认。规划阶段只改文档。实施用新的临时分支，用户试用后决定是否合入 main。路径相对 `packages/ohbaby-agent/src/`，其他包写全路径。模块设计见 [file-history](../../../file-history/goals-duty.md)。

## 2.1 方案总览

edit/write 每轮第一次改某个文件之前，把原文件复制一份存进会话目录，按内容哈希去重；每次写完记下写入后的哈希。

用户在一条历史消息上打开编辑框，点 Send 或按 Enter。后端按 `promptId` 找到选中轮和后面所有可撤回的轮次，合并该范围内子代理的写入记录。

- **Send** 先只读预览。没有涉及文件就直接编辑重发。有文件改动时只显示数量和默认不勾选的 Rewind files 选项。未勾选就传编辑后的 `text`，不传 `files`，撤回旧对话并重发，保留文件。
- **勾选 Rewind files** 后确认。Web 传编辑稿 `text` 和文件选项。先停任务，按计划恢复文件，再提交对话回退，最后重发一次。TUI 的 `/rewind` 沿用原流程，省略 `text`，回填原文。
- **Undo revert** 在本次重发结束且文件检查通过后可用。隐藏这次重发产生的对话，恢复此前隐藏的原对话和文件。用户的下一条提问被后台接受后失效。只提供一步 Undo，不做对话分支切换。

```
 edit / write（锁内、写入前）              撤销（停止之后、提交之前）
        │                                       │
        ▼                                       ▼
 file-history 记录器 ──► 备份内容 + 记录 ──► 恢复：预览 → 检查 → 记日志 → 写回
                          (会话目录 + 表)             │
                                ▲                    ▼
       压缩完成 / 撤销提交 ─── 清理               commitRewind（保留反向清单、存提醒）
                                                     │ 失败
                                                     ▼
                                                 按日志回滚
```

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 跟踪范围 | 只跟踪 edit/write | 和 git 无关、开销可控，Anthropic 同样如此（00 第 1 节） | 整目录 git 快照（`snapshot` 模块、opencode、codex） | 仅由 bash 或 MCP 产生的改动不计数、不恢复，不为它们弹窗 |
| 备份时机 | 锁内复用已有原文，写成功后落记录 | 同轮同路径只备份一次（P2） | 每次从磁盘重读 | write 没保留原文时需补读 |
| 锚点 | 会话取 `owner.rootSessionId`，轮次取 `owner.rootRunId`；查询时通过 `subagent_execution` 并入子代理轮次，并按会话过滤 | 和后台 shell 任务一致，撤销已有现成查询（P1） | 新增 promptId 字段 | 缺这两个字段的调用（独立非交互调用）不记录 |
| 存储 | 会话目录下 `file-history/<sha256>`，记录在新表 `file_history` | 删会话、按内容去重都现成可用 | 把内容存进数据库；每轮一个目录 | 要自己清理没人引用的内容 |
| 冲突判断 | 当前哈希不等于被撤销轮次里最后一次写入后的哈希 | 可发现最后一次写入后用户或其他工具留下的不同内容（P5） | 不检查（claude-code、opencode） | 预览和撤销各读一遍文件 |
| 写入与回滚 | 每个文件写之前先把当前内容存进备份目录当日志；写入核对版本；失败倒序回滚；提交失败也回滚 | 学 ZCode；日志只引用落盘内容（P10、P11） | 日志内容放内存 | 日志列表在内存里，进程在写文件和提交之间崩溃时无法自动回滚（见 2.6） |
| 接口 | 原撤销接口增加可选 `files`，新增只读预览、Undo 检查和执行 | Web 沿用编辑重发，TUI 沿用 `/rewind` | 在编辑框平行增加第二个按钮 | Web 每次编辑提交增加一次预览 |
| 清理 | 联合回退保留待 Undo 的轮次记录和写前内容。仅撤对话仍清理被撤回轮次，压缩和删会话时清理失效内容 | Undo 后还可再次回退同一轮 | 成功立即丢弃记录 | 暂时多保留一组引用 |
| 给模型的提醒 | 在撤销事务中写入结构化的 `session.rewind_notice`，用事件提醒已有的键去重 | Undo 时可以恢复之前的提醒 | 永久插入系统消息 | 连续撤销时要测试合并与恢复 |
| 撤销后的读写 | 所有模型遵循同一套提醒规则，自行决定是否重读 | 提醒说明哪些改动还在、哪些已恢复。`edit` 会在当前文件中匹配目标文本（P17） | 强制重读、按模型维护限制名单 | 清空会话的版本记录后，`write` 可能按旧内容覆盖仍留在磁盘上的改动 |
| 记录器接入 | 工具上下文加一个可选的记录器，由宿主提供；记录器每次调用时自己判断要不要记录（side chat、缺轮次信息时跳过） | 工具不需要知道撤销；宿主只有一个调度器，没法按会话决定注不注入（P15） | 工具里直接调全局服务；按会话注入 | 每次调用多查一次会话标记（有缓存） |

## 2.3 分阶段实施

五个阶段都属于本轮，都在同一个临时分支上做。Stage 1、2 是后端，Stage 3、4 依赖 Stage 2 的接口，Stage 5 独立，随时可做。

### Stage 1：记录备份

**目标：** edit/write 改文件时留下备份，压缩后能清理。

1. **迁移 `036_file_history`**（`services/database/migrations.ts`、`services/database/schema.ts`）。

   ```sql
   CREATE TABLE file_history (
     id INTEGER PRIMARY KEY,
     session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
     root_run_id TEXT NOT NULL,
     path TEXT NOT NULL,
     backup_state TEXT NOT NULL,   -- stored | absent | none
     before_hash TEXT,             -- backup_state = stored 时有值
     after_hash TEXT NOT NULL,
     write_seq INTEGER NOT NULL UNIQUE,   -- 每次写入取一个递增值，用来找最后一次写入
     created_at INTEGER NOT NULL,
     UNIQUE (session_id, root_run_id, path)
   );
   CREATE INDEX idx_file_history_session ON file_history(session_id, created_at);
   ALTER TABLE session ADD COLUMN rewind_notice TEXT;
   ALTER TABLE session ADD COLUMN rewind_undo TEXT;
   ALTER TABLE session ADD COLUMN rewind_writer_pid INTEGER;
   ```

   - `session_id` 填 `owner.rootSessionId`，子代理的写入记到主会话下。
   - `backup_state`：`stored` 表示有备份；`absent` 表示文件原来不存在，撤销时删掉；`none` 表示没留备份（原文件超过 20 MiB，或复制失败）。
   - `path` 是工具写入用的绝对路径，和 `withFileLock` 加锁用的是同一个值。
   - 在同一写事务里取 `COALESCE(MAX(write_seq), 0) + 1`。首次插入将该值同时写入 `id` 和 `write_seq`。同轮再写只更新 `after_hash` 和 `write_seq`，保留首次顺序。
   - `rewind_notice` 存 JSON：本次撤销的修订号、已恢复的文件、改动还留在磁盘上的文件、跳过的文件和原因、是否有 bash、MCP 或子代理调用。

   - `rewind_undo` 为空或一份 JSON 清单（Stage 2 第 7 步）。只存 ID、版本、路径、权限位、提醒和内容引用，文件字节仍存在会话目录。同一会话只留一份，不为每轮创建一份 Undo。清理时同时检查此清单、`file_history` 和正在写入的内容。

2. **新模块 `services/file-history/`**，文件划分见 [architecture](../../../file-history/architecture.md)：
   - `blobs.ts` 按 SHA-256 存放内容，已有就复用，否则用临时文件写入后改名。清理时保留文件记录、Undo 和正在使用的日志或备份引用的内容（P21）。
   - `store.ts`：`file_history` 表的读写。
   - `recorder.ts`：给工具用的记录器。

3. **补齐 `tools/utils/text-files.ts` 里的文件函数**，让本模块读写工作区文件时不直接调用 `fs`：
   - `writeTextFileAtomic` 接受 `string | Buffer`，保留现有版本与权限处理。普通写入直接传字符串。Undo 或失败补偿重建文件时，在发布临时文件前按日志恢复普通权限位（`mode & 0o777`）。
   - 只比对内容时沿用 `readWriteTarget` 的分块读取方式，逐文件计算 SHA-256。一次检查复用一个 64 KiB 缓冲区，计划只存路径、版本和哈希。
   - 带版本核对的删除：用于恢复“原来不存在”的文件。
   - 不跟随符号链接的路径类型判断（`lstat`）：普通文件、不存在、其他。

4. **工具上下文加可选记录器**（`core/tool-scheduler/types.ts` 的 `ToolExecutionContext`）：

   ```ts
   readonly fileHistory?: {
     /** 锁内、版本核对后、写入前调用。同一轮已备份过这个路径时不再复制。 */
     prepare(input: {
       owner: ToolExecutionOwner | undefined;
       path: string;
       version: FileVersion | undefined; // 新文件为 undefined
       original?: Buffer | string; // 已读取的完整原文，保留 BOM
     }): Promise<{
       commit(written: string): Promise<void>; // 写成功后、仍在锁内调用
       discard(): Promise<void>;               // 写失败或取消时调用
     }>;
   };
   ```

   - 以下情况返回一个什么都不做的对象：`owner` 缺少 `rootSessionId` 或 `rootRunId`；所在会话是 side chat（和 `accessGuard` 一样查 `sessionManager.get(...).sideChat`）。
   - 先查同轮记录。首次备份旧文件时优先用 `original`（含空字符串）。缺失时才按已有版本用 `readBoundedFile` 补读。超过 20 MiB 或备份失败记为 `none`，工具仍按原规则写入。
   - 由宿主在组装工具上下文时提供（`core/tool-scheduler/scheduler.ts` 组装上下文处，来源是 `adapters/ui-runtime/composition.ts`）。

5. **edit 和 write 接入**。在文件锁内、实际写入前调用 `prepare`，dry run 跳过。写成功就 `commit`，写失败就 `discard`。

   - `edit` 从 `readTextFileContent` 取解码前的原始 Buffer 引用。`write` 传 `readWriteTarget` 返回的 `previewText`。不把原文放进工具结果或会话状态。
   - `after_hash` 直接用传给原子写的最终内容计算，不读回磁盘。提交记录失败只记警告，见 2.6。

6. **压缩后清理**。订阅 `ContextEvent.CompactionFinished`，只处理主上下文（`contextScopeId` 为空）且 `status = "compacted"` 的事件。若该会话有有效 Undo，暂缓按时间清理。Undo 完成或失效后，按当前仍可见的最新摘要清掉更早的记录，再清理无人引用的内容。没有可见摘要就不按时间删除。

**完成定义：** 04 的 C1 至 C10 通过；edit、write 现有测试不改断言也能通过。

### Stage 2：恢复与接口

**目标**　用户能预览并执行联合回退，能在有效期内撤销这次回退。模型下次只收到与最终状态一致的提醒。

1. **恢复逻辑**（`services/file-history/restore.ts`）。

   **计划（预览和执行都用它）：**
   - 用撤销已有的 `runIds`，按 `commitRewind` 里 `affected` 的写法并入子代理轮次（子代理不能再派子代理，并一层就够），再按根会话过滤，查出这些轮次的记录。
   - 按路径分组：恢复目标取插入最早那条记录的备份；期望的当前内容取 `write_seq` 最大那条记录的 `after_hash`。
   - 撤销编排复用当前会话的路径解析和访问权限。预览前及锁内写入、删除、Undo 和补偿前，重新解析父目录，核对仍指向记录的路径。父目录转向按 `not-a-file`、无权访问按 `unreadable` 处理，不能靠覆盖确认绕过。
   - 逐个检查当前文件：
     - 不存在记为空；是普通文件就算哈希；是目录、符号链接或其他类型，记为“无法恢复”（`not-a-file`）。
     - 无法读取当前内容或无法保存写前日志，记为“无法恢复”（`unreadable`）。写入过程中才发现无法保存日志则中止并补偿。
     - 当前内容已经和恢复目标一样，跳过，不列出。
     - 备份是 `none`，记为“无法恢复”（`no-backup`）；备份内容在目录里找不到，记为“无法恢复”（`backup-lost`）。
     - 当前哈希与期望不一致，记为内容冲突（`modified`）。工作目录外有权限恢复的路径也须单独确认（`outside-workspace`），即使内容符合期望。两者同时命中只计一次，提示目录外覆盖风险。未获访问许可时不能用 `force` 绕过权限。
     - 其余为“可恢复”。
   - `changedFileCount` 等于按路径合并并跳过已一致项后的计划条数。修改、新建、冲突、无法恢复都计入，一条路径只计一次。普通预览不计算 diff，不返回正常文件路径。
   - 仅有 bash、MCP 等调用且没有跟踪到文件改动时，不弹文件确认框。工具调用信息留给模型提醒。单个路径不可读时标为无法恢复，仅撤对话仍可用。

   **执行：**
   - 停止后重新计算计划并比对 `planHash`。`force` 也不能绕过这一步。若计划变化则返回 `REWIND_FILES_CONFLICT`，重新预览并请用户确认。
   - `files = "restore"` 时，只要有冲突或无法恢复的文件，就抛 `REWIND_FILES_CONFLICT`，文件和对话都不改。
   - `files = "force"` 时，恢复“可恢复”和“冲突”的文件，跳过“无法恢复”的。
   - 逐个文件在 `withFileLock` 里处理：
     1. 逐个读当前文件，核对版本和哈希。与计划不符则停止。这次读取的字节直接用于下一步的写前备份，用完释放。
     2. 把当前内容和普通权限位记入写前日志（文件不存在就记为不存在）。不能备份时不要动该文件。记录目标状态，写入成功后标明已完成。
     3. 写回恢复目标（按字节原子写，带上第 1 步读到的版本）；目标为“原来不存在”就用带版本核对的删除，空目录不删。
   - 任何一步失败，只对已完成项倒序写回，先确认当前仍是此次写入的结果。发现外部改动时保留现场并报告路径。然后抛 `REWIND_FILES_FAILED`。回滚本身也失败时，错误信息里列出状态不确定的文件。
   - 返回恢复结果和日志，提交失败时用这份日志回滚。

2. **接入撤销编排**（`adapters/ui-inprocess.ts` 的 `rewindSessionInternal`，在 `stopRewoundRunWork` 循环之后、`commitRewind` 之前）：
   - 联合回退和 Undo 共用一个会话写入标记，防止独立 TUI 和 Web 同时写文件。用短事务检查修订号并占用 `rewind_writer_pid`。已有进程在写就返回 `SESSION_RUNNING`，进程已退出可用现有 `isOwnerProcessAlive` 判断。提交或补偿结束后在 `finally` 释放，只释放自己的标记。文件操作期间不占用 SQLite 写事务。预览和普通 Agent 读写不使用此标记。
   - 带 `files` 时执行恢复，`commitRewind` 抛错就按日志回滚再抛出。成功后由 Undo 继续引用本次实际改动的写前内容。
   - 不带 `files` 时不读文件，只取被撤销轮次记录里的路径，用来生成提醒（P20）。
   - 冲突或失败时，运行中的轮次已经停下、排队的消息已经取消、goal 已经暂停，不会自动恢复。这和撤销重发现有的约定一致。
   - 撤销提交后，沿用现有逻辑清空该会话的 `FileVersions`。不强制重读，不按模型分支处理。重新记录版本后的冲突检查保持不变（P17）。

3. **提交时清理并存提醒**（`adapters/ui-inprocess/session-rewind.ts` 的 `commitRewind`）：
   - 仅撤对话时删除本次隐藏轮次及所属子代理的文件记录，磁盘不动。后续计划只取 `readRewindCut` 得到的可见轮次及其子代理，不从提醒或隐藏记录补路径。保留下来的文件按已有文件正常处理（R16）。
   - 联合回退时保留隐藏轮次的记录，直到 Undo 或失效。Undo 成功后保留重新可见轮次的记录。
   - 沿用 `services/reminder/index.ts` 中 `arrangeReminderHistory` 对已送达事件的判断。上次提醒未送达或随本次撤回时，合并仍可能留在磁盘上的路径，去掉本次已恢复项。与回退一起提交 `session.rewind_notice`，无内容则写空（P19）。
   - 提交成功后，在后台清理没人引用的内容，失败只记日志。

4. **提醒**（新文件 `services/reminder/rewind.ts`，`REMINDER_ORDER` 末尾加 `"rewind"`，在 `adapters/ui-runtime/composition.ts` 注册）：
   - `event` 类，只发给主代理，键是 `rewind:<生成提醒时的修订号>`。Undo 后不能用当前修订号重新生成旧提醒的键。
   - `rewind_notice` 为空时不发。内容按 00 第 5 节的表格生成，文件最多列 10 个；选“仍然覆盖”时被跳过的文件单独列出，说明没有恢复。
   - 只写事实和原因，不写“先读再改”之类的指令，不用大写强调词。只撤销对话的文件要说明“那几轮已经从对话里移除，所以你看不到这些改动”。
   - 提交前只算结构化结果，提醒模块在实际发送时格式化。Undo 恢复原来的 `rewind_notice`（包括原提醒键或空值），会话修订号继续递增，不把已经撤销的恢复结果告诉模型。

5. **SDK**（`packages/ohbaby-sdk/src/contract/client.ts`、`global-sessions.ts`、`util/session-action-errors.ts`）：
   - `UiRewindSessionInput` 加 `files?: "restore" | "force"`。有 `files` 时同时要求传入预览返回的 `planHash`，以免旧的覆盖确认作用在新文件上。普通撤销不传这两个字段。
   - 联合回退返回 `undoRewindRevision`。Web 复用 `rewindReplacement` 和 `cut.target.images` 重发编辑稿，沿用原有 `prompt` 和 `sendError`。不新增 Web 图片回传或旧草稿暂存。TUI 仍用 `restoredText` 回填文字。联合回退且未传 `text` 时，如原消息有图片，停止任务前用 `readSessionMedia` 按会话归属读取并校验，成功时返回可选的 `restoredImages: UiPromptImage[]`。读取失败在回退前报错，避免回填空消息。
   - `UiRewindSessionResult` 仅在有跳过项时返回 `files?: { skipped: { path: string; reason: UiRewindSkipReason }[] }`。恢复和删除的路径留给后台的提醒与 Undo。
   - `previewRewind({ sessionId, promptId })` 返回 `{ changedFileCount: number; planHash: string; conflicts: { path: string; reason: "modified" | "outside-workspace" }[]; unavailable: { path: string; reason: UiRewindSkipReason }[] }`。前端直接用总数，不能重复加上冲突和无法恢复的数量。异常项只在用户勾选后用于覆盖确认。普通路径、行数和 diff 都不传。
   - 后端对会话、目标、修订号、相关 prompt 和轮次、每条路径的当前与目标状态、冲突和跳过原因按稳定顺序计算 `planHash`。即使文件总数没变，也不能沿用不同文件的覆盖授权。预览不保存服务端状态。
     - `UiRewindSkipReason` 为 `"no-backup" | "backup-lost" | "not-a-file" | "unreadable"`。
   - SDK 根入口 `src/index.ts` 导出输入解析器和错误码，`session-action-errors.ts` 补文案。文件冲突、Undo 失效分别用 `REWIND_FILES_CONFLICT`、`REWIND_UNDO_EXPIRED`（409），恢复失败用 `REWIND_FILES_FAILED`（500）。
   - `parseRewindSessionInput` 分别校验 `text` 与 `files`。四种组合都合法。有 `text`（含纯图的空字符串）就走原编辑重发，没有则回填。只有 `files` 控制文件恢复。

6. **服务端与转发**。以下三项统一接入，不改变原 `rewindSession` 路径。

   | SDK 和 JSON-RPC 方法 | HTTP POST 路径（相对 `/v1/sessions/:id`） | 参数 |
   |---|---|---|
   | `previewRewind` | `/rewind/preview` | `promptId` |
   | `checkUndoRewind` | `/rewind/undo/check` | `revision` |
   | `undoRewind` | `/rewind/undo` | `revision` |

   - HTTP 在 `web/routes/sessions.ts` 复用会话鉴权，`sessionId` 取自路径，更新 OpenAPI。SDK 和 JSON-RPC 的单个输入对象还要带 `sessionId`。
   - 补齐 `ui-persistent.ts` 转发、JSON-RPC 的方法白名单、client、路由和 `sessionOperation` 错误分支。两种协议的 `globalSessionErrorStatus` 都保留第 5 步的状态码。
   - 预览只读，复用 `readRewindCut` 的目标与压缩边界检查，允许会话正在运行。

7. **Undo revert 的执行顺序**

   **留一次反悔机会。** 在 `commitRewind` 的事务里按根会话和 `rewind_revision` 留一份清单。再次回退成功才替换。保存以下信息。

   - `rewoundAt`、本次隐藏的消息、prompt、子代理执行及文件记录 ID、原 `rewind_notice`。复用已有返回值，`markRewoundByRootRuns` 补 `RETURNING execution_id`。
   - 实际改动路径的写前内容引用、权限位和写后哈希。文件不存在要明确记录。跳过的文件不入日志。
   - 当前最大 `admission_order` 和主轮次位置。Web 为配套重发预生成 `clientRequestId`，存入清单并传给 `submitPromptAcceptedWork`。TUI 无配套重发。

   **有效期。** 根据 `prompt_submission` 判断。除配套重发外，同一主会话下一条用户消息被接收就失效，含其他窗口、排队和追加输入。草稿、拒收、重复请求、自动续跑和压缩不消耗 Undo。忙时暂不可用，重发失败或中断后仍可反悔。

   **检查和执行。** `UiSession` 新增 `rewindRevision`，取自现有 `session.rewind_revision`，另给出候选 `undoRewindRevision?` 和配套重发的 `undoRewindRunId?`，不在生成视图时读文件。准入、重发分配轮次、回退与 Undo 后同步更新会话元数据。`checkUndoRewind` 只返回 `{ available: boolean }`，首次不符就结束。`undoRewind` 重新检查，成功返回 `{ sessionId, revision }`，使用新修订号。

   **执行。** 复用 `rewindSessionForOwner` 的会话互斥和 `captureRewindPeerGuard`，按第 2 步占用写入标记，写前和提交时核对归属与修订号。过期返回 `REWIND_UNDO_EXPIRED`（409），忙时返回 `SESSION_RUNNING`，不停止任务。

   1. 通过请求 ID 找配套 prompt。按清单位置和 `run_ledger.rowid` 找本次回退后新增的同会话主轮次、关联消息及子代理，不用 `readRewindCut` 重找已隐藏的消息。
   2. 按下表核对所有目标，复用恢复器的锁、日志和补偿。冲突时不改文件或对话，不支持 `force`。
   3. 同一事务中隐藏新记录，按清单 ID 和 `rewound_at` 恢复原记录。更新 prompt 时间，恢复旧提醒，清空 Undo，修订号加一。失败回滚文件。若期间主会话压缩，`commitCompaction` 只需在原事务追加新增摘要和刚压缩的片段 ID。Undo 隐藏这些摘要，清除保留消息上新增的 `time.compacted`，不动更早的压缩结果。
   4. 提交后用 `queueRewindRefresh` 刷新缓存、统计和会话视图。只对新隐藏的消息和 prompt 发 `notifyRewound` 和 `prompt.updated`。重建后发布 `session.updated`，不重启任务或重发投递。Undo 后保留原轮次文件记录，继续提问则保留新轮次记录，清理不影响失效判断。

   **Undo 对每个文件只计算一个目标**

   后续轮次包括重发、自动续跑及其子代理，不含更早轮次的后台写入。每个文件最多写一次。

   | 文件出现的位置 | Undo 前应有的状态 | Undo 写回的状态 |
   |---|---|---|
   | 只在初次回退日志中 | 初次回退写完的结果 | 点击回退前的磁盘原状 |
   | 只在后续轮次的 edit/write 记录中 | 后续轮次最后写入的内容 | 后续轮次首次写入前的内容，新建则删除 |
   | 两处都有 | 后续轮次最后写入的内容 | 点击回退前的磁盘原状 |

   同一路径按 `id` 排序。上次写完的内容应等于下次写前的内容，首次回退也算在内。后续记录按 `id` 排序，若前项的 `write_seq` 大于等于后项的 `id`，说明多轮交错写入。遇到交错、版本断点或缺少必要备份就拒绝 Undo。同轮中间的改动可能无法识别，见 2.6。

**完成定义**　04 的 R1 至 R16、U1 至 U11、N1 至 N7 通过。旧调用不传 `files` 时保持原行为。

### Stage 3：Web

**目标**　编辑框仍只有 Cancel 和 Send。涉及文件改动时在确认框提供默认不勾选的 Rewind files。

1. `UserMessageEditor.tsx` 的 Send 与 Enter 走同一条提交路径，沿用输入法、技能菜单和换行处理。`ConversationStream.tsx` 区分成功和取消，取消时保留编辑稿和焦点。
2. `SessionScreen.tsx` 的 `sendEdit` 先调用 `previewRewind`。无记录不读文件，零改动直接重发。预览失败留在编辑框，切换会话或目标后丢弃旧结果。
3. 复用 `ConfirmDialog.tsx`。普通弹窗只显示 `1 file changed` 或 `N files changed`，`Rewind files` 每次默认不勾选。Cancel 或 Esc 取消，不停止任务。
4. 确认时只调用一次 `rewindSession`，始终带 `text`。勾选才传 `files: "restore"` 和 `planHash`。有异常才展示相关路径，明确同意覆盖后才用 `"force"`。仅 `REWIND_FILES_CONFLICT` 重新预览并重置勾选。回退成功才关闭编辑框。重发被拒时沿用 `sendError` 回填文字和技能。只在联合回退时提示可用 Undo 找回原消息及图片。
5. `ConversationStream.tsx` 按 `undoRewindRunId` 找配套回答，在 Copy、Fork 后插入 `IconButton label="Undo revert"`。只显示图标，复用悬停提示和无障碍名称。`persistent` 包含该回答。若中断无正文则放在 `afterId` 结束行，无消息时放在会话底部。只显示一处。

   - 仅当前会话有候选且空闲时检查。首次展示、运行结束、重连或切回窗口触发，合并重复的聚焦事件，只取当前会话和修订号的最新结果。无轮询、目录监听或常驻文件缓存。
   - 内容匹配才显示，改回后可再次显示。续跑期间暂时禁用，不迁移到其他回答。后台接受下一条用户消息就移除。
   - 一键执行，请求期间禁用。外部修改可能尚未反映在界面，执行遇到冲突时隐藏图标并简短提示。各窗口在 `store.ts` 的 `setSessionSync` 检测同一会话的 `rewindRevision` 变化，安装新视图前清空旧分页、消息、prompt、run、`observed` 和 `deleted`。用重建时更新的 `viewGeneration` 拒绝旧分页响应。保留草稿，普通重连不清空历史。

6. 在 `src/api/daemon/{client,http}.ts` 和 `src/dev/mock-runtime.ts` 接入 Stage 2 第 6 步的三个方法。修改现有 `http.ts` 的 `rewindSession`，把解析后的 `files` 和 `planHash` 也写入请求体，不能只转发 `promptId` 和 `text`。

**完成定义**　04 的 W1 至 W8 通过。

### Stage 4：TUI

**目标：** `/rewind` 在有文件改动时多问一步，默认否。

1. `RewindPanel` 拿不到 client，`rewindConfirmation` 是同步函数，所以预览在 `packages/ohbaby-cli/src/tui/app.tsx`（L1511 起接 `RewindPanel` 的地方）调用：选中目标后调 `previewRewind`，把结果传给确认行。
2. `rewind-model.ts` 的 `rewindConfirmation`：
   - 去掉固定的 “File changes won't be undone.”。
   - 有文件时写 “N files were changed in these turns.”。
   - 确认行不列普通文件路径。勾选后若有冲突，单独提示。
3. 确认后、有文件时再问 “Also rewind file changes? (y/N)”，默认否，Esc 取消整个撤销。选是且有冲突或无法恢复的文件时，列出它们，再问 “Overwrite anyway? (y/N)”：选是传 `"force"`，选否只撤销对话，Esc 取消。联合回退始终附带当前预览的 `planHash`，成功后按原消息整体替换输入框文字和图片，不自动发送。
4. 仅 `REWIND_FILES_CONFLICT` 重新预览并回到第 3 步，不沿用上次的覆盖确认。若已停止任务，明确提示。
5. 连接的后台不支持预览（老版本，方法不存在）时，按没有文件处理，行为和现在一样。
6. 在现有 `/rewind` 面板提供 Undo revert。打开面板时对候选操作做相同的只读检查。即使第一轮已经撤回、当前列表为空，也能看到检查通过的 Undo。调用同一后台接口。成功后重建消息列表，不发送消息。

**完成定义：** 04 的 T1 至 T6 通过。

### Stage 5：非 git 目录提醒

**目标：** 没有 git 的工作目录里，模型知道改坏了没法用 git 恢复。

- `services/reminder/environment.ts`：`isGitRepo` 为假、且工作目录不是会话的 scratch 目录时，在 `Git repository: false` 后加一行：“File changes here can't be recovered with git; rewind can only restore changes made with the edit and write tools.” 工具名用实际注册的名字。
- 只写环境事实，不写“先问用户”“优先用某个工具”之类的指令：模型知道了没有 git 兜底，自己会掂量删除和覆盖的风险。
- 文本变了键就变，现有 `snapshot` 类规则会让它在需要时重发一次，不需要改去重逻辑。

**完成定义：** 04 的 E1、E2 通过。

## 2.4 按包和目录的改动面

| 包或目录 | 新增 | 修改 |
|---|---|---|
| `packages/ohbaby-agent/src/services/file-history/` | `blobs.ts`、`store.ts`、`recorder.ts`、`restore.ts`、`index.ts` 及测试 | — |
| `packages/ohbaby-agent/src/services/database/` | 迁移 `036_file_history` | `schema.ts` |
| `packages/ohbaby-agent/src/tools/` | — | `edit.ts`、`write.ts`、`utils/text-files.ts` |
| `packages/ohbaby-agent/src/core/tool-scheduler/` | — | `types.ts`、`scheduler.ts`（传入记录器） |
| `packages/ohbaby-agent/src/adapters/` | — | `ui-inprocess.ts`、`ui-inprocess/session-rewind.ts`、`ui-persistent.ts`、`ui-runtime/composition.ts`（提供记录器、注册提醒、订阅压缩事件） |
| `packages/ohbaby-agent/src/` 的消息与执行记录 | — | `core/message/database-store.ts`、`runtime/prompt-scheduler/database-store.ts`、`agents/subagents/execution-store.ts`、`adapters/ui-state/` 的会话视图 |
| `packages/ohbaby-agent/src/services/reminder/` | `rewind.ts` | `index.ts`、`environment.ts` |
| `packages/ohbaby-sdk/src/` | — | `index.ts`、`contract/client.ts`、`contract/snapshot.ts`、`contract/global-sessions.ts`、`util/session-action-errors.ts` |
| `packages/ohbaby-server/src/` | — | `protocols/web/routes/sessions.ts`、`protocols/jsonrpc/{protocol,rpc-route,client}.ts`、`protocols/global-sessions.ts`、`app/openapi.ts` |
| `apps/ohbaby-web/src/` | 文件确认框 | `api/daemon/{client,http}.ts`、`dev/mock-runtime.ts`、`ui/session/SessionScreen.tsx`、`ui/conversation/{ConversationStream,UserMessageEditor}.tsx`、`ui/shared/ConfirmDialog.tsx`、`store/store.ts` |
| `packages/ohbaby-cli/src/tui/` | — | `app.tsx`、`components/rewind/{RewindPanel.tsx,rewind-model.ts}`、`components/prompt/index.tsx` |
| `docs/` | `docs/file-history/` | — |

不删除任何文件。`snapshot/` 和 `docs/snapshot/` 不动。

## 2.5 接口、迁移与兼容

- **迁移 `036`** 增加文件历史表和三个可空会话字段，保留已有数据。同步更新 `database.integration.test.ts` 的迁移清单。老会话没有记录时不弹窗。
- **老客户端**不传 `files`，行为不变；结果里多出来的 `files` 字段会被忽略。
- **新 TUI 连老后台**：预览方法不存在时按没有文件处理（Stage 4 第 5 步）。
- **Web** 和后台同版本发布，不需要兼容处理。
- **`snapshot` 模块**：`enableSnapshots` 维持只在测试中开启，本议题不改。

## 2.6 风险与回滚

| 风险 | 说明 | 处理 |
|---|---|---|
| Undo 后回到旧版本的内容被清理 | 回退前的手改可能没有其他记录引用 | 以有效 Undo 清单为引用来源，先在同一事务中切换引用，再异步删除无引用的内容 |
| 写文件和提交对话之间进程崩溃 | 日志内容在磁盘上，但日志列表只在内存里，丢了；文件已恢复、对话没撤销 | 不做跨进程恢复（2.8）。再次预览可跳过已经达到目标的路径，但无法保证找回中断前的内容。不能把未提交的操作报告为可 Undo |
| 检查完到写入之间文件又变了 | 外部进程、bash 后台任务在这段时间写文件 | 写入时核对版本，不一致就整体回滚（P11） |
| 清理和备份同时进行 | 清理删掉了刚复制、还没落记录的内容 | 按引用清理，跳过进行中内容。进程内登记不能保护其他独立进程写入的临时内容。缺少依赖的备份时不执行 Undo |
| 被撤销的两次写入之间夹着别人的修改 | 比如被撤销的两次写入之间，更早轮次的后台子代理也改了这个文件。只要最后一次写入仍是被撤销轮次做的，冲突检查发现不了，这次修改会被覆盖 | 接受，写进 04 的 4.6 残余风险 |
| 向运行中的子代理追加消息 | 追加消息之后的写入，仍记在启动这个子代理的那一轮上 | 接受，撤销那一轮时一起恢复 |
| `commit` 失败 | 文件已改，备份记录却没写入 | 记录警告，工具仍然报告写入结果。若配套重发的文件记录不完整，停用该次 Undo 并说明原因，不能报告完整恢复 |
| 撤销后模型凭记忆整个覆盖文件 | 只撤销对话后，模型可能用 `write` 覆盖留在磁盘上的改动 | 提醒模型哪些改动仍保留。试用时观察是否发生误覆盖。`edit` 会匹配目标片段，但匹配成功不能证明整个文件没变（P17） |
| 会话移动过工作目录 | 普通确认框只显示数量，用户看不到绝对路径 | 按原路径重新检查访问权限。对工作目录外的目标单独提示，不得因普通确认而静默覆盖 |
| 长会话一直不压缩 | 备份累积 | 按内容去重减少重复；本轮不设上限，用户试用后再看要不要加（2.8） |
| 符号链接 | 恢复写到了别处 | 目标不是普通文件就不恢复 |
| 大量或大文件恢复慢 | 撤销请求变长 | 单个备份不超过 20 MiB；恢复不受撤销停止阶段的 10 秒限制，但每个文件都在锁内完成，不影响其他会话 |

**回滚方式：** 功能在临时分支上，不合入 main 就没有影响。合入后如果要关掉，前端不传 `files`、记录器直接返回空操作即可，迁移 `036` 留着也没有副作用。

## 2.7 与 00 的对齐检查

| 00 的结论 | 本文落点 |
|---|---|
| 只备份 edit/write，和 git 无关 | Stage 1 |
| 粒度学 claude-code，新文件撤销时删掉 | Stage 1 第 4、5 步；Stage 2 第 1 步 |
| 子代理算进来 | P1；Stage 1 第 1 步；Stage 2 第 1 步的轮次查询 |
| 编辑提交后有文件才弹窗，默认不勾选，勾选时对话和文件一起回退 | Stage 2 至 4 |
| 冲突检查，选“仍然覆盖”或“只撤销对话” | Stage 2 第 1 步、Stage 3 第 3、4 步、Stage 4 第 3、4 步 |
| 写前先记日志，文件完成后提交对话，失败回滚 | Stage 2 第 1、2 步 |
| 会话目录、按内容去重、压缩后清理、删会话一起删 | Stage 1 第 1、2、6 步；Stage 2 第 3 步 |
| 撤销后提醒模型，连续撤销不丢 | Stage 2 第 3、4 步 |
| 撤销后不强制重读，靠提醒说明实情 | Stage 2 第 2、4 步 |
| 非 git 目录轻量提醒 | Stage 5 |
| Undo 恢复本次隐藏的对话和改动的文件 | Stage 2 第 7 步、Stage 3 第 5 步、Stage 4 第 6 步 |
| `snapshot` 保留 | 2.4、2.5 |
| 与会话多工作区计划的四条约束 | 工作区文件读写只经过 `tools/utils/text-files.ts`（Stage 1 第 3 步）；路径用文件锁的同一个值（Stage 1 第 1 步）；备份在 Agent 所在机器的会话目录（Stage 1 第 2 步）；恢复前逐个检查路径（Stage 2 第 1 步） |
| 实施在临时分支 | 本文开头 |

## 2.8 不在本轮

| 项 | 说明 |
|---|---|
| 跟踪 bash、MCP 的改动 | 00 已明确不做 |
| 多级撤销、只撤销代码 | 本轮只支持对联合回退执行一次 Undo |
| 收紧 bash 权限、删文件改为移到回收站 | 00 已明确不做 |
| 撤销后强制重读 | 模型从提醒里已经知道实情，不再加护栏（00 的 P17）；试用中如果经常出现 write 覆盖掉留下的改动，再考虑 |
| 备份总量上限 | 试用后再看是否需要 |
| 崩溃后自动恢复未完成的文件恢复 | 需要把日志列表持久化，并在启动时检查，本轮不做 |
| fork 时带上备份 | 00 的 P14 |
| 多工作区和远程设备上的恢复 | 由会话多工作区计划的阶段 2、3、6 接手：文件标识加设备、移除目录后不能恢复、跨网络的回滚语义 |
| 每条消息旁显示“改了几个文件” | claude-code 有，本轮不做 |
