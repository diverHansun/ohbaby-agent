# Improve 09 · 现状与缺口

基线为 2026-12-22 的 `main` 提交 `2f1f40d5`。下文路径中 Agent、Server、SDK、CLI 分别指 `packages/ohbaby-{agent,server,sdk,cli}/src/`，Web 指 `apps/ohbaby-web/src/`。[06 至 08 联验](../../2026-12-22-exec-parallel-delivery.md#本轮验收记录)已用受控绑定验证工具和 SSH。以下描述实施前的缺口，当前结果见 [04](./04-test-and-acceptance.md)。

## 现有链路

已有会话在工作区弹窗中保存选择，Server 解析目录、处理队列交接，再写入会话。草稿在首次提交时带入选择。Files 根据当前目录范围读取本机文件。普通 TUI 直接创建本机宿主。这些入口曾经都可以假设一条路径只指向本机，现在同一条 `/srv/app` 可能同时出现在 Mac 和树莓派上。

| 目标 | 代码现状 | 缺口及对应批次 |
| --- | --- | --- |
| 会话可恢复相同的工作区编号和授权 | Agent `services/session/database-store.ts:122,239,335` 分列保存主路径和附加路径。`copy-history.ts:308` 单独复制字段。`adapters/ui-runtime/session-workspaces.ts:87` 读取根会话后统一填 `local` | **A** 仅有路径，无法区分同名目录。普通保存、复制和重新加载都可能丢失目标与断开记录 |
| 旧客户端不改变 SSH 会话授权 | SDK `contract/global-sessions.ts:204` 使用字符串。Server `protocols/global-sessions.ts:110` 和 Agent `services/session/workspace-selection.ts:70` 保留按路径移动或清空的旧操作。后者在 `:123` 将默认目录解释为无工作区 | **A、C** 旧客户端用纯路径回写 SSH 会话可能清空授权或把目标解释为本机 |
| 系统别名可直接选，手动连接能在下次使用 | Agent [`listTargets`](../../../../packages/ohbaby-agent/src/execution/ssh/target.ts#L25) 读取显式别名，`SshTarget` 支持主机、账号和端口。Server [通用设置接口](../../../../packages/ohbaby-server/src/protocols/web/routes/global-settings.ts#L54)只检查服务令牌 | **B** 从宿主用户配置读取手动连接，合并两种候选。读写列表和登录测试复用本机管理权限，避免通过通用设置向附加客户端暴露连接信息 |
| 新设备能核对指纹，只有密码也能登录 | Agent [`openssh.ts`](../../../../packages/ohbaby-agent/src/execution/ssh/openssh.ts#L15) 只做严格、非交互登录。[校验失败](../../../../packages/ohbaby-agent/src/execution/ssh/openssh.ts#L204)和指纹缺失都可能报 `UNVERIFIED` | **B、C** 需要区分可核对的陌生公钥、无法核实、已知身份变化和确实需要密码。单看退出码 255 或 `UNVERIFIED` 无法决定弹哪张卡片 |
| 只有管理入口能新增绑定 | Server `runtime/daemon/server.ts:849` 的目录浏览检查认证及监听地址。`app/static-assets.ts:101–106` 给 Web 下发的服务令牌也用于附加连接。修改会话另走 `:1239`。普通与技能首发分别经过 `protocols/web/routes/prompts.ts` 和 `coordination/prompt-backend.ts:306`。另有 `protocols/jsonrpc/rpc-route.ts` | **B、C** 共用令牌和客户端自报的类型都无法区分管理入口。登录成功本身也无法证明用户选了哪个目录 |
| 离线仍能打开和整理会话 | Server `coordination/session-workspace-move.ts:69` 将列表逐项交给本机目录解析。`runtime/daemon/server.ts:1139` 与 Agent `services/session/archive.ts:69` 在还原归档时检查目录，可能清空失效选择 | **A、B** 直接沿用会把离线误判为授权丢失。每次重排都重连也会阻塞本机操作 |
| 主工作区决定默认目标，宿主安排队列 | Agent `adapters/ui-inprocess.ts:2268` 校验首发目录与当前宿主目录一致。`services/session/workspace-move.ts:62–129` 比较本机路径。Server `runtime/instance-store.ts:26`、`runtime/daemon/main.ts:192` 按目录加载实例和重启后的排队消息。`runtime/daemon/server.ts:1046,1311` 的 `active-owner` 和请求分发都用本机路径定位 | **C** 远端目录不能交给本机路径解析。工作区切换、队列恢复和本机实例创建若各自判断，会选错实例或误判队列不可恢复 |
| 宿主配置和远端目录分开 | Agent `adapters/ui-persistent.ts:890–913,1068` 在启动时固定队列键，交接也用这个键。`adapters/ui-runtime/composition.ts:405` 缺少显式配置范围时回落到工作目录。`config/session-scope.ts:12` 已让默认实例只读全局配置。`adapters/ui-inprocess.ts:3519` 另有项目发现逻辑 | **C** 进程内 TUI 切主后可能仍向启动目录排队。宿主还可能加载同名本机仓库的配置 |
| 同名的本机目录不影响 SSH 会话 | Agent [`global-query.ts`](../../../../packages/ohbaby-agent/src/services/session/global-query.ts#L127) 根据本机隐藏项目过滤会话。Server [`server.ts`](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts#L663) 检查本机目录是否存在，[查询会话归属](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts#L1051)时也会检查。[会话终端](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts#L1021)直接在宿主创建进程 | **A、C** 先区分设备，再判断本机目录是否隐藏、存在或可以打开终端 |
| 选择、预览和退出各自正确 | Web `runtime/index.ts:409,617` 使用 `openFolder` 及首发草稿。`ui/workspace/WorkspacesDialog.tsx:112` 以路径去重。Server `files/file-browser.ts` 直接使用本机文件系统。`files/generation.ts:86` 串行提交工作区变化。CLI `cli/commands/terminal.ts:93,151` 负责进程内启动和退出 | **B、D** 远端目录不能走本机打开路径。网络查询若放进提交过程，其他文件请求也会等待。迟到预览可能出现在另一设备上。TUI 已有宿主生命周期，仍缺工作区管理入口 |
| 选目录和侧栏不会混淆设备 | Web [目录选择器](../../../../apps/ohbaby-web/src/ui/workspace/directory-picker/DirectoryPickerDialog.tsx#L99)会在加载失败时回到本机根目录。[侧栏](../../../../apps/ohbaby-web/src/store/sidebar-groups.ts#L121)按路径分组 | **C、D** 远端直接显示首次查询结果，失败留在原设备。侧栏分组要区分设备，置顶会话也需要设备名 |

## 首版可以省去什么

本机会话沿用现有目录选择与 Bash 后台任务逻辑。SSH 会话只需要一个已核实的设备身份和该设备上的目录列表。无需管理同一会话内多台设备的连接状态，也无需为跨设备切主目录搬迁队列。[首次发送成功后固定设备](./00-discussion.md#本轮边界)，即使清空目录也要保留设备身份。

[宿主装配](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts#L1322)目前只传 `bindWorkspaces`。[运行管理器](../../../../packages/ohbaby-agent/src/runtime/run-manager/manager.ts#L525)已能接收 `bindTargets`，固定本轮的默认编号并在调用时查询最新目录授权。09 可以沿用这个接口。

## 现有测试覆盖到哪里

[本机多工作区验收](../../../problem-lists/2026-12-18-session-multi-workspace/improve-1/05-implementation-acceptance.md)是回归基线。Web 的 `runtime/draft-workspaces.integration.test.ts`、Server 的 `app/session-files.integration.test.ts` 与 Agent 的 `adapters/session-project-move.integration.test.ts` 分别覆盖草稿、文件和移动。它们未覆盖真实 SSH 身份、多个远端主目录共用默认实例和按会话撤权。

最容易产生重复逻辑的是让每个界面自行拼装设备身份，或让每个实例再养一条 SSH 连接。按[宿主调用流程](../../../ohbaby-exec/client/host-integration.md#1-一次调用怎么选工作区)和[已有连接归属](../../../ssh/architecture.md)复用两端能力，09 补上登录交互、会话选择、授权变化和可见结果。
