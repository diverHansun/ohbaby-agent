# 01 · 现状与问题

以下按 ohbaby-agent `6de78fb5` 记录。目标行为见 [00 讨论记录](00-discussion.md)，当前测试通过只说明旧行为可以复现。

## P1 · 用户会话选择了 Full access，后台子代理仍然等待审批

在仓库根目录运行已有用例，无需真实模型或用户文件。

```sh
node_modules/.bin/vitest run packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-instance-control.integration.test.ts -t 'keeps a background child' --reporter=verbose --no-cache
```

[用例](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-instance-control.integration.test.ts#L626)先把 root 设为 Full access，启动子代理 A，等主代理本轮结束后才让 A 的 Bash 写入临时文件。基线实跑两种会话管理方式均通过，另有 7 项未选中。两条用例都等到了 `permission.requested`，看到 A 处于 `approvalBlocked`，回答 Allow once 后才验证文件内容。修复后应直接写入，且全程没有审批请求。

### 为什么卡片能显示在正确的会话，等级却取错了？

1. [子代理宿主](../../../../packages/ohbaby-agent/src/agents/subagent-host.ts#L1565)创建内部会话。[会话测试](../../../../packages/ohbaby-agent/src/services/session/manager.unit.test.ts#L243)明确期望父级为 `full-access` 时，子级仍读到 `default`。
2. [调度器](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1152)按 `call.sessionId` 取权限状态。[PermissionManager](../../../../packages/ohbaby-agent/src/permission/manager.ts#L450)登记审批前也按实际发起者取值。此时子代理已用内部会话的默认等级完成判断。
3. [审批来源校验](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/permission-source.ts#L253)能识别所属用户会话，供审批投递与响应校验使用。把这份归属信息用到首次判断之前，才能让后台代理跟随用户实时切换。仅在创建时复制一次等级仍会过期。

## P2 · Always allow 的共享范围取决于内部会话如何分配

[管理器写入授权](../../../../packages/ohbaby-agent/src/permission/manager.ts#L289)和[匹配其他待批请求](../../../../packages/ohbaby-agent/src/permission/manager.ts#L398)都使用发起会话 ID。[子代理可复用内部会话](../../../../packages/ohbaby-agent/src/agents/subagent-host.ts#L1441)，因此两个子代理可能共享一项授权，主代理却还要再问。现有[模块说明](../../../permission/goals-duty.md#L16)也明确限制授权只属于来源会话。新方案要同时保留真实调用身份和用户会话归属。

## P3 · 同一操作有多个审批入口

| 位置 | 目前的判断 | 影响 |
| --- | --- | --- |
| [Permission](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L76) | 普通写入默认询问，Bash 读取 `defaultApproved` | 文件工具和命令可能得到不同答案 |
| [Shell](../../../../packages/ohbaby-agent/src/shell/analysis/default-approval.ts#L47) | 维护哪些命令默认通过 | 基线求值中 `pwd`、`git status` 通过，`pnpm test`、`pnpm build`、`pnpm install` 都需询问，未体现对工作区代码的信任 |
| [预检](../../../../packages/ohbaby-agent/src/sandbox/preflight.ts#L100)与[调度器](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1353) | 对标记为禁止的路径直接返回失败，另行判断外部路径并调用 `trustPath` | 敏感性、单次许可和长期目录授权容易混在一起 |
| [显式审批](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1282) | 调度器再读等级决定是否询问 | 只改求值器会漏掉这条路径，增加第三档时还要再次分支 |

[路径分类](../../../../packages/ohbaby-agent/src/sandbox/denylist.ts#L5)把部分家目录下的 `.ssh`、`.aws`、`.gnupg` 与 `.env`、密钥文件、Shell 启动文件分为两组。现行分组不能直接作为新 Policy 的拒绝清单。哪些条目有独立的强制边界依据，留待互审。

## P4 · 三种“拒绝”含义不同

- 审批卡的 Reject 仅结束本次请求。当前没有供普通用户管理会话拒绝规则的入口。
- [Agent 配置](../../../../packages/ohbaby-agent/src/config/agents/types.ts#L96)可填写 `permission.edit: "deny"`，但[加载 Agent](../../../../packages/ohbaby-agent/src/agents/manager.ts#L145)没有将其转成运行时会话规则。用户可能误以为声明已经生效。
- 宿主通过[初始快照](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L759)提供的规则确实参与求值。[现有优先级](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L114)和[现行文档](../../../permission/goals-duty.md#L33)都让会话 deny 先于 Full access。新约定会改变这一行为，宿主需要明确获知。

## P5 · 等级和审批选项的协议尚未统一

[SDK](../../../../packages/ohbaby-sdk/src/contract/snapshot.ts#L27)只有两档。[事件投影](../../../../packages/ohbaby-agent/src/adapters/app-events/permission-projection.ts#L32)根据请求元数据和匹配模式决定是否显示 Always allow。[内部权限类型](../../../../packages/ohbaby-agent/src/permission/types.ts)与[调度器类型](../../../../packages/ohbaby-agent/src/core/tool-scheduler/types.ts#L257)各自表达审批信息。接入无人值守的 AI 审核前，要让后端统一产生可选项和校验回复，避免卡片显示与实际可用范围不一致。

现有独立请求 ID、指定请求答复、取消、来源校验和断线后读取快照均需保留。后续改造见 [02](02-optimization-plan-and-change-scope.md)。
