# 用户传图验收

## 从客户端发图，到重开后追问

用远程客户端向隔离的 daemon 发一张写有 2465 的 PNG。第一问只要最后两位。答完后关闭客户端和 daemon，重新启动，读回同一条用户消息，再问前两位。第二问只发文字。两次提问均未包含答案。

| 实际入口 | 协议 | 首次回答 | 重开后回答 | 重开这一轮服务端报告的缓存读取量 |
| --- | --- | --- | --- | ---: |
| Magpie · Copilot GPT-4.1 | Chat Completions | 65 | 24 | 9600 tokens |
| Magpie · Copilot GPT-4.1 | Responses | 65 | 24 | 8704 tokens |
| Magpie · Copilot GPT-4.1 | Anthropic Messages | 65 | 24 | 9600 tokens |
| OpenAI 直连 · GPT-4.1 | Responses | 65 | 24 | 9728 tokens |
| ZenMux 直连 · Claude Sonnet 5 | Anthropic Messages | 65 | 24 | 17267 tokens |

五条线路的两次请求都在用户消息中带有图片，模型均直接作答。重开的会话视图也能找到原用户消息的图片。缓存量来自这一次请求，复测时会随供应商缓存状态变化。

复测可沿用[后端验收的样本和环境变量](05-implementation-acceptance.md#如何复测)，将最后一个参数设为 `upload`。

```sh
node --import tsx tests/diagnostics/multimodal-daemon.ts openai-compatible copilot/gpt-4.1 /tmp/ohbaby-media-samples upload
```
