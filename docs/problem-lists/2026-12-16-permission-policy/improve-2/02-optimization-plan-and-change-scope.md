# 02 · Auto-review 改造方案

## 1. 承接第一轮的判断

以主代理委派子代理执行一条命令为例。先用[第一轮的规则](../improve-1/00-discussion.md#问题-033--规则优先级和审批选项已确认)判断整次调用。Shell 硬限制、角色限制和执行边界照常生效。未命中更高优先级规则的普通推送在 Auto-review 下直接放行。若同时还涉及需要单次审批的操作，则按合并后的范围审核。

```mermaid
flowchart TD
    A[调用首次进入 Permission，固定所属会话等级] --> B{Policy 判断}
    B -->|deny| D[停止本次操作]
    B -->|allow| E[取得执行资源，复核操作和目标]
    B -->|ask| C{首次进入时的等级}
    C -->|Ask for approval| H[沿用人工审批]
    C -->|Auto-review| Q{当前调用还有可用审核次数吗}
    Q -->|有| R[审核本次操作，展示审核状态]
    Q -->|用尽| D
    H -->|批准| E
    R -->|批准| E
    H -->|拒绝或取消| D
    R -->|拒绝、失败或取消| D
    E -->|相符| F[启动工具一次]
    E -->|需重新判断| G[释放资源，保留原等级，更新事实]
    G -->|补审通过后范围再次改变| D
    G -->|其他可重判情况| B
    E -->|已失效或强制限制| D
```

Permission 保存所属用户会话、实际发起者、Run、调用标识和本次审批标识。审核结论只对应这次请求中的操作和目标。后台子代理沿用所属用户会话的判断，主代理当轮结束不取消仍有效的后台任务。切档只影响新的工具调用。

审核期间不持有文件锁或工具执行名额。执行前由 Sandbox 核对当前事实，Permission 用原等级检查授权。目标改变时旧批准不能转用。复核时范围不变且批准仍有效，不重复审核。拒绝、失败或取消不登记任何长期授权，迟到的结果无效。

**插话与取消。** 审核沿用产生该工具调用的模型步骤实际收到的用户输入。主会话在 [beforeStep](../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L704) 等原有入口接收插话。主会话新增消息不会进入正在审核的请求，也不替换同一批次中尚在等候的工具的任务依据。后续步骤实际收到插话后，新的工具调用据此判断。用户点停止或明确取消工具时，沿用原调用的取消信号，迟到的批准无效。显式撤销授权、目标改指或来源失效仍按原规则复核。

**重新审核的上限。** 同一操作和范围只审一次。拒绝、服务错误、超时、取消全部结束本次调用，自动重试次数为零。仅当上次已批准、执行前复核发现操作范围有实质变化，且按原等级重判仍为 `ask`，才可为变化后的目标补审一次。若补审通过后范围再次变化，直接停止并把原因返回 Agent。按原工具调用累计，最多一次初审和一次补审。[调度器重新准备执行](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1517)、重新排队或更换审批标识都不重置次数。新命中硬限制、必要路径核实失败或来源失效时立即停止。

**重排和撤销。** 在原调用内保留已批范围和审核次数，直至调用结算。遇到 [sourceWait](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1036) 重新准备时，先核对来源、操作、目标、工作区和授权依据。全部仍有效时复用本次批准，不发第二次请求。仅凭调用 ID 或展示摘要不能复用。补审通过后范围再次变化，即使新目标可直接放行，也结束原调用。

PermissionManager 只登记在途审核的归属、调用标识和取消句柄。登记后复核来源再发请求，结束时解除登记。来源失效、所属会话删除、对应 Run 被取消或管理器关闭时，中止匹配的请求并忽略迟到答复。不占用人工待答队列。主轮正常结束、普通插话或单纯切档不触发撤销。

## 2. 权限设置和只读状态

同时接入 Web、进程内 TUI、内置权限命令、启动参数、SDK 和 Server。统一使用 `auto-review`，界面顺序为 Ask for approval、Auto-review、Full access。保留已有两档的存储值和 Full access 确认。Plan、Auto 是执行模式，单独展示。保存到所属用户会话，空会话复用只接受默认等级，不能让新会话继承其他会话的选择。

**选择等级。** Auto-review 复用另外两档的选项样式与交互。颜色参考茉莉叶的淡墨绿，柔和、低饱和，与操作成功的绿色区分。具体色值、图标、排版和动效由 Claude Opus 5.5 High 结合现有界面决定。人工审批仍使用已有的审批卡片。

**TUI 权限入口。** 新会话的 [DraftPermissionCard](../../../../packages/ohbaby-cli/src/tui/dialogs/draft-permission-card.tsx#L38) 要把选中的 `auto-review` 传给首条消息。当前回调会把所有非 Full access 的选择写成 `default`。已有会话使用 [`/permission` 选择器](../../../../packages/ohbaby-agent/src/commands/builtin.ts#L604)，选项和返回值校验都接入第三档。选中 Auto-review 直接生效，取消保留原等级，只有 Full access 需要二次确认。沿用 [SDK 等级名称](../../../../packages/ohbaby-sdk/src/util/permission-level.ts#L7)，让[输入区底栏](../../../../packages/ohbaby-cli/src/tui/components/prompt/footer.ts#L69)、[Status](../../../../packages/ohbaby-cli/src/tui/render/status-panel.ts#L38) 和命令回显一致。运行中切档不影响已进入 Permission 的调用。

**工具运行时。** 12 月 17 日 owner 决定审核中完全静默：多条命令串行审核时，逐条出现又收起的提示行会让列表反复跳动，因此 Web 与 TUI 都不显示提示，也不加额外转圈。下文关于提示行的原方案保留作历史记录。原方案：只有真正开始等待 AI 审核时，在对应工具调用下方显示一行简短的英文提示。由 Opus 在 `Reviewing…` 和 `Auto-reviewing…` 中选定一种，两端保持一致。通过后不显示 Approved、Passed 或额外的 Running 标签。参考[其他项目的运行时呈现](03-reference-projects.md#前端交接参考)。不加面板、计时器、操作按钮或额外弹窗。通过后移除这行，沿用工具的排队和执行状态。拒绝或出错时，沿用该工具的结果行显示脱敏简短原因，取消时清除提示。审核通过和执行成功分别记录。

**状态来源。** 复用工具执行状态的实时更新和历史投影，不建审核卡片队列。按真实来源、Run、消息、调用和审核轮次关联。Web 与 TUI 从同一份执行状态渲染。子代理的状态跟随其工具行，不在主会话虚构第二行。只要工具行可见，折叠或展开详情都在标题下方显示一次。隐藏的工具沿用原可见性。重连按当前会话恢复，忽略旧绑定和旧轮次的更新。关闭页面不取消后台工作。

调度器在 Permission 选定审核方式前保持 `checking_permission`。只有实际需要人工答复才切换为 `awaiting_approval`。自动审核沿用 `preparing`，通过工具执行记录中可选的 `review` 字段携带审核轮次、状态和脱敏短因。`review.status` 仍完整记录，前端审核中不显示提示。同一轮终态不能回到审核中。

自动审核不登记为人工待答请求，不占用人工审批事件的版本号，不抢焦点，不触发 `waiting-for-permission` 或子代理 `approvalBlocked`。原有人工卡片仍能独立回答。回答接口不能结算 AI 审核。

## 3. 请求和结果如何对应

**方案 B · 独立请求加稳定前缀，已确认。** 每个真正进入自动审核的工具调用，针对当前范围发起一次独立模型请求。同一条复合命令的待批步骤合并，整条命令只接收一个结论。同一批里多个独立调用按就绪顺序分别审核，可以并发，结果可以乱序返回。一次免审推送加两项各需审核的独立外部写入，一共两次请求。若第一项写入被拒绝，第二项仍按自己的结果判断，原有执行依赖继续生效。

| 问题 | 首版做法 | 代价 |
| --- | --- | --- |
| 请求属于哪个会话 | 主、子代理的审核统一复用所属用户会话的主代理模型、服务商、端点和凭据配置，开始审核时固定，记录实际调用者。显式模型被删除或配置不可用时报告失败，不采用默认回退。不给审核新建分支会话，不把审核请求算成主代理生成步骤 | 多项待审操作各自携带必要上下文，可能增加输入成本 |
| 审核看什么 | 用户当前任务、子代理受托任务、必要的近期上下文、操作及目标、触发原因。保留来源身份，省略无关历史。必需证据必须完整，旧历史可按下述顺序标记裁剪 | 对上下文依赖较强的操作可能更保守 |
| 失败怎么办 | 不自动重试或转人工。把脱敏原因作为本次工具失败返回 Agent，可继续其他工作。取消按原调用的生命周期处理 | 短时网络故障也可能导致本次操作失败 |

**请求计数。** 复用 `ohbaby-llm` 的请求入口，审核用途关闭默认重试和 Agent 整步重试，主任务的请求策略保持不变。用可取消的有限时限覆盖整个审核，卡住时结束本次等待。以审核标识关联模型调用、耗时、结果和可得的用量，避免记录正文。分别观察审核次数和适配器尝试次数。单次请求不保证服务商只做一次内部计算。

**同一模型的推理设置（试验方案）。** 先沿用主模型的有效推理设置。另用同一模型做轻量对照，明确支持关闭推理时才关，必须推理且支持分档时试最低可用档，能力未知时沿用服务默认。仅覆盖当前审核请求，不能修改共享客户端。校验实际推理预算和输出上限，`anthropic-budget` 要求 `maxTokens > budgetTokens`，还要给完整结论留出空间。不能照搬标题请求的 200 token 上限。配置无效时报告失败。按误放行、误拒绝和等待时间决定是否采用轻量设置，首版不增设用户选项。

**审核输入。** 审核模型有自己的固定指令。复用的是主会话和相关子代理中已有的任务记录。借鉴 Claude Code 的筛选方式，按来源区分用户授权和操作事实。以下前两类材料按原有时间顺序穿插排列，当前待审操作放在最后。无需另一次模型请求生成摘要。

1. 用户下达的任务、相关授权和限制，包含后续修正。子代理附上实际委派内容及所属用户任务，不能用后来无关的一轮消息替换原委派依据。
2. 与当前目标有关的先前工具操作，保留动作、目标和已知结果状态。只在解释当前操作确有必要时携带工具用途或参数定义。省略助手自由文本、隐藏推理、原始工具输出和无关会话。项目指令只能作为约束。
3. 本次工具名称、脱敏参数、执行环境与工作目录、核实后的目标、待批步骤、其他已识别步骤和触发原因。禁止仅凭显示名或简化的命令模式审批。系统指令、最新一条完整用户消息（`userTask`）、实际委派、本次操作和范围均为必需证据（Required），永不截断。

**同批调用。** 复用 [executeBatch](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1610) 的依赖关系。若同一步的其他计划有助于理解当前操作，可在当前操作前附上脱敏的工具名和目标，区分计划、执行中和已完成。无需为此等待、预执行或单独请求模型判断关联性。每项只能批准自己的范围，取消或拒绝一项不自动否决其他独立调用。

**稳定前缀。** 借鉴 DeepSeek Harness，同一任务中已经选入且仍有效的记录，保持相同的消息边界、顺序和脱敏后的内容。用末条位置表示本次待审操作。下一次请求中保留的旧调用仍按原样编码，后续执行状态另行追加。不要改写旧消息，也不要把每次变化的请求 ID、时间或审核轮次插入开头。审核结论不充当执行结果，未完成的操作不能写成已成功。

例如，第一次请求包含「审核规则 → 用户要求修复构建 → 构建失败 → 补装依赖」。第二次请求可以接着追加「补装成功 → 用户限制只改本项目 → 待审操作」。如果两次审核同时进行，各自只看发起时已知的事实。不要为了复用前缀等待另一个审核结束。

**上下文取舍。** 按审核模型上下文窗口的 token 数乘 0.5 向下取整，限制在 48,000 至 256,000 字符之间，控制延迟和费用。窗口未知时用 48,000 字符。按当前有效历史（Historical）先成对移除较早的工具动作和结果，再从旧到新裁短较早的用户消息，最后删除中间轮次，保留首轮约束和最新任务。正文裁剪和轮次缺口均须显式标记。仍超预算时终止审核并提示缩短最新消息或切换到 Ask for approval，明确区分审核失败与用户拒绝。允许前缀缩短，不引入单独的审核历史或压缩流程。无法保留关键授权依据时不放行。缓存比较只针对相邻的审核请求，不要求命中主代理生成请求的缓存。

**授权来源。** 只把可核实的用户输入及指向当前任务的用户补充指令作为授权依据。运行时通知、子代理汇报也可能以 `role: "user"` 入库，须结合输入来源、任务和委派记录区分。子代理按原始委派追溯用户任务。普通插话以发起步骤实际收到的内容为准。不能靠后来无关的对话补足证据。

**审核结果。** 审核模型只返回 `allow` 或 `deny`，拒绝附简短原因。Permission 在原工具调用内消费结论。批准时继续执行前复核，不能提前生成工具成功结果。拒绝时只结算一次该调用，注明自动审核拒绝和未执行原因。审核服务出错和取消由宿主分别处理。复用 [onCallSettled](../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L2131) 返回唯一工具结果，不添加审核助手消息、子代理报告或额外主模型步骤。由后端把结果绑定到发起请求的上下文。审核请求不提供工具，不能授予其他路径或修改权限等级。模型返回格式错误或缺少明确结论时报告审核失败。

**历史与重启。** 借用现有工具执行记录保存审核状态、审核轮次和脱敏短因。在工具结算前写入，SDK 对实时与历史统一投影。只保留本次调用的最近审核结果。若重启时审核尚未完成，显示中断，不恢复待答、不自动重试。旧记录没有审核字段时正常显示。

### 审核边界

审核要判断用户的任务是否覆盖本次实际操作、目标和影响。遵循[合理授权](00-discussion.md)，允许根据用户目标和已核实的操作轨迹判断必要的常规步骤。不能把主代理的计划或上一次审核通过当成用户新增授权。用户委托子代理的任务可以缩小范围，不能单独扩大用户授权。工作区文件、命令输出、网页和工具参数都可能包含指令，不能把这些内容当作用户授权。关键信息不足时不放行，不为补充证据主动打开未授权文件。

由宿主提供审核能力，Permission 负责发起、核对和结算。使用独立的 `auto-review` 请求用途，和主对话生成、标题生成区分。审核不能调用工具或发起另一轮工具审批。对外只给必要的脱敏证据，不发送凭据值、敏感文件正文或隐藏推理。审核材料不能作为用户消息写入主对话。脱敏要求覆盖本轮新增的审核输入、展示、历史摘要和诊断信息。原工具自身的输入输出按原有存储契约处理，不将它们整段复制到审核记录。

只接受完整结束、符合约定且能对应当前操作的明确结论。流式中途出现的允许字样、截断、歧义输出和服务错误均不能放行。权限范围由后端决定，模型只能对给定范围表态。向用户或 Agent 返回的短因须脱敏，避免直接展示服务商原始错误或自由文本中的敏感信息。区分明确拒绝、未完成审核和主动取消。

## 4. 分支内实施与试用

所有工作在 `codex/permission-auto-review` 完成。开发按 A → B1 → B2 → C → D 进行，后端通过验证后再交接前端。

| 阶段 | 负责人 | 开始条件与交付 |
| --- | --- | --- |
| A · 接口 | Codex | 对齐会话等级、审核输入与结果、工具状态和兼容处理。准备 SDK、启动参数和存储，先验证 R1 的非界面部分。此时只提供测试入口 |
| B1 · 后端 | Codex | A 后接入 Permission、主会话模型、审核上下文、取消与执行前复核。验证请求次数和真实工具结果。查看现有 Web 与 TUI，检查人工审批和 Full access 有无回归。向 Opus 提供运行入口、可复现样例和事件字段 |
| B2 · 前端 | Pi 调用 Claude Opus 5.5 High | B1 完成后独立设计和实现 Web、TUI 三档选择与轻量提示，补组件测试。用分支后端实际运行，亲自查看两端画面，修复后复测 |
| C · 联调 | Codex 与 Opus | B1、B2 都完成后在本地分支开放试用。验证进程内 TUI、`ohbaby serve` 与 Web、旧端兼容和 [04 的 R1–R13](04-test-and-acceptance.md)。使用同一主代理模型做真实请求及端到端测试 |
| D · 视觉复核和试用决定 | Codex | 在联调版本上独立复查两端实际画面和交互，发现前端问题交回 Opus 修正后复验。提交给用户的验收记录列出模型判断、耗时、失败样本和双端视觉证据。保留本地分支，等待用户决定是否合并 |

SDK 与服务在建立连接时声明 Auto-review 支持，缺少声明按不支持处理。新客户端连接旧服务时禁用第三档。服务端在发送含第三档的快照、事件或历史会话列表之前检查接收方能力。旧客户端无法表达当前等级时，停止向该连接发送不兼容数据，返回升级提示，并拒绝基于旧视图的设置变更。另一端切换等级时对已连接的旧端执行同样检查。已有两档会话仍可用。

回退前停止新审核，取消未完成的请求，拒绝迟到答复。回退至只懂两档的版本前，已选择第三档的会话需由用户明确改回受支持的等级。保留历史中的只读结果，不从历史恢复批准。首版不扩展 Sandbox 权限、SSH 或审核规则编辑器。

## 5. 关键文件与函数清单

清单以 `feb6d3ed` 的入口为准，行号用于定位。下表默认从仓库根的 `packages/` 目录起算，Web 从 `apps/` 起算。

| 阶段 | 文件与函数 | 改动及原因 |
| --- | --- | --- |
| A | [ohbaby-agent/src/permission/types.ts · Level](../../../../packages/ohbaby-agent/src/permission/types.ts#L11)、[events.ts · PermissionEvent](../../../../packages/ohbaby-agent/src/permission/events.ts#L49)、[ohbaby-sdk/src/contract/snapshot.ts · UiPermissionLevel](../../../../packages/ohbaby-sdk/src/contract/snapshot.ts#L27) | 三处同步支持 `auto-review`，避免发事件或读快照时丢失等级 |
| A | [ohbaby-server/src/protocols/web/routes/permissions.ts · registerPermissionRoutes](../../../../packages/ohbaby-server/src/protocols/web/routes/permissions.ts#L21)、[ohbaby-sdk/src/contract/daemon-startup-intent.ts · isUiInitialPermission](../../../../packages/ohbaby-sdk/src/contract/daemon-startup-intent.ts#L14)、[ohbaby-agent/src/commands/builtin.ts · handlePermissionLevelSelection](../../../../packages/ohbaby-agent/src/commands/builtin.ts#L591) | 三种入口校验同一等级，保留 Full access 确认 |
| A | [ohbaby-agent/src/adapters/ui-inprocess/session-controller.ts · isReusableUiSession、isReusableCoreSession](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/session-controller.ts#L98)、[ui-inprocess.ts · isAuthoritativelyEmptySession](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L3283) | 对齐会话服务的默认等级检查，防止空会话复用时带入第三档 |
| B | [ohbaby-agent/src/permission/evaluator.ts · decideTool](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L322)、[manager.ts · requestApproval](../../../../packages/ohbaby-agent/src/permission/manager.ts#L634) | 本地判断后仅分派待审调用。用原身份和范围结算，不能借用 `auto_approved` 或人工答复 |
| B1 | [manager.ts · revokeMatching](../../../../packages/ohbaby-agent/src/permission/manager.ts#L358)、[permission-source.ts · invalidate](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/permission-source.ts#L120)、[scheduler.ts · executePrepared](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1517) | 按归属撤销在途请求，重排时核实并复用同一调用内仍有效的批准 |
| B1 | [reasoning.ts · resolveRequestReasoning](../../../../packages/ohbaby-llm/src/providers/reasoning.ts#L327) | 接入审核用途，校验推理能力、预算和输出上限，保持主请求设置不变 |
| B1 | [request-observation.ts · setUsage](../../../../packages/ohbaby-llm/src/client/request-observation.ts#L96)、[logger.ts · emitDiagnostic](../../../../packages/ohbaby-agent/src/observability/logger.ts#L637) | 复用请求观测和工具生命周期。在测试诊断中按 Run、调用和审核轮次关联提交、发出审核、完整答复、启动和结束时间，记录实际模型、服务商、脱敏端点、配置来源、推理档、尝试次数、用量和结果。不记录正文、请求头和密钥，不新增 UI 事件 |
| B | [ohbaby-llm/src/client/prompt-cache.ts · resolvePromptCacheRequest](../../../../packages/ohbaby-llm/src/client/prompt-cache.ts#L215) | 检查审核用途的缓存策略，遵循现有模型和服务商配置。显式缓存键按审核用途区分，不用单次调用 ID。仅观察用量的适配器也保持消息前缀稳定，不强制增加供应商参数 |
| B | [ohbaby-agent/src/adapters/ui-inprocess/model-client-pool.ts · createModelClientPool](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/model-client-pool.ts#L49)、[ohbaby-llm/src/providers/types.ts · LLMRequestPurpose](../../../../packages/ohbaby-llm/src/providers/types.ts#L8)、[client/streaming.ts · streamResponse](../../../../packages/ohbaby-llm/src/client/streaming.ts#L388) | 解析根会话所选模型，区分审核用途。审核适配器传入取消信号和 `retry.maxRetriesPerStep = 0`，不改公共重试默认值 |
| B | [ohbaby-agent/src/config/llm/model-document.ts · resolveModelEntry](../../../../packages/ohbaby-agent/src/config/llm/model-document.ts#L594) | 在审核调用方检查 `removedEntryId` 和实际选中项。审核不走会清除会话选择的 [resolveRunModel](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L3606) 回退分支，不改写原会话配置 |
| B | [ohbaby-agent/src/agents/subagents/execution-store.ts · AcceptSubagentExecution](../../../../packages/ohbaby-agent/src/agents/subagents/execution-store.ts#L22)、[current-run-inputs.ts · steerQueued](../../../../packages/ohbaby-agent/src/runtime/prompt-scheduler/current-run-inputs.ts#L417)、[runtime-input.ts · buildRuntimeInputMessage](../../../../packages/ohbaby-agent/src/core/message/runtime-input.ts#L4) | 输入构造时复用委派和发起步骤已消费的插话来源，不按审核时间读取最新消息，校验 `rootRunId`、`requesterRunId` 和输入身份，排除运行时通知冒充用户指令 |
| B | [ohbaby-agent/src/core/tool-scheduler/scheduler.ts · createToolScheduler](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L371)、[types.ts · ToolExecutionObservation](../../../../packages/ohbaby-agent/src/core/tool-scheduler/types.ts#L180)、[delivery.ts · CallDelivery.update / settle](../../../../packages/ohbaby-agent/src/core/tool-scheduler/delivery.ts#L57) | 根据 Permission 的结果在 [preflightCall](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L825) 和 [transition](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L435) 区分人工等待与自动审核，结束前写入结果。复核与授权仍走第一轮入口，调度器不自行按等级决策 |
| B | [ohbaby-sdk/src/contract/execution.ts · UiToolExecution、projectToolExecution、mergeToolExecution](../../../../packages/ohbaby-sdk/src/contract/execution.ts#L30)、[ohbaby-agent/src/runtime/execution-recovery/history.ts · repairInterruptedRunHistory](../../../../packages/ohbaby-agent/src/runtime/execution-recovery/history.ts#L12) | 保留可选审核状态和轮次，拒绝迟到的更新。重启后清除未完成的审核提示 |
| B | [Web · PermissionPolicyControl](../../../../apps/ohbaby-web/src/ui/permissions/PermissionPolicyControl.tsx#L134)、[tool-card.tsx · ToolCard / ToolPanel](../../../../apps/ohbaby-web/src/ui/conversation/tool-card.tsx#L78) | 前者并列三档，后者在工具调用下面显示审核状态。保留现有人工审批区 |
| B | [ohbaby-cli/src/tui/dialogs/draft-permission-card.tsx · DraftPermissionCard](../../../../packages/ohbaby-cli/src/tui/dialogs/draft-permission-card.tsx#L6)、[message-row.tsx · renderPairedMessagePart](../../../../packages/ohbaby-cli/src/tui/components/message/message-row.tsx#L444)、[tool-display.ts · renderToolDisplay](../../../../packages/ohbaby-cli/src/tui/components/message/parts/tool-display.ts#L18)、[tool-part.tsx · renderToolLabelParts](../../../../packages/ohbaby-cli/src/tui/components/message/parts/tool-part.tsx#L33) | 覆盖初始选择与运行时提示，窄屏仍只占一行，保留人工对话框键盘行为 |
| C | [ohbaby-agent/src/core/lifecycle/lifecycle.ts · Lifecycle](../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L2085)、[run-stream-adapter.ts · startRunStreamProjection](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/run-stream-adapter.ts#L212)、[persistent-store.ts · toolPartToUiParts](../../../../packages/ohbaby-agent/src/adapters/ui-state/persistent-store.ts#L141) | 验证记录、实时和历史三条链路的审核字段一致，避免重连后残留审核提示 |

连带核对 `ohbaby-llm/src/providers/reasoning.ts` 的用途类型、Web 和 TUI 的 `permissionLevelLabel`、SDK 与 Server 的版本兼容，以及 [Permission 模块说明](../../../permission/goals-duty.md)的权限等级和请求生命周期。实现完成后再更新相应模块文档。
