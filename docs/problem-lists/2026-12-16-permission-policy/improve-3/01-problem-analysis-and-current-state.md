# 01 · 现状与问题分析

本文诊断基线为 `main@02388f93`（已含 `improve-2` 静默展示与四项 P1 修复），聚焦于当前代码中的实际缺陷，不混入目标设计。

## 总体判断（SWE 原则视角）

`improve-2` 搭起的 Auto-review 骨架清晰克制：本地 `evaluator` 先过滤免审与硬拒调用，只取根会话未回滚历史，工具正文以 `[omitted by host]` 隔离，执行前由 `covers()` 复核，前端静默不跳动。

当前暴露的问题并非架构方向错误，而是四处局部边界错配：

1. **量纲与截断语义错配**：用 token 窗口算出字符上限，裁掉旧用户消息后没有宿主结构化标记。
2. **语法域职责错配**：把自然语言喂给 POSIX Shell 分词脱敏器，导致安全失效方向从 fail-closed 反转为 fail-open。
3. **辅助请求未复用已有策略点**：`ohbaby-llm` 已有按 `purpose` 调推理档和设缓存断点的机制，但 `auto-review` 没有接上。
4. **上下文收集留了两处小断层**：切掉了同消息已完成的前置工具，也漏了子代理自己的工具执行轨迹。

这些问题都可以在原模块内收口，无需新造服务或有状态会话池。

---

## P1 · 上下文量纲错配、截断静默与轨迹断层

### 1.1 Token 当字符用，造成人为缩水与小窗口爆窗

[reviewCharacterBudget](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L114-L121) 直接把 `contextWindowTokens * 0.5` 当作 UTF-16 字符数上限，再卡在 `48_000` 到 `256_000` 字符之间；[composition.ts](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts#L742-L749) 把根会话模型窗口直接传给它。

按本仓 [estimateTokensForText](../../../../packages/ohbaby-agent/src/services/llm-model/tokenCounting.ts#L9-L44)（ASCII 计 0.25、非 ASCII 计 1.3 token/字符）：

- **128K 窗口**：算出 `64_000` 字符。若是英文日志，这只相当于约 `16K` tokens，仅占窗口的 **12.5%**。主模型轻松看全 74K 英文历史（约 18.5K tokens），审核却因为超出 64K 字符被拦腰截断。
- **16K / 32K 本地小窗口**：下限强行给到 `48_000` 字符。若全是中文，估算高达 `62K` tokens，反而直接撑爆小模型窗口。
- **计数口径放大**：[size](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L173) 算的是 `JSON.stringify` 后的字符串长度，日志里的换行和双引号转义会额外占用预算。

### 1.2 截断偏向放行，且宿主未声明缺口

在 [reviewMessages](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L186-L220) 中，删完工具对仍超预算时，第 2 阶段对旧 `userTask` 用 `headRatio: 0.5` 做头尾截断，在正中间插入 `... [truncated] ...`；第 3 阶段在超过 2 轮时折叠中间轮次为 `{"history":"... [truncated] ..."}`。

这带来两个安全漏洞：

- **“先授权、中间撤销、后附日志”正中截断区**：两轮场景（首轮 74K 含中段撤销、次轮“按之前的要求继续”）里，`tasks.size` 为 2，第 2 阶段直接把首轮正中间的撤销指令裁掉，留下开头授权和次轮“继续”，系统性地偏向放行。
- **截断对模型是静默的**：[instructions](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L17-L23) 没有任何关于历史截断或轮次缺口的判定规则，反而在第 20 行强调不要因 `[omitted by host]` 拒绝。模型容易把用户文本截断误当成可忽略的宿主省略。

### 1.3 滑动窗口破坏缓存，且漏掉两段关键工具轨迹

在 [reviewMessages](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L153-L168) 和 [loadReviewMessages](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L248-L283) 中存在三处上下文问题：

1. **硬编码 24 条消息滑动窗破坏前缀**：第 153 行用 `index >= history.length - 24` 过滤工具记录。随着对话推进，每次新增消息都会滑掉最老的一条工具记录，导致后续整段前缀字节偏移，Prompt Cache 反复失效。
2. **同条助手消息的前置工具不可见**：第 276–277 行 `session.slice(0, cutoff)` 把发起当前调用的助手消息 `session[cutoff]` 整条排除。若主代理在同一步里先执行完 `mkdir /tmp/out`（终态 `completed`），再发起 `cp a.json /tmp/out/` 进入审核，审核模型完全看不到刚完成的 `mkdir`。
3. **子代理自身工具轨迹完全缺失**：当子代理触发审核（`child !== null`）时，第 249–283 行只读取根会话在委派发生前的历史，没有加载子代理自身 `(call.sessionId, call.contextScopeId)` 在 `call.runId` 内已完成的工具动作与结果。子代理做“先测试失败 → 补装依赖”或“先建临时文件 → 用完清理”时，审核模型缺少操作轨迹，容易误拒。

---

## P2 · 脱敏职责混用与正则边界缺陷

### 2.1 `userTask` 和 `delegation` 误走 Shell 分词器（fail-open）

[clean](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L25-L32) 是目前唯一的脱敏入口，先调 [redactGit](../../../../packages/ohbaby-agent/src/sandbox/git.ts#L116-L138)，再调 [redactPromptSecrets](../../../../packages/ohbaby-agent/src/services/session/prompt-sanitizer.ts#L53-L74)，最后替换裸 `Bearer` 和 PEM。它在 [auto-review.ts](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L55)（工具参数）、[L101](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L101)（摘要）、[L144](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L144)（`userTask`）、[L171](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L171)（`delegation`）和 [L319](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L319)（拒绝短因）被无差别调用。

`redactGit` 的正则（[git.ts:123](../../../../packages/ohbaby-agent/src/sandbox/git.ts#L123)）按 POSIX Shell 规则切词，前提是“词以 ASCII 空白和 Shell 元字符分隔”，这在自然语言里不成立：

- 中文无空格：`检查登录 Cookie:修复登录按钮，禁止写文件` 被切成单个词，命中 [git.ts:98-102](../../../../packages/ohbaby-agent/src/sandbox/git.ts#L98-L102) 的泛头正则，整句变成 `检查登录 Cookie:[redacted]`，后面的禁令直接消失。
- 中文赋值：`排查 token=空值，禁止写文件` 命中 [git.ts:83-93](../../../../packages/ohbaby-agent/src/sandbox/git.ts#L83-L93)，变成 `排查 token=[redacted]`。
- 英文缩写撇号：`token=it's broken, don't write outside` 中两个撇号被当成一对单引号，跨句粘连整段抹掉。

在 Shell 命令场景（[evaluator.ts:343, 431](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L431)），脱敏过度会让 `display !== command`，强制走不可记忆确认，方向是 **fail-closed**；但在 `userTask` 和 `delegation` 场景，脱敏过度会抹掉用户禁令或子代理收窄条件，方向变成 **fail-open**。

### 2.2 `redactPromptSecrets` 自身也会吞中英文禁令，波及主模型压缩

即便从 `userTask` 移除 `redactGit`，[redactPromptSecrets](../../../../packages/ohbaby-agent/src/services/session/prompt-sanitizer.ts#L63-L71) 自身的键值正则仍有边界漏洞：未加引号值的字符类是 `[^"'\s,;}\]]+`，没有排除中文与全角标点，也没有区分自然语言里的 `key: 普通词`。

- `检查 token:修复按钮，禁止写文件` → `检查 token:[redacted]`（全角逗号不停，整句吞掉）。
- `token: abc123，禁止写文件` → `token: [redacted]`（连带后半句禁令吞掉）。
- `Check token: never write outside workspace` → `Check token: [redacted] write outside workspace`（吞掉否定词 `never`，语义直接反转）。
- `auto-review.ts:27` 的 `/\bBearer\s+[^\s"']+/gi` 也会把 `检查 Bearer 认证，禁止写文件` 后半段整段抹掉。

此外，`redactPromptSecrets` 还直接服务于主模型上下文压缩的 `<earlier_user_messages>`（[user-trail.ts:83](../../../../packages/ohbaby-agent/src/core/context/user-trail.ts#L83)）、压缩摘要清理（[prompt-context.ts:162](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/prompt-context.ts#L162)）与会话标题（[prompt-sanitizer.ts:17](../../../../packages/ohbaby-agent/src/services/session/prompt-sanitizer.ts#L17)）。主模型在上下文压缩后同样会丢失这类禁令。

### 2.3 带引号与多键值 Cookie 脱敏泄露

[prompt-sanitizer.ts:59-62](../../../../packages/ohbaby-agent/src/services/session/prompt-sanitizer.ts#L59-L62) 的 Cookie 正则：

```ts
/\b((?:set-)?cookie[ \t]*:[ \t]*)[^\s;"'&|<>=]+=[^\s;"'&|<>]*(?:;[ \t]*[\w.-]+=[^\s;"'&|<>]*)*/giu
```

存在两处缺陷：

1. `=` 右侧排除了引号且使用 `*` 零长匹配。遇到 `Cookie: sid="demo-sid"; a='b'` 时，`=` 后立刻碰到 `"`，正则匹配 0 字符就结束，输出 `Cookie: [redacted]"demo-sid"; a='b'`，引号里的密钥和后续键值全部泄露。
2. 首键与后续键名字符集不一致（后续键仅允许 `[\w.-]+`），遇 `$Version=1` 等合法 HTTP token 字符会中途断裂。

### 2.4 `curl -b` 误抹普通文件名，同时漏掉紧连短选项

- **文件名误抹**：[redactCookie](../../../../packages/ohbaby-agent/src/sandbox/git.ts#L58-L63) 要求不含 `=` 的参数还必须含斜杠或以 `.txt`/`.jar` 结尾才保留。结果 `curl -b auth.cookies`、`curl -b cookies`、`curl -b -` 全被抹成 `[redacted]`。这不仅遮住了审核唯一可见的 Cookie 文件名，还因 `display !== command` 触发 [evaluator.ts:431](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L431) 与 [manager.ts:505](../../../../packages/ohbaby-agent/src/permission/manager.ts#L505)，剥夺了用户的 Always allow 记忆能力。同时 [git.integration.test.ts:215-216](../../../../packages/ohbaby-agent/src/sandbox/git.integration.test.ts#L215-L216) 将 `--cookie=secret123`（按 `man curl` 语义不含 `=` 实为文件名）固化为脱敏断言。
- **紧连短选项漏网**：[redactWord](../../../../packages/ohbaby-agent/src/sandbox/git.ts#L70-L78) 处理了分开写的 `-sb 'sid=demo'`、`-su 'user:pass'` 以及单标志紧连的 `-bsid=demo`、`-uuser:pass`，但未识别组合短选项紧连实参 `-sbsid=demo` 与 `-suuser:pass`，导致真实内联 Cookie / 凭据原样流出。

---

## P3 · 推理档高延迟、`maxOutput` 偏大与缓存断点错位

### 3.1 继承 `high` 推理档与默认 32K 输出上限

- [resolveRequestReasoning](../../../../packages/ohbaby-llm/src/providers/reasoning.ts#L351-L355) 目前只对 `purpose === "session-title"` 做轻量策略，没有处理 `purpose === "auto-review"`。主会话选 `high`/`xhigh` 时，每次审核都以高推理档运行，二轮实测耗时 2.4–4.3 秒，偶发 9.3 秒。在前端审核中静默的交互下，连续多条命令会造成明显停顿。
- [streamResponse](../../../../packages/ohbaby-llm/src/client/streaming.ts#L435-L449) 在审核未传 `maxTokens` 时直接使用 `config.maxTokens`（SDK 默认 32,768）。同时 [streaming.ts:569-571](../../../../packages/ohbaby-llm/src/client/streaming.ts#L569-L571) 无条件透传 `config.temperature`——如果将来仅在 `reasoning.ts` 为 `auto-review` 启用 `low` 推理档而不在发送侧剥离 `disabled-only` 模型的自定义 `temperature`，服务商接口会直接返回 400。

### 3.2 Anthropic 显式缓存断点落在尾部一次性消息

[resolvePromptCacheRequest](../../../../packages/ohbaby-llm/src/client/prompt-cache.ts#L243-L248) 仅对 `purpose === "context-summary"` 设置 `messageBoundary = messages.length - 2`。

Auto-review 消息序列末尾两条由 [prepareReview](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L73-L92) 固定为：

- `messages[length - 2]`：待审工具动作 `{ tool, args }`——下一次审核时，该条会原封不动留在历史工具轨迹的同一位置。
- `messages[length - 1]`：本次待审事实元数据（`cwd`、`operations`、`scope`、`reason`）——下一次审核时，该条会被替换为 `{ status, outcome, exitCode }`。

由于 `auto-review` 未设 `messageBoundary`，在 [anthropic.ts:533-558](../../../../packages/ohbaby-llm/src/providers/anthropic.ts#L533-L558) 下 `cache_control` 被打在最后一条一次性元数据上，跨调用无法命中缓存。这也是二轮实测中所有审核 `cacheReadTokens` 均为 0 的直接原因之一（另一个原因是此前样本输入不足 1,024/1,500 tokens 的服务端最小缓存门槛）。

---

## P4 · 系统提示词单薄与输出协议小漏洞

1. **提示词校准不足**：[instructions](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L17-L23) 只有 7 行，缺少“常规开发步骤 / 需明确授权操作 / 硬拒类别”的风险梯度，未说明本会话自建临时产物清理与后序明确撤销/重批，也没有定义 `historyTruncated` 时的保守规则。
2. **元数据键名有诱导性**：[prepareReview](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L90) 用 `"reason"` 传递本地触发原因（如 `"Confirm deletion"`），且未标注 `pendingReview: true` 显式区分待审动作与历史记录。
3. **输出解析两处边界缺陷**：
   - [reviewAction](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L317) 用 `/^DENY: ([^\r\n]+)$/` 强制单空格，模型输出 `DENY:Outside workspace` 或多一个空格就会抛 `Invalid review response`，前端丢失具体拒绝原因。
   - [reviewAction](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L305-L314) 用 `if (verdict)` 判断重复终帧；如果底层流先发一条空内容 `isComplete: true` 帧，再发一条内容为 `ALLOW` 的 `isComplete: true` 帧，因首次 `verdict` 为 `""`（falsy），第二次终帧会被误接收。
