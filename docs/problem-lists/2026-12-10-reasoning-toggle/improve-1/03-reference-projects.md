# 3. 参考项目借鉴

> 2026-12-10 由子代理只读调研 `/Users/hansun025/Projects/code-cli/` 下的项目，主代理核对后整理。

---

## 3.1 借鉴来源

| 项目 | 调研范围 |
| :--- | :--- |
| pi | 思考级别类型、TUI 切换、各协议的关闭写法 |
| codex | 强度枚举与 TUI 选择器 |
| opencode | variants 机制与各协议映射 |
| kimi-code | 思考配置的存储与界面分段 |
| claude-code（本地副本，像是社区分支） | 独立的思考开关与强度列表 |

---

## 3.2 做法对比

| 项目 | 「关闭」放在哪 | 存储形态 | 关闭时是否隐藏强度 |
| :--- | :--- | :--- | :--- |
| pi | 级别列表的第一项 `off`（`packages/agent/src/types.ts:349`） | 单个级别 | 不适用（同一列表） |
| codex | 强度枚举里的 `None`（`codex-rs/protocol/src/openai_models.rs:76-89`） | 单个枚举 | 不适用 |
| opencode | variants 里的 `none`，排第一（`packages/core/src/variant.ts:14-55`） | 单个 variant | 不适用 |
| kimi-code | 分段控件的 `off`（`packages/app-core/src/lib/modelThinking.ts:39-48`） | `{ enabled, effort }`（`thinkingLevelToConfig`） | 不适用 |
| claude-code | 独立的开关 `thinkingEnabled`，快捷键 `meta+t`（`src/components/ThinkingToggle.tsx`） | 布尔值加独立的强度 | 没有看到强度选择器依赖开关 |

共同点：都按模型能力裁剪选项。不支持思考的模型只剩「关」或什么都不显示；一直思考的模型没有「关」（kimi-code 对这类模型直接报 `thinking-cannot-disable`）。

---

## 3.3 ohbaby 的取舍

| 做法 | 取舍 | 说明 |
| :--- | :--- | :--- |
| 按模型能力裁剪选项 | **采用** | 对应 D5：不支持关闭就不显示开关，不支持思考就都不显示 |
| 「关闭」作为强度列表的一项（pi、codex、opencode、kimi-code） | **不采用** | 用户明确要求开关与强度分离（R1、R2）。ohbaby 后端本来就是两字段模型，界面分开反而和数据结构对得上 |
| 存储为 `{ enabled, effort }`（kimi-code） | **已有** | ohbaby 早已如此，本议题不改存储 |
| 独立开关（claude-code） | **改造后采用** | claude-code 的开关在输入区，用快捷键切换；ohbaby 把开关放进模型设置，输入框只管强度（R2） |
| 关闭时保留上次的档位（kimi-code 的两字段存储天然支持） | **采用** | 对应 D2 |

---

## 3.4 对 02 的影响

- D2「关闭时保留档位」与 D5「按能力决定显示什么」直接参考了上述项目的共同做法。
- 开关的位置（设置页而非输入框）是用户的产品决定，参考项目里没有完全相同的先例。
