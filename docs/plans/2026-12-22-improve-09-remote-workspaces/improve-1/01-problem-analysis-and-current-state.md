# Improve 09 · 现状与缺口

基线为 2026-12-22 的 `temp/remote-execution` 分支 `f0db99f2`。下文路径中 Agent、Server、SDK、CLI 分别指 `packages/ohbaby-{agent,server,sdk,cli}/src/`，Web 指 `apps/ohbaby-web/src/`。06 至 08 的规划不计作已通过的集成测试。

## 现有链路

已有会话在工作区弹窗中保存选择，Server 解析目录、处理队列交接，再写入会话。草稿在首次提交时带入选择。Files 根据当前目录范围读取本机文件。普通 TUI 直接创建本机宿主。这些入口曾经都可以假设一条路径只指向本机，现在同一条 `/srv/app` 可能同时出现在 Mac 和树莓派上。

| 目标 | 代码现状 | 缺口及对应批次 |
| --- | --- | --- |
| 会话可恢复相同的工作区编号和授权 | Agent `services/session/database-store.ts:122,239,335` 分列保存主路径和附加路径。`copy-history.ts:308` 单独复制字段。`adapters/ui-runtime/session-workspaces.ts:87` 读取根会话后统一填 `local` | **A** 仅有路径，无法区分同名目录。普通保存、复制和重新加载都可能丢失目标与断开记录 |
| 旧客户端不改变混合授权 | SDK `contract/global-sessions.ts:204` 使用字符串。Server `protocols/global-sessions.ts:110` 和 Agent `services/session/workspace-selection.ts:70` 保留按路径移动或清空的旧操作。后者在 `:123` 将默认目录解释为无工作区 | **A、C** 旧客户端看不到远端项，全量回写可能清空或重解释绑定 |
| 只有管理入口能新增绑定 | Server `runtime/daemon/server.ts:849` 的目录浏览检查认证及监听地址。`app/static-assets.ts:101–106` 给 Web 下发的服务令牌也用于附加连接。修改会话另走 `:1239`。普通与技能首发分别经过 `protocols/web/routes/prompts.ts` 和 `coordination/prompt-backend.ts:306`。另有 `protocols/jsonrpc/rpc-route.ts` | **B、C** 共用令牌和客户端自报的类型都无法区分管理入口。登录成功本身也无法证明用户选了哪个目录 |
| 离线仍能打开和整理会话 | Server `coordination/session-workspace-move.ts:69` 将列表逐项交给本机目录解析。`runtime/daemon/server.ts:1139` 与 Agent `services/session/archive.ts:69` 在还原归档时检查目录，可能清空失效选择 | **A、B** 直接沿用会把离线误判为授权丢失。每次重排都重连也会阻塞本机操作 |
| 主工作区决定默认目标，宿主安排队列 | Agent `adapters/ui-inprocess.ts:2268` 校验首发目录与当前宿主目录一致。`services/session/workspace-move.ts:62–129` 比较本机路径。Server `runtime/instance-store.ts:26`、`runtime/daemon/main.ts:192` 按目录加载实例和重启后的排队消息。`runtime/daemon/server.ts:1046,1311` 的 `active-owner` 和请求分发都用本机路径定位 | **C** 远端目录不能交给本机路径解析。工作区切换、队列恢复和本机实例创建若各自判断，会选错实例或误判队列不可恢复 |
| 宿主配置和远端目录分开 | Agent `adapters/ui-persistent.ts:890–913,1068` 在启动时固定队列键，交接也用这个键。`adapters/ui-runtime/composition.ts:405` 缺少显式配置范围时回落到工作目录。`config/session-scope.ts:12` 已让默认实例只读全局配置。`adapters/ui-inprocess.ts:3519` 另有项目发现逻辑 | **C** 进程内 TUI 切主后可能仍向启动目录排队。宿主还可能加载同名本机仓库的配置 |
| 选择、预览和退出各自正确 | Web `runtime/index.ts:409,617` 使用 `openFolder` 及首发草稿。`ui/workspace/WorkspacesDialog.tsx:112` 以路径去重。Server `files/file-browser.ts` 直接使用本机文件系统。`files/generation.ts:86` 串行提交工作区变化。CLI `cli/commands/terminal.ts:93,151` 负责进程内启动和退出 | **B、D** 远端目录不能走本机打开路径。网络查询若放进提交过程，其他文件请求也会等待。迟到预览可能出现在另一设备上。TUI 已有宿主生命周期，仍缺工作区管理入口 |

## 现有测试覆盖到哪里

[本机多工作区验收](../../../problem-lists/2026-12-18-session-multi-workspace/improve-1/05-implementation-acceptance.md)是回归基线。Web 的 `runtime/draft-workspaces.integration.test.ts`、Server 的 `app/session-files.integration.test.ts` 与 Agent 的 `adapters/session-project-move.integration.test.ts` 分别覆盖草稿、文件和移动。它们未覆盖真实 SSH 身份、多个远端主目录共用默认实例和按会话撤权。

最容易产生重复逻辑的是让每个界面自行拼装设备身份，或让每个实例再养一条 SSH 连接。按[宿主调用流程](../../../ohbaby-exec/client/host-integration.md#1-一次调用怎么选工作区)和[已有连接归属](../../../ssh/architecture.md)复用两端能力，09 只接会话选择、授权变化和可见结果。
