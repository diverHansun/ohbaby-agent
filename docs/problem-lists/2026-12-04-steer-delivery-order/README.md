# 插话送达顺序

本议题于 2026-12-04 开启，是 [agent loop 加固](../2026-12-01-agent-loop-hardening/README.md)的前置条件：本议题的 improve-1 要在 agent loop 加固之前实施。

起因：讨论 agent loop 加固 improve-2（截断续写）时发现，插话一到就写进会话历史、按到达时间排序。如果插话在某一步准备上下文期间到达，它在后续请求里会排到这一步回复的前面，可第一次发送时它在回复后面。前后不一致让提示词缓存断开，模型看到的历史也和当时不一样。code-cli 下的 pi、claude-code、opencode、ZCode、codex、kimi-code 都是"送达时才进历史，按写入先后排序"，没有一家用到达时间排序。

## 轮次地图

| 轮次 | 开启日期 | 触发 | 范围 | 状态 |
|---|---|---|---|---|
| [improve-1](improve-1/00-discussion.md) | 2026-12-04 | 首轮 | 用户插话、主代理发给子代理的指令，以及子代理和后台任务的回报，均在首次登记请求时固定历史位置 | 已实施，[验收记录](improve-1/05-implementation-acceptance.md) |
| improve-2 | 2026-12-04 | 同批交付 | Web 和 TUI 侧聊复用主会话的排队、Steer 和重发操作 | 已实施，见同一份验收记录 |

侧聊有自己的会话和运行。按回车时，正在运行的侧聊会把输入放进自己的队列；在 Web 上点 Steer、在 TUI 中按 Ctrl+S，才把这一条交给当前运行。待送达时只显示消息气泡，送达后显示时间。子代理结果、子代理状态和后台任务结果仍由原有界面展示，主聊天中不会多出内部反馈的用户气泡。

## 本轮文档地图

| 文档 | 内容 |
|---|---|
| [improve-1 / 00 讨论记录](improve-1/00-discussion.md) | 用户的原话、已确认的决定、待确认的点 |
| [improve-1 / 01 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 插话从提交到送达的链路、写入时机、排序依据、界面显示、依赖顺序的其他功能 |
| [improve-1 / 02 方案与改动面](improve-1/02-optimization-plan-and-change-scope.md) | 交给实施会话的契约 |
| [improve-1 / 03 参考项目](improve-1/03-reference-projects.md) | 七个参考项目的插话通道、写入时机、界面和子代理消息 |
| [improve-1 / 04 测试与验收](improve-1/04-test-and-acceptance.md) | 验收契约 |
| [05 实施验收](improve-1/05-implementation-acceptance.md) | 后端、Web、TUI 的测试、审查和实机操作记录 |

## 实施契约

- 02 是实施依据，04 是验收依据。规划会话不写代码。
- 不写关键改动清单，02 只写到文件一级。
- 不加数据库表和列；旧会话的历史不改。

## 相关议题

| 议题 | 关系 |
|---|---|
| [agent loop 加固](../2026-12-01-agent-loop-hardening/README.md) | 本议题是它的前置条件。它的 improve-2 依赖"续写通知紧跟截断消息、插话在后"的顺序在回放时也成立 |
| [执行可靠性 improve-3](../2026-09-19-execution-reliability/improve-3/02-optimization-plan-and-change-scope.md) §2.6 | 当时定下"转成插话时就创建消息"。本轮继续在接受时创建消息，首次登记到模型请求时才固定其历史位置 |
| [执行可靠性 improve-4](../2026-09-19-execution-reliability/improve-4/00-discussion.md) D1、D12 | 插话属于当前 run；Stop 后未送达的插话给提示、由用户重发。本议题保留 |
| [Goal 升级 improve-5](../2026-10-13-goals-upgrade/improve-5/00-discussion.md) | Goal run 自动转插话、先进先出、未消费提示加显式重发。本议题保留 |
| [审批卡片放回输入框](../2026-11-23-approval-steer/README.md) | 记录了"点 Steer 后消息显示在对话里，但模型要等下一步才读得到，用户觉得发出去了没反应"。本议题让插话立刻以普通气泡显示在对话末尾，送达后位置不变（用户决定不加待送达提示） |
| [side chat](../2026-11-04-side-chat/README.md) | improve-2 的对象 |
