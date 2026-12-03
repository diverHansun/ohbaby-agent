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

脱敏证据保存在本地 `.ohbaby/test-evidence/tool-output-hardening/`。最终 E1 审计分别以 `1796228736492`（DeepSeek、Luna）和 `1796228736527`（Claude）为文件名时间戳。当时的独立 smoke 类型检查报告 `formal-cache-live-context.ts` 和 `formal-cache-session.ts` 对旧 `abort` 选项的比较。此问题在 `5e1575a7` 已存在。

## 真实端点的协议边界

- 用现有模型配置直调 DeepSeek V4.1 Flash、GPT-5.6 Luna 和 Claude Sonnet 5。DeepSeek 的 Chat Completions 和 Luna 的 Responses 请求均保留根级 `oneOf`、`uniqueItems`，空 Schema 补为对象根。两个端点都接收了变为 `_invalid_tool_name` 的历史记录。
- Luna Responses 与 Sonnet 5 Anthropic 分别返回真实的加密推理和签名。保留原生数据，仅将第一轮工具名改成空名作为历史夹具。下一次实际请求发送 `_invalid_tool_name`，携带相同的原生数据。两端均回 HTTP 200 并正常结束。
- Sonnet 5 的 ZenMux Anthropic 端点对根级 `oneOf` 返回 HTTP 400。同一端点接受普通 Schema 和空 Schema 补成的对象根。`uniqueItems` 保留在正常请求中。保留 MCP 声明的约束；有根级组合约束的工具仍受该端点兼容范围限制。
- 编译后的 CLI 用 Luna 完成父会话 Bash 和 Glob。Bash 两条输出在 SQLite 和第 4 次请求配对，Glob 两个文件名在 SQLite 和第 6 次请求配对。初次运行时，这个附加 smoke 的子代理断言未通过，脚本要求已经停用的前台 `subagent_run`，当前工具用 `agent(action="spawn")` 启动后台子任务。本议题内的 Bash、Glob 结果可从本次证据单独核对。

## 本机 Magpie 复验

通过本机 Magpie 的 Anthropic Messages 接口，给 Sonnet 5.5 和 Opus 5.5 分别发送三种工具声明：根级 `oneOf`、把相同约束放进 `if/then`、普通对象。六次请求均返回 HTTP 200，模型均调用 `lookup` 并传入 `{"path":"/demo"}`。继续使用原始根级声明回送工具结果，两种模型都在下一轮答复中引用了结果标记。Magpie 的 Sonnet 5 也接受原始声明，按要求传入 `{"id":"ALPHA"}`，随后读到了工具结果。

另外用项目的 Anthropic 流式适配器在上述三条 Magpie 路由各跑两轮。6 个实际出站请求里的 Schema 都与原始声明一致，均返回 HTTP 200。三条路由都按要求传入 ID，并在下一轮引用了新生成的工具结果标记。脱敏记录见 `.ohbaby/test-evidence/tool-output-hardening/magpie-claude-schema-stream.json`。

这说明已有的 400 与实际路由有关，不能据此推断所有 Anthropic 端点都会拒绝根级组合。开发分支继续向模型发送原始约束。ZenMux Sonnet 5 的根级限制仍按前一节的实测记录。

独立的 Agent Loop 和 Formal Cache 两套 smoke 类型检查均通过。验收程序从 SDK 提供的选项中选择拒绝，找不到拒绝选项时仍会中止运行。审批夹具补齐会话、调用、消息、根会话和创建时间后，相关单元与集成测试共 15 项通过。

子代理 smoke 改用后台 `agent(action="spawn")`。父会话收到启动回执后，验收器等待子任务完成，按子会话 ID 核对它实际执行的命令。Magpie Sonnet 5.5 的 Chat Completions 路由通过了两组真实 CLI 验收：`shell-glob` 发出 8 次请求，`network` 发出 7 次请求。每组均有父、子各一次审批。父 Bash、父 Glob 和子 Bash 的参数及五个输出标记在落库记录与实际出站请求中对应。两组均等到后台结果投递状态为 `processed`。第 8 和第 7 次请求分别携带匹配的启动回执和同一次后台任务的报告。证据保存在 `.ohbaby/test-evidence/process-tools/`。

内置浏览器连接编译后的 Web 应用，使用 Magpie Sonnet 5.5 读取隔离工作区的 `note.md`。展开工具卡后可见路径及原文两行，模型答出 `PUFFIN-7319` 和 `Lin`。同一对话随后通过 `agent(action="spawn")` 启动子代理；页面先出现启动回执，随后收到子代理读出的 Owner，刷新后仍可见。SQLite 分别记录父会话读取、后台启动、子会话读取三次成功调用。按调用 ID 比对真实 Anthropic 请求，三次结果分别出现在第 3、5、7 个请求中，本次网页验收的 8 个请求均返回 HTTP 200。

重启隔离的 Web 服务，重新打开同一会话，再由后台子代理读取一个新文件。父会话显示的随机校验码与文件内容相同。SQLite 中只有子会话读取了该文件，投递状态为 `processed`。

Carbon（`magpie/auto/gemini-4-carbon`，medium）复查了父会话收到后台报告的请求，以及请求里的工具调用与结果怎样配对。验收器改为直接按同一请求中的 ID 和实参配对，两组真实 smoke 重跑通过后，Carbon 终审放行。

## 与提示缓存适配合并后的验收

基于主线 `117a748d` 解决五处冲突。技能继续通过 `find_skills` 按需发现，技能摘要截断保留完整 Unicode 字符，MCP 搜索使用共享搜索实现并保留稳定排序。Responses 在历史里按位置追加新工具，基础工具和新工具使用相同的 Schema 转换。Messages 保留推理档位更新、缓存断点与原生工具回放。

- 默认测试通过 9,828 项，28 项按配置跳过。构建、全仓类型检查和格式检查均通过。
- 通过项目既有 E1 验收，DeepSeek Chat、Luna Responses 和 Sonnet Messages 各完成 9 个 HTTP 请求。三条线路都验证了工具参数、SQLite 落库、下一轮出站请求、文件缺失后恢复以及重开会话后续聊。编译后 CLI 的 Magpie 后台子代理 shell/glob 验收通过。
- 三种协议另跑 12 个真实缓存请求。回放工具结果时，官方 Chat 的缓存读取为 7,680 / 7,843 个输入 token，官方 Responses 为 7,822 / 7,876，Magpie Messages 为 18,026 / 18,122。三者的 SDK 用量与上游流式回包逐笔吻合。官方 Chat 顶层换档那一笔读到 0，下一笔恢复。Responses 在同一段历史里追加了新工具和推理档位。Messages 的本轮数据来自 Magpie。
- 内置浏览器打开编译后的应用，通过 Magpie Sonnet 5.5 读取隔离工作区文件，正确显示其中的校验码。Web 的 `/status` 显示这次会话的最近一次请求命中率为 99%，累计为 96%。
