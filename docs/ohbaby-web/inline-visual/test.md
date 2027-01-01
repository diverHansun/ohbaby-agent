# 可交互解释图（visual）：测试设计

> 前置：[goals-duty.md](goals-duty.md)、[dfd-interface.md](dfd-interface.md)。遵循 [Web 测试规范](../test.md)。

## 1. Test Scope（测试范围）

**覆盖**：识别、运行时机、出错处理、React 更新和清理、3D 数量、安全边界，以及真实页面里的显示和操作。

**不覆盖**：模型画得对不对、Three.js 自身的行为、Markdown 解析。

## 2. Critical Scenarios（关键场景）

### U 组：单元测试

环境用 jsdom。jsdom 不运行 iframe 里的脚本，所以这里用模拟消息测试父页面的反应；真正运行放在 B 组。

| 编号 | 场景 | 预期结果 |
|---|---|---|
| U-1 | `visual`、`VISUAL`、`visual three`；`visually`、`html`、空语言 | 前三个识别，后三个不识别；只有 `visual three` 需要 Three.js |
| U-2 | 模型手写的 HTML 带 `data-visual` 假值 | 忽略 |
| U-3 | 输出中逐步写出代码块 | 从语言行写完起，源码一直隐藏，只有一行提示 |
| U-4 | 代码块没有闭合时消息结束；四个 `~` 开头、三个 `~` 结尾；反引号开头、`~` 结尾 | 都显示源码和“回答未完成”，不创建 iframe |
| U-5 | 源码 50,000 和 50,001 个字符 | 前者运行，后者显示源码和原因 |
| U-6 | 启动前收到 `error`；5 秒没有消息 | 移除 iframe，显示源码和原因 |
| U-7 | `ready` 之后收到 `error` | 图保留，下方出现原因 |
| U-8 | 高度为 300、5000、0、`NaN`、字符串 | 依次为 300、720，后三个忽略 |
| U-9 | 消息来自其他窗口 | 忽略 |
| U-10 | 错误文字里有 HTML | 按纯文本显示 |
| U-11 | 切换两次；点击 Copy | iframe 还是同一个；复制结果等于源码 |
| U-12 | StrictMode、内容不变时重渲染、内容变化、卸载 | 只有一个 iframe；不变时保留；变化和卸载后没有残留的 iframe、计时器和观察。Three.js 加载期间卸载，加载完成后也不创建 iframe |
| U-13 | 第 5 个 3D 图进入屏幕 | 移除最久没看且不在屏幕上的一个，占位高度不变；它再次进入屏幕时重新运行，包括移除时就在屏幕附近的情况 |
| U-14 | 5 个 3D 图同时可见，随后 1 个离屏，没有新图进入 | 先全部保留，再回收离屏的图，剩余 4 个 |
| U-15 | `buildVisualDocument` | 顺序为策略、样式、启动脚本、Three.js、源码；宿主只传入 `--font-ui` 和 `--text` 两个样式变量，不注入控件样式；没有 `three` 时不含 Three.js |
| U-16 | iframe 的 `sandbox` 属性 | 恰好等于 `allow-scripts` |
| U-17 | 消息结束后首次写入 DOM | 在同一个 layout effect 里隐藏源码 |
| U-18 | 启动脚本遇到 `ResizeObserver loop` 提示 | 不报告错误，图保留 |
| U-19 | 默认的 `MarkdownBlock` 和 `StreamingMarkdown` | 不启动增强，现有调用方行为不变 |

### B 组：真实页面

分两种环境：

- **开发页面**：用 `ohbaby-web-mock` 启动，在 `apps/ohbaby-web/src/dev/mock-scenarios.ts` 里加入样例。用于 B-1、B-2 和 B-5 至 B-11。
- **构建版**：mock 场景只在开发环境存在，开发页面里也没有真实的访问令牌。B-3、B-4 和 B-12 要用 `pnpm build` 的产物，接一个返回样例文字的本地模拟模型。写法参考 `scripts/run-compiled-web-e2e.mjs` 和 `apps/ohbaby-desktop/test/shared.cjs`。

| 编号 | 场景 | 预期结果 |
|---|---|---|
| B-1 | SVG、Canvas、Three.js 各一张 | 都能显示和操作，滑块、按钮、拖动逐个试过。检查正文默认排版。样例中未写样式的按钮和滑块保留浏览器默认外观，写了样式的按模型定义显示。原生按钮和滑块也能用键盘操作 |
| B-2 | 输出过程到完成 | 只看到提示行，然后换成图，没有源码闪现 |
| B-3 | 图里读取 `parent.__OHBABY__`、`localStorage`，发 `fetch`，跳转自己的地址 | 全部失败，服务端没有收到请求 |
| B-4 | 构建后的首屏；普通图；3D 图 | 只有第三种情况下载 Three.js |
| B-5 | 内容高度写成 `100vh` 再加一行文字 | 停在 720 像素 |
| B-6 | 6 张 3D 图来回滚动 | 最多保留 4 个（屏幕上同时可见的除外），页面不跳动，没有黑屏 |
| B-7 | 读者停在长回答中段，上方的图完成启动 | 正在读的内容不动 |
| B-8 | Visual 和 Mermaid 的右上角操作，含 320px 窄屏、触屏和键盘 | 桌面端悬停图中央不显示按钮，移到右上角按钮区域时两枚图标一起出现，跨过间隙不闪烁，移开后隐藏，图文不跳动。切到源码后同样检查。键盘聚焦时可见，触屏常显且不盖住图。窄屏不溢出。普通代码块仍可整块悬停显示复制按钮 |
| B-9 | 鼠标停在图上滚动 | 图没有超过 720 像素时，会话正常滚动。往上滚后新文字不会把读者拉回底部。主动滚回底部后继续跟随。鼠标停在图上不动、图变矮时，仍然跟随底部 |
| B-10 | 用户消息、命令结果、文件预览里有 `visual` | 显示代码 |
| B-11 | 图在报告 `ready` 前进入死循环 | 5 秒后显示源码和原因，会话可以继续使用 |
| B-12 | Chrome、Edge、Safari、Firefox 和桌面版 | B-1、B-2、B-3、B-6 通过。Chrome、Edge 和桌面版验证 B-11，Safari、Firefox 记录 Stage 1 的阻塞限制。桌面版额外确认图里拿不到 Node 能力 |

## 3. Integration Points（集成点）

| 集成点 | 风险 | 验证 |
|---|---|---|
| `markdown-renderer.ts` 的代码块输出 | 标记丢失或可伪造 | U-1、U-2 |
| `StreamingMarkdown` 每次替换结尾 | 源码闪现 | U-3、B-2 |
| `index.html` 的 `frame-src 'none'` | 浏览器差异，图无法运行或仍能跳转 | B-3、B-12 |
| `ConversationStream` 的滚动 | 图的高度变化导致跳动；在图上滚动后被拉回底部 | B-6、B-7、B-9 |
| Vite 打包 | Three.js 进入首屏包 | B-4 |

## 4. Verification Strategy（验证策略）

规划阶段用临时页面在 Chrome 里验证过：沙箱和跳转拦截、单文件 Three.js、页面拼装顺序、错误文字、高度限制、离屏停帧、3D 名额释放。提示词试写得到的 14 张图也在隔离环境里运行过，在 700 和 320 像素两种宽度下都能启动。

这些结果说明方案可行，**不能代替实施后的验收**。临时页面的结果见 [Stage 1 实测](../../problem-lists/2026-12-31-inline-visual/improve-1/00-discussion.md)。

验收标准见[议题的测试与验收](../../problem-lists/2026-12-31-inline-visual/improve-1/04-test-and-acceptance.md)。
