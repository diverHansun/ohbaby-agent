# 侧边栏未读点

本议题于 2026-11-24 开启：一个会话答完了，但用户当时在看别的会话，侧边栏就在这个会话前面亮一个蓝点，打开后熄灭。首轮只做 Web，已读记在浏览器本地；第二轮让已读在 Web、App 和 TUI 之间共用。

## 相关议题

| 议题 | 内容 |
|---|---|
| 未读点（本议题） | 全局列表带上轮次结束时间，侧边栏显示未读蓝点 |
| [等待审批圆点](../2026-11-24-approval-dot/README.md) | 审批点挪到左侧前导列，未读点和它同列 |
| 跨会话等待状态（待开） | 让非当前会话也显示运行中、等待审批，需要实时推送 |

## improve-1 范围

| 本轮做 | 本轮不做 |
|---|---|
| 全局列表每项带 `lastTurnEndedAt` | 跨实例实时推送 |
| 前端定时重读列表，本地记录已看时间 | 已读状态跨设备同步 |
| 侧边栏前导列显示 `#60A5FA` 未读点 | 手动"标为未读"、未读筛选 |
| | TUI |

## 轮次地图

| 轮次 | 开启日期 | 触发 | 范围 | 状态 |
|---|---|---|---|---|
| [improve-1](improve-1/00-discussion.md) | 2026-11-24 | 首轮 | 后端字段、未读点 | 已实施 |
| [improve-2](improve-2/00-discussion.md) | 2027-01-01 | 首轮上线后发现各端蓝点不同步 | 已读状态在 Web、App、TUI 之间共用 | 已实施，验收文档待写 |

## improve-1 文档地图

| 文档 | 内容 |
|---|---|
| [00 讨论与已确认要点](improve-1/00-discussion.md) | 已确认的决定和边界 |
| [01 现状与问题分析](improve-1/01-problem-analysis-and-current-state.md) | 侧边栏状态从哪来、轮次结束记在哪、事件为什么到不了 |
| [02 优化方案与改动面](improve-1/02-optimization-plan-and-change-scope.md) | 决策表、分阶段改动、设计文档同步 |
| [03 参考项目借鉴](improve-1/03-reference-projects.md) | dsh、kimi-code、ZCode 的做法 |
| [04 测试与验收](improve-1/04-test-and-acceptance.md) | 后端、判定、渲染和浏览器验收清单 |

## improve-2 文档地图

| 文档 | 内容 |
|---|---|
| [00 讨论与已确认要点](improve-2/00-discussion.md) | 已确认的决定和边界，写明取代 improve-1 的哪些条目 |
| [01 现状与问题分析](improve-2/01-problem-analysis-and-current-state.md) | 各端的已读为什么不同步，改动时要注意什么 |
| [02 优化方案与改动面](improve-2/02-optimization-plan-and-change-scope.md) | 决策表、四个阶段的改动、兼容和回滚 |
| [03 参考项目借鉴](improve-2/03-reference-projects.md) | 六个项目怎么共用已读状态 |
| [04 测试与验收](improve-2/04-test-and-acceptance.md) | 存储、Web、TUI 和多端验收清单 |
| 05 实施验收 | 实施完成后写入 `improve-2/05-implementation-acceptance.md` |
