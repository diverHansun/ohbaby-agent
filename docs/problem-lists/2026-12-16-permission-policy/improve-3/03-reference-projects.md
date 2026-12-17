# 03 · 参考项目与外部规范对照

以下是 `improve-3` 规划期对本机参考仓库（`/Users/hansun025/Projects/code-cli/`）与 `curl` 官方规范的源码核实结论，版本固定在本次调研时的提交，用以说明哪些机制被吸收、哪些被明确排除。

## 1. 主流 Agent 自动审核实现对照

| 项目与基线提交 | 审核历史与压缩处理 | 截断与缺失语义 | 脱敏边界 | 推理档与缓存 | ohbaby 本轮取舍 |
| --- | --- | --- | --- | --- | --- |
| **Codex Guardian** `8b7448bd14` | `guardian-context/src/history.rs:1-11, 74-98` 独立保留原始历史，不受父会话压缩影响；`transcript.rs:244-253` 将任何 `compaction.summary` 改标为 Assistant（注明不具备用户授权） | `prompts/templates/guardian/policy_template.md:12-13`、`classifier_instructions.md:17` 明确提示：缺失证据不得假定无害，缺上下文须保守，禁止从缺失证据推断授权 | 不对审核输入做凭据脱敏，仅隐藏 Debug 日志原始参数与部分 MCP 加密项（`action.rs:32-65`） | `ext/guardian-reviewer/src/model.rs:28-44` 优先选 `low` 推理档，不支持时回退父设置；复用审核会话池，90 秒超时最多 3 次尝试 | **吸收**：不读 compact 摘要、保留原始用户消息、显式截断保守契约、优先 `low` 推理档。<br>**不抄**：有状态审核会话池、弹性分区分配、影子审核、90 秒多次重试 |
| **Claude Code** `cbb83593` | `query.ts:523, 743-746` → `permissions.ts:695` 读主循环压缩后的消息视图；`yoloClassifier.ts:331-344` 未检查 `isCompactSummary`，摘要被当作普通 `{"user": ...}` 喂入（缺少防“摘要洗白授权”防线） | 审核侧不独立截断，靠主循环自动压缩让 `classifierTokens / mainLoopTokens < 1.0`；真超窗在交互模式转人工、无头模式中止 | 审核输入不做凭据脱敏 | 阶段 1 关闭 thinking（`max_tokens=64`），拦截后再升阶段 2 开 thinking（`4096`）；`cache_control` 精准打在 `system`、`CLAUDE.md` 与动作块末尾 | **吸收**：审核窗口按 Token 计、不低于合理可用范围、缓存断点落在可复用动作块。<br>**不抄**：消费主循环压缩摘要、两阶段 XML 分类器、远程实验开关、每工具自定义投影 |
| **DeepSeek Harness** `bb6cdc3826` | `packages/experimental/auto-review/src/index.ts:282, 418, 481` 保留会话顺序，压缩摘要以 `checkpoint` 角色标出，明确规定不能授予权限（`:73`）；`:75` 明确后序撤销或替换才使旧限制失效 | 不独立裁剪，强调冲突或范围歧义时 fail-closed；明确清理本会话工具事实证明自建的对象属低风险常规步骤 | 不对审核输入做凭据脱敏，策略将“外泄凭据”列为 `high` 风险一律拒绝 | 保持每次审核消息严格成为下次审核的字节级前缀（连上次待审动作原样留在原位）；`temperature: 0`；`allow` 禁写理由 | **吸收**：纯追加稳定前缀（移除 24 条滑窗）、明确后序撤销/替换规则、会话自建临时文件清理校准。<br>**不抄**：完整工具 schema 跟踪、风险分级 JSON 协议、拒绝转人工 |
| **MiniMax Code** `787f87af` | `local-runtime-v2/.../facade.ts:910-949` 仅取最近 3 条用户消息（每条首尾截到 500 字）+ 最近 5 条混合消息（含工具结果），送往云端网关 | 极小硬截断窗口，且直接复制工具输出正文给分类器 | — | 云端网关 60 秒超时，将 block/confirm/timeout 统一映射为 `ask` | **反面教材**：实测本机 120 个真实编码会话里，至少 5 轮的会话用户消息中位数为 7、p90 为 29，短消息（“继续/ok”）频繁出现。只留最近 3 条会同时引发丢旧禁令（误放行）和丢旧授权（误拒绝），且引入工具输出会打开 Prompt Injection 入口 |
| **Step-Code** `e1f1f19b` | 无同类自动审核器；`coding-agent/src/step/secret-redaction.ts:40-84, 289-351` 用于反馈打包与压缩保留证据的脱敏 | — | 结构化字段优先收集候选再遮盖；但第 75 行头字段直接匹配至行尾，同样会在自然语言里吞掉后续中文禁令 | — | **验证结论**：自然语言脱敏不能沿用整行/Shell 词法头匹配，必须按 L1 Shell 与 L2 自然语言分层隔离 |

## 2. 为什么选方案 B′ 极简版（而非 5K 二级预算或会话池）

- **单层 Token 预算 + 当前 Run 纯追加优于 5K 独立小窗口**：ohbaby 的审核工具记录已经剥离了文件正文、搜索结果和命令输出，每对 `{ tool, args(omitted) } + { status, outcome, exitCode }` 仅约 50–100 tokens。一个普通 Run 即使跑 30 次工具，也不过 ~2–3K tokens；若再单设 5K 二级预算或 24 条滑窗，只会平白增加游标状态、提前触发前缀失效。直接用单层总 Token 预算兜底，平时纯 Append-only 追加，撞总预算时再从最老工具对整对淘汰，最简单且对 Prompt Cache 最友好。
- **为什么不跟随主会话压缩视图**：ohbaby 主模型压缩后的 `<earlier_user_messages>` 有 `trailLimit` 上限且优先保留新消息（先丢最旧禁令），同时与 `<context_summary>` 拼在同一段文本里（`core/context/serializer.ts:146`）。如果审核也读压缩视图，一旦主模型压缩丢了第 1 轮禁令，两道防线会同时失效。Codex 专门让审核历史独立于父压缩，正是为了保住第二道防线的独立性。
- **为什么 `low` 推理档单阶段优于 Claude Code 两阶段**：二轮实测中 `gpt-6.1-terra` 11,222 token 输入耗时 1,379 ms，反比 451 token 输入的 1,921 ms 更短，说明延迟大头在推理档和往返而不是 prefill。ohbaby 已在宿主侧用确定性代码算好 `BoundaryFacts`（`realpath`、缺失父目录、Git 远端），将审核请求降到 `low` 推理档即可兼顾低延迟与跨轮/软链识别，无需维护两套阶段提示词和回退链路。

## 3. `curl -b / --cookie` 规范与本机实测核验

依据 [curl 官方手册 `--cookie`](https://curl.se/docs/manpage.html#-b) 及官方参数解析实现 [`src/tool_getparam.c`（`case C_COOKIE`）](https://github.com/curl/curl/blob/master/src/tool_getparam.c)：

> If no '=' symbol is used in the argument, it is instead treated as a filename to read previously stored cookie from. … If the file name is exactly a minus ("-"), curl instead reads the contents from stdin. If the file name is an empty string ("") … activate the cookie engine without any cookies.

调研期在本机 `/usr/bin/curl 8.7.1` 上针对本地回环 HTTP 回显服务的隔离实测验证了以下行为：

- `-b cookies`、`-b auth.cookies`、`-b -`、`-b ""` 均不发送任何内联 `Cookie:` 请求头；
- `-b ./test=a` 因含 `=`，即便看起来像路径，仍会被 `curl` 当作内联 Cookie 发进请求头；
- `-sbsid=demo`（组合短标志紧连实参）确实会发出 `Cookie: sid=demo` 请求头。

因此，`sandbox/git.ts` 中 `redactCookie` 直接以 `data.includes("=")` 判定，与 `curl` 真实运行时语义完全同构，同时补齐 `-sbsid=demo` / `-suuser:pass` 紧连短选项脱敏。
