# 小窗口下的压缩

本议题于 2026-12-10 开启。规划起点为 `main@4f350ac1`；定稿时 HEAD 为 `5c7626c3`，其间 `core/context/` 与 `lifecycle.ts` 没有变化，文中行号仍有效。

起因是[上下文窗口识别](../2026-12-10-context-window-detection/README.md)议题的已知限制（C8）：生成摘要的请求固定要 16,384 token 输出，开思考时再加 16,384，小窗口里压缩必然失败。展开勘测后发现，16K 窗口的问题不在压缩：ohbaby 每次请求光系统提示词和工具定义就约 12.3K token，16K 窗口连第一句话都放不下。所以本议题分两件事处理：窗口低于 ohbaby 的运行下限时给出明确提示；32K–128K 窗口里让压缩真正能用。

相关议题：

- [上下文窗口识别](../2026-12-10-context-window-detection/README.md)：本议题依赖它（正确的窗口值、新的默认最大输出），已在 `0ffde043`、`c00d3714` 落地。该议题 04 的 T6 已按本议题勘测结果修订。
- [思考开关与强度分离](../2026-12-10-reasoning-toggle/README.md)。

---

## 1. 范围

**本轮做**：

- 窗口低于 ohbaby 运行下限（固定开销放不下）时，给出说清原因的报错（W3）。
- 压缩预算统一计算：摘要输出不超过普通请求的实际最大输出，正文目标和近期尾段按可用历史空间缩放（W5–W7、W11、W12）。顺带修掉摘要请求绕过用户手填最大输出的问题。
- 调小容量压力的提前量，避免小窗口里每轮都压缩（W10）。
- 删除新规则下多余的压缩机制（W13），分 Stage 1（改预算与触发）和 Stage 2（删减）实施。
- 同步 `docs/core/context/` 下的规范条文（W14）。

**本轮不做**：

- 让 16K 窗口可用、小窗口精简模式、精简摘要请求路径（W1、W4）。
- Web、TUI 的改动（W14）。
- 探测 `/v1/models` 里的 `max_output_tokens`：已单独立题，见[探测模型的输出上限](../2026-12-10-detected-max-output/README.md)，排在本议题之后实施（W8、W9）。

**下一轮候选**：零遗漏硬保证（`omittedPartIds` 非空就不提交），本轮 05 闭环后再评估。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-10 | 首轮 | 运行下限报错，压缩预算按可用空间缩放，删除多余机制 | 已实施，本地验收见 05，待架构评审与 Basalt 实测 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 | 状态 |
| :--- | :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 讨论记录与已确认要点（W1–W15） | 已完成 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 现状与问题分析 | 已完成 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案与改动面（Stage 1、Stage 2） | 已完成 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | 参考项目的压缩预算做法 | 已完成 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试与验收 | 已完成 |
| [05-implementation-acceptance.md](./improve-1/05-implementation-acceptance.md) | 本地实现、重切门槛与多轮压缩实测记录 | 待补真实后端结果 |

---

## 4. 实施契约

用户审查通过后，由后续开发会话按 `02` 实施、按 `04` 自测。规划会话不写代码。
