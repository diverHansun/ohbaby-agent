# ohbaby-exec

`daemon/` 构建一个通过标准输入输出接收请求的 Rust 程序。每次启动服务一条通道，输入关闭后清理并退出。程序没有监听端口，文件搜索直接使用 ripgrep 的 Rust 库，运行时无需 Node.js 或独立的 `rg`。

[TS 客户端](../ohbaby-agent/src/execution/remote/client.ts)通过 `ExecClient.connect(channel, target)` 校验预期版本、系统和架构。一个客户端可并发服务多个工作区。[remoteExecution](../ohbaby-agent/src/execution/remote/environment.ts) 按调用绑定文件系统标识、规范根目录和撤权信号。通道提供方负责启动程序及消费诊断用的标准错误。

宿主负责命令审批和隔离策略。执行器检查文件路径与命令的初始工作目录，Shell 命令本身仍有执行账号的权限。写入按版本或仅新建条件提交，同账号执行器共享提交锁。外部程序不受此锁约束。旧文件有特殊 Unix 权限位时，执行器拒绝替换并返回 `UNSUPPORTED`。

## 从源码运行 SSH 工作区

在仓库根目录执行 `pnpm exec:prepare`。命令按本包版本从 npm 获取完整发行包，校验清单、平台、文件格式和 SHA-256 后，将程序放到 `packages/ohbaby-exec/bin/`。如果本地已有同版本的完整包，命令只做校验。需要替换时，原目录保存在 `packages/ohbaby-exec/dist/prepare-*-previous`，终端会打印具体路径。

开发尚未发布的版本或离线运行时，可以用 `pnpm exec:prepare /path/to/ohbaby-exec-X.Y.Z.tgz` 指定同版本的可信完整候选包。普通 `pnpm build` 不会下载执行器。在 Mac 上只构建本机程序无法连接首次使用的 Linux 设备。

## 本地验证

在仓库根目录安装工作区依赖，将 Rust 工具链加入 PATH。本地验证使用 Rust 1.91.1。

```sh
pnpm --filter ohbaby-exec test
pnpm exec vitest run packages/ohbaby-agent/src/execution/remote/
pnpm --filter ohbaby-exec test:pipe
```

第一条运行 Rust 单测和原始协议测试。第二条测试 TS 客户端及适配器。第三条构建调试版，启动真实子进程并使用临时目录验证命令、文件和搜索。测试不需要 SSH。

## 验证发行包

[构建工作流](../../.github/workflows/ohbaby-exec.yml)只验证和保存候选包。手动选择 `linux` 时构建 x64 和 ARM64 两个 musl 程序，选择 `full` 时再加入 macOS ARM64 与 Windows x64。向 `ci/exec-validation-*` 临时分支推送也会跑四个平台。每台机器用 Rust 1.91.1 和同一份 Cargo.lock 原生构建、运行 Rust 测试。汇总任务用 npm 打包，各平台取回同一份压缩包复验。

下载 `ohbaby-exec-full` 或 `ohbaby-exec-linux` 中的压缩包与 `manifest.json`。解包后以包内的 `bin/manifest.json` 为准。版本取自 `daemon/Cargo.toml`，升版时同步更新 `daemon/Cargo.lock` 和本包 `package.json`。宿主从 `ohbaby-exec/package.json` 定位安装目录，按远端的系统和架构选择程序。

在仓库根目录可单独验证本机目标。以下命令需要干净的 `packages/ohbaby-exec/bin/` 和未占用的 `dist/package`。测试使用解包程序，缺件或校验失败时停止。Linux 另需系统 C 编译器构建无监护能力的测试夹具。

```sh
pnpm --filter ohbaby-exec test:release
pnpm --filter ohbaby-exec build:native
pnpm --filter ohbaby-exec pack:release native
node packages/ohbaby-exec/scripts/release.mjs unpack native packages/ohbaby-exec/dist/ohbaby-exec-*.tgz
export OHBABY_EXEC_PACKAGE_ROOT="$PWD/dist/package" OHBABY_EXEC_SCOPE=native
pnpm exec vitest run --config vitest.e2e.config.ts packages/ohbaby-agent/src/execution/remote/ tests/e2e/exec/
```

验证下载的候选时省略本机构建和打包，将解包与测试的范围换成 `linux` 或 `full`。设置 `OHBABY_EXEC_TARBALL` 为同一压缩包的绝对路径后可运行 `pnpm exec vitest run tests/integration/cli/packaging-smoke.integration.test.ts`，检查 CLI 安装和升级后的全部程序。日常 CI 未设置压缩包和范围时只安装元数据样本。元数据、单平台和双 Linux 样本均为私有测试包。

可另外设置 `OHBABY_EXEC_REHEARSE=1` 在临时目录重建另一个版本，或设置 `OHBABY_EXEC_LEGACY` 指向同版、尚未实现维护入口的调试程序做反例。资源测试给出各阶段的采样值，Linux 合计监护与工作进程的 RSS，业务命令单列。进程组模式下强杀执行器可能留下后代，测试会单独清理。
