# 00 · Auto-review 三轮讨论记录

## 2026-12-17 · 与上一轮的关系

[第二轮](../improve-2/05-implementation-acceptance.md)已经完成 Auto-review 主链路、审核中静默展示及四项 P1 修复，并合入 `main@02388f93`。在二轮中期验收和随后的多模型调研及规划评审（Claude Opus 5.5 High、Codex GPT-6.3-Astra High、Gemini 4）中，暴露出四类真实问题：

1. 审核上下文按“窗口 token × 0.5”直接当 UTF-16 字符数，造成量纲错配；74K 跨轮历史被静默截断，丢失首轮中段撤销指令；同消息前置工具和子代理自身工具轨迹也存在断层。
2. 自然语言 `userTask` 和 `delegation` 被送入正则与 Shell 分词脱敏器，且共享 `redactPromptSecrets` 未限定 ASCII 凭据字符集，导致中文和部分英文安全禁令被吞（fail-open）；带引号及 JSON 形态 Cookie 脱敏截断导致密钥暴露；`curl -b` 文件名被误抹，短选项表也不一致。
3. 审核请求直接沿用主会话的 `high`/`xhigh` 推理档，静默等待偏慢；Anthropic 显式缓存断点落在尾部一次性元数据上，实测缓存读取为 0。
4. 现有 7 行系统提示词未定义截断保守规则和风险分层，`DENY:` 冒号空格解析过严，畸形双终帧存在漏判风险。

经规划评审对抗复核后，owner 拍板锁定以下定稿，分 2 个独立阶段实施。

## 2026-12-17 · 审核上下文架构：方案 B′ 极简版（已确认）

否决“仅留最近 3 条用户消息”（短消息多，丢旧禁令会误放行、丢旧授权会误拒绝）和“跟随主会话压缩摘要”（耦合主压缩时机，且摘要由主模型生成，不能当用户授权）。采用 **方案 B′ 极简版**：

- **用户指令层（`userTask`）**：继续读取根会话未回滚的原始 `userTask`，绝不读取模型生成的 compact 摘要，不耦合主模型压缩时机。
- **单层统一 Token 预算**：取消原字符预算，也不额外设立 5K 独立工具小预算，统一复用本仓现有 `estimateTokensForText`（`services/llm-model/tokenCounting.ts`）：
  - 已知模型窗口 `W`：`availableInput = Math.max(0, W - reviewMaxOutput - 1_024)`，`tokenBudget = Math.min(128_000, availableInput, Math.floor(W * 0.5))`（`reviewMaxOutput` 改为必填，不设默认参数）。不强设高于小模型窗口的下限，避免 16K/32K 模型爆窗。
  - 未知窗口兜底：`32_000` tokens（英文约 12.8 万字符，兼容 64K 模型，74K 英文历史零裁剪）。
- **工具轨迹层（当前 Run 纯追加，统一终态收集）**：
  - 统一由一处终态工具收集函数收集当前 Run 已脱敏工具调用，只收 `completed` / `error`（明确排除 `aborted` / `pending` / `running`，保留 `outcome`，`exitCode` 可缺省），每对仅含 `{ tool, args(omitted) }` 与 `{ status, outcome, exitCode }`，不含文件正文、搜索结果或命令输出（每对约 50–100 tokens）。
  - 补齐两处上下文断层：一是同条助手消息中位于当前 `call.callId` 之前的终态前置工具调用；二是子代理触发审核时，在 `delegation` 之后加载子代理自身 `(call.sessionId, call.contextScopeId)` 在 `call.runId` 截止当前调用的终态工具对。根委派沿用 `JSON.stringify([requesterMessageId, requestId])` 组合匹配；找不到消息或工具时保守抛 `Incomplete review context`。这些轨迹仅作不可信事实，**严禁提取子代理会话中的 `user` 消息作为授权**。
  - 移除原 `index >= history.length - 24` 滑动截断和任何 5K 独立小预算。当前 Run 内工具调用按 `(action, result)` 整对纯 Append-only 追加（对按顺序完成并落库、无裁剪的相邻审核调用保证前缀稳定，不强制串行化）；仅在撞到总 Token 预算时从最老工具对开始整对淘汰。
- **超总 Token 预算时的显式 `{"historyTruncated":true}` 契约**：
  1. 优先成对丢弃最老的工具对，**这一步绝不触发 `{"historyTruncated":true}`**。
  2. 仅当删光工具对后仍超总预算、不得不截断旧 `userTask`（头尾截断，保留单条内部 `... [truncated] ...`）或直接移除中间用户轮次（不再插入 `{"history":"... [truncated] ..."}` 占位记录）时，置位 `userTruncated = true`，并在委派/工具之后、待审动作之前注入唯一截断信号 `{"historyTruncated":true}`。首轮保留首尾的最低成本纳入不可删除底线；最新一条完整 `userTask`、委派与待审动作**永不截断**。
  3. 若仅必需证据（含首轮最低保留成本，以及如有 `{"historyTruncated":true}`）仍超预算，抛出 `ReviewBudgetError`（fail-closed，明确区分于用户拒绝）。

## 2026-12-18 · 脱敏边界（Owner 拍板）、共享 L2 修复与 `curl -b` 对齐

- **审核输入里的 `userTask` 与 `delegation` 不做正则脱敏（Owner 拍板锁定）**：
  - 与 Codex / Claude Code / DeepSeek 一致，审核模型默认复用根会话服务商（注明：仅当会话中途切换根模型时，旧 `userTask` 才会以原文发往新服务商），从根上杜绝正则误删用户安全禁令或子代理收窄条件。
  - **所有机器产生内容**（全部工具参数字符串、宿主事实含 `facts.git[].urls` 与 `scope`、`summary`、以及对外拒绝短因）继续统一走现有 `clean()`（L1 + L2），彻底解决非 `command` 参数（如 `web_fetch` URL userinfo/query）与 `facts.git[].urls` 漏脱敏问题，同时省去按键名识别 `command` 与 `urls` 特例。
  - `evaluator.ts` **不改动**（不给审批展示追加 L2，避免扩大 `display !== command` 导致可记忆命令减少）。
- **共享 L2（`redactPromptSecrets`）定点修复**：仍服务于 `user-trail`（`selectUserTrail`）、压缩摘要清理（`prompt-context.ts:162`）、会话标题及机器内容 `clean()`：
  - `Authorization` 分支同步限制为 ASCII 凭据字符集，避免 `Authorization: Basic YWxhZA==，禁止写文件` 吞掉中文尾句；
  - Cookie / Set-Cookie 规则简化为 `双引号串 | ASCII 非空白非分号非双引号连续段`，天然兼容 `& | ' { }` 与 JSON 形态 Cookie，不按 Shell 分隔符提前截断，保留 `; Secure` 等无值属性，对中文 `Cookie:修复…` 零误伤；
  - 未加引号冒号（`key: value`）与并入 `redactPromptSecrets` 的裸 `Bearer` 统一采用确定性“像密钥”判定（**含数字 或 长度 ≥ 16**），保护 `never` / `do-not-write` 等自然语言词，明确接受 `password: hunter` 漏遮取舍。
- **`curl -b / --cookie` 语义对齐 `man curl` 与统一短标志白名单**：
  - `redactCookie` 按实参是否含 `=` 判定（`data.includes("=")`），原样保留文件名、`""` 与 `-`；
  - 在 `sandbox/git.ts` 维护**同一张**完整的 curl 单字母无参短标志白名单表（含数字标志 `0`/`4`/`6` 等），同时用于“分开传参的整词末尾 `b`/`u`”与“紧连传参”两种形态，覆盖 `source` 与 `displayCommand.tokens` 两条路径；
  - 行为说明精准化：裸 `curl -b auth.cookies` 零操作本身没有 `grantKey`，本修复是**解除脱敏导致的一次性限制，其余可记忆条件照旧**（如搭配 `-o report.txt` 时恢复 `grantKey` 与 `rememberable: true`）。

## 2026-12-18 · 推理档默认上限 `medium`（Owner 拍板）、单次解析、缓存断点与新提示词

- **推理档默认上限锁定为 `medium`（只降不升，Owner 拍板锁定）**：
  - 在 `packages/ohbaby-llm/src/providers/reasoning.ts` 为 `purpose === "auto-review"` 增加轻量策略：先用原始 `config.maxTokens` 按 `"agent-step"` 校验原配置合法性；**仅当**原配置已启用推理且有效 effort 排序高于 `medium`（如 `high` / `xhigh` / `max`）时，向下覆盖为模型能力表中不高于 `medium` 的最高可用档位（常规为 `medium`；若模型仅支持 `[low, high]` 则落到 `low`）；原配置为 `medium` / `low` / `minimal` / `none` / `disabled` / `binary` / `service-default` 的一律保持不变。
  - 若目标档位在 `effortMap` / `budgets` 中缺档或不合法（含非整数、低于下限、不严格小于 `config.maxTokens`），回退到已校验的原解析结果。绝不修改共享 `client`。
  - 因为只降不升，原本合法的温度配置完全不变，不存在强开推理引发的温度冲突，**无需改动 `streaming.ts`**。
- **单次解析 `PreparedRequestSettings` 与统一 `reviewMaxOutput` 公式**：
  - 在 `packages/ohbaby-llm` 新增并导出 `resolveReviewRequestSettings(client)`（返回现成 `PreparedRequestSettings`，不调用固定为 `agent-step` 的 `resolvePreparedRequestSettings`）：用原 `config.maxTokens` 调一次 `resolveRequestReasoning({ ...config, purpose: "auto-review" })`，再用统一公式计算 `reviewMaxOutput = Math.min(config.maxTokens, Math.max(4_096, (reasoning.budgetTokens ?? 0) + 1_024))`（`1_024` 为目标余量，小 `config.maxTokens` 下不作硬保证），产出 `PreparedRequestSettings` 同源传给 `reviewTokenBudget` 和 `streamResponse(..., { preparedSettings })`，跳过二次解析，彻底根治 `anthropic-budget` 二次校验抛 `ConfigError`。
- **Prompt Cache 修复**：在 `packages/ohbaby-llm/src/client/prompt-cache.ts:243-248` 对 `purpose === "auto-review"` 在 Anthropic 策略下直接设置 `messageBoundary = messages.length - 2`，让显式缓存断点落在倒数第二条可复用的 `action` 块；注明 Anthropic 缓存约 ~20 block 回看窗口适用条件。
- **协议微加固与新提示词**：拒绝分支改为 `/^DENY:[ \t]*([^\r\n]+)$/`（trim 后判空，拒收跨行 `DENY:\nOutside`）；保留 1 行 `sawComplete` 检查上层 `streamResponse` 双终帧（不改 `streaming.ts` 底层双 `finishReason`）；末尾事实元数据键名 `reason` 改为 `policyTrigger` 并加 `pendingReview: true`；新系统提示词采纳评审优化定稿（锚定前一条 `{tool, args}` 与末尾 `pendingReview: true` 事实记录、区分代理不可信参数与宿主 `operations[].target`、`High-risk` 命名、无空格 `{"historyTruncated":true}`、恢复 2 行 `Examples:`）。
- **三档实测数据（验收组 C）**：在相同难例与连续 bash 耗时上对 `high` vs `medium`（新默认）vs `low` 做三档对照实测，为后续是否进一步下调默认档位到 `low` 提供依据。

## 本轮明确不做（Out of Scope）

- 不改前端 Web / TUI 界面、静默展示策略、SDK 事件结构与 Server 兼容协议。
- 不改 `packages/ohbaby-llm/src/client/streaming.ts` 与 `packages/ohbaby-agent/src/permission/evaluator.ts`。
- 不修复既有 `session-title` 在 `anthropic-budget` 下的 `maxTokens=200` 二次校验问题（记入已知事项，避免照抄其模式）。
- 不建审核会话池，不做两阶段分类器，不做审核侧 LLM 压缩，不为缓存强制串行化并行工具调用。
- 不新增独立审核模型或推理档用户设置项。
- 不改 `shell/path-args.ts` 的 `curl -b/-c` 路径提取规则，也不调整本地 Policy 放行范围。
