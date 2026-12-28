# 讨论记录与已确认范围

2026-12-27。问题来自 Windows 桌面实测，要求核查 macOS 和 Linux 的同类问题。

## 用户报告

> 启动前时间较长，且点击叉号后无法关闭

强制结束进程后，用户运行 `ohbaby update`，从脚本安装的 CLI 0.1.24 更新到 0.1.26。以下摘录保留失败顺序，省略本机路径。

```text
Cleanup for daemon process 22256 could not be confirmed.
ohbaby serve stop
daemon stopping
daemon not-running
ohbaby update
Cleanup for daemon process 22256 could not be confirmed.
```

## 已确认的方向

- 用户建议“用户点击叉号尝试关闭，或者mac使用command+q等如果有正在跑的任务可以先弹出确认框，确认后安全kill并退出”。需要检查实际终止与清理结果。
- 按优先级分析升级恢复、确认退出和启动速度。Gemini 4 Neon 负责规划，Opus 5.6 high 对抗审查，主代理负责可行性和多设备验证。
- “统一一套，列关键改动清单，整套写完一起审”。本轮先验证、写方案，讨论确认后再改产品代码。
- 用户另行授权恢复这台 Windows 机器的升级检查，并把实际 CLI 更新到 0.1.26。该授权只涵盖这台机器的修复，不涉及发布产品。

## 2026-12-27 追加确认

> 恢复启动和安装升级的问题要分开来，我甚至建议分多个issue在problem-lists/下，而不是一个议题来解决**允许恢复启动**和**允许安装升级**两个主要问题

拆为 [P0-A 允许恢复启动](../../2026-12-27-daemon-startup-recovery/improve-1/00-discussion.md) 和 [P0-B 允许安装升级](../../2026-12-27-upgrade-eligibility/improve-1/00-discussion.md)，分别判断、分别验收。先讨论 P0-A，每次只确认一个问题，确认后更新对应文档。最后统一评审。现场恢复成功不等于已经确定产品策略。

## 与已有行为的关系

[原升级方案的验收记录](../../2026-12-23-app-update/improve-1/05-implementation-and-acceptance.md)明确规定只用 App 时有任务或终端就拒绝退出。[侧栏终端设计](../../../plans/2026-12-24-ssh-sidebar-files-terminal.md)要求切换对话保留终端，草稿之间互相隔离。P1 调整最后一个桌面控制端的普通退出行为，允许用户确认后结束工作。升级仍不能中断工作，草稿隔离规则继续生效。

P0-A 八项、P0-B 十项及升级范围补充决策已确认。

## 2026-12-28 P1 第一问已确认 · 关窗和退出

> 同意，Windows/Linux 点击叉号请求退出，macOS 红叉和 ⌘W 统一隐藏并保留现场，⌘Q 或菜单退出才真正退出。

只隐藏主窗口时不触发停服检查。再次打开应用时恢复原窗口。真正退出时才按服务的使用情况决定影响范围。见[方案](02-optimization-plan-and-change-scope.md#L16)和[验收 Q1、Q6](04-test-and-acceptance.md)。

## 2026-12-28 P1 第二问已确认 · 共享服务时退出桌面

> 同意，共享服务仍有前台 serve 连接时只退出 App，最后一个控制端退出时才检查任务并确认停服，暂不新增草稿终端恢复机制。

即使没有打开网页，只要前台 `ohbaby serve` 仍连接，退出 App 就只断开桌面。只剩桌面时，空闲正常停服，有受影响的工作再确认。本轮不改变前台命令按 Ctrl+C 的行为。见[方案](02-optimization-plan-and-change-scope.md#L25)和[验收 Q5、Q5a](04-test-and-acceptance.md)。

## 2026-12-28 P1 第三问已确认 · 退出确认框

> 同意，使用原生多语言确认框（里面文字建议精简，不必过多），按实际影响分类计数，默认取消，工作减少不重复询问，仅在新增、替换或退出后果改变时重新确认。

正文只说会中断或保留什么。数量减少、工具轮换和进度变化不重复询问。见[方案](02-optimization-plan-and-change-scope.md#L37)和[验收 Q2、Q4、Q4a](04-test-and-acceptance.md)。

## 2026-12-28 P1 第四问已确认 · 检查超时或清理失败

> 同意，检查失败时允许仅关闭 App，停服已受理后最多观察12.5秒，异常时简短提醒，不新增强制结束后台的功能。

仅关闭 App 不代表服务已停止。回执丢失时先核实原实例，不自动重发停止请求。安装升级仍按 P0-B 独立复查。见[方案](02-optimization-plan-and-change-scope.md#L66)和[验收 Q7、Q7a、Q7b](04-test-and-acceptance.md)。

## 2026-12-28 P2 第一问已确认 · 启动窗口与取消

> 同意，启动时尽早显示极简的本地启动窗口，三端关闭启动窗均取消本次启动，不强杀后台，正式主窗口显示后再执行P1的关窗规则。

以正式主窗口实际显示为界。交接前退出只断开本次连接，不请求停服。交接后 macOS 红叉和 ⌘W 只隐藏主窗口。见[方案](02-optimization-plan-and-change-scope.md#L91)和[验收 S3、S3a、S3b](04-test-and-acceptance.md)。

## 2026-12-28 P2 第二问已确认 · 启动性能与验收目标

> 同意，先拆分TUI依赖，按上述方案和验收目标执行。更新文档，对P0-A、P0-B、P1、P2整套文档进行最终自检，让neon和opus交叉审查，重点检查各阶段决策是否存在冲突、遗漏和过度设计，有问题逐一和我讨论，暂不修改代码。

本轮先将 TUI 从服务启动路径移出。Windows 正式桌面新建后台时，首窗显示有效内容的中位数不超过 1 秒，实际可输入的配对改善中位数至少 0.4 秒。后台就绪缩短 15% 用于定位。复用服务和其他平台单独验证，不得出现可重复的性能退化。见[方案](02-optimization-plan-and-change-scope.md#L105)和[验收 S1、S2](04-test-and-acceptance.md#L69)。
