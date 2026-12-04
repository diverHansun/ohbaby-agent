# 每场对话各自保存模式和权限

在同一个工作区打开 A、B 两个聊天。你可以让 A 使用 Plan 和 Full access，让 B 使用 Auto 和 Ask for approval。切换标签、刷新页面、恢复会话后，各自的设置仍然有效。

| 想做什么 | 在哪里操作 | 影响什么 |
| --- | --- | --- |
| 改工作模式 | 在输入框按现有的 **Shift+Tab** | 当前会话在 Auto 和 Plan 之间切换 |
| 改权限 | 在当前会话的**权限卡片**选择 Ask for approval 或 Full access | 当前会话运行工具时是否需要审批。权限切换没有快捷键 |
| 查看状态 | 执行 `/status` | 分两行显示，如 `Mode  Plan`、`Permission  Ask for approval` |

## 两个实施阶段

| 阶段 | 怎么做 | 怎么证明做对了 |
| --- | --- | --- |
| [improve-1 · 按会话隔离](improve-1/02-optimization-plan-and-change-scope.md) | 保存和执行都认会话 ID。输入框、Status 和实际工具读同一场对话 | A 的工具获准执行时，B 的同类工具仍停下来等审批。[验收](improve-1/04-test-and-acceptance.md) |
| [improve-2 · 拆开模式和权限](improve-2/02-optimization-plan-and-change-scope.md) | 后端分别处理两种操作，前端保留快捷键和权限卡片，Status 分行展示 | 四种组合都成立。切任一项只改变当前会话的这一项。[验收](improve-2/04-test-and-acceptance.md) |

两个阶段已于 2026-12-04 在本地工作树实施。先在同一工作区的 A、B 两场聊天验证真实工具审批和重启恢复，再拆开模式和权限的操作。见[实施验收记录](05-implementation-and-acceptance.md)。

问题背景见 [讨论记录](improve-1/00-discussion.md)、[复现与源码](improve-1/01-problem-analysis-and-current-state.md)和[参考实现](improve-1/03-reference-projects.md)。第二阶段另有[交互约定](improve-2/00-discussion.md)和[前后端现状](improve-2/01-problem-analysis-and-current-state.md)。两阶段共用同一份参考实现。
