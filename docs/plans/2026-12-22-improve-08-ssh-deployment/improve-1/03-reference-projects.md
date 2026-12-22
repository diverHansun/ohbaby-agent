# Improve 08 · 参考项目

以下路径相对本地 `code-cli/` 下各自的仓库。提交号用于复查源码。对照[实施方案](./02-optimization-plan-and-change-scope.md)，区分已有经验与 ohbaby 自己的取舍。

| 来源 | 实际做法 | 08 的取舍 |
| --- | --- | --- |
| Pi `e5f16d57a`，`packages/env/src/ssh.ts` 的 `detectPlatform`、`deployDaemon`、`runDaemon` | 识别平台，选择随包程序，使用远端系统工具校验已安装文件和上传结果，再通过 SSH 启动 | A、B 复用系统 SSH 和整文件摘要校验。ohbaby 还要处理同版修复和多宿主共用，单靠摘要命名不能标识两份内容相同的副本 |
| Pi，同提交的 `packages/env/src/connection.ts` 与 `apps/p2/plugins/envs/manager.ts` 的 `browser` | 首次请求可触发启动，同次启动供多个请求等待。目录浏览会话可缓存，过期后关闭 | C 合并首次准备并隔离取消。ohbaby 还需覆盖待审批与后台任务，按最后一份使用权释放计时，不在打开界面时预热所有设备 |
| DeepSeek Harness `bb6cdc38265`，`packages/experimental/exec-host-ssh/src/index.ts` 的 `connect` | 用 `ssh -T` 启动进程，交出输入、输出、结束通知与关闭操作，诊断输出单独收集 | A 交接字节流，执行协议仍归现有客户端。ohbaby 每次实际连接还要复核主机与账号 |
| DeepSeek Harness，同目录 `bootstrap/daemon.ts` 的 `remoteScript` 和安装判断 | 校验版本、协议和摘要。临时文件准备好后进入短发布过程，重新检查并更新目标 | B 借鉴锁内重查和先验证后发布。ohbaby 用同一 Rust 程序做本地维护，不引入该实验路径里的 Node.js 和独立 rg 安装流程 |

双宿主共用时的待清理列表、专用回退副本、监护进程持锁是 ohbaby 的设计选择。是否可靠取决于[实际产物的竞争测试](./04-test-and-acceptance.md)。
