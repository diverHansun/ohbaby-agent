# ohbaby-exec

`daemon/` 构建一个通过标准输入输出接收请求的 Rust 程序。每次启动服务一条通道，输入关闭后清理并退出。程序没有监听端口，文件搜索直接使用 ripgrep 的 Rust 库，运行时无需 Node.js 或独立的 `rg`。

[TS 客户端](../ohbaby-agent/src/execution/remote/client.ts)通过 `ExecClient.connect(channel, target)` 校验预期版本、系统和架构。一个客户端可并发服务多个工作区。[remoteExecution](../ohbaby-agent/src/execution/remote/environment.ts) 按调用绑定文件系统标识、规范根目录和撤权信号。通道提供方负责启动程序及消费诊断用的标准错误。

宿主负责命令审批和隔离策略。执行器检查文件路径与命令的初始工作目录，Shell 命令本身仍有执行账号的权限。写入按版本或仅新建条件提交，同账号执行器共享提交锁。外部程序不受此锁约束。旧文件有特殊 Unix 权限位时，执行器拒绝替换并返回 `UNSUPPORTED`。

## 本地验证

在仓库根目录安装工作区依赖，将 Rust 工具链加入 PATH。本地验证使用 Rust 1.91.1。

```sh
pnpm --filter ohbaby-exec test
pnpm exec vitest run packages/ohbaby-agent/src/execution/remote/
pnpm --filter ohbaby-exec test:pipe
```

第一条运行 Rust 单测和原始协议测试。第二条测试 TS 客户端及适配器。第三条构建调试版，启动真实子进程并使用临时目录验证命令、文件和搜索。测试不需要 SSH。

```sh
cargo build --release --locked --manifest-path packages/ohbaby-exec/daemon/Cargo.toml
```

本机产物在 `daemon/target/release/`。SSH 登录与部署、宿主调度接入和多平台发布另行验证。
