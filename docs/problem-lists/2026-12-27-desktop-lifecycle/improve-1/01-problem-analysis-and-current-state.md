# 现场、复现与根因

2026-12-27，Windows 11 x64、macOS ARM64、Debian ARM64。桌面发布包为 v0.1.26（`db8d693a`）。仓库基线 `c061da42` 改了菜单、名称和浏览器功能，本文涉及的退出分支、服务检查和启动等待仍在。以下是修复前基线。

## P0 共同现场

[恢复启动](../../2026-12-27-daemon-startup-recovery/improve-1/01-problem-analysis-and-current-state.md)关注旧实例是否还占用服务。[安装升级](../../2026-12-27-upgrade-eligibility/improve-1/01-problem-analysis-and-current-state.md)关注安装器是否可以替换程序。以下按现场时间记录两次受阻的先后顺序。

### 同一个进程有三份记录

| 记录 | 强杀后的实测 | 能说明什么 |
| --- | --- | --- |
| `daemon-state.json` | 版本 0.1.26，`running`，PID 22256 | 最后一次成功写入的状态，不能证明现在还活着 |
| `daemon.pid` | PID 22256，实例标识与状态一致 | 两份文件指向同一次启动 |
| `daemon-shutdown.json` | PID 5868，`confirmed`，实例标识不同 | 上一次正常结束的报告，不能证明 22256 已清理 |

原服务启动于 21:16:44。强杀后 4096 端口没有监听，原进程树已消失。22:12:31，Windows 把同一 PID 分给了 `audiodg.exe`。这是后续恢复遇到的第二个障碍，不能用来解释用户更早看到的清理错误。测试没有向系统音频进程发送信号。

[Supervisor.stopInternal](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L204)先停止接收工作，再清理资源、写最终状态、释放锁，最后尝试写清理报告。锁消失与报告落盘之间有时间差。强杀打断这条路径。进程已死时，[observeDaemonStop](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts)可以返回 `not-running / unknown`。它不会补写清理报告。[inspectDaemonForMaintenance](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L390)还要匹配 PID、实例标识及清理结果。[runUpgradePreflight](../../../../packages/ohbaby-cli/src/update/preflight.ts#L40)先检查服务状态，必要时请求空闲停服，最后在执行安装器前再次检查。两条命令回答的问题不同。

### 旧版无法照提示自救

在 Windows 临时目录用真实 0.1.26 服务和 0.1.24 CLI 复现。先让一个实例正常退出，再强杀下一个实例，留下上一份成功报告。

| 操作 | 观察结果 |
| --- | --- |
| 旧版升级预检 | 拒绝，缺少本实例的清理证明 |
| 旧版停止，再预检 | `not-running / unknown`，仍拒绝 |
| 旧版启动服务 | 退出码 1，不认识 [038–041 迁移](../../../../packages/ohbaby-agent/src/services/database/migrations.ts#L802)。锁已消失，旧状态仍写着 running |
| 再做旧版升级预检 | 仍拒绝。只移除锁无法解决问题 |
| 使用 0.1.26 启动并正常停止 | 新一代报告匹配，旧版预检通过 |

0.1.24 在 `stop.ts` 的 `inspectDaemonForMaintenance` 中把同号活进程判成运行中。0.1.26 还会向共享服务查询状态。在临时目录把记录指向无关的活进程并保留已关闭端口，旧版返回 running，新版因拒连被拦。两者均不能自动恢复。桌面 [readIdentity](../../../../apps/ohbaby-desktop/src/runtime.cjs#L66)、服务 [FilePidFile](../../../../packages/ohbaby-server/src/runtime/daemon/pid-file.ts#L155) 和两个脚本安装器也会检查数字 PID。修复新版代码无法修改已经安装的旧 CLI。

### 这台机器的处置

核对旧进程创建时间、端口、后台进程树、锁与实例标识，检查数据库无运行或排队工作。使用 SQLite 在线备份，另存三份记录、版本指针及启动器。复核无变化后，将失效状态和锁移入本机备份目录，未编辑清理报告。使用桌面随附的 0.1.26 后台和原数据库在本机随机回环端口启动，按同一实例请求空闲停服。

新实例 2940 正常退出，报告匹配且为 confirmed。0.1.24 和 0.1.26 均读到 stopped。原脚本安装的 `ohbaby update 0.1.26 --yes` 返回 0，新终端验证 `ohbaby --version` 为 0.1.26。原 0.1.24 仍在。数据库 `quick_check` 通过，28 个会话、671 条消息、79 条运行记录及 92 条 Shell 任务记录数量不变。此处只证明新实例完成清理，原实例的清理结果仍未知。

## P1 为什么关闭窗口会被拦住

桌面单独运行时，Windows 与 Linux [窗口关闭事件](../../../../apps/ohbaby-desktop/src/main.cjs#L125)转为退出。macOS 红叉只销毁窗口，⌘Q 才触发 [before-quit](../../../../apps/ohbaby-desktop/src/main.cjs#L55)。桌面与前台 `ohbaby serve` 分别持有控制连接。共存时退桌面只断开自己的连接。

- [SharedService.mount](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L353)收到最后一个桌面客户端的 `release` 时调用 `stop("desktop-exit")`。[activityReasons](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts#L711)汇总各工作区和所有在册终端。仅打开一个空闲终端就足以返回 409。
- Windows 现场唯一原因是名为 `~` 的 PowerShell 终端。它在 21:34:36 启动，采样时未见子进程。不能据此判定它属于哪个会话，也不能假定所有终端都空闲。[Windows 的 inspectChildren](../../../../packages/ohbaby-server/src/terminal/pty.ts#L151)直接返回空列表。
- [桌面 stop](../../../../apps/ohbaby-desktop/src/runtime.cjs#L427)把具体原因压成 false。用户只能看到通用提示。[现有测试](../../../../apps/ohbaby-desktop/test/shared.cjs#L282)要求服务拒绝后仍可使用，未覆盖用户下一步怎样退出。成功分支最多等约 12.5 秒，即使进程仍活着也会返回 true。
- [草稿标识](../../../../apps/ohbaby-web/src/runtime/draft-panels.ts#L11)只存在当前窗口的 sessionStorage。[终端标签同步](../../../../apps/ohbaby-web/src/ui/side-panel/terminal/use-terminal-tabs.ts#L108)按会话或草稿过滤。macOS 实测未发消息就开终端，红叉后重开，界面找不到标签，用原草稿标识仍能查到一个终端，两次退出均被拒绝。不能据此认定 Windows 现场也丢了草稿标识。

### 现有停止能力能否复用

三端隔离测试都先打开一个空闲终端，退出返回 409。取消手动停止后服务仍在。第二个终端打开后，旧确认返回 409，重新确认返回 200。Windows、macOS 和具备 `/bin/ps` 的 Linux 最终都退出 0，报告匹配，升级检查通过。测试走已有手动停止接口，新桌面确认框尚未实现。

最小 Debian 镜像没有 `/bin/ps` 时，同一请求仍返回 200，但进程退出 1，报告为 `unconfirmed`，原因包含 `Terminal cleanup failed`，升级被拦。安装 procps 后复测通过。[进程表读取](../../../../packages/ohbaby-server/src/terminal/process-tree.ts#L51)依赖这个命令，0.1.26 DEB 未直接声明 procps。请求成功、进程退出、清理成功必须分开验证。

现有[确认摘要](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L194)包含租约、连接及排序后的原因文字。[部分原因](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts#L2289)只有 `background shell jobs` 等类别，同一类别下任务更换可能仍得到相同摘要。直接调用 manual 还会把共享服务一起关闭。

## P2 为什么启动后几秒看不到窗口

| Windows 现场时间 | 事件 | 距主进程创建 |
| --- | --- | ---: |
| 21:16:44.409 | 主进程创建 | 0 |
| 21:16:44.666 | 后台子进程创建 | 257 ms |
| 21:16:47.595 | 首条诊断日志 | 3,186 ms |
| 21:16:47.606 | 取得锁后记录 startedAt | 3,197 ms |
| 21:16:48.667 | 服务启动日志 | 4,258 ms |
| 21:16:48.847 | 创建渲染进程 | 4,438 ms |

[main.cjs](../../../../apps/ohbaby-desktop/src/main.cjs#L144)等待后台服务及身份校验，之后才创建隐藏窗口，[ready-to-show](../../../../apps/ohbaby-desktop/src/window.cjs#L124)才显示。4.438 秒是这次首窗耗时的下限。首个 MCP 子进程在 21:18:10 才出现，例行检查更新也在创建窗口后延迟触发。

桌面执行 `bin.js serve`。[公共入口](../../../../packages/ohbaby-cli/src/bin.ts#L47)引入 TUI，[生产模式预加载](../../../../packages/ohbaby-cli/src/react-production.ts#L8)还会等待 React 和 Ink。[构建配置](../../../../packages/ohbaby-cli/tsup.config.ts#L7)关闭拆包。Windows 在隔离进程内临时剔除终端界面代码，未改安装文件。三对交替测试从发起后台启动到 ready 的原始值为 3,924 / 3,871 / 4,282 ms，对照值为 3,838 / 2,798 / 2,651 ms。中位数差 1,126 ms，样本小且缓存会波动，不能当作交付承诺。

[系统代理读取](../../../../packages/ohbaby-agent/src/utils/network-proxy/system.ts#L207)在未显式配置代理时等待 Windows PowerShell，实测约 0.6～1.2 秒。Mac 用 scutil，Linux 跳过。Mac 和 Linux 的打包应用还会等待登录 Shell。测试窗口显示分别约 0.72～0.95 秒和 0.56～0.59 秒，来自同版 Electron 测试入口和 Linux 虚拟图形环境，不能与 Windows 的渲染进程时间直接比较。

## 判断依据与局限

退出决策属于共享服务，窗口负责说明影响和接收选择，安装器负责切换版本。现在三处对同一份进程历史判断不同，前端又丢掉了解决问题需要的信息。[旧升级验收](../../2026-12-23-app-update/improve-1/05-implementation-and-acceptance.md)记录的是历史行为。已有测试覆盖拒绝、身份变化和停止结果，缺少跨版本自救、隐藏草稿、实际确认框和发布包依赖验证。对应补测见 [04](04-test-and-acceptance.md)。

## P1 补测 · 确认停服能回收哪些进程

2026-12-28 用 0.1.26 的隔离服务模拟桌面控制连接，通过 WebSocket 打开真实内置终端。让 Shell 启动 Node，再由 Node 启动下一层 Node。两个 Node 都注册了忽略 HUP 和 TERM 的处理器，另设 18 秒自行退出。记录这三个进程，在服务退出时和 1.2 秒后复查。

| 环境 | 从提交手动停止确认到观察到服务退出 | 两次复查的存活数 |
| --- | --- | --- |
| Windows 台式机，经 SSH 运行已安装的 CLI | 274 毫秒 | 均为 0 |
| macOS 本地构建 | 2,406 毫秒 | 均为 0 |
| Debian ARM64 容器，解包 DEB，已装 procps | 2,049 毫秒 | 均为 0 |

三端在终端打开时，桌面释放和维护停服都返回 409，三个进程仍在。用现有手动停止接口提交有效确认后，三端都返回 200，随后服务以 0 退出，锁消失，报告与本次实例匹配且为 `confirmed`。维护预检均判定已停止。每端只取一组样本。测试没有操作正式桌面退出按钮，也没有实际切换安装版本。

[现有终端关闭逻辑](../../../../packages/ohbaby-server/src/terminal/pty.ts#L176)在 Unix 上会先请求退出，再复查、终止仍存活的受管成员。Windows 调用 node-pty 关闭终端，代码只等待 Shell 退出。这次三个进程都消失，仍无法证明任意脱离终端的程序也会退出，或安装文件一定没有被占用。另见[报告已成功但原进程仍存活的反例](../../2026-12-27-upgrade-eligibility/improve-1/01-problem-analysis-and-current-state.md#L172)。

### macOS 关窗与草稿

用仓库的 Electron 在独立测试页保存草稿终端标识和未发送文字。销毁窗口再新建，两项都丢失。拦截关窗并隐藏，连续恢复三次，仍是同一页面，两项均保留。显式退出时能销毁隐藏窗口。该实验只验证窗口行为，正式 App 的 Dock、全屏、更新重启和退出弹窗仍需按 Q1、Q6 验收。

### P2 补测 · Windows 启动慢样本

上述 Windows 测试从启动独立服务到 ready 用了 43,494 毫秒，接近 P0-A 约定的 45 秒。它来自 SSH 隔离环境，不含桌面窗口，与前面的常规启动样本差距很大。尚未定位慢在哪一步。按 S2 分开记录首次启动、重复启动和后台复用，先核对各阶段耗时，不据此调整超时。

## P1 第二问补测 · 有前台服务时退出 App

2026-12-28 在 macOS 上用 0.1.26 隔离服务，通过真实 HTTP 接口模拟桌面和前台命令两条控制连接。没有打开网页和远程 TUI。用桌面连接在未发消息的本地草稿中创建一个真实终端。

1. 桌面请求释放，收到 `{ok:true}`。750 毫秒后原桌面凭据请求返回 403，前台仍连接，服务仍报告一个忙碌原因。
2. 模拟桌面重新连接，不带草稿标识查询返回 0 个终端，带原标识返回 1 个。终端没关，但新窗口无法从空白草稿找回它。[标识只保存在当前页面](../../../../apps/ohbaby-web/src/runtime/draft-panels.ts#L11)，[终端按所属草稿过滤](../../../../packages/ohbaby-server/src/protocols/web/routes/terminals.ts#L72)。
3. 前台断开后再退出桌面，返回 409。前台重新接入后，再次请求释放只断开桌面，服务继续运行。最后手动停止测试服务，退出和清理均已确认。这里只验证现有接口，未模拟尚未实现的桌面确认交互。

[控制连接的释放](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L107)只清理对应角色的连接和注册。[客户端离开](../../../../packages/ohbaby-server/src/coordination/client-view.ts#L1174)会释放会话操作权。[现有测试](../../../../packages/ohbaby-server/src/coordination/client-view.unit.test.ts#L1330)区分其他客户端可接手的会话提问，以及随原窗口取消的命令选择框。不能把两者都描述为继续运行。

**两端都离开后。** 再次复现上述场景，桌面先退出，随后前台释放连接。2.5 秒后两个控制端都已离开，草稿终端仍在，维护停服返回 409。用[手动停止命令](../../../../packages/ohbaby-cli/src/cli/commands/serve.ts#L155)调用的同一后台函数检查，确认回调收到一个阻塞原因。取消后服务仍在，再明确确认后服务正常退出，报告为 `confirmed`。该操作影响整个服务，不能由桌面退出或升级自动代为执行。

另在内存中挂载真实 `SharedService` 路由，模拟 Web 和远程 TUI 的连接及释放回调。7 组检查覆盖两种启动顺序、无网页、前台先退、前台中途加入、桌面密钥错误和最后一个控制端空闲退出。均符合预期。没有启动真实浏览器或远程 TUI。

## P1 第三问补测 · 哪些变化需要重新确认

2026-12-28 在 macOS 将现有 [SharedService](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L194) 挂到内存路由，模拟忙碌原因，固定实例和桌面连接。比较两次 `status` 的确认值，再向桌面 `release` 回传旧值。共 8 组，测试对象为现有协议，尚无新弹窗。

| 输入变化 | 当前观察 |
| --- | --- |
| 原因不变、仅排序变化 | 两组确认值均不变 |
| 同一运行完成一次工具调用 | 少了 `active tools`，确认值变化 |
| 两个不同的后台 Shell 任务先后占用同一类别 | 两次只提供 `background shell jobs`，确认值相同。仅凭这段文字无法发现替换 |
| 同名终端换了标识、部分交互结束、排队消息开始执行、全部结束 | 四组确认值都变化 |

当前桌面请求只要仍忙，7 组都返回 409，没有桌面专用确认值。全部结束的那组返回 200 并开始停服。上述差异说明直接复用现有确认算法会有误判风险，测试中没有出现误停。

**如何计数。** [运行](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/runtime-controller.ts#L201)、[调度](../../../../packages/ohbaby-agent/src/runtime/prompt-scheduler/scheduler.ts#L1000)、[消息记录](../../../../packages/ohbaby-agent/src/adapters/ui-persistent.ts#L1048)可能分别描述同一项工作。[后台 Shell](../../../../packages/ohbaby-agent/src/shell-jobs/registry.ts#L861) 和[子代理](../../../../packages/ohbaby-agent/src/agents/subagent-host.ts#L1368)已有内部记录，当前原因只报告类别。不能按原因条数计算任务数。

**排队和执行的区别。** [正常停服](../../../../packages/ohbaby-agent/src/runtime/prompt-scheduler/scheduler.ts#L1032)会将本服务还在排队的消息[转为保留状态](../../../../packages/ohbaby-agent/src/runtime/prompt-scheduler/database-store.ts#L1042)。如果弹窗期间消息已经开始执行，退出的后果变成中断运行，沿用原来的“保留”提示会误导用户。

**检查超时。** 另用 [MaintenanceAdmission](../../../../packages/ohbaby-server/src/coordination/maintenance-admission.ts#L28) 模拟一个已进入但未结束的请求。桌面释放等待 5,004 毫秒后返回 409 和 `busy:true`，查询任务和接受停服均为 0 次。释放请求后再试，才读到实际任务。现有 [Web 写请求](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts#L570)可能一直等到处理完成才释放，例如[整理上下文](../../../../packages/ohbaby-server/src/protocols/web/routes/sessions.ts#L554)。此处没有实跑长时间整理，也不能据此认定 Windows 截图由超时引起。第四问单独处理检查超时与已受理后的退出超时。

## P1 第四问补测 · 窗口能关，后台是否也退出了

2026-12-28 复用[桌面测试的子进程](../../../../apps/ohbaby-desktop/test/runtime.test.cjs#L100)，在 Windows 台式机（SSH，Node 25.6）、macOS 本机（Node 24）和 Debian ARM64 容器（Node 24）各测 8 种情况。加载仓库 [runtime.cjs](../../../../apps/ohbaby-desktop/src/runtime.cjs#L427) 的原有退出逻辑，用测试替身提供语言资源和同版本环境，启动独立 HTTP 服务子进程。控制响应、退出码、清理报告和退出时间。没有操作正式窗口、停止用户服务或安装更新。

| 模拟场景 | 现有普通退出结果 |
| --- | --- |
| 同实例清理成功且退出码为 0 | 三端都返回 `true` |
| 匹配的 `unconfirmed`、没有报告、退出码为 1 但报告为成功 | 三组也都返回 `true`。普通退出没有核对清理结果 |
| 回执丢失，控制流已收到 `stopped` 后关闭 | 三端均在进程退出前返回 `true`。此时只能确认服务已开始关闭 |
| 回执丢失，控制流仍在 | 三端均抛错。随后原页面来源校验仍通过 |
| 模拟超时返回 409 和 `busy:true` | 三端均返回 `false`，原连接可用。[主进程](../../../../apps/ohbaby-desktop/src/main.cjs#L55)只显示通用忙碌提示 |
| 停服已受理，进程故意延迟退出 | 三端最终都复现进程仍在时返回 `true`，详见下文 |

**轮询次数无法保证等待时长。** 子进程延迟 14.5 秒时，macOS 在 12.746 秒、Linux 容器在 13.296 秒返回，测试进程仍在。Windows 首次等待 14.534 秒，返回时进程已退，未满足测试预期。将 Windows 子进程延迟改为 21.5 秒后，桌面在 15.447 秒返回成功，进程仍在。测试子进程最后均已退出。250 轮每轮等待 50 毫秒不能当成 12.5 秒的实际截止时间。这些是故意延迟的单次样本。

**服务自己能否收尾。** macOS 用真实 [Supervisor.stopAndExit](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L194) 和隔离状态目录，只替换底层清理动作。正常对照 12 毫秒退出，退出码 0，报告匹配。让清理请求永不返回但事件循环可运行，服务在 9.911 秒后自行退出，退出码 1，释放锁并留下 `unconfirmed`。故意同步阻塞 14 秒时，12.5 秒处进程仍活着，14.014 秒后退出码 1，状态仍是 `running`，锁仍在且没有报告。后者说明只靠下次启动时检查 `unconfirmed` 会漏掉一类异常。

**只关 App 后再打开。** 用[共享服务路由](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L96)模拟断开最后一条桌面控制连接，保留一个未完成请求。空闲检查期间两次接入都收到 409。请求结束后，模拟有终端的服务继续运行并允许重连，空闲对照组则发起一次正常停服。测试覆盖服务端路由，尚未验证正式 App 的自动重试。

## P2 第一问补测 · 启动窗和主窗口如何交接

[现有主进程](../../../../apps/ohbaby-desktop/src/main.cjs#L144)在 macOS、Linux 安装版先等登录 Shell 读取 PATH，再启动或接入后台。[主窗口构造时](../../../../apps/ohbaby-desktop/src/window.cjs#L8)就要拿到服务地址，绑定请求头和正式页面的来源校验。[预加载脚本](../../../../apps/ohbaby-desktop/src/preload.cjs#L6)只给指定来源的主页面提供桌面接口。启动时尚不知道最终地址。

2026-12-28 在 macOS 用仓库 Electron 45.8.2 做独立窗口实验。静态测试页使用独立会话，无预加载脚本，未检测到 `ohbabyDesktop`。正式窗口调用仓库的 `createWindow`，服务和校验回调用本机测试替身。隐藏测试页后，正式窗口在 `ready-to-show` 时仍自动出现。再试一次，在正式页加载期间销毁两个窗口，迟到的响应没有再显示窗口。实验验证窗口行为，未测正式产品的首窗速度。

另用隔离的 0.1.26 服务模拟接入后立即取消，只断开本次桌面控制流，不请求停服。

| 原服务情况 | 观察结果 |
| --- | --- |
| 另有前台命令连接 | 桌面断开，前台仍然连接 |
| 无前台命令，有真实内置终端 | 断开 1.55 秒后仍有一项工作。桌面重新接入成功，终端仍在 |
| 无其他连接且空闲 | 本次 428 毫秒后自行退出，退出码 0，清理报告为 `confirmed` |

这组结果适用于已接入后断开。尚未接入的迟到服务沿用 [P0-A 第七问](../../2026-12-27-daemon-startup-recovery/improve-1/02-optimization-plan-and-change-scope.md#L96)，不能承诺相同退出时间。此前 Windows 常规样本和 43.494 秒的慢样本分别见[启动记录](01-problem-analysis-and-current-state.md#L58)与[补测](01-problem-analysis-and-current-state.md#L97)。

## P2 第二问补测 · 去掉终端界面加载能省多久

2026-12-28 用 0.1.26 的 CLI 在三端各跑 11 对独立服务。每次新建临时数据目录，以回环临时端口启动共享服务。两组使用相同的 Node 加载钩子，原版保留原有依赖，实验组仅在进程内移除 React 预加载、终端界面导入及对应代码。没有改动安装文件。每次收到就绪消息后核实服务身份，正常停服，66 次均退出 0，清理报告匹配且为 confirmed。

首对单列，随后 10 对轮换先后顺序。计时从发起子进程到收到就绪消息。表中时间均为毫秒，箭头左边是原版，右边是实验组。降幅按两组中位数计算。

| 环境 | 首对 | 后续各组中位数 | 降幅 | 后续最慢值 | 实验组更快 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Windows 台式机，SSH，已安装的 CLI 及其 Node | 8,336 → 6,245 | 8,851.5 → 6,731 | 24.0% | 10,220 → 7,903 | 9/10 |
| macOS，本地工作区构建 | 419 → 343 | 440 → 330.5 | 24.9% | 464 → 372 | 10/10 |
| Linux ARM64，Debian 容器，读取 DEB 内的包 | 492 → 279 | 349 → 275.5 | 21.1% | 356 → 289 | 10/10 |

Windows 从发起进程到公共入口静态依赖加载完的中位数从 3,101 降至 688.5 毫秒。但第 2 对服务就绪用时从 7,845 增至 7,903 毫秒，后面的初始化仍会波动。本次未重现 43.494 秒的慢样本，也未定位其原因。SSH 和容器都没有加载正式桌面。还要用打包后的 App 测量主窗口何时可以输入，不能把表中的降幅直接套在桌面上。

**延迟加载的兼容性。** [CLI 解析命令前](../../../../packages/ohbaby-cli/src/bin.ts#L894)已读取[项目环境](../../../../packages/ohbaby-agent/src/utils/project-env.ts#L45)。在 macOS 临时项目中让启动环境不设 `NODE_ENV`，仅在项目 .env 写入 `NODE_ENV=development`。现有顺序加载生产版 React。直接把预加载移到读完项目配置之后，会加载开发版。按进程初始值预加载，再恢复项目当前值，实测仍是生产版 React，后续环境保留 development。建议把加载放在[终端命令](../../../../packages/ohbaby-cli/src/cli/commands/terminal.ts#L82)决定继续启动之后、创建核心服务之前。
