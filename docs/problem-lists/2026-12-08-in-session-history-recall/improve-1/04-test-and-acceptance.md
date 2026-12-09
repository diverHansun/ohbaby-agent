# 4. 测试与验收标准

> 对应 [02](./02-optimization-plan-and-change-scope.md) 的三个 Stage。测试统一在仓库根目录用 `pnpm exec vitest run <文件路径>` 执行。路径除注明外，均相对 `packages/ohbaby-agent/src/`。

---

## 4.1 测试范围

| 类型 | 覆盖什么 |
| :--- | :--- |
| 单元测试 | 消息投影、检索语法（切词、转义、长短词分流）、片段截取、单条消息渲染 |
| 集成测试（真实 SQLite） | 范围判定、计数、补建、检索、翻页、删除清理。常规数据用真实的压缩流程生成，不手工伪造 `time.compacted`；正常压缩不会产生「只部分被压缩」的消息，这种边界用底层的 `commitCompaction(expectedParts)` 构造 |
| 调度器集成测试 | 工具注册、主代理与子代理的可见性、门槛、64 KiB 落盘 |
| 真实模型端到端 | 长会话多次压缩后，模型是否在该用的时候用、不该用的时候不用 |
| server 集成测试 | 开关读写接口、`settings.changed` 广播 |

---

## 4.2 关键场景

| ID | 场景 | 类型 | 验证点 | Stage |
| :--- | :--- | :--- | :--- | :--- |
| T1 | 范围判定 | 集成 | 用真实压缩流程压缩两次：<br>• 旧摘要可读、可搜；<br>• 最新摘要和保留尾部不可读、不可搜；<br>• 只部分被压缩的消息整条不出现（用 `commitCompaction(expectedParts)` 构造）；<br>• 已撤回的消息、子代理 scope 的消息、side chat 边界消息、纯提醒消息都不出现；<br>• 技能调用的用户消息显示含技能名的原话，带图消息不出现宿主生成的图片说明 | 1 |
| T2 | 计数 | 集成 | 压缩 1 次时 `countCompactions` 为 1，压缩 2 次时为 2；用存储层的 `markMessagesRewound` 撤回一份摘要后计数相应减少（UI 层的 `readRewindCut` 会拒绝跨摘要撤回，所以不走 UI 路径）；子代理的压缩不计入 | 1 |
| T3 | 检索 | 集成 | • 中文长词（如「记忆丢失」）、双字中文（如「压缩」，走 `history_doc` LIKE）、`Manager.rev`，以及含 `"`、`%`、`_` 的词都能正确命中或正确不命中；<br>• 多个关键词按 AND 匹配（超过 8 个关键词返回说明）；<br>• 多词 AND 返回 0 条时，返回各词在本会话的命中次数提示；<br>• 走 LIKE 的混合查询 `压缩 Manager.rev`：第一个词命中 assistant 正文、第二个词命中同一条消息的工具参数时，算作命中；<br>• 用户、assistant、工具参数、旧摘要四列都能命中，摘要命中标为 `summary #N`；命中含失败工具的消息时附带紧凑错误折叠行；<br>• 工具输出、reasoning、`history` 自己的调用参数都搜不到；<br>• 分数相同时，较新的排在前面 | 1 |
| T4 | 补建与性能 | 集成 | • 首次 search 补齐所有缺的消息；第二次 search 不再写入；<br>• 两个 search 并发执行时，每条消息在 `history_doc` / `history_fts` 里只有一行；<br>• 中途取消后，下一次 search 接着补；<br>• **耗时**（目标值，以实测为准）：库里先放若干其他会话的已索引数据，再造一个约 2 万个 part、压缩过 5 次的会话。这个会话首次 search（含补建）在 3 秒内完成，之后每次 search 与 read 的 P95 低于 100 ms | 1 |
| T5a | 翻页（数据层） | 集成 | • `around` 包含锚点，`before` 和 `after` 不含锚点；<br>• `older` / `newer` 只在对应方向还有消息时出现，头部返回准确的位置标尺（`messages a-b of N`）与压缩次数；<br>• 不传锚点时，`around` / `before` 读最后 N 条（tail），`after` 读最早 N 条（head），均按正序展示；<br>• 中间夹着纯提醒消息时，页长仍为请求的条数，没有空页或短页；<br>• 锚点无效、已撤回或还在上下文里时，返回一句说明 | 1 |
| T5b | 翻页（渲染） | 单元 | • 工具调用和旧摘要折成一行；`bash` 非零退出（`status=completed` + `execution.outcome=error`）正确显示 `→ error: exit N · ...`；抛错调用正确解析 JSON 信封取 `error.message` 首行；残留 `pending`/`running` 映射为 `interrupted`；带 `outputFile` 时标 `[saved]`；<br>• 非 `full` 模式单条正文超 2,000 码点时截断并标 `… [+N chars, full=true]`；`full=true` 时完整展开；<br>• `history` 自己的调用在展开时也只占一行；只含 `history` 调用的消息可读，显示为一行 | 2 |
| T6 | 生命周期与索引完整性 | 集成 | • 删除会话（含会话树删除）及单删消息（`removeMessage`）后，`history_doc` 与 `history_fts` 均无残留行，且 `INSERT INTO history_fts(history_fts) VALUES('integrity-check')` 通过；<br>• fork 出的会话按自己的数据补建，搜不到原会话 fork 点之后的内容；<br>• 归档再恢复后，可以直接搜索 | 1 |
| T7 | 挂载与可见性 | 调度器集成 | • 开关关闭时，所有 agent 的工具列表里都没有 `history`；<br>• 开关打开时，build 和 plan 都有；<br>• 子代理没有，强行调用也被拒绝；<br>• 固定 agent、配置和 MCP 状态，在普通步骤（非最后一步）比较压缩 0 次、1 次、2 次时的请求：`history` 的名称、描述、schema 和在工具列表中的位置完全相同 | 2 |
| T8 | 门槛与输出 | 调度器集成 | • 压缩 0 次、1 次时，两个 action 都只返回门槛说明，不写索引；<br>• 满 2 次后正常工作；<br>• 返回内容以 `<session_history>` 和固定说明开头，内容里伪造的 `</session_history>` 被转义；<br>• 超过 64 KiB 的页面由 `guardToolOutput` 落盘，锚点仍在预览里；<br>• `full=true` 展开一条已落盘的工具结果时，显示原有的落盘路径；<br>• 一条正文很短、但 `metadata.outputFile` 有记录的 shell 结果，展开时补上一行落盘通知；<br>• 门槛说明、无命中、无效锚点只返回一行纯文本，不带 `<session_history>` 包装 | 2 |
| T9 | 真实模型端到端 | 手工 | 按 `tests/models-4-tests.md` 中的真实端点，跑一个会被压缩 3 次以上的长会话：<br>• 问一个只有压缩前才有的细节：精确的报错原文只存在于工具输出里，而执行的命令或文件名是可以搜到的。观察模型能否先 search 定位到那次调用，再用 `read(full=true)` 拿到报错原文；<br>• 问一个摘要里已经有的问题，模型不调用 `history`；<br>• 模型回查后没有大段复述查到的内容；<br>• 记录整个会话里 `history` 的调用次数，供以后调整描述用 | 2 |
| T10 | 开关配置与版本 | 单元（扩展 `config/llm/__tests__/settings-version.unit.test.ts`） | • 缺文件、`{}` 都读出 `false`；损坏 JSON 或含未知字段时 runtime 读取容错返回 `false`（不抛错阻塞工作区）；<br>• 改全局 `tools/history.json` 只改变 `history` 这一个域的版本；<br>• 项目目录下的同名文件不生效 | 3 |
| T11 | 读写接口 | server 集成（扩展 `ohbaby-server/src/app/settings-global.integration.test.ts`） | • 真实 daemon 上 GET → PUT true → GET → PUT false，核对响应和落盘内容；<br>• 已加载的实例收到 `domains: ["history"]`；<br>• 非法请求体（`{}`、`"true"`、多余字段）返回 400，文件不变，也不广播 | 3 |
| T12 | 下一次新请求生效 | adapter 集成（扩展 `adapters/settings-refresh.integration.test.ts`） | • 同一个主会话里连续三次新请求，工具列表依次为「无 `history`」「有」「无」；<br>• 其中一次直接改文件、不发广播，证明 TUI 不依赖 Web 的广播；<br>• 正在运行的 run 在开关改动后，工具列表保持不变 | 3 |

---

## 4.3 集成边界

- **压缩流程 → history**：`history` 只读 `time.compacted` 标记和摘要 part，不调用压缩模块的任何函数。T1 必须用真实的压缩流程生成数据。
- **history → 数据库写事务**：补建走 `runWriteTransaction`，与正常对话的写入共用同一个队列。T4 的并发和耗时用例覆盖这一点。
- **history → 输出落盘**：返回内容只经过 `guardToolOutput` 这一层。T8 覆盖。

---

## 4.4 回归清单

- 压缩、摘要、上下文组装的现有测试全部通过（`core/context/`）。
- 用户侧全局会话搜索的现有测试全部通过（`services/session/global-query.integration.test.ts`）。新加的 FTS 表不影响它。
- 会话删除、归档、fork、side chat 的现有测试全部通过。
- 前缀缓存契约测试通过（`core/context/prompt-cache-wire.contract.test.ts`）。
- 开关关闭时，工具列表与改动前完全一致。
- runtime 准入的现有测试全部通过，包括「只改其他域时，后台 shell 仍可在旧 runtime 上放行」（`adapters/ui-inprocess/runtime-admission.unit.test.ts`）。

---

## 4.5 验收标准（发布门）

| 项 | 标准 | 如何验证 |
| :--- | :--- | :--- |
| 功能 | T1–T4、T5a、T5b、T6–T8、T10–T12 全部通过 | `pnpm exec vitest run` 对应的测试文件，核对用例数不为 0 |
| 性能 | T4 的耗时指标达标 | T4 用例 |
| 回归 | 4.4 全部通过 | 全量 `pnpm exec vitest run` |
| 缓存 | 开关打开后，`history` 的名称、描述、schema 和位置在会话内不随压缩次数变化 | T7 + 前缀缓存契约测试 |
| 真实模型 | T9 中「该用时会用、不该用时不用、不复述」三条都成立 | 手工记录，写入 `05-implementation-acceptance.md` |

---

## 4.6 对抗性审查要点

| 攻击面 | 防御 | 残余风险 |
| :--- | :--- | :--- |
| 「已被压缩出去」判定不一致：search 搜到的消息 read 读不到，或者反过来 | 三处共用同一个 `compactedScope` 条件 | 无 |
| 读到还在上下文里的内容，造成重复 | 消息级判定要求所有 part 都已被压缩；最新摘要的 part 未被压缩，自然排除 | 只部分被压缩的消息暂时搜不到，可以接受 |
| 旧的用户指令被当成新指令执行 | 固定说明、`<session_history>` 包装、标签转义；工具描述要求以最新用户消息为准 | 模型仍可能误读，用 T9 观察 |
| 跨会话或跨 scope 泄漏 | `sessionId` 只来自执行上下文，模型无法传入；SQL 固定 `context_scope_id IS NULL`；LIKE 分支也限定在本会话的索引行 | 无 |
| 首次补建拖慢正常对话的写入 | 每批 100 条，每批一个短事务，可以中断 | 极长会话的首次 search 仍会慢一些，T4 给出上限 |
