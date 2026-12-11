# 探测模型的输出上限

本议题于 2026-12-10 开启，代码基线为 `main@5c7626c3`。

起因是[小窗口下的压缩](../2026-12-10-small-window-compaction/README.md)议题讨论中发现：ohbaby 探测 `/v1/models` 时只读上下文，丢掉了服务端声明的输出上限。「上下文大、输出上限小」的模型（例如 128K 上下文、16,384 输出）接入时，ohbaby 会按 `min(32768, 窗口/4)` 发出 32,000。这个值超过了模型自己的输出上限 16,384，严格校验的服务端即使输入很短也会拒绝；这与「输入加输出超过上下文」是两回事，本议题只修前者。该议题 W8 决定另开本议题处理，W9 决定排在压缩议题之后实施。

相关议题：

- [上下文窗口识别](../2026-12-10-context-window-detection/README.md)：本议题在它的探测和默认输出公式（C7）上扩展，已在 `0ffde043`、`c00d3714` 落地。
- [小窗口下的压缩](../2026-12-10-small-window-compaction/README.md)：其 W6 让摘要输出跟随普通请求的最大输出，本议题落地后摘要输出会自动跟着变小。

---

## 1. 首轮范围（`improve-1`）

`improve-2` 更新了首轮 M1 的字段读取规则，见[本轮讨论记录](./improve-2/00-discussion.md)。默认值、存储和界面规则不变。

**首轮做**：

- 探测时读取输出上限：OpenAI 兼容接口读顶层 `max_output_tokens`、`max_completion_tokens`；Anthropic 接口读官方 `max_tokens`。
- 用户没填最大输出时，默认值改为 `min(32768, 窗口/4, 探测到的输出上限)`。
- 探测值按路由存储和清除，规则与探测到的上下文相同。
- Web 设置页和 TUI `/connect` 的最大输出占位文字，在探测值生效时显示「N (detected)」；Web 判断路由时与后端、TUI 一样忽略地址末尾的 `/`。

**首轮不做**：

- OpenRouter 的 `top_provider.max_completion_tokens`、models.dev 的 `limit.output` 等嵌套或第三方目录字段。
- OpenAI 兼容接口的 `max_tokens`（首轮不读，已由 `improve-2` 调整为按方案 A 兜底读取）。
- 用户手填值超过探测值时的拦截或警告。
- 内置模型目录。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-10 | 首轮 | 读取输出上限，用于默认最大输出 | 已落地（`e8aea1f2` 等） |
| [improve-2](./improve-2/00-discussion.md) | 2026-12-11 | 实测发现首轮漏读 | 兼容跨协议网关的 maxOutputTokens 字段名（方案 A） | 已完成并验收 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 | 状态 |
| :--- | :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 讨论记录与已确认要点（M1–M6） | 已完成 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 现状与问题分析 | 已完成 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案与改动面（单个 Stage） | 已完成 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | 参考项目怎么得到输出上限 | 已完成 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试与验收 | 已完成 |
| 05-implementation-acceptance.md | 实施验收，实施完成后由验收模式写入 | 预留 |

---

## 4. 文档地图（`improve-2/`）

| 文档 | 内容 | 状态 |
| :--- | :--- | :--- |
| [00-discussion.md](./improve-2/00-discussion.md) | 实测发现、字段调研与方案 A | 已完成 |
| [01-fix-and-acceptance.md](./improve-2/01-fix-and-acceptance.md) | 修复范围、评审、本地、真实 Settings 与 Web 视觉验收 | 已完成 |

---

## 5. 首轮实施契约（`improve-1`）

用户审查通过后，由后续开发会话按 `02` 实施、按 `04` 自测，排在小窗口下的压缩议题之后。规划会话不写代码。
