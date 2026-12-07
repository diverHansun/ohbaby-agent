# 4. 测试与验收标准（improve-3：session-scratch 白板防失忆、并行交接与活动态指针 + 整批合流 E2E）

> **执行命令约定**：实施前确认当前 worktree 已完成 `pnpm install`。全部定向门禁**必须从仓库根目录逐文件执行 `pnpm exec vitest run <单个文件>`**（或核对 Vitest 输出中实际通过测试文件集合与下方期望清单 **100% 集合一致**且每个文件通过用例数 > 0）。`tests/models-4-tests.md` 被 `.gitignore:37` 忽略（干净 worktree 中不存在），Phase 3 真实模型 E2E 须从主 checkout（`/Users/hansun025/Projects/code-cli/ohbaby-agent/tests/models-4-tests.md`）或外部配置路径读取。

---

## 4.1 测试范围

- **单元测试**：
  - `services/session-storage.integration.test.ts`（`fs.opendir()` 共享 128 项预算、万文件 P95 ≤50ms、缺省 `scratchIsWorkingDirectory` 保守不扫全根、symlink 跳过、三态返回）；
  - `services/reminder/scratch-manifest.unit.test.ts`（**待新建**：三态空采样——完整空写 `app_state` 凭据、部分失败/中止不写凭据、后续 5 轮 & 重启 **0 次扫盘**（区别于读 SQLite 凭据）、投影锚点失败隐藏允许重试、wire 后 ≤2 KiB、`\r`/`\n`/控制字符转义）；
  - `services/reminder/active-work.unit.test.ts`（**待新建**：三态空采样 + 后续 5 轮 & 重启 **0 次任务账本查询**、InMemory & Database 双实现 `listActiveByRequester` 不漏老运行任务、`registry.list(sessionId, { includeFinished: false }, contextScopeId)` + `pendingStartCount` 去重计数且兄弟 scope / side chat 0 串味、wire 后 ≤1.5 KiB、“Observed while preparing this request”文案）；
  - `services/session/archive.integration.test.ts`（删除整棵会话树时精确清理树内所有 session 的 `app_state` 键并保留相邻会话）；
  - `services/reminder/reminder.unit.test.ts`、`services/reminder/goal.unit.test.ts`、`core/system-prompt/__tests__/prompt-assets.unit.test.ts`。
- **集成测试**：`services/reminder/scratch-handoff-compaction.integration.test.ts`（**待新建**）：
  - 从真实 `instance.turn` 入口验证完整 12 文件 `executionId` 透传链在首轮模型请求即提供 `handoffs/<safeExecId>/`；
  - 2 个可写 **`generic`** 子代理 + 重试/重启 × 5 次压缩交接零覆盖；2 个只读 **`explore`** 对照零写盘；
  - 复用子代理实例连续两次委派：旧消息前缀字节 100% 不变、第二次首轮立即获新路径、同执行后续步不重复。
- **整批合流端到端验收（`improve-1` ~ `improve-3` 全合入开发总分支后执行）**：根级全量测试 + 内置浏览器 UI E2E + 从主 checkout / 外部路径读取 `tests/models-4-tests.md` 真实端点多轮 turn/compact 压测。

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 | 对应 02 Stage |
| :--- | :--- | :--- | :--- | :--- |
| T1 | 10,000+ 文件目录 & 深度 >4 & symlink 混杂下调用 `listSessionScratchManifest` | 集成/性能 | `fs.opendir()` 共享预算访问项数严格 ≤128，本地 SSD 下 **P95 ≤50ms**，`truncated: true`；symlink 100% 跳过；优先路径精准命中 | Stage 1 |
| T2 | 无 workspace 会话（`scratchIsWorkingDirectory === true`）及缺省且无法证伪同根 | 单测/集成 | 仅查 `handoffs/` 与显式优先项，绝不扫描或暴露 cwd 根下普通源码文件 | Stage 1 & 2 |
| T3 | **三态空采样去重、投影锚点与会话树清理**（空目录/全空闲首轮 → 同代 5 轮 → 模拟重启 → 同代后启动任务 → 部分失败/中止 → 锚点隐藏重试 → 删除会话树） | 单测/集成 | ① 仅完整空写 `app_state` 凭据且发 **0 条可见空提醒**；② 后续 5 轮与重启后 **0 次扫盘 / 0 次任务账本查询**（明确区别于读 SQLite `app_state` 凭据）；③ 部分失败与 `signal` 中止不误写凭据；④ 投影锚点失败隐藏允许重试；⑤ 同代后启动任务不误弹；⑥ 删除整棵会话树清净树内全部 session 键且保留相邻会话 | Stage 2 |
| T4 | **真实 `instance.turn` 透传链 + 角色分离并行交接 + 复用实例前缀稳定** | 集成 | ① 从真实 `instance.turn` 入口验证首轮模型请求即收到 `handoffs/<safeExecId>/`（≤120 字节）；② 2 个 `generic` 覆盖 **0 次**，5 次压缩定向找回 **≥99%**（首次打开 **P95 ≤2 次工具调用**）；③ 2 个 `explore` 写盘 **0 次**；④ 复用实例连续两次委派旧前缀字节 **100% 不变**、第二次首轮获新目录、同执行不重复 | Stage 2 & 3 |
| T5 | 放大器 3：`active-work` 双存储查询与 `registry.list` 作用域隔离 | 单测/集成 | ① InMemory 与 Database 两份 `listActiveByRequester` 在 15 个已完成新执行 + 2 个较早 `running` 执行下均不漏老任务（主代理 `'primary'`）；② shell 作业走 `registry.list(sessionId, { includeFinished: false }, contextScopeId)` + `pendingStartCount` 去重，涵盖 `running` + 未结清终态清理，兄弟 scope 与 side chat **0 串味**；③ 文案含“Observed while preparing this request”，wire ≤1.5 KiB | Stage 2 |
| T6 | 恶意文件名与命令注入防御（`\r`、`\n`、`\x00`、`</system-reminder>`） | 单测 | 全部经 `sanitizeReminderLine` 清洗转义，wire 包装后总字节严格 ≤2 KiB / ≤1.5 KiB | Stage 2 |
| T7 | 整批合流真实模型 E2E（外部路径 `tests/models-4-tests.md`）+ 内置浏览器 UI E2E | E2E | 构造大输出落盘回查 + 多文件读写 + `generic` 白板交接 + 多轮 turn/compact 真实长会话：核查内部上下文消息结构、跨压缩记忆与指令遵循、Web UI 双工作区交互与 Files 面板 | 整批合流 |

---

## 4.3 集成边界与回归清单

- `goal.ts` 与两新 provider 共用 `latestActiveCompactionId`，`todo.ts` 保持原 `fullHistory` 语义不受影响；`REMINDER_ORDER` 按 `goal → todo → scratch-manifest → active-work` 确定性执行。
- 回归：`listSessionFiles()` / `countSessionFiles()`、`prompt-cache-wire.contract.test.ts`、`prompt-assets.unit.test.ts` 与 `prompt:check` 全绿。

---

## 4.4 验收标准（发布门 · 逐文件执行防漏跑）

> 下列命令均从仓库根目录运行，每一条必须独立退出 0 且打印通过用例数 > 0：

| 项 | 套件状态 | 根目录逐文件验证命令 |
| :--- | :--- | :--- |
| 万文件 `fs.opendir()` 扫描与缺省保守 | 存量更新 | `pnpm exec vitest run packages/ohbaby-agent/src/services/session-storage.integration.test.ts` |
| `scratch-manifest` 三态空采样与预算 | **待新建** | `pnpm exec vitest run packages/ohbaby-agent/src/services/reminder/scratch-manifest.unit.test.ts` |
| `active-work` 双存储与 `registry.list` 隔离 | **待新建** | `pnpm exec vitest run packages/ohbaby-agent/src/services/reminder/active-work.unit.test.ts` |
| 真实 `instance.turn` 透传、并行 `generic`/`explore` 与复用缓存 | **待新建** | `pnpm exec vitest run packages/ohbaby-agent/src/services/reminder/scratch-handoff-compaction.integration.test.ts` |
| Reminder 公共、`goal` 与删树清理回归 | 存量更新 | `pnpm exec vitest run packages/ohbaby-agent/src/services/reminder/reminder.unit.test.ts` && `pnpm exec vitest run packages/ohbaby-agent/src/services/reminder/goal.unit.test.ts` && `pnpm exec vitest run packages/ohbaby-agent/src/services/session/archive.integration.test.ts` |
| 前缀缓存契约与提示词资源同步 | 存量回归 | `pnpm exec vitest run packages/ohbaby-agent/src/core/context/prompt-cache-wire.contract.test.ts` && `pnpm exec vitest run packages/ohbaby-agent/src/core/system-prompt/__tests__/prompt-assets.unit.test.ts` && `pnpm --filter ohbaby-agent run prompt:check` |
| 类型与代码检查 | 全仓门禁 | `pnpm typecheck && pnpm lint` |
| 独立复核（`improve-3`） | 人工/Agent 门禁 | Codex GPT-6.2-Astra High 在 `improve-3` 子分支逐条实跑并确认 100% 文件集合命中且用例数 > 0 |
| 整批合流全量与 E2E | 最终发布门 | 根级全量 `pnpm exec vitest run` + 内置浏览器 E2E + 外部路径 `tests/models-4-tests.md` 真实端点压测 + Opus-5-5 High 终审确认 |

---

## 4.5 对抗性审查要点

1. **攻击面：空采样误锁部分失败或中止，或误用裸历史判锚点** — 防御：仅完整空写凭据，按 `context-manager.ts:1888-1895` 实际可见投影核验锚点；删会话树精确清树内所有 session 键。
2. **攻击面：`active-work` 误用 `listUnsettled` 导致兄弟 scope / side chat 串味** — 防御：全面改用 `registry.list(sessionId, { includeFinished: false }, contextScopeId)` + `pendingStartCount`。
3. **攻击面：`executionId` 透传链断在 `agents` 或 `run-manager` 中间层导致首轮丢失交接目录** — 防御：逐层显式补齐类型与构参，并从真实 `instance.turn` 入口端到端验证。
4. **攻击面：混合命令用存量测试文件掩盖待新建套件未建成** — 防御：发布门逐文件独立执行并校验 100% 文件集合一致。
