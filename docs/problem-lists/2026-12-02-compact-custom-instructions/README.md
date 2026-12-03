# /compact 附加说明

本议题于 2026-12-02 开启，是一个新功能：手动压缩时，用户可以附一句“这次重点保留什么”，模型写摘要时在原有规则的基础上照顾这句话。TUI 用 `/compact 说明文字`，Web 在手动压缩面板里填一个可选输入框。

Claude Code、ZCode、Kimi Code 和 Pi 都支持 `/compact <说明>`。OhBaby 的 `/compact` 目前会把第一个不带横杠的词当成会话 ID，输入 `/compact 重点保留迁移细节` 会去找一个叫「重点保留迁移细节」的会话。

实施后，TUI 的 `/compact` 总是请求压缩当前会话。原来写在命令后面的会话 ID、`--session_id`、`--session-id`、`--force`、`--no-force` 都会成为这次给模型的说明。要压缩另一个会话，可以先用 `/resume <id>` 切换过去。

本议题是[压缩改进路线](../2026-12-01-compact-summary-quality/README.md)的第三项（improve-3）。本目录的 `improve-1/` 记录这项功能自己的第一轮方案与验收。

## 轮次地图

| 轮次 | 开启日期 | 触发 | 范围 | 状态 |
|---|---|---|---|---|
| improve-1 | 2026-12-02 | 首轮 | TUI `/compact 说明文字`；Web 手动压缩面板的可选输入框；说明拼进压缩提示词；只用于手动压缩 | 已验收 |

## 文档地图

| 文档 | 内容 |
|---|---|
| [improve-1 / 00 讨论记录](improve-1/00-discussion.md) | 已确认的决定 |
| [improve-1 / 01 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 手动压缩从两个入口到提示词的整条链路，每一跳的现状和代码锚点 |
| [improve-1 / 02 方案与改动面](improve-1/02-optimization-plan-and-change-scope.md) | 交给实施会话的契约，含关键改动清单 |
| [improve-1 / 03 参考项目](improve-1/03-reference-projects.md) | CC、ZCode、kimi-code、pi 的做法与取舍 |
| [improve-1 / 04 测试与验收](improve-1/04-test-and-acceptance.md) | 验收契约 |
| [improve-1 / 05 实施验收](improve-1/05-implementation-acceptance.md) | Web、TUI 和真实工具调用结果 |

## 不在本议题内

- 自动压缩带说明：不做。大多数压缩是自动触发的，那时没人写说明。
- 在 AGENTS.md 里写常驻的压缩说明（CC 的 `## Compact Instructions`）：不做。
- 保存说明原文：不做，只记录有没有说明和长度。
- 在 Web 输入框里打 `/compact 文字` 时预填面板：不做，后面的文字被丢掉是有意为之。

## 相关议题

| 议题 | 关系 |
|---|---|
| [压缩摘要质量优化](../2026-12-01-compact-summary-quality/README.md) | **前置**。improve-1 的新提示词在规则之后、结尾提醒之前留出插入位置。本议题在新提示词落地后实施 |
| [摘要请求预算](../2026-12-01-compact-summary-quality/improve-2/02-optimization-plan-and-change-scope.md) | 压缩路线第二项。手动说明拼进提示词后随本次请求一起估算输入，预算规则由共用压缩流程处理 |
| [压缩缓存与工具输出](../2026-10-10-compact-cache-and-tool-output/README.md) | 定下了手动压缩的流程、摘要请求复用前缀、容量保护（模式 A：装不下时从最老的消息组开始删） |
