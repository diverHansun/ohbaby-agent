# S6 · 让用户在原来的位置看懂结果

[阶段索引](../../README.md) · [S1 的错误分类](S1-session-diagnostics.md) · [验收表](../04-test-and-acceptance.md)

主责 P17、P18，最后复核 P01–P18。S1 确定错误来源后就能准备界面样例。发布前需要 S2、S3、S5 联验和 S4 写入回归。本阶段设计已确认，尚未实施。实际验收结果另记 05。

## S6 已确认清单

用户已确认 S6-1 至 S6-8，S6-4 采用 B 方案。P17 管用户和模型看到的规则，P18 管同一次调用在各端的结果。S6-1 至 S6-8 标记已确认行为，E1 至 E8 用来检查实际场景，两个编号各自保留。现状见 [01 的函数对照](../01-problem-analysis-and-current-state.md#客户端与审批对照)，前五阶段已确认的审批规则保持不变。

| 编号 | 当前机制 | 存在的问题 | 已确认的处理方式 |
| --- | --- | --- | --- |
| S6-1 · 用户在哪里看到范围 | 新建 SSH 会话先选目录，旧会话可以直接继续。Full access 的现有说明只提工作区文件 | 已有用户可能不会再次打开权限确认框，也可能把目录当作读取边界 | 在首次选目录、管理工作区和现有权限菜单说明普通跨目录读、普通写入范围与脚本审核。更新原 Full access 提醒和版本说明。旧绑定下次调用生效，不弹二次确认，不自动连接 |
| S6-2 · 模型怎样选择目标 | SSH 环境提示要求留在单根，工具参数仍笼统提示外部路径可能审批，Read 默认说明可续页 | 模型可能拒绝正常读取，或者把快照当连续内容 | 主子代理共用简短的设备、起点、写入和脚本规则。各工具只解释自己的参数与限制。普通文件有游标才续读，快照重读是新采样。断开时不回落本机 |
| S6-3 · 用户批准了什么 | 人工和自动审核已有 `policy.summary`，界面按后端许可提供选项 | 只看命令容易漏掉目标、缺失父目录和记住任务的后果 | 两条审核路径共用同一组事实。对最终可记住的人工项目任务，在用户选择 Always allow 前说明任务内容可能变化。单次审批不显示记住选项，不增加确认步骤 |
| S6-4 · 哪一句能折叠显示 | 实时与历史都传 `error` 字符串。Web 折叠时以输入为摘要，TUI 会提前显示错误正文 | 仅凭结果无法区分宿主安全短句、旧记录或同名外部工具的文字 | 采用 B 方案。在 `UiToolResult` 只加可选标记 `hasErrorSummary?: true`。仅在宿主确认原 `error` 的首行是安全摘要时折叠显示该行。展开保留全文。无标记保持原显示 |
| S6-5 · 结果是否完整 | 搜索已有扫描与展示状态，Read 有 `hasMore`。TUI 已使用，Web 工具摘要主要取输入 | 零匹配可能只是没扫完，动态文本被截断也不一定能接着读 | Web 和 Desktop 复用已有状态短提示，TUI 沿用原位置。过滤原因与快照重读说明留在工具正文，即使零命中也要有说明。保留已有结果，不把部分结果当成连接失败 |
| S6-6 · 取消后到底写了没有 | 取消可覆盖错误文字，远端已有待核查记录。环境提醒按当前目录 ID 过滤 | 停止等待可能被当成没写入。旧起点失效后不能再用同路径代替 | 原调用保留已知事实。未知时在安全输出保留编号、目录副作用和不要重试的说明。原绑定有效才给核查方式，失效时提示暂不可核查。迟到信息沿用原记录 |
| S6-7 · 错误出现在哪里 | 工具卡、SSH 选择器与个人 Files 分别处理失败，另有会话登录提示 | 同一个拒绝码可能被误解为登录失效或引出重复动作 | 三个入口各处理本次操作。只让可信的准备期信号提示恢复或登录。普通工具错误不打断整轮。恢复访问后不自动重跑 |
| S6-8 · 何时可以发布 | 已有执行器部署、能力声明、单元测试和阶段用例，升级失败可能继续用已验证旧端 | App 版本与测试通过数无法证明实际设备行为 | 按真实能力交叉验证新旧端，先过 S2、S3、S5 联验和 S4 写入回归，再按 P01–P18 与 E1–E8 签收。未测平台单列，保留原回退流程 |

## P17 · 说明范围和审批后果

**S6-1。** [首次选目录](../../../../../apps/ohbaby-web/src/ui/ssh/RemoteFolderDialog.tsx#L33)、[已绑定会话管理目录](../../../../../apps/ohbaby-web/src/ui/ssh/RemoteWorkspacesDialog.tsx#L138)和[现有权限菜单](../../../../../apps/ohbaby-web/src/ui/permissions/PermissionPolicyControl.tsx#L247)各显示与当前操作有关的短句。不要只改共用的本机目录组件。固定文案沿用 Web 与 Desktop 的八种语言。TUI 保留完整 Ask for approval，在草稿和已有会话的 Full access 确认里说明范围。示例按入口拆开使用。

- 目录选择可写「Agent 可以查看此设备上该账号可读的普通文件。主工作区决定默认工作位置，已选目录内的普通修改可直接进行。」
- 权限菜单可写「工作区外的普通修改和项目脚本按当前权限处理。Ask for approval 由你确认，Auto-review 由 AI 审核，Full access 直接执行。」
- Full access 确认可补「也允许修改工作区外的文件。系统权限和已有 Shell 硬限制仍然生效。」敏感资源保留 [00 的独立规则](../00-discussion.md)，不把所有文件都称作普通文件。

**S6-2。** 在 [createEnvironmentReminderProvider](../../../../../packages/ohbaby-agent/src/services/reminder/environment.ts#L94) 改掉单根指令，保留设备、平台、目录 ID、当轮默认值、会话临时目录、断开与不在聊天索要密码的说明。只在相应工具说明里补充 [路径参数](../../../../../packages/ohbaby-agent/src/tools/utils/text-files.ts#L31)、[搜索起点](../../../../../packages/ohbaby-agent/src/tools/grep.ts#L107)、[Read 续读](../../../../../packages/ohbaby-agent/src/tools/read.ts#L27)、单次 Bash cwd、脚本与 Git 按实际行为审核、纯预览不授权落盘。环境提示不复刻审批表，不给子代理新增工具或绕过原角色限制。

**S6-3。** [人工审批](../../../../../packages/ohbaby-agent/src/permission/manager.ts#L730)和 [AI 审核](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L963)都从 Permission 取得同一组脱敏事实，沿用 `policy.summary` 和已有参数传递。核对 [decideTool](../../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L527) 对展示内容的筛选。审批时按操作说明设备、工作区、命令、脚本入口和实际目标。写入还要说明新建或替换，以及要创建的父目录。即使输出文件在工作区内，审批脚本时也要列出命令中明确指定的输出。原路径与实际目标不同时两者都列出，相同时只显示一次。路径和命令沿用原脱敏。项目任务的授权提醒只给人看，[prepareReview](../../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L66) 的 summary 和 operation 都不应含这句话。审核失败不转人工。

[Permission Manager](../../../../../packages/ohbaby-agent/src/permission/manager.ts#L537) 可能因缺少精确授权键、命令需要脱敏等原因取消记住选项。在 [createInfo](../../../../../packages/ohbaby-agent/src/permission/manager.ts#L71) 确定最终 rememberable 后，只有可记住的项目任务才在展示摘要末尾另起一行，附上 [S3 的提醒](S3-shell-and-permission.md#这次复核和下次复用分开处理)。复用项目任务识别结果，不从命令文字猜测。保持授权键、实际执行命令和 [S4 写入摘要](S4-write-and-revocation.md) 不变。经 [toUiPermissionRequest](../../../../../packages/ohbaby-agent/src/adapters/app-events/permission-projection.ts#L28) 交给 description，command 沿用现有展示值。保留 `simpleSshTarget` 对命令中 SSH 目标的提示，避免重复展示。它不能替代 Permission 提供的执行设备信息。参考 [Codex 和 OpenCode](../03-reference-projects.md#审批时说明复用范围)。

## P18 · 三个入口，各自沿用现有返回方式

| 用户在做什么 | 后端和 SDK | 前端怎么接 |
| --- | --- | --- |
| 让 Agent 运行工具 | [ToolCallResult](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/types.ts#L48) 通过原 callId 交付。实时走 [appendToolResult](../../../../../packages/ohbaby-agent/src/adapters/ui-runtime/run-stream-adapter.ts#L145)，历史走 [resultToToolState](../../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L350) 和 [toolResultPart](../../../../../packages/ohbaby-agent/src/adapters/ui-state/persistent-store.ts#L92) | Web 与 Desktop 使用同一 [ToolCard](../../../../../apps/ohbaby-web/src/ui/conversation/tool-card.tsx#L85)，TUI 使用 [renderToolLabelParts](../../../../../packages/ohbaby-cli/src/tui/components/message/parts/tool-part.tsx#L33)。工具失败留在原卡片，不能自动升级成整轮失败 |
| 选择设备、登录或浏览候选工作区 | [SshWorkspacePage.directory](../../../../../packages/ohbaby-agent/src/host/ssh-workspaces.ts#L281) 保留可识别的浏览错误，服务端 [sshFailure](../../../../../packages/ohbaby-server/src/coordination/ssh-management.ts#L27) 只公开 stage、code、message | [sshErrorText、isBrowseError](../../../../../apps/ohbaby-web/src/ui/ssh/ssh-text.ts#L52) 在原对话框提示。browse 失败保留已登录状态，部署缺包不要求重输密码 |
| 用户在 Files 打开目录、预览或下载 | [remote-browser.access](../../../../../packages/ohbaby-server/src/files/remote-browser.ts#L90) 经 [asFileError](../../../../../packages/ohbaby-server/src/files/errors.ts#L53) 和 [failure](../../../../../packages/ohbaby-server/src/protocols/web/routes/files.ts#L104) 转成文件错误或已有 SSH 拒绝 | [files-store](../../../../../apps/ohbaby-web/src/ui/side-panel/files/files-store.ts#L693) 和 [downloadErrorText](../../../../../apps/ohbaby-web/src/ui/side-panel/files/use-files-panel.ts#L123) 保留局部错误与作用域变化处理。不可读文件不产生 Agent 工具失败，也不触发审批 |

同一个 EACCES 在三处分别是工具执行失败、浏览目录失败、Files 的 FILE_ACCESS_DENIED（403）。保留各入口已有语义，不能把 SSH 管理请求的 HTTP 状态套在聊天工具上。无需新增执行器页面、事件流、全局错误弹窗或前端 Rust 错误码表。

## 工具卡如何保持一致

1. [projectToolUiOutcome](../../../../../packages/ohbaby-agent/src/adapters/ui-state/tool-ui-outcome.ts#L21) 结合工具状态、metadata.status 和 exitCode，[toolExecutionStatus](../../../../../packages/ohbaby-sdk/src/contract/execution.ts#L242) 与 execution.outcome 决定终态。保留 rejected、cancelled、timed-out 的执行区别，即使调用行都显示 failed。命令非零退出仍保留输出。
2. [UiToolResult](../../../../../packages/ohbaby-sdk/src/contract/snapshot.ts#L233) 继续使用 error、output、outputAvailable、execution、details 和 sshCode。[projectToolResultDetails](../../../../../packages/ohbaby-agent/src/adapters/ui-state/tool-result-details.ts#L16) 只给可信内置工具投影允许的详情。失败写入不显示成功差异。旧记录缺字段时仍能打开。历史 [displayToolError](../../../../../packages/ohbaby-agent/src/adapters/ui-state/persistent-store.ts#L447) 兼容原有 JSON 和纯文本。
3. [toolFailed](../../../../../apps/ohbaby-web/src/ui/conversation/tool-card.tsx#L85) 继续判断失败，[resultBody](../../../../../apps/ohbaby-web/src/ui/conversation/tool-card.tsx#L274) 保留展开后的输出与错误去重。折叠时保留工具名和目标，仅按 S6-4 显示一句安全原因。TUI 复用已有失败行。有标记且折叠时只取首行，展开恢复全文。无标记保留原显示。已有 Auto-review 拒绝原因或登录操作提示时避免重复。检查[聚合行](../../../../../apps/ohbaby-web/src/ui/conversation/activity-groups.ts#L249)、孤立结果和 [TUI 实际渲染](../../../../../packages/ohbaby-cli/src/tui/components/message/parts/tool-display.ts#L18)。运行时内容保留原文，固定界面文字沿用现有国际化，保留 Input、Output、Execution。
4. [projectSshCode](../../../../../packages/ohbaby-agent/src/adapters/ui-state/tool-result-details.ts#L3) 仅接受原有三种可信信号。[latestSshFailure、SshAccessPrompt](../../../../../apps/ohbaby-web/src/ui/ssh/SshAccessPrompt.tsx#L60) 和 [AppController](../../../../../apps/ohbaby-web/src/ui/shell/AppController.tsx#L615) 按当前会话、当前轮次及是否已经答复决定是否提供登录或恢复。用户恢复的是访问权，原命令不会重跑。
5. [makeCancelledResult](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L556)、[超时分支](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1250)和撤权分支共用 [S4 的交付事实](S4-write-and-revocation.md#取消与移除起点交错)。保留原终态和已知后果。[cancelledAfterToolReturn](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/output-guard.ts#L122) 仅适用于已证实先返回的结果。不能靠它恢复只在 output 中的核查编号。经过输出截断和取消转换后、向模型和界面交付前，检查原调用的安全 output 仍包含必要事实。还要覆盖[工具已返回但停止信号先被处理](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1216)的情况，已有成功回执不能丢。历史 [resultToToolState](../../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L350) 的固定取消文字不能覆盖该输出。

**S6-4 已确认 B 方案。** S1 只做后端归因和安全措辞，继续使用原 SDK。[函数对照](../01-problem-analysis-and-current-state.md#客户端与审批对照)显示，现有 `UiToolResult.error` 无法表达一句话是否经过宿主核实。S6 只加一个可选标记，复用已有错误正文。前端无须维护执行器错误码表。

- 准备、预检、执行失败都要经过同一个宿主判断。参照 [hostResultMetadata](../../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L191)，先剔除工具自报的标记和同名内部字段。只有宿主为可信内置工具生成了安全短句，才将这句话放入原结果的内部 `metadata` 供比对。异常本身没有 metadata 也适用。历史从 `state.metadata` 读取。内部字段不进入模型消息或 SDK，不保存原始异常。
- 实时与历史通过同一判断输出 `hasErrorSummary: true`。经过包装、截断和取消处理后，原 `error` 的完整首行必须仍与安全短句相同。若 [projectToolUiOutcome](../../../../../packages/ohbaby-agent/src/adapters/ui-state/tool-ui-outcome.ts#L43) 回退到 `metadata.error`、退出码或状态文案，或历史状态为 `aborted`，一律省略标记。折叠只显示该行，展开保留 [S1 两行示例](S1-session-diagnostics.md#同一次读取失败的例子)中的上下文和已有输出。取消时被替换的消息、未知来源或只有输出时省略。模型沿用 S1 的同一句安全原因，不需要界面标记。新前端兼容旧结果，旧前端应可忽略新增标记。缺标记时保留该端原有行为，不把自由文本提取成新摘要。
- **展示示例。** 读取被系统拒绝时，原卡保留目标，摘要可用 `The remote account cannot read this file.`。旧端仅有 EACCES 且来源不明时用中性措辞 `Access was denied.`。两者都不触发登录。出现同样字样的普通命令输出仍是命令输出。

**S6-5 的取舍。** 对照 [projectToolResultDetails](../../../../../packages/ohbaby-agent/src/adapters/ui-state/tool-result-details.ts#L16) 与 [TUI](../../../../../packages/ohbaby-cli/src/tui/components/message/parts/tool-display.ts#L87)。`scanComplete=false` 说明未扫完，`displayLimited=true` 或 `hasMore=true` 说明显示受限，两者可以同时发生。策略过滤按 S2 在正文说明可见范围，不能暗示已搜索被排除的内容。零命中也保留该说明。快照截断按 S5 写明重读会重新采样，不凭 `hasMore` 推断存在游标。前端不从正文猜状态。

**S6-6 的取舍。** 不为界面维护第二份写入状态。下表只决定怎样展示 [S4 的写入时序](S4-write-and-revocation.md#取消与移除起点交错)。

| 已掌握的事实 | 原卡片与模型 | 后续核查 |
| --- | --- | --- |
| 只有建目录或尚未交出可提交帧 | 已建和可能创建的目录单列。文件未提交，不给文件核查编号 | 不依赖 pending 行推断已经发出 |
| 交出内联数据或末帧，交付时仍无结论 | 安全 output 保留结果未确认、原编号及禁止重放。取消、超时和撤权都保留 | 从 w1 写 w2，移除 w2 后仍可从有效的 w1 按当前读取权限核查。移除 w1 则仅提示原编号当前不可核查 |
| 交付前已确认提交或失败 | 按真实回执说明结果。取消、超时或撤权不能抹掉已知后果 | 已确认提交但宿主记账失败时保留警告，不再写一次 |
| 调用已交付，随后收到回执或确定失联 | 不发第二个工具结果，不回写历史，不补发写入。后续按原记录解释 | 核查时匹配根会话、原工作区、fsId 和规范路径。已提交或已核实只说明当时的记录。无匹配项只能说明当前无法核查，不能说没写入 |

[pendingRemoteWrites](../../../../../packages/ohbaby-agent/src/services/remote-writes.ts#L40) 在上传前就可能查到记录。不能在正常上传时凭这一行提示失联。保留最近 20 条的提醒上限。[SSH 提醒](../../../../../packages/ohbaby-agent/src/services/reminder/environment.ts#L134)和[通用目标提醒](../../../../../packages/ohbaby-agent/src/services/reminder/environment.ts#L180)都要核对有效目录 ID 及 fsId，排除仍在进行的调用。查询时带上原记录的 `fs_id` 和 `call_id`，用现有调用状态识别在途写入，不加表。只有原绑定有效且当前允许读取，才可按原路径使用 [verifyRemoteWrite](../../../../../packages/ohbaby-agent/src/services/remote-writes.ts#L154)。会话断开、起点失效或同一 ID 指向其他设备时，只提示原编号暂不可核查、不要重放。不能向其他绑定提供旧路径或核查动作。单看 pending 不能断言已经提交、已经失联或内容未变化。仅对待核查记录读取当前内容摘要，吻合也不能证明是谁写的。

## 复审后的实现取舍

Opus 5.6 High 和 Gemini 4 Carbon High 用只读工具核对了方案和相关源码。采纳三处修正，沿用现有接口。

- **S6-3。** 审批内容从同一组事实生成。是否能记住由 Permission Manager 最后决定，提醒只追加到人工展示文案。无需给客户端新增提醒字段。
- **S6-4。** 保留 B 方案的一个公开标记。内部只保存安全首行，以便发现截断、改写和取消后仍残留的旧标记。
- **S6-6。** S4 负责记录本次调用的提交进度和目录副作用，S1 在各个提前返回点保留事实，S6 检查模型消息、工具卡与后续核查。优先验证回执和停止同时到达的情况，不能让用户误以为需要重写。

## 用户场景验收

以下是语义样例，验收检查实际事实、动作和位置，不要求逐字匹配。

| 编号 | 注入条件 | 期望表现 |
| --- | --- | --- |
| E1 | w1 没有有效绑定，或准备阶段需登录 | 前者说明选择工作区，后者才有相应操作入口。切换会话不串提示 |
| E2 | 列出普通账号不可读的 /root，分别从工具、选择器和 Files 进入 | 同一拒绝在三个入口各出现一次。无重复弹窗、无提权建议，不改变已绑定设备 |
| E3 | 文件在检查后改指，旧端只返回 EACCES | 新端告知目标发生变化或不在核准范围，旧端中性说明访问被拒，不猜用户拒绝或登录过期 |
| E4 | 人工拒绝、AI 拒绝、审核器不可用、用户取消、工具超时 | 逐项对照 S1，保留原因和状态，审批拒绝没有命令输出，AI 服务失败不转人工 |
| E5 | 未启动、真实退出 1、先退出后丢回执、后台已登记 | 失败卡保留已有输出和退出码，未知清理单列，后台只有原 jobId。退出码不被登录提示代替 |
| E6 | mkdir 后失败或最终写入回执丢失，叠加取消、超时或撤权，再测迟到回执 | 明确已创建与可能创建的目录。文件结果未知时保留原编号。原工作区仍有效才给核查方式，已移除则明确当前不能核查。结果仍未知时无重试写入动作、无已提交 diff |
| E7 | 部分搜索、缺快照能力、非法帧 | 前者展示已取得结果和未扫完提示。缺能力只影响该项。通道故障分别结束受影响请求，已确认结果不回退 |
| E8 | 原始诊断含模拟口令、堆栈、伪造 sshCode、超长文本或未知错误码 | 不显示秘密、整帧或伪造动作。未知码保留安全兜底，正常命令自身的可展示输出仍可查看 |

每个场景检查本次交付。涉及可信摘要、登录动作、取消或未知写入时，另对照首次推送、刷新重取和重启后重开时的 callId、终态、原因、输出是否可用及交互入口。其余场景不必机械重复全部组合。再核对模型收到的内容。界面无需显示模型专用 JSON。工具卡失败不产生额外会话级告警。对管理和 Files 请求按各自路径记录响应与界面，不要求它们生成 callId。

## S6-8 · 迁移与交付

- 新会话和升级前已绑定的会话下一次调用共用规则，不重选、不另行授权。已断开的保持断开。覆盖已有 Full access、主子代理、工作区切换和历史缺字段。
- 检查 [Web 与 Desktop 审批卡](../../../../../apps/ohbaby-web/src/ui/permissions/ApprovalPanel.tsx#L53) 的 commandTargets 和 [TUI 审批框](../../../../../packages/ohbaby-cli/src/tui/dialogs/permission-dialog.tsx#L106) 的 description。可记住项目任务时，用户在选择 Always allow 前能读到 S3 的任务变更提醒。去重命令首行、窄屏折行与恢复待审批请求后仍能读到。仅可单次批准时不提示记住。
- 更新 [环境提示](../../../../../packages/ohbaby-agent/src/services/reminder/environment.ts)、[工作区选择](../../../../../apps/ohbaby-web/src/ui/workspace/WorkspacesDialog.tsx)、[权限提示](../../../../../apps/ohbaby-web/src/i18n/locales/en.ts#L32) 及其余语言、[TUI](../../../../../packages/ohbaby-cli/src/tui/dialogs/draft-permission-card.tsx) 和 [命令入口](../../../../../packages/ohbaby-agent/src/commands/builtin.ts)。明确普通跨目录读、写入授权、Full access 范围和脚本审批。保留完整 Ask for approval。
- 按[现有部署逻辑](../../../../../packages/ohbaby-agent/src/execution/ssh/deploy.ts#L307)记录宿主版本、实际启动的执行器版本、是否发生上传、握手能力与请求是否发出。尤其覆盖升级失败后仍使用已验证旧端的情况。目标缺少某项能力时按 S2、S4、S5 分别验证，不通过 App 版本推断。
- 先跑 [04 中的现有测试](../04-test-and-acceptance.md)，补 E1–E8，最后用真实客户端与隔离 SSH 目标核对三档和 18 项问题。旧版兼容、真实 AI 审核、Linux、Windows、Web、Desktop、TUI 各自记录实测或缺项。回退界面改动时仍能读取已有的工具结果与待核查记录。
