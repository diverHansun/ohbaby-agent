# 实施方案

五项决定见 [00](00-discussion.md)，各阶段的通过条件见 [04](04-test-and-acceptance.md)。实施顺序建议为 Skill 搜索、两项统计、官方双点基线、推理强度、工具追加。先让两端能分别显示单笔和累计，后两项就能直接用同一套产品入口对账。

## 1. 固定 Skill 工具定义

在当前技能工具注册处同时提供固定描述的 `find_skills(query)` 和 `skill(name)`。发现工具说明何时搜索、如何取正文；已知名称时可以直接加载。两个工具共享当前会话的注册表、权限与启停条件。查询名称和短描述，优先精确名称，再匹配相关词；可复用现有 MCP 的分词排序。无结果返回空列表。执行加载时再次核对可调用性，应对搜索之后卸载或禁用技能的情况。在 scoped tool 的解析和枚举两处同步注册搜索工具，避免模型看到入口却无法执行。现有用户命令和技能资源读取仍走原入口。

目录刷新只更新注册表；只将本次匹配项作为普通工具结果加入历史。保留旧会话已经出现的查询结果和 Skill 正文，升级后首轮顶层定义变化可能产生一次冷缓存。验收 S1。[技能工具](../../../../packages/ohbaby-agent/src/skill/tool.ts) · [搜索实现参考](../../../../packages/ohbaby-agent/src/mcp/integration/mcp-tool-search.ts)

## 2. 保留 Anthropic 官方双点

沿用 `prompt-cache.ts` 现有官方路由判断。普通请求保留稳定 system 的块级标记和顶层自动标记；压缩请求保留 system 点，另一处标记在待总结历史最后一个可缓存块。新增换档控制记录不拼进静态 system，也不承接摘要指令的缓存标记。官方缓存点属于协议适配器；ZenMux 保留现有策略。此阶段主要补官方直连实测，若出站位置与现有契约不符，再沿转换链定位。验收 A1–A2。[路由策略](../../../../packages/ohbaby-llm/src/client/prompt-cache.ts) · [Messages 组装](../../../../packages/ohbaby-llm/src/providers/anthropic.ts)

## 3. 一个取数入口，两项读数

- **来源。** 由 agent 后端查询当前主会话保留的 assistant 消息和其中的 `modelRequests`。查询时显式传 `{ contextScopeId: undefined }` 选择主作用域；省略整个过滤参数会混入其他作用域。按 `requestId` 合并同一次请求的开始、首字和结束记录；实际重试有新 ID。从持久化原始 `usage` 取数，复用现有 token 一致性检查。用这项投影替换旧的内存累加器和它的清零分支。优先在状态查询时投影；若已有按会话取轻量记录的路径就复用，避免为显示两个比例读整段工具输出或另建一张累计表。实时刷新也使用同一批请求事实。
- **顺序和过滤。** 只取本主会话的 `agent-step`。最近值取最近已结束的一笔，按结束时间和稳定的历史顺序处理相同时间。只有成功完成且有可靠最终输入用量的请求进入计算；中止、恢复后判定中断、缺缓存读取字段或输入分解对不上时，单笔是未知，累计跳过。有读数的重试成功只计一次。摘要、标题和子代理排除。普通压缩保留原会话的消费记录；显式回退以保留分支为准。
- **旧记录。** 优先逐请求记录。只有整条消息没有逐请求记录时，才考虑从旧 part 元数据取一份可归属于已完成主代理步骤的完整用量。多 part 重复、归属不明或只有总 token 时，不推测单笔。既有请求与其 part 上的副本只计一次。复用导出模块的来源优先顺序，读取原始缓存分项。[请求合并](../../../../packages/ohbaby-agent/src/core/message/message-patch.ts) · [旧消息读取参考](../../../../packages/ohbaby-agent/src/services/session-export/collect.ts)
- **契约。** 保留 SDK 已有 `accountedInputTokens`、`cacheReadTokens`、`cacheReadShare` 供累计项使用，增加可空的最近请求比例；发布过渡时，旧服务端缺少新字段按未知处理。新旧客户端传输兼容。Web 状态卡片、TUI 的交互弹窗及文本呈现使用同一后端结果、相同的百分比取整，显示“最近一次请求”和“本会话累计”。空样本或未知显示 `—`。缓存累计与上下文窗口的模型切换逻辑拆开；旧模型在途请求完成后仍归入它真正所属的主会话。验收 U1–U3。[SDK 契约](../../../../packages/ohbaby-sdk/src/contract/prompt-cache-usage.ts) · [TUI](../../../../packages/ohbaby-cli/src/tui/render/status-panel.ts) · [TUI 弹窗](../../../../packages/ohbaby-cli/src/tui/components/dialog/command-panel-manager.tsx) · [Web](../../../../apps/ohbaby-web/src/ui/commands/slashCommands.ts)

## 4. 按实际请求保存换档位置

将“界面上选择的偏好”和“这一次真正发出的配置”分开。用户连续点选几次，在下一次实际请求前合并为最终选择；排队或工具循环中的请求沿用该轮已冻结的设置。扩展现有 prepared request 与持久化的请求/消息元数据，保存恢复协议历史所需的最小事实。首笔保存可比较的路由身份、有效起始档位（含省略）、历史位置。后续仅在发送设置变化时记新档位及稳定的输入边界。事实归原会话、原上下文分支和已采用的路由，凭据不进入历史。路由判断复用已有可信端点归一化规则，官方根地址与等价的 /v1 都识别为同一端点，并检查 SDK 最终访问的路径。按端点、协议、模型、鉴权方式及必要的 thinking 模式分别判断换档和工具追加能力，避免两套相互矛盾的模型判断。适配器最后生成各家字段；各处共用同一份已准备好的请求供重试。

| 协议 | 改动和回放边界 |
| --- | --- |
| OpenAI Chat Completions | 按所选模型和接口支持情况发顶层 `reasoning_effort`。工具与档位组合如被服务端拒绝，保留原错误；验收选择支持该组合的模型。 |
| OpenAI Responses | 仅在当前模型配置已经验证并显式开启会话内更新时启用。官方 API key 线路用于本次验收。在相同基线内顶层保持起始值，换档时只在下一条新用户输入前加一次 `configuration_update`，后续按原位回放。顶层返回值始终可能是初始档位。对未验证的代理或模型走原发送方式。 |
| Anthropic Messages | 只对显式启用且支持 adaptive effort 的配置开启。官方直连和中转的验收结果各自记录。用 SDK 的 beta Messages 路径及 `mid-conversation-output-config-2026-07-01`，保留顶层档位，在真实新用户输入前插入 `role: system`、`content: []` 和 `output_config.effort`。专用转换分支保留空内容控制消息，普通 system 文本合并和压缩缓存点选择均跳过该控制块。单纯 tool_result 不触发换档；保留原位置及已有签名 thinking 块。在同一段会话内固定 beta 使用方式，避免到换档时才首次改变协议条件。Sonnet 5.5 的验收模式用 adaptive。 |

具体接入点是 Context 的 `assembleModelRequest`。在序列化历史、丢失业务消息 ID 之前，按当前保留的消息 ID 或工具结果边界定位变化，再冻结同一份 `PreparedModelRequest`。保存可恢复的业务锚点，不能只存瞬时数组下标。

Lifecycle 的 `streamModelStep` 将同一份逻辑变更随 attempt 写入已有 assistant 请求记录；开始、结束事件合并到同一 ID。变更证据在成功终态同一次消息更新中保存；结束的请求会忽略后来的 patch。只有该请求成功并进入保留历史，后续才将这次变化视为已采用。失败后重试复用同一逻辑边界，只生成一次控制记录；溢出压缩触发重新准备时基于新历史重算。旧会话涉及的可选元数据同步通过 schema 验证和 SQLite 读写。[Context 组装](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts) · [准备请求类型](../../../../packages/ohbaby-agent/src/core/context/types.ts) · [生命周期](../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts)

**重建基线。** 恢复时先读取已提交的历史事实，再应用当次偏好。回退只回放保留的配置变化。旧会话没有可靠基线、切换模型路由、压缩替换了相关历史或选择无法用增量指令表达的档位（例如恢复未指定的供应商默认值）时，以当前有效状态重新建立基线。新的前缀允许有一次冷读，保留仍兼容的业务对话。

[原生输出检查](../../../../packages/ohbaby-llm/src/providers/native-state.ts)核对来源和消息投影，签名是否匹配前缀由 Anthropic 服务端判断。若重建会移动或删除签名所依赖的换档记录，应使用协议支持的历史重建方式，并保持工具调用配对。确实无法兼容时保留诊断，避免静默篡改签名内容。官网在某种压缩形式下有专门的回放约束时，以该路由支持的请求形态为限。验收 E1–E4。[请求生命周期](../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts) · [Responses](../../../../packages/ohbaby-llm/src/providers/openai-responses.ts) · [Anthropic](../../../../packages/ohbaby-llm/src/providers/anthropic.ts)

## 5. 在非空工具集上追加纯新增

首笔冻结实际发送的非空顶层工具基线，包括顺序和完整出站定义。新一笔从基线及已确认的增量还原上一笔有效工具集，再与当前有效定义比较。工具定义快照仅随基线或增量写入，普通续聊只引用已有快照。比较名称、说明、完整参数 schema、原有顺序及适配器实际发出的其他语义字段。

旧定义和相对顺序全部保留、变化仅为新名字、路由支持历史追加时，保留原顶层工具表，在发现完成后、允许新工具参与的下一次推理前加入 developer 角色的 `additional_tools`。同批只记一次，冻结新增工具当时的完整定义和出现位置，使历史可恢复。MCP 工具结果里原本只有名称时，不能拿今天的 schema 重造昨天的请求。模型按需发现 Skill 的搜索结果本身不会新增可调用工具。

工具的基线与增量也只在承载它的请求成功落库后推进。工具重连插回旧位置、压缩裁掉追加锚点但仍保留已选工具，都属于重建。保存新基线生效的历史锚点，之后的投影只读取此锚点以来的增量，回退到锚点之前仍可重放当时的有效历史。

从空集首次加载、删除、替换同名定义、原顺序改变、缺历史或路由不支持时，使用当前有效工具表重新组装基线。撤下不再适用的旧工具声明；历史上的真实调用与结果配对保留。若 effort 和工具同时变化，投影必须生成确定的顺序；重建后保留当前有效 effort。准备请求时检查输入预算，顶层基线与历史中的新增定义按实际出现次数计入；缓存命中不减少窗口占用。执行仍以当前权限与实际注册表为准。验收 T1–T3。[当前工具表](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts) · [Responses 工具转换](../../../../packages/ohbaby-llm/src/providers/openai-responses.ts)

## 兼容与回退

持久化新增的元数据为可选字段，旧会话按上述缺失规则进入正常路径。扩展消息类型时同步检查存储验证、请求准备和重放三处。协议优化按能力分别启用，发现路由不支持即可恢复顶层发送方式并建立新基线。一次联网请求失败按现有重试及请求终态处理，避免为探测能力多发一笔已可能计费的请求。实现阶段同步 SDK 契约和已有模块的数据模型说明；历史决定保留原文，本轮 00 记录取代范围。计费估算、给 ZenMux 加缓存点和通用供应商协议重写均不在本轮。

## 如何启用历史追加

已经验证支持这项能力的模型配置可以设置 `conversationUpdates: true`。未设置时沿用原发送方式。开启后，Responses 支持把换档和已有工具集的纯新增写入历史，Anthropic Messages 的 adaptive 模式支持把换档写入历史，Chat Completions 继续发送顶层档位。切换回旧设置后，下一笔请求使用当前配置重建。
