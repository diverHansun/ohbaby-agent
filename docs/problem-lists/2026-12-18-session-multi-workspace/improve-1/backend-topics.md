# 后端设计议题 · 从选择目录到执行工具

已确定的规则见 [00](00-discussion.md)。本文记录后端接入位置和仍需验证的行为。设 A 为 `ohbaby-agent`，B 为 `deepseek-harness`，C 为 `pi`。

## 1. 会话数据模型（已确认方案 A）

沿用 `workspaceDirectory` 表示主工作区，新增 `additionalWorkspaceDirectories` 保存附加目录。执行目录字段保持原义。详见[后端讨论结论](00-discussion.md)第 04 节。

## 2. 工作区生命周期

### 2.1 什么时候保存选择（已确认）

新会话随首条消息保存，已有会话确认后整体更新。复用空会话时也要比较工作区选择。详见[讨论结论](00-discussion.md)第 05 节。

### 2.2 切换、移除主目录与 Session Move（已定）

完整更新直接采用最终集合。旧版 [Move 请求](../../../../packages/ohbaby-server/src/protocols/global-sessions.ts)只提供一个目标，按[讨论结论](00-discussion.md)第 05 节补齐。两种请求共用同一条写入路径，沿用仅活跃根会话可改的限制。

重点核对两个已有机制。

- [队列交接](../../../../packages/ohbaby-agent/src/services/session/project-binding.integration.test.ts)已有覆盖。A 运行中改到 B，排队消息转到 B。若下一轮前移出全部工作区且 A 可用，消息交回 A，工作区授权仍为空。
- [Files 请求有效性](../../../../packages/ohbaby-server/src/files/generation.ts)目前随 Move 更新。只移除附加目录 B 时也要让旧范围内的在途结果失效，避免移除后继续展示 B 的目录列表。

### 2.3 选择仓库子目录时的授权范围（已确认）

工作区以用户选择的实际目录为准。保留 Git 项目识别能力，分开处理项目身份、工作区路径和执行目录。详见[讨论结论第 05 节](00-discussion.md)。

| 接入位置 | 当前行为与改造要求 |
| --- | --- |
| [serve 目录解析](../../../../packages/ohbaby-server/src/runtime/workspace-scope.ts)与[实例路由](../../../../packages/ohbaby-server/src/runtime/instance-store.ts) | 当前会将 Git 子目录提升到仓库根。保留绝对路径、真实路径、目录类型和可访问性检查。打开、列举、连接、Move 和队列交接都以选定主目录区分会话路由。仅添加附加目录不加载另一个运行实例 |
| [普通 TUI 与持久化后端](../../../../packages/ohbaby-agent/src/adapters/ui-persistent.ts) | 未显式指定目录时，启动路径可能被替换为项目根。复用显式目录已有的处理方式，保留启动时选中的目录和项目标识。恢复候选按实际目录匹配 |
| [Session 创建、查询与回写](../../../../packages/ohbaby-agent/src/services/session/manager.ts) | 检查 `createSessionRecord`、`findReusableEmptyPrimary`、`listByWorkingDirectory` 和 `recordWorkingDirectory`。切换到同仓库另一子目录后，下一轮回写不能再把它改回 Git 根 |
| [项目识别](../../../../packages/ohbaby-agent/src/project/project-manager.ts)与[项目环境](../../../../packages/ohbaby-agent/src/utils/project-env.ts) | 保留已有 Git 根发现逻辑。不能把查找配置得到的目录传给 Sandbox 作为额外授权 |

用同一仓库的两个子目录做回归。先在服务端包启动，再添加 SDK 包，切换 SDK 为主并重启。普通 TUI 和 serve 都应恢复 SDK 为默认目录，写入仓库根仍按工作区外处理。另测父子目录重叠、符号链接指向外部、目录失效后移除。

## 3. 如何接入运行中的会话

**serve 复用主工作区实例。** 例如 A 的会话在 B 运行测试，命令目录为 B，实例、审批、消息队列和后台任务归属仍在 A。见 [serve 实例管理](serve-instance-management.md)。

按[讨论结论第 06 节](00-discussion.md)区分两个时机。工具立即按当前授权检查，[环境提醒](../../../../packages/ohbaby-agent/src/services/reminder/environment.ts)在下次模型请求时更新。模型应能区分本轮默认目录与最新的主工作区。见[工作区提示示例](agent-workspace-targets.md)。用一次运行中移除 B 的操作验证，即使模型仍持有旧目录列表，等待文件锁的写入也要重新判断。

[Fork 复制历史](../../../../packages/ohbaby-agent/src/services/session/copy-history.ts)时一并复制当前目录选择。回归时从旧消息分叉，确认切点之后已移除的目录不会恢复。

## 4. 工具、权限和文件恢复如何共享目录

- 由根会话提供当前选择。普通 TUI 在进程内读取，serve 通过服务端读写同一份会话数据。共享 A 的其他会话不能从进程全局状态拿到 B。
- [执行环境](../../../../packages/ohbaby-agent/src/execution/types.ts)已有 `workspaces()`。[Sandbox](../../../../packages/ohbaby-agent/src/sandbox/facts.ts) 收到显式列表时会替换原工作区根。选中 A 和 B 时应传入两者，每项包含 `fsId` 和路径。只传 B 会漏掉 A。无工作区时另行验证会话临时目录。
- 文件、目录和搜索工具复用已有路径参数。省略搜索目录时仍从本轮默认目录开始。访问 B 可以直接使用绝对路径，不给每个工具再加一套工作区编号。
- [Bash](../../../../packages/ohbaby-agent/src/tools/bash.ts) 增加可选的 `cwd`，只对本次调用生效。在资源规划前确定实际目录，审批、启动和后台任务沿用同一目标。指定目录不增加授权，目录不可用时明确报错。验证在 B 运行测试后，下一条未指定目录的命令仍在 A 执行。
- [Rewind](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts) 的 `rewindFileAccess` 当前只与一个 `workdir` 比较。验证 B 仍在列表时可以恢复，移除 B 后按剩余授权重新判断。

## 5. 指令文件与 MCP（已定）

[指令提醒](../../../../packages/ohbaby-agent/src/services/instructions/reminder.ts)继续向[加载器](../../../../packages/ohbaby-agent/src/services/instructions/loader.ts)传一个项目目录，取本轮主工作区的实际路径。主目录是 Git 子目录时，不向上补读仓库根。保留全局来源、内容去重、长度限制和快照更新规则。附加目录不参与自动加载，不新增阅读提示或首次访问检查。

[Web 设置](../../../../packages/ohbaby-server/src/protocols/web/routes/global-settings.ts)管理全局 MCP。[配置加载器](../../../../packages/ohbaby-agent/src/config/mcp/loaders.ts)仍支持项目配置覆盖同名全局服务，[运行时](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts)按会话配置范围选择 MCP。本轮保留这项已有兼容行为。附加目录不参与配置合并，不为它创建 MCP 管理器，也不自动加载其插件、Skills 或环境变量。

用 A 主、B 附加验证。A 和 B 各放一份内容不同的指令，在 B 执行 Bash 后，自动注入的项目指令仍只来自 A，MCP 工具列表不变。将 B 设为主后，下一轮由 B 的指令替换 A 的项目指令。B 没有指令文件时，A 的旧指令也应失效。

## 6. Web 前端需要的接口

交互规则见 [Web 交互设计](../../../ohbaby-web/2026-12-19-session-multi-workspace/README.md)。以下为四项要求，字段和实现见 [02 第 3.3 节](02-optimization-plan-and-change-scope.md)。

| 需要的能力 | 当前情况 | 要求 |
| --- | --- | --- |
| 首条消息携带目录选择 | [`SubmitPromptOptions`](../../../../packages/ohbaby-sdk/src/contract/client.ts) 和 [`UiSlashCommandInvocation`](../../../../packages/ohbaby-sdk/src/slash-command/types.ts) 都没有目录字段 | 普通消息和会创建会话的 Skill 命令都能携带主目录和完整的附加目录列表。校验失败时不创建会话，按 2.1 的规则复用或新建会话 |
| 返回目录选择及可用状态 | [`UiSession`](../../../../packages/ohbaby-sdk/src/contract/snapshot.ts) 和 [`UiGlobalSession`](../../../../packages/ohbaby-sdk/src/contract/global-sessions.ts) 只有主目录，没有附加目录和可用状态 | 打开会话时返回完整选择，并标明每个目录是否可用。附加目录不在全局工作区登记表中，前端无法自行判断 |
| 保存失败时指出目录 | [`WorkspaceScopeError`](../../../../packages/ohbaby-server/src/runtime/workspace-scope.ts) 只有错误码和通用说明，不含目录 | 完整更新和首条消息校验失败时，返回出错的具体目录和原因 |
| 通知其他页面 | [`moveSessionWorkspace`](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts) 将更新后的会话返回给发起请求的页面。其他页面会收到现有的 `files.scope-changed` 事件，但其中只有主目录，且只由 Files 面板处理 | 保存成功后，向所有打开该会话的页面发送最新的完整选择。沿用 [serve 实例管理第 2.2 节](serve-instance-management.md)确定的现有事件流，不新增通道 |

回归时用两个页面打开同一会话。一个页面移除 B 后，另一个页面收到通知就应刷新，不能再提交旧列表。两个请求都已发出时，按 [02 第 8 节](02-optimization-plan-and-change-scope.md)处理。另测 B 在发送首条消息前被删除，普通消息和 Skill 命令都应指出 B，且不留下空会话。

## 源码参考

Pi、Kimi Code 和 Codex 的提示、命令目录及跨设备选择对照见[工作区提示与工具目标第 4 节](agent-workspace-targets.md)。

- Codex 本地源码 `codex-rs/app-server-protocol/src/protocol/v2/thread.rs` 在实验接口中分别传递 `cwd` 和 `runtime_workspace_roots`。`core/src/config/mod.rs` 对显式目录列表采用整体替换。截图能说明用户可选多个目录，无法据此推断移除主目录的后端规则。
- Kimi Code 的 `packages/agent-core-v2/src/session/workspaceContext/workspacePaths.ts` 用一个工作目录解析相对路径，用主目录和附加目录共同判断路径归属。ohbaby 的工作区外读取仍遵循自身 Permission 规则。
