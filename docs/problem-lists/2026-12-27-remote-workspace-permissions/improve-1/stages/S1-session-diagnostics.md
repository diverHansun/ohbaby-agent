# S1 · 先把一次失败说清楚

[阶段索引](../../README.md) · [整体方案](../02-optimization-plan-and-change-scope.md) · [验收表](../04-test-and-acceptance.md)

**S1 后端已实施，[五项修复复验](../05-implementation-acceptance.md#五项修复复验)通过。** [五个需要复测的场景](../05-implementation-acceptance.md#五个需要复测的场景)列出触发条件和通过标准。写入联验和客户端展示分别由 S4、S6 继续验证。

主责 P01、P02、P16、P18。先固定旧版本的可复现实例，再统一宿主给出的解释。本阶段不扩大执行范围。若用户只选了 w1，查看一份系统文件失败，他需要知道三件事。请求到过哪里，目标操作是否执行过，接下来能做什么。

## 先分清发生了什么

| 问题 | 在哪里取证 | 实施与交付 |
| --- | --- | --- |
| P01 设备、账号和会话归属 | [bindTargets](../../../../../packages/ohbaby-agent/src/adapters/ui-runtime/session-workspaces.ts#L87)、[TargetBinding.acquire](../../../../../packages/ohbaby-agent/src/execution/targets.ts#L113) | 固定根会话、工作区 ID、文件系统和授权实例。试连、浏览与会话工具分别测试。未绑定、撤权或身份改变时停止，不转到本机 |
| P02 系统返回与程序退出 | [remoteProcess](../../../../../packages/ohbaby-agent/src/execution/remote/process.ts#L153)、[registry](../../../../../packages/ohbaby-agent/src/shell-jobs/registry.ts#L627)、[Bash](../../../../../packages/ohbaby-agent/src/tools/bash.ts#L561) | 分别保留投递、主进程退出、输出完整性和清理结果。设备节点可见不意味着可打开。命令自行报告权限不足时，保留它的输出和退出码 |
| P16 未执行与结果未知 | [ExecClient.receive、finish](../../../../../packages/ohbaby-agent/src/execution/remote/client.ts#L400)、[submitRemoteWrite](../../../../../packages/ohbaby-agent/src/services/remote-writes.ts#L66) | 区分预检请求和实际操作。某个 stat 发出不代表文件已写。当前请求失联时按已交出的帧判断，不依据错误字符串推测 |
| P18 用户可见结果 | [scheduler](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1676)、[生命周期](../../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L350)、[S6](S6-integration.md) | 用同一 callId 串起工具结果、模型内容和历史。界面入口沿用已有响应，禁止把执行器原始帧直接展示给用户 |

## S1-1 · 错误来源（已确认 A 方案）

1. **执行器只报告事实。** [Rust Error::frame 和 From<io::Error>](../../../../../packages/ohbaby-exec/daemon/src/protocol.rs#L11) 保留原有请求编号、code 和 message。在需要区分来源时，给原错误帧增加可选 `origin`。实际 I/O 错误标为 `os`，执行器明确拒绝的[路径约束](../../../../../packages/ohbaby-exec/daemon/src/paths.rs#L24)标为 `constraint`。两者都可能返回 EACCES。无法确定时省略，宿主不按错误文本猜测。宿主自己拦截的请求没有远端错误帧。执行器不接收会话等级、翻译键或重试建议。
2. **保留旧协议。** 在 [Reply 与 ExecError](../../../../../packages/ohbaby-agent/src/execution/remote/protocol.ts#L9) 和 ExecClient.receive 传递已知来源，不认识或缺省时保留错误码，来源记为未确定。旧宿主可忽略新增字段，保留现有错误含义。`path`、`syscall` 目前是可选项，不要求远端补传私密路径。沿用 [现有错误帧约定](../../../../../docs/ohbaby-exec/dfd-interface.md#L162)，普通请求失败不关共享通道。

**兼容性证据。** 分别向 `1bb5b55a` 和 S1 的 [FrameDecoder](../../../../../packages/ohbaby-agent/src/execution/remote/protocol.ts#L135) 分段输入四帧。旧宿主忽略新增字段，新宿主识别 `os` 和 `constraint`。缺省或未知来源时，两端均保留原错误码，不推断来源。跨版本实机联调仍待完成。

## S1-2 · 宿主在哪里处理工具错误（已确认）

**在 Agent 后端生成工具结果时统一解释。** [remoteFailure](../../../../../packages/ohbaby-agent/src/execution/remote/diagnostics.ts) 整理可公开的原因。[prepareCall](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1676) 处理工作区准备失败，[executionFailure](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L260) 区分预检与执行。沿用 [createError](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L511) 和 [ToolCallError](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/types.ts#L63)。不增加公共错误类型、服务、事件或 SDK 字段。本机及其他工具的已知错误沿用原处理。

1. **先保留事实。** ExecClient 保留本次请求的 code、origin、sent 和 outcomeUnknown。适配层知道当前操作，调度器知道工具、可信工作区、阶段和调用编号。宿主本地拒绝无需伪造远端来源。不能把单个请求的 sent 当成整次工具的执行状态。
2. **避免提前丢失信息。** [Write](../../../../../packages/ohbaby-agent/src/tools/write.ts#L202) 在建好父目录后会拼接错误字符串，要保留原始原因供内部判断及已建目录的事实。[Shell 任务](../../../../../packages/ohbaby-agent/src/shell-jobs/registry.ts#L602) 会先把异常转成 job.error。远端启动失败在这一步前使用同一套安全措辞，调度器沿用已有结果，不再包装。真实进程输出按原通道交付。
3. **对外只生成一次。** 在 [guardToolOutput](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/output-guard.ts#L23) 或首次持久化前完成筛选。只写入已证实的原因、必要的上下文及可行的下一步。禁止把原始远端异常装进 error.details，避免凭据、内部路径、整帧及堆栈进入模型、历史和超长输出文件。保留原有可信业务详情。审批、清理、调度超时和 ToolDeliveryError 仍走各自分支。
4. **沿用交付机制。** [CallDelivery.settle](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/delivery.ts#L91) 保持原 callId 和 execution.outcome。一次普通工具失败只结束这次调用。协议损坏或结果无法交付仍按现有通道和交付故障处理。

## 现有机制如何把结果交给模型与用户

| 接收方 | 已有代码 | 已确认的处理方式 |
| --- | --- | --- |
| 模型 | [resultToToolState](../../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L350) 保存结果，[toolResultContent](../../../../../packages/ohbaby-agent/src/core/context/serializer.ts#L327) 按状态取内容，[formatToolResultContentForModel](../../../../../packages/ohbaby-agent/src/core/context/tool-metadata-projection.ts#L589) 补允许的元数据并限制长度 | 普通失败继续用现有 JSON 里的 status、error.type、error.message。需要做决定时，在消息中给出已核实的执行情况和下一步。保留现有允许的输出与任务字段 |
| 实时界面 | [appendToolResult](../../../../../packages/ohbaby-agent/src/adapters/ui-runtime/run-stream-adapter.ts#L145) 从 error.message、metadata 和 status 计算 [projectToolUiOutcome](../../../../../packages/ohbaby-agent/src/adapters/ui-state/tool-ui-outcome.ts#L21) | 继续交付 UiToolResult.error、output 和 execution。前端无需解析 Rust 文本或模型的 JSON |
| 重开历史 | [displayToolError](../../../../../packages/ohbaby-agent/src/adapters/ui-state/persistent-store.ts#L447) 读取存储的错误消息，兼容旧记录，复用同一界面状态转换 | 比较原因、实际后果与动作是否一致。取消记录保留固定取消说明和安全 output |
| SSH 选择器、个人 Files | [S6 的三个入口](S6-integration.md) | 继续使用 sshFailure 和 asFileError，各自在原界面处理，不创建聊天工具结果 |

**本地函数验证。** 用模拟数据调用现有序列化和界面转换函数。把 ExecError 放入 [error.details](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/result-content.ts#L4) 会把可枚举的 path、syscall 等传给模型。界面摘要使用消息文本，[UiToolResult.details](../../../../../packages/ohbaby-agent/src/adapters/ui-state/tool-result-details.ts#L16) 另由可信内置工具的元数据生成。两处 details 用途不同。取消写入时，仅在 metadata 放 remoteWriteId 和 outcomeUnknown，模型看不到这两项。把核查说明放入 output 后，模型可同时收到说明和取消提示。这是合成输入的函数检查，未跑真实设备或客户端。

## S1-3 至 S1-8 · 已确认的行为

S1 验证后端交付，S4 补写入时序，S6 验证实际界面。

| 编号 | 需要确定的行为 | 已确认行为与通过条件 |
| --- | --- | --- |
| S1-3 | 模型需要知道多少 | 共享安全原因和已核实的工作区、操作、阶段与必要错误码。只有证据充分时才说明未执行或可核查。保留原有命令输出、退出码和任务编号，不加一份模型专用诊断对象 |
| S1-4 | 用户看到什么 | 可信内置工具失败时，折叠卡片显示一句原因，展开后看到上下文、可行操作和已有输出。已有审批原因或登录提示时避免重复。旧记录或无法确认来源的自由文本保持原展示，不直接取首行。运行时内容沿用英文，固定控件沿用现有国际化 |
| S1-5 | 设备与预检如何说明 | 登录、试选和绑定分别检查。无有效目标、撤权或身份变化时停止，不回落本机。预检已发而主体未发时明确区分，证据不足时不写 not sent。同步检查[准备期撤权](../../../../../packages/ohbaby-agent/src/execution/targets.ts#L70) |
| S1-6 | 如何判断工具和命令的成败 | 保留现有审批拒绝、审核故障、取消、超时、未启动与非零退出各自的语义。前台失联无可靠结果时按原调用失败，后台沿用 jobId。已收到退出码时保留，输出不完整或清理未知单列 |
| S1-7 | 写入回执丢失后又取消 | 已有结论不因取消而改变。若最终结果交付前已知可能提交，在安全 output 留下未知结论、原核查编号和禁止重放的说明。原绑定失效时说明当前不能核查。交付后才确认失联时用已有待核查记录和[环境提醒](../../../../../packages/ohbaby-agent/src/services/reminder/environment.ts#L80)，不发第二个工具结果 |
| S1-8 | 什么情况可以提示登录或恢复 | 只用准备阶段可信的 DISCONNECTED、PASSWORD_REQUIRED、PASSWORD_REJECTED。[hostResultMetadata](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L359) 继续过滤工具自报的 sshCode。执行期断线、系统拒绝和路径约束不弹登录框。恢复连接不重跑操作。选择器和 Files 保留局部错误 |

## 同一次读取失败的例子

示例中，w1 的 Read 在检查工作区目录时收到系统拒绝，尚未发出文件读取请求。S1 将下面两行写入 error.message。S6 接入后，折叠卡片显示可信首行，展开后显示全文。

```text
The remote account cannot access this workspace.
Workspace w1 · Read · EACCES. The workspace check failed. The requested operation did not run. Check the selected workspace.
```

来源未知时首行改用 `Access to this workspace was denied.`。实际读取失败时不能附上预检阶段的结论。按操作选择固定安全措辞，不复述远端返回的整段 message。命令自身的 stdout、stderr 仍走已有输出路径。

## 结果对照

| 事实 | 沿用的结果类型与处理 | 用户应得到的信息 |
| --- | --- | --- |
| 目标未选或文件预检失败 | error / ExecutionError | 哪个工作区、哪一步失败，目标文件或命令未执行。只在有证据时才说未发出 |
| 策略拒绝、用户拒绝、AI 拒绝 | rejected，沿用 PermissionDeniedError 或 PermissionRejectedError | 保留具体拒绝来源，AI 拒绝沿用 review 原因。审核器故障走 error，不能说是用户拒绝 |
| 已知系统拒绝、执行器约束、旧端来源不明 | error / ExecutionError，均保留 EACCES | 依次说明账号无权访问、目标超出本次范围或已变化、访问被拒但来源未确定。不猜测需要 root |
| 命令启动失败或前台任务失联且没有可靠结果 | 走现有 Bash 抛错分支，原 callId 结束 | 保留已知投递和清理状态。已有后台 jobId 时更新原任务，禁止重复启动 |
| 程序实际退出 1 | 命令输出正常交付，executionOutcome 为 error，保留 exitCode | 用户看到命令失败与原输出，不能改成 SSH 故障。末段退出 0 的管道保留前序错误输出，不虚构各段退出码 |
| 已确认写入、未交出可提交帧、末帧交出后失联 | 分别是成功、确定未提交、通常为 error 并保留待核查记录，用户取消沿用 cancelled 并保留结果说明 | 先前创建的目录单独说明。结果未知保留编号，仅原绑定仍有效时显示核查方式，不重复写入 |
| 用户取消、调度超时、通道心跳超时 | 分别沿用 cancelled、TimeoutError、通道失败 | 取消意图不证明写入已撤回。超时不能覆盖已确认的退出或提交事实 |

## 复审后补充的实施与验收细节

Opus 5.6 和 Gemini 4 Neon 对 S1 各复审一次。以下按本仓库源码核对归纳。S1 的八项决定不变。

| 对应项 | 核对结果 | 处理与反例 |
| --- | --- | --- |
| S1-2、S1-5 | [Write 重新包装错误](../../../../../packages/ohbaby-agent/src/tools/write.ts#L202) 可能丢失来源，调度器将原异常传给 details 又可能泄露内部字段 | 包装保留仅限内部使用的 cause 和已建目录事实。生成公开结果时只选可信字段。模拟已建目录后分别遇到系统、约束和来源未知的 EACCES，模型、历史及输出文件都不含模拟口令或原始诊断 |
| S1-4、S1-8 | [hostResultMetadata](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L359) 写入的 uiToolSource 并不覆盖全部失败分支，且 [UiToolResult](../../../../../packages/ohbaby-sdk/src/contract/snapshot.ts#L233) 没有直接暴露来源 | 准备、预检、执行失败均由宿主核实工具来源及摘要是否经安全格式化。只用可信的准备期登录信号。S1 不加 SDK 字段。S6-4 按 B 方案将宿主核实的首行标记投影到界面，不以工具名、首行格式或 details 是否存在作判断 |
| S1-6 | [remoteProcess](../../../../../packages/ohbaby-agent/src/execution/remote/process.ts#L165) 在结果未知时走 close，部分错误才走 events.error。[registry](../../../../../packages/ohbaby-agent/src/shell-jobs/registry.ts#L602) 分别处理错误、退出与关闭 | 前后台分别测启动失败、运行中失联、收到退出码 0 或 1 后失联。保留已知退出码，另报输出和清理情况。输入输出故障按实际进程接口测试，不把内部停止说成用户取消 |
| S1-7 | [执行与取消竞争](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L816)，[超时和取消](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1461) 可能先交付。[准备期撤权分支](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L728) 也不能替代执行期的传输判断 | 在越过每个提前返回点前，保留已知的可信内置写入事实。撤权保留原失败语义，超时保留 TimeoutError。取消时序未证实，不套用“停止前已返回”。拒绝采信外部工具自报的核查编号 |

**P16 要分别测两种顺序。**

- **交付前已经知道结果。** 已确认提交就保留提交事实。已交出内联写入或最后一块且定稿时仍无可信结论，原调用的安全 output 保留未知结论、编号及禁止重放。原绑定失效时说明当前无法核查。单纯发出取消请求不能证明已提交或未提交。
- **先交付，后收到回执或确认失联。** [ExecClient.cancel](../../../../../packages/ohbaby-agent/src/execution/remote/client.ts#L263) 对已发送请求仍可等待回执。[finish](../../../../../packages/ohbaby-agent/src/execution/remote/client.ts#L576) 和 [submitRemoteWrite](../../../../../packages/ohbaby-agent/src/services/remote-writes.ts#L104) 根据投递和回执更新原记录。pending 在发送前就会创建，不能据此断言可能提交。有失联证据才说明连接中断。重启后若只剩 pending，只能说明有记录尚未确认，不能猜测是否已发送。验证记录未误删、未重复交付、未重放。原结果不能声称已撤回。S4 和 S6 分别验证时序及重开历史的表现。

## 验收与交接

- 用 [客户端](../../../../../packages/ohbaby-agent/src/execution/remote/client.test.ts)、[进程](../../../../../packages/ohbaby-agent/src/execution/remote/process.test.ts)、[调度准备](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/preparation.integration.test.ts) 和 [宿主联验](../../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts) 重放同一组条件。对比发出的操作列表、审批次数、最终 callId 和可见结果。测试预检已发、主体未发的组合。
- 新旧错误帧交叉解码，分别注入系统 EACCES、主动约束 EACCES、缺来源 EACCES 和未知码。回执中的模拟口令、环境变量、完整堆栈都不应出现在输出中。坏帧另测协议错误，不能降级成业务失败。
- 交给 S2、S3、S5 的是同一组测试数据和映射，S4 补写入的撤权时序，S6 再跑真实展示。任一原因无法证明时使用中性提示。若需回退，先停用可选来源解释，保留旧端安全提示、真实结果及核查记录。
