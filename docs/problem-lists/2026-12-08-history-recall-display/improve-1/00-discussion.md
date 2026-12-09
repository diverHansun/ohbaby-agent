# 讨论记录与已确认要点（improve-1：`history` 调用的轻量显示）

> 2026-12-08 与用户讨论。方向来自后端议题 [00 §3.1](../../2026-12-08-in-session-history-recall/improve-1/00-discussion.md)。用户授权 agent 自行撰写前端文档。

---

## 1. 背景与动机

`history` 是辅助工具，供 agent 回顾自己被压缩掉的工作，不是用户关心的工作本身。用户的判断是：它不需要像 `read`、`edit` 那样显示调用细节，甚至不需要工具卡片，有一个对应的状态提示就够了。

---

## 2. 已确认：目标与范围

| 编号 | 决策项 | 结论 | 来源 |
| :--- | :--- | :--- | :--- |
| F1 | 显示形式 | 不出工具卡片，也不显示参数和结果，只显示一行淡色文字 | 用户 |
| F2 | 文案 | `Recalling x session memories`，`x` 的算法见 F7。以后做全局记忆回顾时，对应 `Recalling x global memories` | 用户 |
| F3 | 动效与状态槽 | 2026-12-09 修订：放进现有活动状态槽，不当成消息内联行。Web 与 `Thinking` / `Compacting` 共用 `.ohb-thinking` 槽位与 `.ohb-activity-label` 扫光（`--text-dim → --text`），并在 `activity-mark.ts` 为 `recalling` 增加与 `thinking` / `compacting` 有区分的专属点状动效（如与压缩向内聚拢对称的向外浮现/涟漪感，具体视觉在内置浏览器调优）；加约 300 ms 状态保持防空窗闪烁。TUI 直接将底部 `WorkingSpinner` 文字切换为 `Recalling x session memories`，不新增第二个 ✻ | 用户确认（Neon + Opus 建议） |
| F4 | 覆盖端 | Web 和 TUI 都做，两端架构同构（`history` 在消息流始终隐藏，仅在活动状态槽展示） | 用户 |
| F5 | 前后端关系 | 前端与后端分开实施，前端由 Opus-5-5 High 独立完成并通过内置浏览器验收 | 用户 |
| F6 | 运行中与结束后 | 运行中在活动状态槽显示 `Recalling x session memories`（此时不显示 `Thinking`）；调用结束（成功、失败、中断）后自动退出回查状态，历史会话里不留静态文字，也不出现孤儿调用永久扫光 | 用户确认 |
| F7 | 计数单位 | `x` 是当前活动 run 的最后一条 assistant 消息里，`status ∈ {pending, running}` 且尚无 `tool-result` 的 `history` 调用数；`x` 为 1 时用单数 `memory`。不再需要消息内联的相邻分组逻辑 | 用户确认（Opus 建议） |
| F8 | 判定方式 | 前端按工具名 `history` 识别，后端不加任何显示标记。参考项目都这么做 | agent，依据 03 |
| F9 | 门槛拒绝的调用 | 压缩不满 2 次时，后端会拒绝调用；这类调用照常计数，不单独识别。模型读过描述后很少会这样调用，单独识别需要后端加标记，不值得 | agent |

---

## 3. 已确认：边界

| 项 | 归属 |
| :--- | :--- |
| 点开查看回查的参数和结果 | 不做 |
| 用户自己搜索历史的界面 | 不做 |
| 全局记忆回顾 | 只预留文案 |
| recall 行显示所需的后端改动 | 不需要，见后端议题 |

---

## 4. 已确认：Memory 设置页

| 编号 | 决策项 | 结论 | 来源 |
| :--- | :--- | :--- | :--- |
| F10 | 位置与内容 | Web 设置页在 Models 正下方新增 Memory 一栏，导航顺序为 Models → Memory → MCP → Skills → Web search → Archived → About。页面只有一行：左边是 `Session recall` 和一行说明，右边是开关。后端开关默认关闭 | 用户 |
| F11 | 保存与生效 | 点一下开关就保存，不放 Save 按钮；保存期间开关不可再点，失败时弹回原位并在下面显示一行错误。说明文字写明从下一次代理开始工作时生效（`Takes effect the next time the agent starts working.`，避免误导 steer 行为）。生效时机由后端保证（后端 C28）。TUI 不做开关界面 | agent 建议，用户确认 |

---

## 5. 用户确认记录

- 2026-12-08：用户给出 F1–F5 的方向，授权 agent 撰写前端文档。
- 2026-12-09：用户确认 TUI 运行中复用工具 spinner、Web 保持扫光；把 F6 改为结束后直接隐藏；提出 Memory 设置页。
- 2026-12-09：用户确认 F10–F11：Memory 放在 Models 正下方，其余按 agent 的建议定。
- 2026-12-09（Neon + Opus-5-5 High Phase 0 联合预审后用户终审拍板）：确认采用活动状态槽方案（修订 F3/F6/F7）：Web 在 `.ohb-thinking` 槽位用 `Recalling` 替换 `Thinking` 并评估/加入区别于 `thinking` 与 `compacting` 的专属点状动效，加约 300 ms 防闪保持；TUI 始终隐藏 `history` 并切换底部 `WorkingSpinner` 文案；Memory 说明文案修订为下一次代理开始工作时生效。
