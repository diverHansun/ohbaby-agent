# Sandbox 的执行边界 · 阶段 2B

Agent 可以直接读取工作区外的普通文件。接下来如果要修改它，谁来判断是否需要审批？审批期间文件链接换了目标，又该在哪里拦住？

这组文档从这两个问题出发，说明 Sandbox 如何检查目标和使用已获授权的范围。对应[总规划](../../plans/2026-12-14-session-workspaces-and-remote-execution.md)的阶段 2B，接续[阶段 1 的执行环境验收](../2026-12-15-execution-environment/improve-1/05-implementation-acceptance.md)。

| 轮次 | 开启日期 | 起因 | 状态 |
| --- | --- | --- | --- |
| improve-1 | 2026-12-16 | 执行接口已经统一，路径判断仍分散在租约、调度器和 Bash 中 | 第三轮互审已完成。已对齐敏感范围、恢复计划与 Git 目标核验。尚未实施或验收 |

## 阅读顺序

| 文档 | 用途 |
| --- | --- |
| [00 讨论结论](improve-1/00-discussion.md) | 确认本轮范围 |
| [01 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 查当前行为和源码依据 |
| [02 方案与分工](improve-1/02-optimization-plan-and-change-scope.md) | 实施依据，含与 Permission 的交接条件 |
| [03 参考项目](improve-1/03-reference-projects.md) | 对照五个项目的本机执行、系统级隔离和评测容器 |
| [04 测试与验收](improve-1/04-test-and-acceptance.md) | 分开验证 2B 自身和 2A × 2B 联调 |
| `05-implementation-acceptance.md` | 实施完成后独立验收时再写 |

本轮只规划 Sandbox。Permission 的审批策略由 2A 单独规划。审批协议及调度器中的审批调用由 2A 合入，2B 提供执行事实、边界复核和资源管理交接。联合验收通过后再接入多工作区。生产环境仍只运行本机后端。
