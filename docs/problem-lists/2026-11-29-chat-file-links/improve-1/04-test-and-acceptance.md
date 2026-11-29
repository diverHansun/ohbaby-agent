# 4. 测试与验收

> 本文对应 [02](02-optimization-plan-and-change-scope.md) 的三个 Stage。测试放在被测文件旁边，按仓库现有命名：纯逻辑写 `*.unit.test.ts`，组件写 `*.unit.test.tsx`，跨组件写 `*.integration.test.tsx`。用根目录的 `pnpm test:unit`、`pnpm test:integration` 运行。

## 4.1 测试策略

| 风险 | 来源 | 怎么测 |
|---|---|---|
| 把普通代码或网址当成文件 | 反引号识别、链接分类 | 路径解析模块的单测，正反例成对写 |
| 路径映射错根或跑出根 | 绝对路径前缀匹配、`..`、Windows 路径 | 路径解析模块的单测 |
| DOMPurify 删掉 `data-*`，或漏放 `src` | 渲染器钩子和统一清理规则 | `markdown-renderer` 和 `markdown-stream` 的单测，直接查清理后的 HTML |
| 远程图片零点击外泄 | 清理规则、图片钩子、原始 HTML | 渲染单测 + 浏览器网络面板走查 |
| 点击没打开、开错根、行号没定位 | 容器委托、`openFile`、`CodeView` | 集成测试 + 浏览器走查 |
| ObjectURL 泄漏、请求没取消 | 图片 effect 的生命周期 | `MarkdownBlock` 单测，统计创建和释放次数 |
| 提示词生成文件不同步 | 改了 `.md` 没跑生成 | `prompt:check` 和现有提示词单测 |

不追求覆盖率。每条用例对应一个真实会出错的地方。

## 4.2 Stage 1：提示词（P 组）

| 编号 | 场景 | 期望 |
|---|---|---|
| P1 | 跑 `pnpm --filter ohbaby-agent run prompt:check` | 通过，生成文件与 `.md` 一致 |
| P2 | 现有 `prompt-assets.unit.test.ts` | 通过；如它对主提示词有快照或关键句断言，补上 `## File links` |
| P3 | 查生成后的主代理提示词 | 有 `## File links`，四条规则和 [00 §3.1](00-discussion.md#31-a3-定稿提示词) 一字不差 |
| P4 | 查子代理提示词 | 没有 `## File links` |
| P5 | `plan.md` | 写的是 “paths and line numbers where relevant” |

## 4.3 Stage 2：聊天文件链接（L 组）

### 路径解析单测（新模块）

范围示例：`workspaceDirectory = /Users/me/proj`，`sessionRootPath = /Users/me/.ohbaby/sessions/s1/scratch`。

| 编号 | 输入 | 期望 |
|---|---|---|
| L1 | `/Users/me/proj/src/app.ts` | Workspace，`src/app.ts` |
| L2 | `/Users/me/proj/src/app.ts:42`、`:42:7`、`#L42` | 同上，`line = 42` |
| L3 | `/Users/me/.ohbaby/sessions/s1/scratch/report.md` | Session，`report.md` |
| L4 | 两个根有包含关系（如 scratch 在 Workspace 下） | 取更长的根 |
| L5 | `/etc/hosts` | 根外，保留绝对路径 |
| L6 | `src/app.ts`，已绑 Workspace | Workspace，`src/app.ts` |
| L7 | `report.md`，没绑 Workspace | Session，`report.md` |
| L8 | `../other/a.ts`、`src/../../a.ts` | 不是文件链接 |
| L9 | `file:///a.ts`、`~/a.ts`、`https://x.com/a.ts`、`mailto:a@b`、`#top` | 不是文件链接 |
| L10 | `docs/My%20Notes.md`、`</Users/me/proj/docs/My Notes.md>` 解析后的目标 | Workspace，`docs/My Notes.md` |
| L11 | `src/a#b.ts` | 文件名是 `a#b.ts`，没有行号 |
| L12 | `C:\repo\a.ts:12`，Workspace 是 `c:/repo` | Workspace，`a.ts`，`line = 12`；盘符冒号不当行号 |
| L13 | `/Users/me/proj2/a.ts`（前缀相同但不是子目录） | 根外 |
| L13a | `app.ts:42`（没有目录） | Workspace，`app.ts`，`line = 42`；不被当成带协议的地址 |
| L13b | 范围收到 `files.scope-changed` 事件后再解析 scratch 路径 | `sessionRootPath` 保留原值，仍映射到 Session 根 |

### 反引号识别单测

| 编号 | 反引号内容 | 期望 |
|---|---|---|
| L14 | `src/app.ts`、`app.ts:42`、`README.md` | 可点 |
| L15 | `npm run build`、`a = b`、`{x}`、`*.ts`、`v1.2`、`https://x.com` | 不可点 |
| L16 | 代码块里的 `src/app.ts` | 不可点 |

`v1.2` 这类“名字.扩展名”形式的误判需要在实施时定一条规则（例如扩展名必须以字母开头），用 L15 锁住。

### 渲染器单测（`markdown-renderer`、`markdown-stream`）

| 编号 | 场景 | 期望 |
|---|---|---|
| L17 | `fileLinks` 打开，`[a](/Users/me/proj/a.ts:3)` | 清理后是 `<a data-file-ref="/Users/me/proj/a.ts:3" role="link" tabindex="0">`，没有 `href` |
| L18 | `fileLinks` 打开，`[x](https://x.com)` | 普通外链，行为不变 |
| L19 | `fileLinks` 关闭 | 输出与改动前一致 |
| L20 | 流式渲染半截回复里的文件链接 | 同样带 `data-file-ref` |
| L21 | 用户消息 | 不带 `data-file-ref`；父代理派给子代理的任务（`fromParent`）带 |
| L21a | 原始 HTML `<a data-file-ref="/etc/x">https://bank</a>`、`<span data-file-src="a.png">` | 清理后不带 `data-file-ref`、`data-file-src`，不可点、不读图 |

### 组件与集成测试

| 编号 | 场景 | 期望 |
|---|---|---|
| L22 | 主会话里点文件链接 | 调用 `openFile` 恰好一次，参数是根会话 id、正确的根、路径和行号 |
| L23 | Sidechat 里点同一个链接 | `sessionId` 是根会话 id，不是 Sidechat id；打开主会话的 Files |
| L24 | 子代理对话里点，包括 Stored result 里的链接 | `sessionId` 是根会话 id，不是子会话 id；`openFile` 只调用一次 |
| L25 | 链接获得焦点后按回车 | 和点击一样 |
| L26 | 同一文件先点 `:24` 再点 `:30` | 只有一个标签，行号更新 |
| L27 | `CodeView` 收到 `line` | 对应行滚进视图并高亮 |
| L28 | Markdown 文件带行号打开 | 切到源码视图并定位 |
| L29 | 点根外路径 | Files 显示根外说明、完整路径和 “Copy path”；复制后剪贴板是完整路径 |
| L30 | 点已删除的文件 | 显示现有的 “moved or deleted” 状态 |
| L31 | 点目录 | 树里展开并高亮该目录，不显示错误 |
| L31a | 点目录，且 404 比父目录列表先到 | 等列表加载完再判断，结果同 L31 |
| L32 | 点击时范围还没加载完 | 等加载完再打开；加载失败按根外处理 |
| L33 | Files 文档里点相对链接 | 行为和改动前一致 |

## 4.4 Stage 3：图片（I 组）

### 渲染与清理

| 编号 | 场景 | 期望 |
|---|---|---|
| I1 | `![x](./a.png)` | 清理后是 `<span class="ohb-md-image" data-file-src="./a.png">x</span>`，没有任何 `img` |
| I2 | 原始 HTML `<img src="https://x.com/t.png">` | 被删除 |
| I2a | `<svg><image href="https://…">`、`<svg><filter><feImage href="https://…">`、`<math><mglyph src="https://…">` | 被删除（只放行 HTML，不放行 SVG 和 MathML） |
| I2b | `<input type="image" src="https://…">`、`<style>p{background:url(https://…)}</style>` | `src` 和 `style` 元素被删除 |
| I2c | 改动后的公式和 Mermaid | 照常显示（它们在清理之后生成） |
| I3 | 原始 HTML 里的 `video`、`audio`、`source`、`picture` | 被删除 |
| I4 | 流式渲染同样的输入 | 结果与 I1–I3 一致（共用清理函数） |
| I5 | 带 `style="background:url(...)"` 的元素 | `style` 被删除 |

### `MarkdownBlock` 图片补全

| 编号 | 场景 | 期望 |
|---|---|---|
| I6 | 传了 `loadImage`，本地图片读取成功 | 占位被换成 `<img src alt>` |
| I7 | 读取失败或返回空 | 显示占位，文字是替代文字，没有就用文件名 |
| I8 | 远程图片 | 占位显示替代文字和域名；点击调用 `window.open(url, "_blank", "noopener,noreferrer")`；渲染时没有网络请求 |
| I9 | `data:`、`file://` 图片 | 纯文字占位，不调用 `loadImage` |
| I10 | 没传 `loadImage` | 本地图片也是占位 |
| I11 | 同一个 `src` 出现两次 | `loadImage` 只调用一次 |
| I12 | 读取中 `text` 变了或组件卸载 | 收到取消信号；组件拿到的 ObjectURL 全部由组件释放，宿主没有重复释放 |
| I12a | 请求已返回、但 `signal` 已取消 | 组件拿到 URL 后立刻释放，不插入页面 |
| I12b | 父组件重新渲染但 `text` 没变 | `loadImage` 不被重复调用（宿主用 `useCallback` 保持引用稳定） |
| I13 | `StreamingMarkdown` 里的图片 | 显示文字占位，不调用 `loadImage`，没有网络请求 |

### Files 与聊天

| 编号 | 场景 | 期望 |
|---|---|---|
| I14 | `docs/guide.md` 里 `![](./images/setup.png)` | 读 Workspace 下的 `docs/images/setup.png` |
| I15 | `docs/guide.md` 里 `![](../../outside.png)`（跑出根） | 占位，不发请求 |
| I16 | Files 文档里用绝对路径引用 scratch 里的图片 | 读 Session 根 |
| I17 | 读到的不是图片（`kind` 不是 `image`） | 占位 |
| I18 | SVG 图片 | 占位（本轮不支持） |
| I19 | 聊天回复完成后的本地图片 | 显示 |
| I20 | 聊天里根外的图片 | 占位，不发请求 |
| I21 | `CommandResultModal` 里的图片 | 占位 |
| I22 | 切换 Files 文件、切换会话 | 上一份文档的 ObjectURL 全部释放 |

## 4.5 浏览器走查

用开发服务器在浏览器里实际操作，截图留证：

1. 让 agent 回复一段含 Workspace 文件链接、scratch 文件链接、反引号路径、根外路径、远程图片和本地图片的内容（可以直接用测试数据灌入会话）。
2. 打开浏览器网络面板，刷新后确认没有发往外部域名的图片请求。
3. 依次点每个链接，确认 Files 的表现符合 L22–L31。
4. 在 Sidechat 里重复第 3 步。
5. 键盘 Tab 到链接，回车打开；确认焦点框可见。
6. 窄屏（手机尺寸）下点链接，确认右栏或底部面板能正常打开。

## 4.6 验收标准

本轮通过需要同时满足：

1. P、L、I 三组单测和集成测试全部通过，且 `pnpm test:unit`、`pnpm test:integration`、`pnpm --filter ohbaby-agent run prompt:check` 无新增失败。
2. 4.5 的走查全部符合预期，有截图。
3. 渲染时没有任何自动发出的远程图片请求。
4. SDK、服务端、TUI 代码没有改动（`git diff --stat` 只涉及 02 §2.4 列出的目录）。
5. [`docs/ohbaby-web/2026-11-27-dual-workspace-files/04-interaction-states.md`](../../../ohbaby-web/2026-11-27-dual-workspace-files/04-interaction-states.md) 和 [`06-data-api-state.md`](../../../ohbaby-web/2026-11-27-dual-workspace-files/06-data-api-state.md) 已按 02 §2.4 同步。

## 4.7 对抗性审查要点

验收时专门找这些问题：

- 能不能写出一段 Markdown，让清理后的 HTML 里出现可加载的 `src`、`srcset`、`href`（SVG 内）或 CSS `url()`？
- 原始 HTML 能不能伪造出可点的 `data-file-ref`？
- 前缀相同的兄弟目录（`/proj` 和 `/proj2`）会不会被当成同一个根？
- Windows 盘符的大小写、正反斜杠混用，会不会让映射失败或误中？
- 范围还没加载、或者会话切换的瞬间点链接，会不会打开到别的会话的 Files？
- 快速连续切换文件时，旧请求的结果会不会填进新文档的图片？
- 很长的回复里有几百个反引号片段时，渲染有没有明显变慢？
- `fileLinks` 关闭的地方（Files 文档、命令结果）是否真的和改动前一致？
