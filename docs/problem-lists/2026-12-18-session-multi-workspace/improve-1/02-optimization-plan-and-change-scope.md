# 02 · 改造方案与改动范围

2026-12-19，基于 `main@5ca1e43d`。规则以 [00](00-discussion.md) 为准，问题编号见 [01](01-problem-analysis-and-current-state.md)，验收见 [04](04-test-and-acceptance.md)。

## 1. 总览

会话保存一份目录选择，工具、Files 和页面都从这里读取。实例、消息队列和权限判断保持原有结构。

```text
首条消息 ─┐                      ┌─ 工具授权 workspaces()，每次检查时读取
完整更新 ─┼→ 校验 → 会话记录 ────┼─ 环境提醒，每次模型请求前读取
旧 Move ──┘      （根会话唯一）  ├─ Files 可选的根目录
                                 └─ 页面按钮与编辑对话框
```

| 阶段 | 内容 | 解决 | 依赖 |
| --- | --- | --- | --- |
| Stage 1 | 统一目录身份，保留用户选择的子目录 | P1 | 无 |
| Stage 2 | 会话选择的存储、更新和接口 | P2、P6 | Stage 1 |
| Stage 3A | 工具授权、Bash `cwd`、提醒、文件恢复 | P3、P4 | Stage 2 |
| Stage 3B | Files 多根目录的协议和服务端 | P5 | Stage 2，可与 3A 并行 |
| Stage 4 | Web 入口、对话框和 Files 面板 | P5、P6 | 3A、3B |

Web 入口最后开放。在此之前用户无法添加附加目录，中间阶段不会出现“已添加却不能用”的状态。

### 实施细节的决定

00 没有写到以下细节，由本文按已确认的规则和现有代码确定。

| 编号 | 决定 | 理由 |
| --- | --- | --- |
| D1 | 附加目录单独存一列，不放进 `data` | Move 和恢复归档直接更新目录列，同一条语句就能写完。放进 JSON 需要先读再改 |
| D2 | 无工作区会话在临时目录中执行时，把该临时目录保留为工作区根 | 传空列表会让 `npm test` 从免审批变为需要审批，见 [01 的实测](01-problem-analysis-and-current-state.md) |
| D3 | 主目录是子目录时，`.ohbaby/` 配置仍从 Git 根读取 | 00 第 2.3 节规定项目根继续用于查找项目配置。否则从子目录启动会丢失现有的 MCP 和 Skills 配置 |
| D4 | 旧 Move 只校验目标目录。沿用的附加目录即使已失效，也原样保留 | 00 第 2.4 节要求校验“此次提交后仍要保留的目录”，这里解释为请求中明确提交的目录。旧请求没有提交附加目录。主目录失效时，用户只能从侧栏用 Move 修复，不能再被另一个失效目录挡住 |
| D5 | 恢复归档会话时，主目录不可用就清空整组选择。仅附加目录不可用时，保留并标明 | 沿用现有恢复行为，且不自动提升其他目录 |
| D6 | 可用状态由 `active-owner` 返回，不加到 `UiSession` | 检查磁盘是异步操作，`UiSession` 在许多同步路径中生成。`active-owner` 在主目录失效时也能访问 |

## 2. Stage 1 · 统一目录身份

**目标**：用户选择哪个目录，实例、会话和执行目录就记录哪个目录的真实绝对路径。

| 位置 | 改动 |
| --- | --- |
| [`workspace-scope.ts`](../../../../packages/ohbaby-server/src/runtime/workspace-scope.ts) | 去掉最后一步的 Git 根替换。真实路径、类型和可访问性检查移到 `ohbaby-agent` 的会话服务中，供 TUI 共用，服务端改为调用它 |
| [`scope.ts`](../../../../packages/ohbaby-server/src/runtime/daemon/scope.ts) | `scopeRoot` 使用启动目录。旧版状态文件仍在 Git 根下查找，两个路径分开计算 |
| [`ui-persistent.ts`](../../../../packages/ohbaby-agent/src/adapters/ui-persistent.ts)、[`ui-inprocess.ts`](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts) | 未传入目录时使用当前目录的真实路径。删除只服务于显式目录的 `createPersistentProjectResolver` |
| [`manager.ts`](../../../../packages/ohbaby-agent/src/services/session/manager.ts) | 创建、查询、空会话匹配和 `recordWorkingDirectory` 使用传入的目录，只从项目解析结果中取 `project.id` |
| [消息队列归属](../../../../packages/ohbaby-agent/src/adapters/ui-persistent.ts) | `promptScopeKey` 改用同一个真实路径，避免经软链接启动时与会话目录不一致 |

**实例主目录和配置目录分开传递（D3）。** 配置目录取主目录所在的 Git 根，没有则取主目录。

| 使用实例主目录 | 使用配置目录 |
| --- | --- |
| 会话的主目录和执行目录，包括没有持久化存储时创建的会话 | MCP 配置及管理器、Skills（含 `.claude/skills` 和 `.agents/skills`）、Agent 定义 |
| [`configScopeForWorkspace`](../../../../packages/ohbaby-agent/src/config/session-scope.ts) 的比较对象，[`composition.ts`](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts) 需要分别接收两个值 | 模型配置及其 `.env`、子代理模型、保存模型设置和设置版本检查 |

指令文件继续读取本轮项目目录，也就是主目录。主目录为子目录时，不向上补读 `AGENTS.md`。

**完成标准**

- 同一仓库的两个子目录分别得到两个实例，软链接别名仍合并。
- `serve` 启动、请求头、Move、恢复归档和重启得到相同的目录。
- 从子目录启动时，仓库根的 `.ohbaby/` 配置仍生效，仓库根不在工作区授权中。
- 两个断言折叠到 Git 根的旧测试改为新行为，软链接和旧服务探测的断言保留。

## 3. Stage 2 · 会话选择与接口

### 3.1 存储

新增迁移 `037_session_additional_workspaces`，在 `session` 表增加可空的 `additional_workspace_directories TEXT` 列，内容为 JSON 数组，`NULL` 表示空列表。`Session` 按 00 第 04 节增加 `additionalWorkspaceDirectories`。

01 P2 列出的五个写入入口都要处理该列。

- 整行更新和 `writeSessionWorkspaceBinding` 写入完整选择。
- Fork 和 Side Chat 复制该列。Side Chat 的授权始终读根会话，复制值不参与判断。
- 恢复归档按 D5 处理。启动修正清空主目录时，一并清空附加目录。
- 子会话创建时不复制附加目录。

[已知目录查询](../../../../packages/ohbaby-agent/src/services/session/database-store.ts)保持不变，附加目录不进入全局工作区列表，也不触发实例加载。

### 3.2 一条更新路径

新增 `packages/ohbaby-agent/src/services/session/workspace-selection.ts`，放三个函数。

| 函数 | 职责 |
| --- | --- |
| 目录校验 | Stage 1 移入的单目录校验 |
| 选择规范化 | 逐个校验提交的目录，按真实路径去重，从附加列表中去掉主目录。默认目录不能作为工作区。有附加目录却没有主目录时拒绝 |
| 计算结果 | 根据当前会话和本次变更得到最终选择。变更分为“整体替换”和“旧 Move”两种，规则见 00 第 2.2 节的操作表和旧 Move 说明 |

[`SessionWorkspaceMovePlan`](../../../../packages/ohbaby-agent/src/services/session/workspace-move.ts) 改为携带变更本身，不再携带算好的结果。普通提交和[队列交接](../../../../packages/ohbaby-agent/src/adapters/ui-persistent.ts)都在各自的写事务内读取最新会话，重新计算选择、待切换目录、接收消息的目录，以及是否需要移交消息。

重新计算的结果若与已选的提交方式不符，例如现在需要移交消息，或接收方已不是当前实例，事务不写入，由协调层重新计划，最多三次，仍不符就报错并保留原状态。`Move(null)` 还要核对执行目录与检查时相同，沿用现有的重试方式。

最终主目录与当前相同时，只写附加目录，保留待切换目录，不查找目标实例，也不移交消息。主目录变化时沿用现有的队列交接。

### 3.3 接口

```ts
interface UiWorkspaceSelection {
  readonly workspaceDirectory: string | null;
  readonly additionalWorkspaceDirectories: readonly string[];
}
```

| 接口 | 改动 |
| --- | --- |
| `POST /v1/sessions/:sessionId/workspace` | 请求增加可选的 `additionalWorkspaceDirectories`。有此字段为整体替换，省略则按旧 Move 处理 |
| [`SubmitPromptOptions`](../../../../packages/ohbaby-sdk/src/contract/client.ts)、[`UiSlashCommandInvocation`](../../../../packages/ohbaby-sdk/src/slash-command/types.ts) | 增加 `initialWorkspaces?: UiWorkspaceSelection` |
| [`UiGlobalSession`](../../../../packages/ohbaby-sdk/src/contract/global-sessions.ts) | 增加 `additionalWorkspaceDirectories`。保存接口返回它，页面据此更新 |
| [`UiSessionActiveOwner`](../../../../packages/ohbaby-sdk/src/contract/files.ts) | 增加 `additionalWorkspaceDirectories` 和 `unavailableWorkspaceDirectories`。后者列出当前不可用的已选目录，可包含主目录 |
| `files.scope-changed` 与 `UiSessionFileScope` | 增加 `additionalWorkspaceDirectories` |
| [`WorkspaceScopeError`](../../../../packages/ohbaby-server/src/runtime/workspace-scope.ts) | 说明中包含出错目录的完整路径，错误码不变。页面直接显示说明，不增加响应字段 |

OpenAPI 描述同步更新。

**首条消息。** `initialWorkspaces` 沿 `initialPermission` 的路径传递。下列位置逐个字段重建请求，漏改不会报错，只会丢失目录选择。

| 层 | 位置 |
| --- | --- |
| Web | [`client-prompts.ts`](../../../../apps/ohbaby-web/src/api/daemon/client-prompts.ts)、[`client-commands.ts`](../../../../apps/ohbaby-web/src/api/daemon/client-commands.ts)、[`runtime/index.ts`](../../../../apps/ohbaby-web/src/runtime/index.ts) |
| 服务端入口 | [`prompts.ts`](../../../../packages/ohbaby-server/src/protocols/web/routes/prompts.ts)（含图片消息）、[`request-helpers.ts`](../../../../packages/ohbaby-server/src/protocols/web/request-helpers.ts)、[`rpc-route.ts`](../../../../packages/ohbaby-server/src/protocols/jsonrpc/rpc-route.ts) |
| 会话预留 | [`client-view.ts`](../../../../packages/ohbaby-server/src/coordination/client-view.ts)、[`prompt-backend.ts`](../../../../packages/ohbaby-server/src/coordination/prompt-backend.ts) |
| 后端 | [`commands/service.ts`](../../../../packages/ohbaby-agent/src/commands/service.ts)、[`ui-inprocess.ts`](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts) 中两处为消息创建会话的代码 |

- 在创建会话前完成校验，失败时不留下会话。主目录必须与当前连接的实例一致，页面按现有流程先连接主目录，再发送消息。
- 校验失败抛出现有的 [`PromptSubmissionRejectedError`](../../../../packages/ohbaby-agent/src/runtime/prompt-scheduler/errors.ts)，说明中包含目录。页面已将它识别为“确定没有发送”，修改目录后可以直接重发。使用新错误码会被页面当作结果未知，并拦住后续消息。Skill 命令失败时沿用现有的命令失败结果，说明文字相同。
- 并发的首条消息共用预留时保存的选择，与 `initialPermission` 相同。
- 已有会话忽略该字段，沿用已保存的选择。
- 未携带该字段时，创建只有一个主目录的会话，主目录的来源与现在相同。`createSession` 和首条消息取实例目录，`/new` 取当前会话的目录。三者都不带入附加目录。
- 空会话复用改用一个共用的比较函数，要求执行目录、下一轮目录、主目录和附加目录集合都一致，忽略附加目录顺序。01 P2 列出的五处判断都改为调用它。

**通知。** 保存、Move 和恢复归档继续通过 [`FileGenerationRegistry`](../../../../packages/ohbaby-server/src/files/generation.ts) 按会话串行提交。每次成功后立即通过现有 SSE 事件 `files.scope-changed` 推送会话 ID、完整目录选择和新代次，包括只改附加目录的情况。发起保存的页面和其他打开该会话的页面都会收到。事件没有序号，不会补发。

**完成标准**

- 00 第 2.2 节表中的四行和旧 Move 的四条规则都有对应测试，直接提交与队列交接得到相同结果。
- 事务失败时，选择、待切换目录和排队消息都保持原状。
- 只修改附加目录时，实例创建次数为零。
- 普通消息和 Skill 命令在附加目录失效时都指出具体目录，且不创建会话。

## 4. Stage 3A · 工具执行

### 4.1 授权

每轮开始时用 [`findSessionOwner`](../../../../packages/ohbaby-agent/src/paths/execution-directory.ts) 找到根会话，为执行环境提供 `workspaces()`。不能使用 `RunManager` 现有的 `rootSessionId`，它遇到 Side Chat 会停在 Side Chat 自己。之后每次调用都同步读取根会话的当前选择，返回以下目录。

1. 主目录和全部附加目录。
2. 本轮在会话临时目录中执行时，再加上该临时目录（D2）。

`Move(null)` 后仍在原目录执行的会话得到空列表，原目录不再提供授权。主代理、子代理和 Side Chat 使用同一个根会话。列表不写入共享的 `localExecution`，也不在开轮时固定。没有持久化会话的宿主不提供该函数，保持现有行为。

[`rewindFileAccess`](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts) 用相同规则判断文件是否在工作区内。恢复在没有轮次运行时进行，第 2 项改为看会话当前解析出的执行目录是否为临时目录。否则无工作区聊天将无法恢复临时目录中的文件。

### 4.2 Bash `cwd`

规则见[工作区提示与工具目标第 2 节](agent-workspace-targets.md)。

- 增加可选字符串参数 `cwd`。准备阶段异步解析一次真实目录，写入命令上下文。分析、预检、启动、`OHBABY_WORKDIR` 和任务记录使用这份结果。`commandContextFor` 保持同步，只接收已解析的目录。
- [自动审核](../../../../packages/ohbaby-agent/src/permission/auto-review.ts)的内容优先使用命令的实际目录。`facts.cwd` 保持为本轮目录，复核仍依赖它。
- 缺少任务归属时，`workspaceKey` 使用本轮目录，不使用命令目录。
- 启动前的异步复核重新解析 `cwd`，与准备时的真实目录比较。结果变化就停止原调用。

### 4.3 环境提醒

[环境提醒](../../../../packages/ohbaby-agent/src/services/reminder/environment.ts)在收集时按根会话读取最新选择，本轮工作目录仍取自冻结快照。输出格式见[工作区提示示例](agent-workspace-targets.md)，内容不变时由现有去重机制跳过。附加目录顺序保持稳定。指令加载和 MCP 不改动。

**完成标准**

- A 主、B 附加时，B 中普通文件的修改和仓库任务免审批。移除 B 后，正在等待文件锁的写入重新判断。
- 在 B 启动的任务归属 A，移除 B 后仍可查看和停止。
- 无工作区聊天的审批次数与改造前一致。

## 5. Stage 3B · Files 多根目录

- 列表、内容、监听和打开请求增加可选的 `workspace`，值为已选目录的完整路径，只在 `root=workspace` 时有效。省略时取主目录，兼容旧页面。响应和监听事件带回实际目录。
- 下载使用内容接口，同样携带 `workspace`。按绝对路径打开文件的请求与工作区无关，不能同时携带 `workspace`，与现在不能携带 `root` 的规则一致。
- 服务端的 `workspaceOf` 改为返回完整选择。传入的目录不在选择中时，返回新错误码 `WORKSPACE_NOT_SELECTED`，页面重新读取选择。现有的 `WORKSPACE_NOT_BOUND` 表示会话没有工作区，不能混用。相对路径仍在选定目录内检查，行为不变。
- [监听键](../../../../packages/ohbaby-server/src/files/file-watch-manager.ts)加入目录。监听请求解析、变更通知和 SDK 的事件解析都逐个字段重建，需要一并保留目录。新代次继续撤销全部旧监听，由页面重新订阅。

**完成标准**：A、B 的同名文件返回各自内容。移除 B 时，B 的在途请求以现有的 `FILE_SCOPE_CHANGED` 结束，A 的事件连接不中断。

## 6. Stage 4 · Web

交互和接入位置见 [Web 交互设计](../../../ohbaby-web/2026-12-19-session-multi-workspace/README.md)，这里只补充数据来源。

| 时机 | 读取 |
| --- | --- |
| 打开已有会话、切回窗口或标签页、重新连接 | 读取 `active-owner`。选择未变时保留对话框内的编辑 |
| 收到当前会话的 `files.scope-changed` | 立即同步工作区按钮、编辑列表与 Files 根目录选项，并读取 `active-owner` 核对选择和目录可用性。订阅随会话生效，不依赖 Files 面板是否打开 |
| 本页保存成功 | 用 `sessionId` 和 `fileGeneration` 核对通知与保存回包。通知先到时，等回包再判断是否为本次保存。同一次保存只处理一次。代次不同则重新读取 `active-owner`，不按回包抵达顺序覆盖选择 |
| 本页保存失败，等待期间收到该会话的变更通知 | 读取 `active-owner`。其他窗口已更改选择时，显示最新列表和跨窗口提示，不能用失败请求中的旧列表覆盖它 |
| 新会话 | 普通消息、图片消息和创建会话的 Skill 命令都以提交时的完整草稿选择作为 `initialWorkspaces`。提交后至绑定完成期间，禁止修改该草稿的工作区。创建失败后恢复编辑 |

Files 请求始终携带实际目录，缓存键加入该目录。收到新代次后重新读取所有内容，仍在选择中的目录保留展开状态和已显示的预览，读取完成后替换。

**完成标准**：[前端交互用例](frontend-use-cases.md)全部可在真实浏览器中完成。

## 7. 兼容、迁移和回滚

| 变化 | 影响与处理 |
| --- | --- |
| 从仓库子目录启动 | 工作目录从仓库根变为该子目录。原会话仍记录在仓库根下，在子目录使用 `--continue` 不会找到它们，需回到仓库根启动。写入发布说明 |
| 移出工作区后继续在原目录执行的会话 | 修改原目录中的文件改为按工作区外处理，Ask for approval 下会询问。00 第 2.2 节已确认 |
| 从子目录使用 Skill | Skill 的默认输出目录 `.ohbaby/skill-output` 随工作目录建在子目录下，不再建在仓库根 |
| 旧会话 | 附加列表读作空，主目录不变。不推测历史选择 |
| 旧页面 | 单目录 Move 和不带 `workspace` 的 Files 请求继续可用 |
| 数据库降级 | 迁移后，旧版程序按现有规则拒绝打开数据库。回滚时使用仍包含 `037` 的版本，只撤回功能代码，新列保留即可 |

因为旧版 daemon 无法使用迁移后的数据库，页面不需要额外的能力标记。

## 8. 风险

| 风险 | 控制 |
| --- | --- |
| 撤权后仍按旧列表放行 | 每次检查都读取会话记录，不缓存。用移除 B 时等待文件锁的写入验证 |
| 多个写入入口漏写新列 | 一张表驱动的测试覆盖五个入口 |
| 取消折叠后丢失项目配置 | D3，以及从子目录启动的 MCP 和 Skills 回归 |
| 计划与提交之间会话状态变化 | 在写事务内重新计算，不符时重新计划 |
| 中间层丢失目录字段 | 普通消息、图片消息、JSON-RPC 和 Skill 命令各有一条从入口到会话记录的测试 |
| 两个页面都在收到对方的通知前提交 | 后端按会话串行保存，以最后一次成功提交的完整选择为准，各页面同步到同一结果。推送无法撤回已发出的请求，后提交的列表可能重新包含刚移除的目录。本轮沿用现有写入规则，不增加版本检查 |

## 9. 不在本轮

- TUI 的多目录选择界面。普通 TUI 仍使用启动目录作为主目录，会话规则和工具行为与 serve 一致。
- SSH 与跨设备目标、按目录设置只读权限、保存常用目录组合。
- App 的系统文件夹选择窗口。
- 按目录集合建立实例、实例池或空闲回收。
- 附加目录的指令文件、MCP、Skills 和环境变量。
