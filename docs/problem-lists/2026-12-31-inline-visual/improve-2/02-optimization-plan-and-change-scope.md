# 2. 优化方案与改动面

[00](00-discussion.md) 记录已确认的产品范围。本页给出实现建议，[01](01-problem-analysis-and-current-state.md) 列出代码依据，[04](04-test-and-acceptance.md) 规定验收方法。

## 2.1 从一次对话到一份文件

用户问弹簧在什么位置速度最大。模型把演示写入当前会话的 `visuals/spring.html`，在最终回答里给出推导和一个普通文件链接。Web 在右侧准备预览，图启动成功后才显示 Files。用户接着要求加一条能量曲线，模型 Edit 同一文件，右侧显示新版。前后两个链接都打开这份文件的最新内容。

| 职责 | 沿用什么 | 本轮增加什么 |
|---|---|---|
| 模型 | 主代理、会话环境、Write / Read / Edit | 创建完整 HTML，修改后再次引用 |
| 会话 | 最终回答、Markdown 文件链接 | 只向当前会话的 Files 提交一次预览请求 |
| Files | 目录树、作用域、读取、源码、下载和切页 | Visual、SVG、Mermaid 预览，Visual 就绪后展开 |
| Visual | 现有 iframe、脚本检查、超时、Three.js | 处理整份文档，在内存中准备预览和独立 HTML |

不新增工具、数据库表、消息类型、文件服务或独立侧栏。会话消息不存图的第二份源码。工具调用记录仍按现行规则保存。

## 2.2 文件和引用约定

### 文件归属

- 使用当前会话环境实际提供的 scratch，路径示例为 `<scratch>/visuals/spring.html`。没选项目时也按环境提醒定位。SSH 会话使用执行端路径，绝不拼出一条本机替代路径。
- 只把 `root=session` 下规范相对路径第一段恰为 `visuals`、扩展名为 `.html` 的文本文件作为 Visual。模型优先取简短的描述性文件名。不同图用不同文件，用户要求修改时才更新原文件。沿用工具的审批、冲突保护和文件生命周期。
- 正文示例为 `弹簧斜坡演示 [spring.html](/实际会话目录/visuals/spring.html)`。路径含空格时用现有尖括号写法。模型和用户都能读懂链接，无须额外 JSON 指令。
- 解析复用 `file-ref-target.ts` 的路径规则。自动展示仅接收绝对路径。按当前 scope 的 `sessionRootPath` 做路径段匹配，沿用现有解码、平台路径、越界检查和服务端链接限制。统一使用解析后的 session 相对路径读取。禁止仅凭文件名、包含 `/visuals/` 或链接文字识别。若工作区和 scratch 确实同根，仅对该目录优先认作 session。落入更具体的项目根时仍服从原来的根匹配。
- 普通 HTML 保持源码查看和已有浏览器打开途径。指向行号的链接直接定位源码，不触发自动运行。工作区 `visuals/`、host 文件、Markdown 中的 `visual` 示例均不执行。

### HTML 与 Three.js

源文件是完整的 UTF-8 HTML，含文档声明、head、body、视口设置、样式及交互代码。3D 图在 head 中用下面这条声明请求 Three.js。

```html
<meta name="ohbaby-visual" content="three">
```

文件是否属于 Visual 仍由路径决定。2D 图省略它。场景代码直接使用全局 `THREE`。不根据变量名、注释或代码字符串猜测依赖，不要求模型写库正文。项目当前只提供核心库，未提供 OrbitControls。页面所需的其他资源应自包含，避免外部网络和相邻文件依赖。

### 主代理提示词草案

替换 `prompts/primary/base.md` 的 `## Visuals`，沿用现有文件链接和 scratch 说明。下面是提示词正文，文件约定与前端同时发布。

```markdown
## Visuals
- For an interactive explanation, write a complete, self-contained HTML page (doctype, html, head and body) under visuals/ in this session's scratch directory. Use inline CSS and JavaScript, SVG or Canvas. Keep static diagrams in Mermaid and formulas in LaTeX.
- For 3D, put <meta name="ohbaby-visual" content="three"> in the head and use the provided global THREE. No add-ons, external requests or browser storage.
- Make the visual clear, elegant and easy to understand. Design and style its controls to suit it, drawing inspiration from open-source UI libraries if helpful. Keep labels and controls readable on narrow screens. Check calculations at thresholds and on both sides. Round only for display.
- To revise a visual, read and edit the same file. After creating or updating it, link the file by absolute path in your final answer and explain the key point. If you cannot save it, say so.
```

文件名可能对应多张候选图且上下文不能消除歧义时再询问。写入受限时不声称已经生成，不擅自换到项目或临时目录。产品开发、普通网页和用户明确指定的文件任务遵循原任务要求。

## 2.3 何时自动打开

### 只看当前回合的最终回答

1. 在 `AppController` 判断连接与同步状态，只跟踪本窗口在同步就绪后观察到的主会话活跃回合，要求 `trigger === "user"`。回合结束或最终消息补齐时，复用[会话现有的回合投影](../../../../apps/ohbaby-web/src/ui/conversation/ConversationStream.tsx#L383)，避免流式输出时反复扫描历史。初次载入已结束的历史、后台任务、侧聊、子代理和压缩摘要都不自动展开。
2. 同一 `runId` 的 `timing.status === "succeeded"` 和 `answerId` 都成立后，才取最终回答的 `messageBodyText`。前者可能先到，不能在 SSE 结束回调里只查一次。不要以 `foldable`、某个气泡挂载、写工具完成或目录事件代替回合成功。
3. 用现有 Markdown 解析器读取普通链接 token。排除代码、图片、工具和中间消息。多张图按正文顺序只自动打开首个符合约定的链接，其他链接仍可点击。每个会话的每一轮最多自动打开一次，重绘、关闭或失败不重复弹出。下一轮同一路径可以再次更新。用户关闭后，只记住当前会话刚关闭的那份图的路径和源文本。若追问仅再次引用且内容未变，就不重开。显示下一张图、切会话或变更绑定时清除这条记录。
4. 手动点击或按 Enter 不受自动打开记录限制。历史链接指向当前文件。文件不存在时显示 Files 的缺失提示，不执行旧缓存。切回会话、回退、断线重建或变更绑定时取消未完成请求，不能让旧任务接管新窗口。

### 用户正在做别的事时

| 状态 | 行为 |
|---|---|
| 宽屏，面板关闭或正在看上一张 Visual | 准备好再打开或切换。自动打开时收起文件树，保留展开入口，不移动输入焦点 |
| 正在看同一张图 | 在原位置换新版，保持用户设定的面板宽度和文件树状态。内容没变不重启 |
| 用户正在看普通文件、终端或侧聊 | 保留当前页面，点回答里的图名再切换 |
| 窗口小于 1024px | 现有侧栏会盖住聊天并禁用输入，改为点击打开。不后台启动图 |
| 等待期间用户关闭、切页或另选文件 | 用户操作优先。取消旧请求，后到的结果不能重新弹出 |

后三项是减少打断的默认建议。手动打开时用户已经选择了文件，允许在 Files 内显示加载和失败状态。前端自动打开只响应最终链接，不另行验证模型确实调用过哪一种写工具。

## 2.4 读取、准备、显示

### 取得正确的内容

由 `use-files-panel.ts` 负责接收请求和取消，文件读取与缓存只归 `FilesStore` 管。为它增加一次性的会话文件预读入口，复用 `SessionFilesApi.scope(rootSessionId, signal)` 和 `read({rootSessionId, fileGeneration, root: "session", path, signal})`。根路径已知时直接读文件。即使远端 Files 处于 suspended，也只放行这次明确的预读，不启动目录监听或整页刷新。

- 本地和 SSH 走同一份文件判定。远端 Files 隐藏时会暂停，遇到可能是 Visual 的绝对路径才按需取 scope。已有 scope 是 ready 但会话根为空时，重新取一次。自动展示仍拿不到根就跳过，不为历史回放或无关链接建立 SSH 连接。
- 用户主动点击疑似 Visual 的链接时，若远端会话根仍为空且允许连接，沿用 Files 的 `list`，以当前会话及代次列一次 `root: "session", path: ""`。用返回的 `rootPath` 重新核对完整链接，通过后才能读。连接失败或无权访问时给出现有提示，不回退到本机。普通远程 host 链接、通用下载和 watch 的限制不变。
- 同时只准备最新请求。复用取消信号及请求序号，复核会话、绑定、文件代次、相对路径和当次请求。文件代次相同也可能有新版。同一路径的文本未变时不重启。候选只保留一份待显示文本。成功时沿用 Store 的代次校验，将它交给原有预览缓存并由目标页接管。失败或取消就释放，不能提前覆盖已显示的内容。当前文件的最新源码仍可在 Files 查看，和上次成功运行的版本分开。首次接管跳过 [FilesView 的挂载重读](../../../../apps/ohbaby-web/src/ui/side-panel/files/FilesView.tsx#L236)，之后正常刷新。
- 目录变化只刷新当前预览。模型运行期间先合并同一文件的变动。回合成功后，刷新与链接打开共用一次重读。失败或中断时不自动运行可能残缺的草稿，提示用户手动刷新。非运行期间沿用本地文件刷新。远端在打开、手动刷新或重连后重读。旧请求返回时若已失效，丢弃并释放相关资源。

### 同一份页面只启动一次

| 情况 | 预览处理 |
|---|---|
| 自动准备 | 在右侧最终预览位置为目标 Files 页保留稳定的挂载点。准备中采用真实可见区域尺寸，透明、不可聚焦及点击，不挤压聊天。不能用零宽容器或先打开面板 |
| 启动成功 | 沿用现有消息来源检查，只接收当前 iframe 的信号。文档 load 后等一次绘制机会，例如连续两次 requestAnimationFrame，期间没有启动错误，才报告就绪。只切换可见性和布局，不改父节点、React key 或 srcdoc |
| 加载或脚本失败 | 读取失败、依赖加载失败、解析失败、启动异常、循环超时或启动超过 5 秒，撤掉候选。首次失败保留聊天链接，用现有提示说明原因。手动打开可看源码并重试 |
| 同文件更新 | 旧图保留到新版成功，随后销毁旧实例。新版失败时标明仍显示上次结果，用户可打开最新源码。文件已删除、权限撤销或绑定变化时清除旧图 |
| 关闭或过期 | 清理 iframe、监听、计时器、待处理的帧和对象 URL。旧实例的消息不能影响当前页面 |

页面切到后台时，浏览器可能暂停绘制。参照[后台任务的可见性处理](../../../../apps/ohbaby-web/src/ui/side-panel/background-tasks/use-task-output.ts#L93)，后台只保留最新请求，等页面可见再开始。准备途中隐藏则暂停 5 秒启动计时，不在后台展示。恢复时重新检查会话、连接和用户选择，继续计时并等到前台绘制机会。脚本内部的同步循环检查始终生效。

第一阶段用真实侧栏先验证以下两种布局。两种都不搬动 iframe，也不先跑一遍再重新执行。

- **侧栏已关。** 从 [revealPage](../../../../apps/ohbaby-web/src/ui/side-panel/use-side-panel.ts#L268) 提取选用或创建 Files 标签的逻辑。只算出待展示的标签和状态，保留原来的 tabs、activeTabId 和焦点。在原来的侧栏位置用这份临时状态渲染同一棵组件树。准备期间脱离布局、透明且 inert，`AppShell` 仍按侧栏关闭处理。暂停 FilesView 的目录读取、挂载刷新和选择回写。就绪后沿用同一标签 ID 提交状态并显示，失败直接丢弃临时状态。平时关栏不挂载。
- **正在看图。** 在 [FilesView 预览列](../../../../apps/ohbaby-web/src/ui/side-panel/files/FilesView.tsx#L593)中保留运行中的图和至多一个候选。用请求 ID 区分实例，放在按文件路径更换 key 的 FileViewer 外，文件标题和按钮仍归查看器。就绪时撤下旧图，保留候选原节点。关栏、切页时清理。

就绪只说明文档已启动并获得绘制机会，不承诺图形内容或计算正确。启动后的一般脚本异常保留图并显示提示，循环超时则停止该实例并提供源码。

## 2.5 预览和单图下载

### 共用一条文档处理路径

1. 只处理 Files 返回的 UTF-8 文本。区分[文件预览的 1 MiB 读取上限](../../../../packages/ohbaby-sdk/src/contract/files.ts#L193)和[脚本运行前的 50,000 字符限制](../../../../apps/ohbaby-web/src/ui/shared/interactive-visual.ts#L18)。后者按注入库之前的源码计算。先沿用现有限制，避免在主线程同步解析 1 MiB 的脚本。超过运行上限但可读取时显示源码和原因。后续依据真实演示的体积和解析耗时再调整。
2. 用已有 parse5 解析完整 HTML。要求有文档声明和明确的 html、head、body 起始标签，不能把解析器为片段自动补的节点当成原文。只认 head 中的依赖声明，按节点位置处理。相同文本出现在注释、脚本、示例代码里都不生效。保留声明、原有样式与脚本顺序，不再把文档套入第二个 body。源文件始终只读。
3. 运行副本先处理模型脚本和事件处理器的循环检查，再加入现有离线策略、可覆盖的默认排版和启动脚本。策略在任何模型内容之前生效。需要 3D 时才加载 `loadThreeSource()` 返回的经典脚本文本，保留许可声明，放在场景脚本前。不要给库插入循环检查，也不要把 Vite 模块文件本身塞进页面。
4. 预览只用 `sandbox="allow-scripts"` 的 iframe。沿用宿主页的 `frame-src 'none'`、子页面离线策略和 250 ms 同步循环检查。只接受当前实例的就绪、异常、超时信号，不开放文件或宿主操作。按页面逻辑响应容器尺寸，不设置消息高度上限，不替模型重绘 Canvas。
5. 源码视图与复制始终取原文。图完成后从 Files 的下载入口取得当前成功预览对应的源文本，调用同一处理逻辑，生成含隔离 iframe 的完整离线 HTML，外层用原文标题并铺满视口，内层沿用沙箱、离线策略和循环检查。下载版超时在页内提示，不注入发往 ohbaby 的消息脚本。按上下文转义嵌入内容，保证引号、HTML 实体和脚本结束符不会破坏外层页面。用现有 `downloadBlob` 保存并清理临时 URL，不写回 scratch。

下载产物不包含令牌、连接参数或宿主接口。未用 Three.js 时不打入库。外部资源、未提供的插件及设备不支持 WebGL 2 时不能承诺正确绘制。提示词要求自包含，已发现依赖缺失时给出具体提示，不把缺库的源文件当作可独立运行的成品交付。

本地和远端都只对成功预览过的 Visual 文本生成单图文件，不为此放开远程通用下载。若新旧版本不一致，先显示“上次预览”并暂停成品下载，防止拿错文件。区分源码复制和成品下载，避免 Visual 误走通用原文件下载。普通文件仍用原来的接口。

### 其他文件

| 文件 | Files 中打开 | 出错时 |
|---|---|---|
| 独立 SVG | 用 SVG 图像 Blob 和 img 显示，禁止把文件原文插入宿主 DOM。换图或卸载时撤销 URL | 解码失败可看源码 |
| `.mmd`、`.mermaid` | 调用 `renderDiagram(text)`，显示已清洗的 SVG。复用现有主题和限制 | 未识别、超限、语法错误显示原因和源码 |
| Markdown、普通 HTML | 保留 Markdown 原有图表、公式、图片和源码能力。普通 HTML 保持源码查看，网页仍交由浏览器打开 | 不为普通网页启动 Visual 运行环境 |

共用文件头部的预览与源码切换。只有会话 Visual 参与自动打开，SVG 和 Mermaid 文件由用户打开。行号定位、新文件切换、撤销、主题和迟到的异步结果按现有 Files 行为处理。

## 2.6 五个实施阶段

| 阶段 | 可独立检查的改动 | 验收 |
|---|---|---|
| 1. 验证右侧展示 | 用本地样本验证侧栏关闭时的准备位置、保留同一 iframe、启动失败和宽度变化，先不接模型 | A1–A4 |
| 2. 接通手动预览 | 完整文档识别、隔离预览、Three.js、单图下载和 Files 源码切换。复用现有文件 API | B1–B7 |
| 3. 接通会话 | 成功回合的链接识别、远程按需读取、自动展开、局部更新和取消 | C1–C8 |
| 4. 补齐文件类型 | 独立 SVG、Mermaid 预览。确认普通 HTML、Markdown、其他文件不受影响 | D1–D4 |
| 5. 切换生成方式 | 同批移除聊天内联专用路径、更新 TUI 和主代理提示词、生成提示词资源、同步模块文档、端到端验收 | E1–E6 与全部回归 |

前四步用样例验证，不提前改变真实模型的输出要求。每阶段审查、修复、验证再提交，不单独发布过渡状态。

## 2.7 改动面和兼容

| 位置 | 改动 |
|---|---|
| Web `ui/shared/visual-*`、`interactive-visual.ts` | 复用文档、循环防护和依赖加载，提取预览启停逻辑。去掉聊天占位、滚动观察、离屏计数和图块按钮 |
| Web `ui/side-panel/files/`、`SidePanel.tsx`、`use-side-panel.ts`、`shell/AppController.tsx`、`AppShell.tsx` | 在 Files 中做类型判断、预览、挂载、刷新和下载。保留原有树、源码及手动打开行为 |
| Web `ui/conversation/`、`shared/MarkdownBlock.tsx`、`markdown-renderer.ts`、`markdown.css` | 接通最终回答的文件入口。移除 `data-visual`、流式提示及仅为内联 iframe 加的滚动特判，不动 Mermaid 悬停与公式围栏逻辑 |
| Web 本地化、mock、测试 | 复用通用错误与操作文字，补齐新增文案和真实文件场景。替换专属内联 mock，保留循环与滚动回归 |
| Agent 与 CLI | 改主代理提示词、生成模板与单测。移除 TUI 提示用户去 Web 找内联图的特殊分支。旧围栏回到普通代码，消息原文不变 |
| 导出和存储 | 不改会话 HTML、JSONL 的导出范围。已存在的历史源码折叠逻辑可以保留。文件仍服从现有会话目录的生命周期 |
| 设计文档 | 实施时同步 `docs/ohbaby-web/inline-visual/` 和 Files 文档中的职责、状态与测试，明确旧约定适用范围 |

## 2.8 风险、回退与范围外事项

- **回退。** 先一起还原第 5 阶段的提示词和内联消费端，再按依赖逆序退回 Files 改动。保留用户文件、消息和链接，不做数据迁移。旧客户端可能只显示新文件的源码。
- **历史。** 旧链接不绑定版本。文件移走、会话分叉或清理后，无法访问时给出现有说明，不自动从另一会话取文件。文件回退沿用现有本地机制，不承诺远端有历史副本。
- **不做。** 新的作品面板、图形编辑器、滑块或播放进度持久化、统一控件模板、任意 HTML 沙箱预览、额外 3D 插件、整段会话附件打包。
