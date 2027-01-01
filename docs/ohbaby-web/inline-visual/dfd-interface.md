# Visual 会话文件的数据流与接口

模型使用已有 Write、Read、Edit 和绝对路径 Markdown 链接。仅会话根下 `visuals/` 内以 `.html` 结尾的文本进入运行环境。3D 页面在 head 中声明 `<meta name="ohbaby-visual" content="three">`。预览与单文件下载共用文件解析和依赖装配。源码视图、复制和模型修改均使用原文。

预览只接收当前实例的就绪和错误消息，不用高度消息调整聊天布局。下载的 HTML 自带隔离页面和所需依赖，可断网打开。

参见[第二轮实现方案](../../problem-lists/2026-12-31-inline-visual/improve-2/02-optimization-plan-and-change-scope.md)和[测试与验收](../../problem-lists/2026-12-31-inline-visual/improve-2/04-test-and-acceptance.md)。

---

## 首轮内联设计归档

以下记录 2026-12-31 的实现。旧 `visual` 围栏现按普通代码显示，不再运行。

> 前置：[architecture.md](architecture.md)。

## 1. Context & Scope（上下文与范围）

| 方向 | 对象 | 内容 |
|---|---|---|
| 输入 | 消息视图 | 文本，以及“是否允许运行图” |
| 输入 | Markdown 渲染器 | 带防伪标记的代码块 HTML |
| 输入 | 设计 token | 字体 `--font-ui` 和默认文字颜色 `--text` |
| 外部依赖 | Three.js | 只在 `visual three` 时加载 |
| 输出 | 当前消息的 DOM | iframe、提示行、切换按钮、隐藏的源码 |

本模块不调用服务端接口，不读写 store，也不写浏览器存储。Three.js 随 Web 一起打包，由本机服务提供。

## 2. Data Flow Description（数据流）

### 2.1 主流程

```mermaid
flowchart TD
  A[消息输出中] --> B[隐藏源码，显示“正在画图”]
  B --> C[消息结束，全量渲染]
  C --> D{代码块完整?}
  D -- 否 --> X[显示源码和“回答未完成，图没有生成”]
  D -- 是 --> E{不超过 50,000 字符?}
  E -- 否 --> Y[显示源码和原因]
  E -- 是 --> F[放好占位，等它靠近或进入屏幕]
  F --> L{需要的循环检查已准备好?}
  L -- 否 --> Y
  L -- 是 --> G[需要时加载 Three.js]
  G --> H[拼成页面，放进沙箱 iframe]
  H --> I{5 秒内启动且没有报错?}
  I -- 否 --> Y
  I -- 是 --> J[显示图，按内容设置高度]
  J --> K[一般错误时保留图并提示原因]
  J -- 循环超时 --> Y
```

1. 渲染器遇到 `visual` 代码块，在外层写入本页随机的防伪标记。代码块没有闭合时另外注明。
2. 输出过程中，每次更新 DOM 后都把带标记的源码隐藏，换成一行提示。这一步在浏览器绘制前完成，源码不会闪现。
3. 消息结束后，`MarkdownBlock` 写入完整 HTML，在 `useLayoutEffect` 里启动增强层，同步隐藏源码并放好占位。不能像 Mermaid 那样用 `useEffect`，否则浏览器可能先画出整段源码。没有闭合或超长的代码块直接显示源码和原因。用户中途停止时也按代码块是否闭合判断。
4. 其余的图先放一个 240 像素高的占位。普通图进入“屏幕上下各一屏”的范围时运行，3D 图进入屏幕时运行。`IntersectionObserver` 的 `root` 必须是图所在的 `.ohb-stream`，不指定的话预先运行不会生效。
5. 图中出现 `for`、`while` 或数字字符引用时，按需加载 `visual-loops.ts`。`parse5` 定位脚本和事件属性，`acorn` 和 `acorn-walk` 找到循环体。只修改送入沙箱的副本，不改消息、复制内容和内置 Three.js。加载或解析失败时显示源码和原因。
6. Three.js 加载完成后，先确认增强层没有被清理、代码块还在页面上、图仍在屏幕内，再创建 iframe；不满足就放弃这次启动，图回到占位状态。先把空 iframe 插入页面并读取一次 `clientWidth`，再设置 `srcdoc`。否则 Chrome 偶尔会让脚本在布局前读到宽度 0，按这个宽度创建的画布会一直空白。启动超时为 5 秒，不含 Three.js 的加载时间。iframe 的 `load` 事件触发时，它报告“已启动”和内容高度。
7. “已启动”之前收到错误或超时，都算没画出来：移除 iframe，停止监听它的消息，显示源码和原因。之后迟到的“已启动”不再起作用。
8. 启动以后内容高度变化时，iframe 再次报告，父页面限制在 720 像素以内。

### 2.2 3D 图的数量

全页共用一份名单，侧边对话也算在内。3D 图运行时加入名单，每次离开屏幕时移到最新的位置。这样刚刚看完的图会比更早离屏的图保留得久。名单超过 4 个时，从最久没看的开始，移除不在屏幕上的 iframe，留下同样高度的占位。它再次进入屏幕时重新运行。启动和移除用同一个范围，图不会停在“已移除但等不到启动”的状态。

如果屏幕上同时能看到 5 个以上，它们都保留。有图离屏时立即重新检查数量，无需等新图进入。

### 2.3 分支流程

| 场景 | 处理 |
|---|---|
| 内容没变的 React 重渲染 | HTML 字符串相同，React 不重写 DOM，图和它的操作状态保留 |
| 内容变化或组件卸载 | 停止观察和计时，移除 iframe，从 3D 名单删除 |
| 模型手写了带假标记的 HTML | 标记对不上，忽略 |
| Three.js 加载失败 | 按没画出来处理 |
| 切换到源码 | 切换按钮在图启动后才出现，所以不会切走一张还没启动的图。iframe 隐藏但不移除，切回来时操作状态还在。3D 图隐藏后可能因超量被移除 |
| 点击 Copy | 现有逻辑读取隐藏的 `<pre>`，得到源码 |
| iframe 发来无法识别的消息 | 忽略 |
| 鼠标停在图上滚动 | 会话页面收不到图里的滚轮事件。`ConversationStream` 的 `onScroll` 要识别用户在图上往上滚和主动滚回底部两种情况，分别停止和恢复跟随。保留现有的内容变短判断，图变矮导致的上移不算用户滚动 |

## 3. Interface Definition（接口定义）

### 3.1 模块内接口

| 接口 | 语义 |
|---|---|
| `isVisualLang(lang)` | 语言信息的第一个词是否为 `visual`，忽略大小写 |
| 代码块标记 `data-visual` | 值等于本页随机标记才算真实。同时写出 `data-visual-kind="three"` 和 `data-visual-open`，分别表示需要 Three.js、代码块没有闭合 |
| `showPendingVisuals(root, token)` | 输出过程中使用：隐藏源码，显示等待提示 |
| `enhanceVisuals(root, token)` | 消息完成后使用：处理 `root` 下的真实代码块，返回 `{ cancel }` |
| `guardVisualLoops(html)` | 在内联脚本及事件处理器的循环体里插入耗时检查 |
| `buildVisualDocument({ code, theme, three })` | 返回完整的 `srcdoc` 文本 |
| `loadThreeSource()` | 返回 Three.js 的脚本文本，全局变量名为 `THREE` |
| `MarkdownBlock`、`StreamingMarkdown` 的 `visuals` 属性 | 可选布尔值，默认关闭 |

### 3.2 页面的拼装顺序

1. 内容安全策略：

   ```text
   default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';
   img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'
   ```

2. 字体和默认文字颜色变量、基础排版样式。
3. 启动脚本：监听错误，在 `load` 时报告启动和高度。
4. Three.js（需要时）。
5. 模型写的 HTML，原样放在最后。它没有闭合标签或注释时，不会影响前面的启动脚本。

ohbaby 只传入 `--font-ui` 和 `--text`。页面默认无外边距和内边距，背景透明。正文使用 ohbaby 的字体和文字颜色，字号为 14px，行高为 1.5 倍。模型可以覆盖这些默认值。

ohbaby 不向 iframe 注入按钮、滑块等控件的样式，也不强制控件继承正文字体。[提示词](../../problem-lists/2026-12-31-inline-visual/improve-1/00-discussion.md#提示词q6)鼓励模型让控件与图形协调。模型可以借鉴开源 UI 组件库的设计，用 HTML 控件搭配内联 CSS 保留键盘操作，也可以自行绘制。图在沙箱内离线运行，不能从外部加载样式或脚本。图外的复制和源码切换按钮沿用 ohbaby 的样式。

### 3.3 iframe 发给父页面的消息

| 消息 | 字段 | 说明 |
|---|---|---|
| `ready` | `height` | 页面加载完成。高度在这里直接测量，不等 `ResizeObserver`：屏幕外的 iframe 不会触发它 |
| `height` | `height` | 内容高度变化 |
| `loop` | 无 | 同步循环超时。无论图是否已经启动，都移除该图并显示源码和原因 |
| `error` | `message` | 脚本错误或未处理的 Promise 异常。不包括图片、字体等资源加载失败，因为图可能仍然可用；也不包括浏览器的 `ResizeObserver loop` 提示 |

父页面只接受 `event.source` 等于该 iframe 的 `contentWindow` 的消息。`height` 必须是大于 0 的有限数字，图隐藏时可能报告 0；`message` 当作纯文本显示，最多 300 个字符。父页面不向 iframe 发消息。

### 3.4 DOM 结果

```html
<div class="ohb-code-block" data-visual="<本页标记>" data-visual-state="ready">
  <button class="ohb-code-copy" aria-label="Copy code"><!-- 图标 --></button>
  <button class="ohb-visual-toggle" aria-label="Show code"><!-- 图标 --></button>
  <div class="ohb-visual-frame">
    <iframe sandbox="allow-scripts" title="Interactive visual"></iframe>
  </div>
  <p class="ohb-visual-note" hidden></p>
  <pre hidden><code class="language-visual">源码</code></pre>
</div>
```

`data-visual-state` 的取值：`pending`（等待提示）、`waiting`（占位）、`starting`、`ready`、`failed`。

Visual 和 Mermaid 的右上角都有两个按钮，左边复制源码，右边切换图和源码。按钮与 `<pre>` 仍是兄弟节点。

- Visual 显示图时，按钮在图外右上方。图上方预留 32px，触屏预留 40px，连同扩大的触控范围都在 iframe 外。这里不加底色、边框或分隔线。显示源码时，这段留白随图一起隐藏。Mermaid 保持原来的位置。
- 桌面端鼠标移到按钮或两者之间的间隙时，两枚图标一起显示。移开后隐藏，图文不移动。键盘聚焦任一按钮时也显示两枚图标。
- 触屏上按钮常显，两个 44×44px 的点击区互不重叠。复制成功或失败的反馈沿用现有时长。

### 3.5 界面文字

| 情况 | 中文 |
|---|---|
| 输出中 | 正在画图，完成后显示 |
| 代码块没有闭合 | 回答未完成，图没有生成 |
| 没画出来 | 图没有画出来：具体原因 |
| 原因：超时 | 5 秒内没有启动 |
| 原因：超长 | 代码超过 50,000 个字符 |
| 原因：Three.js 加载失败 | Three.js 加载失败 |
| 画出来以后出错 | 图里有操作出错：具体原因 |

其他语言在 `src/i18n/locales/` 一起补齐。

## 4. Data Ownership & Responsibility（数据归属）

| 数据 | 归属 | 本模块的权限 |
|---|---|---|
| 消息文本和状态 | 会话 store | 只读 |
| Markdown HTML | `MarkdownBlock` 和 React | 只增强带标记的代码块 |
| iframe、提示行、切换状态 | 当前 DOM | 创建和修改，不持久化 |
| 3D 名单 | 本模块，页面级 | 读写，刷新后清空 |
| 设计 token | 全局样式 | 只读 |
