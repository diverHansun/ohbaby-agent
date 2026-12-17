# 01 · 目前缺少的能力

以下分析记录最初的 `6de78fb5` 基线。2026-12-17 复核 `feb6d3ed` 时，第一轮已有 [requestApproval](../../../../packages/ohbaby-agent/src/permission/manager.ts#L634) 和执行前复核。自动审核回调目前只接收工具名、展示摘要与取消信号，仍需接入任务依据、实际目标和模型请求。当前[自动分支](../../../../packages/ohbaby-agent/src/permission/manager.ts#L659)直接调用审核回调，[撤销逻辑](../../../../packages/ohbaby-agent/src/permission/manager.ts#L358)只遍历人工待答请求。来源失效时，单靠这条撤销路径无法及时停止在途模型请求。

## P1 · 等级和审核入口

[SDK 的 UiPermissionLevel](../../../../packages/ohbaby-sdk/src/contract/snapshot.ts#L27)和 [Server 的权限设置](../../../../packages/ohbaby-server/src/protocols/web/routes/permissions.ts#L50)只接受两档。[内置命令](../../../../packages/ohbaby-agent/src/commands/builtin.ts#L627)和[启动参数](../../../../packages/ohbaby-sdk/src/contract/daemon-startup-intent.ts#L16)也限定了两档。

还有一个容易漏掉的入口。[会话服务](../../../../packages/ohbaby-agent/src/services/session/manager.ts#L175)只复用默认权限的空会话。[界面层](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/session-controller.ts#L105)和[最终校验](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L3287)按权限排除 Full access。若只扩展枚举，新建默认会话时有可能误用已经选了 Auto-review 的空会话。

[Permission 管理器](../../../../packages/ohbaby-agent/src/permission/manager.ts#L142)负责请求、等待和答复。这里的 [`auto_approved`](../../../../packages/ohbaby-agent/src/permission/manager.ts#L428)是已有授权匹配其他待批请求后的结算。若拿它表示 AI 通过，会混淆人工记住的授权和本次审核结果。

当前 [requestApproval](../../../../packages/ohbaby-agent/src/permission/manager.ts#L659) 将模拟审核的否决映射成 `reject`。[preflightCall](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L928) 继而写出 `Tool rejected by user`。接入真实审核时需要保留拒绝来源，避免主代理把模型判断当作新的用户指令。

## P2 · 模型请求和成本

[LLMRequestPurpose](../../../../packages/ohbaby-llm/src/providers/types.ts#L8)尚无审核用途。[会话标题生成](../../../../packages/ohbaby-agent/src/services/session/title-generator.ts#L124)已有使用现成客户端、传入取消信号、等待完整输出的做法。[模型客户端池](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/model-client-pool.ts#L49)负责模型解析与复用。

[默认重试策略](../../../../packages/ohbaby-llm/src/client/retry.ts#L20)最多重试 5 次。[流式请求](../../../../packages/ohbaby-llm/src/client/streaming.ts#L405)允许单次配置重试策略。[请求观测](../../../../packages/ohbaby-llm/src/client/types.ts#L263)统计适配器调用，无法单凭这个计数断言底层网络请求次数。

[模型解析](../../../../packages/ohbaby-agent/src/config/llm/model-document.ts#L594)在显式模型已删除时会返回默认配置和 `removedEntryId`。审核若只检查能否取得客户端，就可能把原任务交给用户未选的模型。

## P3 · 权限选择与审核中的提示

[审批快照](../../../../packages/ohbaby-sdk/src/contract/permission.ts#L9)保存人工待答请求。[事件投影](../../../../packages/ohbaby-agent/src/adapters/app-events/permission-projection.ts#L210)加入请求，结算时移除。[Web 审批区](../../../../apps/ohbaby-web/src/ui/permissions/ApprovalPanel.tsx#L58)负责分页和回答，[TUI 对话框](../../../../packages/ohbaby-cli/src/tui/dialogs/permission-dialog.tsx#L42)根据可选操作处理输入。[运行状态](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L3016)根据人工待答队列投影。将 AI 审核塞进这个队列，即使没有按钮，也会显示为等待用户审批。[调度器的 preflightCall](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L871)还会提前切到人工待批状态。

[Web 权限选择器](../../../../apps/ohbaby-web/src/ui/permissions/PermissionPolicyControl.tsx#L134)、[TUI 新会话卡片](../../../../packages/ohbaby-cli/src/tui/dialogs/draft-permission-card.tsx#L39)和 [Status](../../../../apps/ohbaby-web/src/api/daemon/status-settings.ts#L21)也要识别新等级。选择权限和查看某次审核结果是两个动作。[Web 工具行](../../../../apps/ohbaby-web/src/ui/conversation/tool-card.tsx#L86)和 [TUI 工具行](../../../../packages/ohbaby-cli/src/tui/components/message/parts/tool-part.tsx#L38)都已能取得执行状态。

另有两处同步风险。[SDK 的权限同步](../../../../packages/ohbaby-sdk/src/sync/permission-sync.ts#L150)要求人工审批事件的版本连续，[服务端路由](../../../../packages/ohbaby-server/src/coordination/permission-router.ts#L47)仅对已识别的事件按所属会话过滤。新增事件需要明确接收范围。[旧版 Web](../../../../apps/ohbaby-web/src/ui/permissions/PermissionPolicyControl.tsx#L138)则会把未知等级显示为第一项。

## P4 · 审核完成后目标仍可能变化

[调度器](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1517)在执行前最多准备三次上下文。这个上限控制执行准备次数，不能直接用作审核请求次数。等待期间可能取消、撤销授权或改指目标。AI 给出肯定答复时，工具可能已失效。最终能否启动仍取决于第一轮 Permission 和 Sandbox 的复核。

## P5 · 通过审核与工具执行成功是两件事

[工具状态落库](../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L2085)保存 `metadata.execution`。[SDK](../../../../packages/ohbaby-sdk/src/contract/execution.ts#L186)只投影列明的字段。进入工具终态后，[调度器](../../../../packages/ohbaby-agent/src/core/tool-scheduler/delivery.ts#L57)和 SDK 仅合并清理进度。审核结束得晚于工具结算时，界面可能漏掉原因。[异常退出恢复](../../../../packages/ohbaby-agent/src/runtime/execution-recovery/history.ts#L84)也要能区分未完成的审核和已经启动的操作。

## P6 · 模型判断和等待时间没有实测数据

第一轮的模拟回调可以验证调度与取消，无法回答实际模型会不会把合理操作拦下、会不会扩大授权、用户多等多久。审核与主代理共用模型配置，可能同时竞争服务商的并发或速率额度。需要按请求用途分别观察，并用真实的主代理工具往返检查交互。标题、压缩以及主模型本身决定不调用工具的样本都不能记成审核结果。
