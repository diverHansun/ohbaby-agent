# 02 方案与改动面

> 本文是交给实施会话的契约。决定的来源见 [00](00-discussion.md)，问题编号见 [01](01-problem-analysis-and-current-state.md)，验收见 [04](04-test-and-acceptance.md)。

> Web 和 App 共用一个 daemon。升级前要看当前任务、前台命令和客户端连接。谁最先启动 daemon，不能决定现在能否停止它。

## 2.1 方案总览

**平时升级**

```
检查到新版本 → 侧栏显示 "Update to 0.1.27"
  └─ 点击 → 打开更新窗口 → 点 "Update and restart"
       1. 下载新版 App，显示进度，校验 SHA-512
       2. 检查后台服务
            有任务或内置终端 → 保留安装包，等待用户重试，不能强制升级
            空闲且正在共享 → 用户确认 "Stop service and update" 后复查并停服
            空闲且只有 App → 更新窗口仍打开时直接复查并停服
       3. 仅当已安装的终端 CLI 版本低于目标时，运行 ohbaby update <目标版本> -y
            未安装、无法确定版本、已同版或更新 → 跳过。同步失败 → 记录并继续
       4. 安装新版并只重启 App，不恢复 Web 和远程 TUI 接入
       5. 新版启动后核对版本，提示未完成的升级项
```

**CLI 先升级，旧 App 打不开数据库**

```
App 启动 → 后台服务以退出码 78 结束（数据库比程序新）
  └─ 不打开主窗口，直接打开更新窗口，说明原因
       有新版 App → 同上面的 1、3、4 步
       没有新版 App → 提供 "Try again" 和 "Quit"
```

## 2.2 设计决策

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 更新组件 | electron-updater，固定版本 6.8.9 | 三个平台都支持，三个参考项目在用 | 自写下载和替换程序 | App 多一个运行时依赖 |
| macOS 签名（**难以逆转**） | 固定的自签名证书，有效期 20 年 | 免费，实测可更新（01 的 1.4 节） | 继续用临时签名；自写替换程序 | 首次安装仍会被系统拦截；证书丢失或更换后，用户要手动重装一次 |
| 状态归属 | 只在主进程，Web 只显示 | 后台服务停止后界面仍可用 | 放在 Web 或后台服务里 | 桌面桥要多传一份状态 |
| 更新窗口 | App 自带的本地页面 | 数据库不匹配时 Web 打不开（P5） | 在 Web 里做进度界面 | 多一个小页面 |
| 退出时自动安装 | 关闭 | 要先同步 CLI；Ubuntu 会突然弹出密码框 | 开启 | 下载后没重启就退出的用户，下次要再点一次。安装包有本地缓存，校验通过就不重复下载 |
| 自动重启的条件 | 更新窗口仍打开且后台空闲。共享服务还需用户确认停服 | 保护正在执行的任务，避免意外断开其他客户端 | 下载完总是重启 | 取消或关闭窗口后要再点一次 |
| CLI 升级的位置 | 停止服务之后、安装 App 之前 | `ohbaby update` 会检查后台服务，放在新 App 启动后会互相冲突 | 由新版 App 启动后执行 | 安装前多等一会儿 |
| CLI 升级失败 | 不影响 App 升级 | CLI 自己的提示能让用户恢复（01 的 1.5 节） | 任一失败就整体停止 | 可能短时间内版本不同 |
| 多份 CLI | 只处理 PATH 中的第一份 | 它就是用户输入 `ohbaby` 时运行的那份 | 逐个升级 | 其他旧版本保持不变 |
| 识别数据库过新 | CLI 新增退出码 78 | App 和自带的 CLI 同版本，约定简单可靠 | 匹配错误文字；App 自己读数据库 | CLI 遇到该错误时，退出码由 1 变为 78。不用 3，因为 Windows 程序异常中止时也可能返回 3 |
| 停止服务之后失败 | 重启整个 App | 旧窗口绑定了已停止的服务，无法继续使用。ZCode 也这样处理 | 在进程内重新启动服务和窗口 | 界面会关闭再打开 |
| 安装是否成功 | 下次启动时核对版本 | Windows 安装程序启动后 App 已退出，Ubuntu 的安装命令可能误报成功 | 只依赖更新组件的返回值 | 用户数据目录多一个小文件 |

## 2.3 分阶段实施

前置：`codex/desktop-v0.1.25` 已合进 main。四个 Stage 都属于 improve-1，**一起在 v0.1.26 发布**。

### Stage 1：CLI 升级和卸载时保护正在运行的 App

解决 P6，可以独立完成。

- `packages/ohbaby-server/src/runtime/daemon/stop.ts` 的 `inspectDaemonForMaintenance` 识别当前 App 是否在线。兼容旧版独占服务的 `desktop` 标记。共享模式下，App 后加入也要识别。
- `packages/ohbaby-cli/src/update/preflight.ts` 发现 App 仍在使用服务就返回失败，不发停止请求。检查放在 Windows 进程检查之前。提示用户 `The ohbaby desktop app is running. Quit it and try again. To update, you can also use Settings > About in the app.`
- `packages/ohbaby-cli/src/update/windows-processes.ts`：查询时带上 `ExecutablePath`。不在当前 npm 安装目录里的 `ohbaby.exe` 不算阻碍，路径读不到时仍按阻碍处理。App 停掉服务后才能成功调用 npm 版的 `ohbaby update`。
- 手动升级和卸载显示该提示后结束。TUI 的自动升级显示提示后照常进入 TUI，沿用现有的“文件未改动就继续”规则。
- `packages/ohbaby-cli/src/cli/exit-codes.ts` 增加 `databaseNewer: 78`，`bin.ts` 识别到 `DATABASE_NEWER_THAN_PROGRAM` 时返回它。`run` 和 TUI 的退出码也会一起改变。
- 同步修改断言旧行为的测试：`bin-startup-update.unit.test.ts`、`windows-processes.unit.test.ts` 和 `tests/integration/cli/packaging-smoke.integration.test.ts`。

完成定义：04 的 A1–A4 通过。

### Stage 2：签名与更新清单

解决 P2、P3。

**证书**

- 由用户在自己的电脑上生成一张代码签名用途的自签名证书，有效期 20 年。私钥保存一份离线备份，再以加密的 `.p12` 存入 GitHub Actions secrets。**私钥和密码不进仓库，也不发到聊天。**
- 证书指纹写进仓库，作为打包检查的预期值。
- `desktop.yml` 的 macOS 任务用 `CSC_LINK` 和 `CSC_KEY_PASSWORD` 传入证书，由 electron-builder 建临时钥匙串并导入。`CSC_LINK` 只传给 macOS 任务，因为 Windows 打包也会读取它。没有证书时不要传空值。
- 工作流另外在这台临时打包机的系统钥匙串里，把证书设为代码签名可信，让 electron-builder 能找到它。写入用户级信任会弹出授权框，任务会卡住。具体命令要在 CI 上验证。
- 提供证书时，`mac.identity` 使用该证书，并设置 `mac.forceCodeSigning: true`，找不到证书就直接失败。本地开发没有证书时仍用 `"-"`。
- 打包后运行 `codesign -d -r-`，确认指定要求包含预期指纹，不符就让任务失败。没有证书的构建只能用于开发，不能发布。

**清单**

- `electron-builder.config.cjs` 的 `publish` 明确写出 `provider: github`、`owner: diverHansun`、`repo: ohbaby-agent`，命令仍带 `--publish never`。这样会生成 `latest*.yml` 和安装包内的 `app-update.yml`，但不会上传。
- 打包时可用环境变量把更新地址换成本地 HTTP 服务，只供测试包使用。
- `desktop.yml` 在打包后检查安装包内容：`app-update.yml` 指向 GitHub；Linux 包里的 `package-type` 是 `deb`，否则更新组件会选错安装方式。
- `desktop.yml` 的产物增加 `latest*.yml` 和 `*.blockmap`。
- 新增 `scripts/check-desktop-release.mjs`，检查文件齐全、版本一致，并核对清单中的 SHA-512。

一个 Release 应包含：

| 平台 | 安装包 | 清单 |
|---|---|---|
| macOS ARM64 | DMG、ZIP | `latest-mac.yml` |
| Windows x64 | EXE | `latest.yml` |
| Ubuntu x64 | DEB | `latest-linux.yml` |
| Ubuntu ARM64 | DEB | `latest-linux-arm64.yml` |

另附 `SHA256SUMS`，以及打包时生成的 `*.blockmap`。

完成定义：04 的 B1–B3 通过。

### Stage 3：应用内升级

解决 P1、P4、P7。

**主进程**（`apps/ohbaby-desktop/src/`）

- `update.cjs`：封装 electron-updater，设置 `autoDownload = false`、`autoInstallOnAppQuit = false`。状态为 `idle`、`checking`、`available`、`downloading`、`ready`、`installing`、`error`，附带版本、进度和错误文字。
- 检查：启动 10 秒后一次，之后每 4 小时一次。处于 `downloading`、`ready` 或 `installing` 时不检查，避免目标版本被换掉。CLI 的目标版本取自已下载的安装包。设置了 `OHBABY_NO_UPDATE_CHECK=1` 时不自动检查，手动检查不受影响。注意 `runtime.cjs` 只给子进程设置了该变量，主进程读取的是用户自己的环境。未打包的开发版不检查。
- macOS 上，App 不在“应用程序”文件夹时（例如直接从 DMG 运行），先提示用户移动，不开始下载。
- 安装前先按下节规则检查使用情况。只有满足停服条件，才调用 `runtime.cjs` 的 `stop()`。它返回以下三种结果。

  | 结果 | 含义 | 升级时的处理 |
  |---|---|---|
  | `busy` | 服务有任务、内置终端或无法确认空闲 | 回到 `ready`，说明原因，不同步 CLI，不安装 |
  | `stopped` | 正常停止 | 继续 |
  | `unclean` | 已接受停止请求，但退出异常或超时 | 进程已退出就继续，CLI 同步预计会失败；进程仍在就不安装，显示错误并提供重启 |

  请求发出前就出错时，按 `busy` 处理。

- 服务停止后清空 `service`，**销毁**主窗口，只留更新窗口。先显示 `Installing…`，再同步 CLI，最后调用 `quitAndInstall(true, true)`。Ubuntu 要先说明接下来需要输入密码，因为安装期间界面不会刷新。
- 调用 `quitAndInstall` 之前，在用户数据目录写入 `update-pending.json`，记录目标版本和 CLI 同步结果。
- 服务停止后，App 仍在运行时发生的失败，都显示错误并提供 `Reopen ohbaby`，执行 `app.relaunch()` 和 `app.exit(0)`。macOS 的签名校验发生在调用 `quitAndInstall` 之后，因此要继续监听 `error` 事件。
- App 每次启动时读取 `update-pending.json`，处理后删除：
  - 当前版本低于目标版本：提示 `The update didn't finish.`，提供重试。这能覆盖 Windows 安装程序启动后的失败，以及 Ubuntu 误报成功的情况。
  - 仅在实际尝试过同步 CLI 的升级后，重新核对 `ohbaby --version`。确认 CLI 仍低于当前 App 版本时，提示一次 `The terminal version wasn't updated. Quit ohbaby, then run ohbaby update.`。首次安装没有这项升级记录，不弹提示。

**共享服务的升级确认**

下载校验通过且更新窗口仍打开时，或用户点击 `Restart to update` 时，按以下顺序检查。等待确认时，其他客户端可以继续工作。

1. **先看任务。** 有运行中或排队的任务、待处理的 Steer、待审批或待回答的请求，或有未关闭的内置终端时，保留安装包，说明原因。用户处理完后再点 `Restart to update`。不提供强制升级选项。
2. **再看谁在使用。** 只要前台 `ohbaby serve` 还在运行，或有 Web、远程 TUI 连接，就在更新窗口说明将结束前台命令并断开相应连接。即使使用了 `--no-open` 且没有客户端，也需要确认。用户选择 `Cancel` 或关闭窗口，服务和连接保持不变，安装包留在 `ready`。只有 App 在使用空闲服务时跳过这次确认。
3. **停服时复查。** 用户点 `Stop service and update` 后，或无需二次确认时，由 daemon 在暂停接收新任务后复核实例、共享状态和空闲情况。复用 `/api/shutdown/idle` 的检查。新任务已开始就恢复正常服务，回到 `ready`。目标实例或需要确认的范围发生变化时重新检查，不能沿用旧确认。不得回退到强制停服。
4. **停服后升级。** 确认原 daemon 已退出后，才同步 CLI、安装并重启 App。手动 `ohbaby serve stop` 的中断任务选项不适用于升级。取消、检查失败或重试时不重复下载已校验的同版本安装包。
5. **升级后只恢复 App。** 新版沿用日常启动流程，启动或复用同版本的本机 daemon。不重新执行旧的前台命令，不回放其启动参数，不自动打开浏览器或开放 Web 和远程 TUI 接入。用户重新执行 `ohbaby serve` 时，按首次前台启动的规则开放接入，`--no-open` 仍然有效。

在第 2 步的停服确认中提前说明恢复方式，沿用同一个确认窗口。建议文案为 `After the update, only the desktop app will restart. Run ohbaby serve again to use the web app or connect a remote TUI.`

**窗口与退出**

- `second-instance` 和 `activate` 在启动时就注册。升级进行中，再次打开 App 或点击程序坞图标都聚焦更新窗口。
- `installing` 阶段不能关闭更新窗口，也不响应普通退出，避免 CLI 装到一半。
- 交给安装程序时必须放行。macOS 会先关闭全部窗口再退出，此时拦截关闭会让安装停住。

**CLI 同步**（`cli-sync.cjs`）

- App 使用自带运行时，不安装或注册 `ohbaby` CLI。Linux 保留已有的桌面启动命令 `ohbaby-desktop`。安装、启动和升级都不修改用户的 PATH 或 Shell 启动文件。首次启动不弹升级提示，保留正常的后台更新检查。
- About 页和升级流程共用版本检测。主进程按 PATH 顺序查找第一个外部 `ohbaby`，用 `ohbaby --version` 读取版本。排除 App 自身的可执行文件和内置运行时。macOS 和 Linux 读取登录 Shell 的 PATH 仅用于当前进程及其子进程。
- 找不到外部 CLI 或无法可靠读取版本时跳过同步，不尝试安装。已同版或版本更高时保持不变。
- 版本低于目标时，用检测到的同一个程序运行 `ohbaby update <版本> -y`。为这次调用设置 `OHBABY_NO_MODIFY_PATH=1`，让现有的 `install.sh` 和 `install.ps1` 跳过 PATH 配置。清除 `ELECTRON_RUN_AS_NODE`、`OHBABY_DESKTOP` 和 `OHBABY_DESKTOP_KEY`，保留 `OHBABY_HOME`。
- 版本号只接受更新清单中的合法 semver，参数以数组传递，不拼接 Shell 命令。Windows 的 `.cmd` 启动器需要单独处理。
- 最多等 5 分钟。超时后继续升级 App，**不强行结束 npm**，以免留下装了一半的 CLI。为此子进程要独立运行（`detached` 加 `unref`），输出写入日志文件，不用管道。
- 结果写入 `update-pending.json`，由新版 App 按上面的启动核对规则处理。

**更新窗口**（`update-window.cjs`、独立的页面和 preload）

- 显示版本、Release 说明链接、进度、错误和一个主按钮。装有旧版 CLI 时，说明会一并升级。
- 下载时可以关闭窗口，下载会继续。
- 使用独立的 session。主窗口在默认 session 上拦截所有非本机服务的页面，会影响更新窗口。
- 开启 `contextIsolation` 和 `sandbox`，只接受本窗口发来的固定几种操作，不接受页面传来的网址或版本号。

**Web 入口**（`apps/ohbaby-web`）

- `ohbaby-desktop.d.ts` 和 `preload.cjs` 增加 `update`：读取状态、订阅状态、打开更新窗口。
- 侧栏的 Settings 上方增加一行，沿用现有导航项样式：`Update to 0.1.27`、`Downloading 43%`、`Restart to update`。没有更新时不占位置。
- Settings → About 保留原有目录信息。Version 行显示 App 版本和 `Check for updates`。打开 About 时读取外部 CLI 版本。未安装、同版、查询失败或超时时，不显示 CLI 行或警告。
- 只有确认版本不同，才在 Version 行附近显示一条提示。CLI 较旧时显示版本并提示退出 App 后运行 `ohbaby update`。CLI 较新时显示版本并引导检查 App 更新，不建议降级 CLI。再次打开 About 时重新检测，版本一致后提示消失。
- 没有桌面桥或没有 `update` 时都不显示，浏览器里的 Web 不变。

完成定义：04 的 C1–C18 通过。

### Stage 4：共享服务、启动恢复与发布

**复用已有 daemon 时的版本检查**

| 入口 | 版本规则 |
|---|---|
| App | App 自带的运行时与 daemon 必须同版。App 较旧时提供升级入口，不能直接连接新版 daemon |
| `ohbaby serve` | 同版正常复用。CLI 较旧且新版 daemon 支持现有的前台接入操作时，允许复用并打开 Web。CLI 较新时不能直接连接旧 daemon |
| 远程 TUI | 连接前校验版本，要求与 daemon 完全一致。即使同一份旧 CLI 可以打开 Web，也不能据此接入远程 TUI |
| 默认 TUI | 独立运行，不复用 daemon，继续执行数据库版本检查 |

- 只在 `serve` 启动 Web 的路径上放宽判断，不放宽其他命令的版本规则。比较语义化版本，无法核实版本或前台接入能力时不使用例外。保留服务身份、认证、地址和端口检查。
- 跨版本时由正在运行的新版 daemon 提供页面、静态资源和会话数据。旧 CLI 只负责请求开放入口、维持前台命令和按需打开浏览器。不得加载旧版 Web 资源、启动第二个 daemon、改写数据库或停止现有服务。
- 版本不匹配且不适用例外时，显示双方版本和下一步操作。保留正在执行的任务，不静默替换后台。需要切换到新版 daemon 时，须先确认服务空闲，再由用户确认替换。

**前台服务与浏览器**

- 同一配置目录已有同版本的本机 daemon 时，App 直接连接。App 启动时不打开浏览器。两端共用同一服务，不中断已有任务，也不因另一端在线而触发升级。
- 区分“daemon 已启动”和“已有前台命令在提供服务”。仅 App 在运行时，第一个 `ohbaby serve` 复用 daemon，开放 Web 和远程 TUI 接入并留在前台。无论 daemon 由谁启动，只有首次开放接入的命令默认打开一次浏览器。`--no-open` 跳过这一步。
- 已有前台命令时，后续相同的 `ohbaby serve` 只输出 `ohbaby serve is already running at <url>`，使用现有服务的实际地址，成功退出。不打开浏览器，不改变接入状态。即使第一个终端用了 `--no-open` 或浏览器标签已关闭，也遵守这条规则。
- 沿用已有的 daemon 启动锁。由 daemon 一次决定哪个前台命令取得接入控制权，只有取得控制权的命令能打开浏览器或关闭入口。跟踪该命令的实际连接，避免进程异常退出后留下“正在运行”的标记。其他终端退出不影响服务。
- 仅 App 在使用时，退出 App 后空闲的 daemon 自动退出。App 退出和关闭浏览器标签都不影响仍在前台运行的 `ohbaby serve`。
- 在前台 `ohbaby serve` 按 Ctrl+C 后，关闭 Web 和远程 TUI 的接入入口并断开现有连接。入口关闭期间后台拒绝它们接入；已打开的网页会继续重试，约 10 秒后显示全页断线遮罩，入口重新开放后自动恢复。保留 App 的连接和正在执行的任务。即使没有 App，也让任务继续执行。再次运行 `ohbaby serve` 时恢复接入。默认 TUI 不经过 daemon。不要把终端的中断信号直接转给共享 daemon。

**手动停止共享服务**

`ohbaby serve stop` 作用于整个共享 daemon。它可以从任意终端执行。按以下顺序检查，命中第一项就按该项处理。

| 服务当前状态 | 处理 |
|---|---|
| 有任务在执行或排队、等待审批或回答，或有未关闭的内置终端 | 说明受影响的客户端、任务和内置终端，要求确认 |
| 服务空闲，但 App 仍在运行或有远程 TUI 连接 | 说明将退出哪些客户端，要求确认。macOS 只关闭 App 窗口但应用仍在运行时也要确认 |
| 服务空闲，只有 Web 连接或没有客户端 | 直接停服 |

- 提示使用 `Continue? [y/N]`。需要确认时，只有用户明确同意才继续。回车、拒绝、取消或无法交互都保留服务和任务。确认前不输出 `daemon stopping`。
- 判断依据是当前仍在使用服务的客户端和任务。默认 TUI 不连接 daemon，不计入提示，也不随 daemon 退出。停服前由后台复核目标实例和受影响的范围，避免等待确认期间误停新实例或中断未提示的任务。
- 停服时结束前台 `ohbaby serve`，中断已确认停止的任务并关闭内置终端。App 正常退出，远程 TUI 结束连接，Web 约 10 秒后显示全页 `Disconnected` 遮罩。本次主动停服不触发 App 自动拉起后台。
- 此确认只适用于用户手动执行的 `ohbaby serve stop`。升级流程不能使用这条命令强制停服，CLI 升级的 `-y` 不代表用户同意中断任务。

**同一 daemon 内的自然接手**

以下规则适用于 Web、App 和通过 `--remote-port` 连接该 daemon 的远程 TUI。远程 TUI 使用现有认证和事件订阅机制，支持查看实时进度。

- 以会话为单位。任务、排队消息或 Steer 尚未处理完时，发起端保留操作权。其他窗口可以查看进度和编辑草稿，输入框附近显示 `This session is running in another window.`。后台同时校验操作权，冲突的消息保留在草稿中，不自动排队或重发。会话空闲后解除占用。
- 明确退出或按 Ctrl+C 断开接入时，立即释放相应客户端的操作权。意外断线沿用现有 5 秒重连时间，期间原端恢复连接可继续操作。切换会话、浏览、刷新快照或编辑草稿都不会取得操作权。
- 释放后，其他已授权且选中同一会话的客户端可以直接操作。由后台在接受首个有效操作时一并确定接手方，例如发送消息、Steer、停止任务或回答待处理请求。无效请求不占用会话。无需指定接手窗口，也不弹出确认框。
- 任务和已提交的消息留在原 daemon。接手方能处理仍有效的审批和可转交的问询。接手不自动批准请求。校验当前操作权、会话和原请求标识，防止原端重连或迟到的旧请求改变新状态。已处理的请求不得重复生效。

**默认 TUI 与其他进程共用会话**

- 保留默认 TUI 的进程内运行方式。没有 daemon 时也能独立工作。默认 TUI 不订阅其他进程的实时输出，也不接管另一个进程正在执行的任务。
- 同一数据库内，按会话判断是否可操作。复用 SQLite 中的任务和消息记录，在接受消息时一并检查占用。执行中、等待审批或回答、还有排队消息或待处理 Steer 时，其他进程只能查看已保存的内容和编辑草稿。连续两轮之间有待执行消息时也保持占用。不同会话可并行。
- 两边同时发送时，只接受一方的请求。另一方看到 `This session is running in another window.`，保留草稿，不把消息写入待执行队列，也不自动重试。发起端仍可正常排队和 Steer。
- 重新打开会话或占用结束后再次提问时，先从数据库读入已提交的最新历史。若窗口一直开着，也要让下一次模型请求包含另一端已完成的对话。刷新历史时保留本地草稿，避免丢失或重复消息。

**启动恢复（P5）**

- `runtime.cjs` 的 `launch` 遇到退出码 78 时，抛出可识别的错误。
- `main.cjs` 收到该错误时打开更新窗口并立即检查，文案：`A newer version of ohbaby has already updated your data. Update the app to continue.`
- 其他启动失败时，在错误对话框里提供 `Check for updates`。若 CLI 因上次服务未正常退出而拒绝同步，App 照常升级。重启后按 Stage 3 的规则核对版本，只有确认 CLI 版本仍低于 App 时才提示。
- 更新后的首个版本如果因为 TUI 正在写数据库而无法迁移，沿用现有提示，用户关闭 TUI 后重新打开 App 即可。
- README、App README 和发布说明以 v0.1.26 为用户安装起点。说明 App 可以独立使用，需要终端命令时另行安装 CLI。App 升级只同步已安装的旧版 CLI。

**发布顺序**

1. 创建草稿 Release，上传全部附件，运行发布检查。
2. 发布 npm 包，并核对版本。
3. 立即公开草稿 Release。

第 2、3 步之间，已升级 CLI 的用户可能暂时找不到新版 App。更新窗口的 `Try again` 覆盖这段时间。以后不再单独发布 CLI 版本的 Release。

完成定义：04 的 D1–D19 和发布门通过。

## 2.4 改动面

| 目录 | 新增 | 修改 |
|---|---|---|
| `apps/ohbaby-desktop` | 更新状态、CLI 同步、更新窗口 | `main.cjs`、`runtime.cjs`、`preload.cjs`、打包配置、依赖 |
| `apps/ohbaby-web` | 侧栏更新行、会话占用提示 | About 页、桌面桥类型、输入框、断线恢复 |
| `packages/ohbaby-cli` | `serve stop` 交互确认、TUI 会话占用提示 | `serve` 前台行为、TUI 草稿保留与历史刷新、升级前检查、Windows 进程检查、退出码 |
| `packages/ohbaby-agent` | 跨进程的会话占用检查 | 消息入队、Steer、执行记录和会话历史加载 |
| `packages/ohbaby-server` | 前台接入控制、会话自然接手 | 客户端连接、权限与问询路由、`inspectDaemonForMaintenance` 的返回值 |
| `.github/workflows`、`scripts` | 发布检查脚本 | `desktop.yml` |
| 文档 | 无 | README、App README、`docs/cli/` 中的升级和退出码说明 |

共享服务需要在客户端与后台之间传递接入和占用状态。具体接口随实现方案确定。

## 2.5 兼容

- 以 v0.1.26 为用户发行基线。发布前用两个测试版本模拟 v0.1.26 到 v0.1.27 的应用内升级，并验证 v0.1.26 CLI 可复用 v0.1.27 daemon 打开 Web。
- 换成 Apple 证书时，签名要求会变化，用户预计要再手动安装一次。

## 2.6 风险与回滚

| 风险 | 处理 |
|---|---|
| 自签名私钥泄露 | 私钥只存在离线备份和 Actions secrets。攻击者还需要 Release 的写权限才能影响用户，因此 GitHub 账号要开启双重认证 |
| Windows、Ubuntu 安装包没有发布者签名 | SHA-512 只能发现损坏或不一致，不能证明发布者身份。信任来自 GitHub 账号和 HTTPS，本轮接受 |
| 新版本有严重问题 | 发布版本号更高的修复版。不要删除 Release 或替换同版本附件 |
| 升级途中断电，或安装程序中途失败 | App 不自行修改安装目录。旧版还能启动时会提示重试；无法启动时，用户要重新下载安装 |
| 清单或附件缺失 | 只公开通过发布检查的草稿 |

## 2.7 与 00 对齐

三个平台的应用内升级见 Stage 2 和 3。首次启动、About 版本提示和 CLI 同步见 Stage 3。数据库版本不匹配见 Stage 1 和 4。

## 2.8 不在本轮

- 自动下载开关、测试版渠道、灰度和强制升级。
- 让 `ohbaby` 命令使用 App 自带的运行时。它能从根本上避免两边版本不同，是优先级最高的后续候选。
- Apple 公证和 Windows 发布者签名。
