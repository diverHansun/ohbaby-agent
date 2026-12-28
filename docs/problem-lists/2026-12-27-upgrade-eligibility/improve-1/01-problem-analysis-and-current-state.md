# 为什么停止命令说没有服务，升级仍被拒绝

[Windows 复现记录](../../2026-12-27-desktop-lifecycle/improve-1/01-problem-analysis-and-current-state.md)中，`serve stop` 得到 `not-running`，但旧实例没有对应的清理报告。先出现升级失败，随后才出现 PID 复用。

- [停服观察和维护检查](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L390)各有用途。进程消失可以结束等待，但升级还会核对实例和清理报告。
- [正常停服](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L204)先释放锁，随后写报告。短时间没读到报告、强杀后一直没有报告、报告明确写着清理失败，需要分别验证。
- [升级预检](../../../../packages/ohbaby-cli/src/update/preflight.ts#L40)会在执行安装器前复查。0.1.24 无法打开 0.1.26 写入的新库，按旧提示启动再停止可能走不通。现场用兼容版本正常启停后升级成功，这次操作没有补写旧实例的清理结果。

[另一次隔离复现](../../2026-12-27-daemon-startup-recovery/improve-1/01-problem-analysis-and-current-state.md)中，旧实例报告为 `unconfirmed`，新实例正常退出后，维护检查从 `blocked` 变为 `stopped`。这与 Windows 现场缺少报告的情况应分开验收。U5c 覆盖新报告写入后如何判断旧问题是否仍影响安装。

## 报告缺失时，哪些入口会拦住用户

2026-12-28 在 macOS ARM64、`c061da42` 的独立临时目录里，用一个已确认退出的测试子进程构造有效的 `running` 状态。每组分别保留匹配的旧锁和不留锁。调用现有 [CLI 脚本安装预检](../../../../packages/ohbaby-cli/src/update/preflight.ts#L27)和桌面的 [hasLiveDaemon](../../../../apps/ohbaby-desktop/src/runtime.cjs#L45)，共 18 组。未启动安装器，也没有执行真实更新。

| 报告情况 | CLI 预检 | 桌面是否发现活服务 |
| --- | --- | --- |
| 没有报告、其他实例的 confirmed、其他实例的 unconfirmed | 三种均拦截 | 均未发现 |
| 对应实例的 confirmed，新旧格式各一次 | 都通过 | 均未发现 |
| 对应实例的 unconfirmed，新旧格式各一次 | 都拦截 | 均未发现 |
| 截断的 JSON，新旧格式各一次 | 都拦截 | 均未发现 |

两种锁条件的结果相同。[报告读取](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L342)把文件不存在、无法读取、解析失败和实例不匹配都返回为 `undefined`，还会检查旧格式文件。匹配的 `unconfirmed` 能被识别，但没有错误详情时，用户看到的文案和缺报告一样。[桌面无服务句柄的恢复分支](../../../../apps/ohbaby-desktop/src/main.cjs#L96)只问有没有活服务，有服务句柄时另走 `stopForUpdate`。表中桌面一列只验证前者的存活检查。

[Windows 脚本](../../../../packages/ohbaby-cli/install.ps1#L567)和 [Unix 脚本](../../../../packages/ohbaby-cli/install.sh#L766)在切换 `current` 前复查状态和锁，不读取清理报告。Windows 上的 npm 安装另有[进程占用检查](../../../../packages/ohbaby-cli/src/update/windows-processes.ts#L44)，它不能证明所有文件都未被占用。

[手动升级](../../../../packages/ohbaby-cli/src/cli/commands/update.ts#L359)先询问，再执行预检。[自动升级](../../../../packages/ohbaby-cli/src/cli/commands/update.ts#L266)也调用同一个安装流程。[桌面同步 CLI](../../../../apps/ohbaby-desktop/src/cli-sync.cjs#L106)直接运行 `update <版本> -y`，标准输入关闭。因此只看命令名或 `-y` 无法判断是否有人在终端操作。

## 为什么同样的 unconfirmed 可能对应不同风险

[停服流程](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L204)把运行时清理、SSH 断开、状态写入、释放锁等步骤的错误汇总到一份报告里。只要其中一步报错，就可能得到 `unconfirmed`。最终状态 `stopped` 或 `crashed` 只取决于运行时和 SSH 的清理结果。单凭这两个字段，无法断定旧任务是否还在运行。

2026-12-28 在 macOS ARM64 使用临时目录、真实 Supervisor 子进程和模拟运行时。分别让运行时停止失败、让写入 `stopping` 失败。等到锁已释放且报告已写入，刻意延后进程退出，分别在进程退出前后检查。四次报告均与 PID 和实例令牌匹配。

| 注入的故障 | 最终状态与报告 | 当前 CLI 升级预检 | 桌面无服务句柄时的存活检查 |
| --- | --- | --- | --- |
| 运行时返回清理失败 | `crashed`、`unconfirmed` | 退出前后都拒绝 | 退出前后都返回无活服务 |
| 只有写入停止中状态失败 | `stopped`、`unconfirmed` | 退出前后都拒绝 | 退出前后都返回无活服务 |

[CLI 维护检查](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L412)在最终状态无锁时会跳过进程存活核对，当前仍有报告检查兜底。[桌面无句柄分支](../../../../apps/ohbaby-desktop/src/runtime.cjs#L45)也可能漏掉正在收尾的进程。放宽升级条件时，必须另行核实进程是否已退出。这里没有启动安装器，没有制造实际残留任务，也没有测量真实收尾时间。[桌面持有服务句柄时](../../../../apps/ohbaby-desktop/src/runtime.cjs#L393)另有等待进程退出的逻辑，[其更新流程](../../../../apps/ohbaby-desktop/src/update.cjs#L196)目前允许退出已确认的 `unclean` 继续安装。它还包括报告缺失等情形，不能与匹配的 `unconfirmed` 等同。

[CLI 完整预检](../../../../packages/ohbaby-cli/src/update/preflight.ts#L87)可能请求空闲停服，因此不能为了提前给出提示就把它挪到用户确认之前。[卸载命令](../../../../packages/ohbaby-cli/src/cli/commands/uninstall.ts#L183)也调用同一预检，升级授权不能改变卸载行为。

## 新服务启动后，旧报告会保留多久

[现有设计](../../2026-11-19-daemon-lifecycle-cleanup/improve-1/02-optimization-plan-and-change-scope.md#L39)只保留一份 `daemon-shutdown.json`。[启动清扫](../../../../packages/ohbaby-server/src/runtime/daemon/state-file.ts#L124)会移除旧格式文件，保留这份报告，下一次停服时再[覆盖写入](../../../../packages/ohbaby-server/src/runtime/daemon/state-file.ts#L90)。[读取报告](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L366)时核对 PID 和实例令牌，也会查找当前实例的旧格式报告。启动记录和清理报告可能分别来自两次运行。

2026-12-28 在 macOS ARM64 的三个临时目录分别启动两个服务进程。先给服务 A 的模拟运行时注入清理失败，确认 A 退出并写入 `unconfirmed`。再启动真实的共享服务 B，核实此时仍保留 A 的报告。三组均调用当前脚本安装方式的 CLI 预检，未执行安装器。

| 服务 B 的退出方式 | 预检结束时的状态和报告 | 当前预检 |
| --- | --- | --- |
| 收到 SIGTERM 后正常退出，再检查 | B 已停止，报告为 B 的 `confirmed` | 通过 |
| 预检发现 B 空闲，请求正常停服 | B 已停止，报告为 B 的 `confirmed` | 通过，只向 B 请求一次停服 |
| 测试进程强制结束 B，再检查 | B 仍记为 `running`，锁未释放，报告仍为 A 的 `unconfirmed` | 拒绝 |

前两组都没有核查 A 的旧任务是否已清理。第三组的报告只能说明 A 的清理结果。此测试没有制造真实残留任务。另见[单份报告的回归测试](../../../../packages/ohbaby-server/src/runtime/daemon/stop.integration.test.ts#L250)。

## stopped 和无锁为什么还不够

[停服流程](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L260)先写最终状态，再释放锁，把释放锁的结果计入清理报告，最后写报告并退出。[当前维护检查](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L412)看到 `stopped` 且无锁就跳过进程存活检查。这能避免误拦被系统复用的 PID，却也可能在进程收尾时过早放行。

2026-12-28 在 macOS ARM64 上，用三个真实 Supervisor 子进程和模拟运行时控制停服时序。每组在释放锁后、写报告操作结束后和进程退出后各调用一次 CLI 脚本安装预检。所有检查时状态均为 `stopped`，锁已释放，记录没有 `startToken`。前两个时点均另行确认测试进程仍存活。

| 测试条件 | 释放锁后、写报告前 | 写报告操作结束、进程仍在 | 进程退出后 |
| --- | --- | --- | --- |
| 正常写入 `confirmed` | 拒绝 | 通过 | 通过 |
| 注入写入 `stopping` 失败，报告为 `unconfirmed` | 拒绝 | 拒绝 | 拒绝 |
| 注入报告写入失败，未生成文件 | 拒绝 | 拒绝 | 拒绝 |

九次检查使用隔离目录，没有调用安装器。人为暂停用于验证先后顺序，无法说明真实用户碰到这个时间差的频率。[现有复用测试](../../../../packages/ohbaby-server/src/runtime/daemon/stop.unit.test.ts#L161)期望无锁、无创建标识、同号 PID 存活且报告匹配 `confirmed` 时维护检查通过。第四问已确认收紧 CLI 升级时的判断，需要另测旧记录误拦的代价，保留手动停止不向同号进程发信号的保护。

## 同一个 PID 换了进程，升级还会访问旧端口吗

[Windows 现场](../../2026-12-27-desktop-lifecycle/improve-1/01-problem-analysis-and-current-state.md)先因缺少报告升级失败，随后 PID 22256 被分配给 `audiodg.exe`。旧记录没有系统进程创建标识。不能从进程名推断旧服务已退出，也没有证据表明现场发生过误发请求。

当前 [维护检查](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L390)核对磁盘上的 PID 和实例令牌，发现同号进程仍在时，共享服务会查询状态，非共享服务可能收到空闲停服请求。[两条请求都会携带认证信息](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L235)。[脚本升级](../../../../packages/ohbaby-cli/src/cli/commands/update.ts#L61)还会下载目标版本的安装脚本。Windows 在[准备前](../../../../packages/ohbaby-cli/install.ps1#L567)和[切换前](../../../../packages/ohbaby-cli/install.ps1#L588)、Unix 在[准备前](../../../../packages/ohbaby-cli/install.sh#L710)和[切换前](../../../../packages/ohbaby-cli/install.sh#L769)检查状态和锁。只改 CLI 仍可能在脚本里遇到同一个 PID。

2026-12-28 在 macOS ARM64 使用隔离目录和本机回环测试服务器，使用测试 PID、虚拟令牌和可控的创建标识，模拟有效的 `running` 记录。测试服务器仅记录请求路径和是否带认证头，统一拒绝请求。没有接触真实服务或真实凭据。下表中的标识差异是测试构造的，未强制操作系统复用 PID。

| 启动记录 | 当前脚本安装方式的 CLI 预检 | 单独调用现有 Unix 脚本检查 |
| --- | --- | --- |
| 共享服务，锁匹配，创建标识不同 | 向测试端口发出带认证头的状态请求，随后拒绝升级 | 拒绝 |
| 非共享服务，锁匹配，创建标识不同 | 向测试端口发出带认证头的空闲停服请求，随后拒绝升级 | 拒绝 |
| 共享服务，缺锁，创建标识不同 | 未发请求，拒绝升级 | 拒绝 |
| 共享服务，锁匹配，缺标识或标识相同，分别测试 | 两次均发出带认证头的状态请求，随后拒绝升级 | 均拒绝 |

另在 Debian 的 Node 24 容器里单独调用 `install.sh` 的 `check_daemon`。标识不同且有锁、标识不同且无锁、标识相同、旧记录缺标识四组都因同号进程存活而被拦截。未执行安装器。

[Windows npm 占用检查](../../../../packages/ohbaby-cli/src/update/windows-processes.ts#L74)会排除已核实的服务 PID。在 macOS 用模拟 Windows 进程列表复核，同号进程若恰好是安装目录里的另一个 ohbaby，错误地排除该 PID 会漏报占用。此次 Windows 主机离线，PowerShell 仅做代码核对，实际打包验证待补。

## 为什么 crashed 和 stopping 不能说明清理结果

[启动失败分支](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L140)可能先写 `crashed`，再尝试停止运行时和释放锁，没有走正常停服的报告写入流程。[停服分支](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L236)则在写入 `stopping` 的同时开始清理。清理失败时也可能写出 `crashed`。最终状态写入失败时，磁盘上可能一直保留 `stopping`。

2026-12-28 在 macOS ARM64 的六个临时目录中，使用真实 Supervisor 子进程和模拟运行时。每组分别在子进程仍存活、子进程退出后调用当前 CLI 脚本安装预检。进程仍存活时六组都被拦截，退出后的结果如下。

| 隔离测试条件 | 退出后状态 | PID 锁 | 清理报告 | 当前预检 |
| --- | --- | --- | --- | --- |
| 启动失败 | `crashed` | 无 | 无 | 拒绝 |
| 运行时清理失败，报告写入失败 | `crashed` | 无 | 无 | 拒绝 |
| 写出停止中状态后强制结束测试子进程 | `stopping` | 残留，身份匹配 | 无 | 拒绝 |
| 运行时清理成功，最终状态和报告写入失败 | `stopping` | 无 | 无 | 拒绝 |
| 运行时清理失败，最终状态和报告写入失败 | `stopping` | 无 | 无 | 拒绝 |
| 正常停服 | `stopped` | 无 | 匹配的 `confirmed` | 通过 |

第四、五组的清理结果相反，升级程序能看到的状态、锁和报告情况却相同。无法仅凭 `stopping` 判断是否还有任务。故障由测试注入，未执行安装器，未测量实际发生频率。

## 状态和锁为什么会来自两次运行

[服务启动](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L124)先取锁，再初始化运行时，最后写入 `running` 状态。进程在这期间退出，可能只剩新锁，也可能同时留有上一次服务的完整状态。[维护检查](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L398)当前会拒绝这两种情况。反过来，[全局与旧项目目录](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L98)都没有状态和锁时，会直接按空目录处理，没有检查单独留下的清理报告。

2026-12-28 在 macOS ARM64 使用临时配置目录和独立工作目录，运行 18 次 CLI 预检，再用连续启动的两个 Supervisor 子进程补测 3 次。使用模拟运行时，未执行安装器。

| 现场 | 次数 | 当前预检 |
| --- | --- | --- |
| 首次启动已取锁未写状态，分别在进程存活及强制结束后检查 | 2 | 均拒绝 |
| 全空，或只留 `confirmed`、`unconfirmed`、损坏的清理报告 | 4 | 均通过 |
| 只有已退出进程的有效锁，另有匹配的 `confirmed` 或 `unconfirmed` | 2 | 均拒绝 |
| 状态为 `stopped` 且无锁，分别缺少报告和具有匹配的 `confirmed` | 2 | 缺报告拒绝，匹配时通过 |
| 状态和锁来自两个已退出进程、同 PID 不同实例令牌、同令牌不同 PID | 3 | 均拒绝 |
| 状态损坏、空锁、报告损坏且另有状态和锁 | 3 | 均拒绝 |
| 全局缺状态和锁但旧项目目录有锁，或两次检查之间出现锁 | 2 | 均拒绝 |
| A 正常退出后检查，再启动 B，在 B 取锁未写状态时和强制结束 B 后分别检查 | 3 | A 正常退出时通过，B 取锁后和 B 退出后均拒绝 |

最后一组复现了状态属于 A、锁属于 B 的现场。即使两个进程都已退出，重复检查相同的文件仍会失败。A 的成功报告也无法说明 B 启动到哪一步。

## 空闲服务仍有客户端时，CLI 升级会不会断开连接

会。[升级预检](../../../../packages/ohbaby-cli/src/update/preflight.ts#L40)读取共享服务状态时只保留了桌面是否连接。[维护停服请求](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L526)没带原来的确认值。服务会拒绝中断任务或关闭正在使用的桌面，但允许结束空闲的前台命令。现有[子进程集成测试](../../../../packages/ohbaby-cli/src/update/preflight.integration.test.ts#L103)也验证了桌面退出、前台仍在时，升级预检能停掉服务。

2026-12-28 在 macOS 上直接调用 [SharedService 路由](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L230)，模拟连接和任务，替换实际退出回调。12 组结果如下。未运行安装器。

| 请求 | 组数 | 当前结果 |
| --- | --- | --- |
| 不带确认值，只有前台命令，或同时连着 Web 和远程 TUI | 2 | 均返回 200，前台收到停止通知 |
| 带原确认值，始终没有连接，或原有前台、Web 和远程 TUI 都没变 | 2 | 均返回 200 |
| 带原确认值，新增前台、Web、远程 TUI，或一个 Web 客户端换成另一个 | 4 | 均返回 409，连接总数相同也能识别替换 |
| 带原确认值，新任务开始、桌面在用、已有任务、其他进程有任务 | 4 | 均返回 409。查询状态时传 `mode: "update"` 才能提前看到其他进程的任务 |

另用当前代码的[非共享服务路由](../../../../packages/ohbaby-server/src/protocols/web/routes/system.ts#L29)模拟 4 组。空闲停服接口在忙碌或实例令牌不匹配时返回 409，空闲且匹配时返回 200。普通停止接口在模拟忙碌时仍返回 200，未调用空闲检查。前者[会检查工作和终端](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts#L700)，但无法核对连接变化。以上结果不代表逐个测试过历史发行版。

## 桌面更新何时会在清理异常后继续安装

2026-12-28 在 macOS、`c061da42` 下完成 15 组隔离检查。复用桌面测试里的临时配置目录、[测试子进程](../../../../apps/ohbaby-desktop/test/runtime.test.cjs#L100)和实际 [更新控制器](../../../../apps/ohbaby-desktop/src/update.cjs#L155)。用替身记录下载、窗口释放、CLI 同步和安装调用，未启动 Electron 窗口或真实安装器。下表“进入安装”仅表示调用了模拟的 `quitAndInstall`。

| 入口和条件 | 组数 | 当前结果 |
| --- | --- | --- |
| App 已连接，测试子进程正常退出，报告匹配且清理成功 | 1 | 返回 `stopped`，进入安装 |
| 同上，分别缺报告、报告为 `unconfirmed`、报告损坏、实例令牌不匹配、报告为 `confirmed` 但退出码为 1 | 5 | 均返回 `unclean, exited: true`，均尝试同步 CLI 并进入安装 |
| 启动失败后无服务句柄，无锁，用仍存活的测试进程 PID 分别写入四种状态 | 4 | `running` 和 `stopping` 被拦截。`stopped` 和 `crashed` 进入安装 |
| 无句柄，测试进程已退出，状态为 `crashed`，报告分别为成功、缺失、未确认、损坏 | 4 | 全部进入安装 |
| 初检无服务，模拟同步 CLI 期间写入指向存活进程的新锁 | 1 | 此时检测能看到活进程，更新器未再次检查就进入安装 |

[有服务句柄时](../../../../apps/ohbaby-desktop/src/runtime.cjs#L393)，退出码与报告共同决定结果，但[安装判断](../../../../apps/ohbaby-desktop/src/update.cjs#L196)允许进程已退出的所有 `unclean` 继续。[无句柄时](../../../../apps/ohbaby-desktop/src/main.cjs#L96)，[hasLiveDaemon](../../../../apps/ohbaby-desktop/src/runtime.cjs#L45)在无锁且状态为 `stopped` 或 `crashed` 时提前返回，不读清理报告。[同步完成后](../../../../apps/ohbaby-desktop/src/update.cjs#L229)还要写更新记录，随后直接调用安装器。

## 直接运行安装脚本会检查什么

2026-12-28 在 Windows 台式机（Windows PowerShell 5.1）和 macOS 上，各用独立临时目录运行 12 组[原版 PowerShell 脚本](../../../../packages/ohbaby-cli/install.ps1#L567)和[原版 Unix 脚本](../../../../packages/ohbaby-cli/install.sh#L710)测试。用离线 npm 测试包替代真实版本，核对退出码和实际的 `current` 指针。模拟安装目录、配置与用户目录彼此隔离。Windows 首轮临时 Node 版本检查失败，调整测试进程的环境变量后完整重跑。测试前后真实 CLI 指针均为 0.1.26，已清理测试目录。

| 每个平台的现场 | 组数 | 两端当前结果 |
| --- | --- | --- |
| 首装仅剩 `unconfirmed` 报告，或原进程已退、报告分别成功、缺失、未确认、损坏 | 5 | 全部切换到目标版本 |
| 准备安装期间，清理报告从成功变成未确认 | 1 | 仍切换版本 |
| 锁已消失，状态为 `stopped`、`crashed`，记录指向存活的测试进程 | 2 | 均切换版本 |
| `stopping` 的进程仍在、状态损坏、锁损坏、安装期间新增活进程锁 | 4 | 都返回失败，保留原版本指针 |

**无锁时仍可能是原进程。** 在 macOS 重放[第四问](02-optimization-plan-and-change-scope.md#L51)的三个 Supervisor 测试子进程。分别在释放锁后写报告前、写报告操作结束但进程未退、进程已退出时调用原版 `check_daemon`。9 次检查均放行，其中 6 次确认原进程仍存活。现有 [Unix 测试](../../../../tests/integration/cli/install-unix.integration.test.ts#L536)和 [Windows 测试](../../../../tests/integration/cli/install-windows.integration.test.ts#L317)把无锁终态的活 PID 当作复用，未区分这段正常收尾时间。

**Linux 对照。** 在断网的 Debian 容器中单独运行 10 组 Unix 检查，复现了无锁终态放行、清理报告不影响结果、活锁及损坏状态拦截。未在容器中执行完整安装。

**为什么脚本看不到用户的选择。** [CLI 先执行升级预检](../../../../packages/ohbaby-cli/src/cli/commands/update.ts#L221)，通过后才调用安装器。[执行脚本时](../../../../packages/ohbaby-cli/src/cli/commands/update.ts#L76)总会设置 `OHBABY_NON_INTERACTIVE=1`，手动确认后也是如此。单独运行脚本也可以使用该设置。它不能证明用户同意了某项风险。

## 清理成功后，旧进程是否一定已经退出

2026-12-28 在 macOS 重用第四问的 Supervisor 测试子进程。它完成正常清理、释放锁并写入匹配的 `confirmed` 报告后，测试刻意让它再存活 12.501 秒。此时原进程仍在，当前 CLI 预检却已通过。放开测试等待后才观察到退出。人为延迟只用于验证判断条件，不能据此推断正常停服会耗时 12 秒。等待时间、锁消失、报告成功都不能代替进程退出。

[写入状态的代码](../../../../packages/ohbaby-server/src/runtime/daemon/state-file.ts#L109)先写临时文件再改名，[清理报告](../../../../packages/ohbaby-server/src/runtime/daemon/state-file.ts#L90)则直接写目标文件。进程若在写入期间被中断，后者可能留下半截 JSON。这是代码里可见的风险，不能据此认定 Windows 当时缺失报告的具体原因。受管终端的三端回收结果见[桌面退出验证](../../2026-12-27-desktop-lifecycle/improve-1/01-problem-analysis-and-current-state.md#L79)。

## 存量非共享服务能否在升级前核实身份

复核仓库发布标签 `v0.1.24` 和 `v0.1.25`。两个版本的 `packages/ohbaby-server/src/runtime/daemon/types.ts` 都没有系统进程创建标识。`src/protocols/web/routes/system.ts` 的空闲停服接口先收认证头，再核对实例令牌与工作状态。`v0.1.26` 已支持共享服务，但[记录格式](../../../../packages/ohbaby-server/src/runtime/daemon/types.ts#L8)仍缺少系统创建标识。

[现有请求](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L235)发出后，服务才有机会校验令牌。因此，接口能拒绝错误实例，不代表发送前已确认收件方。磁盘上的锁与状态相符也不能排除 PID 已复用。这里核对了发布源码和[已有回环实验](01-problem-analysis-and-current-state.md#L71)，没有向真实旧服务发送请求。
