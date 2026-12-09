# 1. 问题基线与当前实施状态

> 时间口径：分析基线为 `main@215f842c`（2026-12-08）。路径除注明外，均相对 `packages/ohbaby-agent/src/`。
> 本文只描述现状和问题，方案见 [02](./02-optimization-plan-and-change-scope.md)。已确认的决定编号（C1–C28）见 [00](./00-discussion.md)。

---

## 1.1 问题陈述

1. **agent 看不到自己被压缩掉的工作。** 压缩后，模型手里只剩 6 节摘要、`<earlier_user_messages>`、`<read-files>` / `<modified-files>` 和 scratch 清单。早先的具体决定、报错原文、执行过的命令、派给子代理的任务原文，都只剩摘要里的概括。
2. **摘要前言的要求做不到。** `core/context/compression-prompt.ts:55` 的 `CONTEXT_SUMMARY_PREAMBLE` 写着「细节与摘要冲突时以原始消息为准」，但压缩之后，模型没有任何途径拿到原始消息。
3. **多次压缩后，信息损失会叠加。** 第 2 次压缩时，上一份摘要会被合并进新摘要，等于「摘要的摘要」，早期细节成片丢失。
4. **数据其实都在，只是没有出口。** 被压缩的 part 只打了标记，原文仍然保存在 SQLite 里（见 1.3.1）。缺的是一个按需、分层、只读的取回途径。

---

## 1.2 已确认的分界

| 项 | 结论（来源） |
| :--- | :--- |
| 使用者 | 只有主代理；子代理不挂载，也不搜子代理的内容（C8、C9） |
| 检索范围 | 本会话主代理中已被压缩出上下文的部分（C5、C7） |
| 检索内容 | 用户文本、assistant 文本、工具名和参数、更早的压缩摘要；不含工具输出、推理块、最新一份摘要（C6、C19） |
| 开放方式 | 默认关闭；开启后从会话开始就固定挂载，压缩满 2 次后才放行（C3、C10、C11） |
| 前端 | 不在本文档范围，另立文档（00 §3.1） |

---

## 1.3 现状

### 1.3.1 压缩后的数据去向

- 压缩时，被移出上下文的 part 会在 `time.compacted` 上打时间戳（`core/context/context-manager.ts:276`）。原 part 不删除。
- 组装上下文时，`isActivePart`（`core/context/filters.ts:4`）过滤掉已打标记的 part。消息只有在所有 part 都被过滤后，才会从上下文里消失（`getActiveHistory`，`core/context/context-manager.ts:243`）。
- 压缩事务由 `commitCompaction`（`core/message/database-store.ts:653`）提交：在同一个事务里插入新摘要，并给旧 part 打标记。旧摘要的 part 也在此时一起被标记。
- 保留尾部的消息可能早于新摘要；摘要模型因容量不足没读到的 part，也可能已被标记。所以，**按摘要时间切分，判断不出哪些消息已被压缩出去**，只能看 part 上的标记。
- 摘要由 text part 的 `metadata.kind === "context-summary"` 识别（`isContextSummaryPart`，`core/message/origin.ts:79`）。主代理消息的 `context_scope_id` 为 `NULL`。
- 代码里没有「压缩次数」字段，但每次压缩都会留下一条摘要消息，可以按消息计数。

### 1.3.2 现有的用户侧会话搜索

- `services/session/global-query.ts` 为 Web 端的全局会话搜索提供 LIKE 查询。它包含关键词切分 `splitSearchKeywords`、LIKE 转义 `likePattern` 和片段函数 `buildSearchSnippet`。
- 用户消息的文本不能直接取 `part.text`：技能调用的 text part 只存参数，完整输入在 `metadata.displayText`；带图消息的文本可能附带宿主生成的图片说明。`core/context/user-trail.ts:27` 的 `userPartText`（未导出）已经处理了这些情况。
- `services/session/search-visibility.ts` 定义了可见性规则：
  - `SEARCH_MESSAGE`：排除已撤回消息、子代理 scope、摘要消息，以及非 user-steer 的宿主输入；
  - `SEARCH_PART`：排除 synthetic 文本和提醒类 part；
  - `NOT_RETRIED`：排除被重试替代的失败消息。
- **不能整段照搬给 `history` 用**：`SEARCH_MESSAGE` 明确排除摘要，`SEARCH_PART` 排除 synthetic 文本，而压缩摘要正是 synthetic 文本；但 C19 要求旧摘要可搜。scope、rewind、`NOT_RETRIED` 这几条可以复用。
- side chat 的边界消息按消息 id 前缀识别：`core/context/user-trail.ts:53` 用 `info.id.startsWith(SIDE_CHAT_BOUNDARY_MESSAGE_PREFIX)` 跳过它，前缀值为 `message_-side_`（`core/message/origin.ts:3`）。`history` 需要同样处理；在 SQL 里比较时要注意 `_` 是 LIKE 的通配符。
- 仓库里目前没有任何 FTS5 表。

### 1.3.3 工具注册与 agent 可见性

- 内置工具统一在 `createBuiltinTools`（`tools/builtin.ts:41`）里创建。goal、subagent 这类可选工具按选项条件追加。
- `isToolAvailableToAgent`（`core/tool-scheduler/registry.ts:45`）同时决定「列给模型的工具」和「实际能执行的工具」。`SUBAGENT_DISABLED_TOOLS`（`core/tool-scheduler/constants.ts:37`）目前只有 `agent`，可以把 `history` 加进去。
- **内置的 plan agent 是主代理，但有显式的 `tools.include` 白名单**（`agents/builtin/plan.ts`），新工具不会自动出现在 plan 模式里。
- 工具执行时，从 `ToolExecutionContext` 拿到 `sessionId`（`core/tool-scheduler/types.ts`），不需要模型传身份参数。
- 每一步请求前，都会重新解析工具列表（`core/lifecycle/lifecycle.ts:660` 的 `resolvedStepTools`）。MCP 工具可能在会话中途加入；到达 `maxSteps` 的最后一步时，会传空的工具列表。`history` 只要求自己的名称、描述、schema 和位置在会话内保持不变，不影响这些既有行为。

### 1.3.4 配置

- 工具级配置有先例：`config/tools/shell/index.ts` 从 `~/.ohbaby/tools/shell.json` 读取 shell 配置，缺文件时使用默认值。`history` 的开关可以照这个写法。
- 改设置不用重启，有现成机制：
  - `settingsConfigVersion`（`config/llm/config-coordination.ts:94`）按配置域（`SettingsDomain`，目前有 model、env、search、mcp、agents、skills）给对应文件算 hash。
  - 每次新的对话请求准入时，`InProcessRuntimeController`（`adapters/ui-inprocess/runtime-controller.ts:96`）比较版本。除 model 外，任何域变了都会在空闲时重建 runtime。runtime 由整个工作区共用，有任务在跑时发出 “Waiting to apply settings” 提示，新请求排队，等任务结束再重建（`:113-127`）。例外是后台 shell：占着 runtime 的只有后台 shell，或后台 shell 加上运行中的 run、工具、后台子代理时，新请求先在旧 runtime 上放行（`:99-112`）。
  - daemon 下的 Web 会话和独立 TUI 都走这套准入。直接改文件也会被下一次准入发现，不依赖 Web 的变更广播。
- Web 设置有现成的读写样板：`GET/PUT /v1/settings/search`（`ohbaby-server/src/protocols/web/routes/global-settings.ts:196`），写完调用 `ctx.notify(["search"])` 广播 `settings.changed`；SDK 事件的域是字面量联合（`ohbaby-sdk/src/contract/events.ts:232`），Web 端按域刷新缓存（`apps/ohbaby-web/src/runtime/settings-layer.ts` 的 `DOMAIN_KINDS`）。

### 1.3.5 数据库与写事务

- 迁移是 `services/database/migrations.ts` 里的有序列表，当前最后一条是 `034_prompt_images`。迁移和版本登记在同一个事务里完成。
- 写操作走 `runWriteTransaction`（`services/database/index.ts:360`）：FIFO 排队、`BEGIN IMMEDIATE`、同步回调，并受写预算约束（`services/database/write-budget.ts`）。一个很大的同步回调可能超时回滚，所以大批量写入要分批。
- 外键开启（`services/database/index.ts:127`）；`session → message → part` 是级联删除。FTS 虚表不能挂外键，不会跟着级联删除。
- 本机实测（Node v24.20.0，SQLite 3.53.4）：
  - FTS5 `trigram` 可用，能命中中文长词、驼峰和带点的代码片段，大小写不敏感；
  - 少于 3 个字的词命中 0 条；
  - 级联删除会触发子表（message）上的 `AFTER DELETE` 触发器。

### 1.3.6 工具输出的上限与展示

- `guardToolOutput`（`core/tool-scheduler/output-guard.ts:22`）会对超过 `TOOL_OUTPUT_MAX_BYTES`（64 KiB）的输出做预览和落盘，把文件写到本会话的 `tool-results/`。
- 早先工具结果的模型可读文本由 `toolResultContent`（`core/context/serializer.ts:320`，未导出）生成，覆盖完成、错误、中止等各种状态。已落盘的结果在 `state.metadata.outputFile` 上有记录，并有现成的通知文案（`core/context/tool-metadata-projection.ts`）。输出很短的 shell 命令也可能带 `outputFile`，但正文里没有落盘通知，因为 `formatToolResultContentForModel` 对未超限的正文会提前返回。
- 2026-12-05 议题的 improve-1 已经放开本会话 `tool-results/` 的免审批只读，模型可以直接用 `read` 打开旧的落盘文件。

### 1.3.7 fork、rewind、删除、归档

- **fork 和 side chat**：`copySessionHistory`（`services/session/copy-history.ts:252`）给新会话分配新的消息和 part id。新会话的数据在自己的表行里，第一次 search 时按自己的数据补建索引即可。
- **rewind**：消息被撤回后带 `rewound_at`。现有 UI 拒绝撤回到最新摘要之前（`adapters/ui-inprocess/session-rewind.ts:81` 的 `readRewindCut`）。
- **删除**：会话删除有多条路径（`services/session/archive.ts:199` 的 `deleteTree`、session store 的直接删除和暂存删除），最终都会删除 session 行。`core/message/manager.ts` 的 `removeMessages` 只在删除会话时调用（`services/session/manager.ts:314`），之后会话行也会被删；真正单独删除一条消息的只有 `removeMessage`。
- **归档**：只改会话状态，消息保留。

### 1.3.8 测试现状

- 用户侧搜索有集成测试（`services/session/global-query.integration.test.ts`）。
- 压缩与摘要有大量单测和集成测试（`core/context/*.test.ts`）。
- 工具输出落盘有集成测试（`tools/tool-output-persistence.integration.test.ts`），可以作为 `history` 测试的入口参考。
- 「被压缩出去的历史能否被取回」目前没有任何测试，因为还没有这个能力。

---

## 1.4 跨模块一致性

| 关注点 | 现状 | 风险 |
| :--- | :--- | :--- |
| 「被压缩出去」的判定 | 只有 `isActivePart` 这个 part 级判断，没有消息级判定 | 如果各处各自实现，search、read、锚点校验可能对同一条消息给出不同结论 |
| 摘要识别 | 上下文组装用 `isContextSummaryPart`，用户搜索用 SQL 里的 `metadata.kind` | `history` 要在 SQL 里识别摘要，应与前者口径一致 |
| 可见性规则 | 用户搜索有一套，上下文组装有另一套 | `history` 只复用其中能对上的部分（scope、rewind、重试），摘要单独处理 |

---

## 1.5 改动影响面（现状视角）

| 区域 | 为什么会动到 |
| :--- | :--- |
| `tools/` | 新增 `history` 工具，并在 `builtin.ts` 里按开关注册 |
| `core/context/serializer.ts`、`user-trail.ts` | 只导出 `toolResultContent` 和 `userPartText`，不改行为 |
| `services/session/` | 新增历史范围判定、索引补建和查询 |
| `services/database/migrations.ts` | 新增 FTS 表和清理触发器；`database.integration.test.ts` 精确断言了迁移列表，需同步更新 |
| `config/tools/` | 新增开关配置及其读写函数 |
| `config/llm/config-coordination.ts` | 新增配置域 `history`，让开关改动能触发 runtime 重建 |
| `ohbaby-sdk`、`ohbaby-server` | 开关的读写接口和类型，供 Web 的 Memory 设置页使用 |
| `core/tool-scheduler/constants.ts`、`agents/builtin/plan.ts` | 子代理禁用；plan agent 白名单 |
| `adapters/ui-runtime/composition.ts` | 读取开关，传给 `createBuiltinTools` |

不需要改动行为：压缩流程、摘要内容、系统提示、上下文组装、提醒机制（C25）。

---

## 1.6 SWE 原则审视摘要

- **复杂度在哪里**：本质复杂度在于「哪些消息算已被压缩出去」和「中文检索」。前者只能看 part 标记，不能按时间切；后者需要 trigram 加短词兜底。其余都应尽量复用现有代码。
- **不可逆点**：新增一张 FTS 表是数据库迁移，属于小范围的不可逆改动。用迁移版本号控制重建，以后改分词器或列时，再加一条迁移删表重建即可，代价可控。
- **该避免的偶然复杂度**：
  - 不挂消息写入触发器。被压缩出去的数据不再变，搜索时补建就够了，不用跟踪流式写入。
  - 不建水位表、进度表、`history_position` 序号表。消息 id 就是稳定的锚点。
  - 不为每条删除路径分别写清理代码。一个级联可触发的删除触发器就能覆盖全部路径。
  - 不做限流、脱敏、页脚（C13、C25、C27）。
- **耦合方向**：`tools/history.ts` 只依赖 `services/session/history.ts` 暴露的函数，查询逻辑集中在一处，以后换成跨会话检索时只改这一处（C7）。

---

## 1.7 与既有文档的关系

| 文档 | 关系 |
| :--- | :--- |
| [2026-12-05 议题 overview §3（A1–A6）](../../2026-12-05-session-memory-and-recall/overview-direction-and-decisions.md) | 被本议题取代，只作参考。不采纳的部分：`history_position` 序号表、`history_dirty` 表、CJK 逐字加空格、aliases 列、两个独立工具 |
| [2026-12-05 议题 reference-projects.md](../../2026-12-05-session-memory-and-recall/reference-projects.md) §5 | 参考项目证据仍然有效，本议题的 [03](./03-reference-projects.md) 在此基础上补充 |
| 模块设计文档 | 不需要建模块级 `improve-N/`：没有与已有模块设计冲突的大改动，新增代码集中在一个新工具和一个新服务文件里 |
