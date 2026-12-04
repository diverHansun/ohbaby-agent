# edit 前必须先读

本议题于 2026-12-03 登记，2026-12-04 开轮规划。`edit` 编辑已有文件前，当前代理须读过该版本。`write` 写入前无需调用 `read`，模型也无需传修改时间。已有文件读取失败时拒绝覆盖，保留原内容。

起因：同一份代码可能同时有多个写入方（用户、编辑器的自动格式化、并行工作的其他 agent）。模型没读过文件就改，或者读完后文件被别人改过还按旧理解改，都可能改坏别人的工作。

来源是 [agent loop 加固](../2026-12-01-agent-loop-hardening/README.md) 议题中对参考项目 agent loop 机制的盘点。

## 范围

| in-scope | out-of-scope |
|---|---|
| `edit` 的先读检查和 `write` 的覆盖规则 | 读取记录持久化、会话恢复后重建 |
| `read` 工具（含分页）和 `bash` 读命令的登记 | `bash` 写类命令后的"你读过的文件被改了"提示 |
| 按会话 + 作用域隔离，子代理独立 | 调度器保证同批调用里 `read` 先于 `edit` |
| 去掉 `write` 的 `expected_mtime_ms` 硬要求 | MCP 工具的读写状态 |

## 轮次地图

| 轮次 | 开启日期 | 触发 | 范围 | 状态 |
|---|---|---|---|---|
| improve-1 | 2026-12-04 | 首轮 | 仅 `edit` 强制先读；`read` 与 `bash` 读命令登记；去掉 `expected_mtime_ms` | 规划中 |

## 文档地图（improve-1）

| 文档 | 内容 |
|---|---|
| [00 讨论记录](improve-1/00-discussion.md) | 已确认的决定 D1 至 D9、边界、用户确认记录 |
| [01 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | `edit`/`write`/`read`/`bash` 现状、代码锚点、旧决定为什么被推翻 |
| [02 方案与改动面](improve-1/02-optimization-plan-and-change-scope.md) | 交给实施会话的契约：Stage 1 记录模块，Stage 2 `read` 登记，Stage 3 `edit`/`write` 检查，Stage 4 `bash` 识别，Stage 5 组装清理与文档 |
| [03 参考项目](improve-1/03-reference-projects.md) | 八个本地项目源码中的做法与取舍，包括 MiniMax 桌面版和 Codex |
| [04 测试与验收](improve-1/04-test-and-acceptance.md) | 验收契约：单元 / 集成 / 手工用例、shell 解析器实测结果、回归清单、发布门 |
| improve-1 / 05 实施验收 | 实施完成后由验收会话写入 `05-implementation-acceptance.md` |

## 和旧决定的关系

[edit-tool 议题](../edit-tool/02-借鉴优秀设计方案.md)（2026-06）明确选择了"不追踪读取状态，`old_string` 匹配就是最好的安全检查"。本轮推翻这个决定：它把"内容没被意外改动"和"模型看过文件"当成了一件事，`old_string` 只能确认待替换片段匹配。逐条回应见 [01 §1.2](improve-1/01-problem-analysis-and-current-state.md)。

## 本次复核与审核顺序

[参考源码对照](improve-1/03-reference-projects.md) 已按当前检出版本校正。02 和 04 是讨论稿。已确认读失败的旧文件拒绝覆盖。本版按用户建议，普通 UTF-8 文本可以直接整份覆盖。Bash 读取可以满足 `edit` 的先读要求；待确认首批命令范围，以及同一条模型回复里同时发出读和改如何处理。逐项确认后更新方案和验收用例，整套方案由用户审核后进入实施。

## 实施契约

02 经审核后作为实施契约，本议题的规划会话不写代码。实施按 02 + 04 进行，完成后另开验收会话对照 02 / 04 产出 `05-implementation-acceptance.md`。
