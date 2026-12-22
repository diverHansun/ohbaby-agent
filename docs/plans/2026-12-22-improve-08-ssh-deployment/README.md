# Improve 08 · SSH 自动部署与连接生命周期

[分批实施指南 5B](../2026-12-21-ohbaby-exec-implementation.md#与后续阶段的交接) · 2026-12-22 开启第一轮 `improve-1`，方案 B 已确认，尚未实施。

用户在添加远程工作区时选中树莓派，宿主自动准备执行器。两个会话可以共用一条健康通道。另一台电脑升级同一台树莓派上的程序时，原来的任务仍能跑完。普通 Bash 调用 SSH、列出设备和测试登录都不触发安装。

## 阅读顺序

| 第一轮文档 | 解决的问题 |
| --- | --- |
| [00 讨论结论](./improve-1/00-discussion.md) | 如何分配宿主和 Rust 程序的职责 |
| [01 现状与缺口](./improve-1/01-problem-analysis-and-current-state.md) | 从登录测试到真实工具还缺哪几步 |
| [02 实施方案](./improve-1/02-optimization-plan-and-change-scope.md) | 哪些工作能并行，如何发布、复用、断开与恢复 |
| [03 参考项目](./improve-1/03-reference-projects.md) | Pi 与 DeepSeek Harness 的可借鉴之处 |
| [04 测试与验收](./improve-1/04-test-and-acceptance.md) | 如何验证双宿主竞争、共享通道和异常退出 |
| 05 实施验收 | 全轮实施结束后再写 `05-implementation-acceptance.md` |

08-A 至 D 共用一轮，开发以 02 为准，验收以 04 为准。A 扩展 OpenSSH 传输，B 负责部署，C 管理连接。B 的 Rust 部分先交给 [07 打包](../2026-12-22-ohbaby-exec-release.md)，D 再用实际产物与 [06 工具](../../problem-lists/2026-12-22-exec-host-integration/README.md)联调。会话绑定、目录选择器和 Web、TUI 接入留给[总规划阶段 6、7](../2026-12-14-session-workspaces-and-remote-execution.md#开发阶段)。
