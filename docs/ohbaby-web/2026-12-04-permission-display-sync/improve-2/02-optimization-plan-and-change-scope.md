# 分开操作，分开显示

前提是 [improve-1](../improve-1/02-optimization-plan-and-change-scope.md) 已经让两个字段都属于当前会话。第二阶段沿用同一条会话记录和已有的版本同步。

| 用户操作 | 后端应做的事 | 页面应看到什么 |
| --- | --- | --- |
| 输入框按 Shift+Tab | 只修改该会话的工作模式。模式提醒随下一次适用的执行更新 | Auto 变 Plan，或 Plan 变 Auto。权限卡片仍显示原级别 |
| 在权限卡片选择 Ask for approval 或 Full access | 只修改该会话的权限级别。Full access 仍需确认 | 卡片显示后端确认的新级别。模式保持原值 |
| 打开 Status | 读该会话的执行模式和审批级别，分别返回 | 两行分别为 Mode 和 Permission。例如 `Mode  Plan`、`Permission  Ask for approval` |

## 后端怎么拆

1. **操作分开，保存共用。** 模式操作只提交 mode，权限操作只提交 level，分别更新当前会话的对应字段。CLI 启动时显式传入两项才同时更新。底层复用一次会话更新和已有的 `session.changed` 通知。
2. **审批只看权限。** 评估工具调用时只传权限级别和适用规则。调度器比较排队前后的审批条件时也去掉 mode。切换模式不答复、不撤销已有审批，不让同一个工具重新询问。模式提醒继续从这场对话读取 Auto 或 Plan。
3. **空草稿也遵循同一交互。** Web 和 TUI 尚无会话 ID 时，Shift+Tab 和卡片只改这份草稿。TUI 的 /permission 也打开选择框。草稿执行 /status 时，显示标有“草稿”的 Mode 和 Permission，这是首次发送将使用的选择；不读取上次聊天，也不为了查询而新建会话。
4. **Status 分开返回。** 回包给出会话 ID、执行模式和权限级别三个独立信息。例如会话 A 的模式值是 `plan`，级别值是 `default`。显示时分别写成 Plan、Ask for approval。原先把 mode 放在 permission 对象里的调用方一起更新。

## 用户怎么操作

- **工作模式。** 在聊天输入框按现有的 Shift+Tab。Web 只调用模式操作，TUI 的同一按键从原来的 `permission.toggle-mode` 接到模式处理函数。确认对话框内的 Shift+Tab 继续负责移动键盘焦点。
- **权限。** 桌面点权限按钮打开卡片，窄屏从 More 进入相同的 Ask for approval / Full access 选择。打开卡片或移动焦点都不改变权限，只有选定后才提交。Web 选 Full access 时复用已有确认框。TUI 的既有 `/permission` 只打开选择框。**权限没有快捷键。**
- **查看状态。** Web 和 TUI 的 Status 均显示两行。Mode 只显示 Auto 或 Plan，Permission 只显示 Ask for approval 或 Full access。桌面和窄屏卡片使用相同的权限名称。会话数据还在加载或无法读取时显示对应提示。

由 Codex 实施粗估 1～2 小时，主要是清理混用的参数、覆盖不同 Status 入口、验证快捷键与卡片。[四种组合和验收步骤](04-test-and-acceptance.md)
