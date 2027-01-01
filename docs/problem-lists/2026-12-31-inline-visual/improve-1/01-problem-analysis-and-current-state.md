# 1. 问题基线与当前状态

> 分析基线为 `main@d18ae84c`（2026-12-31）。行号是当时的快照，定位以符号为准。

## 1.1 问题

1. **会话里不能运行交互内容。** 助手能用 Mermaid、公式和图片解释问题，但用户不能拖动、调节或播放。
2. **模型写了 HTML 也只显示源码。** `html` 代码块按普通代码显示；直接写在正文里的 `<svg>` 会被清洗掉。
3. **没有安全运行模型脚本的地方。** 会话页面里有访问令牌，不能直接运行。
4. **模型不知道什么时候该画图。** 主代理提示词只讲了文件链接和图片。
5. **Web 以外的界面没有准备。** 如果现在就让模型写 `visual`，TUI 和导出页会铺开几百行源码。

## 1.2 Web 现状

| 位置 | 现在怎样 | 和本议题的关系 |
|---|---|---|
| `apps/ohbaby-web/src/ui/shared/markdown-renderer.ts:143`，`code()` | 给 Mermaid 代码块写入 `data-mermaid`，值是本页随机的 `COPY_TOKEN` | `visual` 用同样的方式打标记 |
| 同一文件 `FORBIDDEN_TAGS`、`sanitizeMarkdownHtml` | 清洗后没有 SVG，也没有脚本和 iframe | 不需要放宽。iframe 由增强层创建，不经过 Markdown |
| `apps/ohbaby-web/src/ui/shared/markdown-mermaid.ts`，`enhanceMermaidBlocks` | 完成后绘制，源码留在隐藏的 `<pre>` 里 | 新模块沿用这个结构 |
| `apps/ohbaby-web/src/ui/shared/MarkdownBlock.tsx`，`StreamingMarkdown` | 每次更新都替换最后两个块，在 `useLayoutEffect` 里写 DOM | 等待提示要在同一个 effect 里处理，否则源码会闪现 |
| `apps/ohbaby-web/src/ui/conversation/MessageRow.tsx:227、290`，`rich` | 助手消息打开图表和公式，压缩摘要除外 | `visual` 用同一个条件 |
| `apps/ohbaby-web/src/ui/shared/markdown-math-syntax.ts:58`，`isClosedFence` | 判断代码块有没有闭合。只看最后一行像不像结束符，不比较开头：四个 `~` 开头、三个 `~` 结尾也算闭合 | 复用前先修正，公式也会受益 |
| `apps/ohbaby-web/src/ui/conversation/ConversationStream.tsx:1116、1150`，`onWheel`、`onScroll` | 靠滚轮事件判断用户想离开底部 | 图里的滚轮事件传不出来，需要补判断 |
| `apps/ohbaby-web/index.html` | 没有内容安全策略 | 需要加 `frame-src 'none'` |
| `packages/ohbaby-server/src/app/static-assets.ts:138` | 把访问令牌写进 `window.__OHBABY__` | 沙箱不能和会话页面同源的原因 |

## 1.3 提示词现状

- `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md` 有 `## File links` 和 `## Images`，没有提到 Mermaid 和公式。
- 主代理的各个界面共用这份提示词；子代理用另一份（`assembler.ts`，`isSubagent` 分支）。模型不知道用户在用 TUI 还是 Web。
- 提示词会生成到 `templates.generated.ts`，`pnpm --filter ohbaby-agent build` 先检查两者是否一致。
- `prompt-assets.unit.test.ts` 有一条断言写死了 `## Images` 后面紧跟 `# Tool Use`。

## 1.4 TUI 现状

- 助手文字都经过 `packages/ohbaby-cli/src/tui/components/message/message-row.tsx:553` 的 `mdToAnsi`。
- `packages/ohbaby-cli/src/tui/render/markdown.ts` 已有 `FENCED_BLOCK` 规则，能识别列表、引用里和没有闭合的代码块。`showImageAddresses` 用它在渲染前改写图片。
- 这条规则有一个限制：列表或引用里的代码块没有闭合、后面又有正文时，它会越过列表或引用，一直匹配到下一个代码块的开头或全文末尾。改写图片时原样返回，所以没有影响；整块替换就会丢掉后面的文字。匹配结果还包含列表和引用标记，没有单独分组。
- `ohbaby run` 走 `cli/stdout-renderer.ts`，按原文的长度增量输出，不经过上面的渲染。

## 1.5 导出现状

- `packages/ohbaby-agent/src/services/session-export/html/template.js:102` 的 `code({ raw })` 找不到对应的图时，按普通代码块显示，全部展开。
- 导出页的工具输出已经用 `<details>` 折叠，打印时会自动展开。
- 模板会生成到 `assets.generated.ts`，构建时检查是否一致。
- 导出只有 HTML 和 JSONL 两种格式。

## 1.6 不需要改的地方

源码就是助手消息的文本。压缩、历史召回、会话分叉、消息复制和 JSONL 导出都按文本处理，不需要特殊逻辑。这个结论来自 Codex 的只读审查，涉及 `serializer.ts`、`history.ts`、`copy-history.ts` 和 `message-text.ts`。

## 1.7 现有测试的缺口

- jsdom 不运行 iframe 里的脚本，沙箱和跳转拦截只能在真实浏览器里验证。
- 没有任何测试覆盖页面级的内容安全策略。

## 1.8 和既有文档的关系

- 模块设计见 [inline-visual](../../../ohbaby-web/inline-visual/goals-duty.md)。
- `docs/ohbaby-web/redesign-2026-10/05-components.md` 的 `MarkdownBlock` 一节说明了 Mermaid 和公式的开关，实施后要补上 `visuals`。
- `docs/ohbaby-server/dual-workspace-files/non-functional.md` 规定 Files 面板把 HTML 和 SVG 当文本预览，本议题不改变它。
