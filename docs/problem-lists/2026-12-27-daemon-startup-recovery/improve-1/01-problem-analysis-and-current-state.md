# 旧进程消失后，服务如何启动

[Windows 现场](../../2026-12-27-desktop-lifecycle/improve-1/01-problem-analysis-and-current-state.md)中，原服务进程先消失，随后系统把同一个编号分给音频进程。这是两种不同的启动条件。以下基于 `c061da42`。

- [桌面入口](../../../../apps/ohbaby-desktop/src/runtime.cjs#L66)和 [serve 入口](../../../../packages/ohbaby-server/src/runtime/daemon/main.ts#L719)在旧进程不存在时可继续走新实例启动流程。两者都要防止与活着的实例冲突。
- [FilePidFile.acquire](../../../../packages/ohbaby-server/src/runtime/daemon/pid-file.ts#L103)遇到旧锁时先判断进程是否存在，取得恢复锁后再读一次，只有持有者已退出才移除旧锁。没有旧锁时按正常流程竞争创建。进程查询被拒绝不能当作进程不存在。
- [Supervisor.start](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L114)取得锁后记录上次异常退出，再初始化服务。启动不要求上一次有成功清理报告。旧 CLI 打不开新数据库时仍会失败。
- [启动时处理消息](../../../../packages/ohbaby-server/src/runtime/daemon/main.ts#L199)先调用 [recoverAllInterrupted](../../../../packages/ohbaby-agent/src/runtime/prompt-scheduler/database-store.ts#L1065)，再找仍在排队的工作区。原持有进程已确认消失时，排队消息转为 `retained`，等待用户重发，运行中的消息转为 `interrupted`。这条结论只适用于这类消息，不涵盖其他进程持有的工作或独立后台任务。

## PID 相同，为什么还需要确认进程身份

[旧锁](../../../../packages/ohbaby-server/src/runtime/daemon/pid-file.ts#L205)只记录 PID、应用取锁时间和随机令牌。令牌能把状态文件与锁对应起来，无法证明系统现在把这个 PID 分给了谁。桌面 [readIdentity](../../../../apps/ohbaby-desktop/src/runtime.cjs#L66) 和服务端 [inspectServeTarget](../../../../packages/ohbaby-server/src/runtime/daemon/main.ts#L719) 都可能在真正争抢锁前受影响。只改锁文件的清理逻辑会漏掉这两个入口。

[健康检查](../../../../packages/ohbaby-server/src/protocols/web/routes/system.ts#L17)在缺少有效授权时返回 401。陌生监听者也能返回相同结果，向旧端口试发令牌存在泄露风险。端口拒连也可能发生在服务正常收尾期间。

### 2026-12-27 进程身份读取验证

| 环境 | 只读验证 | 结果 |
| --- | --- | --- |
| Windows x64，真实 CLI 0.1.26 安装目录 | 用系统 Node 加载包内 Koffi，调用 `OpenProcess` 和 `GetProcessTimes`，比较自身和临时子进程 | 加载和绑定单次约 13.7 ms，随后读取自身 100 次共约 1.7 ms，结果稳定，两个进程创建时间不同 |
| macOS ARM64 | 用现有 [readProcessIdentity](../../../../packages/ohbaby-agent/src/shell/process-identity.ts#L155) 读取自身和临时子进程 | 首次约 32.5 ms，重复读取相同，两个进程标识不同 |
| Windows 上的 Ubuntu 22.04 WSL2 | 读取系统启动 ID 和 `/proc/<pid>/stat` 的进程启动时刻 | 两个进程的系统启动 ID 相同，进程启动时刻不同，自身复读一致 |

以上只验证读取可行性。计时是单次样本，未测成品启动增量。没有强制系统复用 PID，也未验证受保护进程一定可读。实际复用证据来自先前 Windows 现场。

## 没有 startToken 的旧服务怎样退出

[CLI 前台](../../../../packages/ohbaby-cli/src/cli/foreground.ts#L206)收到 Ctrl+C 后断开前台连接，Web 和远程 TUI 接入也会关闭。桌面和已提交的任务可能继续运行。[共享服务](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L96)在最后一个控制端断开约 400 ms 后检查是否空闲，[有工作时继续等待](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L241)。因此前台命令返回不代表后台已退出。

2026-12-27 在 macOS 使用本地构建的 0.1.26 CLI、独立临时目录和真实服务进程测试。先启动空闲前台，向前台发送 SIGINT，约 457 ms 后观察到锁消失、状态 stopped、清理 confirmed。把隔离目录中的旧锁和 running 状态指向一个临时进程，等该进程自然退出后重新启动，成功取得新的实例令牌。再次断开后约 449 ms 观察到正常停服。此测试未重启电脑，也未模拟同号进程仍活着时的自动接管。

[桌面入口](../../../../apps/ohbaby-desktop/src/main.cjs#L155)目前在一般启动失败时提供检查更新和退出。[桌面启动器](../../../../apps/ohbaby-desktop/src/runtime.cjs#L120)和 [CLI 启动器](../../../../packages/ohbaby-cli/src/cli/foreground.ts#L15)都能通过与自己启动的子进程之间的 IPC 接收就绪通知。CLI 当前只返回诊断路径，未保留用于后续核对的子进程身份。

## 桌面有两种不同的提示

- [应用退出](../../../../apps/ohbaby-desktop/src/main.cjs#L55)时，如果服务拒绝停止，当前代码调用 `showErrorBox` 提示忙碌。Windows 截图对应这个分支。macOS 按 ⌘Q 也可能走到这里，点红叉通常只关窗口。退出确认归 P1。
- [应用启动](../../../../apps/ohbaby-desktop/src/main.cjs#L155)时，三端都先启动或连接服务，成功后才创建主窗口。普通启动失败已有原生弹窗，按钮为“检查更新”和“退出”。当前版本没有本轮拟议的身份冲突重试框。数据库过新、版本不兼容和更新未完成另有处理。
- [桌面语言模块](../../../../apps/ohbaby-desktop/src/language.cjs#L5)可直接读取桌面文案和用户语言设置，启动阶段不用等待 Web 服务。已有“重试”和“退出”译文。

## 匹配报告写明 unconfirmed 时发生了什么

[Windows 现场](../../2026-12-27-desktop-lifecycle/improve-1/01-problem-analysis-and-current-state.md)缺少对应报告。另一次在最小 Debian 镜像中，缺少 `/bin/ps` 导致终端清理报错，服务退出码为 1，报告写明 `unconfirmed`。后者说明上次清理没能得到确认，无法单凭它判断现在还有没有进程在运行。

[停服代码](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L249)先根据运行时的清理结果写入最终状态，随后还要处理日志和释放锁等步骤。因此不能仅凭 `crashed` 或 `stopped` 推断完整清理结果。[报告匹配](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L341)会核对 PID 和实例令牌。[状态文件](../../../../packages/ohbaby-server/src/runtime/daemon/state-file.ts#L90)固定覆盖写入最近一次报告，启动时还会清扫旧格式报告。这沿用了[原来的单文件设计](../../2026-11-19-daemon-lifecycle-cleanup/improve-1/02-optimization-plan-and-change-scope.md)。

2026-12-27 在 macOS 临时目录用真实 Supervisor 启停进程，给模拟运行时的停止回调注入一次清理错误，再启动本地构建的 0.1.26 CLI。没有创建实际残留任务，也没有运行安装器。

| 阶段 | 实测结果 |
| --- | --- |
| 第一个进程退出 | 退出码 1，状态 `crashed`，报告与实例匹配且为 `unconfirmed`。维护检查返回 `blocked` |
| 用同一目录运行 `ohbaby serve` | 启动成功，实例令牌已改变。此时旧报告仍在 |
| 新服务空闲时断开前台，等待正常退出 | 状态 `stopped`，报告已被新实例的 `confirmed` 覆盖。维护检查返回 `stopped`，没有核验前一次错误是否消除 |

## 并发启动时的两处差异

[桌面使用说明](../../../../apps/ohbaby-desktop/README.md#L20)已经规定同一配置目录只运行一个服务，App 与 Web 可以共用它。[FilePidFile.acquire](../../../../packages/ohbaby-server/src/runtime/daemon/pid-file.ts#L103) 用独占创建决定谁取得锁，清理失效锁时另有短期恢复锁。两个启动器可能各自拉起临时子进程，只有拿到锁的进程才能初始化服务。

[桌面 readIdentity](../../../../apps/ohbaby-desktop/src/runtime.cjs#L66) 只在进入等待循环前读一次锁，之后只读状态。桌面解析空锁时直接报错。[CLI 的 inspectServeTarget](../../../../packages/ohbaby-server/src/runtime/daemon/main.ts#L719) 每轮复读两份记录，遇到写了一半的锁还会按 [readForStartup](../../../../packages/ohbaby-server/src/runtime/daemon/pid-file.ts#L171) 的规则等 25 ms 再读一次。两端若看到旧状态的 PID 仍存活但与新锁不符，都可能提前拒绝，需要结合第二问的进程身份判断。

2026-12-27 在 macOS 使用隔离目录对照测试。

| 条件 | 结果 |
| --- | --- |
| 空目录、已有失效锁各一次，同时运行桌面 `startRuntime` 与本地构建的 0.1.26 CLI | 两次都连到同一地址，锁与状态对应同一实例。断开桌面后前台仍在，最后断开前台，服务正常停止且清理报告匹配 |
| 模拟第一次读到空锁，5 ms 后写完整锁和状态 | 桌面只读一次锁，报运行时数据无效。CLI 的启动检查复读后返回就绪 |
| 模拟等待期间 PID 数字不变，锁令牌和状态一同换成新的有效记录 | 桌面仍用原来的锁，提示正在启动或停止。CLI 的启动检查复读后返回就绪 |

第一组使用真实服务和桌面运行时代码，没有打开 Electron 窗口。后两组在独立测试进程中控制文件读写时序，没有触发系统实际分配同一 PID，也没有向模拟端口发送请求。它们说明存在误报窗口，不能用来推断现场出现频率或解释 Windows 原始的启动耗时。

## 45 秒到了，为什么当前版本还在等待

[桌面启动器](../../../../apps/ohbaby-desktop/src/runtime.cjs#L170)和 [CLI 启动器](../../../../packages/ohbaby-cli/src/cli/foreground.ts#L35)各自为子进程的就绪通知设置了 45 秒定时器。到时启动器断开与子进程的通信，停止等待这条通知。外层捕获错误后，桌面又执行 [readIdentity](../../../../apps/ohbaby-desktop/src/runtime.cjs#L228)，CLI 再次调用 [inspect](../../../../packages/ohbaby-cli/src/cli/foreground.ts#L80)。这次复查还有自己的等待时间。后续连接和页面校验也各有超时。因此现有代码可能在 45 秒后继续接入。

2026-12-27 在 macOS 的独立临时目录中，让本地 0.1.26 服务写好 PID 锁后暂停 46 秒再继续。测试脚本只在测试子进程里延迟文件写入返回，未修改安装文件或产品代码。两端从各自测试开始计时。

| 入口 | 观察到启动通信断开 | 实际结果 |
| --- | --- | --- |
| 桌面运行时 `startRuntime` | 45.036 秒 | 46.585 秒仍接入成功 |
| CLI `ohbaby serve --no-open` | 45.389 秒 | 46.897 秒打印就绪，随后测试主动断开前台 |

另起一个无任务、无客户端接入的共享服务，从就绪到退出约 30.016 秒，退出码 0，清理结果为 confirmed。[共享服务](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L67)会在启动后约 30 秒检查是否空闲，已有控制连接全部断开后约 400 ms 检查一次。[空闲检查](../../../../packages/ohbaby-server/src/runtime/daemon/shared-service.ts#L229)仍会核对连接和工作。[检查定时器](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts#L1771)在服务初始化到相应步骤后才启用。卡在更早步骤的进程没有这项保证。

这是延迟注入下的基线。计时覆盖桌面运行时和真实 CLI，未打开图形窗口或浏览器，不能据此推算实际冷启动耗时。

## 状态文件损坏时，桌面和 CLI 的判断不一致

[服务端状态解析](../../../../packages/ohbaby-server/src/runtime/daemon/state-file.ts#L21)遇到不支持的状态或缺少必需字段时，可能返回 `undefined`。文件不存在时也返回同一个值。[CLI 启动检查](../../../../packages/ohbaby-server/src/runtime/daemon/main.ts#L731)因此可能看不到仍然有效的 PID 线索。[桌面](../../../../apps/ohbaby-desktop/src/runtime.cjs#L66)直接读取 JSON 的状态和 PID，部分场景能拦住，空对象却仍会被忽略。[已有停服检查](../../../../packages/ohbaby-server/src/runtime/daemon/stop.ts#L70)会在读不到有效记录时核对文件是否存在。

2026-12-27 在 macOS 临时目录中，分别运行桌面 `startRuntime` 和本地构建的 0.1.26 CLI，每个入口各测以下八组。测试仅修改测试目录，成功启动的服务均正常退出。活 PID 指向测试进程，没有运行第二个真实业务服务。

| 模拟现场 | 桌面运行时 | CLI |
| --- | --- | --- |
| 状态是空对象 `{}`，无锁 | 启动并覆盖 | 启动并覆盖 |
| running 指向活 PID，缺少认证字段，无锁 | 拒绝，保留原记录 | 启动并覆盖 |
| 同上，另有一把持有者已退出的锁 | 拒绝，保留原记录 | 启动并覆盖 |
| 状态 JSON 截断，锁持有者已退出 | 拒绝 | 拒绝 |
| 状态和锁分别指向两个已退出的进程 | 启动 | 启动 |
| 缺少状态，只有一把持有者已退出的锁 | 启动 | 启动 |
| 只有持续为空的锁 | 拒绝 | 拒绝 |
| 完整 running 状态指向活 PID，缺锁 | 拒绝 | 拒绝 |

第三组说明一把失效锁不能排除另一份文件中仍有活实例的线索。测试证明了启动判断和覆盖行为，未证明真实现场出现过两个服务同时写库。

[恢复锁](../../../../packages/ohbaby-server/src/runtime/daemon/pid-file.ts#L130)只在接管失效锁时使用。当前等待上限为 2 秒，失败后提示核实进程并手动删除文件。另有两条容易漏掉的路径。[启动异常处理](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L140)通常会写入 `crashed`，因此不能只在记录诊断时拦截损坏文件。[桌面启动失败分支](../../../../apps/ohbaby-desktop/src/main.cjs#L159)先等待上次更新检查，可能推迟提示。[上次更新查询](../../../../apps/ohbaby-desktop/src/update.cjs#L14)会清理已处理的标记，重试时需要复用查询结果。
