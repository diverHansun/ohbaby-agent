# 工具输出与协议层加固（Tool Output & Protocol Hardening）

本议题于 2026-12-01 开启。最初调查基于 `370e5160`，已确认的实施方案基于 `main @ e295163a`，本地开发分支为 `codex/tool-output-dev`。

## 1. 背景与目标

对照 `deepseek-harness`（`dsh`）、`opencode`、`kimi-code`、`ZCode`、`pi` 五个同类 coding agent 项目复盘「工具执行 → 结果落库 → 组装下一轮 LLM 请求」整条链路后，确认 `ohbaby-agent` 在前缀缓存纪律（系统提示词快照、禁止事后剪枝/动态 Mask、摘要复用原前缀）和孤儿工具调用兜底上已经打下了扎实基础，但在以下三层存在多处影响稳定性与任务一次成功率的关键短板：

1. **协议与发送边界层（`ohbaby-llm`）**：Anthropic 缺少原生 `is_error: true` 语义、摘要边界会发出相邻两个 `role: "user"`、历史畸形参数回放直接毒死会话、空工具结果在严格网关报 400（Anthropic 空数组分支还会退化为字面量 `"[]"`）、跨厂商切模型缺少 `tool_call_id` 合法化、同轮重复 `callId` 与缺失/复用 `toolCall.index` 会引发崩溃或参数拼串、发送层缺少孤立 UTF-16 代理字符清洗。
2. **工具参数、名称和输出**。畸形参数或非法名称会中断工具调用。前台 `bash` 只保留开头，可能截掉结尾的报错。Bash 的头尾截断需要给退出状态、日志路径和现有元数据留出空间。另需修复截断时切断代理对和跨数据块解码 UTF-8 的问题。
3. **MCP 治理、统一安全网与工具排序/Schema 层（`mcp` / `tool-scheduler` / `context` / `services/session-storage` / `skill`）**：MCP 图片/音频把原始 base64 硬拼进纯文本、`structuredContent` 无上限滞留 SQLite 与 `<tool_metadata>`、`McpToolExecutionError` 与多类非内置工具无上限、`skill` 递归/读盘无防 OOM 上限、MCP 工具本地名放行至 256 字符，而直调 `ohbaby-llm` 的空声明在三种协议上表现不一、MCP 并发连接顺序与 `inputSchema` 键序存在隐性缓存抖动。

## 2. 分轮方式说明（方案 C：显式预拆三轮）

> **关于 `plan-code-improvement` 0.4 分轮规则的显式说明**：按默认规则，议题通常先立 `improve-1/`，后续轮次在上轮 `05` 验收后再建目录。因本议题跨越 `ohbaby-llm`、`lifecycle`、`tool-scheduler`、`shell-jobs`、`context`、`mcp` 六大模块，单轮合并文档会过重且容易在实施时相互牵连，**经用户 2026-12-01 显式拍板采用方案 C**：在规划阶段按依赖方向一次建立 `improve-1/`、`improve-2/`、`improve-3/` 三套独立规划文档（各含 `00`–`04`），实施与验收仍严格按 `improve-1` → `improve-2` → `improve-3` 顺序逐轮推进、各自独立产出 `05-implementation-acceptance.md`。

普通回放和摘要沿用现有的 `formatToolResultContentForModel()` 和内置工具元数据。前台 Bash 的 64 KiB 指下一轮请求中单条工具结果文本的 UTF-8 字节数，包含正文、状态、日志路径和完整的 `<tool_metadata>`。同一份结果还受 32,000 个 UTF-16 单元的长度限制。磁盘日志单独计量。`improve-3` 按每条模型工具结果计算 64 KiB（UTF-8），正文、保留的投影字段、截断标记和文件提示共同占用这份预算。

## 3. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 主战场模块 | 状态 |
|---|---|---|---|---|---|
| [improve-1](./improve-1/00-discussion.md) | 2026-12-01 | 首轮 | LLM 协议与发送层加固（Anthropic `is_error`、摘要 `user` 合并与空文本边界、取消历史回归、空工具结果兜底、历史回放防御、跨厂商 + 同轮 `tool_call_id` 合法化与 `index` 容错、发送层 `sanitizeSurrogates`） | `services/providers`、`core/llm-client`、`core/context`、`core/lifecycle` | [已通过本批验收](./improve-1/05-implementation-acceptance.md) |
| [improve-2](./improve-2/00-discussion.md) | 2026-12-01 | 方案 C 显式预拆（按依赖接续 improve-1） | 畸形 JSON 与空/非法工具名软容错（含回放清洗）、前台 `bash` 交错流 30/70 双上限截断（含状态、路径和现有元数据）、源头代理对与 `\x00`/控制字符清洗 | `core/llm-client`、`core/lifecycle`、`core/tool-scheduler`、`core/context`、`shell-jobs`、`tools`、`utils` | [已通过本批验收](./improve-2/05-implementation-acceptance.md) |
| [improve-3](./improve-3/00-discussion.md) | 2026-12-01 | 方案 C 显式预拆（按依赖接续 improve-2） | 跳过 MCP 图片和音频，按类型处理其余资源、新 MCP 结构化结果去重写入正文，旧结果只读补全，最终可见结果按 UTF-8 字节限量、调度器 64 KiB 安全网与 `skill` 防 OOM、MCP 64 字符名 + Schema 兼容 + 确定性排序 | `mcp`、`core/tool-scheduler`、`core/context`、`services/session-storage`、`skill` | [已通过本批验收](./improve-3/05-implementation-acceptance.md) |

## 4. 文档地图

### `improve-1/`（LLM 协议与发送层加固）

| 文档 | 内容 |
|---|---|
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认目标、范围与不做的事 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 协议与发送层现状诊断、代码锚点与文档差距 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 分阶段改造契约、接口协议变更与回滚策略（不含关键改动清单） |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | `dsh` / `opencode` / `kimi-code` / `ZCode` / `pi` 对照与取舍 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 单测/契约测试矩阵、验收门禁与红队审查要点 |
| [05-implementation-acceptance.md](./improve-1/05-implementation-acceptance.md) | 实施记录、审查修正和测试结果 |

### `improve-2/`（畸形 JSON 与空/非法工具名容错 + Bash 双上限截断）

| 文档 | 内容 |
|---|---|
| [00-discussion.md](./improve-2/00-discussion.md) | 已确认目标、范围与关键语义约定 |
| [01-problem-analysis-and-current-state.md](./improve-2/01-problem-analysis-and-current-state.md) | 畸形 JSON/坏工具名、前台 `bash` 与源头截断现状分析 |
| [02-optimization-plan-and-change-scope.md](./improve-2/02-optimization-plan-and-change-scope.md) | 分阶段改造契约、出站工具名清洗、Bash 完整结果预算与风险回滚（不含关键改动清单） |
| [03-reference-projects.md](./improve-2/03-reference-projects.md) | 五个参考项目在 JSON/工具名容错、Bash 截断、模型可见字段选择与文本清洗上的取舍 |
| [04-test-and-acceptance.md](./improve-2/04-test-and-acceptance.md) | 测试矩阵、回归清单、发布门禁与红队攻击面 |
| [05-implementation-acceptance.md](./improve-2/05-implementation-acceptance.md) | 实施记录、审查修正和测试结果 |

### `improve-3/`（MCP 工具结果、资源预算、Schema 兼容与工具排序）

| 文档 | 内容 |
|---|---|
| [00-discussion.md](./improve-3/00-discussion.md) | 三个 MCP 入口的图音跳过规则、资源预算与兼容边界 |
| [01-problem-analysis-and-current-state.md](./improve-3/01-problem-analysis-and-current-state.md) | MCP 媒体/结构化输出、全量工具上限与 `skill` OOM 缺口、MCP 64 字符名与工具排序现状分析 |
| [02-optimization-plan-and-change-scope.md](./improve-3/02-optimization-plan-and-change-scope.md) | 分阶段改造契约、MCP 正文去重、旧记录共享投影、资源处理与容量上限（不含关键改动清单） |
| [03-reference-projects.md](./improve-3/03-reference-projects.md) | 五个参考项目在 MCP 媒体降级、`structuredContent`、64 字符名、根 Schema 兜底与排序上的对照 |
| [04-test-and-acceptance.md](./improve-3/04-test-and-acceptance.md) | 测试矩阵、回归清单、发布门禁与红队审查要点 |
| [05-implementation-acceptance.md](./improve-3/05-implementation-acceptance.md) | 实施记录、审查修正和测试结果 |

## 5. 受影响模块级改进文档（双向链接）

以下 6 个核心模块的既有设计文档受本议题直接影响，已在各自文档目录下建立精简版 `improve-N/`（含 `01-current-state.md`、`02-change-spec.md`、`03-test-criteria.md`），与本议题双向引用：

| 模块 | 模块级改进目录 | 对应本议题轮次 |
|---|---|---|
| Providers（`packages/ohbaby-llm/src/providers/`） | [docs/services/providers/improve-1/](../../services/providers/improve-1/02-change-spec.md) | `improve-1`、`improve-2`、`improve-3` |
| LLM Client（`packages/ohbaby-llm/src/client/`） | [docs/core/llm-client/improve-4/](../../core/llm-client/improve-4/02-change-spec.md) | `improve-1`、`improve-2` |
| Lifecycle（`packages/ohbaby-agent/src/core/lifecycle/`） | [docs/core/lifecycle/improve-5/](../../core/lifecycle/improve-5/02-change-spec.md) | `improve-1`、`improve-2` |
| Context（`packages/ohbaby-agent/src/core/context/`） | [docs/core/context/improve-8/](../../core/context/improve-8/02-change-spec.md) | `improve-1`、`improve-2`、`improve-3` |
| Tool Scheduler（`packages/ohbaby-agent/src/core/tool-scheduler/`） | [docs/core/tool-scheduler/improve-3/](../../core/tool-scheduler/improve-3/02-change-spec.md) | `improve-2`、`improve-3` |
| MCP v2（`packages/ohbaby-agent/src/mcp/`） | [docs/mcp/v2/improve-1/](../../mcp/v2/improve-1/02-change-spec.md) | `improve-3` |

> 注：`docs/tools/` 受前台 `bash` 顺序说明及截断分工条款轻度影响，同步项已列在 `improve-2/02` 与 `improve-3/02` 中，不单独建模块目录；`docs/shell/` 不受本议题影响。

## 6. 明确不在本议题内（含后续候选专项）

- **事后剪枝 / 动态 Mask / Microcompact**：继续坚持「落库前一次定型、历史只读回放」，同一版本对相同历史给出稳定的模型投影。升级首次重放可能重新计算前缀缓存。
- **单轮多工具总输出配额分配器**：沿用「单工具落库前控上限 + 调度器 64 KiB 安全网 + 整窗摘要压缩」。
- **动态工具协议扩展与缓存保活**：不做 Anthropic `tool_addition` / `DeferredToolPlaceholder` beta 扩展，不做 `CacheWarmer` 主动保活请求。
- **流式半途执行只读工具**：不做 `ZCode` 式的流中抢跑执行。
- **非原生路径持久化原始 `argumentsJson` 格式**：保持 `serializer.ts` 直接 `JSON.stringify(part.state.input)` 回放（与 `opencode`/`pi`/`ZCode` 一致），不改动 `ToolState` 持久化结构，避免过度设计。
- **图片和音频**。三个 MCP 入口都跳过直接返回的图片、音频，以及 MIME 标为图片或音频的资源原件。每个被跳过的块在原位置留下简短的不可查看或不可播放提示，纯图音结果也有明确说明。应用不解码、保存或回放这些原件。同次返回的其他资源按单块 10 MiB、累计 32 MiB 处理。历史记录继续沿用现有导出与通用回放规则，本期不迁移。
- **本会话 `sessions/<ownerId>/tool-results/` 豁免 `external_directory_read` 审批**：归入后续独立的「审批体验优化」议题（可能在本批次之前或之后单独落地），不混入本批次。
- **`edit` / `write` 在 SQLite 与 UI IPC 中重复存储两份 `diff`（`output` + `metadata.diff`）**：归入后续独立的「存储与 UI 契约瘦身专项」，本批次已识别并登记，不动 UI 契约。
- **`write` 服务端文件新鲜度追踪**留到独立议题。`read`、`write`、`edit` 已取得实际文件修改时间时，现有共享投影保留原精度的 `mtimeMs`，供模型传回 `expected_mtime_ms`。
- **`web_search` / `web_fetch` 向 Tavily 透传 `AbortSignal`**：归入后续取消/超时专项，不混入本批次。
- **输出长度截断（`finishReason === "length"`）与 Anthropic `model_context_window_exceeded` 路由**：归属 `2026-12-01-agent-loop-hardening` 的 `improve-2`，本议题不重复处理。

## 7. 相关议题

| 议题 | 关系 |
|---|---|
| [2026-10-10-compact-cache-and-tool-output](../2026-10-10-compact-cache-and-tool-output/README.md) | 确立了「不可变前缀、移除 prune/mask、不做批次机械配额」的核心原则，本议题严格继承 |
| `2026-12-01-agent-loop-hardening` | `improve-2` 处理 `finishReason === "length"` 截断工具调用与 `model_context_window_exceeded`；本议题 `improve-2` 处理正常流结束的畸形 JSON，接口保持正交兼容 |
| [2026-11-30-mcp-sdk-v2-and-core-decoupling](../2026-11-30-mcp-sdk-v2-and-core-decoupling/README.md) | 确立了 MCP SDK v2 与 `structuredContent` 保留假值（`0`/`false`/`""`/`null`）的约定，本议题 `improve-3` 在此基础上补齐容量边界 |
| [2026-11-09-mcp-loaded-tools-from-history](../2026-11-09-mcp-loaded-tools-from-history/README.md) | 确立了从历史重建已加载 MCP 工具顺序的机制，本议题 `improve-3` 补齐 `select_tools` `scope` 写锁串行化与 `inputSchema` 键序稳定 |
| [2026-11-18-llm-step-retry](../2026-11-18-llm-step-retry/README.md) | 确立了流中瞬时错误整步重试边界，本议题 `improve-2` 显式修订其中 `tool_parse_failure` 的终态边界 |
| [2026-10-25-session-model](../2026-10-25-session-model/README.md) | 确立了会话中途切模型能力，本议题 `improve-1` 补齐跨厂商切换的 `tool_call_id` 合法化与回放防御 |

## 8. 实施契约声明

本地开发分支先提交已确认的规划文档。用户批准实施后，按以下顺序推进。

1. 从开发分支的 `5e1575a7` 开 improve-1 工作分支，按本批 `02` 分阶段实施，用本批 `04` 验收。遵循 test-blueprint，优先扩充既有用例。
2. 每批完成测试和静态检查后，在分批分支提交，用 Pi 的 `magpie/auto/gemini-4-neon`、`xhigh` 审查完成度和代码质量。修正发现、复验并提交，记录该批验收结果，再合回本地开发分支。
3. improve-2、improve-3 各自从上一批合回后的开发分支创建，沿用相同步骤。第三批合并前，请 `magpie/auto/claude-opus-5-5`（high）复核三个批次的架构和设计，Neon 独立核对实现。实施中发现明显过度设计、严重的工程取舍或与参考实现相悖的方向，先请两位审查者独立复核，再与用户确认。
4. 三批合回后，使用本地 `tests/models-4-tests.md` 指定的真实端点做端到端验收。对同一次调用核对模型发出的参数、SQLite 记录和下一轮实际送出的请求，沿用现有入口，无需新建 E2E 脚本。
