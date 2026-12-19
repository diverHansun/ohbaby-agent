# ohbaby serve 如何运行多工作区会话

阶段 3 后端设计补充，基于 `5ca1e43d` 的源码和现有测试。下文分别说明当前行为和拟实施的改动。工作区授权见[讨论结论](00-discussion.md)。

**一个会话的每一轮只由一个实例执行。** 设会话甲在 A 运行，附加目录为 B、C。甲在 B 搜索、到 C 跑测试时，仍由 A 调度工具、处理审批、跟踪任务和发送事件。仅因加入或访问 B、C 而创建的后端实例数应为零。

同一个 daemon 可以服务多个主工作区。同以 A 为主的会话甲、乙复用 A 的实例，但各自保存目录授权。若会话丙已经在 B 运行，甲访问 B 既不调用丙的实例，也不借用丙的权限。甲移除 B 后，丙不受影响。

## 1. 当前实例在什么时候创建

| 入口 | 现有行为 |
| --- | --- |
| 启动 `ohbaby serve` | [main.ts](../../../../packages/ohbaby-server/src/runtime/daemon/main.ts) 复用用户级 daemon。首次启动创建初始目录的持久化后端，HTTP 服务启动时把已有后端和应用放入实例表。再次启动复用监听端口，登记目录并返回带目录提示的地址 |
| 列举、选择、登记目录 | [server.ts](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts) 直接处理目录选择、`/v1/scopes`、`/v1/scopes/open` 等全局请求。登记会更新工作区列表，查询 `loaded` 只读实例表 |
| 建立工作区连接 | `dispatchWorkspaceRequest` 根据 `x-ohbaby-directory` 解析目录，查找或按需加载实例。客户端注册、RPC、实例事件流和会话 Files 请求都可能触发加载 |
| 改变会话归属 | [Move](../../../../packages/ohbaby-server/src/coordination/session-workspace-move.ts) 无需移交排队消息时直接写入。有消息需要移交时，先取得目标实例，由它同时接管消息并写入会话绑定 |
| 查询运行归属 | `active-owner` 只查已加载的当前目录及待切换目录。Web [按运行归属选连接](../../../../apps/ohbaby-web/src/runtime/index.ts)，有运行中的轮次就连其所在目录，否则连下一轮目录 |
| 停服 | [InstanceStore](../../../../packages/ohbaby-server/src/runtime/instance-store.ts) 停止接收新加载，等待创建中的实例并统一释放。初始后端由外层运行时负责释放。断开客户端、隐藏目录或移出会话均不逐个销毁实例 |

实例是同一进程内的持久化后端与 HTTP 应用，使用共享数据库。各实例有自己的运行状态、事件订阅和消息队列归属。[持久化后端](../../../../packages/ohbaby-agent/src/adapters/ui-persistent.ts) 还会执行恢复流程。应避免为一次文件访问创建整套后端。

## 2. 保留实例表，分开处理三种目录

| 需要回答的问题 | A 主、B 附加，在 B 执行测试 |
| --- | --- |
| 谁处理会话请求和队列 | A。请求头、实例键和本轮消息归属仍是 A |
| 本次调用落在哪里 | B。文件工具使用实际路径，Bash 使用本次调用的 `cwd` |
| 哪些目录提供工作区授权 | 当前根会话已选的 A、B。始终按操作的实际目标复核 |

保留 `InstanceStore` 的单目录键、同目录并发创建合并、失败后可重试和统一关闭。无需按会话 ID 或目录组合建实例，也不增加实例池、引用计数或空闲回收。目录集合只随根会话保存。普通 TUI 复用相同的会话与执行规则，继续在进程内调用。

### 2.1 启动和请求使用相同的目录身份

- [启动目录](../../../../packages/ohbaby-server/src/runtime/daemon/scope.ts)和[请求目录](../../../../packages/ohbaby-server/src/runtime/workspace-scope.ts)现有逻辑都会向上找 Git 根。将初始实例、复用服务返回的目录提示、目录注册、请求头、Move 和恢复队列统一到用户选择的真实绝对目录。保留目录类型和可访问性检查，软链接别名归一。
- 同一仓库的两个不同子目录各自可以成为主目录。只在它们分别承担会话运行时按需加载。保持用户级 PID 和状态文件位置不变，旧版项目级服务探测仍需查原 Git 根下的旧状态文件。
- 保持[已知会话目录查询](../../../../packages/ohbaby-agent/src/services/session/database-store.ts)只列当前和待切换的运行目录。附加目录不自动加入全局工作区登记表，也不参与实例预加载。

### 2.2 更新会话，保持连接

1. 为新草稿选择 B 只使用目录浏览能力，保留 A 的草稿连接。首条消息提交完整选择。禁止把每个附加目录都走一遍打开主目录、注册客户端和订阅事件的流程。
2. 已有会话沿用全局 `POST /v1/sessions/:sessionId/workspace`。扩展[请求解析](../../../../packages/ohbaby-server/src/protocols/global-sessions.ts)，旧请求按[讨论结论第 2.2 节](00-discussion.md)的 Move 规则补齐，完整请求明确包含附加目录列表。**主目录不变时只写会话选择，不调用目标实例加载或消息移交。**
3. 多个页面打开同一会话时，共用同一个 daemon 和该会话的主工作区实例。沿用 [FileGenerationRegistry](../../../../packages/ohbaby-server/src/files/generation.ts) 按会话串行提交。写入成功后立即通过现有事件流向所有相关页面推送完整选择和新的文件代次，包括发起保存的页面。失败保留旧状态。页面重连时从 `active-owner` 读取最新选择。文件代次用于丢弃旧的 Files 结果、识别同一次保存的通知和回包，授权以会话记录为准。
4. [RunManager](../../../../packages/ohbaby-agent/src/runtime/run-manager/manager.ts) 组装本轮环境时，按根会话取得最新 `workspaces()`。复用本机文件、搜索和进程能力。不要把目录列表写入共享的 `localExecution` 或实例级配置，也不能把开轮时的列表固定到整轮结束。

### 2.3 在 B 看文件、执行命令

- **Files**。请求头继续指向当前连接的实例。扩展 [Files 协议](../../../../packages/ohbaby-sdk/src/contract/files.ts)，在 `root=workspace` 下允许选择已绑定的目录，缺省取主目录。`root=session` 仍指向会话临时目录。[路由](../../../../packages/ohbaby-server/src/protocols/web/routes/files.ts)从根会话获取有效集合并验证所选根，沿用相对路径检查。目录选择值本身不授予权限。
- **文件监听和缓存**。目录列表、预览、打开、订阅和变更事件都应携带实际工作区身份。[监听键](../../../../packages/ohbaby-server/src/files/file-watch-manager.ts)和[客户端缓存键](../../../../apps/ohbaby-web/src/ui/side-panel/files/file-paths.ts)要能区分 A 和 B 中同名的 `src/index.ts`。移除 B 后撤销旧监听、丢弃旧请求结果，无需另建 B 的事件连接。
- **命令和任务**。Bash 在 B 启动进程，[任务记录](../../../../packages/ohbaby-agent/src/shell-jobs/registry.ts)分别保存归属 `workspaceKey=A` 和执行目录 `cwd=B`。核对 [Bash 缺少 owner 时的回退](../../../../packages/ohbaby-agent/src/tools/bash.ts)，不能从本次 `cwd` 推断运行归属，否则[清理检查](../../../../packages/ohbaby-agent/src/core/tool-scheduler/source-cleanup.ts)可能找不到任务。移除 B 后仍能在原会话查看、停止已启动的任务。
- **终端**。保留全局会话终端入口。新终端按会话下一轮目标启动，浏览 B 或在 B 执行一次命令不改变默认目录。已运行的终端保持原状。

## 3. 切换主目录和重启

**A 正在等待审批，用户把 B 设为主。** 当前轮次和审批仍归 A，原操作按最新授权复核。若 B 需要接收排队消息，允许提前加载 B，继续由[目标后端](../../../../packages/ohbaby-agent/src/adapters/ui-persistent.ts)在队列交接事务中写入完整选择。没有待移交消息时，等到首次需要 B 的实例请求再加载。交接失败不改变原选择及消息归属。

新旧实例可以同时存在，但同一轮只执行一次。新消息按下一轮目标路由。保留原有运行归属查询和 Side Chat 的审批、停止路径。旧实例也可能服务其他会话，不能在 A 降为附加目录时将它关闭。

**进程重启。** 初始后端先恢复共享状态，按[消息存储](../../../../packages/ohbaby-agent/src/runtime/prompt-scheduler/database-store.ts)现有规则处理失去进程所有者的消息。未开始的消息进入 `retained`，已启动但未完成的消息进入 `interrupted`，不自动重发。仅对恢复后实际仍需处理的 `queued` 所属目录按需加载。附加 B 不参与队列枚举。B 失效只影响对 B 的访问，不能让 A 的整条队列失败或把命令改在 A 执行。

## 4. 建议实施顺序

1. 先统一启动与请求的实际目录解析，验证子目录路由、软链接去重、旧服务探测和重启恢复。
2. 完成会话存储与完整更新接口，先验证只改附加列表，再验证换主目录和队列交接。两种写入路径都要保存相同的工作区字段。
3. 在此基础上并行接入工具执行和 Files。前者验证授权、审批、后台任务归属，后者验证客户端请求、文件监听和旧结果失效。最后合并验证跨实例切换和重启。

## 5. 如何验证

以初始实例 A 为基线，同时记录后端工厂调用、会话归属和实际文件变化。仅查看全局目录列表无法判断是否已创建实例。

本次用临时目录、真实 HTTP 路由和替身后端验证了当前行为。浏览 B 并调用 `/v1/scopes/open` 登记 `B/pkg` 后，后端工厂调用 0 次，返回 `loaded: false`，目录却已折叠为 Git 根 B。随后并发向 B、`B/pkg`、B 注册客户端，只创建了一个 B 后端。停服时该后端释放一次。改造后这三个显式连接应使用两个不同的目录实例，附加目录访问仍应保持零新增。

| 场景 | 预期 |
| --- | --- |
| 甲、乙同属 A，仅甲添加 B、C，随后浏览、搜索、编辑、执行和移除 | B、C 的后端工厂调用均为 0，无新增 B、C 连接。甲能修改目标文件，乙不继承授权 |
| B 已被另一个会话加载 | 甲访问 B 的工具及审批仍由 A 处理。甲移除 B 不关闭丙的实例 |
| 同一 Git 仓库的两个子目录分别作为主目录 | 两个实际路径分别路由，同一目录的别名和并发请求仍复用一个实例。冷启动、复用已有服务和重启结果一致 |
| A 正在运行，切主目录到 B | 分别验证无队列、有队列和交接失败。审批发回 A，排队消息不丢失、不重复。切换失败时仍可用 A |
| A 和 B 有同名文件，移除 B 时预览仍在返回 | 不串文件、不再收到旧监听结果，A 的事件连接可继续使用 |
| 在 B 启动后台任务后移除 B，再重启 daemon | 任务归属仍可追踪，清理与消息恢复不依赖 B 实例。崩溃后的保留消息须显式重发 |

**当前基线**。本次运行了 [实例表](../../../../packages/ohbaby-server/src/runtime/instance-store.unit.test.ts)、[启动目录](../../../../packages/ohbaby-server/src/runtime/daemon/scope.unit.test.ts)、[全局路由](../../../../packages/ohbaby-server/src/runtime/daemon/global-server.integration.test.ts)、[真实服务进程](../../../../packages/ohbaby-server/src/runtime/daemon/global-single-serve.integration.test.ts)、[Move](../../../../packages/ohbaby-server/src/coordination/session-workspace-move.unit.test.ts) 和[会话绑定](../../../../packages/ohbaby-agent/src/services/session/project-binding.integration.test.ts)六组测试，共 56 项通过。前两组仍有断言要求子目录合并到 Git 根，实施 2.3 时需改为保留实际子目录，并保留软链接去重和旧服务探测检查。上表是新行为的验收目标。
