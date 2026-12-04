# 参考项目里已经解决了哪些问题

以下路径从本机 `code-cli/` 算起。对照的是本地检出的源码，表格最后一列是本轮采用或建议采用的做法。

| 项目 | 源码和观察 | 对 ohbaby 的意义 |
| --- | --- | --- |
| Pi | `pi/packages/ai/src/api/openai-completions.ts` 的连续 toolResult 分支先交齐带 ID 的文字结果，再追加用户角色的图片消息；`openai-responses-shared.ts` 的图片工具结果可以直接产生 `input_image`。 | 会话中始终存一份工具结果，发给不同接口时再换写法。Pi 的 Chat 版本把多张图片收进同一列表；本轮测试另外检查每张图能否对上具体调用。 |
| Kimi Code | `kimi-code/packages/agent-core-v2/src/agent/media/sessionMediaStoreService.ts` 将附件放进会话文件区。`agent/tools/read-media-file/readMediaFileTool.ts` 独立处理媒体，也能读回会话里的附件。 | 本地读图和 MCP 回图共用快照。保留文件时采用实际送给模型的版本。 |
| DeepSeek Harness | `deepseek-harness/packages/fs/tool-fs/src/read-image.ts` 是独立读图工具；`packages/attachment/attachment-local/src/normalization.ts` 会考虑像素、边长和字节数。`packages/llm/llm/src/content.ts` 单独处理附件引用和只支持文本的模型。 | 专用工具便于描述和调度，图片大小不能只看长边。dsh 会加图片占位文字。ohbaby 保留原图，切换模型时略过旧图，不加占位文字。 |
| Codex | `codex/codex-rs/core/src/tools/handlers/view_image_spec.rs` 在工具说明中写明查看本地图片。`codex/codex-rs/utils/image/src/lib.rs` 允许合适的静态图保留原字节，GIF 会走单图编码。 | 提示词在模型第一次选择工具时就把用途说清楚。动图取第一帧并给出系统说明，已由用户确认。 |
| ZCode | `ZCode/apps/zcode-cli/packages/core/src/runtime/helpers/tool-result-media-persistence.ts` 保存工具产生的媒体，`core/src/agent/session-history-hydrator.ts` 重建历史时恢复工具结果的媒体内容。 | 验收应包含关闭、重开、继续追问，同一张图在这三个时点保持一致。 |

参考项目的协议转换只能说明客户端写出了什么。模型能不能读到内容，以[真实请求记录](protocol-probes.md)为准。

能力发现也有现成参照。Pi 在 `openai-completions.ts` 的工具图片分支读取模型声明的 `model.input.includes("image")`；dsh 的 `assertImageCapableRoute` 读取当前 provider/model 的 `inputModalities`。ohbaby 已在 `config/llm/context-window-probe.ts` 按精确模型 ID 查模型目录，能利用同一次返回的媒体字段。这几处代码都说明可以从目录起步。供应商目录写“支持音频”是否适用于具体协议下的工具回传，需要其他证据。
