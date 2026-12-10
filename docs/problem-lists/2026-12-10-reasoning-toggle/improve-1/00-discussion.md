# 讨论记录与已确认要点（improve-1：思考开关与强度分离）

> 2026-12-10 与用户讨论。背景排查来自用户与 Codex 在 hansun-desktop 上的会话（Basalt 部署、经 Magpie 接入 ohbaby、直连 Basalt 测试）。

---

## 1. 背景

- Magpie 对 Basalt 路由返回的 `reasoning_levels` 是 `none`、`low`、`high`、`xhigh`。ohbaby 识别结果是 `low`、`high`、`xhigh`，`supportsDisabled: false`，所以界面没有关闭选项。
- 经 Magpie 对同一模型分别发 `high` 和 `none`，同一条测试 prompt 的思考 token 分别是 24 和 0，说明关闭在链路上确实生效。
- 直连 Basalt 时，OpenAI 接口用 `reasoning_effort: "none"`、Anthropic 接口用 `thinking.type: "disabled"` 都能关闭思考。
- 后端的数据模型已经把两件事分开：用户选择存成 `{ enabled, effort }`，关闭是 `enabled: false`，校验器拒绝把 `none`/`off`/`disabled` 当成档位（`packages/ohbaby-llm/src/config/validation.ts:322`）。混在一起的只有界面：Web 和 TUI 都把 "Off" 放进了档位列表。

---

## 2. 已确认

| 编号 | 决策项 | 结论 | 来源 |
| :--- | :--- | :--- | :--- |
| R1 | 开关的位置 | 「思考」开关放在模型设置页（Settings → Models → 某个模型）。关闭时不显示强度行；开启时显示强度下拉框，列出该模型支持的档位 | 用户 |
| R2 | 输入框的行为 | 输入框不放开关。模型的思考关闭时，输入框不显示强度；开启时显示强度，可以像现在一样调整 | 用户 |
| R3 | 探测行为 | 后端的探测流程不变：用户配置模型后照常探测强度 | 用户 |
| R4 | 关闭的含义 | `none`、`off`、`disabled` 都表示关闭思考，不作为强度档位出现 | 用户 |
| R5 | 档位名与显示 | 档位名原样发给后端，后端怎么解释由后端决定（例如 Basalt 把 `medium` 和 `high` 当作同一档）。通用含义：`low` 低、`medium` 中、`high` 高、`xhigh` 极高、`max` 最高。界面显示英文原名，不翻译成中文 | 用户 |
| R6 | 不做单一后端适配 | 不针对 Basalt 做特殊处理，按字段的通用含义实现，任何后端都适用 | 用户 |
| R7 | Magpie 的问题 | 不在本议题处理，需要时给 Magpie 提 issue | 用户 |
| R8 | 开关何时出现 | 只有模型能关闭思考（`supportsDisabled`）时才显示开关。一直思考、关不掉的模型只显示强度；只有开和关、没有档位的模型只显示开关；不支持思考的模型两者都不显示 | 用户确认（agent 建议） |
| R9 | 会话里已保存的「关闭」 | 会话层以后只保存强度，开关只认模型设置。旧会话里存过 `enabled: false` 的，改为跟随模型设置 | 用户确认（agent 建议） |
| R10 | TUI 的开关 | 放进 `/connect` 的模型设置面板；`/effort` 只列档位，去掉 "Off" | 用户确认（agent 建议） |
| R11 | 子代理 | 本轮不改。子代理可以单独配置模型，设置页里子代理那一行保持现状。让子代理也能单独选思考开关和强度，另开议题 [子代理思考配置](../../2026-12-10-subagent-reasoning-config/README.md) | 用户 |
| R12 | 目录声明了关闭值 | 目录的档位列表（`reasoning_levels` / `supported_reasoning_levels`）里出现 `none`/`off`/`disabled`，直接认定这条路由可以关闭思考，不额外发探测请求。目录声明的其他档位本来就直接信任，这里保持一致。例：Magpie 对 Basalt 路由返回 `["none","low","high","xhigh"]` | 用户确认（agent 建议） |

---

## 3. 待讨论

无。
