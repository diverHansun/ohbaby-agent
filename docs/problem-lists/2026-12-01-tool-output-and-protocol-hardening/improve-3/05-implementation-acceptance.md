# improve-3 实施与验收

本批从开发分支的 `542a302f` 开出 `codex/tool-output-improve-3`。初次实现见 `cc2a3c92`。

- 三个 MCP 入口在原位置给图片和音频留下简短提示。其他二进制资源按单块 10 MiB、单次响应累计 32 MiB 处理。保留 PDF 等可保存资源的原始字节。独有的结构化值进入正文，重复值只发一份。
- 成功与失败共用单条模型结果 64 KiB 的字节预算。超限时优先复用有效日志路径，否则尝试落盘。写盘结束后复核取消状态。聊天和摘要共同处理历史结果及元数据的字节上限。
- 技能的正文和资源读取上限各为 2 MiB。辅助列表最多覆盖 6 层、200 个路径，限制与路径分开记录。技能发现保留嵌套技能。
- 旧 MCP 长名与当前工具声明映射一致。调用 ID、结果和原生推理的配对沿用前两批契约。保持数组顺序和 Schema 约束，菜单写入使用既有调度器的范围锁，重开会话恢复首次加载顺序。

终审修正后全仓 preflight 通过，9,790 条测试通过，28 条按默认配置跳过。测试前先构建并复用打包产物。

## 架构审查

Pi `magpie/auto/claude-opus-5-5`（high）复核了三个批次。审查确认菜单写锁、Schema 键序和历史结果共用的字节预算符合设计。它指出技能发现会进入依赖目录，修复后复用原测试，确认依赖里的 `SKILL.md` 不会注册，正常嵌套技能仍能被发现。超限结果的既有用例也查验了下一轮的模型正文保留原预览，日志路径只出现一次。

Neon xhigh 独立复核了上述三项决策，建议先校验旧原生投影再改出站副本，只把可解析到已注册工具的名称当作历史别名，并保留取消结果的边界。用户确认采用这三项调整。

Neon xhigh 的第三批终审发现三处结果边界。旧 MCP 失败记录保留原错误前缀，正文已含的结构化值在聊天和摘要中去重。SVG 源码等 `resource.text` 按文本保留，图音块和图音 `blob` 继续跳过。原日志不可用且工具已经截断正文时，补存文件按部分结果显示。同步转换入口按用户确认的兼容规则验收。

Neon xhigh 独立复查还发现，历史错误正文已嵌入日志路径且元数据过大时，可以漏掉取消提示。修复后，回放保留完整错误正文、一次日志路径和取消提示。普通回放、摘要及调度器共 114 项定向复验通过。

## 真实模型端到端验收

三批合回 `codex/tool-output-dev` 后，在生产代码 `8deb7009` 上使用仓库已有的 E1 入口。三个端点各返回 9 次 HTTP 200，其中 8 次是实际 Agent 请求。每种协议都在 SQLite 中记录了三次成功读取和一次文件缺失错误。四次工具输入均与开始事件一致，三次成功结果均与结果事件一致。下一轮 HTTP 的调用、参数、结果和原生推理与出站投影逐项对上。关闭并重开 SQLite 后仍可续接。

| 模型 | 协议 | 验收 |
| --- | --- | --- |
| DeepSeek V4.1 Flash | Chat Completions | 通过 |
| GPT-5.6 Luna | Responses | 通过 |
| Claude Sonnet 5 | Anthropic Messages | 通过 |

旧验收器在调度器接手前就要求状态是 `running`，并把组装阶段的内部字段与 Provider 请求整体比较。改为在 `tool:start` 核对已经落库的 `pending` 和参数，在结果事件核对实际输出。准备阶段继续比较完整快照，Provider 边界比较两边都携带的消息与工具。Chat 历史回放按既有 40 字符规则核对调用和结果的实际出站 ID。早一轮真实 Chat 样本中，同一个 41 字符 ID 在 7 次请求中稳定缩短，参数和结果内容一致。现有 3 个验收辅助测试文件共 16 项通过。

脱敏证据保存在本地 `.ohbaby/test-evidence/tool-output-hardening/`。最终 E1 审计分别以 `1796228736492`（DeepSeek、Luna）和 `1796228736527`（Claude）为文件名时间戳。既有独立 smoke 类型检查仍报告 `formal-cache-live-context.ts` 和 `formal-cache-session.ts` 对旧 `abort` 选项的比较。此问题在 `5e1575a7` 已存在。

## 真实端点的协议边界

- 用现有模型配置直调 DeepSeek V4.1 Flash、GPT-5.6 Luna 和 Claude Sonnet 5。DeepSeek 的 Chat Completions 和 Luna 的 Responses 请求均保留根级 `oneOf`、`uniqueItems`，空 Schema 补为对象根。两个端点都接收了变为 `_invalid_tool_name` 的历史记录。
- Luna Responses 与 Sonnet 5 Anthropic 分别返回真实的加密推理和签名。保留原生数据，仅将第一轮工具名改成空名作为历史夹具。下一次实际请求发送 `_invalid_tool_name`，携带相同的原生数据。两端均回 HTTP 200 并正常结束。
- Sonnet 5 的 ZenMux Anthropic 端点对根级 `oneOf` 返回 HTTP 400。同一端点接受普通 Schema 和空 Schema 补成的对象根。`uniqueItems` 保留在正常请求中。保留 MCP 声明的约束；有根级组合约束的工具仍受该端点兼容范围限制。
- 编译后的 CLI 用 Luna 完成父会话 Bash 和 Glob。Bash 两条输出在 SQLite 和第 4 次请求配对，Glob 两个文件名在 SQLite 和第 6 次请求配对。这个附加 smoke 的子代理断言未通过，脚本要求已经停用的前台 `subagent_run`，当前工具用 `agent(action="spawn")` 启动后台子任务。本议题内的 Bash、Glob 结果可从本次证据单独核对。
