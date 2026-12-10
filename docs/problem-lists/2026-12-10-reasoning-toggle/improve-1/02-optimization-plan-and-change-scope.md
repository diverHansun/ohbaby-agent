# 2. 优化方案与改动面

> 本文是交给实施会话的契约。规划会话不据此写代码。行号是 `main@f4de7c02` 的快照，定位以符号为准。

---

## 2.1 方案总览

思考开关只有一个主人：模型条目里的 `reasoning.enabled`。设置页（Web）和 `/connect`（TUI）负责改它；输入框和 `/effort` 只读它，决定显不显示强度。会话层只保存强度。

```
                模型条目 model.json
                reasoning { enabled, effort }
                 ▲                    │
   设置页开关 ───┘                    │ 合并（会话只能覆盖 effort）
   /connect 开关                      ▼
                         会话偏好 { effort } ──► mergeReasoningIntent ──► 协议适配器
                              ▲                                          （已有：none / disabled 等）
   输入框 Effort 菜单 ─────────┘
   /effort 面板
```

协议适配层（`toChatReasoningWire` 等）、`mergeReasoningIntent` 和主动探测都不改。

---

## 2.2 设计决策表

| 编号 | 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| D1 | 目录里的关闭值 | 被选中的那份档位列表（`reasoning_levels` 或 `supported_reasoning_levels`）里出现 `none`/`off`/`disabled`（去空格、不分大小写），就设 `supportsDisabled: true`；否则保持现有规则（沿用同一 wire 的上一次证据） | 对应 R12。目录声明的正向档位本来就直接信任，关闭值保持一致 | 发一次针对关闭的主动探测：多一次请求，而且 HTTP 200 只能证明参数被接收 | 后端声明了关闭却不生效时会误判；会话标题请求会开始关闭思考（见 2.6） |
| D2 | 开关状态的存放与写法 | 只存在模型条目的 `reasoning.enabled`。设置页的 `PATCH` 会整体替换 `entry.reasoning`（`writer.ts:302-303`），所以 Web 每次都发送完整的 `{ enabled, effort }`：关闭时写 `{ enabled: false, effort }`，强度为「默认」时写 `{ enabled: false }`；打开时写 `{ enabled: true, effort }`，若保存的 `effort` 已不在当前 `efforts` 里就丢掉它，否则保存会被 `validateEntryReasoning` 拒绝 | 对应 R1、R9；关闭时记住档位，重新打开时恢复 | 新增独立字段（如 `thinking: boolean`）：要动 model.json 格式 | 无 |
| D3 | 会话层只存强度 | 一个归一化函数，丢掉 `enabled`、只留 `effort`。接在两道边界上：**会话存储边界**（凡是写入或投影 `session.reasoning` 的地方）和**运行边界**（`submitPromptInternal`，所有运行路径都经过它）。见 2.3 Stage 1 的入口清单 | 对应 R9。旧数据读出时自动变成「跟随模型设置」，不需要数据迁移 | 只改 PATCH 接口：首条消息、排队消息、自动唤醒等入口会漏掉；写迁移脚本：多一份一次性代码 | 第三方客户端发来的 `enabled` 会被静默忽略，需写进 OpenAPI 说明 |
| D4 | 归一化放在哪一层 | 只放在 `ui-inprocess` 适配层的会话路径上。**不能**放进 `mergeReasoningIntent`、`lifecycle` 或 `run-manager`（`manager.ts:131、389、525`），也不能接到子代理的设置与生效路径：`ui-inprocess/subagent-model.ts`、`config/llm/subagent-reasoning.ts`、`writer.ts` 的 `selectSubagentModel`、`model-document.ts` 的 `normalizeSubagentModel` | 子代理的显式选择以 `ReasoningIntent` 形式下发，需要保留 `enabled: false`（R11）；继承父会话的子代理拿到的是已合并的意图 | 放进 `mergeReasoningIntent`：一处改完，但会抹掉子代理的关闭 | 无 |
| D5 | 开关何时显示 | 能力的 `mode` 已知（与 `thinkingOptions` 一致：重新探测时沿用已知结果，不因 `detecting` 消失）、`mode !== "none"`，并且满足以下任一条件：`supportsDisabled === true`；或模型条目里残留 `enabled: false`（给用户一个打开的入口）。`mode === "effort"` 时，开关打开或没有开关才显示强度 | 对应 R8。残留 `enabled: false` 的情况：后端 `resolveRequestReasoning` 遇到不支持关闭的模型会直接报错（`reasoning.ts:372-374`），会话又不能再覆盖开关，必须让用户在设置页能改回来 | 后端静默忽略残留值：要改 `ohbaby-llm` 的报错语义 | 极少数模型会出现一个只能打开的开关 |
| D6 | 输入框怎么判断「思考关闭」 | 统一用 `{ ...view.default, ...entry?.reasoningDefault }.enabled === false`（已有会话、草稿会话及「Detect again 进行中」均覆盖；当 `entry` 缺失时回落到 `view.default?.enabled === false`）。SDK 不新增字段 | `GET /v1/model` 在 `status === "identified"` 时会把模型偏好合进 `reasoning.default`（`ui-inprocess.ts:3637-3643`），但在 `detecting` 期间与草稿会话下 `view.default` 不含 `entry.reasoningDefault`，合并后再判可一次覆盖三种状态 | 给 `UiCurrentModelConfig` 加 `reasoningDefault`：重复；只判 `view.default?.enabled === false`：草稿与探测中会漏判 | 无 |
| D7 | binary 模型的输入框 | binary 模型（只有开和关）在输入框不显示任何思考控件；`/effort` 给出提示 | D3 之后，输入框里唯一的 "on" 选项写入的 `{ enabled: true }` 会被丢掉，留着它没有意义 | — | 无 |
| D8 | 设置页的开关样式 | 复用 Memory 设置页的 `ohb-switch`（`role="switch"`） | 已有组件，风格统一 | 新做一个开关 | 无 |
| D9 | TUI 怎么改模型开关 | `/connect` 面板新增「Thinking」字段（On/Off）。后端已支持：`ApplyActiveModelConfigInput.reasoning` 存在（`apply-active-model-config.ts:60`），`setActiveLLMConfig` 按 `{ ...entry.reasoning, ...input.reasoning }` 合并（`writer.ts:690-692`），且当 `input.reasoning.enabled === true && input.reasoning.effort === undefined` 时若旧 `entry.reasoning.effort` 已不在当前能力支持列表内，必须自动剥离旧 `effort`（避免 `/connect` 里无 effort 字段可清导致无法重新开启）。只需打通 `UiConnectModelInput.reasoning?: UiReasoningConfig`（不接受 `null`）和 REST 白名单 `modelConnectInputFromBody`（`ohbaby-server/src/protocols/web/request-helpers.ts:235-275`）。面板只在用户改过 Thinking 字段时才发送它；字段是否显示，直接复用现有 `contextModel?.reasoning`（`connect-panel.tsx:376-384`，仅当 `currentModel` 与草稿路由一致时非空，改路由时自动隐藏并在保存后经 `model.invalidated` 刷新），**不新接** `probeModelContextWindow` 探测流（避免引入额外状态机或误触发 `forceActiveProbe: true`） | TUI 唯一的模型设置入口（R10）；复用 `contextModel` 零额外网络请求、零状态机膨胀；自动剥离失效 `effort` 与 Web 侧 D2 一致 | 给 TUI 加一套设置客户端：改动大；在 `/connect` 内新接 `probeModelContextWindow` 轮询：过度设计且会误触发主动探测 | `/connect` 修改的是激活（默认）模型，见 2.6 |

---

## 2.3 分阶段实施

三个 Stage 属于同一轮，按顺序交付。Stage 1 完成后，Web 和 TUI 可以并行。

### Stage 1：后端

- **D1 目录识别**（`packages/ohbaby-agent/src/config/llm/context-window-probe.ts`）：`catalogEfforts` 额外返回「列表里是否出现关闭值」，`catalogReasoning` 据此设置 `supportsDisabled`。只有关闭值、没有正向档位的列表仍不被选中。同步改掉 `ProbeContextWindowInput.previousReasoning` 上已经不成立的注释（L29：「A list of strengths provides no new Off evidence」）。
- **D3 归一化**：新增一个函数（建议放在 `packages/ohbaby-agent/src/adapters/ui-inprocess/` 下），接入以下入口。实施时以「搜索所有读写 `session.reasoning` 的位置」为准，下表是规划时找到的：

| 边界 | 入口 | 位置（`ui-inprocess.ts`，除非另注） |
| :--- | :--- | :--- |
| 运行 | `submitPromptInternal` 中取 `submitOptions.reasoning ?? session.reasoning` 处，先归一化再做 `compatibleReasoning` | L5343-5359 |
| 会话写入 | `updateSessionReasoningInternal` | L3736 |
| 会话写入 | 首条消息时把 `submitOptions.reasoning` 写进会话 | L2270-2290 |
| 会话写入 | 入队快照：`filterReasoningPreference` 之前先归一化，避免误报「Reasoning preference reset」 | L2400-2416 |
| 会话写入 | `updateSessionModelInternal` | L3802-3818 |
| 会话写入 | 复制、分叉会话时拷贝的偏好 | `packages/ohbaby-agent/src/services/session/copy-history.ts:260、321` |
| 会话投影 | 发给前端的 `UiSession.reasoning`（快照与 `session.updated` 事件） | `ui-inprocess/session-controller.ts` 的 `sessionMetadataToUiSession`；`packages/ohbaby-agent/src/adapters/ui-state/persistent-store.ts:383` |
| 会话读取 | `sessionReasoningPreference` | L3652 |
| 经运行边界兜底 | 已入队的旧消息（L1674）、自动唤醒 `prepareAutomaticSession`（L1714-1757，经 `subagent-wakeup.ts:232`、`background-task-wakeup.ts:273`）、目标轮次（L2053）、回退重提（L4842） | 都会进入 `submitPromptInternal` |

  REST（`sessions.ts:274`、`prompts.ts:106`）、JSON-RPC（`rpc-route.ts`）、`ui-persistent.ts:610` 最终都调用上述函数，不需要单独处理。CLI 没有非交互的思考参数。
- **会话 effort 兼容校验不误伤关闭思考/temperature 模型**：`compatibleReasoning`（`ui-inprocess.ts:3683-3696`）和 `updateSessionReasoningInternal`（`ui-inprocess.ts:3743-3747`）校验会话的 `{ effort }` 时，不能覆盖掉模型自身的 `config.reasoning` 导致把已关闭思考且配置了 `temperature`（`disabled-only`）的模型误判为不兼容、误弹「Reasoning preference reset」并清掉会话档位；仅校验 `effort` 与当前能力的兼容性（如模型支持 `effort` 模式且该档位有效）。
- **OpenAPI**（`packages/ohbaby-server/src/app/openapi.ts`）：在会话 reasoning 路由与提交接口的说明里写明「`enabled` 会被忽略，开关以模型设置为准」；`UiConnectModelInput` 的 schema 加 `reasoning`。
- **D9 连接参数**：`packages/ohbaby-sdk/src/contract/connect-model.ts` 的 `UiConnectModelInput` 加 `reasoning?`；`request-helpers.ts` 的 `modelConnectInputFromBody` 放行该字段；connect 把它传给已有的 `ApplyActiveModelConfigInput.reasoning`；`packages/ohbaby-agent/src/config/llm/writer.ts` 的 `setActiveLLMConfig` 在 `input.reasoning?.enabled === true && input.reasoning.effort === undefined` 时若合并进来的旧 `entry.reasoning.effort` 已不兼容则自动剥离。

**完成定义**：Magpie 形态的目录（`["none","low","high","xhigh"]`）重新检测后识别出 `supportsDisabled: true`；会话里存着 `enabled` 的旧数据，运行时按模型设置发请求，前端收到的会话偏好里没有 `enabled`；子代理选「Off」仍然关闭思考。

### Stage 2：Web

- **设置页**（`apps/ohbaby-web/src/ui/settings/ModelEditor.tsx`、`model-form.ts`）：`ReasoningEffortRow` 拆成两行。
  - 「Thinking」开关行：按 D5 显示，按 D2 写入。
  - 「Reasoning Effort」下拉行：选项是「默认」加各档位，不再有 "Off"。开关关闭时整行隐藏。
  - Detect again 和探测中的转圈放在第一个可见的思考行上；`mode` 未知时只显示现在的 Reasoning Effort 行及其状态文字，不显示开关。
  - `thinkingOptions`、`reasoningValue`、`reasoningFrom` 去掉 "off" 分支。子代理那一行（`SubagentModelRow.tsx`）也用这几个函数，它本轮保持现状（R11），所以要给它暂时保留带 "Off" 的版本（例如显式传参）。[子代理思考配置](../../2026-12-10-subagent-reasoning-config/README.md)实施时会改用本议题的开关组件，届时删掉这个临时版本。
- **输入框**（`apps/ohbaby-web/src/ui/composer/useReasoning.ts`、`ModelMenu.tsx`）：
  - 按 D6 判定思考关闭时返回 `{ kind: "hidden" }`，模型按钮上的灰色强度和 Effort 子菜单都不显示；binary 模型同样隐藏（D7）。
  - 选项里去掉 "off"，`levelLabel` 去掉 `off` 分支，选中档位时只写 `{ effort }`。
- **设计文档同步**：`docs/ohbaby-web/redesign-2026-10/05-components.md`、`03-ui-layout-and-style.md` 中关于思考强度的描述。

**完成定义**：设置页按 D5 显示开关和强度；关闭后输入框看不到强度，打开后恢复上次的档位；Effort 菜单里没有 Off。

### Stage 3：TUI

- **`/connect`**（`packages/ohbaby-cli/src/tui/components/dialog/connect-panel.tsx`）：按 D9 新增「Thinking」字段，直接复用 `contextModel?.reasoning` 判断显示与当前状态。
- **`/effort`**（`effort-panel.tsx`）：去掉 "Off"。思考关闭（`view.default?.enabled === false`）或 binary 模型时不列档位，提示「Thinking is off for this model.」；当前会话用的就是激活模型时，追加「Turn it on in /connect.」。选中档位时只写 `{ effort }`（`app.tsx:1598-1612` 同步调整）；`(saved)` 高亮只按 `current?.effort === choice.reasoning.effort` 比对，不再比 `enabled`。
- **底栏**（`footer.ts` 的 `footerEffort` 与 `formatFooterRows`）：必须**先**检查 `view.default?.enabled === false`（以及 `view.mode === "binary"` 按 D7 隐藏）返回 `undefined`，再检查会话 `preference`（避免旧会话 `{ effort: "high" }` 抢在模型关闭前显示）；`formatFooterRows` 在 `effort` 为空时只显示模型名，省略 ` · ` 分隔符。

**完成定义**：在 `/connect` 关掉思考后，底栏只显示模型名，`/effort` 给出提示；打开后恢复。

---

## 2.4 按包/目录的改动面

| 包/目录 | 修改 | 说明 |
| :--- | :--- | :--- |
| `packages/ohbaby-agent/src/config/llm/` | `context-window-probe.ts` | D1 |
| `packages/ohbaby-agent/src/adapters/` | `ui-inprocess.ts`、`ui-inprocess/session-controller.ts`、`ui-state/persistent-store.ts`，新的归一化函数 | D3 |
| `packages/ohbaby-agent/src/services/session/` | `copy-history.ts` | D3 |
| `packages/ohbaby-sdk/src/contract/` | `connect-model.ts` | D9 |
| `packages/ohbaby-server/src/` | `app/openapi.ts`、`protocols/web/request-helpers.ts` | D3 说明、D9 |
| `apps/ohbaby-web/src/ui/settings/` | `ModelEditor.tsx`、`model-form.ts`；`SubagentModelRow.tsx` 仅为保持原行为做适配 | D2、D5、D8 |
| `apps/ohbaby-web/src/ui/composer/` | `useReasoning.ts`、`ModelMenu.tsx` | D6、D7 |
| `packages/ohbaby-cli/src/tui/` | `connect-panel.tsx`、`effort-panel.tsx`、`footer.ts`、`app.tsx` | D9、Stage 3 |
| `docs/ohbaby-web/redesign-2026-10/` | `05-components.md`、`03-ui-layout-and-style.md` | 设计文档同步 |

`packages/ohbaby-llm` 不需要改动。

---

## 2.5 协议、迁移与兼容

- **model.json**：格式不变。已有的 `reasoning: { enabled: false }` 条目在设置页直接显示为开关关闭。
- **会话数据**：不做迁移。读出和投影时经 D3 归一化：`{ enabled: false, effort: "high" }` 变成 `{ effort: "high" }`；只有 `{ enabled: false }` 的变成「无偏好」。
- **已检测的模型条目**：D1 只在重新检测时生效（后台刷新、Detect again、`/connect`、选择模型）。升级后不会立刻出现开关，在 04 T18 中先点一次 Detect again。
- **SDK**：`UiReasoningConfig` 类型不变；`UiConnectModelInput.reasoning` 是新增的可选字段，旧客户端不受影响。
- **HTTP / JSON-RPC**：`PATCH /v1/sessions/:id/reasoning` 和提交接口仍接受 `enabled`，但会忽略它。这是行为变化，需写进 OpenAPI 说明和发版说明。
- **子代理**：`selectSubagentModel` 及子代理的思考偏好不经过 D3（D4），保持原样（R11）。

---

## 2.6 风险与回滚

| 风险 | 可能性 | 应对 |
| :--- | :--- | :--- |
| 某个网关在目录里列了 `none` 却不支持关闭，用户关闭后请求报错 | 低 | 报错照常显示；用户在设置页打开开关即可。回滚 D1 只需删掉新增的判断 |
| D1 让会话标题请求开始关闭思考：`purpose: "session-title"` 在 `supportsDisabled` 为 true 时强制关闭（`reasoning.ts:347-351`），Magpie 这类路由会开始发 `reasoning_effort: "none"` 或 `thinking: { type: "disabled" }` | 高（确定发生） | 这是期望的效果（标题本来就不需要思考）；04 回归清单验证标题照常生成 |
| D3 漏掉某个入口，旧数据里的 `enabled` 仍能生效 | 中 | 运行边界在 `submitPromptInternal` 兜底；04 T5–T7、T19–T21 覆盖 |
| 旧会话原本靠会话层的「关闭」省 token，升级后变回思考 | 中 | 这是 R9 的预期行为；发版说明提醒「思考开关已移到模型设置」 |
| `SubagentModelRow` 共用的表单函数被改坏，子代理丢失 Off 选项 | 中 | Stage 2 显式保留子代理的旧行为，04 回归清单第一项 |
| TUI 的 `/connect` 修改的是激活（默认）模型，会话若用的是别的模型，在 TUI 里改不了它的开关 | 中 | 已知限制：`/effort` 只在会话用激活模型时提示去 `/connect`；其他情况去 Web 设置页修改 |

整体回滚：三个 Stage 分开提交，可按 Stage 回退。

---

## 2.7 与 00 的对齐检查

| 00 条目 | 落点 |
| :--- | :--- |
| R1 开关在设置页 | D2、D5、Stage 2 设置页 |
| R2 输入框只显示强度 | D6、D7、Stage 2 输入框、Stage 3 `/effort` 与底栏 |
| R3 探测流程不变 | D1 不新增探测请求 |
| R4 关闭的含义 | D1、现有协议适配 |
| R5 档位名原样发送 | 不改适配层，档位名原样传递 |
| R6 不做单一后端适配 | 全部规则按字段通用含义实现 |
| R7 Magpie | 不在本议题 |
| R8 开关何时出现 | D5 |
| R9 会话只存强度 | D3、D4 |
| R10 TUI 开关在 `/connect` | D9、Stage 3 |
| R11 子代理不改 | D4、2.5 子代理、Stage 2 的 `SubagentModelRow` 说明 |
| R12 目录关闭值 | D1 |

界面继续显示档位的英文原名（`low`、`medium` 等），不翻译（R5）。

---

## 2.8 不在本轮

- 子代理的思考开关与强度：见 [2026-12-10 子代理思考配置](../../2026-12-10-subagent-reasoning-config/README.md)。
- Magpie 侧的任何改动。
- 主动探测的别名合并（例如直连 Basalt 时 `minimal`、`medium` 也被识别成独立档位）：只看 HTTP 状态码区分不出别名，暂不处理。
- TUI 修改非激活模型的思考开关。
