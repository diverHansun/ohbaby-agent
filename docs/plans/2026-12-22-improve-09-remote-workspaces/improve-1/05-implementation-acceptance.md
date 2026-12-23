# Improve 09 · SSH 工作区实施验收

## 5.1 范围和结论

2026-12-23 在 macOS ARM64 上复核。基线为 `main@2f1f40d5`，09 的后端与 Web 分别为 `b962bb50`、`0e499250`。同时核查基线中 SSH、Exec 客户端和 Rust 的交接。依据为[会话规则](./00-discussion.md)、[实施方案](./02-optimization-plan-and-change-scope.md)和[验收用例](./04-test-and-acceptance.md)。

**本轮通过本地合并验收。** 树莓派已完成会话联调。Windows x64 已通过 SSH 部署、复用和命令测试。全量测试仍有一项在合并前就能复现的失败，四平台发行验收尚未完成。

首条消息提交成功后，工作设备固定。用户仍可在同一台设备上添加目录和切换主目录。普通本机会话使用 Bash 调用系统 SSH。远程交互终端、远端文件恢复和多平台发布不在本轮范围内。

## 5.2 实施与验证

| 计划 | 实际结果 | 主要证据 |
| --- | --- | --- |
| 09-A 绑定与持久化 | 保存身份、目录编号和访问版本。列表隔离损坏的 SSH 记录，点名读取损坏记录时仍拒绝访问 | [会话集成测试](../../../../packages/ohbaby-agent/src/services/session/remote-workspace.integration.test.ts) |
| 09-B 目标与授权 | 浏览与工具授权分开。登录、确认、重新核实和撤销均有独立测试 | [宿主选择测试](../../../../packages/ohbaby-agent/src/host/ssh-workspaces.unit.test.ts)、[认证测试](../../../../packages/ohbaby-agent/src/execution/ssh/auth.integration.test.ts) |
| 09-C 首发、重试与队列 | 首条消息入队与绑定在同一事务中完成。旧版本更新被拒绝，另一会话的使用权不受影响 | [HTTP 和 SQLite](../../../../packages/ohbaby-server/src/runtime/daemon/ssh-workspace.e2e.test.ts)、[真实执行器管道](../../../../packages/ohbaby-agent/src/execution/remote/session.e2e.test.ts) |
| 09-D Web | 从设备菜单选树莓派，提交首条消息，断开后刷新，明确恢复并改用另一主目录 | [草稿竞态](../../../../apps/ohbaby-web/src/runtime/ssh-draft.integration.test.ts)、[界面用例](../../../../apps/ohbaby-web/src/ui/ssh/ssh.unit.test.tsx) |

## 5.3 与规划的差异

- 以 09 的单设备规则验收。06 至 08 同时操作本机和远端的底层用例只证明执行环境能区分目标。
- 连接管理凭据按页面签发，重连后可继续选择，刷新后重新核实。沿用现有的分帧协议和包依赖。SDK 增加 SSH 选择、授权和状态字段。Rust 列目录跳过无法用 UTF-8 表达的名称，并返回跳过数量。
- Web 的 SSH 会话暂不开放 Files 和 Terminal。没有用本机同名目录替代。进程内 TUI 新建设备及其与 Web 同时操作同一会话的场景仍缺实机验收。

## 5.4 复审修正

1. 首发等待目录确认、登录或命令清单时，用户可转到另一份草稿。普通消息和技能提交前重新核对原草稿及当前会话，旧响应不能把消息发给新设备或清除新目录。新增 6 个延迟响应场景。
2. 一条残缺的远程绑定曾使全局列表、搜索和目录分组整体失败。现在仅在列举时跳过损坏记录并补齐分页，不删除原记录，不给它授予本机访问权。
3. 服务进程退出时，在原有关闭期限内回收 SSH 池。单独关闭一个嵌入式服务不会终止共享池。见[关停回归](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.unit.test.ts)。
4. 侧栏按设备和目录分组时直接追加行，避免每加入一条会话都复制整个分组。
5. 首条消息已入库，HTTP 回执和绑定通知均未送达时，切回另一个本机目录会丢失原目录下的待确认提示。原文也会回到输入框，用户手动再发就可能建出第二个会话。当前草稿在查清前锁定设备和目录。结果未知时不自动回填旧文字和图片。查到原回执后提供 `Open chat`，由用户决定是否打开。已明确拒绝的请求可以改选，用户仍可另开会话。见[草稿与回执](../../../../apps/ohbaby-web/src/api/daemon/session-recovery.integration.test.ts)和[界面回归](../../../../apps/ohbaby-web/src/ui/App.unit.test.tsx)。
6. 同时漏掉首发回执与会话绑定通知时，页面会反复用旧绑定查回执。现在手动点 `Check submission` 遇到 `SESSION_SCOPE_CHANGED`，会重新连接一次事件流，从服务端取得最新绑定并复查原请求。自动复查失败时保留提示，不循环重连，也不重新发送。

## 5.5 验收证据与限制

### 分支专项测试

- 针对执行环境、会话、SDK、Server 和 Web 运行 100 个测试文件，1,485 项通过、7 项按条件跳过。另用真实 Rust 子进程及宿主 HTTP 测试 58 项通过，Rust 本机 36 项和打包脚本 4 项通过。各轮复跑不累加。
- 使用本次源码交叉编译的 Linux ARM64 GNU 测试程序，在树莓派临时目录跑登录、安装复用和两会话工具联验，3 项通过。该程序的 SHA-256 为 `ce392deb0d2d165b501d2bde2b0b6aae4ced95ccd584a13a8c8d0e7a11547c9c`。正式发行仍需验证 musl 产物。实机用已有密钥，未启用只供一次性账号使用的写入冲突夹具。
- 浏览器连接编译后的 CLI。使用临时配置、真实 OpenSSH、树莓派、隔离目录和本地模型替身。两个目录下的同名文件分别返回 `PI_REMOTE_ACCEPTANCE` 与 `PI_SERVER_API`。切主后的下一轮读到后者。在 1280 × 720 和 375 × 812 两种尺寸下检查界面。窄屏断开后刷新仍显示已断开，手动恢复后才能继续。
- 在本机测试代理上丢弃首条消息的成功回执和绑定通知。修复前，手动检查一直返回 409，刷新页面才能找回。修复后只提交一次，设备和目录在结果未知时锁定。手动检查一次，旧绑定 1 返回 409，重新同步后绑定 3 返回 200，页面显示原会话和树莓派返回的 `PI_SERVER_API`，无须刷新。

### 首次合并后的主分支

`main` 从 `2f1f40d5` 快进至 `8eafa14e`。提交钩子通过，ESLint 报告 0 个错误、305 个警告。默认约 4 GiB 的 Node 堆在本机运行全仓 ESLint 时耗尽，重跑时只对该次提交设置了 `NODE_OPTIONS=--max-old-space-size=10240`。未修改 CI 或关闭规则。

- `pnpm typecheck` 和 `pnpm build` 均通过。主分支重新跑过 Rust 36 项、管道及 HTTP 58 项、打包脚本 4 项和树莓派 3 项，均通过。
- `pnpm exec vitest run --maxWorkers=5 --minWorkers=1 --reporter=dot` 跑了 891 个文件。11,614 项通过，34 项跳过，1 项失败。唯一失败是下方记录的子代理压缩用例。
- 用合并后的 CLI 重启服务，打开合并前创建的 SSH 会话。两个目录和主目录顺序保留，再读返回 `PI_SERVER_API`。新会话默认本机且未选目录。选择树莓派另一目录后，首发返回 `PI_REMOTE_ACCEPTANCE`。断开新会话，原会话仍读到 `PI_SERVER_API`。测试服务已停止，远端测试目录已清理。
- 全量测试重建 CLI 静态资源期间，访问同一工作树的首页曾返回 404。构建结束后刷新恢复，原会话仍可读。复测界面时应等打包测试结束，或使用独立的构建目录。

| 04 用例 | 复测结果 |
| --- | --- |
| A1、A2 | 损坏记录、排序、搜索翻页、断开后重新打开及目录编号有回归覆盖 |
| B1 至 B2a | 已验证回环 HTTP 页面边界、受控登录、实机密钥登录、部署与取消。未在个人设备更改密钥或尝试密码登录 |
| B3、B3a | 两会话共享、断开 A 后 B 继续、原审批失效分别通过管道和实机用例。未把独立 SSH 进程实验当作 TUI 与服务跨进程验收 |
| C1 至 C6、C8 | 首发、重试、切主、宿主与远端路径分离、旧客户端拒绝、终端拒绝等由存储、工具和 Web 测试分层覆盖。实机验证只涵盖其中一部分 |
| C7 和发行 | macOS ARM64 宿主与 Linux ARM64 目标完成联调。Windows 目标首次连接超时，设备上线后补测通过，范围见下表。macOS 本机部署与修复另有 7 项测试通过。未验 Windows 或 Linux 作为宿主，也未在树莓派以外的设备完成整套 Web 流程 |

### 首发回执修复后的主分支

`main@dd8edf07` 复测 Web、SSH、远程会话和服务退出，1,982 项通过，6 项按条件跳过。另行启用设备测试，树莓派 3 项、Windows 1 项通过。上面的全量结果来自首次合并，未与本轮重复计数。

### 四平台安装包和补测

本轮逐项复验 [07 的四平台包](../../2026-12-22-ohbaby-exec-release.md#四平台候选包)。共 8 个文件，压缩后 6,852,221 字节。四个程序的格式、架构、大小和 SHA-256 均与之前记录相符。用同一压缩包和本次 JS 代码通过临时 registry 完成 CLI 安装、升级两项测试，安装后仍能读取四个目标。另做离线 `npm publish --dry-run`，未对外发布。

| 目标 | 包内程序字节数 | 本轮实际验证 |
| --- | ---: | --- |
| Linux x64 | 4,281,408 | 静态 ELF。经 Windows SSH 进入 WSL 2 的 Ubuntu 22.04，核对摘要后启动原文件。协议 v1 握手、中文空格文件名的 `fs.stat` 与 `fs.read` 通过。关闭输入后退出码为 0，临时目录已清理。未验证独立 Linux x64 主机的 SSH 部署 |
| Linux ARM64 | 3,609,096 | ELF 静态链接检查通过。树莓派实测登录、部署和双会话工具调用通过 |
| macOS ARM64 | 3,591,648 | Mach-O 系统依赖和本机签名完整性检查通过。候选和从当前源码另构建的单平台包各通过 64 项、跳过 9 项 |
| Windows x64 | 4,062,720 | PE x64。macOS 经 SSH 连接 Windows 11，在带空格的临时目录中运行 PowerShell，收到退出码 7，取消长命令并确认 Windows Job 已清理。重连后读到中文文件名和预期内容，累计仅上传一次。[实机测试](../../../../packages/ohbaby-agent/src/execution/ssh/windows.live.integration.test.ts)退出时删除并核对临时目录 |

**发布仍需重建。** 上述四平台包来自 `cc0f5aa7`，缺少 `b962bb50` 的目录读取修复。当前 Rust 在 macOS ARM64 原生构建并测试，Windows MSVC 和两个 Linux GNU 目标完成 `cargo check`。交叉检查不能替代 Windows 最终程序和 Linux musl 发行验证。实测 macOS 强杀执行器时可有后代进程存活，测试会单独回收。

本次查公开 registry 时，`ohbaby-exec` 返回 404，已发布的 `ohbaby-agent@0.1.24` 也没有 Exec 依赖。发布者应按[发布步骤](../../2026-12-22-ohbaby-exec-release.md#从四平台候选包发布到-npm)先验证并发布新的四平台包，再发布同步升版的 JS 包。

### 剩余风险

- [子代理长任务压缩](../../../problem-lists/2026-12-22-subagent-long-task-compaction.md)在合并前的主分支单独复现。任务成功，但测试在第 600 行期望至少一次压缩，实际为 0。未修改压缩逻辑或放宽断言。
- 执行器校验初始工作目录，Shell 命令仍具有远端账号的权限。目录授权不能替代系统级隔离。
- 远程浏览会先汇集并排序目录项，超大目录的内存与延迟仍需实测。生产入口尚未传入最低内存值，不能据此承诺小内存设备会被提前拦截。
- 首发前已经创建空会话、随后入队失败时，可能留下无消息且无远端授权的记录。保留[原有处理](./04-test-and-acceptance.md)，避免误删并发请求使用的会话。
- 正常构建 CLI 不会自动生成四平台执行器。开发机须为 `ohbaby-exec` 准备包含 `bin/manifest.json` 的[匹配产物](../../../../packages/ohbaby-exec/README.md)。本轮仅临时接入测试程序，未发布二进制包。

## 5.6 维护入口

| 修改位置 | 后续应保持的约定 |
| --- | --- |
| [Web Runtime](../../../../apps/ohbaby-web/src/runtime/index.ts)、[侧栏](../../../../apps/ohbaby-web/src/store/sidebar-groups.ts) | 在异步结果落入草稿前核对目标，分组只追加本条记录 |
| [持久化](../../../../packages/ohbaby-agent/src/services/session/database-store.ts)、[全局查询](../../../../packages/ohbaby-agent/src/services/session/global-query.ts) | 容错仅适用于列表，实际访问严格校验。后续分页仍需验证有效记录不会被坏行遮住 |
| [服务退出](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts) | 全局池跟随进程退出，单个会话只能释放自己的使用权 |
