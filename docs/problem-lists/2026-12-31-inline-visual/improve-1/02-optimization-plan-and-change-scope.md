# 2. 优化方案与改动面

> 本文是实施契约。模块内部的设计以 [inline-visual](../../../ohbaby-web/inline-visual/architecture.md) 为准，这里只写改动面、顺序和现有代码怎么接。

## 2.1 方案总览

模型在回答里写 `visual` 代码块。Web 在沙箱 iframe 里运行它，TUI 换成一行提示，导出页把源码折叠起来。后端不加接口、消息字段、数据库表、工具和配置项，只改一段提示词。

## 2.2 设计决策

模块内部的决策见 [architecture.md 第 4 节](../../../ohbaby-web/inline-visual/architecture.md#4-architectural-constraints--trade-offs架构约束与取舍)。跨包的决策如下：

| 决策 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 模型怎么学会使用 | 主代理提示词加一小节 | 每次都生效，不用先加载 | 做成 skill：平时更省，但模型可能想不起来 | 每次请求多约 190 个英文词，可以进提示词缓存 |
| 是否区分界面 | 不区分，TUI 自己处理显示 | 同一会话可以在几个界面之间切换 | 按界面切换提示词：会话换界面时缓存失效 | TUI 用户要换界面才能看到图 |
| 上限在哪里执行 | 只在 Web | 它限制的是运行，不是保存 | 后端校验：没有对应的风险 | 无 |
| 上线顺序 | 提示词最后改 | 各界面都准备好以后，模型才开始写 `visual` | 先改提示词：用户会看到大段源码 | 无 |

## 2.3 分阶段实施

五步属于同一轮，在同一个分支上按顺序做，一起发布。每步单独提交，提交前跑完 [04 的回归清单](04-test-and-acceptance.md#43-回归清单)。U 组和 B 组的场景见 [inline-visual/test.md](../../../ohbaby-web/inline-visual/test.md)。

每个阶段完成审查、修正问题并通过验收后，直接进入下一阶段，无需用户逐次确认。Stage 2 的实机截图随进度汇报，不单独等确认。Stage 1 的浏览器差异见下文。

Codex 负责浏览器验证、TUI、导出、主代理提示词和端到端交互检查。Claude Opus 5.6 High 负责 Web 前端，另开独立会话做对抗性审查。Gemini 4 Neon High 负责架构评审。Opus 和 Neon 主审[实际运行截图](04-test-and-acceptance.md#42-关键场景)，Codex 复现问题并验证修改。

提示词最后才加，等各端都准备好再引导模型使用 `visual`。

### Stage 1：验证浏览器

开发前先验证沙箱能否运行、能否限制访问，以及图里的脚本卡住时会话能否继续使用。

- 写一个临时页面，不放进仓库。它的外层策略、沙箱属性和 iframe 内的策略与设计一致，父页面放一个假令牌。
- 在 Safari、Firefox 和桌面版使用的 Electron 里打开，各试一张 SVG 图和一张 Three.js 图。Edge 和 Chrome 用同一个内核，留到 Stage 5。
- 检查：图能运行；读不到假令牌和 `localStorage`；`fetch` 和跳转自己的地址都失败；死循环的图不会卡住父页面。
- 结果写入 [00 第 4 节](00-discussion.md)。

**复测决定**：已将 Safari 和 Firefox 会阻塞父页的情况反馈给用户，见 [00 第 4 节](00-discussion.md)。后续以本机 Chrome 为主要验收环境，桌面版和 Edge 复核。各端统一在图内检查同步循环耗时，并在 Safari 和 Firefox 上复测。访问和跳转限制仍须验证。

### Stage 2：SVG 和 Canvas

- 按 inline-visual 设计文档新增 `interactive-visual.ts` 和 `visual-document.ts`，接入渲染器、`MarkdownBlock`、`StreamingMarkdown` 和 `MessageRow`。
- `index.html` 加 `<meta http-equiv="Content-Security-Policy" content="frame-src 'none'" />`。
- 修正 `isClosedFence`：结尾要和开头用同一种符号，长度不短于开头。
- 在 `markdown.css` 里让 Visual 和 Mermaid 共用[右上角按钮的显示规则](../../../ohbaby-web/inline-visual/dfd-interface.md#34-dom-结果)。鼠标移到按钮区域才显示，普通代码块的复制按钮仍按原规则显示。
- `ConversationStream.tsx` 的 `onScroll` 处理图上的双向滚动。往上滚时停止跟随，主动滚回底部时恢复跟随。
- 各语言补齐文字；mock 场景加入 SVG、Canvas 和出错的样例。
- `visual three` 暂时不打标记，按普通代码显示。

**完成定义**：U-1 至 U-12、U-15 至 U-19 通过；B-1、B-2、B-3、B-5、B-7 至 B-11 在 Chrome 通过。其中和 Three.js 有关的部分留到 Stage 3。

### Stage 3：3D

- 加入依赖 `three` 和 `esbuild`，更新 `pnpm-lock.yaml`。
- `vite.config.ts` 增加一个小插件，用 `esbuild` 把 `three` 打成全局变量为 `THREE` 的单个脚本。`visual-three.ts` 是唯一引入它的文件，单元测试可以替换掉。
- 识别 `visual three`，按需加载 Three.js。全页通常保留至多 4 个 3D 图，可见的都保留，离屏时重新检查数量。
- mock 场景加入 Three.js 的样例。

**完成定义**：U-13、U-14，以及 U-1、U-12、U-15 中和 Three.js 有关的部分通过；B-4、B-6 和 B-1 的 3D 图在 Chrome 通过。

### Stage 4：TUI 和导出

- TUI：`render/markdown.ts` 的渲染前改写里，遇到语言第一个词为 `visual` 的代码块，整块换成一行提示。顶层没有闭合的代码块同样处理。`FENCED_BLOCK` 要给前面的列表和引用标记加一个分组，替换时保留它们。对有缩进、列表或引用标记的块，检查匹配范围是否越过所在列表项或引用层级。若越界，整块原样返回，保留后面的正文和代码。
- 导出：`template.js` 的 `code()` 遇到 `visual` 时输出折叠的源码，标题为 `Interactive visual (source)`；运行 `export-assets:generate`。
- `ohbaby run` 和 JSONL 不改。

**完成定义**：[04](04-test-and-acceptance.md) 的 T1 至 T6（含 T1b）通过。

这一步不依赖 Stage 2 和 Stage 3。

### Stage 5：提示词和总验收

- 在 `primary/base.md` 的 `## Images` 之后加入 [00 里的 `## Visuals`](00-discussion.md#提示词q6)，原文照抄。
- 运行 `prompt:generate`，更新写死顺序的断言，并断言子代理提示词没有 `## Visuals`。
- 按 [T8、T9](04-test-and-acceptance.md#42-关键场景) 完成三个模型的 54 次提问和额外的修改追问，检查实际出图和操作效果。
- 在所有浏览器和桌面版跑 B-12，同步 `docs` 里的相关文档。

**完成定义**：04 的 T7 至 T9 通过，[04 第 4.4 节](04-test-and-acceptance.md#44-验收标准)的验收标准全部满足。

## 2.4 改动面

| 包 | 新增 | 修改 |
|---|---|---|
| `apps/ohbaby-web` | `interactive-visual.ts`、`visual-document.ts`、`visual-three.ts` 及测试；依赖 `three@0.188.0`，开发依赖 `esbuild@0.27.2` | `markdown-renderer.ts`、`markdown-math-syntax.ts`、`MarkdownBlock.tsx`、`MessageRow.tsx`、`ConversationStream.tsx`、`markdown.css`、`index.html`、`vite.config.ts`、各语言文字、mock 场景 |
| `packages/ohbaby-cli` | 无 | `tui/render/markdown.ts` 及测试 |
| `packages/ohbaby-agent` | 无 | `primary/base.md`、`html/template.js`，以及两份生成文件和相关测试 |
| 根目录 | 无 | `pnpm-lock.yaml`。CI 使用 `--frozen-lockfile`，漏掉会安装失败 |
| `docs` | 无 | `redesign-2026-10/05-components.md`、`docs/ohbaby-web/README.md` 的状态 |

## 2.5 API、协议、迁移与兼容

- 没有接口、协议和数据迁移。
- 旧会话里如果碰巧有 `visual` 代码块，会按新规则显示。
- 旧版本打开新会话时，`visual` 显示为普通代码块。
- 提示词变化会让升级后的第一次请求重新建立提示词缓存。

## 2.6 风险与回滚

| 风险 | 应对 |
|---|---|
| 某个浏览器对 `srcdoc` 和 `frame-src 'none'` 的处理不同，图不能运行 | Stage 1 先用临时页面验证 Safari、Firefox 和桌面版，Stage 5 再用正式版本验证全部浏览器 |
| 沙箱配置写错，脚本能读到访问令牌 | U-16 锁定属性值，B-3 实际攻击一遍 |
| 模型画得太多 | Stage 5 用真实问题检查，只调整提示词 |
| 图里有死循环，同页其他图卡住 | 内联脚本里的循环超时后显示源码，范围见[已知限制](../../../ohbaby-web/inline-visual/non-functional.md#已知限制死循环) |

回滚时先撤掉提示词，模型就不再写 `visual`。其余代码可以留着，已有的图仍能查看。

## 2.7 与 00 的对齐

| 00 的结论 | 落点 |
|---|---|
| Q1 等待提示、Q2 出错显示、Q3 的高度 | Stage 2 |
| Q3 的 3D 数量 | Stage 3 |
| Q4 TUI 提示、Q5 导出折叠 | Stage 4 |
| Q6 提示词 | Stage 5 |
| 50,000 字符上限 | Stage 2，只在 Web |

## 2.8 不在本轮

- Files 面板的 HTML 和 SVG 预览。
- 用文件承载会话内的图，以及作品的版本管理。
- 把图里的操作状态或错误自动发给模型，“让模型修复”按钮。
- 在导出页里运行图，TUI 的直达链接。
- 强制终止任意脚本、全屏、导出图片和深色模式。
