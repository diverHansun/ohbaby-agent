# 后端多模态实测 · 2026-12-04

测试使用这次 worktree 的应用流式客户端，以及独立启动的本机 daemon。样本由测试机生成，图片写着 2465，无声视频前后两张卡片分别写着 2465、8749，录音念出 994179。请求里的文字没有这些答案。第一次请求里的工具调用 ID 都来自模型。以下数据属于这次测试的具体线路。

## 三种协议实际读到了什么

| 供应商、模型 | 协议 | 用户直接发送 | 模型调用工具后回传 |
| --- | --- | --- | --- |
| OpenAI 直连 GPT-4.1 | Chat、Responses | 两条都读对图片 | 两条都读对图片 |
| ZenMux 直连 Claude Sonnet 5 | Messages | 读对图片 | 读对图片 |
| Magpie · Copilot GPT-4.1 | Chat、Responses、Messages | 三条都读对图片 | 三条都读对图片；并行两次调用时，也都正确区分了左右图 |
| 百炼直连 Qwen3.8 Omni Flash | Chat、Responses | 读对录音和视频 | 读对录音和视频 |
| 同一百炼模型 | Messages | 视频读对；音频 400 | 视频回答 NO_MEDIA；音频 400 |
| Magpie · Gemini 4 Argon | Chat | 读对录音和视频 | 读对录音和视频 |
| 同一 Magpie 模型 | Responses | 录音、视频均未读对 | 录音、视频均未读对 |
| 同一 Magpie 模型 | Messages | 视频读对；录音答错 | 视频读对；录音回答 NO_MEDIA |

音视频测试曾遇到两次模型在正确答案旁写出序号或时间码，早期比较器把它们当错答。复测时按顺序检查两组四位数字，两个样本都通过。每条记录也保留模型的原回答，供核对。

## 带图前缀和实际缓存

在每条配置上，用一段新生成的长前缀发图，再追加一轮追问。诊断脚本在网络发送前对系统提示、工具定义、缓存键和每条历史消息取散列。缓存量从模型流的最终用量报告读取。三个数字分别是首次读取的缓存、追问时的输入总量和追问读取的缓存，单位均为 token。

| 入口 / GPT-4.1（另有注明除外） | 首次缓存 | 追问输入 | 追问缓存 | 核对最终请求 |
| --- | ---: | ---: | ---: | --- |
| OpenAI 直连 Chat | 0 | 2456 | 2304 | 旧消息精确匹配 |
| OpenAI 直连 Responses | 0 | 2461 | 0 | 两次独立复测的前缀都匹配，后续请求都报告 0 |
| Magpie Chat | 0 | 2458 | 2304 | 旧消息精确匹配 |
| Magpie Responses | 0 | 2459 | 2304 | 旧消息精确匹配 |
| Magpie Messages | 0 | 2460 | 2304 | 旧消息精确匹配 |
| ZenMux Messages / Claude Sonnet 5 | 0 | 4031 | 4015 | 现有策略将缓存标记移到新末尾。只排除该标记后，旧消息和媒体逐条匹配。 |

## 从远程客户端经过 daemon 的验收

每次启动独立 daemon、SQLite、工作目录和 MCP SDK v2 stdio 服务，通过远程客户端提交普通会话。后端发出的媒体块与供应商返回的缓存用量一起记录。测试结束后自动清理临时目录。

- **读图和重开。** OpenAI 直连 GPT-4.1 Chat、Magpie GPT-4.1 Responses 和 Messages 均调用了内置 `view_image`。第一次只答图片末两位 65。随后把原文件替换成内容 8749 的另一张图，关闭 daemon，重开同一会话，再问原图的前两位。三条线路都直接回答 24。这轮的缓存读取分别为 9728、0、8704。
- **压缩后的追问。** OpenAI 直连 GPT-4.1 在一段超过 2 万 token 的会话里完成压缩。存入 SQLite 的摘要含旧图的快照路径。模型按路径调用 `view_image`，调度器沿用现有会话系统目录的读权限，测试客户端只为这份快照选择“允许一次”。模型读回 24，该步缓存读取 8704 token。首次无人回应审批时，请求等到测试超时。
- **MCP 回图与音视频。** Magpie GPT-4.1 Responses 读对 MCP 图。百炼 Qwen Omni Chat、Magpie Gemini Argon Chat 都直接读对 MCP 返回的 WAV。Magpie Gemini Argon Messages 读对内嵌 MP4 的两个画面。已通过的用例均检查 SQLite 中原工具结果有快照引用，文件确实存在，数据库没有媒体正文。
- **同一会话切换模型。** 通过远程客户端的模型切换接口，先用 Magpie Gemini Argon 听 MCP 录音，只回答末两位 79。切到 Magpie Copilot GPT-4.1 后问一道算术题，答 7，这一轮实际 HTTP 请求里没有音频块。切回 Argon 后，模型直接从原录音答出此前没有写进聊天的前两位 99，全程只有一份 WAV 快照。两次发给 Argon 的音频字节都与原始 WAV 完全一致。此用例在隔离的后端模型库分别写入“支持音频”和“不支持音频”的路由声明，两个模型调用和协议请求都走真实网关。
- **MCP 按需读。** Magpie GPT-4.1 Chat 收到 chosen、other 两个资源链接时，MCP 服务端记录的读取次数是 0。下一轮用户只选 chosen，模型显式调用 `mcp_resource`，读对图上的 2465。服务端最终只收到一次 chosen 读取。

## 本批实现的范围

用户消息和工具结果已经可以经后端送入模型。本次 daemon 验收使用现有客户端发文字触发读图和 MCP；用户直接发送媒体的协议验收走应用自己的流式客户端。Web 别针、TUI `/upload` 以及音视频 `@/` 交互留到后续批次。模型目录声明存入后端配置，模型卡片沿用现状。

工具快照保存实际发送的版本。本地 `view_image` 单次读取上限为 64 MiB，一般图片快照上限沿用会话文件的 10 MiB。Messages 路线按单图长边 8000 像素、二进制 7,500,000 字节准备图片，给 Base64 编码留出空间。超限按比例缩放。APNG 专门测了封面和第一帧不同的样本，实际回传的是动画第一帧。当前按媒体块估算上下文用量，精确用量以供应商返回值为准。[Anthropic 图片限制](https://platform.claude.com/docs/en/build-with-claude/vision)

## 审查与回归

Opus 5.5 high 在后端端到端测试之后查出，历史录音和视频在切换模型时还会发给已知不支持它们的路线。现已按媒体种类过滤本轮重放，保留快照。SQLite 和上面的真实模型切换用例都已通过，Opus 已复核修复。工具本身的失败只记录在实际调用上。

修复后的全仓常规测试为 9,874 项通过、28 项跳过。生产构建和全仓类型检查通过，ESLint 为 0 个错误。上述 10 组真实 daemon 场景另行运行。

仓库另有一项独立的 daemon E2E 用例 `model-idle.e2e.test.ts`，期待模型中途停流后 Goal 立即进入 `paused`，实测读取到 `active`。同一台机器在分支及其起点 `main@1f869ed9` 均复现。此次在 macOS 跑过后端实测，原生 Windows 路径验收留待 Windows 环境。

## 如何复测

在工作树根目录执行。生成样本的脚本适用于装有 Swift 和 ffmpeg 的 macOS。也可自行准备测试目录，包含 `card0.png`、`card1.png`、`fixture.wav`、`fixture.mp4` 和 `expected.json`。JSON 中 `audio` 是录音念出的数字，`video` 是以空格分隔的两个四位数，两张图片分别写有这两个数。

```sh
sh tests/diagnostics/make-multimodal-fixtures.sh /tmp/ohbaby-media-samples
export MEDIA_PROVIDER=magpie
export MEDIA_BASE_URL=http://127.0.0.1:3425/v1
export MEDIA_KEY_ENV=MAGPIE_KEY
read -rs MAGPIE_KEY
export MAGPIE_KEY
node --import tsx tests/diagnostics/multimodal-stream.ts openai-compatible copilot/gpt-4.1 /tmp/ohbaby-media-samples image user,tool,pair,cache
node --import tsx tests/diagnostics/multimodal-daemon.ts openai-compatible copilot/gpt-4.1 /tmp/ohbaby-media-samples view
```

直连时选择自己的供应商地址、协议、模型和凭据环境变量。每个命令都走真实计费端点。流式诊断每行一个 JSON，对照 `correct`、`error`、`prefix` 和缓存用量读取结果，方便同一次运行记录明确拒绝或答错的线路。daemon 用例失败时退出码为 1。重开测试使用的 `view` 可替换成 `compact`、`image`、`audio`、`video` 或 `links`。同会话切换用例使用 `audio-switch`，启动模型选择 Magpie 的 `auto/gemini-4-argon`，第二个模型默认为 `copilot/gpt-4.1`。
