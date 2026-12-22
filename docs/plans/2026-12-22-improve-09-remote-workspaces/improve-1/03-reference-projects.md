# Improve 09 · 参考项目

以下路径相对本地 `code-cli/` 下各项目，提交号供复查。参考范围限于工作区如何指向设备、谁能选择设备和如何浏览目录。传输和安装另见 [08 的参考项目](../../2026-12-22-improve-08-ssh-deployment/improve-1/03-reference-projects.md)。

| 代码位置 | 观察 | 对 [02](./02-optimization-plan-and-change-scope.md) 的影响 |
| --- | --- | --- |
| Pi `e5f16d57a`，`apps/p4/plugins/ssh/host-connections.ts:46,79`、`ssh-connection.ts:25` | 连接按目标条件复用。为某个位置创建执行环境时，文件系统标识与工作目录分别传入 | A、C 分开会话编号、文件系统、目录和临时通道。同一设备可以有多个授权根，不按每个文件夹开连接 |
| Pi，同提交的 `apps/p4/plugins/ssh/access.ts:253,263,302` | 选择系统登录身份时额外核实所有者，使用已保存的系统配置也会检查 | B 在宿主区分管理设备与使用已授权目录。ohbaby 沿用自己的入口与认证约定，不引入 Pi 的账户和凭据存储 |
| Pi，同提交的 `apps/p2/plugins/envs/manager.ts:306,590–646` | 用户目录可作为浏览起点。浏览连接可复用并限时释放 | B、D 沿用用户主动选设备后的目录浏览。采用 08 的连接管理器，避免额外的浏览连接池和批量预热 |
| DeepSeek Harness `bb6cdc38265`，`packages/experimental/exec-host/src/handle.ts:1–14` | 显示名称和稳定的执行目标引用分开 | A 让模型引用会话内工作区号，标签只用于显示。编号由宿主分配，无需引入全局设备注册表 |

会话断开、混合授权和队列交接沿用 ohbaby 的[会话规则](../../../ssh/data-model.md#4-恢复会话时怎么判断)，这些行为需要用本项目的[验收用例](./04-test-and-acceptance.md)证明。
