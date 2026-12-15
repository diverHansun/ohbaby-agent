# 撤销文件改动

本议题于 2026-12-14 开启，是[撤销重发](../2026-11-04-conversation-undo/README.md)预留的后续：撤销对话时，可以把 AI 用 edit/write 改过的文件一起改回去。

## 用户能做什么

在历史消息上点 Edit，改好后点 Send 或按 Enter。检查范围从选中消息这一轮开始，一直到当前轮，包含子代理的写入。没有需要处理的文件时直接重发。否则弹出确认框。

```text
Rewind conversation

2 files changed
☐ Rewind files

Cancel       Confirm
```

同一个文件改几次都只算一个。普通确认框只显示数量，不列文件名或增删行数。

**按当前可见的对话回退。** 第二轮新建了 `a.ts`。用户编辑第二轮时没勾选 Rewind files，文件就留下来。以后从第一轮回退也不会因为旧第二轮建过它就删掉它。若新对话又改了它，只回退新对话中的修改。

| 操作 | 结果 |
|---|---|
| 不勾选，点 Confirm | 撤回选中消息及后续对话，保留磁盘上的改动，自动重发编辑稿 |
| 勾选，点 Confirm | 先恢复文件，再撤回同一段对话，自动重发编辑稿 |
| 点 Cancel 或按 Esc | 保留编辑稿，任务、对话和文件都不变 |
| 新回答结束后点撤销图标 | 一键找回原对话和回退前的文件，不再请求模型。只在勾选后的新回答下方提供一次 |
| 继续发送下一条消息 | 后台接受新消息时，上一条回答下的 `Undo revert` 消失。打字、查看文件和本次自动重发都不算继续发送 |

例如，按钮原来是白色，AI 按旧要求改成了红色。用户把旧要求改成蓝色并勾选 Rewind files。回退先恢复白色，重发后 AI 改成蓝色。蓝色回答下方，Copy、Fork 后面多一个撤销图标。鼠标悬停显示 `Undo revert`。点一下，文件直接回到红色，原来的提问和回答也一起回来。

如果用户又把按钮手动改成绿色，检测到变动后就隐藏撤销图标，保留绿色和当前对话。用户改回蓝色且尚未发下一条消息，检查通过就再次显示。改了无关文件不影响 Undo。切回窗口时检查，点击时后台复查，不实时监听。

只跟踪主代理和子代理用 `edit`、`write` 写入的文件。每轮首次写入前备份原内容，原来不存在的文件在回退时删除。备份不依赖 Git。`bash`、MCP 和手动修改不单独跟踪。只有 Bash 改了文件时不弹文件确认框。混合使用工具时，只统计文件工具记录的路径。首次回退按整份文件恢复，不能分离夹在两次写入之间的 Bash 或手动修改。

主流程见 [00](improve-1/00-discussion.md)，与其他项目的逐步对比见 [03 第 3.8 节](improve-1/03-reference-projects.md)。

## 轮次地图

| 轮次 | 开启日期 | 触发 | 范围 | 状态 |
|---|---|---|---|---|
| [improve-1](improve-1/00-discussion.md) | 2026-12-14 | 首轮 | 备份、恢复、预览、Undo revert、Web 和 TUI、模型提醒 | 范围已确认，待实施 |

## 本轮文档地图

| 文档 | 内容 |
|---|---|
| [00 讨论与已确认要点](improve-1/00-discussion.md) | 已确认的决定、边界、与关联议题的关系 |
| [01 现状与问题分析](improve-1/01-problem-analysis-and-current-state.md) | 撤销流程、edit/write 写入路径、存储与清理、reminder、`snapshot` 模块的现状 |
| [02 方案与改动面](improve-1/02-optimization-plan-and-change-scope.md) | 决策表、Stage 1 至 5、接口与迁移、风险与回滚 |
| [03 参考项目](improve-1/03-reference-projects.md) | claude-code、ZCode、opencode、codex、kimi-code 等的做法，官方说法和用户反馈，ohbaby 的取舍 |
| [04 测试与验收](improve-1/04-test-and-acceptance.md) | 场景、集成边界、回归清单、发布门、对抗性审查 |
| 05 实施验收 | 本轮实施完成后，由验收模式写入 `improve-1/05-implementation-acceptance.md` |

模块设计文档在 [`docs/file-history/`](../../file-history/goals-duty.md)，与本议题互相引用。撤销编排、工具、reminder 这几处改动范围不大，也不和原设计冲突，不另写模块级改进文档。

## 实施契约

- 02 是实施依据，04 是验收依据。规划会话不写代码。
- 本议题没有要求关键改动清单，02 只写到包和文件一级。
- 这是实验性功能：实施在新的临时分支上进行，用户试用后决定是否合入 main。规划文档放在 main。
- 先按 [02](improve-1/02-optimization-plan-and-change-scope.md) 做 Stage 1 备份，再做 Stage 2 回退、重发和 Undo。后端通过 [04](improve-1/04-test-and-acceptance.md) 的 C、R、U、N 组后，Web 和 TUI 可并行。Stage 5 非 Git 提醒独立。
- 优先走通 R16（保留未勾选时留下的文件）、U8（蓝色直接恢复红色）和 W8（手改后隐藏图标）。完整验收见 04 第 4.5 节。
- `snapshot` 模块和 `docs/snapshot/` 保持不变。

## 相关议题

| 议题或文档 | 关系 |
|---|---|
| [撤销重发](../2026-11-04-conversation-undo/README.md) | 本议题在它的撤销流程上加文件恢复，沿用切点、停止、提交三步 |
| [`snapshot` 模块](../../snapshot/goals-duty.md) | 整目录检查点，保留但不接入；与 `file-history` 并存 |
| [会话多工作区与 SSH 远程执行计划](../../plans/2026-12-14-session-workspaces-and-remote-execution.md) | 后续推进。本议题先做，守住四条约束，方便那边的阶段 1 到 6 接手（见 00 第 4 节） |
| 分支识别、子代理在另一个 worktree 工作 | 另立议题，尚未开启 |
