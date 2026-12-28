# P0-B 允许安装升级

这里只判断更新程序和安装脚本什么时候可以替换文件，以及检查未通过时怎样帮助用户继续。允许启动服务不等于允许安装。另见 [P0-A 允许恢复启动](../2026-12-27-daemon-startup-recovery/README.md)。

## 第一轮 · 2026-12-27

十项决策及升级范围已确认。实施时先看[共同执行顺序](improve-1/02-optimization-plan-and-change-scope.md#L186)，再按下面各项核对边界。另见[交叉复审与遗留风险](../2026-12-27-desktop-lifecycle/improve-1/03-reference-projects.md#L27)。

[00 讨论记录](improve-1/00-discussion.md) · [01 现状](improve-1/01-problem-analysis-and-current-state.md) · [02 方案和改动清单](improve-1/02-optimization-plan-and-change-scope.md) · [04 验收用例](improve-1/04-test-and-acceptance.md)

第一问已确认。原服务已退出、仅缺少本次清理报告时，允许用户从交互终端主动升级。安装前复核并提醒一次，无需启动服务。

第二问已确认。上一次清理未确认时，用户可在原升级询问里知情选择，默认取消。若本次停服才发现清理异常，本轮不安装。自动和非交互升级不放宽。

第三问已确认。继续保留单份报告。新实例正常退出并确认清理后不再追溯旧异常。连续异常且仍有更早的 `unconfirmed` 报告时，复用第二问的风险确认。

第四问已确认。手动升级遇到 `stopped` 且无锁的收尾阶段，沿用 12 秒观察上限。确认原进程退出后复查，旧记录身份不明时不豁免。

第五问已确认。CLI 和安装脚本共用进程身份检查。确认 PID 已被复用后按原进程退出处理。身份不明时保留现场，不发送凭据或停止同号进程。

第六问已确认。上次状态为 `crashed` 或 `stopping` 且缺少对应报告时，确认原进程退出后，允许用户手动升级。复用第二问的一次风险确认，默认取消。

第七问已确认。记录不完整但有效、相关旧进程均已退出时，用户可确认后手动升级。持续损坏、同一实例身份矛盾或无法核实时保留现场。

第八问已确认。CLI 升级仅在共享服务身份明确、空闲且用户确认影响后才可断开连接。桌面在用或有实际工作时不安装。自动更新不得断开连接。[旧版非共享服务](improve-1/02-optimization-plan-and-change-scope.md#L136)由用户从原入口退出，升级程序不代为停服。

[第八问补充已确认](improve-1/02-optimization-plan-and-change-scope.md#L138)。App 正常升级时保留向已安装旧版 CLI 的单向同步，成功后重启 App。CLI 只升级自己的安装包，若停止了前台服务，提示用户手动恢复。

[第九问已确认](improve-1/02-optimization-plan-and-change-scope.md#L146)。本次停服清理异常时中止安装，保留安装包。用户明确确认后重新检查，异常恢复升级只更新 App，正常升级保留 CLI 同步。

[第十问已确认](improve-1/02-optimization-plan-and-change-scope.md#L163)。独立运行安装脚本时，确认原服务已退出后，历史清理异常只提醒。进程存活、身份不明、记录损坏或安装期间现场变化均拦截。

沿用[桌面生命周期总览](../2026-12-27-desktop-lifecycle/README.md)的现场记录、[03 参考实现](../2026-12-27-desktop-lifecycle/improve-1/03-reference-projects.md)和测试基线。产品代码尚未改动。
