# 5. 实施验收文档

> 撰写时机：实施完成后，由 `plan-code-improvement` 验收模式检查后撰写。

## 5.1 元信息

| 项 | 值 |
|---|---|
| 议题 / 轮次 | 聊天文件链接与 Markdown 图片 / improve-1 |
| 规划文档版本 | 提交 `4ed8a5c8` 加工作区里的后续修订（Stage 4、验收后的收紧和收尾） |
| 实施范围 | 分支 `codex/dual-workspace-files` 的 Stage 1–4 和收尾项 |
| 验收日期 | 2026-11-29 |
| 结论 | 通过。Stage 1–4 落地，浏览器和真实模型走查符合预期；独立核对发现的两处问题已修复并复验（见 5.5.3） |

## 5.2 实施概况（对照 02）

| 02 条目 | 状态 | 实际实施摘要 | 证据 |
|---|---|---|---|
| Stage 1 提示词 `## File links` | 完成 | `base.md` 原文照抄 00 §3.1，`plan.md` 改为 “line numbers”，生成文件已同步 | `prompt:check`、`prompt-assets.unit.test.ts` |
| Stage 2 聊天文件链接 | 完成 | 新增 `file-ref-target.ts`；`ConversationStream` 委托点击；`openFile` 支持行号；根外、目录、已删除三种状态 | L 组单测与 `chat-file-links.integration.test.tsx` |
| Stage 3 Markdown 图片 | 完成 | 渲染器输出文字占位，`markdown-images.ts` 补图；清理规则统一 | I 组单测 |
| Stage 4 提示词 `## Images` | 完成 | 原文照抄 00 §3.2 | `prompt-assets.unit.test.ts` |
| Stage 4 远程图开关 | 完成 | `MarkdownBlock` 的 `remoteImages`，只在 agent 回复、`fromParent` 任务、子代理 Stored result 打开 | R 组单测 |
| Stage 4 样式 | 调整 | 上限从高 480px 改为宽 480px、高 360px（用户反馈图片偏大） | 浏览器实测尺寸，见 5.5.1 |
| Stage 4 TUI 图片 | 完成 | `render/markdown.ts` 用 pi-tui 的 `transform` 改写 | T 组单测、tmux 里实际查看 |
| 收尾项 | 完成 | 见 5.4 | 对应单测与浏览器走查 |

## 5.3 规划 vs 实际差异

| 维度 | 规划方案 | 实际实施 | 差异原因 | 影响 |
|---|---|---|---|---|
| 数据结构 | 与 02 一致 | 与规划一致 | — | — |
| 数据流 | 本地图 effect 依赖 `[html, loadImage]` | 依赖 `[html, loadImage, remoteImages]` | 开关变化时要重新决定是否跳过远程占位 | 无；02 已同步 |
| 协议 / 接口 | SDK、服务端不变 | 与规划一致 | — | — |
| 文件结构 | 02 §2.4 | 另改了 `shared/CopyButton.tsx`（新增 `showLabel`）、`files/FileTree.tsx`、`files/FilesView.tsx` | 复制反馈、目录高亮和根外状态需要 | 范围仍在 02 列出的目录内 |
| 错误处理 / 边界 | 原始 HTML 的 `src` 被清掉即可 | `<input type="image">` 整个删除 | 只去 `src` 会留下裂图按钮 | 无 |
| 依赖 | 不加依赖 | 与规划一致 | — | — |
| 目录回退 | 预览返回 404 后在 `use-files-panel.ts` 里判断 | 在 `FilesView.tsx` 里读文件前就按父目录列表判断 | 少发一次必然失败的请求 | 04 L31a 描述的“404 先到”时序不会出现 |
| 清理规则 | 02 没提表单 | `form` 也在禁止标签里 | 聊天内容不该能提交表单 | Files 预览和命令结果弹窗里的原始 HTML 表单也随之去掉 |
| 防伪造校验 | 渲染器输出带令牌，清理后只认带令牌的元素 | 令牌写进 `data-file-*` 的属性值，清理时把 `title` 设成目标 | 单独的令牌属性会被不闭合的原始标签接走 | 无；02 已同步 |
| 样式 | 高最多 480px | 宽最多 480px、高最多 360px | 用户要求缩小 | 很长的截图会变得很窄，见 5.5.1 |

## 5.4 实施理由与注意事项

**收尾处理的遗留项**

- `node.js`、`res.json` 这类写法：在反引号识别里加一张小的排除清单（`NOT_FILES`），带目录或行号时仍可点。没有做存在检查。
- 引用不存在的文件仍可点，点开显示 “moved or deleted”。这是 00 A4、A5 定下的取舍：做存在检查要为每个引用发一次请求。
- 根外文件的 “Copy path”：复制成功后按钮文字变成 “Copied”，约 1.5 秒后恢复。
- `<input type="image">`：整个删掉。
- 集成测试的子代理和 Sidechat 用例补上了根会话 id 断言。

**后续维护要注意**

- `NOT_FILES` 只挡最常见的写法。清单变长时，应该重新考虑存在检查，而不是继续往里加。
- TUI 的改写靠正则，不认缩进式代码块。改这段时先跑 `render/markdown.unit.test.ts`。
- 相对路径一律从默认根算。模型引用 Markdown 文档里的 `./images/a.png` 时，链接会指向项目根下的同名路径（走查时 qwen3.8-flash 出现过一次）。
- 对话区直接加载远程图带来的零点击外泄风险，用户知情接受（00 A7）。
- 长截图缩到高 360px 后很窄，本轮没有点击放大。DSH 和 ZCode 都有。

## 5.5 实施成果（对照 04）

### 5.5.1 验收项结果

**自动化检查**

| 检查 | 结果 |
|---|---|
| `typecheck`、构建、ESLint、Prettier、`prompt:check` | 通过 |
| Web 与 TUI 相关测试 | 195 个文件、2337 条全部通过 |
| `pnpm test:unit` | 6128 通过，2 失败 |
| `pnpm test:integration` | 2693 通过，13 跳过，2 失败 |

4 个失败都来自提交 `03ff0c1b`（提示词改了 workspace、scratch、`/tmp` 的说法，测试没跟着改）：

- `tests/unit/adapters/ui-runtime/composition.unit.test.ts` 的 2 条仍在断言旧措辞。
- `model-settings-automation.integration.test.ts` 和 `project-instructions.integration.test.ts` 各 1 条。把提示词文件换回 `03ff0c1b` 之前的版本后，这两个文件 7 条全部通过。

提交前将这 4 项的提示词断言和测试上下文预算与当前实现同步，复跑相关 4 个测试文件共 64 项，全部通过。上表保留首次全量验收的结果。

修完 5.5.3 的两处问题后又跑了一次全量：`typecheck`、改动文件的 ESLint 通过，`pnpm test:unit` 6145 条全部通过，`pnpm test:integration` 2695 通过、13 跳过、0 失败。

**浏览器走查（04 §4.6）**

| 步骤 | 结果 | 观察 |
|---|---|---|
| 1、2 远程图与请求 | 通过 | 远程图正常显示，来源服务器日志里的 `Referer` 全部为空；Files 预览里的远程图显示占位，仅预览用到的图片地址请求次数为 0；坏链接退回占位 |
| 3 点链接 | 通过 | Workspace、scratch、反引号路径、根外、行号都按预期打开；`node.js`、`res.json` 不可点 |
| 4 Sidechat | 通过 | 图片显示，链接打开主会话的 Files 并高亮第 7 行 |
| 5 键盘 | 通过 | 焦点框可见，回车打开 |
| 6 窄屏 | 通过 | 375px 宽无横向溢出，链接打开 Files 面板 |
| 7 尺寸与贴底 | 通过 | 长截图 68×360，1600×900 缩到 480×270，2880×1800 缩到 480×300，800×800 缩到 360×360，200×100 保持原样；慢速图片加载完仍停在底部 |
| 8 真实模型 | 通过，有一处偏差 | glm-5.3-flash、qwen3.8-flash、claude-sonnet-5 都在要看图时插图，只要地址时给链接。只有 claude-sonnet-5 把图放在最末尾，另外两个在图后还写了说明 |
| 9 TUI | 通过 | 图片显示为“说明 (`地址`)”，带空格的路径完整 |

命令结果弹窗没有在浏览器里实际打开；它不传 `remoteImages`，由单测和代码确认。

**未覆盖**

- Windows 没有在真机上测过，路径规则由单测 L12 覆盖，CI 有 `windows-latest`。
- 发给模型的请求经过抓取检查，除测试用的示例路径外没有个人信息。

**残余风险（对照 04 §4.8）**

见 5.5.3。

### 5.5.2 SWE 层面评估（聚焦改动面）

总体上改动是收敛的。`MarkdownBlock` 只多认识两个开关和一个读图函数，根目录和接口都留在宿主一侧，依赖方向没有反过来。SDK 和服务端一行没动，每个 Stage 都能单独回退。

| 发现 | 严重性 | 依据 | 建议 |
|---|---|---|---|
| TUI 图片改写是手写的正则，要自己识别代码块 | 低到中 | 用正则处理 Markdown 语法容易漏边界情况（信息应由解析器掌握） | 现在有测试兜着；pi-tui 一旦支持图片分支就删掉这段 |
| `NOT_FILES` 是一份经验清单 | 低 | 靠清单补规则，清单会越长越难解释 | 保持现在的规模；再出现误判时考虑存在检查 |
| 本地图和远程图分两个 effect，各自管理占位替换 | 低 | 两处做相似的事，但依赖不同 | 保持分开。合并会让远程图反复重建 |
| `AppController.tsx` 的差异很大 | 信息 | `git diff -w` 只有 19 行，其余是缩进变化 | 无需处理 |

### 5.5.3 独立核对

由一个只读子代理对照 02、04 检查 `4ed8a5c8..bdb4c57f`。它跑了本次改动的 13 个测试文件（307 条）和 `ui/shared` 下 14 个文件（252 条），全部通过；没有发现清理后还能自动加载资源的漏洞，SDK 和服务端没有改动。它发现的两处中等问题已另行复现，当天修复。

**已修一：原始 HTML 能拿到可点的 `data-file-ref`（违反 04 L21a、§4.8 第 2 条）**

- 现象：原始 HTML 写一个引号不闭合的 `<div data-file-ref="/etc/passwd" x="`，后面跟一个文件链接。解析器把后续内容吞进引号，真令牌落到这个 `div` 上，它带着伪造的路径通过清理。
- 修法：令牌改为属性值前缀，`data-file-*` 排在生成标签的第一个属性位置，清理时把 `title` 设成目标。
- 复验：L21a 补了 6 条嫁接载荷和 1 条正常值用例。在真实 Chromium 里让测试模型回复这些载荷：页面上没有 `/etc/passwd`，伪造的图片地址没有发出请求，伪造文字点了没反应，正常链接和反引号路径照常打开 Files。

**已修二：TUI 会改坏部分代码块（违反 04 T4）**

- 现象：行首写 ```` ```npm i``` ````，后面再接一个代码块，代码块里的图片写法会被改写；行首写 ```` ``` x ``` ```` 时，后面真正的图片地址会丢。
- 修法：按 CommonMark，后面还有反引号的 ```` ``` ```` 行不算围栏。
- 复验：T4 补了 3 条用例，终端支持和不支持超链接两种情况都跑过。

**修复后仍保留的行为**

- 原始 HTML 写一个不闭合的标签时，仍可能把回复里一个真实链接的点击效果接到自己的元素上。能打开的只有回复本来就链接到的目标，悬停提示显示真实路径，效果和普通 Markdown 链接写任意文字一样。
- 紧跟在不闭合标签后面的那个链接或图片可能失效，只剩文字。这只出现在写坏的 HTML 上。

**次要问题（建议记为已知限制）**

TUI 改写还有几种少见写法处理不对：跨列表项或标题的单个反引号、转义反引号、代码块里缩进或带 `>` 的围栏行，会让代码里的图片写法被改写；`![a](/x.png (t))` 和 `\\![a](/x.png)` 则不改写，地址丢失。只影响显示，不值得为此写一个完整的 Markdown 解析器。灾难性回溯没有发现。

**测试缺口**

| 编号 | 缺口 |
|---|---|
| I19、I20 | 聊天侧真实的 `loadImage` 没有测试，集成测试用的是替身 |
| L26 | 测试标题写了重复点击，实际没有第二次点击 |
| I11 | 去重只断言调用次数不少于 1，去重失效也能通过 |
| I7、I12、I22 | `loadImage` 拒绝、`signal.aborted`、切换会话时释放没有直接断言 |

## 5.6 重要文件修改清单

| 文件 | 修改摘要 | 类型 |
|---|---|---|
| [file-ref-target.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/file-ref-target.ts) | 路径解析和反引号识别 | 新增 |
| [markdown-images.ts](../../../../apps/ohbaby-web/src/ui/shared/markdown-images.ts) | 本地图和远程图补全、占位回退 | 新增 |
| [markdown-renderer.ts](../../../../apps/ohbaby-web/src/ui/shared/markdown-renderer.ts) | 链接和图片钩子、统一清理规则 | 修改 |
| [MarkdownBlock.tsx](../../../../apps/ohbaby-web/src/ui/shared/MarkdownBlock.tsx) | `fileLinks`、`loadImage`、`remoteImages`，删除 `media` | 修改 |
| [markdown.css](../../../../apps/ohbaby-web/src/ui/shared/markdown.css) | 链接、占位样式和对话区图片尺寸 | 修改 |
| [ConversationStream.tsx](../../../../apps/ohbaby-web/src/ui/conversation/ConversationStream.tsx) | 点击和回车委托、读图接线 | 修改 |
| [use-files-panel.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/use-files-panel.ts) | 打开目标、行号、根外和目录状态 | 修改 |
| [FileViewer.tsx](../../../../apps/ohbaby-web/src/ui/side-panel/files/FileViewer.tsx) | 行定位、根外提示、Markdown 读图 | 修改 |
| [base.md](../../../../packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md) | `## File links`、`## Images` | 修改 |
| [render/markdown.ts](../../../../packages/ohbaby-cli/src/tui/render/markdown.ts) | TUI 显示图片地址 | 修改 |
| [chat-file-links.integration.test.tsx](../../../../apps/ohbaby-web/src/ui/conversation/chat-file-links.integration.test.tsx) | 主会话、Sidechat、子代理点击链路 | 新增 |
