# 参考实现与方案取舍

对照 2026-12-27 至 28 日本机 `code-cli/` 下的项目。路径从该目录算起，提交号用于定位当时的实现。

| 参考 | 具体做法 | 本轮取舍 |
| --- | --- | --- |
| ZCode `82a618d4`，`packages/desktop/src/main/index.ts:1912–1997`，`showQuitConfirmation`、`confirmWindowCloseWithQuitBlockers` | 列出会中断的操作，防止重复弹框。可见时绑定原窗口，取消为默认选项 | P1 采用这些交互。ohbaby 有独立服务和多个客户端，不能只凭窗口确认就结束共享进程 |
| Kimi Code `bf438aa5bb`，`apps/desktop/src/main/window/main-window.ts:744–745` | 先调用 `showStartupScreen(win)`，再异步 `connect(win)` | P2 采用显示顺序，保留 ohbaby 的本地来源、模板与身份校验，不引入另一套后端 |
| Kimi Code `bf438aa5bb`，`apps/desktop/src/main/app/launch-state.ts:40–55`，`evaluatePreviousLaunch` | 根据上次退出标记和进程存活情况记录异常 | P0-A 可借鉴诊断与启动分开的处理方式。此处只检查桌面进程，不能由此推断共享服务清理成功 |
| Codex `8b7448bd14`，`codex-rs/app-server-daemon/src/backend/pid.rs:857–868` 和 `windows.rs:204` | Windows 从进程句柄读取创建时间，与原记录比较 | P0-A 借鉴进程身份判断，使用已打包的 Koffi，无需新增进程终止逻辑 |
| ZCode `82a618d4`，`apps/zcode-cli/packages/adapters/src/storage/workspace-hook-trust-store.ts:405–429` | 发现旧锁里的 PID 仍存活时再核对进程启动时间，缺记录或查询失败时保留锁 | 借鉴证据不足时保留锁的规则。此处是存储锁，不能照搬到共享服务连接验证 |
| ZCode `82a618d4`，`packages/desktop/src/main/index.ts:2040–2046` 和 [Electron 原生对话框](https://www.electronjs.org/docs/latest/api/dialog#dialogshowmessageboxwindow-options) | ZCode 在没有可用父窗口时仍能显示系统消息框。Electron 可指定默认按钮和 Esc 对应的动作，部分平台不显示标题栏文字 | P0-A 第四问已确认使用原生对话框，问题和下一步放在正文，复用现有桌面语言资源 |
| Codex `8b7448bd14`，`codex-rs/app-server-daemon/src/backend/pid_start.rs:55–120` | 取得启动锁后复查当前记录，已有活实例就不重复拉起 | ohbaby 已有独占创建和恢复锁。第六问已确认两端等待时读取最新身份，沿用[现有共享服务约定](../../2026-12-23-app-update/improve-1/02-optimization-plan-and-change-scope.md#L190) |
| Codex `8b7448bd14`，`codex-rs/app-server-daemon/src/backend/pid.rs:263–279`，`wait_for_pid_start` | 循环前确定截止时间，等待超时就返回错误 | 第七问已确认桌面和 CLI 将同一截止时间传给各启动步骤。超时本身不能证明持锁进程已退出 |
| Codex `8b7448bd14`，`codex-rs/app-server-daemon/src/backend/pid.rs:290–321,782–810` | 区分记录缺失、空文件和无效 JSON。回收空文件前另有锁和复读保护 | ohbaby 沿用短暂复读，持续损坏则保留现场。不能照搬依赖额外操作系统锁的删除条件 |
| Codex `8b7448bd14`，`codex-rs/app-server-daemon/src/update_loop.rs:358–381,413–424,452–473` | 安装前核对当前版本选择和安装根目录，安装后单独判断服务重启 | P0-B 借鉴切换前复核。ohbaby 自己的服务占用和清理报告仍需单独判断 |
| Codex `8b7448bd14`，`codex-rs/app-server-daemon/src/backend/pid.rs:857–868`、`update_loop.rs:368–393` | 核对进程创建时间，并在更新前检查安装脚本是否支持预期条件 | P0-B 第五问已确认复用身份检查，遇到旧脚本不能假设它理解新标识。安装前仍需复核 |
| Codex `8b7448bd14`，`codex-rs/app-server-daemon/src/update_loop.rs:464–478` 和 ohbaby [桌面更新](../../../../apps/ohbaby-desktop/src/runtime.cjs#L353) | Codex 遇到忙碌服务时延后重启。ohbaby 桌面会先检查工作，再确认能否断开空闲连接 | P0-B 第八问已确认沿用桌面的判断。CLI 本轮遇到新工作就中止，不在后台反复请求停服 |
| ZCode `82a618d4`，`packages/desktop/src/main/autoUpdater.ts:719–753`，Codex `8b7448bd14`，`codex-rs/app-server-daemon/src/update_loop.rs:399–417` | ZCode 等待退出准备完成，返回拒绝时保留下载。Codex 在安装前重新检查安装位置与更新条件 | P0-B 第九问已确认复用已下载的更新包，交给安装器前再核对服务，减少同步期间状态变化造成的误安装 |
| Codex `8b7448bd14`，`scripts/install/install.sh:1405–1429` | 安装器会复核更新开始时选中的版本，发生变化就放弃切换 | P0-B 第十问已确认复用两次检查，在准备安装期间核对服务记录是否变化。保留原有安装锁，不传递用户的确认或增加免检开关 |
| Codex `8b7448bd14`，`codex-rs/app-server-daemon/src/backend/pid.rs:178–255` | 先请求正常停止，等待并复核原进程。Windows 持有进程句柄并核对创建时间，超时才定向终止 | 借鉴等待和身份复核。升级器不强杀。P1 第四问也已确认观察超时后提醒一次，不强杀后台 |
| ZCode `82a618d4`，`packages/desktop/src/main/index.ts:1805–1846, 2818–2832, 3230–3268` | 退出前等各项清理完成，Windows 对准备终止的进程再检查资源归属 | P1 核对受管进程，避免凭旧 PID 结束整棵进程树。P0-B 仍须检查安装文件占用 |
| Kimi Code `bf438aa5bb`，`apps/desktop/src/main/window/main-window.ts:608–624`、`app/lifecycle.ts:180–208` | 关窗可隐藏，全屏先退出全屏。应用退出另行处理 | P1 仅在 macOS 普通关窗时隐藏主窗口。Windows 和 Linux 保留关闭主窗口即请求退出的习惯，不新增托盘设置 |
| ohbaby [CLI 手动停止](../../../../packages/ohbaby-cli/src/cli/commands/serve.ts#L155)和[服务端快照](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L194) | 询问用户前后核对实例、控制连接和工作。手动停止目标是整个后台 | P1 复用确认机制，继续用桌面 release 界定作用域。升级路径不接受普通退出授权 |
| ohbaby [终端进程身份](../../../../packages/ohbaby-agent/src/shell/process-identity.ts#L155)和 [PID 锁](../../../../packages/ohbaby-server/src/runtime/daemon/pid-file.ts#L100) | Linux 读取启动标识和系统启动 ID，macOS 读取进程创建时间。Windows 上现有方法只能识别不存在或未知 | P0 借鉴三态判断和锁内复读。旧记录缺少系统出生标识，不能把文件内随机令牌当作系统进程身份证明，也不能默认 Windows 已有完整支持 |

## P0-B 十项决策交叉复审

- **如何判断原进程已退出。** Opus 初审提出对无锁、缺创建标识的旧终态记录等满 12 秒后放行。[延迟退出实验](../../2026-12-27-upgrade-eligibility/improve-1/01-problem-analysis-and-current-state.md#L172)给出反例后，Opus 撤回建议。Neon 也主张继续核实身份。正常停服过程中的状态推进不算异常。确认退出后，安装准备期间相关记录再变才拦截。
- **只有历史报告损坏。** 若旧服务又打不开新库，所有升级入口都可能受阻。Neon 建议状态和锁可信且原进程已退时允许手动确认，Opus 建议只给独立脚本留出口。两者都会放宽已确认的范围。本轮保留第七、十问，先用临时文件写完再改名来减少新损坏。已有坏报告仍需保留并给出具体文件与日志位置，不能承诺重试能解决。
- **停服已受理却一直不退出。** Opus 当时建议超时后定向结束服务。经[第四问验证](01-problem-analysis-and-current-state.md#L134)及复审，已撤回这项建议。
- **关窗。** 两方均建议 macOS 普通关窗统一隐藏，避开判断草稿是否刚创建的时序问题。见[窗口验证](01-problem-analysis-and-current-state.md#L93)。

## 评审后保留的分歧

- **恢复条件。** Neon 提议识别无关进程并检查端口。Opus 指出正常停止时会先关监听。实际机器还出现了编号复用。复审指出端口也可能被重用，因此以进程身份和互斥复查为准，监听状态只作辅证。死 PID 只证明原进程不存在。旧版 Windows 实测中，锁消失后更新仍失败，故不把删锁作为恢复结果。
- **缺少创建标识的旧锁。** Codex 的 `pid.rs:621–643` 在旧时间记录有歧义时保留现场。ohbaby 旧锁只写了应用取锁时间，无法补算出系统创建标识。Windows 单独尝试独占打开也覆盖不了缺锁情形。[FilePidLock.release](../../../../packages/ohbaby-server/src/runtime/daemon/pid-file.ts#L57) 先关闭文件句柄，再复读令牌和删除锁。只凭能打开文件无法区分正常释放与进程异常退出。
- **Linux 清理。** Opus 提议读取 `/proc`。本轮优先补声明已在使用的 procps 依赖。相同镜像只增加 procps 后，终端清理从失败变为成功。重写进程枚举还需重新验证子进程归属、进程组和信号投递，暂不引入。
- **代理。** Neon 提议在首次外网请求时等待。现有代理安装涉及 Node HTTP、全局 fetch 和 Axios，提前返回容易漏掉某类请求。先交付拆包和提前显示，再按实际收益讨论调整。

以上取舍对应 [02](02-optimization-plan-and-change-scope.md)。各模型的受限环境测试没有代替独立复测。

## P1 第二问参考 · 一个客户端离开时

Codex `8b7448bd14` 的 `codex-rs/app-server/src/request_processors/thread_listener_shutdown_tests.rs:495–523` 验证一个连接离开后，另一条连接仍能收到通知。ohbaby 可沿用[原有共享服务规则](../../../../apps/ohbaby-desktop/README.md#L20)，按前台命令的实际连接决定是否停服，复测其他客户端能否继续操作。

## P1 第三问参考 · 用户确认的是哪些工作

ZCode `82a618d4` 的 `packages/desktop/src/main/index.ts:1912–1997` 按类说明影响，默认取消，并避免给隐藏窗口绑定弹窗。ohbaby 复用已有的系统对话框和[桌面语言资源](../../../../apps/ohbaby-desktop/src/language.cjs#L12)，由共享服务在收到确认时核实工作变化。

Neon 初审建议严格匹配，部分工作结束也需再问。Opus 建议按对话确认，会漏掉同一对话中工作替换和排队转运行的变化。复审后两方都赞成在现有桌面连接上只保留最近一次展示的工作集合。这样可识别新增和替换，也能避免工作减少时多弹一次。检查超时的反例见[实测](01-problem-analysis-and-current-state.md#L115)，两方都不建议绕过仍未登记完的请求。

## P1 第四问参考 · 等待多久，谁负责结束进程

Codex 的 `stop_with_grace` 在 Windows 上核对创建时间并保留进程句柄。ohbaby 的[桌面启动](../../../../apps/ohbaby-desktop/src/runtime.cjs#L222)可直接接入已有服务，这时没有桌面启动的子进程对象。即使能确认服务身份，直接结束服务也可能跳过终端回收和状态落盘。P1 保留正常停止和复核，不在普通退出中新增跨平台强杀路径。

Neon 和 Opus 复审都支持首次检查失败就提供“仅关闭 App”。已经受理后，建议在观察超时时只提示一次，不再让用户选择是否继续等待。采纳 Opus 关于报告缺失的提醒。P0-A 只会提示匹配的 `unconfirmed`，没有报告时不能依赖下次启动补提醒。

## P2 第一问参考 · 先显示启动状态

Kimi Code `bf438aa5bb` 在 `apps/desktop/src/main/window/main-window.ts:452–478, 744–745` 先加载本地启动内容，随后连接服务。ohbaby 采用这个顺序，保留现有主窗口的来源校验。启动时最终服务地址尚未确定，借鉴[现有更新窗口](../../../../apps/ohbaby-desktop/src/update-window.cjs#L65)的独立会话，用一个临时窗口展示静态提示，不引入阶段订阅或新的桌面接口。

Neon 和 Opus 复审均建议以主窗口实际显示为界。过早按“服务已接入”处理可能在用户取消启动时停掉共享服务。过早销毁启动窗则可能触发[最后一个窗口关闭](../../../../apps/ohbaby-desktop/src/main.cjs#L52)，使错误提示和更新恢复窗口来不及显示。两窗交接的代价是启动快时可能短暂闪现，因此不强制展示启动窗。

## P2 第二问参考 · 只在交互终端加载界面

ZCode `82a618d439` 的 `apps/zcode-cli/packages/cli/src/tui-command.ts:34` 进入终端命令时才调用 `loadTuiRuntime`。`tui-runtime-loader.ts:35–43` 在普通 Node 环境直接动态导入终端包。ohbaby 的 [CLI 发布清单](../../../../packages/ohbaby-cli/package.json#L23)已包含 dist 下的 JavaScript，[桌面打包脚本](../../../../apps/ohbaby-desktop/scripts/stage.mjs#L79)也复制整个 dist 的运行文件。可以沿用现有包，单独输出终端入口，无需引入 ZCode 单文件可执行程序的解压和缓存逻辑。

Neon 建议检查构建后的模块，Opus 指出项目环境和子进程继承的风险。交叉复审后，两方都建议用首窗可见和实际可输入衡量效果。后台就绪只能解释部分耗时，尤其无法反映启动窗与正式页面同时加载时的资源竞争。
