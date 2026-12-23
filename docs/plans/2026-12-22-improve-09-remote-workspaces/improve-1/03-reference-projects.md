# Improve 09 · 参考项目

以下路径相对本地 `code-cli/` 下各项目，提交号供复查。参考范围限于工作区如何指向设备、登录、信任与目录浏览。传输和安装另见 [08 的参考项目](../../2026-12-22-improve-08-ssh-deployment/improve-1/03-reference-projects.md)。

| 代码位置 | 观察 | 对 [02](./02-optimization-plan-and-change-scope.md) 的影响 |
| --- | --- | --- |
| Pi `e5f16d57a`，`apps/p4/plugins/ssh/host-connections.ts:46,79`、`ssh-connection.ts:25` | 连接按目标条件复用。为某个位置创建执行环境时，文件系统标识与工作目录分别传入 | A、C 分开会话编号、文件系统、目录和临时通道。同一设备可以有多个授权根，不按每个文件夹开连接 |
| Pi，同提交的 `apps/p4/plugins/ssh/access.ts:253,263,302` | 选择系统登录身份时额外核实所有者，使用已保存的系统配置也会检查 | B 在宿主区分管理设备与使用已授权目录。ohbaby 沿用自己的入口与认证约定，不引入 Pi 的账户和凭据存储 |
| Pi，同提交的 `apps/p2/plugins/envs/manager.ts:306,590–646` | 用户目录可作为浏览起点。浏览连接可复用并限时释放 | B 在用户选定具体 SSH 设备时立即申请通道并读取起始目录。采用 08 的连接管理器，避免额外的浏览连接池和批量预热 |
| DeepSeek Harness `bb6cdc38265`，`packages/experimental/exec-host/src/handle.ts:1–14` | 显示名称和稳定的执行目标引用分开 | A 让模型引用会话内工作区号，标签只用于显示。编号由宿主分配，无需引入全局设备注册表 |

会话断开、同设备多目录授权和队列交接沿用 ohbaby 的[会话规则](../../../ssh/data-model.md#4-恢复会话时怎么判断)，这些行为需要用本项目的[验收用例](./04-test-and-acceptance.md)证明。

## 密码与首次指纹

| 本地源码 | 观察 | 09 的取舍 |
| --- | --- | --- |
| Pi `e5f16d57a`，`apps/p2/plugins/envs/EnvsPanel.tsx:281,1474`、`config.ts:240` | P2 引导核对主机指纹，登录依靠系统密钥或代理 | 已有密钥的用户无需输入密码 |
| Pi 同提交，`apps/p4/plugins/ssh/contract.ts:94`、`master.ts:1` | P4 区分账号密码和私钥口令。密码登录通过 askpass 配合主连接复用 | 只支持可选的账号密码，保留现有连接管理器 |
| DeepSeek Harness `bb6cdc38265`，`packages/experimental/exec-host-ssh/src/index.ts:232,328–367` | 实验模块读取已有信任，未知主机可由用户核对，新增记录写入自己的 `known_hosts` | 采用独立信任记录，保留系统信任和严格校验。主机变化停止 |
| Kimi Code `bf438aa5bb`，`packages/agent-core-v2/src/remote/client/` 下的 `remoteEnvironmentProvider.ts:349–388`、`sshAskpass.ts:12`、`launchers.ts:20` | 认证失败后可补密码，按环境临时复用。首次主机使用 [`accept-new`](https://man.openbsd.org/ssh_config#StrictHostKeyChecking) 自动接受 | 借鉴临时使用密码。首次主机仍须用户核对 |
