# Improve 07 · ohbaby-exec 的四平台构建与发行

2026-12-22 · [分批实施指南 4.5](./2026-12-21-ohbaby-exec-implementation.md#执行器的五批交付) · [实施与验收](#2026-12-22-实施与验收) · [发布步骤](#从四平台候选包发布到-npm)

用户在 Mac 上安装 CLI，就能从安装包中取得供树莓派使用的 Linux ARM64 程序。每个远端目标对应一个 Rust 可执行文件，搜索能力编入其中。远端无需下载 npm 包、安装 Node.js 或另装 `rg`。07 交付程序与校验清单。[08-B](./2026-12-22-improve-08-ssh-deployment/improve-1/02-optimization-plan-and-change-scope.md) 在同一程序内提供受管执行和一次性安装维护两种入口。SSH 决定版本、上传、校验和回收时机。

## 07-A　按目标平台构建 Rust 程序

参考 Pi `e5f16d57a` 的 `.github/workflows/env-daemons.yml` 和 `env.yml`。沿用四个目标的编译方式、按架构分开的构建任务和发行产物验证。平台名以 [ohbaby 发行目录](../ohbaby-exec/architecture.md#3-模块结构与文件组织)和现有握手为准。

| 优先级 | 远端目标 | 构建机参考 | Rust target | 包内文件 |
| --- | --- | --- | --- | --- |
| P0 | Linux x64 | `ubuntu-latest` | `x86_64-unknown-linux-musl` | `bin/linux-x64/ohbaby-exec` |
| P0 | Linux ARM64 | `ubuntu-24.04-arm` | `aarch64-unknown-linux-musl` | `bin/linux-arm64/ohbaby-exec` |
| P1 | macOS ARM64 | `macos-latest`，确认 ARM64 | `aarch64-apple-darwin` | `bin/darwin-arm64/ohbaby-exec` |
| P1 | Windows x64 | `windows-latest` | `x86_64-pc-windows-msvc` | `bin/win32-x64/ohbaby-exec.exe` |

每项从同一提交、同一份 `Cargo.lock` 和一致的 Rust 工具链构建。在 `packages/ohbaby-exec/daemon/` 添加对应 target，运行 `cargo build --release --locked --target <target>`，收集对应 `target/<target>/release/` 下的程序。核对实际构建机架构，记录工具链版本。Android 不建任务、不留空目录、不计入验收。

- **Linux** 用 musl，检查成品的架构与动态依赖，避免要求远端额外安装运行库。Pi 为自己的原生依赖安装 musl C 编译器。ohbaby 按实际构建需要配工具，不引入 Pi 的依赖。仍需实测系统调用、账号主目录查询、文件锁和进程清理。
- **macOS** 在 Apple 芯片机器上构建与运行，记录测试系统版本，验证可执行权限与进程组行为。
- **Windows** 仅此目标启用 `RUSTFLAGS=-C target-feature=+crt-static`，在没有额外安装开发工具的环境验证启动。Pi 使用 `windows-x64` 作为产物名称，ohbaby 的握手和目录统一使用 `win32-x64`，保留 `.exe`。

## 07-B　版本和 npm 包

**从 v0.1.25 起，产品和执行器共用版本编号，执行器按需发布。** 之前的 0.1.0 仅供内部联调。首发 0.1.25 时，五个 JS 包、Web、App 和 Exec 一起升版。假如 0.1.26 只改界面，App 和 CLI 仍使用 npm 上的 `ohbaby-exec@0.1.25` 原包。假如 0.1.27 修复远端文件读取，Exec 直接升至 0.1.27。Agent 的 `workspace:*` 在打包时变成确切版本。

在仓库根目录运行 `pnpm release:patch --dry-run` 预览，确认后运行 `pnpm release:patch`。脚本只修改版本文件，不提交、不打标签、不上传。**当前工作树已经准备到 0.1.25，发布本版时不要再执行升版。**

脚本在修改版本前，拿 Exec 当前版本对应的 Git 标签与工作树比较。比较范围包括 Rust 源码、Cargo 文件、[编译参数及目标平台](../../packages/ohbaby-exec/scripts/build.mjs)和执行器构建工作流。单改解包校验或 Web 不触发升版。缺标签或无法确认旧版 npm 包时停止。需要更换编译器或修复已发布产物时，用 `pnpm release:patch --with-exec`。协议是否兼容仍要单独审查。

| 信息 | 从哪里取得 | 在哪里检查 |
| --- | --- | --- |
| Exec 发行版本 | 以 `daemon/Cargo.toml` 的包版本为准，升版时同步 Cargo 锁文件和 `packages/ohbaby-exec/package.json`。Rust 已用 `CARGO_PKG_VERSION` 报版 | 打包前比较 Cargo 与 Exec npm 版本。清单从构建元数据生成，四个实际程序的 `hello.executorVersion` 均须与本次发行一致 |
| 实际启动的版本 | 随包程序取发行清单。复用兼容的远端新版，取通过[启动前校验](../ohbaby-exec/architecture.md#旧宿主如何校验新版执行器)的安装记录 | 宿主先确定预期版本、系统和架构，再由 `validateHello` 严格核对。不能把程序自己报的值当预期，也不要求远端新版等于旧宿主携带的版本 |
| 协议版本 | 由[共同协议](../ohbaby-exec/dfd-interface.md#32-一次握手)定义，当前为 `1` | 协议兼容性单独检查。常规发行升版不自动改变协议号。Exec 按需使用当期产品版本 |

**一个 npm 包携带四个远端程序。** 在 `packages/ohbaby-exec/` 内汇总四份文件，按最终字节生成一份清单。公共字段只需发行版本，每个目标列出平台、架构、相对路径和 SHA-256。目录名和文件名以表格为准。程序经过任何改变字节的处理，都要重新生成摘要。不要按安装 CLI 的电脑筛掉其他架构。

**两份清单用途不同。** 包内清单说明此次发行提供哪些文件。远端[安装记录](../ohbaby-exec/data-model.md#远端安装记录)说明同一账号的当前、备用和待清理副本，实际占用以使用锁为准。后者在部署时产生，不随包分发。维护能力不新增可执行文件，也不改变业务协议号。

集成基线 `f0db99f2` 中 Exec 包仍标记为 `private`，`.gitignore` 忽略生成的 `bin/`。07 需明确可发布配置和 `files` 收录范围，保留必要元数据和许可，排除源码、测试、缓存与中间产物。让宿主的运行时依赖指向明确的 Exec 发行版。开发仓库不提交二进制，普通本机工具运行时不启动 Exec。

`tests/integration/cli/packaging-smoke.integration.test.ts` 打包五个 JS 工作区包和 CLI 升级样本，另行登记 Exec 包。临时 npm 仓库遇到未登记的 `ohbaby-*` 包直接返回 404。三种检查都要向它登记本次使用的 Exec 包，从安装后的 CLI 解析依赖，不能借用开发目录或在线旧版。

| 哪次检查 | 用什么包 | 能证明什么 |
| --- | --- | --- |
| 日常 CI 的 CLI 安装与升级 | 干净检出没有 `bin/`。用真实包元数据制作仅供安装测试的本地包，不要求四平台编译 | 能安装、升级、运行本机工具。缺少目标程序时不能解析出可用程序。该包不发布，不计入程序验收 |
| 08-D 前的内部联调 | 含 08-B 能力的 Linux x64 与 ARM64 实际程序和清单 | 只验这两个目标，任一缺失就停止联调 |
| 正式候选包 | 同一份四平台压缩包 | 安装后四份文件、版本和摘要都要匹配。缺件时不能改用日常 CI 或内部包通过验收 |

## 07-C　验收最终交付的文件

下文按四平台首发候选包描述。双 Linux 内部包按相同流程验证表中两项目标。

1. **先验包。** 参考 Pi 的 `npm pack --dry-run --json` 检查文件列表，再解开实际发行压缩包。检查四项目标无缺失、重复或额外平台，摘要逐一匹配，记录各程序字节数、包的压缩和解压体积。核对安装后的同一文件，设备选择不受宿主平台影响。
2. **再验程序。** 在各自平台上从解包清单取路径和预期版本，用 `ExecClient.connect` 发真实 `hello`，核对版本、架构、能力和 `cleanupMode`。运行文件读写、首次新建、版本冲突、Grep、Glob、命令退出、取消和关管道测试。用实际握手替代 Pi 的 `--version` 冒烟检查。
3. **防止测错程序。** `execution/remote/pipe.test-utils.ts` 默认使用调试目录，设置 `OHBABY_EXEC_PACKAGE_ROOT` 后使用指定的解包产物。开发测试的版本从构建元数据取得。发行测试必须显式指定解包产物，找不到清单或程序就失败。即使本地调试版存在，也不能回退。缺件、调换架构、错摘要、错误版本或协议均应被对应检查拦下。
4. **演练升版。** 用另一个临时发行版本重建，测试源文件保持不变。新包应通过，混入旧程序或旧清单应失败。保留单独的协议不兼容用例。实际远端新版复用与旧连接继续运行留给 SSH 联调。
5. **验证 08-B 的两个入口。** 每个目标都用解包程序和隔离的安装目录，模拟宿主准备固定副本。试握手并关闭，调用同一文件的一次性维护入口，确认能发布并退出，不等待业务握手。受管启动该副本后，模拟连续升级两次，使它进入待清理列表。由另一份健康程序尝试回收，在用时跳过，退出后才可删除。当前和备用始终保留。另测受管启动缺锁时停止。另用未实现维护的同号调试版作反例，普通握手成功不足以通过验收。

| 平台 | 除通用用例外必须取得的证据 |
| --- | --- |
| 两个 Linux 目标 | 正常支持监护的机器握手为 `linuxSupervisor`，强制结束工作进程后检查受管后代。分别强制结束监护和工作进程中的一方，另一方仍活着时不能回收该副本。另在监护能力不可用时验证 `processGroup` 及其限制。不能用退回进程组的结果证明监护通过 |
| macOS ARM64 | 验证维护进程强制退出后安装锁可重取，验证进程组取消、断开与强杀的差别。不能确认后代退出时如实报告，不能承诺强杀后全部回收 |
| Windows x64 | 补齐现有 Unix 专用测试未覆盖的 Windows 命令路径。验证 PowerShell 和 cmd 的参数引用、带空格路径、文件被独占时替换失败且原文保留、`windowsJob` 绑定与取消、主进程先退出时的清理。绑定失败不得继续执行未受管命令。读记录后应能替换记录，运行中的程序保持原位，锁文件位于副本目录外，删除失败可稍后重试 |

按 [J10](../ssh/test.md#3-集成点测试integration-points) 记录系统、CPU、程序版本、摘要、清理方式和残留进程。测冷启动、空闲、传输、并发搜索和反复开关通道，记录峰值内存、句柄与临时文件。Linux 合计监护与工作进程，业务子进程单列。用完整程序实测结果制定[部署内存门槛](../ohbaby-exec/architecture.md#部署和启动前的设备检查)，不沿用搜索原型数字。

## 与 06 和 SSH 的交接

[06 的工具联验](../problem-lists/2026-12-22-exec-host-integration/README.md)、07 的构建打包准备和 [08 的分项开发](./2026-12-22-improve-08-ssh-deployment/README.md)可并行。08-B 的 Rust 入口与副本使用锁就绪后，重新生成程序和摘要，再用两个 Linux 目标的内部包跑 07-C。内部包标明目标子集，不得正式发行。

08-D 实机联调要求 5A 身份核实、06、两项 Linux 验证及 08-A 至 C 分项验证通过。07-C 在隔离目录直接调用产物，无需等待 08-D，也不依赖 Web 或 TUI。

首发前必须用同一份四平台候选包复验全部目标，记录实际通过、失败和跳过项。任一目标缺失或关键行为未验，不发布该候选包，宿主继续使用已验证的版本。实际上传、版本切换和旧副本清理仍按 [SSH 部署规则](../ohbaby-exec/architecture.md#自动升级与版本共用)执行。

**交接产物。** [08-D](./2026-12-22-improve-08-ssh-deployment/README.md) 和 [09 的联合验收](./2026-12-22-improve-09-remote-workspaces/improve-1/04-test-and-acceptance.md)记录实际使用的程序摘要。Linux 内测包可供先期联调。更换为首发候选时，核对四平台成品。若字节改变，对应目标用新产物重跑受影响的部署与会话场景。

## 从四平台候选包发布到 npm

**先核对候选的来源。** 下文 12 月 22 日的四平台包来自 Rust 提交 `cc0f5aa7`。后续 `b962bb50` 改了目录读取，遇到非 UTF-8 文件名时可以跳过并报告数量。两个版本都叫 `0.1.0`。旧清单和摘要能证明旧包自洽，无法证明它包含这次修复。正式发布前从目标提交重跑完整构建，保留运行链接、提交号和压缩包 SHA-256。复测见 [09 验收记录](./2026-12-22-improve-09-remote-workspaces/improve-1/05-implementation-acceptance.md)。

1. 核对 Exec 的 Cargo、锁文件和 npm 版本一致。查目标 registry 中该版本是否已发布。已发布的版本不能覆盖。五个 JS 包按[发布顺序](../ohbaby-server/package-build.md#7-npm-发布顺序)同步升版，Exec 按本节规则决定是否升版。
2. 和桌面版一起发布时，优先运行 [Build desktop candidates](../../.github/workflows/desktop.yml)。当产品和 Exec 同号且 npm 还没有该版本时，工作流会调用完整验证。下载其中的 `ohbaby-exec-full` 作为 npm 发布源，不能再另跑一次替换它。若该版本已经发布，工作流会比对对应标签的编译输入，只复用 npm 原包。缺标签或编译输入有变化时停止。单独验证时，对最终提交运行 [Validate ohbaby-exec](../../.github/workflows/ohbaby-exec.yml)，手动选择 `full`。等四个原生构建和四个解包验证都通过。下载该次运行的 `ohbaby-exec-full` 到空目录 `candidate/`。它应包含一个 tgz 和一份清单。工作流只上传候选文件，不发布 npm。单机、双 Linux 和日常 CI 的空壳包均不可发布。
3. 在干净检出中，从仓库根目录复测这一个压缩包。解包命令会新建 `dist/package`。已有同名目录时请另用空目录检出，避免混入旧文件。这里的环境变量供测试选取产物。生产宿主从安装依赖中定位它。

```sh
set -eu
version=$(node -p "require('./packages/ohbaby-exec/package.json').version")
archive="$PWD/candidate/ohbaby-exec-$version.tgz"
shasum -a 256 "$archive"
node packages/ohbaby-exec/scripts/release.mjs unpack full "$archive"
cmp candidate/manifest.json dist/package/bin/manifest.json
OHBABY_EXEC_TARBALL="$archive" OHBABY_EXEC_SCOPE=full \
  pnpm exec vitest run tests/integration/cli/packaging-smoke.integration.test.ts
npm publish "$archive" --access public --dry-run
```

4. 在已授权的测试设备上验证同一包。将示例中的两个别名换成宿主上的测试设备别名。树莓派与 Windows 都用现有登录凭据和临时目录。Windows 用例验证一次上传、二次复用、PowerShell 执行与取消，以及带中文和空格的文件路径。

```sh
OHBABY_EXEC_PACKAGE_ROOT="$PWD/dist/package" \
OHBABY_SSH_TEST_HOST=lab-pi OHBABY_SSH_EXEC_TEST_HOST=lab-pi \
OHBABY_SSH_WINDOWS_TEST_HOST=lab-windows \
  pnpm exec vitest run --maxWorkers=1 --minWorkers=1 \
  packages/ohbaby-agent/src/execution/ssh/login.live.integration.test.ts \
  packages/ohbaby-agent/src/execution/ssh/install.live.integration.test.ts \
  packages/ohbaby-agent/src/execution/ssh/delivery.integration.test.ts \
  packages/ohbaby-agent/src/execution/ssh/windows.live.integration.test.ts
```

5. **以下为正式发布操作。** 确认目标 registry、发布权限、四平台结果及最终摘要后，用 [npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish/) 直接发布验过的文件 `npm publish "$archive" --access public`。用 `npm view "ohbaby-exec@$version" dist.integrity` 核对远端记录，去掉 `sha512-` 后应与本地 `openssl dgst -sha512 -binary "$archive" | openssl base64 -A` 一致。核对成功后再发布引用该版本的 Agent 及其下游包。最后在空环境只安装新版 CLI，检查已安装 Agent 能解析到四个目标。

## 2026-12-22 实施与验收

[构建工作流](../../.github/workflows/ohbaby-exec.yml)使用 Rust 1.91.1、Node.js 24 与锁定的依赖。GitHub 上的提交是从 `origin/main` 按文件清单生成的 CI 快照。以下分别标明构建快照和对应的 Rust 提交。工作流只上传 Actions 测试产物，没有发布 npm 包。

### 双 Linux 内测包

[双目标验证](https://github.com/diverHansun/ohbaby-agent/actions/runs/51046160368)使用快照 `53be0eab`、Rust `d09800ee`。两个 musl 目标的静态链接检查均通过。各自解包运行 30 项通过，5 项跳过，跳过的是 Windows 专用场景和两项需单独准备的版本测试。Linux x64 的 CLI 安装与升级两项通过。该包标记为 `private: true`，压缩后 3,519,350 字节，展开后 7,888,089 字节，SHA-256 为 `81badb23d84d807b5bce8bd463bad81a8e10db4297d47b3a880bc09d46813389`。在 macOS ARM64 上从同一份压缩包安装和升级 CLI，均能从安装后的 Agent 解析两个目标并核对摘要。

| 目标 | 程序字节 | SHA-256 | 启动 / 空闲 / 传输 / 搜索 RSS（KiB） |
| --- | ---: | --- | --- |
| Linux x64 | 4,273,216 | `aa30a2393081c713e9454dddcc8190eb89d55c43bca21020aaa81e1f221eb81d` | 3464 / 3464 / 3720 / 5860 |
| Linux ARM64 | 3,609,096 | `203d046043c3fd408997488670238dccd0c5280c2229cefa6157bfabd3ab08bd` | 2924 / 2924 / 3196 / 5196 |

两台机器均返回 `linuxSupervisor`。强杀工作进程后，监护进程完成后代清理。分别暂停其中一个进程、杀掉另一个时，维护入口拒绝回收仍被占用的副本。测试启动器模拟内核拒绝设置 `PR_SET_CHILD_SUBREAPER` 的情况，握手降级为 `processGroup`，取消命令仍成功。

### 四平台候选包

[构建与安装](https://github.com/diverHansun/ohbaby-agent/actions/runs/51047797551)使用快照 `d8772693`、Rust `cc0f5aa7`。四台原生构建机的 Rust 测试共 134 项通过，其中两个 Linux 各 36 项、macOS 35 项、Windows 27 项。汇总得到 `ohbaby-exec-0.1.0.tgz`，压缩后 6,852,221 字节，展开后 15,551,014 字节，SHA-256 为 `7337e7f7bb9b16b235fc9af9b765469774a8cedd590618d7db6573cef3a3f0e6`。Linux x64 与本机 macOS ARM64 都从这个包安装和升级 CLI，各通过 2 项，均能由安装目录中的 Agent 定位并校验四个目标。

该次运行在 Windows 检查临时文件时失败。PowerShell 在测试账号目录创建了 `AppData`。将工作区移到独立子目录后，仍逐项检查工作区内容。[四平台复验](https://github.com/diverHansun/ohbaby-agent/actions/runs/51048954756)使用快照 `df6928e3`，直接下载上述压缩包，四端分别核对压缩包和程序摘要，全部通过。下表计入了 06 的 34 项工具联验。跳过项为其他平台专用场景和两项需单独准备的版本演练。

| 目标 | 程序字节 | SHA-256 | 解包测试通过 / 跳过 | 清理方式 |
| --- | ---: | --- | ---: | --- |
| linux-x64 | 4,281,408 | `2fa7e256a8c66e7f85e1e74901dfa982a1817dce4e1ae827aca6a596c32c5b9e` | 64 / 6 | `linuxSupervisor` |
| linux-arm64 | 3,609,096 | `5afe2e020ef8000c36578a5a5c87a1eed4b7a0f75c481be748e482b614aa5dac` | 64 / 6 | `linuxSupervisor` |
| darwin-arm64 | 3,591,648 | `39ce5864458ce20d700c5740d6ab46b946756963d67f6c0d09fc8517bf215206` | 61 / 9 | `processGroup` |
| win32-x64 | 4,062,720 | `a8bf892ed65d2b29ce76479ca6005b5f5acfce2b2ff967b55730c222df6b62da` | 51 / 19 | `windowsJob` |

常规工作流仅在 Linux 且检出 `packages/ohbaby-agent/src/execution/ssh/delivery.integration.test.ts` 时启动临时 SSH 服务。07 单独构建时没有该文件。联验时，两个 Linux 使用上表对应的解包程序，通过本机回环地址连接临时服务，启用隔离目录写入。部署、安装、连接和客户端五份测试共 62 项，两端各自全部通过。

### 资源和进程清理

下表取自四平台复验。每台机器传输 2,228,224 字节，并发运行 4 次搜索。关闭后重开通道 5 次，均正常退出，工作区未留下临时文件。内存单位为 KiB，业务命令单独采样。Linux 汇总监护进程和工作进程的 RSS，共享页会重复计入。macOS 记录 RSS，Windows 记录工作集。句柄在 Unix 上统计打开的文件描述符。各阶段只采样一次，最高采样值不能直接作为设备启动的内存门槛。

| 系统与 CPU | 握手（ms） | 启动 / 空闲 / 传输 / 搜索 / 结束 | 最高采样值 | 句柄峰值 | 业务命令 |
| --- | ---: | ---: | ---: | ---: | ---: |
| linux-x64 7.0.0-1020-azure，Intel(R) Xeon(R) 6973P-C | 7 | 3536 / 3536 / 4080 / 5588 / 4888 | 5588 | 18 | 204 |
| linux-arm64 7.0.0-1020-azure，未报告 CPU 型号 | 8 | 2996 / 2996 / 3192 / 4408 / 4024 | 4408 | 18 | 92 |
| darwin-arm64 25.6.0，Apple M1 (Virtual) | 8 | 2656 / 2656 / 3648 / 6288 / 7072 | 7072 | 11 | 1264 |
| win32-x64 10.0.26100，AMD EPYC 9V74 80-Core Processor | 15 | 6928 / 6932 / 7724 / 9828 / 9028 | 9828 | 123 | 81204 |

- 两个 Linux 目标均通过监护、降级和副本占用检查。macOS 正常取消和断开均能清理后代，强杀执行器时观察到后代仍存活，测试随后将其回收。
- Windows 的 PowerShell 和 cmd 参数引用、文件独占、Job 绑定失败、取消和主进程先退出的用例通过。可执行文件未直接导入 MSVC 运行库，`PATH` 仅留 `System32` 时仍能启动并选择 cmd。Actions 构建机自带开发工具，无法据此确认全新 Windows 系统上的运行情况。

### 本机复验和早期失败

- 本机合入 Rust `cc0f5aa7` 后，35 项 Rust 测试、66 项客户端与适配器测试、20 项调试管道测试通过。macOS ARM64 单平台包和四平台候选包在本机各通过 29 项，7 项异平台测试跳过。用同版本旧调试程序验证了普通握手成功仍会在维护阶段失败。另在临时目录把发行版改为 `0.1.0-rehearsal.1`，重建、打包、握手均通过，混入原程序或原清单均失败。协议号错误单独验证。
- 早期 ARM64 用例等待监护退出时顺带关闭了工作进程输入，已改为单独保留输入。缺锁测试会在程序拒绝启动后继续写握手，偶发 `EPIPE`，现直接验证非零退出、明确的拒绝原因和空输出。Windows 预跑发现路径表示不同、映射程序身份核对失败及打开的记录无法替换，分别调整了路径预期、文件身份判断和原子替换。首次在 Windows 解包时误用 Git 提供的 tar，无法识别盘符路径，已指定系统自带的 `tar.exe`。
- 日常元数据样本的安装和升级通过。清单单测覆盖缺件、重复、额外平台、错架构、错摘要和错误版本。重复解包到已有 `package/` 会停止并保留原文件。单平台包无法通过公开打包前检查。
