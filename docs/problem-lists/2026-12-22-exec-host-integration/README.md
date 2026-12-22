# Improve 06 · 让现有工具使用远端执行环境

[分批实施指南 4.4](../../plans/2026-12-21-ohbaby-exec-implementation.md#执行器的五批交付) · 2026-12-22 · 第一轮已实施，本机管道验收结果见[05 验收记录](./improve-1/05-acceptance.md)。

同一轮中，Agent 先读本机的 `src/main.ts`，再读树莓派上的同名文件。两次都用 Read。用户批准修改哪一份，工具就只能改哪一份。06 用本机管道连接真实 Rust 执行器，在没有 SSH 的情况下验证这条路径。

## 阅读顺序

| 第一轮文档 | 回答的问题 |
| --- | --- |
| [00 讨论结论](./improve-1/00-discussion.md) | 哪些行为已经确定，哪些不在本轮 |
| [01 代码现状](./improve-1/01-problem-analysis-and-current-state.md) | 集成分支里已有的能力，以及它们在哪里断开 |
| [02 实施方案](./improve-1/02-optimization-plan-and-change-scope.md) | 06-A 先定调用目标，06-B 和 06-C 再分别接命令与文件 |
| [03 参考项目](./improve-1/03-reference-projects.md) | Pi 和 DeepSeek Harness 哪些做法可以借用 |
| [04 验收标准](./improve-1/04-test-and-acceptance.md) | 如何证明没有选错设备、误报成功或误覆盖文件 |
| [05 验收记录](./improve-1/05-acceptance.md) | 分批提交、真实管道结果、联合故障场景和未测范围 |

06 是交付批次，`improve-1` 是这个议题的第一轮。A、B、C 共用一次联合验收。[Improve 07](../../plans/2026-12-22-ohbaby-exec-release.md) 可并行准备构建和打包。08-B 的 Rust 维护入口就绪后，先验两个 Linux 目标，再验四平台候选包。后续 SSH 部署、工作区持久化及界面按[总计划](../../plans/2026-12-14-session-workspaces-and-remote-execution.md#开发阶段)推进。
