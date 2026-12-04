# 三个 SDK 入口能传哪些媒体

2026-12-04 用本机安装的 OpenAI JS 7.13.0、Anthropic JS 0.124.0 发请求。直连按本地测试清单选供应商，凭证由配置的本地环境读取。Magpie 使用本机 3425 端口的 Chat、Responses 和 Messages 入口。当日模型目录列出 145 个 ID。截图里的两个模型和目录里的旧款 GPT-4.1 都实际调用过。

[逐条记录 TSV](probe-records.tsv) 包含 12 月 4 日的 119 条记录，以及 12 月 3 日的 117 条基线。行数包含准备工具调用、对照和重测，不等于独立模型数或 HTTP 请求数。实际答案栏保留简短合成答案、可提取的数字或 NO_MEDIA；横线表示没有摘录答案。空白表示没有收录相应字段。探测直接请求 SDK；产品里的按钮、调度、持久化和 Windows 路径须另行验收。

## 先查接口能得到什么

Magpie 的模型目录有 `modalities.input`。本日 `auto/gemini-4-argon` 列出 image、audio、video，`auto/gemini-4-neon` 只列 text、image。目录没有按 Chat、Responses、Messages 及用户输入、工具结果分别描述这些能力。直接请求 OpenAI 的 `GET /v1/models/gpt-4.1`，只返回 id、created、object、owned_by 和 shutdown_date。该模型的视觉能力已用两个协议验证。缺字段不能据此判为不支持。

设置完成或切协议时，产品立即查目录，记录声明，缺项记为 `unknown`。下面的图片、音频和视频由开发者在检查协议适配时发给测试端点，用来核对写进请求的媒体有没有真正送达。

Magpie 的 `native_endpoints` 也值得区别看待。目录给 `copilot/gpt-4.1` 列出原生 Chat，给 `codex/gpt-6.2-sol` 列出原生 Responses。经 Magpie 转译，这两款模型实际在三个入口都读对了图片。用这个字段筛掉剩下的入口，会漏掉已经能用的组合。

## SDK 合同

| 协议 | 用户输入 | 工具结果 |
| --- | --- | --- |
| Chat Completions Compatible | 图片用 `image_url`。音频模型可接收 `input_audio`，标准音频数据为裸 Base64 加格式。部分兼容供应商自行增加 `video_url`。 | SDK 的 `tool.content` 是字符串或文字块。图片实测用带 ID 的工具文字结果加紧随的、注明来源的图片消息。 |
| Responses | 图片用 `input_image`。本机 SDK 虽导出了 `ResponseInputAudio`，普通消息的 `ResponseInputContent` 联合类型列的是文字、图片、文件。百炼接受的音视频字段按供应商扩展处理。 | `function_call_output.output` 支持字符串或文字、图片、文件块。百炼实测拒绝在这里放 `input_audio` 和 `input_video`。 |
| Anthropic Messages | 图片用 `image`，测试采用 base64 source 和实际 MIME。测试中的视频块属于特定端点的扩展。 | `tool_result.content` 原生支持图片；标准类型没有通用音频块或视频块。某网关能读同级视频，另一个端点用相同写法读错。 |

版本与可接受的字段可对照本机两个 SDK 的 `resources/chat/completions/completions.ts`、`resources/responses/responses.ts` 和 `resources/messages/messages.ts`。协议文档见 [OpenAI 工具调用](https://developers.openai.com/api/docs/guides/function-calling)、[OpenAI 音频指南](https://developers.openai.com/api/docs/guides/audio)和 [Anthropic 视觉指南](https://platform.claude.com/docs/en/build-with-claude/vision)。

## 图片 · 用户发图与实际工具回图

下表“通过”要求从像素读出随机答案。工具测试分两步，先让模型发起工具调用，再使用服务端给出的 ID 交回图片。请求文字和工具名都没有答案。

| 连接和模型 | Chat | Responses | Messages |
| --- | --- | --- | --- |
| OpenAI 直连 GPT-4.1、GPT-4.1-mini | 两模型的清晰字体用户图、工具图都通过 | 同左 | 未测 |
| 百炼直连 Qwen3.8 Flash、Qwen3.8 Omni Flash | 两模型均通过 | 两模型均通过 | 两模型均通过 |
| Magpie 的 codex/gpt-6.2-sol、auto/claude-haiku-5-5、copilot/gpt-4.1 | 三模型均通过 | 三模型均通过 | 三模型均通过 |

Magpie 的 18 个组合共 27 次 HTTP 请求，18 个答案都正确。直连数字测试 28 个组合共 42 次请求，25 个答案完全正确。其余 3 个都出现在 GPT-4.1 的点阵字体样本；同一模型换清晰字体后，两个协议、两种来源全部读对。

另用三块随机颜色做流式对照。GPT-4.1 在 Chat 和 Responses 各读对一张。DeepSeek V4 Pro 的 Chat 返回 HTTP 200，流正常结束，答案为 NO_MEDIA。该样本没有验证这条路线的视觉传输。

## 音视频 · 同一模型切协议

音频念出六位数；无声视频先后显示两个四位数。读对音频数字或按顺序给出两个画面的数字才算通过。表中“旁附”指保留原工具 ID 和文字结果，在当前请求紧邻位置放带来源说明的媒体。会话仍只记一次工具结果。

| 连接与协议 | 用户音频 / 视频 | 工具音频 / 视频 |
| --- | --- | --- |
| 百炼 Qwen3.8 Omni Flash · Chat | 两项通过 | 两项旁附通过 |
| 同模型 · Responses | 两项通过 | 原生工具输出两项都报 400。改用带调用 ID 的文字结果和后续媒体，两项均通过 |
| 同模型 · Messages | 音频 400，视频通过 | 音频、视频都未读对。增加输出预算并确认正常结束后，视频仍给出错误数字 |
| Magpie Gemini 4 Argon · Chat | 两项通过 | 两项旁附通过 |
| 同模型 · Responses | 两项均返回 NO_MEDIA | 把扩展音视频块直接放进工具输出，两项都返回 NO_MEDIA |
| 同模型 · Messages | 音频 NO_MEDIA，视频通过 | 把扩展音视频块直接放进工具结果，两项都返回 NO_MEDIA。视频放到同一条消息中、紧跟工具结果并标出调用 ID 后读对 |

另测 Magpie Gemini 4 Neon。Chat 和 Messages 视频请求被网关明确拒绝，原因是当前路由组没有接受视频的成员。另有多次 429，其中一些发生在取得工具 ID 之前。限流、预算耗尽、错答、明确拒绝和读对分别记录。12 月 3 日部分同名路线曾读对，两个日期的观测都保留。

## 并行回图 · 内容读对也可能配错文件

先经 Magpie Chat 让模型真的并行调用两次工具，分别读取标为 left 和 right 的两块色板。收到两个 ID 后，把同一批历史改用三个协议分别回放，不在文本中透露颜色。

- `codex/gpt-6.2-sol` 和 `copilot/gpt-4.1` 的 Chat 旁附逐图带来源，即使图片逆序也答对。把原生工具结果逆序、只保留协议 ID 时，两个模型在 Responses 和 Messages 上都把左右答案答反。
- 用同一组图和同一对 ID，在 `copilot/gpt-4.1` 上做控制。Responses 和 Messages 均在顺序一致时答对。逆序加来源文字也答对；逆序且没有来源文字时两者都答反。该结果定位到这组请求的行为，不能据此断定问题出在模型还是网关转译。

建议正式适配按模型发起调用的顺序组装同批结果，并在每组媒体旁标明来源。保留两图配对用例作为回归验证。

## 12 月 3 日基线

117 条记录覆盖 OpenAI、百炼、智谱、DeepSeek、ZenMux、Magpie，其中 24 条走流式，6 条是实际两轮图片工具调用。ZenMux 的 Claude Sonnet 5 在 Messages 工具回图中读对；百炼 Qwen3.8 Flash 在 Chat 工具回图中读对，同名模型经 Magpie 的一条路由返回 200 却没读对。智谱样本只读对部分视频内容。完整条件见逐条记录。

## 切换模型后的历史图片

已确认的历史重放、工具失败和缓存规则见[讨论记录 §2.4–2.5](00-discussion.md)。

独立分叉已有[会话存储约定](../../../services/session-storage/goals-duty.md)：分叉保留历史记录，使用自己的目录，读取源目录须获外部读取授权。原会话永久删除时，其快照一起清理。若以后要让分叉在原会话删除后仍持有图片，需要专门修改这条产品约定。
