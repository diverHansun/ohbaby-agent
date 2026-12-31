# session-export 模块 architecture.md

前置文档：[goals-duty.md](./goals-duty.md)。下文每个组件都标了它服务的目标（G）和职责（D）。

---

## 一、Architecture Overview（总体架构）

模块对外只有一个入口。内部分三步：**收集 → 渲染 → 打包结果**。

```
                 exportSession(sessionId, format)
                              │
                ┌─────────────▼──────────────┐
                │ Collector（收集）           │  D1 D2 D3 D7
                │ 读 session + 主上下文消息    │
                │ 过滤 / 标注 / 汇总统计       │
                └─────────────┬──────────────┘
                              │ ExportDocument
              ┌───────────────┴────────────────┐
     ┌────────▼────────┐              ┌────────▼────────┐
     │ JSONL Renderer  │  D4          │ Reader（筛选）   │  D5
     │ 一行一条记录     │              │ 去掉内部内容、读图│
     └────────┬────────┘              └────────┬────────┘
              │                       ┌────────▼────────┐
              │                       │ HTML Renderer   │  D5
              │                       │ 模板 + 嵌入数据   │
              │                       └────────┬────────┘
              └───────────────┬────────────────┘
                ┌─────────────▼──────────────┐
                │ 入口：生成文件名，组装        │  D6
                │ ExportResult                │
                └────────────────────────────┘
```

| 组件 | 负责什么 | 依赖 |
|---|---|---|
| **入口（index）** | 校验参数，按格式选渲染器，生成建议文件名，返回 ExportResult | Collector、两个 Renderer |
| **Collector** | 读会话和消息，转成 ExportDocument。过滤规则见 [data-model.md §二](./data-model.md) | 注入的 `SessionManager.get`、`MessageManager.listBySession` |
| **JSONL Renderer** | ExportDocument → JSONL 字符串 | 无 |
| **Reader** | 决定 HTML 的读者能看到什么：去掉内部通知，简化错误，读取图片。规则见 [data-model.md §四](./data-model.md) | 注入的 `readImage`、`readLinkedImage` |
| **HTML Renderer** | ReaderPage → 单文件 HTML 字符串 | 生成好的模板资源 |
| **HTML Viewer（模板）** | 在浏览器里运行：解码嵌入的数据，渲染页面，处理折叠 | 内联的 marked |

依赖方向是单向的：入口 → Collector / Renderer → core 的类型。模块不依赖 adapter、server、TUI，也不依赖 `adapters/ui-state` 的 UI 投影。

---

## 二、Design Pattern & Rationale（设计模式与理由）

### 2.1 用了什么："中间数据 + 多个渲染器"

Collector 产出一份 ExportDocument，JSONL 直接输出，HTML 经过 Reader 筛选后再渲染（G3）。

- 该不该导出、怎么标注，只在 Collector 里写一遍。JSONL 因此是完整记录。
- 给人看的取舍只在 Reader 里写。被去掉的内容不会进入 HTML 文件，而不只是在页面上藏起来。
- 渲染器是纯函数，输入一个对象、输出一个字符串，测试最简单。

### 2.2 刻意没用的

- **没有用 Strategy 注册表或插件机制。** 现在只有两种格式，入口里用一个 `switch` 就够了。等真有第三种格式再考虑（YAGNI）。
- **没有复用 UI 投影（`adapters/ui-state/persistent-store.ts` 的 `messageToUiMessage`）。** UI 投影会去掉 compact 掉的 part，摘要只显示一行，还会把 todo 工具藏起来，这和 G1 冲突。而且它属于 adapter 层，导出模块依赖它会让依赖方向反过来。代价是 displayText、sourceOrder、runtimeInput 这几条规则要在 Collector 里再写一份，大约十几行，见 data-model §2。
- **没有做流式输出。** 会话内容一次性读进内存，拼成一个字符串。这是为了保持简单而接受的代价。会话可能很大（MCP 输出、图片、长历史），而且经过 RPC 时还会整份复制一次，所以大会话的耗时和内存要在验收时实测。实测结果不能接受时，再考虑流式输出。

---

## 三、Module Structure & File Layout（模块结构与文件组织）

```
packages/ohbaby-agent/src/services/session-export/
├── index.ts                 对外入口：exportSession()，以及导出类型和错误码（稳定接口）
├── types.ts                 ExportDocument / ExportMessage / ExportPart / ExportResult
├── errors.ts                稳定的业务错误码
├── collect.ts               Collector
├── jsonl.ts                 JSONL Renderer
└── html/
    ├── reader.ts            Reader：筛选消息、简化错误、读取图片
    ├── visuals.ts           导出时画好流程图和公式，找出正文引用的本地图片
    ├── render.ts            HTML Renderer：把数据填进模板
    ├── template.html        页面骨架（源文件）
    ├── template.css         样式（源文件）
    ├── template.js          浏览器端渲染脚本（源文件）
    └── assets.generated.ts  由脚本生成，不手改

packages/ohbaby-agent/scripts/generate-session-export-assets.mjs
```

- **稳定接口**只有 `index.ts` 导出的内容，其余文件都是内部实现。
- **模板资源的处理方式照搬 `system-prompt` 的做法**：`template.*` 和 marked 的 UMD 文件由 `generate-session-export-assets.mjs` 生成为 TS 字符串常量（`assets.generated.ts`）。构建脚本里加上 `--check`，确认生成结果没有过期。这样做的好处：
  - 运行时不需要读文件，tsup 打包、npm 发布都不用额外拷贝资源。pi 用的是"运行时 readFileSync，打包时拷贝资源"，它自己在打包上就出过错。
  - 模板仍然是正常的 `.html`、`.css`、`.js` 文件，编辑器能高亮，能 lint。
- **marked 的来源**：版本和 web 用的保持一致（`^15`）。生成脚本从 `marked/lib/marked.umd.js` 读出代码，写进 `assets.generated.ts`，供页面使用。`visuals.ts` 在后端也用同一个包解析正文，所以它是运行时依赖。

---

## 四、HTML 页面结构与安全约束

参考 pi 的 `export-html`，只保留线性会话需要的部分。Pi HTML 包含全树，JSONL 只含当前分支；ohbaby 的 HTML 只去掉界面本来就不显示的内容，见 data-model §四。

### 4.1 页面组成

1. `<head>`：CSP meta、内联 CSS。
2. `<script id="session-data" type="application/json">`：筛选后的会话 JSON 先做 UTF-8 编码，再转成 base64 放在这里。base64 里不会出现 `</script>` 或 `<!--`，所以不需要额外转义。这是 pi 的做法。
3. `<script id="session-images" type="application/json">`：图片的 base64 数组，消息里只记序号。图片如果放进上一项，会被 base64 编码两次，体积约为原图的 1.78 倍，单独存放约为 1.33 倍。
4. 内联的 marked UMD 和 `template.js`。浏览器端用 `atob` 加 `TextDecoder('utf-8')` 解码数据，然后渲染。

### 4.2 页面功能

**保留的：**
- 页面顶部只有标题、导出时间和三项统计；编号、路径、模型等完整元数据放入默认关闭的 `Session details`。
- 正文按 Markdown 渲染。
- 思考过程可以折叠，默认折叠。
- 连续的工具调用合并成一行，可以展开。输出超过 20 行时先显示预览，提示"还有 N 行"。
- 用户上传和工具返回的图片直接显示，规则见 §4.3。
- 助手正文里的 Mermaid 流程图、LaTeX 公式和本地图片直接显示，规则见 §4.4。
- 上下文压缩的分界线和摘要。
- 错误和中断的提示。
- 打印时展开全部详情，结束后恢复原状态；隐藏“还有 N 行”的操作提示，让长代码和输出自然跨页。
- 跟随系统的浅色和深色主题（`prefers-color-scheme`）。

**阅读版式（2026-10-17 确定，2026-12-31 微调）：**

- 单栏，正文约 46rem 行宽。用细线分段，不用卡片；只有用户提问放在浅色底块里。
- 颜色用中性灰，不带黄。只有链接、助手名称、代码增删和需要注意的状态使用彩色。
- 全部文字使用系统无衬线体，不加载远程字体。代码用系统等宽体。标题 28px 半粗，窄屏随宽度缩小。
- 角色和统计标签用小号大写字距。普通完成状态不显示；运行中用冷色实心点，工具错误用警示色实心点；回答失败单列一行并带左侧警示线。
- 时间按读者本地格式显示，原始 ISO 保留在 `datetime` 和悬停提示里；同一天的后续消息只显示时刻。
- 工具折叠行显示工具名和输入摘要，单行省略。完整内容在展开后保留。
- Markdown 容器采用 `white-space: normal`，用 marked `breaks: true` 保留正文软换行；行内代码和代码块用 `pre-wrap` 保留空格。
- 折叠标题和链接有键盘焦点框。窄屏（≤560px）统计改两列、隐藏工具输入摘要、收紧缩进。
- 数据无法解码时显示可读提示，而不是空白页。打印强制浅色、去掉折叠箭头，长代码和输出允许跨页连续排版。

步骤的分类和用词沿用 Web（`activity-groups.ts`、`tool-kinds.ts`）。那份代码依赖 React 和 i18n，不能用于离线页面，所以 `template.js` 里有一份精简规则。

**不做的：**
- 分支树和侧边栏、搜索、深链接、分享。线性会话用不上这些。
- highlight.js 代码高亮。它有 120KB，代码块用等宽字体显示就够了。
- 跟随 TUI 当前主题配色。
- 页面里的"下载 JSONL"按钮。需要 JSONL 时直接导出 JSONL 就行。

### 4.3 安全约束（G5）

| 风险 | 防护 |
|---|---|
| 消息里的 `<script>`、`<img onerror>` 等原始 HTML | marked 的 `tokenizer.html` 和 `tag` 都返回 `undefined`，HTML 一律当纯文本转义。参考 pi 的配置；pi 当前内嵌 marked 18，ohbaby 使用 15，因此必须执行最终 HTML 的安全测试 |
| `javascript:` 链接 | 链接和图片用两套规则。**链接**：先去掉控制字符，只允许 `https?`、`mailto` 和相对路径，被拒绝的链接只显示文字。**Markdown 正文里的图片**：页面自己从不加载，只显示导出时已经内嵌的本地图片，其余只显示 alt 文字 |
| 插进页面的其他字段，比如工具名、模型名、数字 | 统一经过 `escapeHtml`。思考过程和工具输入输出按纯文本显示，不走 Markdown |
| 单独存放的图片 | 只内嵌 png、jpeg、gif、webp，由后端按原有的会话归属检查读取。base64 不含 `<`，不会提前结束 script 标签。分支会话不能读取原会话的图片，显示为缺失 |
| Mermaid 流程图 | 作为 `<img>` 里的 SVG 显示。浏览器不会执行图片里的脚本，也不会加载外部资源 |
| 公式 | KaTeX 使用 `trust: false`，不生成链接、图片和自定义 HTML |
| 正文引用的本地图片会进入分享出去的文件 | 只读本会话的存储目录和本机工作区，先解析符号链接再判断位置；按文件内容确认是 png、jpeg、gif、webp，单张不超过 10 MB。远程工作区的图片不读取 |
| 旧会话写在工具输出里的 MCP 图片 | 工具输出是纯文本，所以在转义之前，先单独提取 `![…](data:image/(png\|jpeg\|gif\|webp);base64,<只含 base64 字符>)` 这种片段，渲染成 `<img>`，剩下的文字照常转义。**SVG（`image/svg+xml`）和其他 MIME 类型一律不渲染**，因为 SVG 可以夹带脚本 |
| 打开页面时请求远程资源，等于给追踪服务器报信（pi 没防） | CSP 写成 `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'`。效果是**页面不会自动加载任何外部资源**，图片只能是内嵌的 data URI。但用户点击允许的链接时仍然会跳转，这是正常行为。另外要注意：`'unsafe-inline'` 也会放行被注入的内联脚本，所以 CSP **不能**当作防脚本注入的第二道防线，防注入只靠前面几行。这一版不做脚本 hash |
| 内联事件属性 | 模板里不写 `onclick=` 这类属性，统一用 `addEventListener` |
| 模板拼接时 `$` 被当成替换语法（pi 的 bug：花费金额丢了 `$`） | `render.ts` 调用 `String.replace` 时传函数，不传字符串 |

### 4.4 流程图、公式和本地图片

Web 端会画出这三种内容，导出页面也一样。它们在导出时由 `visuals.ts` 处理好，页面只负责放到原来的位置：

1. 后端用同一版本的 marked 解析助手正文，找到流程图、公式和图片。
2. 画好的结果和原文片段（`raw`）一起写入数据。页面再次解析正文，遇到相同的片段就换成结果。公式的识别规则因此只在后端有一份。
3. 语法错误、图表类型不支持、源码过长或图片读不到时，不写入结果，页面照常显示源码或 alt 文字。

为什么不在页面里画：流程图库约 730 KB，KaTeX 约 270 KB，会进入每个用到它们的文件。画好的流程图通常只有几 KB。

公式需要 KaTeX 的样式和字体，约 400 KB，只在页面有公式时加入。没有用浏览器自带的 MathML，是因为 Chrome 不支持多行公式的列对齐。

公式的识别规则和 Web 的 `markdown-math-syntax.ts` 相同，修改时要同步。用户的提问不画图，和 Web 一致。

---

## 五、Architectural Constraints & Trade-offs（约束与权衡）

| 选择 | 放弃的方案 | 代价 |
|---|---|---|
| HTML 在浏览器端渲染（pi 的做法） | 在后端渲染成静态 HTML、不带 JS | 每个 HTML 文件都会带一份 marked 和模板脚本，实际体积以构建产物为准。换来的是折叠交互，并且和 pi 的成熟实现保持一致 |
| 不用 DOMPurify，靠"禁用原始 HTML + 过滤 URL + 转义" | 像 web 一样用 DOMPurify | 安全性完全依赖 marked 的配置和转义是否正确，CSP 帮不上忙，必须用 [test.md](./test.md) 里的 XSS 用例守住 |
| 模块不写文件 | 模块直接写到 Downloads | 调用方要自己保存。好处是 TUI 和网页端共用同一个接口，远程模式下文件也写在用户自己的机器上 |
| 不复用 UI 投影 | 复用 `messageToUiMessage` | 少量规则写了两份（displayText、sourceOrder、步骤分类），UI 改规则时要记得同步。输入是否已发送的判断由调用方传入，没有重复 |
| 不做代码高亮 | 内联 highlight.js | 代码块没有颜色 |
