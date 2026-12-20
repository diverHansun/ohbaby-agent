# Context improve-11 · 改动说明

配套 [全局方案](../../../problem-lists/2026-12-20-context-usage/improve-1/02-optimization-plan-and-change-scope.md)。下文路径相对 `packages/ohbaby-agent/src/`，跨包路径从仓库根目录算起。

## 1. 目标与边界

给定同一份有效请求，Context 只产出一个当前占用 `U`。准备请求、静态查看和自动压缩都走同一计算入口。已用比例为 `U / W`，`W` 是完整窗口。输入预算、输出预留和安全余量继续由模型配置计算。额外的分类结果只解释 `U`，不得参与调度。

窗口随请求内容变化。发送时看本次实际准备的输入，运行结束后看已提交、现在仍可回放的内容。正在生成的片段、待发送队列、编辑器草稿、旧摘要替代的原文以及子代理自己的对话不计入父窗口。

## 2. 计量与状态

### 普通请求

保留 `core/context/token-estimation.ts` 的 `estimatePreparedRequestHeuristic` 作为原始计量入口。`H` 是当前完整请求的粗估，`H0` 是最近一次有效主请求当时的 `PreparedStep.sentHeuristic`，`A` 是**该次请求**最终返回的归一化 `inputTokens`。

| 当前输入 | 计算 | 理由 |
| --- | --- | --- |
| 净增长或持平，`H ≥ H0` | `U = A + (H − H0)` | 已确认的部分保持原值，只估净增量 |
| 净减少，`0 < H < H0` | `U = max(1, round(A × H / H0))` | 用剩余比例近似保留部分的占用，避免直接减出负值。这一分支待补真实样本 |

两式在原请求处相接。无需对比例单独截断。例如上次实测 18,967，当前多了 420 个可回放的回复 token，少了 120 个临时指令 token，显示约 19,267。若两份输入一致，结果正好是 18,967。只需保留两个数，不保存或逐字比较旧请求。计算净变化仍要估一次当前完整输入。

- 无基准时使用完整估值 `round(H)`。压缩刚提交时采用第 3 节的临时比例。空输入为零。非空输入若算出非有限或不安全的整数结果，放弃该修正，使用有效的完整估值。净增使用整数计数，若计数器返回小数须先统一取整。`measureUsage` 在调用 `getContextUsage` 计算预算前显式拒绝非法原始估值。准备请求时报计量错误，静态读取失败时不发布零值，避免预算函数把非法值当作空闲窗口。
- 普通增删沿用基准，包括跨轮停止回放推理、终步撤工具、工具集合变化、提醒过期、临时指令移除。允许结果下降。发生已知的历史替换时按下表失效，避免对删减量设任意百分比阈值。
- `services/llm-model/modelProfiles.ts` 继续计算输入预算。`usageRatio` 可能以输入预算为分母，UI 及 `needsSummaryCompaction` 始终以完整窗口为分母。容量压力、强制压缩和已有重复压缩保护继续生效。

### 反馈身份与生命周期

`core/context/context-manager.ts` 复用 `scopedSessionKey({ sessionId, contextScopeId })` 和现有按 RunModel 区分的 `modelState`。`adapters/ui-runtime/run-model.ts` 复用相同 client 与 entryId 的模型。无需新增配置指纹、数据库列或请求副本。

用互斥的三个状态取代 `calibrationFactor` 的平滑更新。初始无基准，连续请求持有 `{A, H0}`，压缩过渡仅持有 `{k}`。本轮不再维护长期平均比例。`compactionFloor` 另按原规则维护。

| 事件 | 处理 |
| --- | --- |
| 最终准备完毕 | 在内部 `PreparedStep` 上关联本次状态身份与发送顺序。只有实际发送的普通步骤可接收反馈。静态查询、候选试算和摘要请求不抢占顺序 |
| 主请求取得有效终帧 | `core/lifecycle/lifecycle.ts` 将该次准备结果与 `finalEvent.tokenUsage.inputTokens` 成对交给 Context。核对状态身份和尝试顺序，保存最新有效的一对。每次替换，绝不累加 |
| 请求失败、终帧前取消、缺失或零用量 | 不写基准。仍可使用上一个同作用域有效基准。重试如重新组装输入，成功反馈配重试所用的 `H0` |
| 切换执行模型、回退、替换历史、释放 scope 或会话 | 失效时替换或移除对应状态对象，同时清掉临时比例。迟到响应只能检查已有状态，不得重建已释放的 scope。切回旧模型也从完整估算开始 |
| 查看其他模型、主子会话并存 | 保留 `executionModel` 与 `inspectionModel` 的区分。查看 B 不抹掉仍运行的 A。A 的反馈不进入 B 的窗口 |
| 后端重启 | 首次查看占用或准备请求时从当前可见历史恢复。恢复失败则完整估算，等新的实测回执 |
| 新建分支或侧聊 | 复制来的记录只保留历史用量。从该会话自己的请求开始建立基准 |

重启后只检查一次已经加载的历史，按入库顺序定位最后一条仍有效的助手消息。普通回复优先取最后一次成功主请求的 `usage.inputTokens`。旧数据缺少这项时，读取同一条回复中一致的 `part.metadata.tokenUsage`。用当前请求中这条回复之前的内容估算 `H0`，让回复、工具结果和新输入各计一次。

如果最后提交的是摘要，用摘要中已有的 `usageAfterTokens` 暂时代替实测值。这里已经包含保留的旧消息，即使发送时摘要排在最前，也只加提交之后新增的内容。摘要本身没有模型标识，按此前最近的普通回复核对模型。摘要请求消耗的输入量与压缩后的窗口占用无关。

模型不匹配、失败请求、缺少可信用量，或摘要带有仍需保护的输入时，采用完整估算。系统提示词、工具集或临时指令如有变化，重建的前缀可能有偏差。下一次有效回执直接替换恢复值。整个过程不增加数据库读写、模型调用或持久化字段。

`updateCalibrationFactor` 改为接受匹配请求身份的内部反馈方法，同步 `core/context/types.ts` 及调用方。以提供方完整回执为准。`length`、`content_filter` 若带有效输入量，仍可确认该次输入大小。收到终帧后才停止或保存失败，不撤销这份测量。计费继续由 `recordUsage` 单独处理。身份信息不写入 `PreparedModelRequest`、事件、会话或 SDK。状态检查与更新在同一同步步骤内完成。

`packages/ohbaby-llm/src/providers/token-usage.ts` 已将缓存计入输入。只接受 `agent-step` 有效终帧的正安全整数 `A` 和 `H0`，不加缓存、`outputTokens` 或整轮累计量。Chat 可由完整的命中与未命中数恢复输入，Responses 缺输入或输出时没有有效用量。Anthropic 按已知输入、读缓存和写缓存分量合计，兼容端可能只报部分分量。现有接口无法从正数还原缺失项，这也是面板保留估算标识的原因。

## 3. 压缩时沿用同一计量单位

本轮只替换压缩代码读取占用量的方式，触发阈值、历史筛选、摘要生成、提交和重复压缩保护保持不变。假设原请求粗估 100,000，实测 90,000。若把固定差额 −10,000 套到空历史的 8,000，结果会是 −2,000。若直接拿原来的 90,000 和候选粗估 95,000 比，又会错判候选反而变大。

1. 手动与自动两处都把 `preparedBefore.sentHeuristic` 连同 `usageBefore` 传给 `runCompaction`。进入 `runCompactionCore` 时，用普通请求的同一对 `U` 和 `H` 固定 `k = U / H`。没有可用修正或任一值非正、非有限时采用完整估算和 `k = 1`。检查容量压力也使用本次比例，不等选中压缩才切换。
2. 内部构造的每一份假设请求均按 `round(k × H候选)` 计量，非空正估值至少保留 1 token。例中空历史为 7,200，候选为 85,500，普通请求仍为 90,000。候选须满足现有输入预算且严格小于压缩前占用才可提交。摘要调用自身的用量只归摘要任务。
3. 固定输入 `fixedWithInput`、摘要容量与提前检查、删历史组、候选有无文件列表、摘要额外开销两端、历史原话裁剪统一使用本次比例。原始历史计数转换到窗口单位时乘一次 `k`，`keepRecent` 与原话预算交给原始计数器时除一次 `k` 并向下取整。窗口、输出上限、安全余量和已换算的预算保持原值。
4. `commitSummaryCandidate` 事务成功后，在重读历史前同步废弃旧反馈身份和 `{A, H0}`，只把 `k` 留给同作用域、同模型的压缩后全文估算，按与候选相同的规则取整。按实际重组的输入重新计算，包括重新收集的提醒。首个有效主请求反馈替换 `k`。失败、取消、无收益或事务过期均不安装候选状态，若期间已有新状态也不得写回旧状态。
5. 临时比例仍有误差。保留 `fitsRequest`、默认 90% 阈值、提前容量检查、重复压缩保护、超限恢复和最终请求预算检查。事务已提交后再收到 Stop 不回滚摘要。

## 4. 从投影到九类

`serializer.ts` 生成消息时利用 `messageRanges`、原始 part、工具调用 ID 和 `core/message/origin.ts` 的来源标记。当前只有启用 `conversationCapabilities` 才创建范围表。需要明细时也收集范围，是否调用 `projectConversation` 仍按原能力条件判断，避免改变发给模型的内容。在 `prepareStep` 把受保护输入、临时提醒和尾部指令合并前保留对应来源。只在本地计量时使用这些信息，不给模型发送新字段。

以真正进入 `request.messages` 的内容为准。工具读 `conversationProjection.baseTools` 或 `request.tools` 之一，增量 `updates` 中的工具定义及 effort 各计一次。根据 `ToolDefinition.source` 区分系统、MCP 和技能，不能将暂未加载的工具全表计入。动态配置更新中的 effort 归 System reminders。工具声明的归属不改变其调用及结果的归属。

| 识别依据 | 归属与排重规则 |
| --- | --- |
| 系统提示与项目指令 | 随系统提示发送的部分归 System prompt。若以运行时提醒注入，按实际来源归 System reminders |
| 有效摘要标记 | 整段摘要投影含前言、用户原话和正文归 Summarized conversation，跳过已退役历史。摘要内提到的工具不要再拆一次 |
| 子代理工具与 `subagent-result`、`subagent-status`、`subagent-message` 对应的运行时输入 | 只取本会话收到的调用、回执、状态和消息归 Subagent exchanges。按实际出现次数计量，排除子代理内部上下文 |
| `isSkillBodyPart` 和成功加载的 `skill(name)` 返回正文 | 归 Skills。调用参数、失败信息、`find_skills`、`skill_resource` 和后续普通读取按工具活动计量 |
| `isSystemReminderPart`、运行时配置、临时指令 | 归 System reminders。`adapters/ui-runtime/runtime-opening.ts` 用 `background-task-result` 携带的 `goal-reminder:` 来源也归此类。只看可信来源，用户粘贴的相同标签仍是用户输入 |
| 普通工具与后台结果 | 按调用 ID 关联工具。调用名称与参数归 Tool calls，结果正文归 Tool results，返回媒体归 Tool attachments，普通 `background-task-result` 归 Background results。工具附件按原来源识别，即便协议转换后显示为用户消息 |
| 用户、`user-steer`、助手正文及回放状态 | 归 Messages 的对应子项。依 `session-media-projection.ts` 区分用户上传和工具媒体。只计本次出现的推理，`modelState` 与重复的 `reasoningText` 二选一。不可拆的回放状态按现有原生估值计一次，明细表达估值 |

混合消息按块拆分。协议包装只计一次，随所属块，公共外壳随第一个有效块。媒体继续按每项 1,024 粗估，不按传输编码长度计算。错误消息只计序列化后实际存在的通知。无法将来源和发送内容可靠对应时，返回总量并省略整组分项。

先算九个一级权重。按 `U × 权重 / 总权重` 向下取整，余数按小数部分从大到小逐个分配，同分用[界面顺序](../../../problem-lists/2026-12-20-context-usage/improve-1/02-optimization-plan-and-change-scope.md)。再以分得的父项整数为目标，对两组子项分别重复。零权重不分配，权重缺失或全零时只传总量。最后合并兼容小计。任何展示舍入都不能回写 `U`。

## 5. 发布与接口

1. `prepareStep` 及 `getUsage` 调用相同的计量与归类函数。为 `getUsage` 补齐 `requestSettings`，`adapters/ui-runtime/composition.ts` 的 `getContextUsage` 按当前模型和会话解析普通步骤对应的输出上限、推理设置与会话投影能力。静态查询用已提交历史和现有工具重新生成投影，不复用上次的临时指令、活动推理映射或已生成的旧投影。
2. `context:prepared` 继续发布本次准备值。`context-window-usage.ts` 从同一次 `ContextUsage` 取当前占用和窗口容量，按[全局接口约定](../../../problem-lists/2026-12-20-context-usage/improve-1/02-optimization-plan-and-change-scope.md) 生成一个完整快照。
3. `adapters/ui-inprocess.ts` 在主运行 `waitForCompletion` 与 `projection.done` 均结束后、释放本次运行占用前，通过 `runtime.getContextUsage` 重读一次已提交状态，绕过普通缓存命中。失败或中断也只看真正提交的内容，不把中途输出强算进去。
4. 沿用工作区绑定、已应用回退版本、所选模型检查，额外核对启动读取时的运行和快照是否仍为最新。旧读数不得覆盖较新的准备或压缩事件。成功时更新 tracker，先 `sourceProjection.commitEvent` 后发布 `context.window.updated`。若读取失败且版本未变，只清这个会话的 tracker，并把 `UiSessionView.context` 提交为 `unavailable`，使客户端丢弃旧数值。保留已有自动读取入口。失败不改变运行结果，不清掉后来发布的值。
5. 只传总数、预算、数字分项和原有标识。正常步骤不增加模型调用，流式片段不触发全量重算。计量明细失败不阻断推理和压缩。实施后同步 [目标](../goals-duty.md)、[架构](../architecture.md)、[数据模型](../data-model.md)、[接口](../dfd-interface.md) 和 [测试](../test.md)，保留历史改进记录。

[模块测试与验收](03-test-criteria.md)
