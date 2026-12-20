# 01 · 现状与证据

基线为 `a570b4e3`。下列 Agent 路径相对 `packages/ohbaby-agent/src/`。本节记录现有实现及对照实验。

## 1.1 用户看到的数字

用户想知道窗口还容得下多少内容，以及谁占得多。现有 Web 图例支持七类，其中摘要和子代理交互按需出现，普通会话常见五行。`Conversation` 包含工具结果和部分系统注入。大文件读取后，用户容易把增长误解为普通对话变长。

另一个问题出在更新时间。发送前已有估值，模型直到请求结束才返回实际输入量。用户刚看完的回复也要等写入后才知道哪些部分会在下一步回放。仅展示发送前的快照会漏掉这两次变化。

## 1.2 职责与架构

| 位置 | 当前行为 | 影响 |
| --- | --- | --- |
| `core/context/context-manager.ts` 的 `measureUsage`、`updateCalibrationFactor` | 整份请求的粗估值乘以平滑系数。实测与粗估之比限在 0.5～3，每次更新各取新旧一半 | 刚拿到实测值，旧误差仍会影响同一输入。零值也能进入平滑 |
| `core/context/token-estimation.ts` 的 `estimatePreparedRequestHeuristic`、`estimateContextOccupancyComposition` | 总量读准备好的请求，分项还会重新序列化和分组估计 | 两边的包装、取整和校准不同。一次实测输入 18,967，面板估值 20,497，分项合计 22,875 |
| `core/context/compaction-policy.ts` 和 `context-manager.ts` | 普通请求、固定开销、摘要请求、候选历史与裁剪预算都涉及同一个系数 | 仅改普通请求公式会让压缩前后失去可比性 |
| `services/llm-model/modelProfiles.ts` 和 `core/context/context-window-usage.ts` | 输入预算扣除输出预留和安全余量。窗口比率用完整窗口做分母 | SDK 目前未把这两项预留传给面板。预算占比与窗口占比不同 |

## 1.3 数据模型和真实消息

`core/context/serializer.ts` 的 `serializeForLlm` 将多种内部来源投影成模型可接收的消息。摘要、用户原话和运行时通知可能都使用 `user` 角色。一条助手消息也可能同时有正文、推理状态、工具调用及多个工具结果。角色不足以决定分类。

只读抽取 1,829 条记录，观察到系统提醒、技能正文、后台结果、子代理状态和结果、摘要、用户补充输入、工具调用、原生状态等。历史里保存的内容可能已被压缩、过滤或替换，数据库行数和文本长度无法直接给出当前占用。

`core/context/types.ts` 和 `packages/ohbaby-sdk/src/contract/context-window.ts` 各有一份七项结构。前端 `apps/ohbaby-web/src/ui/shared/ContextUsage.tsx` 用固定标签和配色显示。新增字段还要经过显式挑选字段的事件适配与命令读取路径。

## 1.4 从发送到面板

1. `core/lifecycle/lifecycle.ts` 准备当前步骤，取得请求、估值和分项。最后一步可能移除工具并追加临时指令。
2. `runtime/run-manager/worker.ts` 经 `adapters/ui-runtime/stream-bridge-run-event-source.ts` 和 `run-stream-adapter.ts` 传递准备事件。窗口快照进入会话投影。
3. 归一化后的 `finalEvent.tokenUsage.inputTokens` 回到 Context，更新下一次计算使用的系数。此时尚无一条保证在最终消息落库后重算面板的路径。
4. `adapters/ui-inprocess.ts` 会在已有快照时直接返回。`adapters/ui-runtime/composition.ts` 的 `getContextUsage` 可静态组装，但普通缓存命中会绕过它。Web 弹层与 `/status` 共用详情组件，更新时点同时影响两处。

## 1.5 真实请求对照

本轮通过 ZenMux 跑了 7 组隔离会话。DeepSeek V4.1 Flash、GPT-5.6 Luna、Claude Sonnet 5 分别覆盖 Chat Completions、Responses、Anthropic。各跑短工具结果与中文 JSON，另用 DeepSeek 跑长历史和手动压缩。共 45 次 HTTP 请求，30 次主步骤。剔除每组首次请求、重开后的首次请求和压缩后的首次请求，余下 15 对连续输入。这 15 对的粗估值均为净增长，不能据此推断净减少时的精度。

对同一批请求做离线反算。误差取预测与当次实测输入之差的绝对值，再除以当次实测。现行值取发送前面板快照。两种新算法只读取前次实测。

| 方法 | 绝对百分比误差中位数 | 平均绝对百分比误差 | 最大绝对百分比误差 |
| --- | ---: | ---: | ---: |
| 现有平滑比例 | 5.83% | 6.98% | 16.01% |
| 前次实测加净变化 | **0.20%** | 2.44% | 15.54% |
| 前次实测比例乘当前全文估值 | 0.27% | **1.73%** | **11.51%** |

短工具结果下，增量法平均误差 0.30%，最近比例法 0.32%。中文 JSON 下分别为 5.04% 和 3.90%。增量法能保留前次实测，对小幅变化尤其直观。大段新增内容的估算仍有偏差，现有样本不足以断言哪种方法普遍更准。

另从 54 个主会话筛出 413 对同一运行、同模型、输入 ID 相同、含工具结果的相邻成功步骤。以新增回放消息近似净变化，误差中位数 0.28%，P90 为 2.79%。其中新增估值至少 2,000 的 112 对，P90 达 9.86%。该筛选排除了部分媒体、已压缩内容和动态选工具的情形，缺少每次请求的完整粗估值，不能用来比较两种算法。详见 [可复算样本和后续测试](04-test-and-acceptance.md)。

## 1.6 性能、隔离和失效

文本计数器按字符粗估，媒体按每项 1,024 起估。协议包装、推理状态及媒体计价会放大误差。`adapters/ui-runtime/run-model.ts` 按 client 和 entryId 复用 RunModel，`adapters/ui-inprocess/model-client-pool.ts` 也缓存客户端。同进程连续对话可沿用现有作用域。切换模型、回退或释放作用域后，旧请求仍可能晚到。

## 1.7 现有保障和缺口

`tests/unit/core/context/manager.unit.test.ts` 已约束系数和作用域，`tests/unit/core/lifecycle/lifecycle.unit.test.ts` 覆盖反馈，`tests/integration/core/context/compaction-plan.integration.test.ts` 覆盖压缩路径。现有断言对九类互斥、最终回复刷新、迟到反馈和新旧客户端组合覆盖不足。模块文档与实现的差异见 [Context 现状](../../../core/context/improve-11/01-current-state.md)。
