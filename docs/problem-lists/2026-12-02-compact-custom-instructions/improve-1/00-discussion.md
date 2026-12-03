# 讨论记录与已确认要点

> 2026-12-01 至 12-02 与用户讨论确定，本文各项均已确认。讨论过程见压缩摘要质量议题的[方向讨论与决定记录](../../2026-12-01-compact-summary-quality/overview-direction-and-decisions.md)第 4 节 Q6 和第 5.3 节，正式方案见 01 至 04。
> 路径除注明外，相对仓库根目录。

## 1. 背景与动机

手动压缩时，用户往往知道这次最想保住什么，比如“数据库迁移的步骤和回滚方案”。CC、ZCode、kimi-code、pi 都允许在 `/compact` 后面附一句说明，拼进压缩提示词。ohbaby 现在做不到：TUI 的 `/compact` 把第一个不带横杠的词当成会话 ID；Web 的手动压缩面板只有一个按钮。

## 2. 已确认：目标与范围

| 决策项 | 结论 |
|---|---|
| 做不做 | 做，新功能 |
| 端 | TUI 和 Web 都做，放在同一个议题里 |
| TUI 入口 | `/compact 说明文字`。和 CC、pi、kimi-code、ZCode 一致：`/compact` 后面的全部文字（第一行剩余的原文加换行之后的内容）原样当说明；只压缩当前会话；`force` 固定为 true |
| TUI 的参数 | 原来的 `--force` 和 `--no-force` 都当作说明，手动请求固定用 `force: true`。原来的 `--session_id`、`--session-id` 及其值也当作说明。命令帮助和发布说明都要告诉用户只压缩当前会话 |
| 裸写会话 ID | 不再按会话 ID 处理，当成说明 |
| TUI 解析实现 | 不写解析函数，直接用 `invocation.rawArgs` 和 `invocation.body`，原文不丢；共用的 `parseSessionIdArg` 只剩 `/resume` 在用，不动 |
| REST／SDK | `force`、`sessionId` 照旧可用，它们不经过斜杠命令 |
| Web 入口 | 只在现有手动压缩面板里加一个可选的单行输入框，提示文字 “What to keep (optional)”（Web 界面是英文）。样式平铺，不用标签或卡片 |
| Web 预填 | 不做。在 Web 输入框打的 `/compact` 后面的文字被丢掉，这是有意为之 |
| 拼进提示词的位置 | 规则之后、结尾“不调用工具”提醒之前。前面加一个标题说明这是用户对这次检查点的补充要求，并写明“在上面规则的基础上照做，格式不变” |
| 缓存 | 对话历史不变，只有最后一条压缩指令变化，不影响前缀命中 |
| 自动压缩 | 不带说明 |
| AGENTS.md 常驻说明 | 不做 |
| 保存 | 不保存说明原文，日志只记“有没有说明”和长度 |
| 长度 | 不单独限制，靠压缩请求已有的容量保护。已知后果：说明特别长时可能触发“从最老的消息组开始删”，丢掉一部分没被总结的历史（现有机制会在摘要里注明丢了多少） |
| 关键改动清单 | 用户要求写入 02，只列承重项 |
| 字段名 | 所有层统一叫 `instructions` |
| 空说明 | 去掉首尾空白后为空，视同没有说明 |
| 日志位置 | 两处：`context.compaction.started` 事件记 `instructionsLength`（TUI、Web、SDK 三个入口都经过）；`command-record` 的 `compactSession` 记 `hasInstructions` 和 `instructionsLength`（覆盖 REST、SDK）。都按去掉首尾空白后的长度记 |
| 类型不对的说明 | REST 和 JSON-RPC 收到合法请求，但其中的 `instructions` 不是字符串时，只忽略这个字段，继续压缩。无效 JSON 仍按协议入口的现有规则返回 HTTP 400 |
| OpenAPI | 给 compact 路由补 requestBody，`force` 和 `instructions` 一起写 |
| Web 输入框交互 | 放在按钮上方；按 Enter 等于点按钮；点压缩后面板照现有逻辑关闭，再打开时输入框为空；压缩进行中再打开面板，输入框和按钮都禁用 |
| `parseForceArg` | 只有 `/compact` 在用，参数去掉后删除 |

## 3. 已确认：边界（不做的事）

| 项 | 结论 |
|---|---|
| 自动压缩带说明 | 不做 |
| AGENTS.md 里的常驻压缩说明 | 不做 |
| 保存说明原文、在界面回放 | 不做（kimi-code 会保存并回放，本议题不跟） |
| 单独的长度上限 | 不做 |
| Web 从输入框的 `/compact 文字` 预填面板 | 不做 |
| 用钩子或配置整体替换压缩提示词（opencode 插件钩子、codex 的 `compact_prompt`） | 不做 |

## 4. 已确认：与关联议题的关系

- [压缩摘要质量优化](../../2026-12-01-compact-summary-quality/README.md) 是前置。它的 improve-1 重写了 `COMPRESSION_PROMPT`，在规则之后、结尾提醒之前留出插入位置，但本身不写拼接代码。本议题把那个常量拆开、加拼接函数。
- [压缩缓存与工具输出](../../2026-10-10-compact-cache-and-tool-output/README.md) 定下的手动压缩流程、容量保护、原子提交都不变。

## 5. 参考项目

CC、ZCode、kimi-code、pi 都支持，都只用于手动压缩，都拼在提示词末尾。CC 和 ZCode 放在结尾提醒之前，CC 和 pi 不保存原文。详见 03。

## 6. 用户确认记录

| 日期 | 确认内容 |
|---|---|
| 2026-12-01 | 做；TUI 和 Web 都做；Web 只在手动压缩面板里填（可选）；TUI 用 `/compact 说明文字`；自动压缩不带；不在 AGENTS.md 写常驻说明；不存原文，日志只记有无和长度；不单独限制长度 |
| 2026-12-02 | 拆成独立议题；02 写关键改动清单，只列承重项 |
| 2026-12-02 | Web 输入框：单行，提示文字 “What to keep (optional)”；`/compact <会话ID>` 不再按会话 ID 处理 |
| 2026-12-02 | TUI 解析对齐参考项目：去掉 `/compact` 的全部参数，后面的文字原样当说明，只压当前会话 |
| 2026-12-02 | 字段名、空说明、日志两处、非字符串静默忽略、OpenAPI 补 `force`、Web 输入框交互、删除 `parseForceArg`，全部按建议 |
