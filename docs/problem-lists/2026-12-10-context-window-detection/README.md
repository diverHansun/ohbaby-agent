# 上下文窗口识别

本议题于 2026-12-10 开启，代码基线为 `main@f4de7c02`（v0.1.23）。

起因是在 Windows 机器 hansun-desktop 上，ohbaby 通过 Magpie 网关使用 Basalt 本地推理。Basalt 实例实际配置的上下文上限是 16,384 token，ohbaby 却识别成 1,048,576（Magpie 报告的模型规格）。结果请求超限被拒，强制压缩后也救不回来，会话两次以「压缩后仍无法恢复上下文溢出」失败。

相关议题：[思考开关与强度分离](../2026-12-10-reasoning-toggle/README.md)（同一次排查中发现，分开规划）。

---

## 1. 范围

**本轮做**：

- 让 ohbaby 直连推理后端时，能从模型列表读到实际部署的上下文上限（新增读取 `meta.n_ctx`）。
- 用户没填最大输出时，默认值改为「32,768 和上下文的四分之一」中较小的一个，避免识别出小窗口后无法发送。
- 经网关拿到错误上限时，用户在模型设置里手动填写上限（现有功能），不从报错里解析上限。

**本轮不做**：

- 针对 Basalt 或任何单一后端的特殊适配。
- Magpie 侧报告的上限不准，涉及 Magpie 源码，记录在 [magpie-issue.md](./magpie-issue.md)，后续提 issue。
- 小窗口下的压缩：已单独立题。后续勘测发现，默认主代理每次请求的固定开销约 12.3K，16K 窗口首条消息就会被本地拦下；32K–64K 的长对话压缩也会失败。

**后续议题**：小窗口下的压缩已单独立题，见[小窗口下的压缩](../2026-12-10-small-window-compaction/README.md)。该议题勘测发现，默认主代理每次请求的固定开销约 12.3K，16K 窗口在本议题落地后首条消息就会被本地拦下（见 04 T6）。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-10 | 首轮 | 直连读取部署上限，小窗口下收紧默认最大输出 | 规划完成，待用户审查 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 | 状态 |
| :--- | :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认的方向 | 已完成 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 现状与问题分析 | 已完成 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案与改动面（单个 Stage） | 已完成 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | 参考项目的上下文识别方式 | 已完成 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试与验收 | 已完成 |
| 05-implementation-acceptance.md | 实施验收，实施完成后由验收模式写入 | 预留 |
| [magpie-issue.md](./magpie-issue.md) | Magpie issue 记录（放在议题根目录，不属于本轮交付） | 已记录 |

---

## 4. 实施契约

用户审查通过后，由后续开发会话按 `02` 实施、按 `04` 自测。规划会话不写代码。
