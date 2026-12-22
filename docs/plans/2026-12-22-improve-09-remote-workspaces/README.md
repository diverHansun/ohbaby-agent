# Improve 09 · 跨设备会话与工作区

[总规划阶段 6、7](../2026-12-14-session-workspaces-and-remote-execution.md#开发阶段) · 2026-12-22 开启第一轮 `improve-1` · 规划，尚未实施。

用户在 Mac 上的会话里添加树莓派目录，让 Agent 对比两边的同名文件，再到树莓派上跑测试。把树莓派设为主工作区后，新一轮默认在那里操作。断开树莓派仍能打开这段对话，继续使用明确选定的本机目录。文件不会自动同步。

## 阅读顺序

| 第一轮文档 | 要解决的问题 |
| --- | --- |
| [00 讨论结论](./improve-1/00-discussion.md) | 谁能添加设备，什么时候授权，首版做到哪里 |
| [01 现状与缺口](./improve-1/01-problem-analysis-and-current-state.md) | 哪些地方仍把工作区当成本机路径 |
| [02 实施方案](./improve-1/02-optimization-plan-and-change-scope.md) | 绑定、授权、队列和界面如何分工，哪些可以并行 |
| [03 参考项目](./improve-1/03-reference-projects.md) | Pi 和 DeepSeek Harness 的做法与适用范围 |
| [04 测试与验收](./improve-1/04-test-and-acceptance.md) | 如何验证老会话、断开、换主目录和真实跨设备操作 |
| 05 实施验收 | 完成本轮后再写 `05-implementation-acceptance.md` |

09-A 至 D 属于同一轮。开发以 02 为准，验收以 04 为准。09 复用 [06 的工具与授权](../../problem-lists/2026-12-22-exec-host-integration/README.md)和 [08 的 SSH 通道](../2026-12-22-improve-08-ssh-deployment/README.md)。[07 的实际发行包](../2026-12-22-ohbaby-exec-release.md)经过 08 实机联调后再进入跨设备验收。09 不另建项目管理、设备注册或远端服务。
