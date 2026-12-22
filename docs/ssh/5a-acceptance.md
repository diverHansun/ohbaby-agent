# SSH 5A 登录验收

2026-12-22，宿主为 macOS ARM64，Node.js 24.20.0，OpenSSH 10.5p1。验收范围是 [SSH 目标发现和登录](../../packages/ohbaby-agent/src/execution/ssh/index.ts)。未部署执行器，未修改用户的 SSH 配置或信任记录。

## 宿主接口

- `Ssh.listTargets()` 从宿主用户的配置中列出显式别名，不联网。未列出的目标仍可手填。
- `Ssh.testLogin({ host, user?, port?, expectedIdentity? }, signal?)` 用短连接取得主机指纹和实际账号。已有绑定传入上次的身份。成功只表示这次登录通过，不能替下一条连接放行，也不授予目录权限。
- 用 `Ssh.SshLoginError` 的 `stage` 和 `code` 区分失败。若已有 `KnownHostsCommand`，停止测试并保留用户的配置。临时观察程序只记录指纹，信任检查交给 [OpenSSH](https://man.openbsd.org/ssh_config#KnownHostsCommand)。

## 联合验收 J1

| 场景 | Linux ARM64 树莓派 | Windows x64 台式机 |
| --- | --- | --- |
| 首次登录和原身份再次登录 | 均通过 | 均通过 |
| 分别改变预期账号和指纹 | 均返回 `identity / MISMATCH` | 均返回 `identity / MISMATCH` |
| 单独验证远端探针，分别放行、拒绝、保持输入打开但不放行 | 放行才回执，约 5 秒超时退出 | 放行才回执，约 5 秒超时退出 |
| 测试结束后复查本次探针进程 | 无残留 | 无残留 |

另用构建后的包连接树莓派，显式传入账号和端口，临时目录含空格，登录通过。隔离信任记录和模拟已有主机核验命令时，分别得到 `identity / UNVERIFIED`。

Unix 探针依赖 `/bin/bash` 和 `id`。若 Bash 命令返回 1 或 127 且没有标准输出，宿主只在取得唯一指纹后尝试 Windows 探针。新连接再次核对指纹与账号。Windows PowerShell 5.1 的控制台读取曾偶发超时，改用标准输入句柄限时读取一个字节后通过。受限环境若不允许 `Add-Type`，登录核验会失败。

## 复测

在仓库根目录运行。第一条清空本次命令的真机目标，只使用临时配置和本机子进程。第二条需把 `lab` 换成已信任且允许测试的别名。

```sh
OHBABY_SSH_TEST_HOST= pnpm exec vitest run packages/ohbaby-agent/src/execution/ssh/
OHBABY_SSH_TEST_HOST=lab pnpm exec vitest run packages/ohbaby-agent/src/execution/ssh/login.live.integration.test.ts
```

本次 SSH 专项通过 25 项，真机用例另在两台设备上各运行一次，均通过。`ohbaby-agent` 包回归通过 5,414 项，跳过 13 项（含真机登录）。构建和类型检查通过。

尚未实测 Windows 宿主、跳板机、主机证书及其他目标平台。预检、安装、升级、共享连接与 Exec 握手留给 5B。届时要用实际操作的连接重做身份核验，另测放行与协议首帧的交接。
