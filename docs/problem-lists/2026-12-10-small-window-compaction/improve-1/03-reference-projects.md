# 参考项目（improve-1：小窗口下的压缩）

> 2026-12-10 由子代理只读调研 `code-cli/` 下五个项目，并参考仓内已有对照记录 `docs/problem-lists/2026-10-10-compact-cache-and-tool-output/plan/discussion-notes.md`。路径相对 `/Users/hansun025/Projects/code-cli/`。另有用户在单独的 astra 会话中对比了 8 个项目，结论与本文一致。

---

## 1. 对照表

| 项目 | 窗口太小时 | 摘要请求 | 摘要输出 | 近期尾段 | 触发 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| pi | 不预检、不报错；输出被夹到 1 照样发出，最后看到 provider 的溢出报错（`pi/packages/ai/src/api/simple-options.ts:15-35`） | 精简系统提示（两句话），不带工具，历史序列化成一段文本，工具结果截到 2,000 字符（`coding-agent/src/core/compaction/compaction.ts:684-755`） | 模型最大输出，按剩余空间夹紧，思考算在里面 | 固定 20K（`compaction.ts:126-130`） | `tokens > window − 16384` |
| opencode | 无「模型太小」提示 | 先复用整个请求以共享缓存；放不下退回不带工具的文本记录，分五级裁剪（`packages/core/src/session/compaction.ts:609-690`、`735-818`） | 按剩余空间缩放，下限 1,024 | 现行 15K；旧路径按可用空间的 25% | `window − max(15%, 16K)`，32K 以下只留 15% |
| codex | 「ran out of room in the model's context window. Start a new thread…」（`codex-rs/protocol/src/error.rs:157`） | 主系统提示，不带工具 | 不设上限 | 20K 只用于保留用户原话 | `min(配置, 90% 窗口)` |
| claude-code | 「Conversation too long to summarize… start a new session」（`src/services/compact/compact.ts:300`） | 主路径复用整个请求共享缓存；备用路径精简提示、关思考 | 备用路径固定 20K | 普通压缩无固定尾段 | `window − min(maxOut, 20K) − 13K` |
| kimi-code | 连续溢出 3 次后报错 | 复用主请求 | `min(window, 128K)`，按剩余空间夹紧，思考在里面 | 消息数加窗口占比 | 85%，或剩余 < 50K（大于窗口时忽略） |

16K 窗口下五个项目都跑不起来（子代理按代码推断）。

---

## 2. 本议题的取舍

| 做法 | 借鉴 | 不借鉴及原因 |
| :--- | :--- | :--- |
| 窗口太小就明确报错（W3） | codex、claude-code | pi 的静默放行：用户只看到 provider 报错，不知道原因 |
| 摘要请求复用普通请求（W4） | claude-code、opencode 的主路径 | pi 的精简请求：省约 12K，但要新写序列化路径，丢掉缓存命中；按 W6 调小输出后已能放下 |
| 摘要输出不超过可用空间，思考算在里面（W6） | opencode、pi、kimi | — |
| 尾段按可用空间比例（W7） | opencode 旧路径、kimi | pi、opencode 现行的固定值：小窗口里尾段大于整个可用空间 |
| 触发保留提前量（W10） | — | 参考项目都只用单一阈值；ohbaby 实测去掉提前量会丢 27 个未摘要片段，所以保留并调小 |
| 摘要请求放不下时删最旧组（Mode A 保留） | 五个项目都有等价做法 | — |
