# 00 · 已确认的八项决定

2026-12-15。范围限于[总规划](../../../plans/2026-12-14-session-workspaces-and-remote-execution.md)的第一阶段。希望在不改变本机使用体验的前提下，把工作区工具对本机文件系统和进程的直接依赖集中到本机实现中。

| 问题 | 结论 |
| --- | --- |
| 01 改造边界 | 从资源规划开始，审批所需的文件查询、实际执行和进程清理共用同一目标。权限判断仍在宿主。 |
| 02 接口组织 | 将 `ToolExecutionEnvironment` 提取到 `packages/ohbaby-agent/src/execution/`，组合 `fs`、`search` 和 `process`。 |
| 03 环境复用 | 每轮运行提供默认环境。调度器在规划资源前确定本次调用的目标。沿用现有的环境保留和释放机制。第一阶段只有本机。 |
| 04 文件操作 | 普通操作复用 Node.js，保留 ohbaby 现有的文件版本检查、原子写入和撤销备份。按工具需要提供接口。 |
| 05 Edit | Agent 读取原文和版本，完成文本替换并生成差异。实际写入由目标环境复查版本，再原子写回。 |
| 06 代码搜索 | Grep、Glob 复用现有 ripgrep 实现。List 走文件系统。联网搜索保持原样。 |
| 07 Bash | 保留 Bash 和后台任务管理。让 `ShellJobRegistry` 通过 `ProcessHandle` 操作进程，解除对 Node.js `ChildProcess` 的直接依赖。 |
| 08 实施与验收 | 先接口，后调度，再并行迁移三组工具，最后做本机回归和模拟环境验证。普通 TUI 与 `ohbaby serve` 共用一套逻辑。 |

## 本轮边界

- 不改变工具参数、用户界面、会话归属、审批规则或沙箱策略。不新增工作区选择器、环境池或管理服务。
- 不实现多工作区、SSH、`ohbaby-runner` 或通信协议。开发和验收无需配置远端机器。
- [文件撤销](../../2026-12-14-rewind-files/improve-1/00-discussion.md)已合入本轮代码基线。继续沿用现有备份和恢复规则，备份存放在 Agent 所在机器。

[源码对照](03-reference-projects.md)记录了 Pi、DeepSeek Harness 和 Codex 的设计取舍。实际改造以 [02](02-optimization-plan-and-change-scope.md) 为准。
