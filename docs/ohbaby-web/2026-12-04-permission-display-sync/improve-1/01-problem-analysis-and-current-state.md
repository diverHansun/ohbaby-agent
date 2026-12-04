# 为什么页面和实际执行会对不上

2026-12-04 在已安装的 0.1.21 上复查，源码基线为 `745c2754`。以下是修复前的观察。

| 操作 | 输入框 | 当场执行的 Status |
| --- | --- | --- |
| 重开用户原会话 | Ask for approval | auto · default |
| 隔离实例先打开完全访问，再用新标签进入会话 | Ask for approval | auto · full-access |
| 在这个标签重新选择 Ask for approval | Ask for approval | 仍是 auto · full-access |

原会话在截图前由谁修改过权限无法追溯。隔离实例证实了两个独立的问题。

**后台只有一份 mode 和 level。** 同一实例里的工具读同一份值，只有记住的规则按会话分组。就算把输入框显示改准，A 开启完全访问仍可能改变 B 的工具行为。调度器在普通调用、外部路径预检和排队后复核时都会读权限。审批管理器也会再读一次。[权限状态](../../../../packages/ohbaby-agent/src/permission/state.ts) · [调度器](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts) · [审批管理器](../../../../packages/ohbaby-agent/src/permission/manager.ts)

**输入框把缺值当成了默认值。** Web 恢复会话时读取的视图没有这两个字段。待审批接口回答的是“有哪些操作在等我”，也没有当前级别。输入框拿不到值就显示 Auto 和 Ask for approval，菜单又把一次明确选择 Ask for approval 当成重复操作。Status 则读取了后台当时的设置。[会话恢复](../../../../apps/ohbaby-web/src/api/daemon/client-sync.ts) · [输入框取值](../../../../apps/ohbaby-web/src/ui/session/selectors.ts) · [权限卡片](../../../../apps/ohbaby-web/src/ui/permissions/PermissionPolicyControl.tsx) · [Status 命令](../../../../packages/ohbaby-agent/src/commands/builtin.ts)

仓库已有合适的传递路径。模型和推理设置存放在会话记录中；页面重新打开时取会话视图，在线期间接收带会话 ID 和版本的变更。这个修复可直接复用这条路径。[会话存储](../../../../packages/ohbaby-agent/src/services/session/database-store.ts) · [会话视图契约](../../../../packages/ohbaby-sdk/src/contract/session-view.ts)
