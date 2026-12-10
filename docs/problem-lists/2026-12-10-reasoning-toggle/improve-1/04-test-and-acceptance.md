# 4. 测试与验收标准

---

## 4.1 测试范围

| 类型 | 覆盖 |
| :--- | :--- |
| 单元测试 | 目录关闭值识别（D1）、会话偏好归一化（D3）、Web 表单函数、`useReasoning` 的显示判定、TUI `footerEffort` 与 `/effort` 选项 |
| 集成测试 | 两层偏好合并后的实际请求体；`GET /v1/model` 返回 `reasoningDefault`；connect 写入 `reasoning` |
| 浏览器走查（内置浏览器） | 设置页开关、输入框 Effort 菜单 |
| TUI 手工验证 | `/connect`、`/effort`、底栏 |
| 真实后端验证 | hansun-desktop 上经 Magpie 接 Basalt：关闭后确实没有思考 token |

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 | 对应 Stage |
| :--- | :--- | :--- | :--- | :--- |
| T1 | 目录 `reasoning_levels: ["none","low","high","xhigh"]` | 单元 | `efforts` 为 `low/high/xhigh`，`supportsDisabled: true`，没有发主动探测请求 | 1 |
| T2 | 目录用 `supported_reasoning_levels`，含 `{effort:"OFF"}`（大写、带空格） | 单元 | `supportsDisabled: true` | 1 |
| T3 | 目录只有正向档位，没有关闭值，上一次证据也没有 | 单元 | `supportsDisabled: false`，与现状一致 | 1 |
| T4 | 目录列表只有关闭值、没有正向档位 | 单元 | 该列表不被选中，改读另一份列表。`reasoning-discovery.unit.test.ts:64-109` 的前两行用例按预期从 `supportsDisabled: false` 改为 `true`（第一行选中的列表含 `" OFF "`；第二行 `["none","DISABLED"]` 不被选中，备用列表含 `{effort:"off"}`），第三行不变 | 1 |
| T5 | 模型条目 `enabled: false`，会话偏好 `{ enabled: true, effort: "high" }`（旧数据） | 集成 | Chat 协议请求体是 `reasoning_effort: "none"`；Anthropic 协议是 `thinking: { type: "disabled" }` | 1 |
| T6 | 模型条目开启，会话偏好 `{ enabled: false }`（旧数据） | 集成 | 请求按模型默认强度发出，不关闭 | 1 |
| T7 | 通过 `PATCH /v1/sessions/:id/reasoning` 写入 `{ enabled: false, effort: "low" }` | 集成 | 会话只保存 `{ effort: "low" }`，`session.updated` 事件里也没有 `enabled` | 1 |
| T19 | 新会话的首条消息带 `reasoning: { enabled: false, effort: "low" }` | 集成 | 会话保存 `{ effort: "low" }`；运行按模型设置决定开关 | 1 |
| T20 | 升级前已入队的消息、自动唤醒（子代理完成、后台任务完成）、目标轮次、回退重提，各自带着旧的 `enabled: false` | 集成 | 运行时都按模型设置决定开关；入队时不弹「Reasoning preference reset」 | 1 |
| T21 | 复制或分叉一个存有 `{ enabled: false, effort: "high" }` 的会话 | 集成 | 新会话保存 `{ effort: "high" }` | 1 |
| T22 | 子代理显式选「Off」，主模型开启 | 集成 | 子代理请求按关闭发送（D4，确认归一化没有进入 `mergeReasoningIntent`） | 1 |
| T23 | 支持关闭的路由生成会话标题 | 集成 | 标题请求带关闭参数（Chat：`reasoning_effort: "none"`；Anthropic：`thinking: { type: "disabled" }`），标题照常生成 | 1 |
| T24 | 模型不支持关闭，但条目里残留 `enabled: false` | 单元 + 浏览器 | 设置页显示开关（D5），打开后请求恢复正常 | 2 |
| T8 | 模型条目 `{ enabled: false, effort: "xhigh" }` 后改回开启；另测一次 `xhigh` 已不在当前档位里的情况 | 单元 / 浏览器 | 前者强度恢复为 `xhigh`；后者丢掉 `effort`、按默认档位保存，不被校验拒绝。关闭时强度为「默认」，PATCH 体是 `{ enabled: false }` | 2 |
| T10 | `connectModel` 带 `reasoning: { enabled: false }`；再次 connect 不带该字段；经 REST `POST` 发送同样的字段 | 集成 | 第一次写入；第二次保留已有值；REST 不丢字段 | 1 |
| T11 | 设置页：能关闭的 effort 模型 | 浏览器 | 有「Thinking」开关；关闭后 Reasoning Effort 行消失；下拉里没有 Off | 2 |
| T12 | 设置页：一直思考的模型 / binary 模型 / 不支持思考的模型 / 能力未识别 | 单元 + 浏览器 | 分别是：只有强度；只有开关；都没有；只有 Reasoning Effort 行和状态文字 | 2 |
| T13 | 输入框：模型思考关闭；binary 模型 | 浏览器 | 两种情况下模型按钮旁都没有灰色强度，菜单里没有 Effort 子菜单 | 2 |
| T14 | 输入框：模型思考开启 | 浏览器 | Effort 子菜单只有档位、没有 Off；选择后会话保存 `{ effort }` | 2 |
| T15 | 在设置页切换开关后回到聊天 | 浏览器 | 输入框随之显示或隐藏强度，不用刷新页面 | 2 |
| T16 | TUI `/connect` 关闭思考 | 手工 + 单元 | 底栏只显示模型名；`/effort` 显示提示，不列档位 | 3 |
| T25 | TUI `/connect`：不碰 Thinking 字段，只改 Base URL 或模型名，切到一条新路由 | 单元 | 自动保存不发送 `reasoning`，旧路由的开关不会带到新路由；`contextModel` 失效后 Thinking 字段立刻隐藏，新路由保存并刷新后再按新能力显示，且不额外调用 `probeModelContextWindow` | 3 |
| T26 | TUI `/connect`：模型曾存 `{ enabled: false, effort: "stale" }`（`stale` 已不在当前 `efforts`），在 `/connect` 将 Thinking 从 Off 切回 On | 集成 + 单元 | `setActiveLLMConfig` 自动剥离失效 `effort` 并成功保存 `{ enabled: true }`，不报校验错误 | 1 |
| T27 | TUI 底栏：模型 `view.default.enabled === false`，同时会话保留旧偏好 `{ effort: "high" }`；以及 `binary` 模型 | 单元 | `footerEffort` 优先认模型关闭（返回空），`formatFooterRows` 只显示模型名、不带 ` · high`；`binary` 模型同样不显示强度 | 3 |
| T28 | Web 输入框：模型已关闭思考，在「Detect again 进行中（`status: "detecting"`）」与草稿会话下 | 单元 | `useReasoning` 结合 `entry?.reasoningDefault` 与 `view.default` 判定关闭，返回 `{ kind: "hidden" }`，不短暂闪出旧档位 | 2 |
| T29 | 模型条目 `enabled: false` 且配置了 `temperature`（`disabled-only` 模型），会话留有 `{ effort: "high" }` | 集成 | `compatibleReasoning` / `submitPromptInternal` 不因 temperature 约束误弹「Reasoning preference reset」，也不清掉会话 `effort` | 1 |
| T17 | TUI `/effort` 在思考开启时 | 单元 | 只列档位，没有 Off；`(saved)` 标记只按 `effort` 匹配，旧/归一化会话偏好 `{ effort: "high" }` 正确显示 `(saved)` | 3 |
| T18 | hansun-desktop 经 Magpie 接 Basalt，先点一次 Detect again | 真实后端 | 设置页出现开关；关闭后同一 prompt 的思考 token 为 0；打开并选 `high` 后有思考 token | 全部 |

---

## 4.3 集成边界

- **model.json ↔ 设置页 / `/connect`**：开关只改 `enabled`，不能丢掉 `effort` 和其他字段。
- **会话存储 ↔ 运行时合并**：归一化必须覆盖所有读写入口，漏掉一个就会让旧数据里的 `enabled` 重新生效。
- **SDK ↔ Web / TUI**：输入框和底栏从 `reasoning.default.enabled` 判断开关；`default` 缺失时按开启处理。
- **TUI `/connect` ↔ 自动保存**：只在用户改过 Thinking 字段时发送 `reasoning`。

---

## 4.4 回归清单

- 子代理设置行仍然有 "Off" 选项，选中后子代理请求按关闭发送（R11）。
- 会话标题照常生成；D1 之后，目录声明了关闭值的路由，标题请求会带关闭参数（T23）。
- 能力未识别时，输入框照常显示「inactive」提示，不发送强度。
- 切换模型时，不兼容的会话强度照常被清除并提示。
- Anthropic 的 `minimal` 清理提示（`unsupported-anthropic-effort-cleared`）照常工作。
- 内置路由（如 `gpt-5.2`、`claude-*-4-6`）的 `supportsDisabled` 不受 D1 影响。

---

## 4.5 验收标准

| 项 | 标准 | 如何验证 |
| :--- | :--- | :--- |
| 测试 | 相关包的单元、契约与集成测试全部通过，T1–T8、T10–T17、T19–T25 有对应测试或走查记录 | `pnpm test:unit`、`pnpm test:contract`、`pnpm test:integration` |
| 类型与构建 | 类型检查、lint、格式检查、构建通过 | `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` |
| Web 走查 | T11–T15 截图 | 内置浏览器 |
| TUI | T16、T17 截图或终端记录 | 手工 |
| 真实后端 | T18 记录思考 token 数 | hansun-desktop |
| 文档 | 设计文档与 OpenAPI 说明已同步 | 审阅 diff |

---

## 4.6 对抗性审查要点

| 攻击面 | 防御 | 残余风险 |
| :--- | :--- | :--- |
| 漏掉某个会话偏好的读写入口，旧数据里的 `enabled: false` 仍能关掉思考 | 运行边界 `submitPromptInternal` 兜底；T5–T7、T19–T21 覆盖写入、投影、提交与各类自动运行 | 以后新增的写入点需要记得接归一化 |
| 把归一化放进 `mergeReasoningIntent` 图省事，抹掉子代理的关闭 | D4 明确禁止；T22 | 无 |
| 共用表单函数被改，子代理的 Off 选项消失 | 04 回归清单第一项；实施时给子代理保留独立路径 | 无 |
| 目录同时声明了关闭值和 `reasoning: false` | `reasoning === false` 优先，走 `mode: none` 分支，现状如此 | 无 |
| 不支持关闭的模型残留 `enabled: false`，请求一直报错又没有入口修改 | D5 在这种情况下也显示开关；T24 | 无 |
| 开关关闭时用户还在输入框里看到旧的强度（状态缓存） | 设置保存后靠 `model.invalidated` 触发重读，T15 验证 | 无 |
