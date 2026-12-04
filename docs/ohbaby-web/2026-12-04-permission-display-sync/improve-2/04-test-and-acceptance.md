# 验收：一个动作只改一项

下面四组是同一会话合法的状态。每组都在 Web 和 TUI 的 Status 查看，Permission 一行只能出现表中第二列。测试用同一种需要审批的工具、相同规则和参数直接调用后端；模型在 Plan 下可能主动选择不执行工具，因此不能仅凭模型行为判断测试是否通过。

| Mode | Permission | 该工具已请求执行时 |
| --- | --- | --- |
| Auto | Ask for approval | 等待审批 |
| Plan | Ask for approval | 等待审批 |
| Auto | Full access | 按完全访问处理 |
| Plan | Full access | 按完全访问处理 |

1. 在 A 的输入框按 Shift+Tab，再按一次。检查往返请求仅修改 mode，Permission 始终不变；B 的两项值也不变。预先挂起的审批继续等待，按原请求 ID 回答一次。
2. 分别从桌面和窄屏 More 打开权限卡片。只打开、关闭或移动选中项时，权限写请求数均为零。选定 Ask for approval 或 Full access 后再检查。开启 Full access 后先取消一次，再确认一次；取消时没有权限写入，确认时只提交 level。模式始终不变。确认框内 Shift+Tab 只移动焦点。
3. 在旧的 A 确认框出现后切换 B 或断线，旧点击和按键均不能修改 B。手工检查输入框、权限卡片及可访问性标签：权限没有独立快捷键，也没有把 Shift+Tab 标为权限切换。
4. 比对 Web 弹窗、TUI 弹窗及文本版 Status。普通用户看到独立的 Mode 和 Permission。再测试 `--mode`、`--permission` 分别单独传入时，恢复会话保留另一个字段；无参数时保留两项。

5. 在 Web、TUI 的新草稿中先用 Shift+Tab 切到 Plan，再从卡片选 Ask for approval，打开 Status 应看到明确标有草稿的 Plan、Ask for approval；后台不出现新会话。切到已有会话后立即以该会话的记录为准。

通过条件是四组工具判断、用户操作、服务端实际读回和页面显示全部一致。还需通过 [improve-1 的两会话隔离验收](../improve-1/04-test-and-acceptance.md)。
