# ToolExecutionEnvironment · 本机工具执行环境

[总规划](../../plans/2026-12-14-session-workspaces-and-remote-execution.md)的阶段 1 可以在一台电脑上独立开发、测试和验收。用户照常使用 TUI 或 `ohbaby serve`，工具参数和审批方式保持不变。

一次工作区工具调用从调度前的资源规划到执行结束，始终通过同一目标环境操作文件和进程。生产环境只接入本机。测试可以替换执行环境，验证工具有没有在别处直接读写本机文件。

## 轮次

| 轮次 | 开启日期 | 触发原因 | 状态 |
| --- | --- | --- | --- |
| improve-1 | 2026-12-15 | 工具已经接收工作目录，部分调度和执行逻辑仍直接访问本机 | 已完成实施与验收（T1–T10 通过，待合入 main 复验） |

本轮分四步。先提取接口和本机实现，再接入调度与审批查询，然后并行迁移文件、搜索、进程，最后联合回归。多工作区、权限策略调整、SSH 和 Rust 执行器各有独立议题，不参与本轮验收。

## 设计补充

八项讨论结论保持不变。[02 实施方案](improve-1/02-optimization-plan-and-change-scope.md) 第 2.2 节给出旧接口归属和 TypeScript 草图，第 2.4 节明确路径查询、图片读取、目录创建、Bash 版本观察、撤销与进程恢复的分工。第 2.5 节限定默认工作目录的来源。

第一阶段没有待定的产品选择。后续按总规划再讨论跨设备文件锁、撤销历史如何区分设备，以及断线后哪些进程可以恢复。本轮无需为这些问题增加字段或实现。

## 阅读顺序

| 文档 | 用途 |
| --- | --- |
| [00 讨论结论](improve-1/00-discussion.md) | 八项决定和本轮边界 |
| [01 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 哪些调用仍然依赖本机，已有设计如何约束改造 |
| [02 实施方案](improve-1/02-optimization-plan-and-change-scope.md) | 开发时按这份方案分工、集成和回退 |
| [03 参考项目](improve-1/03-reference-projects.md) | 对照 Pi、DeepSeek Harness 和 Codex 的源码理解取舍 |
| [04 测试与验收](improve-1/04-test-and-acceptance.md) | 每步自测和最终验收的依据 |
| [05 实施验收](improve-1/05-implementation-acceptance.md) | 阶段 1 实施记录、对抗性审查与 T1–T10 实测验收结果 |
