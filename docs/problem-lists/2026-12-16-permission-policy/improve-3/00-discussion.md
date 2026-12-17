# 00 · Auto-review 三轮讨论记录

## 2026-12-17 · 与上一轮的关系

[第二轮](../improve-2/05-implementation-acceptance.md)已经完成 Auto-review 主链路、审核中静默展示及四项 P1 修复，并合入 `main@02388f93`。在二轮中期验收和随后的三模型联合调研（Claude Opus 5.5 High、Codex、Gemini 4 Carbon High）中，暴露出四类真实问题：

1. 审核上下文按“窗口 token × 0.5”直接当 UTF-16 字符数，造成量纲错配；74K 跨轮历史被静默截断，丢失首轮中段撤销指令；同消息前置工具和子代理自身工具轨迹也存在断层。
2. 自然语言 `userTask` 和 `delegation` 误走 Shell 分词脱敏器 `redactGit`，且 `redactPromptSecrets` 自身未限定 ASCII 凭据字符集，导致中文和部分英文安全禁令被吞（fail-open）；带引号 Cookie 脱敏截断导致密钥暴露；`curl -b` 文件名被误抹。
3. 审核请求直接沿用主会话的 `high` 推理档与默认输出上限，静默等待偏慢；Anthropic 显式缓存断点落在尾部一次性元数据上，实测缓存读取为 0。
4. 现有 7 行系统提示词未定义截断保守规则和风险分层，`DENY:` 冒号空格解析过严，畸形双终帧存在漏判风险。

经第一性原理复核，owner 确认新开 `improve-3` 收口以上问题与性能优化。

## 2026-12-17 · 审核上下文架构：方案 B′ 极简版（已确认）

否决“仅留最近 3 条用户消息”（短消息多，丢旧禁令会误放行、丢旧授权会误拒绝）和“跟随主会话压缩摘要”（耦合主压缩时机，且摘要由主模型生成，不能当用户授权）。采用 **方案 B′ 极简版**：

- **用户指令层（`userTask`）**：继续读取根会话未回滚的原始 `userTask`，绝不读取模型生成的 compact 摘要，不耦合主模型压缩时机。
- **单层统一 Token 预算**：取消原字符预算，也不额外设立 5K 独立工具小预算，统一复用本仓现有 `estimateTokensForText`（`services/llm-model/tokenCounting.ts`）：
  - 已知模型窗口 `W`：`availableInput = Math.max(0, W - reviewMaxOutput - 1_024)`，`tokenBudget = Math.min(128_000, availableInput, Math.floor(W * 0.5))`。不强设高于小模型窗口的下限，避免 16K/32K 模型爆窗。
  - 未知窗口兜底：`32_000` tokens（英文约 12.8 万字符，兼容 64K 模型，74K 英文历史零裁剪）。
- **工具轨迹层（当前 Run 纯追加，零游标与小门槛）**：
  - 收集当前 Run 全部已脱敏工具调用，每对仅含 `{ tool, args(omitted) }` 与 `{ status, outcome, exitCode }`，不含文件正文、搜索结果或命令输出（每对约 50–100 tokens）。
  - 补齐两处上下文断层：一是同条助手消息中位于当前 `call.callId` 之前、已进入终态（`completed` / `error`）的前置工具调用；二是子代理触发审核时，在 `delegation` 之后加载子代理自身 `call.runId` 截止当前调用的已完成工具动作与结果对。这些轨迹仅作不可信事实，**严禁提取子代理会话中的 `user` 消息作为授权**。
  - 移除原 `index >= history.length - 24` 滑动截断和任何 5K 独立小预算。当前 Run 内工具调用按 `(action, result)` 整对纯 Append-only 追加，不截半、不记游标、不滑头，最大化 Prefix KV Cache 命中率；仅在撞到总 Token 预算时从最老工具对开始整对淘汰。
- **超总 Token 预算时的显式 `historyTruncated` 契约**：
  1. 优先成对丢弃最老的工具对，**这一步绝不触发 `historyTruncated`**。
  2. 仅当删光工具对后仍超总预算、不得不截断旧 `userTask`（头尾截断）或省略中间用户轮次时，置位 `userTruncated = true`，并在委派/工具之后、待审动作之前注入宿主记录 `{"historyTruncated": true}`。最新一条完整 `userTask`、委派与待审动作**永不截断**。
  3. 若仅必需证据（系统指令 + 最新完整 `userTask` + 委派 + 待审动作 + 如有 `historyTruncated`）仍超预算，抛出 `ReviewBudgetError`（fail-closed，明确区分于用户拒绝）。

## 2026-12-17 · 三层脱敏隔离、RFC 6265 Cookie 与 `curl -b` 对齐（已确认）

- **L1 Shell 命令脱敏（`redactGit`）**：仅作用于 bash `command`、Git URL 与审批展示，**彻底退出自然语言 `userTask` 与 `delegation`**。
- **L2 自然语言脱敏（`redactPromptSecrets`）**：
  - 未加引号的凭据值严格限定为 ASCII 凭据字符集，遇到中文或全角标点立即停止，并避免吞掉英文句子中的普通词（如 `Check token: never write...` 中的 `never`）。
  - 这一处修复同步生效于 Auto-review 的 `userTask`/`delegation`、主模型压缩摘录 `user-trail.ts:83`（`<earlier_user_messages>`）、压缩摘要清理 `prompt-context.ts:162` 与会话标题生成。
  - Cookie / Set-Cookie 升级为 RFC 6265 规则，完整覆盖带引号与多键值 Cookie（例如 `Cookie: sid="demo-sid"; a='b'，禁止写文件` → `Cookie: [redacted]，禁止写文件`），保留 `; Secure` 等无值属性，对中文 `Cookie:修复…` 零误伤。
- **L3 出口脱敏（拒绝短因）**：继续执行 L1 + L2 全量严格脱敏。
- **`curl -b / --cookie` 语义对齐 `man curl`**：按实参是否含 `=` 判定（`data.includes("=") ? mask(value) : value`）。不含 `=` 一律视为本地文件名，原样保留 `auth.cookies`、`cookies`、`-`、`""`。顺手补齐紧连短选项 `-sbsid=demo` 和 `-suuser:pass` 的脱敏。同步更新 `sandbox/git.integration.test.ts:215` 断言，并明确记录 `curl -b auth.cookies` 从此允许被 Always allow 记忆。

## 2026-12-17 · 推理档 `low`、`maxOutput`、缓存断点与新提示词（已确认）

- **推理档默认 `low`**：在 `packages/ohbaby-llm/src/providers/reasoning.ts` 为 `purpose === "auto-review"` 增加轻量策略。先按 `"agent-step"` 校验原配置合法性，对支持 `"low"` 的 `effort` 模型覆盖为 `low`；若原配置带自定义温度且该模型为 `disabled-only`，在 `auto-review` 用途忽略温度以走 `low`（同时发送请求时不传 `temperature` 防服务商 400）；不支持 `low` 时沿用原行为。绝不修改共享 `client`。
- **`maxOutput`（`maxTokens`）预算**：OpenAI Responses、OpenAI Compatible、Anthropic Messages 三大协议均将 reasoning 计入 `maxOutput` 总额，按模型能力分级收敛，统一不超过 `config.maxTokens`：
  - 支持降 `low` 或非推理模型：`Math.min(config.maxTokens, 2_048)`；
  - `anthropic-budget` 且有效 `budgetTokens` 已知：`Math.min(config.maxTokens, Math.max(2_048, budgetTokens + 512))`；
  - 不支持 `low` 的推理模型（如仅 `high`/`max` 或 `binary`）：`Math.min(config.maxTokens, 4_096)`。
- **Prompt Cache 修复**：在 `packages/ohbaby-llm/src/client/prompt-cache.ts:244` 对 `purpose === "auto-review"`（`messages.length >= 3`）设置 `messageBoundary = messages.length - 2`，让 Anthropic 显式缓存断点落在倒数第二条可复用的 `action` 块，而不是末尾一次性的待审元数据块。
- **协议微加固**：拒绝分支放宽为 `/^DENY:\s*([^\r\n]+)$/`（校验 trim 后非空）；引入独立 `sawComplete` 标记防畸形双终帧；末尾事实元数据键名 `reason` 改为 `policyTrigger` 并增加 `pendingReview: true`。
- **新系统提示词**：由 Antigravity Gemini 4 Carbon Medium 撰写，纳入本轮 `02` 方案与实施范围。

## 本轮明确不做（Out of Scope）

- 不改前端 Web / TUI 界面、静默展示策略、SDK 事件结构与 Server 兼容协议。
- 不建审核会话池，不做两阶段分类器，不做审核侧 LLM 压缩。
- 不新增独立审核模型或推理档用户设置项。
- 不改 `shell/path-args.ts` 的 `curl -b/-c` 路径提取规则，也不调整本地 Policy 放行范围。
