# 讨论记录与已确认要点

> 2026-12-31 与用户讨论整理。第 1 至 4 节是结论和实测事实，第 5 节记录讨论状态。

---

## 1. 背景与动机

Web 会话现在能显示 Mermaid、LaTeX 公式和图片，但不能运行交互内容。用户问“导数为什么是切线的斜率”“立方体的截面是什么形状”时，模型只能用文字或静态图解释，做不出能拖动、能播放的图。

本议题给会话加上可交互的解释图：模型在回答里写一小段 HTML，Web 在隔离环境里把它运行出来。

---

## 2. 已确认：目标与范围

| 决策项 | 结论 |
|---|---|
| 用途 | 帮助用户看懂当前回答，例如画图解释、直观演示 |
| 名称 | 代码块语言名为 `visual`。会话导出代码里已有 `Visual` 类型，新代码另起名字，避免混淆 |
| 载体 | 回答里的代码块，内容是一小段 HTML，不写文件 |
| 支持的技术 | SVG、Canvas 2D、Three.js，可以任选一种，也可以在同一块里混用 |
| 交互控件 | 一块里可以有多个滑块、按钮或拖动操作 |
| 图内样式 | ohbaby 只提供页面默认排版。模型自行决定图形、布局、配色、控件样式和交互方式。模型可以借鉴开源 UI 组件库，也可以独立设计 |
| 图外操作（方案 A） | Visual 的复制和源码切换按钮放在图外右上方，给图内控件留出完整的点击区域。不加底色或分隔线。Mermaid 保持原位。鼠标移到两个按钮所在的小块区域时一起显示，移开后隐藏。键盘聚焦和触屏仍可操作 |
| Three.js | 首版支持。模型写 `visual three` 时才加载 |
| 联动 | 需要联动的内容写在同一块里。一条回答可以有多块，块与块之间互相隔离 |
| 修改 | 用户要求修改时，模型在新回答里输出完整的新版，旧版留在原处 |
| 长度上限 | 50,000 个字符，超出时只显示代码。内置的 Three.js 不计入 |

### 写成 `visual` 还是文件

| 用户想要什么 | 放在哪里 |
|---|---|
| 解释一个概念，要求画图或直观说明 | 会话内 `visual` |
| 要长期维护的内容、项目，或者需要展示的成果 | 直接写文件 |

判断标准是用途，不是技术。同样用 Three.js，转动立方体看截面用 `visual`，做产品展示页就写文件。

### 生成过程中的显示（Q1）

| 时机 | 显示什么 |
|---|---|
| 回答还在输出 | 代码块的位置显示一行“正在画图，完成后显示”，不滚动显示源码，也不加动画。消息流末尾已有运行状态和计时 |
| 回答完成 | 原位换成图，可以切换查看源码 |
| 回答结束时代码块没有写完 | 显示已写出的源码，并提示“回答未完成，图没有生成”。中途停止时，已经写完整的图照常运行 |

参考了同级项目的做法。ZCode 的交互图在等待时只显示一行“生成完成后显示交互视图”；pi-web 的 SVG 和 Mermaid 代码块显示源码，完成后才能预览。两者都等回答完成才画。`visual` 的代码通常比 Mermaid 长得多，所以采用 ZCode 的方式。

OpenCode 终端会边写边画 Mermaid，这里不采用：HTML 脚本写到一半会报错，还会反复重新运行。

### 出错时的显示（Q2）

| 情况 | 显示什么 |
|---|---|
| 没画出来：启动时报错，或 5 秒内没有启动 | 移除 iframe，显示源码，上方一行“图没有画出来：具体原因” |
| 同步循环超时，包括点击之后 | 停止这张图，显示原始源码和原因 |
| 画出来以后的一般错误，例如点按钮时报错 | 保留图，下方一行“图里有操作出错：具体原因” |

首版不加“让模型修复”按钮，也不把错误自动发给模型。错误文字可以选中复制，用户贴给模型即可。以后要加按钮，只需改前端。

图画错了但脚本没有报错时，客户端无法判断。同步循环的检查范围见[已知限制](../../../ohbaby-web/inline-visual/non-functional.md#已知限制死循环)。

参考：pi-web 等 5 秒，脚本一报错就撤掉卡片；ZCode 等 15 秒，失败后显示原因和重试按钮；pi 把页面错误随用户下一条消息发给模型。这里沿用 pi-web 的 5 秒，但图画出来以后不撤掉，因为一个按钮出错不影响看图。

### 高度和 3D 数量（Q3）

| 项 | 结论 |
|---|---|
| 高度 | 跟随内容，上限 720 像素，超出时在图内滚动。提示词要求模型把图做紧凑 |
| SVG、Canvas | 不限数量，一直保留 |
| 3D | 最多保留 4 个。超出时移除最久没看的，屏幕上能看到的不移除 |
| 3D 图被移除后 | 保留原来的高度，页面不跳动。滚回来时重新启动，之前的角度和滑块位置会还原 |

设高度上限主要是防止出错：内容写成“高度等于一屏”时，图会把自己越撑越高。

参考：pi-web 的上限也是 720 像素；pi 在图离开超过两屏后就移除，但它会保存页面状态，我们首版不保存，所以留最近的 4 个。4 是保守取值，Chrome 的上限是 16 个。

### TUI 里的显示（Q4）

终端显示不了 HTML，所以把整个代码块换成一行提示，输出过程中也是这一行：

```text
Interactive visual · open this session in the desktop app or run `ohbaby serve`
```

TUI、Web 和桌面版在同一台电脑上共用会话，用户换个界面就能看到图。首版不做直达链接。`ohbaby run` 输出的是原文，保持不变。

参考：Codex 终端显示一个用浏览器打开的链接；ZCode 的终端版默认不加载 visualize 技能。

### 导出的 HTML 里的显示（Q5）

首版不运行图。`visual` 源码默认折叠成一行，点开可看，做法和导出页里的工具输出一致。JSONL 导出保持原文。

这一项按建议写入，用户没有单独讨论，随整套文档一起定稿。

### 提示词（Q6）

提示词鼓励模型把图画得简洁、美观、易懂，让控件与图形协调。模型可以借鉴优秀的开源 UI 组件库，也可以独立设计。图形、布局、配色、控件外观和交互方式都由模型决定。

遇到临界值时，核对临界点及两侧的结果，只在显示结果时四舍五入。窄屏上留意标注和控件是否重叠。

提示词不点名组件库，也不要求每次作图前查资料。样式直接写在图内，运行时无需加载外部组件库。ohbaby 只提供可覆盖的默认排版。

放在 `prompts/primary/base.md` 的 `## Images` 之后：

```markdown
## Visuals
- The chat runs a fenced code block with the language `visual` as a small interactive drawing. Write one when the user asks for a drawing or demonstration to understand something, or when explaining geometry, motion or how a value changes with its inputs. Explain code concepts with text and code unless the user asks for a drawing.
- Use Mermaid for static diagrams, LaTeX for formulas, tables for comparisons, and files for anything the user will keep, maintain or present.
- Write an HTML fragment (no `<html>` or `<body>`) with inline CSS and scripts, drawing with SVG or Canvas. For 3D, use `visual three`, which provides the global `THREE` without add-ons such as OrbitControls.
- Make each visual clear, elegant, and easy to understand. Design and style its controls to complement the drawing. Feel free to draw inspiration from well-designed open-source UI libraries or create your own design.
- Check calculations at thresholds and on both sides. Round only for display.
- Keep labels and controls readable on narrow screens without overlaps.
- It runs offline in a sandbox: no external assets, requests or browser storage.
- Usually write one block per answer, covering one idea with its linked parts together. Fit any width from 320px and stay under 600px tall, without `vh` units. Leave the mouse wheel to the page.
- State the key point in the text too; some clients cannot show the drawing. To change one, write the complete new block.
```

2026-12-31 用 gpt-6.3-astra 试写，把生成的图放进与方案相同的隔离环境里运行。试写用的是单独的提示词，没有带 ohbaby 的完整系统提示词，也没有测试其他模型。

草稿经 gemini-4-neon（medium）审核后做了以下测试。开发前讨论时删去了草稿中指定背景和配色的要求，下面保留当时的测试结果。

| 规则 | 实测结果 |
|---|---|
| Canvas 和 Three.js 使用 CSS 变量时，先用 `getComputedStyle` 读取颜色 | 直接写 `var(--chart-1)` 时，Canvas 画成黑色，Three.js 得到白色 |
| 不使用 `vh` 单位 | 内容高度写成 `100vh` 再加一行文字，图会不断变高，测到 765 像素 |

---

## 3. 已确认：边界

| 项 | 结论 |
|---|---|
| Mermaid、公式、图片 | 保持现有渲染方式，不并入 `visual`。Mermaid 只调整右上角两个按钮的悬停范围 |
| Files 面板的 HTML/SVG 预览 | 本轮不做，后续再说 |
| 用文件承载会话内的图 | 本轮不做。隔离环境只接收一段 HTML，以后可以增加文件来源 |
| canvas skill 改名为 visualize | 不属于本议题 |

---

## 4. 已验证的技术事实

以下是 2026-12-31 在本机 Chrome 无头模式下的初测记录。跨浏览器复测见下文。

| 事实 | 对方案的影响 |
|---|---|
| `sandbox="allow-scripts"` 的 iframe 读不到父页面的数据，也用不了 `localStorage` | 能保护主页面里的访问令牌 |
| iframe 内的 `fetch` 能被内容安全策略拦住，但 iframe 仍能跳转自己的地址，把数据带出去 | 主页面要加 `frame-src 'none'`。加上后跳转被拦住，图仍能运行 |
| 隔离页面里点击 `#锚点` 链接不会滚动到对应位置 | 解释图一般用不到页内目录，先不处理 |
| 内容安全策略拦不住 WebRTC，图里的脚本能用它向外发数据包 | 图里没有访问令牌和其他会话数据，首版接受，写入[安全约束](../../../ohbaby-web/inline-visual/non-functional.md#安全) |
| Three.js 0.188.0 能在禁止网络请求的 iframe 里画出立方体 | 首版支持 3D 可行 |
| Three.js 0.188.0 没有可以直接内联的单文件：`three.cjs` 只有 631 个字符，内容是转发；ES 模块分成两个文件 | 构建时用 esbuild 打成一个脚本。实测 761 KB，gzip 后 194 KB，能直接写进 iframe 运行 |
| 语法错误、运行时异常和未处理的 Promise 异常，都能从 iframe 里拿到具体的错误文字 | 可以向用户显示出错原因 |
| iframe 里的死循环不会卡住 Chrome 主页面：主页面最长停顿 22 毫秒。但所有图共用一个进程，真正停不下来的死循环会让同页其他图一直卡住，移除那张图也不能恢复，要刷新页面 | 后来加了图内循环检查，见[已知限制](../../../ohbaby-web/inline-visual/non-functional.md#已知限制死循环) |
| Chrome 同时保留的 WebGL 画面有上限：创建 20 个，只剩 16 个可用 | 3D 图离开屏幕后需要释放，见 Q3 |
| 图滚出屏幕后，Chrome 会自动停掉它的逐帧动画：每秒约 60 次降到 0 | SVG 和 Canvas 不用另写暂停逻辑 |
| 移除 iframe 后，它占用的 WebGL 名额会释放：先后创建 30 个、始终只留 4 个，这 4 个都正常 | 3D 图超量时移除旧的 iframe 即可 |

### Stage 1 实测（2027-01-01，macOS）

在临时页面里使用正式方案的两层内容安全策略和沙箱属性。五个环境都能显示 SVG 和 Three.js 立方体。读取父页面的假令牌和本地存储都抛出 SecurityError，fetch 和页面跳转也都被拦截，服务端没收到对应请求。Chrome 和 Edge 在脚本执行时读到的矩形宽度为 0，布局完成后复测均为 130 × 90 像素，与截图一致。

用 7.2 秒的同步循环模拟图在启动前卡住。父页每 40 毫秒记录一次时间，计划在第 5 秒移除图。对照组没有循环，五个环境都在约 5 秒执行超时处理。

| 环境 | 有循环时父页最长计时间隔 | 实际执行超时处理 |
|---|---:|---:|
| Chrome 159.0.8154.113 | 42 ms | 5,001 ms |
| Edge 159.0.4402.55 | 42 ms | 5,002 ms |
| Electron 45.8.2 | 41 ms | 5,002 ms |
| Safari 27.2 | 7,203 ms | 7,203 ms |
| Firefox 162.0.2 | 7,202 ms | 7,202 ms |

Safari 和 Firefox 的会话页会一起停顿，父页定时器无法及时移除图。Chrome、Edge 和 Electron 上的父页保持响应。测试只说明本机这些版本的表现，无法保证浏览器一直把图与会话放在不同的进程里。

后续修复在图内检查循环耗时，启动和点击时都生效。[复测记录](04-test-and-acceptance.md#47-同步循环复测)保留了和本节的对照。

### 对后端的影响

用 Codex（gpt-6.3-astra，high）只读审查了后端部分，提示词、续写和 TUI 相关的代码位置已由主代理核对。压缩、召回和 fork 三处采用审查结论，写 01 时再核对代码锚点。

| 事实 | 影响 |
|---|---|
| 源码就是助手消息的文本，压缩、召回、fork 和复制都按文本处理 | 不加接口、消息字段、数据库表或工具 |
| 主代理的提示词由各端共用，子代理另有一份 | 提示词只改主代理。TUI 用户也可能收到 `visual`，所以 TUI 要有提示 |
| 提示词改完要运行 `prompt:generate`，`prompt-assets.unit.test.ts` 还写死了 `## Images` 后面紧跟 `# Tool Use` | 实施时一起更新 |
| 回答太长时会自动续写，并分成两条消息保存 | 一个代码块可能被切成两半，只运行同一条消息里已经闭合的块 |

---

## 5. 开发前确认

Q1 至 Q6 已定稿。[T8](04-test-and-acceptance.md#42-关键场景) 每个模型至少 16/18 次选对输出形式。另行统计实际运行成功率和交互结果，不对模型生成质量设硬性通过率。客户端问题必须修复，配色和风格偏好不计分。
