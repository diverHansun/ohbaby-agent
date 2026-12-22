# 本机 Bash 进程清理与普通 SSH

本议题只改宿主上的 Bash 工具。交互终端、Rust 执行器、协议客户端和远程工作区的连接管理各自独立。

| 轮次 | 开始日期 | 触发原因 | 进展 |
| --- | --- | --- | --- |
| Improve 1 | 2026-12-22 | 对齐本机与远端命令的结束行为 | 已验收（macOS） |

按 02 实施，按 04 验证，05 保存实际验收结果。用户已决定把普通 SSH 的展示和提示单独留给下一轮，先验证通用进程行为。

## Improve 1 · 主进程退出后的清理

[00 讨论](improve-1/00-discussion.md) · [01 现状](improve-1/01-problem-analysis-and-current-state.md) · [02 方案](improve-1/02-optimization-plan-and-change-scope.md) · [03 参考](improve-1/03-reference-projects.md) · [04 验收标准](improve-1/04-test-and-acceptance.md) · [05 验收记录](improve-1/05-implementation-acceptance.md)
