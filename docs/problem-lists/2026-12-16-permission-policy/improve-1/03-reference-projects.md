# 03 · 参考项目

以下按本地 `code-cli/` 下各仓库的源码快照记录，路径相对各自仓库根目录。只比较相应调用链的行为，不能从 CLI 的某个分支推断桌面产品的全部行为。

## 谁持有审批权？

- **Codex · `8b7448bd14`**。`codex-rs/core/src/agent/child_config.rs:217` 在启动子代理时写入当前轮次的审批策略和审核者。`codex-rs/core/src/tools/orchestrator.rs:195` 单独处理明确禁止执行的结果。ohbaby 也需要让子代理拿到用户的选择，但后台代理可能跨越多轮，所以每次调用都读取所属会话，保留执行边界独立拒绝的能力。对应 [02 步骤 A](02-optimization-plan-and-change-scope.md)。
- **Pi · `e5f16d57a3`**。`packages/coding-agent/src/core/agent-session.ts:746` 在工具调用前分派 `tool_call`，`packages/coding-agent/examples/extensions/permission-gate.ts` 展示扩展如何询问用户。借鉴统一入口。示例扩展不承担 ohbaby 的跨客户端等待、撤销和会话授权管理。

## 如何组织本地规则？

- **Kimi Code · `bf438aa5bb`**。`packages/agent-core-v2/src/agent/permissionPolicy/permissionPolicyService.ts:39` 按顺序求值，第一条有结论的规则生效。该版本会话历史排在敏感文件检查之前。ohbaby 明确要求普通历史授权不能覆盖敏感资源，因此先判断单次审批。
- **ZCode · `82a618d439`**。`apps/zcode-cli/packages/core/src/permission/service.ts:145` 区分 Plan、Guarded 的单次确认和 YOLO。该版本 `auto` 分支返回 `mode.auto.unimplemented`，不能用它证明已有 AI 审核。ohbaby 保留执行模式与审批等级的区分，不增加更多权限档位。
- **OpenCode · `6eb077c8f8`**。`packages/schema/src/permission.ts` 描述共享数据，`packages/core/src/permission/policy.ts` 处理路径匹配，还考虑配对设备的大小写语义。ohbaby 的 SDK 只承担交互协议，具体规则留在 Permission。路径比较依赖目标环境，不能拿控制端的路径规则套用到所有设备。这三项对应 [02 步骤 B](02-optimization-plan-and-change-scope.md)。

## Auto-review 的参考实现（下一轮讨论）

**DeepSeek Harness · `bb6cdc3826`** 的实验扩展 `packages/experimental/auto-review/src/index.ts:674` 将待执行动作整理成独立请求，沿用当前模型路由，传入取消信号并解析限定格式的结果。审核提示不进入会话日志。`:745` 附近的执行前钩子按权限预设触发，审核拒绝后的处理还与人工审批设置有关。

这是可供 improve-2 对照的一种做法。ohbaby 本轮仅确认 `ask` 进入 AI 审核，拒绝和失败不转人工。审核请求与会话的取舍见[第二轮对照](../improve-2/03-reference-projects.md)。

## 普通 Git 操作与推送

以下区分实际执行逻辑、实验性审核器与提示词，不能据此推断所有产品有相同的默认审批方式。

| 本地项目 | 核对结果 |
| --- | --- |
| ZCode `82a618d439` | `apps/zcode-cli/packages/core/src/tool/handlers/guarded/git.ts:106` 识别强推、镜像等变体。`permission/service.ts:145` 在 Guarded 下对命中项单次询问，普通推送不会仅因是 push 就命中这条保护。该档没有 AI 审核 |
| DeepSeek Harness `bb6cdc3826` | 实验扩展 `packages/experimental/auto-review/src/index.ts:67–68,745–777` 对纳入 Auto 的调用发起模型审核。指引区分非破坏性 Git 操作、外部写入和改写历史，没有给普通 push 规定一律跳过模型的捷径 |
| Claude Code `cbb83593` | `src/constants/prompts.ts:248–253` 提醒 Agent 本地操作、影响共享状态的推送、强推要分别考虑。这里是行为提示，不能据此推断运行时一定弹卡片 |
| Pi `e5f16d57a3` | `packages/coding-agent/src/core/agent-session.ts:746` 提供执行前扩展入口。`examples/extensions/permission-gate.ts:11` 示例未单列 Git，无从据此推出统一的推送审批策略 |

ohbaby 借鉴这些项目对本地修改、向远端发布和改写历史的区分。普通推送在 Auto-review 下省掉额外模型请求，是[本项目的选择](00-discussion.md#问题-042--普通-git-操作与远端推送已确认)。现有 `matcher.ts:53` 对普通提交与修改上次提交可能生成同一模式，不能据此判定两者授权相同。
