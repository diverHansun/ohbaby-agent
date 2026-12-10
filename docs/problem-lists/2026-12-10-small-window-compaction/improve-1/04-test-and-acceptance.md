# 测试与验收（improve-1：小窗口下的压缩）

> 方案见 [02](./02-optimization-plan-and-change-scope.md)。`CM` 指 `packages/ohbaby-agent/src/core/context/context-manager.ts`。

---

## 4.1 测试范围

| 类型 | 覆盖 |
| :--- | :--- |
| 单元 | `compactionBudget` 的各项计算与边界；`summaryRequest` 的输出额度；提示词数字 |
| 集成（压缩层） | 触发、尾段、Mode A 顺序、引文预算、报错分类 |
| 集成（多轮） | 用真实 `createInProcessUiBackendClient`、默认主代理和假 provider 跑多轮对话，覆盖 16K、32K、48K、64K、128K，思考开和关 |
| 真实后端 | hansun-desktop 上的 Basalt |

多轮集成测试可以参考原型：原型代码在 worktree `.claude/worktrees/agent-ab571bf98a131e55f`（未提交），脚手架在临时目录 `/private/tmp/claude-501/s/312005773403/scratchpad/proto/sweep.test.ts`（可能已被清理）。正式测试落到 `tests/integration/core/context/` 下。假摘要的长度要接近真实（取正文目标的 70% 左右），否则会得出错误结论（01 问题 3）。

---

## 4.2 关键场景与用例

### Stage 1

| ID | 场景 | 类型 | 验证点 |
| :--- | :--- | :--- | :--- |
| T1 | `compactionBudget`：W = 32K / 48K / 64K / 128K，F = 12.3K，O 取默认值，思考关和开 | 单元 | A、q、正文目标、尾段、S 与 02 §2.2 的数值示例一致；128K 下正文目标 16,384、尾段 20,000 |
| T2 | F_fixed 超过普通输入预算，且会话里已有更早的历史（如中途换到 16K 模型，或 32K 下加载 MCP 工具后 F_fixed = 23K） | 单元 + 集成 | `compactionBudget` 不出现负数；压缩在调用模型前就以 W3 的报错失败，不进入 Mode A、Mode B |
| T3 | 固定思考预算：O = 32,000，B = 8,192 | 单元 | S = 24,576，正文目标 ≤ S − B = 16,384 |
| T4 | 固定思考预算：O = 16,384，B = 16,000 | 单元 | S − B = 384 < 1,024，`compactionBudget` 返回失败原因；压缩明确失败，不发请求，不悄悄降低 B |
| T5 | 131K 窗口，用户手填最大输出 4,096，思考关和开 | 集成 | 摘要请求的 `maxTokens` ≤ 4,096，不再发出 16,384（01 问题 4） |
| T6 | 提示词数字 | 单元 | `buildCompressionPrompt` 写的是本次正文目标，不再写死 16384；`compression-prompt.test.ts` 的断言相应修改 |
| T7 | 16K 窗口，默认配置，发 "hi" | 集成 | 请求不发到 provider；报错为「上下文太小」的新文案，含窗口、F、O 的实际数字；结束原因 `context_overflow`，不可重试 |
| T8 | 32K 窗口，F_fixed 放得下，但最新一组（一次读 11K 的文件）放不下；另一例是用户一次粘贴 15K 的内容 | 集成 | 两例都不报「上下文太小」，沿用原有报错，不拆最新组 |
| T9 | 用户最终看到的报错 | 集成 | 从真实发送入口确认 T7 的文案没有被 `Current-run input batch exceeds…` 抢先报出 |
| T10 | 32K / 48K / 64K 多轮，每轮约 2.5K 回复，40 轮，思考关和开 | 集成（多轮） | 全部跑完不失败；`omittedPartIds` 始终为空（正常负载零遗漏）；记录压缩次数与压缩前后占用 |
| T11 | 32K 连续两次压缩，引文填满上限 | 集成（多轮） | 一次压缩成功后，紧接的下一步若新增内容小于提前量，不再触发压缩，也不调用模型 |
| T12 | 48K、64K 的压缩频率 | 集成（多轮） | 在 T10 的负载下，平均每次压缩间隔不少于 3 轮（astra 实测 48K 开思考约 3.6 轮；64K 尚无实测，实施时先测，达不到就在 05 说明并回到规划复查） |
| T13 | 128K 多轮，默认配置，思考关和开 | 集成（多轮） | 触发点按 W10 推迟（不开思考约在普通输入 93K、开思考约 77.5K），记录压缩次数和压缩前后占用；正文目标 16,384、尾段 20,000 不变；另加一次「临近触发时来一个 20K 的工具结果」，记录 `omittedPartIds` |
| T14 | 一次大工具结果越过提前量 | 集成 | 可以删掉未经摘要的最旧组（现有 Mode A 行为），原件仍在库；记录 `omittedPartIds`，不算失败 |
| T15 | 旧会话里已存 20K 引文，换到 32K 窗口 | 集成 | Mode A 先在摘要请求副本上释放引文，再考虑删原始组；存储不变 |
| T16 | 引文预算 | 集成 | 压缩后回填的引文不超过 `min(20000, floor(A/8), 剩余)`；起始用户消息优先保留 |
| T17 | gpt-6.1-sol 官方路由 | 单元 | `run-model.unit.test.ts` 不再产出 `summaryOutputLimit`；摘要请求不再扩到 65,536 |

| T24 | 131K 窗口，用户手填 O = 4,096，不开思考，假摘要写满 S | 集成 | 正文目标 = S = 4,096；模型写超时以截断判失败，不提交，原历史不变 |
| T25 | 32K 下估算偏低（provider 实际计数比估算多 10%） | 集成 | provider 报溢出后走强制恢复，能压缩成功或明确失败，不出现空转 |
| T26 | 32K 下回复因长度截断（`length`），走窗口续写 | 集成 | 续写步骤按强制压缩处理，结果与 T10 一致 |
| T27 | 32K 下手动压缩，附带较长的自定义压缩说明（如 3K） | 集成 | 说明计入摘要请求；放不下时 Mode A 删最旧组或明确失败，不超出窗口 |
| T28 | 32K 窗口下的子代理 | 集成 | 子代理会话的压缩同样按本议题规则，能跑完多轮 |
| T29 | 假摘要写满正文目标的 100% | 集成（多轮） | 压缩后仍放得下；放不下时报 `Compacted request exceeds…`，原历史不变 |

### Stage 2

| ID | 场景 | 类型 | 验证点 |
| :--- | :--- | :--- | :--- |
| T18 | 删 Mode B 重切尾段之前的门槛 | 集成 | 临时关掉重切尾段，现有可恢复场景（`compaction-plan.integration.test.ts` 约 L684-730、L851-905；`file-ops-compaction.integration.test.ts` 约 L466-524）仍能成功；跑不通就保留重切尾段，记入 05 |
| T19 | 文件列表放不下 | 集成 | 整块省略文件列表，保留结构化 `fileOps` 和省略标记，重开会话后可恢复 |
| T20 | 长图片路径占满正文 | 集成 | 宿主文字只按实际切点算一次；正文含宿主文字不超过 16,384 |
| T21 | Stage 2 前后对照 | 集成（多轮） | T10、T13 的结果与 Stage 1 一致 |

### 真实后端

| ID | 场景 | 验证点 |
| :--- | :--- | :--- |
| T22 | hansun-desktop，Basalt 16K 直连，默认配置，发第一条消息 | 看到 T7 的新报错 |
| T23 | Basalt 调到 32K 或以上（能调时） | 长对话至少压缩两次，能继续正常对话；记录压缩次数 |

---

## 4.3 预期要改的现有测试

原型（只改了 Stage 1 的大部分规则）下有 30 个失败，多数是旧数值断言，按新规则修改：

- `tests/integration/core/context/summary-request.integration.test.ts`：思考档 32,768 的输出预留（3 个）、固定预算 65,536（改为 T3、T4 的规则）、80,000 剩余空间扩到 32,768、扩额溢出退回（2 个，随 1.9 删除）、90% 前提前压缩、提前触发边界、摘要发送边界、「本地超大摘要被拒」（L190-200，小窗口压缩失败不再是正确行为）。
- `tests/integration/core/context/compaction-plan.integration.test.ts`：只裁旧组（6 个）、用普通输出预留收缩尾段（6 个）、文件操作占满正文、占用下限与窗口变化（2 个，含 L1361-1384 的 20K 窗口失败断言）。
- `packages/ohbaby-agent/src/core/context/file-ops-compaction.integration.test.ts`：只提交正文、Mode B 重切后修订文件快照。
- `tests/unit/core/context/manager.unit.test.ts`：「复用请求计量」的估算次数（多算一次 F，或改为复用已有计量）。
- `packages/ohbaby-agent/src/adapters/ui-runtime/run-model.unit.test.ts`：`summaryOutputLimit` 路由矩阵。
- `tests/fixtures/model-fixtures.ts:102-115`：夹具里的 `summaryOutputLimit`。
- `packages/ohbaby-agent/src/core/context/compression-prompt.test.ts:24`：`/16384.*ceiling/`。

修改原则：断言改成新规则下的正确行为，不为凑通过放宽断言；占用下限、inflated、Mode A 的行为断言保持。

---

## 4.4 验收标准

| 项 | 标准 |
| :--- | :--- |
| 命令 | `pnpm test:unit`、`pnpm test:contract`、`pnpm test:integration`、`pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` 全部通过 |
| Stage 1 | T1–T17、T24–T29 通过；05 记录 T10、T13 各窗口的压缩次数、触发点与压缩前后占用 |
| Stage 2 | T18–T21 通过；T18 未通过时保留重切尾段并在 05 说明 |
| 真实后端 | T22 有记录；T23 在 Basalt 能调到 32K 时补做 |
| 规范 | 02 §2.5 的三份规范已同步，`architecture.md` 不再有「尾段固定 20,000」「扩展到 65,536」 |

---

## 4.5 对抗性审查要点

- 摘要输出是否在任何路径上超过普通请求的最大输出（含重试、溢出恢复）？
- F 是否只算一次、是否和完整请求用同一口径？并发压缩时预算是否串用？
- 「上下文太小」是否只在 F_fixed 放不下时出现，有没有把大输入误报成窗口太小？是否在调用模型前就报出？
- 删除 gpt-6.1-sol 扩展后，是否还有代码读取 `summaryOutputLimit`？
- 小窗口里是否出现「刚压完又压」的空转？
