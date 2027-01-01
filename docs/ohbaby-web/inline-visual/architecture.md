# Visual 会话文件的架构

会话层的 `useVisualAnswer` 只追踪当前窗口看到的活跃回合，等成功状态和最终回答都到齐。`visual-links` 用 Markdown 解析结果与 Files 路径规则验证链接。FilesStore 通过现有接口取得会话根和文件内容，SSH 也使用执行端的会话根。

侧栏在实际宽度下准备预览。`VisualStage` 等 `VisualFrame` 就绪才显示同一个 iframe，保留已运行的页面直到新版可用。用户切换页面或会话时取消候选。窗口不足 1024px 或用户正在看别的内容时，由用户点击打开。

参见[第二轮实现方案](../../problem-lists/2026-12-31-inline-visual/improve-2/02-optimization-plan-and-change-scope.md)和[测试与验收](../../problem-lists/2026-12-31-inline-visual/improve-2/04-test-and-acceptance.md)。

---

## 首轮内联设计归档

以下记录 2026-12-31 的实现。旧 `visual` 围栏现按普通代码显示，不再运行。

> 前置：[goals-duty.md](goals-duty.md)。

## 1. Architecture Overview（架构概览）

沿用 [Mermaid 模块](../markdown-mermaid/architecture.md)的渐进增强：Markdown 先产出普通代码块，消息完成后，增强层把图放到代码前面，再把代码隐藏。不同的是，Mermaid 的结果是一段清洗过的 SVG，这里是一个隔离运行的页面。

```
消息文本
   │
   ▼
Markdown 渲染层        给真实的 visual 代码块打标记
   │  HTML
   ▼
消息视图              决定这段内容是否允许运行图（只有助手消息）
   │  DOM
   ▼
增强层                等到合适的时机，运行、超时、出错、切换、限制 3D 数量
   │  源码、颜色、Three.js（需要时）
   ▼
页面拼装              把这些内容拼成一份完整的 HTML
   │  srcdoc
   ▼
沙箱 iframe           运行模型写的内容，只通过消息报告“已启动、高度、错误”
```

依赖只有一个方向，沙箱里的内容不能反过来调用会话页面。

## 2. Design Pattern & Rationale（设计模式与理由）

**渐进增强**：代码块本来就在页面上，图没画出来时退回它即可。复制逻辑也不用改。

**沙箱 iframe**：模型写的脚本必须能运行，所以不能像 Mermaid 那样靠清洗来保证安全。浏览器的沙箱给它一个独立的来源，读不到会话页面。

**页面一次拼好**：颜色、启动脚本、Three.js 和模型写的 HTML 按顺序写进同一份 `srcdoc`，由浏览器正常解析。Three.js 作为普通脚本排在前面，模型的脚本运行时已经能用 `THREE`，不需要额外的加载握手。

不引入状态管理库、消息协议版本或任务队列。每个图的状态放在自己的 DOM 上，跨图共享的只有一份“正在运行的 3D 图”名单。

## 3. Module Structure & File Layout（模块结构与文件布局）

路径相对 `apps/ohbaby-web/`。

```
src/ui/shared/
├── interactive-visual.ts         新增：识别、等待提示、运行、出错、切换、3D 名单
├── visual-loops.ts               按需解析图内脚本，在循环体里插入耗时检查
├── visual-document.ts            新增：把源码拼成 srcdoc，纯函数
├── visual-three.ts               新增：只负责引入构建好的 Three.js 文本
├── markdown-renderer.ts          给 visual 代码块打标记
├── markdown-math-syntax.ts       修正代码块是否闭合的判断
├── MarkdownBlock.tsx             两个组件各加一个 visuals 开关，默认关闭
└── markdown.css                  图、提示行和切换按钮的样式
src/ui/conversation/
├── MessageRow.tsx                只给助手消息打开开关
└── ConversationStream.tsx        鼠标在图上往上滚时，停止跟随底部
index.html                        加上 frame-src 'none'
vite.config.ts                    把 Three.js 打成一个可以内联的脚本
```

代码里不用 `Visual` 作类型名，会话导出模块已经有同名类型。

## 4. Architectural Constraints & Trade-offs（架构约束与取舍）

约束：

- `interactive-visual.ts` 不导入 `markdown-renderer.ts`，避免循环依赖。防伪标记由 `MarkdownBlock` 传入，和 Mermaid 一样。
- 不改变 Copy 按钮和 `<pre>` 的父子关系，复制逻辑靠它防伪造。
- 沙箱绝不能加 `allow-same-origin`。加上以后，模型的脚本就能读到会话页面里的访问令牌。
- `visual-three.ts` 只在遇到 `visual three` 时用动态 `import()` 引入，不能进首屏包。根目录的 Vitest 不加载 Web 的 Vite 插件，单元测试要替换掉这个文件。

| 编号 | 决策 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| V1 | 用代码块承载 | 随消息保存、分叉和导出，不需要写文件审批 | 文件加引用（Codex、ZCode）：适合反复修改的作品 | 改图要输出完整新版 |
| V2 | `srcdoc` 加 `sandbox="allow-scripts"` | 不需要新的服务端路由，pi-web 已经这样用 | 单独的域名或路由：隔离更强，但要改服务端 | 所有图共用一个进程，见 [non-functional.md](non-functional.md) 的已知限制 |
| V3 | 页面一次拼好 | 只有一条路径，脚本顺序由浏览器保证 | 先加载空壳再用消息传代码（pi-web）：它要支持插件更新数据 | 每个 3D 图的 `srcdoc` 约 761 KB |
| V4 | 普通图靠近屏幕时运行，3D 图进入屏幕时运行 | 打开长会话时不会一次启动所有图；同一套观察逻辑也用于限制 3D | 消息完成就全部运行 | 快速滚动时可能先看到占位 |
| V5 | 只移除 3D 图，且只在超过 4 个时移除 | 浏览器对 3D 画面有数量上限；其他图离屏后会自动停下 | 离开屏幕就移除（pi）：它保存页面状态，我们不保存 | 被移除的 3D 图再次出现时操作会还原 |
| V6 | 在图内检查同步循环，启动和交互都生效 | Safari 和 Firefox 的父页可能与图一起阻塞，计时器无法及时执行 | 只靠父页超时无法中断脚本。移到 Worker 会失去 DOM 访问能力 | 额外解析开销和适用范围见[已知限制](non-functional.md#已知限制死循环) |
