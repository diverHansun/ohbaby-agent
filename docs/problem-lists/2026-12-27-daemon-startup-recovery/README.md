# P0-A 允许恢复启动

这里只判断用户主动打开 App 或运行 `ohbaby serve` 时，能否安全启动服务。启动成功不能证明上次退出已完成清理。另见 [P0-B 允许安装升级](../2026-12-27-upgrade-eligibility/README.md)。

## 第一轮 · 2026-12-27

[00 已确认范围](improve-1/00-discussion.md) · [01 现状](improve-1/01-problem-analysis-and-current-state.md) · [02 方案和改动清单](improve-1/02-optimization-plan-and-change-scope.md) · [04 验收用例](improve-1/04-test-and-acceptance.md)

八项决策已确认。旧进程明确不存在时走正常启动。新记录用 PID 和系统进程创建标识识别复用。旧记录无法核实时保留现场，提供重试指引。桌面端沿用系统原生弹窗。原进程已退出但清理未确认时，正常启动并提醒一次。桌面与 CLI 并发启动时共享兼容服务，每次启动共用 45 秒等待上限。超时结束本轮等待，取消过期连接，保留服务的空闲退出机制。记录缺失或矛盾时先核验相关旧实例，持续损坏或身份不明时保留现场。

沿用[桌面生命周期总览](../2026-12-27-desktop-lifecycle/README.md)的现场记录、[03 参考实现](../2026-12-27-desktop-lifecycle/improve-1/03-reference-projects.md)和测试基线。产品代码尚未改动。
