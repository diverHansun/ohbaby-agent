# 4. 测试与验收标准

## 4.1 测试范围

| 类型 | 覆盖什么 |
| --- | --- |
| 单元测试 | `extractContextWindowTokens` 和 `probeContextWindow` 对 `max_model_len` 的处理，以及字段优先级 |
| Web 集成测试 | 设置页提示在各种条件下的显示和隐藏 |
| 真实端点手工验证 | oMLX 识别出上下文；LM Studio 显示提示；Magpie 和云端端点结果不变 |

不新增 e2e 测试。改动面很小，单测加集成测试再加一次手工验证就够了。

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 | 对应 02 |
| --- | --- | --- | --- | --- |
| T1 | 目录条目只有 `max_model_len: 262144` | 单测 | 识别为 262,144 | 改动 1 |
| T2 | 条目同时有 `context_length: 128000` 和 `max_model_len: 262144` | 单测 | 识别为 128,000，前面的字段优先 | 改动 1 |
| T3 | `max_model_len` 是 0、负数或非数字字符串 | 单测 | 不识别，返回 warning。数字字符串（如 `"262144"`）能识别，和其他字段的现有行为一致 | 改动 1 |
| T4 | 已有用例（如 `max_tokens` 不算上下文） | 单测 | 全部通过，不修改断言 | 改动 1 |
| W1 | 已保存条目，没手填，没识别值，不在识别中，没有失败原因 | Web 集成 | 显示提示 | 改动 2 |
| W2 | 同 W1，但用户手填了上下文 | Web 集成 | 不显示 | 改动 2 |
| W3 | 已保存条目有识别值 | Web 集成 | 不显示，占位符为 `(detected)` | 改动 2 |
| W4 | 正在识别中 | Web 集成 | 不显示 | 改动 2 |
| W5 | 识别失败，原因是认证失败或限流 | Web 集成 | 不显示新提示，只显示已有的 `contextNote` | 改动 2 |
| W6 | 新增模型，或编辑时改了 provider、model、baseUrl、协议 | Web 集成 | 不显示 | 改动 2 |
| W7 | 服务重启后，`contextDiscovery` 只有 `{ status: "unknown" }` | Web 集成 | 显示提示 | 改动 2 |
| W8 | 识别失败，原因是 `model-not-found`（目录里没有这个模型 id） | Web 集成 | 显示提示 | 改动 2 |

## 4.3 集成边界

- **后端到前端**：前端只读 `contextEvidence` 里已有的 `detectedContextWindowTokens` 和 `contextDiscovery`，不新增 SDK 字段。如果实施时发现必须新增字段，要回到规划阶段重新讨论。
- **探测到存储**：识别值通过已有的 `writeModelEntryMetadata` 写入，不改写入路径。

## 4.4 回归清单

| 项 | 怎么验 |
| --- | --- |
| Magpie 的云端模型上下文不变 | 在设置页打开一个 Magpie 云端条目（如 `auto/claude-opus-5-5`），点 Detect again，占位符仍显示目录里的值 |
| 云端端点上下文不变 | 打开一个 Zenmux 或 OpenAI 条目，点 Detect again，结果和改动前一致 |
| 推理档位识别不变 | 上面两个条目的 Reasoning Effort 选项和改动前一致 |
| 手填优先 | 手填过上下文的条目（如 Magpie 的 `omlx/Qwen3.8-27B-Uncensored-MLX`，手填 320,000）仍然用手填值，不显示提示 |
| 已有测试 | `pnpm run test` 全部通过 |

## 4.5 验收标准

| 项 | 标准 | 如何验证 |
| --- | --- | --- |
| 单测 | T1–T4 通过 | `pnpm run test:unit` |
| Web 集成测试 | W1–W8 通过 | 开发时用 `pnpm vitest run apps/ohbaby-web/src/ui/settings/`；发布前跑 `pnpm run test:integration`（全仓库，较慢） |
| 静态检查 | 无新增告警和类型错误 | `pnpm run lint`、`pnpm run typecheck` |
| oMLX 实测 | 直连 oMLX 的条目点 Detect again 后，占位符显示 `262,144 (detected)`，不显示提示 | Web 设置页，oMLX 加载 Qwen3.8-27B-Uncensored-MLX |
| LM Studio 实测 | 新建 LM Studio 条目保存后再打开，展开 More options，Context window 下方显示提示 | Web 设置页，LM Studio 加载同一模型 |
| 回归 | 4.4 全部项通过 | 手工 |
| 待核实项 | 记录 LM Studio 超出已加载上下文时是报错还是截断 | 用小上下文（如 4K）加载后发长输入，记录结果写进 05，不作为通过条件 |

本机测试注意：48 GiB 内存同一时间只在一个引擎里加载 27B 模型，上下文控制在 32K 以内。

## 4.6 对抗性审查要点

| 攻击面 | 防御 | 残余风险 |
| --- | --- | --- |
| 某个现有端点的条目里同时有错误的 `max_model_len` 和正确的前 7 个字段之一 | 字段按顺序取，`max_model_len` 在最后 | 无 |
| 某个现有端点只有 `max_model_len`，而且值偏小 | Magpie 和测试清单里的云端端点都带前面的字段，不会走到这里 | 未知的第三方网关可能受影响，用户可以手填覆盖 |
| 提示在不该出现时出现，比如 key 错了却提示"手填上下文" | 条件 5 排除了有失败原因的情况；W5 专门覆盖；`model-not-found` 时显示提示是预期行为，W8 覆盖 | 无 |
| 用户看不到提示 | 提示在默认折叠的 More options 里，这是已确认的取舍 | 不展开 More options 的用户看不到 |
| 服务重启后提示的语义不准（原因丢失） | W7 覆盖。重启后只能确定"没有识别值"，提示仍然成立 | 无 |
