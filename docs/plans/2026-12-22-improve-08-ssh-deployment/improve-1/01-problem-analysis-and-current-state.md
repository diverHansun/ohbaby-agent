# Improve 08 · 现状与缺口

2026-12-22。代码基线取 `temp/remote-execution` 的 `f0db99f2`，路径相对于该提交。下表区分已合入的登录、管道能力与[目标架构](../../../ssh/architecture.md)。06、07 和 08 的规划不算实现证据。

## 现有链路在哪里结束

| 设计要求 | 集成分支现状 | 缺口与后果 |
| --- | --- | --- |
| 08-A · 每条实际连接核实身份，再传输程序或交接双向流 | `packages/ohbaby-agent/src/execution/ssh/index.ts` 只提供目标列表、登录测试及相关类型和错误。`openssh.ts:97–126` 在核实账号后调用 `child.stdin.end("1")`，`probe.ts` 的探针确认后结束 | 这条短连接不能继续上传或运行 Exec。另开一条未经核实的连接也不能沿用上次身份 |
| 08-B · 两台电脑同时升级，旧进程不受影响 | `packages/ohbaby-exec/daemon/src/main.rs:22` 直接进入 `process::supervise()` 再启动 Tokio。`process/supervisor.rs:32` 在 Linux 分出工作进程。`write.rs:44,162` 的锁保护工作区文件提交 | 同版本调试程序也能握手，但没有维护入口、安装记录或副本使用锁。复用工作区锁无法证明哪一份执行器还在运行 |
| 08-B · 启动与回收同时发生 | `packages/ohbaby-exec/package.json` 仍是私有开发包。`packages/ohbaby-agent/src/execution/remote/pipe.test-utils.ts` 从调试目录启动 | 发行版本和实际副本身份不能互换。同版修复会有多份程序。只记最近两版会丢失仍在用的旧副本，扫目录又会误删另一台电脑正准备的文件 |
| 08-C · 跨会话共用健康通道，独立取消 | `execution/remote/client.ts:17,89` 已接收 `ExecChannel` 并握手。`execution/remote/environment.ts` 的 `remoteExecution` 从外部取得 `root`、`fsId`、`revoked` 和 `retain`。目录均相对 `packages/ohbaby-agent/src/` | 客户端处理一条通道，缺少管理多次申请、共享准备、空闲和失效的宿主入口。按会话创建会重复部署，按目录共享权限又会串用授权 |
| 08-C · 登录和通道共享资源预算 | `execution/ssh/openssh.ts:29,232` 的限时与计数只覆盖登录。客户端已有握手计时和关闭逻辑 | 各步重新计时会延长总等待。SSH 进程退出还可能早于最后一帧，过早丢弃流会丢失已完成的结果 |

## 验证边界

`execution/ssh/login.live.integration.test.ts` 核实指定目标并拒绝错误绑定。`execution/remote/pipe.e2e.test.ts` 通过本地管道验证真实执行器。两类测试各自通过，仍不能证明从空设备安装、跨宿主回收、休眠和断线都能正确收尾。08-D 需要用发行产物贯通这两段。

[SSH 接口](../../../ssh/dfd-interface.md)规定身份与通道交接，[Exec 架构](../../../ohbaby-exec/architecture.md#并发安装与校验)规定副本如何安全切换。把短临界区放在远端，可避免跨网络持锁，也让 Unix 和 Windows 共用一份发布判断。代价是 [07](../../2026-12-22-ohbaby-exec-release.md) 必须重验实际打包的两种入口。
