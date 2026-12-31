# 2. 优化方案与改动面

> 本文是后续实施的依据。结论来源见 [00](./00-discussion.md)，问题编号见 [01](./01-problem-analysis-and-current-state.md)。

## 2.1 思路

保留“收集一次，再分别渲染”的结构，只在 HTML 前面加一步筛选：

```text
            collect.ts（完整、准确的记录）
                      │ ExportDocument
          ┌───────────┴───────────┐
       jsonl.ts              html/reader.ts（新增）
       原样写出              去掉内部通知，简化错误，读取图片
                                  │
                             html/render.ts + template.*
```

- **JSONL** 是给程序读的完整记录。
- **HTML** 是用户在界面上看到的对话。不该出现的内容在写文件之前就删掉。

## 2.2 Stage 1：修正收集和 JSONL

涉及 `collect.ts`、`types.ts`、`index.ts`，以及 `adapters/ui-inprocess.ts` 中的 `exportSession`。

### 数据结构

以下都是可选字段，没有值时省略。

| 位置 | 新增字段 | 说明 |
|---|---|---|
| `text`、`tool` part | `media: [{ name?, mimeType, byteLength }]` | 媒体记录，可能是图片、音频或视频。不含路径和文件内容 |
| `text` part | `notice: "interruption"` | 系统写入的中断提示 |
| `tool` part | `diff` | 只用于成功的 `write`，且 `created === false`、`dryRun !== true`、diff 含有 `@@`。这样会排除预演、内容没有变化和 diff 超限的情况 |
| `error` | `retried: true` | 已安排自动重试的失败回答 |
| `usage`、`stats.tokens` | `cacheRead`、`cacheWrite` | 只累加模型服务明确提供的数值 |
| `stats.tokens` | `cacheReportedInput` | 提供了缓存读取数据的请求，其输入 token 之和。按单次请求累加，用来计算缓存占比 |

`app.name` 改为 `ohbaby-agent`。

### 规则

1. **未发送的输入**：`ExportDependencies` 增加可选的 `isPositioned(message)`，由 `ui-inprocess` 传入 `sourceProjection.positionedForTranscript`。返回 `false` 的消息不导出，也不计入统计。这样导出和界面共用一条规则，导出模块也不依赖 adapter。
2. **空消息**：过滤后没有 part 且没有 `error` 时才跳过。
3. **统计**：在过滤 part 之前，对全部已定位的助手消息计算用量、覆盖率和模型列表。
4. **覆盖率**：消息级 `usageComplete` 和汇总的 `usageCoverage` 使用同一口径。
   - 有请求记录时，只看成功的请求。成功的请求都有用量，才算完整。
   - 没有成功的请求，或者消息仍在运行时，不计入覆盖率，也不写 `usageComplete`。否则每个出过错的会话都会提示统计不全。
   - 没有请求记录的旧消息，沿用 part 上的用量；带错误的不计入。
   - 有请求记录但都没有用量时，同样沿用 part 上的用量。2026-09-27 至 10-10 的消息属于这种情况，实施时在真实数据中发现。
   - 失败的请求如果带有用量，仍计入 token 总数。
5. **中断提示的顺序**：用现有的 `isInterruptionFactPart` 识别，始终排在该消息的最后，和界面的 `compareMessagePartOrder` 一致。

### 版本号

`version` 保持 1。新增的都是可选字段；`app.name` 和覆盖率属于修正错误，不改变行结构。目前也没有读取 JSONL 的程序。覆盖率的统计范围确有变化，实施时在 [data-model.md](../data-model.md) §3.4 记下这次例外和理由。

## 2.3 Stage 2：HTML 的筛选和图片

新增 `html/reader.ts`，输入 `ExportDocument`，输出供 HTML 使用的数据：

1. 删除 `runtimeInput` 为 `subagent-result`、`subagent-status`、`background-task-result` 的消息。其他类型保留。
2. 删除已被重试取代的失败回答：带 `retried`，且同一次运行中后面还有助手消息。如果重试没有真正开始，仍然保留。
3. 错误只留一句说明，删除内部错误名称。规则见下表。
4. 读取图片。`ExportDependencies` 增加可选的 `readImage(ref)`，由 `ui-inprocess` 用现有的 `readSessionMedia` 和 `promptImageOwner` 实现，不另写文件读取。
   - 只内嵌 png、jpeg、gif、webp，逐张读取。音频和视频只显示文件类型。
   - 分支会话继承的图片会读取失败。这是[会话存储](../../session-storage/architecture.md)有意的限制，本轮不放开。
   - 读取失败、格式不支持或没有传入 `readImage` 时，标记为缺失，导出继续。
   - MCP 工具成功时，output 中有一行 `[Media: <路径>]`。HTML 按引用中的路径精确删除这一行，读不到的图片和音视频也一样：页面已经显示了文件名或类型，不应再暴露本机路径。JSONL 保留原文。工具失败时，这段文字在 JSON 格式的 `error` 里，不做处理。
5. 重新计算 HTML 的消息数，`ExportResult.messageCount` 也使用这个数。token 仍按整个会话统计。筛选后没有消息时，同样报 `EMPTY_SESSION`。

`collect.ts` 需要额外交给 `reader.ts` 两份对应关系：媒体记录对应的原始引用，以及每条消息的 `runId`。它们只在内存中使用，不写入任何文件。页面需要按运行分段，所以 `reader.ts` 把 `runId` 换算成段落序号，只把序号写进 HTML 数据。

### 错误的显示文字

| 错误类型 | HTML 显示 |
|---|---|
| `MessageAbortedError`，以及旧数据中内容为 `Lifecycle aborted` 的 `Unknown` | `Stopped by you`，灰色小字。原文不显示 |
| `MessageOutputLengthError` | `Response incomplete: output limit reached.` |
| `MessageContentFilterError` | `Response incomplete: content was filtered.` |
| `MessageStreamInterruptedError` | `Response interrupted. The text may be incomplete.` |
| `APIError`、`ProviderAuthError`、`Unknown` | 原文去掉 `(request_id: …)` 和 `[prompt-cache …]`；旧数据中的 `400 {JSON}` 只取其中的 `error.message`。去掉后为空时，显示 `The request failed.` |

同一条消息既有错误又有中断提示时，只显示一次。只有中断提示、没有错误时，显示提示文字，并去掉两端的方括号；用户取消的提示统一显示为 `Stopped by you`。

### 图片单独存放

会话数据已经编码成 base64。图片如果也放在里面，会被编码两次，体积约为原图的 1.78 倍。单独存放时约为 1.33 倍。

因此在 `template.html` 增加一个 `<script type="application/json" id="session-images">`，内容是“序号 → base64”的 JSON。base64 不含 `<`，不会提前结束标签。`render.ts` 的占位符列表同步增加 `IMAGES`。

CSP 已经允许 `img-src data:`，不用修改。

## 2.4 Stage 3：HTML 版式

涉及 `template.js`、`template.css`。修改后运行 `generate-session-export-assets.mjs` 重新生成资源。视觉参考是 [style-preview.html](./style-preview.html)。

| 项目 | 做法 |
|---|---|
| 页头 | 保留现有的小标题、标题、统计行和 Session details。统计行只留提问数、输入 token、输出 token，缓存占比写在输入 token 下方；没有缓存数据时不显示占比。其他数字放进 Session details |
| 用量缺失 | 只在 `usageCoverage.unknown > 0` 时显示，例如 `2 replies reported no usage` |
| 回合 | 一条用户消息开始一个新回合。回合内按 `reader.ts` 给出的段落序号分段，每段只显示一次助手名称、模型和时长。时长取该段首尾消息的间隔。中途换模型时，在更换处再显示一次 |
| 配色和字体 | 只改 `template.css` 中的颜色变量和 `--serif` 的值，标题缩小到 28px 并用半粗体，窄屏随宽度缩小，斜体改为正体，其余规则尽量不动。数值和新增规则见 [style-preview.html](./style-preview.html) 中 `improve-2 tuning` 注释之后的部分，实施时合并进原规则，不保留两套 |
| 用户提问 | 浅色底块，角色和时间保持在正文上方。底块前后不再画分隔线 |
| 连续步骤 | 两个及以上连续的工具调用合并为一行，按类型计数，思考过程一并收入。单个调用直接显示。分类和用词与 Web 一致，最多列三类，其余计入 other |
| 失败步骤 | 在合并行显示 `1 failed` |
| 命令 | 按原样多行显示。除命令以外的参数仍要列出 |
| diff | `edit` 的输出和 `write` 的 `diff` 使用红绿底色，保留 `+`、`-` 符号。`---` 和 `+++` 文件头不着色 |
| MCP 工具名 | 把 `mcp_s<长度>_<服务>_t<长度>_<工具>` 显示为“服务 · 工具”。解码时从左到右处理一次：`__` 还原为 `_`，`_x<十六进制>_` 还原为对应字符。超长名称带哈希后缀，无法解析，显示原名 |
| 压缩 | 有摘要时，在摘要处显示一条分界线，点开看摘要全文。没有摘要时，在最后一条含压缩内容的消息后显示分界线。不再逐段标记 |
| 工具图片 | 放在对应工具的展开内容里，合并行显示图片数量，例如 `2 images` |
| 失败和中断 | 失败用红线加一句说明；中断提示显示为灰色小字 |

### 哪些内容会断开步骤分组

| 内容 | 处理 |
|---|---|
| 助手正文、用户消息 | 断开 |
| `runId` 变化 | 断开，并开始新的一段 |
| 压缩分界线、错误、中断提示 | 断开，单独显示 |
| 调用子代理（`agent` 的 spawn 和 send、`subagent_run`） | 断开，单独显示一行子代理名称。它的报告已不在 HTML 中，这一行要容易看到 |
| 后台命令（输入中 `run_in_background` 为 `true`） | 断开，单独显示 |
| `todo_write`、`history` | 不断开，计入 other。界面会隐藏它们，但 improve-1 已确定保留 `todo_write` |
| 旧数据中的 `role: "system"` 消息 | 断开，显示为灰色小字 |

Web 的分组代码依赖 React 和 i18n，不能直接用于离线页面，所以在 `template.js` 中写一份精简规则。

现有的转义、链接过滤、CSP、打印展开和 20 行预览都保留。

## 2.5 需要同步的文档

实施时更新 [data-model.md](../data-model.md)、[architecture.md](../architecture.md)、[dfd-interface.md](../dfd-interface.md) 和 [test.md](../test.md)。过时的位置见 [01 §1.5](./01-problem-analysis-and-current-state.md)。

## 2.6 风险与回滚

| 风险 | 应对 |
|---|---|
| 筛掉了不该删的内容 | 只按明确的 `runtimeInput` 类型删除，JSONL 始终保留全文 |
| 新版式引入脚本注入 | 所有新增字段都经过 `escapeHtml`，现有的安全测试继续运行并补充新字段 |
| 图片使文件过大 | 沿用 improve-1“不设大小上限”的约定，验收时记录体积和内存 |
| 合并步骤后难以查找细节 | 展开后保留完整输入、输出和错误 |

每个 Stage 单独提交，可以分别回退。本轮不改数据库，不需要迁移。

## 2.7 顺序

Stage 1 → Stage 2 → Stage 3。前两个 Stage 完成后，内容问题已经解决；Stage 3 只改页面。

## 2.8 不在本轮

- 导入 JSONL、导出子代理的完整过程、自动脱敏。
- HTML 的搜索、侧边栏和筛选。
- 请求 ID、执行耗时等诊断字段。
- 修改下载文件名。
- 修复压缩摘要在写入阶段的时间定位。
