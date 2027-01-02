# 自动压缩窗口

2027-01-02 · 已在 `codex/context-improve-12` 实施并验收 · 基线 `335f20d3` · [验收记录](#验收记录)

## 已确定的行为

假设模型支持 1M tokens，用户希望用到约 270K 就整理历史。把 **Auto compact window** 设为 **300K** 即可。模型的 **Context window** 仍为 1M，输出上限不变。如果一次工具调用把输入从 260K 推到 320K，系统会在下次准备请求时检查是否需要压缩。超过 300K 本身不会导致拒绝发送。

每个模型条目独立保存设置。Web 和 Desktop 共用模型编辑页，控件放在 More options 中的 Context window 下方。

| 选项 | 何时出现 | 含义 |
| --- | --- | --- |
| Auto | 始终，默认选中 | 跟随当前生效的 Context window，窗口变化时自动跟随 |
| 300K | 已知模型窗口大于 300,000 | 固定为 300,000 tokens |
| 600K | 已知模型窗口大于 600,000 | 固定为 600,000 tokens |
| Custom | 始终 | 在原框内直接输入 token 数，右侧箭头仍可切换选项 |

从预设切到 Custom 时，输入框自动选中原数值，直接打字就能替换。重新打开已保存的自定义设置时，焦点保持不变。用键盘操作时，按 Tab 可从数字输入区移到下拉菜单。

Auto 沿用现有解析顺序。用户手填的模型窗口优先，其次是当前服务商路由的探测值，最后才是 1,000,000 的内置回退值。Auto 不按模型大小猜测推荐值。预设只提供 300K 和 600K。1K 表示 1,000。

| 当前模型窗口 | 可见选项 | Auto 的常规触发点 |
| --- | --- | ---: |
| 200K、256K、300K | Auto、Custom | 分别为 180K、230.4K、270K |
| 400K、600K | Auto、300K、Custom | 分别为 360K、540K |
| 1M | Auto、300K、600K、Custom | 900K |

## 触发规则与容量保护

用现有计量方式计算整次请求的输入量，包括系统提示、工具定义和可回放的历史。保留 [现有的 90% 比例](../../../../packages/ohbaby-agent/src/core/context/constants.ts#L1)，运行时仍读取已有的 `thresholds.summary`。下面是常规判断的伪代码。

```ts
const compactWindow = Math.min(contextLimit, autoCompactWindowTokens ?? contextLimit);
const shouldCompact = currentTokens / compactWindow >= thresholds.summary;
```

选择 600K 时从 540,000 起满足比例条件，Custom 填 450,000 时从 405,000 起满足。设置页把窗口大小乘以 90%，再向上取整，显示预计触发点。例如填 450,001 时，最早满足比例条件的整数是 405,001。

只调整与自动压缩比例相关的两处计算。候选摘要的生成、最近消息的切分、手动压缩和服务端溢出恢复继续走原流程。

1. [常规触发判断](../../../../packages/ohbaby-agent/src/core/context/compaction-policy.ts#L154) 使用 `compactWindow`。[容量保护](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L1602) 仍按模型窗口、输出预留和安全余量判断普通请求及摘要请求能否放下。两者都可能让压缩提前。
2. [压缩后回填用户原话](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L1772) 时，原有取最小值的公式中只有比例这一项改用 `compactWindow`。普通输入预算与摘要空间两项保留原值。计算结果没有剩余空间时不回填。手动和强制压缩也共用这一步，触发方式不变。

保留[当前用量显示](../../../../packages/ohbaby-agent/src/core/context/context-window-usage.ts#L37)的分母。例如 1M 模型在用到 270K 时显示 27%，此时已经达到 300K 压缩窗口的 90%。设置页在选项下方说明预计触发点和可能提前压缩的原因。

### 自定义窗口很小时会发生什么

假设 1M 模型的 Custom 填 40,000，常规触发点只有 36,000。现有[近期消息保留目标和摘要正文目标](../../../../packages/ohbaby-agent/src/core/context/compaction-policy.ts#L53)分别最高可达 20,000 和 16,384，再加上系统提示与工具定义，压缩后仍可能超过触发点。[重复压缩保护](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L1624)只在容量条件相同且两种计量值都没有增长时生效。新增消息后，下一步可能再次生成摘要。

首版保留现有压缩机制。在 Custom 输入框下提示“窗口过小可能导致频繁压缩”，不新增经验阈值或硬下限。验收时区分以下结果。

- 没有可压缩的旧消息且普通请求放得下时，允许跳过压缩。真实输入预算不足时仍执行容量保护。
- 摘要成功且缩短了请求，即使仍高于软触发点，也不在同一次准备中循环压缩。
- 摘要失败或压缩后未节省空间，沿用[现有执行失败处理](../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L230)。软限制不保证摘要失败后仍会发送原请求。

## 配置与生效时机

- 配置只增加 `autoCompactWindowTokens?: number`。新建时省略表示 Auto。更新时省略表示保留，传 `null` 表示删除覆盖值。已有模型无需迁移。预设与自定义都存数字，重新打开时按当前可见预设匹配，其他数字显示为 Custom。
- 只在手填或当前路由探测得到模型窗口时展示预设。探测不到时保留 Auto 和 Custom，明确标示回退值来源，避免把 1M 当作探测结果。
- Custom 选中后必须填写数字，留空不视为 Auto。前端在已知模型窗口时要求新填值小于它，等于时提示选 Auto。接口和读盘只校验正安全整数，实际执行一律取较小值。这样探测结果变化不会使已有配置失效。
- 例如已保存 600K，重新探测变为 256K。下拉框按 Custom 回显 600,000，同时提示当前按 256K 生效。仅修改模型名称等其他字段时不强迫用户重填。窗口恢复到 1M 时重新按 600K 执行。若主动选择 Auto 则删除原值。
- 新设置从下一次解析执行模型起生效，已启动的执行沿用自己的模型快照。单独配置模型的子代理读取自己的设置，继承模型的子代理沿用父执行快照。

## 改动范围

核心计算集中在触发判断和压缩后回填。其余改动负责保存设置、把值传给对应执行，以及在 Web 和 Desktop 中编辑。

| 位置 | 实现 |
| --- | --- |
| 模型配置与设置接口 | [model-document.ts](../../../../packages/ohbaby-agent/src/config/llm/model-document.ts) 负责条目类型、读盘校验，并在 `projectModelEntry` 中移除该字段，避免传给 LLM。[writer.ts](../../../../packages/ohbaby-agent/src/config/llm/writer.ts) 负责创建、更新、清空及设置回显。[SDK 设置类型](../../../../packages/ohbaby-sdk/src/contract/settings.ts)和 [OpenAPI](../../../../packages/ohbaby-server/src/app/openapi.ts) 同步增加字段。[全局设置路由](../../../../packages/ohbaby-server/src/protocols/web/routes/global-settings.ts) 复用 writer 的校验 |
| 设置界面 | [ModelEditor.tsx](../../../../apps/ohbaby-web/src/ui/settings/ModelEditor.tsx)、[model-form.ts](../../../../apps/ohbaby-web/src/ui/settings/model-form.ts)、[AutoCompactField.tsx](../../../../apps/ohbaby-web/src/ui/settings/AutoCompactField.tsx) 及翻译资源负责选项、表单校验、局部更新和提示。[模拟设置服务](../../../../apps/ohbaby-web/src/dev/mock-settings.ts#L376) 同步支持设置和清空 |
| 执行模型 | [ContextModel](../../../../packages/ohbaby-agent/src/core/run-model.ts) 携带可选值。[主执行和用量查看](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts)均从选中条目传入。[独立子代理解析](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/model-client-pool.ts)在读取配置快照时一起取值，由 [subagent-model.ts](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-model.ts) 传入 |
| 上下文管理 | [context-manager.ts](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L1518) 在每次准备请求时计算一次压缩窗口，传给触发判断并用于回填。模型容量、摘要输出与保留目标仍按原预算计算 |

[createRunModel](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/run-model.ts#L13) 按 client 和条目 ID 查找缓存，再比较压缩窗口值。值相同就复用，变化时替换该条目的缓存对象，旧执行继续持有原对象。无需为每个历史数字保留缓存，也无需重建提供方客户端。

同一作用域切换执行对象时，[forModel](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts#L349) 已经隔离旧的压缩记录，无需再修改重复压缩保护的键。代价是已有的用量校准也会重置，切换后的首次执行先按估算值判断，收到新用量后再校准。

[会话模型匹配](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L3744) 核对条目 ID 和 client，[执行结束后的用量刷新](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L5475) 在匹配时沿用本轮的模型快照。这样，即使用户在生成回复时修改了压缩窗口，用量也能计入最后一条回复。保留切换模型、回退历史与新执行覆盖旧执行时的保护。

不新增数据库表、服务端探测项、提供方请求参数或全局开关。暂不新增 TUI、`/connect` 或会话级设置入口，现有入口编辑同一模型时应保留已保存的值。

## 设计审查的取舍

Opus 5.6 和 Gemini 4 Neon 分别审查了初稿与基线源码。两者都认为主要工作在配置传递。核对代码后有两项取舍。

- **小窗口提示。** 采纳 Opus 提出的频繁压缩风险提示。没有实测依据支持特定分界值，首版在 Custom 下统一提示，保留自由输入。
- **用量校准。** 采纳 Gemini 提出的子代理传值、结束时刷新用量和分层校验建议。Gemini 还建议保留旧校准，Opus 建议沿用切换执行对象时的重置行为。首版选择重置，以免需要在新旧执行之间迁移部分状态，并额外区分迟到的用量反馈。若回归发现首次估算明显偏离实际，再评估单独保留校准的收益。

## 验收标准

1. 旧配置与显式恢复 Auto 的触发行为相同。切换模型、手填窗口、重新探测、探测失败和窗口缩小时验证生效值、提示与回显。
2. 1M 模型选 300K，无其他容量压力时，269,999 不触发，270,000 满足比例条件。验证 600K、Custom、从未压缩直接跨线，以及容量保护早于比例触发的情形。
3. 创建、编辑、清空、重载和仅改其他字段均符合约定。测试非法输入、300K 与 600K 两个等值边界、切换路由和旧客户端省略字段。
4. 同一个 client 只改压缩窗口，下一次执行采用新值，运行中的主、子代理不变。本次结束后，用量应包含最后一条回复。验证继承、独立模型、切回 Auto 和多个会话之间互不干扰。
5. 验证压缩后回填遵守新触发线。覆盖超大工具结果、最新完整消息无法切分、固定开销高于自定义窗口、手动压缩和溢出恢复。比较前后发送预算和实际请求结构，确认未把软窗口当成模型容量。

## 验收记录

2027-01-02 在 macOS 验收。首轮验收覆盖 `b0eb838e` 的产品代码，以及随后两次提交补充的集成测试。

| 检查 | 结果 |
| --- | --- |
| 构建与静态检查 | `pnpm build`、`pnpm typecheck` 和本次改动的源码格式检查通过。全仓 `pnpm lint` 为 0 错误、346 警告 |
| 全仓 Vitest | 12,871 通过，39 跳过，0 失败。包含 CLI 打包测试 |
| 最终专项回归 | 补充切回 Auto 的断言后，重新运行上下文、模型设置、主执行与子代理、服务端及 Web 相关测试。1,205 通过，2 项真实供应商测试未启用，0 失败 |
| Web 操作与视觉 | 在 Chrome 检查英文、简体中文和 390 像素窄屏。验证 300K、600K、Custom、恢复 Auto、保存重载、输入报错、窗口从 1M 缩至 256K 再恢复时的显示 |
| Desktop 操作与视觉 | Electron 加载编译后的界面。选 300K 后显示 270,000，保存并重新打开仍为 300K |

### 同一会话的端到端验证

在隔离目录启动编译后的 CLI 和 Web，用本地模拟的 OpenAI 兼容服务提供 1M 模型信息、长回复和固定摘要。通过浏览器操作设置页和聊天页，检查服务收到的请求。

1. 用 Auto 连续对话两轮。第二轮保留长历史，没有摘要请求。
2. 在设置中改为 Custom 40,000，回到原会话继续发送。下一轮先生成一次摘要，再携带摘要继续回复。界面显示估算用量从 57,719 降到 12,730 tokens。
3. 普通请求的输出上限保持 8,192。服务未收到 `autoCompactWindowTokens` 字段。

长回复由测试服务合成，用于跨过触发线。这项检查验证请求顺序、参数和界面行为，未评估真实模型的摘要质量或计费。

### 审查与补测

Opus 5.6 负责前端实现。另开独立会话请 Opus 5.6 和 Gemini 4 Neon 审查完整改动，两者都建议补测运行中编辑窗口。[集成测试](../../../../packages/ohbaby-agent/src/adapters/session-model-usage.integration.test.ts#L21) 验证本轮结束后仍计入长回复，下一轮按 40K 触发摘要。用量再次超过 36K 时切回 Auto，第三轮直接发送。两者复审测试后均建议通过，无阻塞项。

### 自定义输入与下拉菜单合并后的复验

Chrome 桌面和 390 像素窄屏均只显示一个框。点击右侧箭头可以打开原生菜单，选择 Custom 后可以直接输入。验证了选中并替换预设值、用 Tab 切换焦点、输入报错、保存后重新打开和恢复 Auto。Electron 中输入 450,000 后显示触发点 405,000，重开后保留数值。Web 构建、类型检查、设置与多语言相关的 218 项测试通过。
