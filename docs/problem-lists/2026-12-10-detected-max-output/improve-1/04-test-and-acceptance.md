# 测试与验收（improve-1：探测模型的输出上限）

> 方案见 [02](./02-optimization-plan-and-change-scope.md)。

---

## 4.1 测试范围

| 类型 | 覆盖 |
| :--- | :--- |
| 单元 | 字段读取与优先级；默认值公式；占位文字；条目校验与投影 |
| 集成 | 探测写回与清除；运行时请求里的 `max_tokens`；Web 设置页；TUI `/connect` |
| 契约 | SDK、REST 新增的可选字段 |

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 |
| :--- | :--- | :--- | :--- |
| T1 | OpenAI 兼容行有 `max_output_tokens: 16384` | 单元 | 输出上限 16,384 |
| T2 | 同时有 `max_output_tokens: 16384` 和 `max_completion_tokens: 8192` | 单元 | 取 16,384 |
| T3 | 只有 `max_completion_tokens: 8192`；或 `max_output_tokens` 无效（0、`null`）而 `max_completion_tokens: 8192` | 单元 | 两例都取 8,192 |
| T4 | OpenAI 兼容行只有 `max_tokens: 16384` | 单元 | 输出上限为空；上下文也为空（`context-window-probe.unit.test.ts` L65-85 的断言保持） |
| T5 | Anthropic 行有 `max_tokens: 64000`、`max_input_tokens: 200000` | 单元 | 输出上限 64,000，上下文 200,000 |
| T6 | 输出字段为 0、负数、`null`、非数字字符串；或数字字符串 `"16384"` | 单元 | 前几种视为没报告；`"16384"` 读作 16,384 |
| T7 | 输出字段存在时，上下文读取结果不变 | 单元 | 现有上下文用例全部通过 |
| T8 | `defaultMaxOutputTokens`：上下文 128,000 + 探测 16,384；128,000 + 无；16,384 + 65,536；1,000,000 + 8,192 | 单元 | 分别为 16,384、32,000、4,096、8,192 |
| T9 | `automaticTokenLimitText` | 单元 | 128,000 + 探测 16,384 显示「16,384 (detected)」；128,000 + 探测 32,000（与窗口公式相等）显示「32,000 (detected)」；128,000 + 探测 65,536 显示「32,000 (default)」；无探测值显示「(default)」。用户清空手填值后，占位文字恢复为自动值 |
| T10 | `resolveEntryTokenLimits`：用户填了 32,000，探测输出上限 16,384 | 单元 | 以用户值 32,000 为准，不报错 |
| T11 | `validateEntry`、`projectModelEntry` | 单元 | `detectedMaxOutputTokens` 非正整数时校验失败；投影里不出现该字段 |
| T12 | 后台发现：目录报 `context_length: 128000`、`max_output_tokens: 16384` | 集成 | 条目写入 `detectedMaxOutputTokens: 16384` 和路由键；同一轮随后的推理能力写回不擦掉它；运行时请求的最大输出为 16,384（仿照 `responses-max.integration.test.ts`） |
| T12b | 精确匹配的行只报 `max_output_tokens: 16384`，没有上下文字段 | 集成 | 输出上限照常写入；上下文仍为未知或沿用原值 |
| T13 | 写回三种情况：①再次探测，精确匹配到行但不再报告输出上限；②再次探测超时、401/429 或未匹配到模型；③被新任务替代的旧任务晚到回包 | 集成 | ①删除旧值，默认回到 32,000；②保留当前路由已有值；③旧回包不改动新值（仿照 `model-entry-refresh-race.integration.test.ts`） |
| T14 | 修改 provider、模型、baseUrl 或 `interfaceProvider`（路由变化；地址、模型名相同只换协议也算） | 集成 | `detectedMaxOutputTokens` 与 `detectedContextWindowTokens` 一起清除 |
| T15 | Anthropic 固定思考预算：高档 16,000、低档 4,000，探测输出上限 8,192（仿照 `session-model-config.integration.test.ts` 约 L205 的高低两档样例） | 集成 | 写回时高档设置被删除（`writer.ts` L776-782），不抛异常；之后选低档的请求能发出；默认档也超限时，记录现有报错，不自动降档 |
| T16 | Web 设置页：已保存条目点「Detect again」，目录报 `max_output_tokens: 16384` | 集成（浏览器） | 重读的列表中，最大输出占位文字显示「16,384 (detected)」；随后在表单里改动路由（未保存）时回到「(default)」；只差地址末尾 `/` 时仍显示「(detected)」，与 TUI 一致 |
| T17 | TUI `/connect` 面板，当前路由已有探测输出上限 | 集成 | 占位文字显示「16,384 (detected)」；改了模型名（路由变化）后回到「(default)」 |
| T18 | REST `numericView`、草稿探测接口（REST 与 JSON-RPC） | 契约 | 新增可选字段 `detectedMaxOutputTokens`、`maxOutputTokens`，旧字段不变；草稿探测对非当前路由只读、不落盘 |
| T19 | Magpie 的 Basalt 路由（`max_output_tokens: 65536`） | 集成 | 未手填上下文时默认输出 32,768，手填 16,384 时为 4,096，与改动前一致，显示「(default)」 |
| T20 | 跨议题（小窗口压缩议题 W6 落地后）：目录报 `max_output_tokens: 4096`，不手填 | 集成 | 普通请求和实际发出的摘要请求，最大输出都不超过 4,096；固定思考预算继续遵守该议题 W11 |

---

## 4.3 回归清单

- `context-window-probe.unit.test.ts` 现有用例全部通过。
- `model-document.unit.test.ts`、`connect-model.contract.test.ts`、`model-settings-automation.integration.test.ts`、`responses-max.integration.test.ts` 现有断言不变（它们的目录行没有输出字段）。
- Web `model-numeric-input.integration.test.tsx`、`SettingsDialog.integration.test.tsx`，TUI `connect-panel.unit.test.tsx` 现有用例通过。

---

## 4.4 验收标准

| 项 | 标准 |
| :--- | :--- |
| 命令 | `pnpm test:unit`、`pnpm test:contract`、`pnpm test:integration`、`pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` 全部通过 |
| 用例 | T1–T19、T12b 通过；T20 在小窗口压缩议题落地后补做 |
| 浏览器 | T16 有截图 |

---

## 4.5 对抗性审查要点

- 输出字段有没有在任何路径上影响上下文的读取？
- OpenAI 兼容接口是否确实没读 `max_tokens`？
- 路由变化时两个探测值是否同时清除？目录不再报告时旧值是否删除？
- 用户手填值是否在所有路径（运行时、占位文字、草稿预览）都优先？
