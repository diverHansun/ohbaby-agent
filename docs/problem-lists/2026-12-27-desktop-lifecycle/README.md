# 桌面退出、异常恢复与启动性能

Windows 上，用户在聊天结束后关不掉应用。强制结束后，旧版 CLI 又无法更新。两次失败依次发生在同一个后台服务上。启动时长另有原因，放在最后单独优化。

## 轮次与优先级

[第一轮](improve-1/00-discussion.md)于 2026-12-27 开始。范围包含桌面、CLI、共享服务及其安装脚本。以 `main@c061da42` 为代码基线，现场涉及 CLI 0.1.24 和桌面 0.1.26。P0-A 八项、P0-B 十项、升级范围补充决策、P1 四项决策及 P2 两项决策已确认，尚未实施。现场恢复与产品修复分开记录。

| 顺序 | 用户需要的结果 | 最容易漏掉的情况 |
| --- | --- | --- |
| [P0-A 恢复启动](../2026-12-27-daemon-startup-recovery/README.md) | 异常退出后，用户能重新打开 App 或启动服务 | 原进程编号已被其他程序占用 |
| [P0-B 安装升级](../2026-12-27-upgrade-eligibility/README.md) | 升级检查能给出可靠结论和可执行的下一步 | 旧程序打不开新库，当前实例缺少清理报告 |
| P1 确认退出 | 确认后结束受影响的工作，取消后继续使用 | 草稿终端不可见，确认期间任务或客户端变化 |
| P2 启动 | 尽快给出窗口反馈，减少后台就绪耗时 | 构建后的入口仍带终端界面，首个外网请求绕过代理 |

两个 P0 议题分别记录决策、改动和验收。允许启动不会自动授予安装权限。这里保留共同现场和整轮评审入口。

## 决策索引

四个阶段的方案均已定稿，尚未实施。[P0-B 第八问](../2026-12-27-upgrade-eligibility/improve-1/02-optimization-plan-and-change-scope.md#L136)已取消旧版非共享服务的升级停服特例。身份无法核实时，提示用户从原入口退出后重试。

| 阶段 | 已确认范围 |
| --- | --- |
| [P0-A 恢复启动](../2026-12-27-daemon-startup-recovery/improve-1/02-optimization-plan-and-change-scope.md) | 八项，覆盖进程身份、异常恢复、并发和超时 |
| [P0-B 安装升级](../2026-12-27-upgrade-eligibility/improve-1/02-optimization-plan-and-change-scope.md#L186) | 十项及升级范围补充决策，按入口区分安装权限 |
| [P1 桌面退出](improve-1/02-optimization-plan-and-change-scope.md#L14) | 四项，覆盖各平台关窗、共享服务、确认和异常处理 |
| P2 启动速度 | [启动窗与取消](improve-1/02-optimization-plan-and-change-scope.md#L91)、[拆分 TUI 依赖与验收目标](improve-1/02-optimization-plan-and-change-scope.md#L105) |

## 阅读顺序

1. [00 讨论记录](improve-1/00-discussion.md)列出已确认范围。
2. [01 现场、复现与根因](improve-1/01-problem-analysis-and-current-state.md)区分观察结果和推断。
3. [02 方案与关键改动清单](improve-1/02-optimization-plan-and-change-scope.md)列出已确认的行为和改动范围。
4. [03 参考实现与取舍](improve-1/03-reference-projects.md)说明为何保留现有共享服务协议。
5. [04 测试与验收标准](improve-1/04-test-and-acceptance.md)按阶段定义完成条件。

实施时按 02 开发、按 04 验证。完成实施后再写 `improve-1/05-implementation-acceptance.md`。自动升级不能主动断开客户端，也不能代用户接受清理风险。独立 TUI 生命周期和跨草稿的访问边界保持不变。
