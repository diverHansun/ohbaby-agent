# 03 · 审核请求与审核会话

以下是本机仓库中的实现，版本固定在本轮勘测时的提交。

## DeepSeek Harness · `bb6cdc3826`

实验扩展 `packages/experimental/auto-review/src/index.ts:674–697,766–780` 对每个进入审核的调用生成快照，用 `ctx.llm.stream` 发出请求。复用当前模型和会话标识来路由，审核提示不写入会话日志。`reviewMessages:588` 保持历史顺序，便于服务商复用输入前缀。

`packages/experimental/auto-review/tests/auto-review.spec.ts:817–854` 在两次审核之间加入项目指令，断言第二次审核的开头完整保留第一次的消息，包括第一次待审调用。工具定义没有重复。其历史条目包含选定的用户消息、工具定义与调用参数。ohbaby 另保留必要的执行状态，避免将已申请的动作误当成已执行的动作。

该扩展的 Auto 预设会在工具执行前审核原生调用和已启动的 PTC 内部调用，跳过外层 `run_code`。ohbaby 只借鉴请求组装，继续由本地 Policy 先筛选出需要审批的调用。

同文件 `405–578` 从当前会话可见记录提取用户消息、项目限制、工具定义和调用参数，跳过工具产生的用户消息，校验待审调用身份。独立请求也可以带上必要的历史。上一次审核的结论不能自动替代下一次批准。该项目部分配置会把拒绝转交人工，ohbaby 已约定无人值守，不采用这一行为。

## Claude Code · `cbb83593`

`src/utils/permissions/yoloClassifier.ts:299–364,436–445` 的 `buildTranscriptEntries` 保留用户文本与助手的工具调用，过滤助手自由文本。`classifyYoloAction:1020` 处理当前动作，部分路径有第二阶段审核。ohbaby 借鉴输入筛选，保留真实用户授权和必要操作事实。首版不接第二次判断。

## Codex · `8b7448bd14`

`codex-rs/core/src/guardian/review_session.rs:126–162,802–838` 使用审核会话池。能否复用取决于父历史版本、重置、授权依据、模型与服务商等条件。对新操作仍会启动一次审核轮次。`codex-rs/tui/src/auto_review_denials.rs:7–25` 单独保留近期拒绝，方便查看。

复用审核上下文可能减少重复整理历史的工作，也需要处理上下文失效、并发和跨操作影响。是否节省请求或费用要看实际调用记录，不能从“复用会话”直接推出。

## 其他内置 Agent 的工具审批

这里核对的是执行前由另一次模型请求决定是否放行的能力。范围限于本机检出的内置实现，不涵盖第三方扩展、外接 Agent 或代码变更审查。

| 本地版本 | 实际行为 | 源码位置 |
| --- | --- | --- |
| ZCode `82a618d4` | `guarded` 命中危险命令规则时要求用户单次批准。`auto` 为预留模式，当前返回未实现。未见内置模型审核 | `apps/zcode-cli/packages/core/src/permission/service.ts:145–167,495–508` |
| Kimi Code `bf438aa5bb` | `auto` 通过规则返回批准。`ask` 进入交互审批流程。未见内置模型审核 | `packages/agent-core-v2/src/agent/` 下的 `permissionPolicy/permissionPolicyService.ts:39–57`、`permissionPolicy/policies/auto-mode-approve.ts:14–16`、`permissionGate/permissionGateService.ts:56–65` |
| Pi `e5f16d57a` | 编程 Agent 提供 `tool_call` 扩展入口。示例按命令模式询问用户，无界面时拦截命中的命令。未见内置模型审核 | `packages/coding-agent/src/core/agent-session.ts:745–765` 和 `packages/coding-agent/examples/extensions/permission-gate.ts:10–32` |

## 同批调用与单次判断

DeepSeek Harness 的 `packages/experimental/auto-review/src/index.ts:745–766` 为当前 `exec` 发起审核。Claude Code 的 `src/utils/permissions/permissions.ts:687–705` 从单个工具和参数生成动作，再附上上下文交给分类器。两者都可参考其逐项判断方式。

ohbaby 的 [executePrepared](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1471) 先等待有冲突的前置调用完成，再进入 Permission。若前一项还要等后一项到达审核点，双方就会互相等待。只合并已经就绪的待审项可以避免这一问题，但需要按调用分配结果和处理取消。首版先观察同一步内实际同时待审的数量。

## ohbaby 的缓存条件

[resolvePromptCacheRequest](../../../../packages/ohbaby-llm/src/client/prompt-cache.ts#L215) 目前只为主对话和上下文压缩选择主动缓存策略。仅新增 `auto-review` 用途会按辅助请求处理，服务商仍可能自动命中。两种方案都需要检查模型实际收到的消息顺序，分别核对首次和后续请求的输入、缓存读取、写入及耗时。缓存复用不代表批准可以复用。

## ohbaby 首版方案 B（已确认）

采用逐次独立请求，复用筛选后仍有效的历史前缀，按调用保存审核状态。只传与任务相关的必要记录，不建持久审核会话。一个请求审一项还是多项，决定了如何配对结果、处理部分失败。是否保留审核会话，决定了下次审核能看到什么。两者可以独立选择。ohbaby 的本地 Policy 先过滤无需审核的操作，所以 Auto-review 下，未命中其他审批或拒绝规则的普通推送不会触发审核请求。

## 前端交接参考

以下为上文三个本地版本的界面源码。交给 Claude Opus 5.5 High 参考，最终设计由它结合 ohbaby 的现有界面决定。

| 项目 | 实际做法 | 可借鉴的取舍 |
| --- | --- | --- |
| DeepSeek Harness | `packages/client/ui-permission-presets/src/client/PermissionSelect.tsx:130–185` 在现有菜单中提供自动审核选项。`packages/client/ui-tool/src/client/tool/toolviews/GenericToolCard.tsx:40–77` 把拒绝原因交给原工具行 | 权限选择和运行时反馈分开。无需照搬 EXP 标记或额外确认框 |
| Claude Code | `src/components/messages/AssistantToolUseMessage.tsx:65,169–182` 有一行弱化的检查提示。该版本仅在特定内部条件下显示，排除了普通 Auto 模式 | 参考提示的位置与轻量程度，不推断所有用户都能看到 |
| Codex TUI | `codex-rs/tui/src/chatwidget/tool_requests.rs:99–157` 在底栏汇总审核进度，通过后清理提示。`status_state.rs:78–108` 处理并发 | 借鉴通过后直接清除。ohbaby 在各自工具行提示，便于识别并发调用 |

交接时提供可暂停的审核样例，让 Opus 能稳定看到等待画面。延迟、拒绝、取消和快速通过都要在原工具行验证。颜色方向只用于标识权限档位，不要求把整条工具调用染成绿色。
