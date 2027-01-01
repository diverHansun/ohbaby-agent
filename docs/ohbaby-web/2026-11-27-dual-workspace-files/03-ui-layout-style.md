# 03 布局、视觉方向与验收口径

> 前置文档：[00-goal-duty.md](00-goal-duty.md)、[01-use-cases.md](01-use-cases.md)
>
> 结构和行为写死；视觉沿用现有 `ohbaby-web` 的样式，只给方向和初值，细节在浏览器里调。

## 1. 设计原则

| 原则 | 截图里看什么 | 反例 |
|---|---|---|
| 像工具，不像网页 | 打开就是左预览、右文件树，没有标题横幅和功能介绍 | 顶部两层工具栏，外加一段说明文字 |
| 树要密、要好扫 | 和 VS Code / Cursor 一样：行高紧凑、缩进清楚、目录在前、单色图标，一屏能看到 15 行以上 | 卡片式文件行，五颜六色的图标 |
| 一眼分清在看哪个根 | 树顶下拉写着当前根目录名；没有项目时只有 “Session files” 标题 | 切到会话文件还显示项目名；没有项目却留一个灰掉的选项 |
| 不用胶囊按钮 | 根目录切换是“图标 + 名字 + 箭头”的下拉，操作都是带提示的图标按钮 | `[ Workspace \| Session ]` 分段开关 |
| 更新时不抖 | 没有刷新按钮；内容更新时滚动位置和旧内容都留着，不闪白 | 每次改文件，整棵树闪一下骨架屏或滚回顶部 |

## 2. 参考来源

- **Claude App（Files）**：左预览、右文件树；预览顶部是路径面包屑；树顶右侧是“全部折叠”等图标；代码有语法高亮，长行自动换行，行号对齐到每行的第一行；右键菜单带 `>` 二级菜单。
- **Codex App（Open file）**：树顶是“文件夹图标 + 项目名”的根目录下拉；右键菜单里 “Open with >” 二级列出 VS Code、Cursor、Finder、Terminal 等。
- **kimi-code**：同样用下拉切换根目录，只有一个根时不显示下拉；代码高亮用 shiki，按需加载。
- **共同特征**：左右两栏之间只用 1 px 的浅色细线；菜单是浅色浮层加细边框和小圆角；图标统一用 `lucide-react` 的单色线条图标。

## 3. 样式规则

- **必须遵守**：颜色、圆角、字号、描边全部用现有 CSS 变量，不写死色值；正文和文件名对比度不低于 4.5:1；可点区域不小于 24×24 px；菜单浮在侧栏内容之上。
- **初值（可以调）**：
  - 侧栏最大宽度从 720 px 放宽到 960 px；新用户默认宽度 600 px（偏好存储升到 v2；不按页自动改宽，免得切到 Terminal 页时宽度跟着变）。
  - 文件树默认宽 240 px，可以拖到 180–320 px。
  - 树的行高约 28 px，和参考项目一致。

### 3.1 代码高亮

- **用 shiki**，第一次预览代码文件时才加载，不影响首屏。语言包按文件扩展名按需加载，认不出的扩展名就按纯文本显示。
- **主题**：应用目前只有亮色，高亮固定用 `github-light`。暗色主题延后，等应用整体支持暗色时再一起做，届时用 `github-dark` 或更搭的主题。
- **大小上限**：256 KB 以内、5000 行以内才高亮。文本预览上限为 5 MiB，栅格图片为 10 MiB。超过 1 MiB 的文本默认显示完整原文，省去逐行行号，行链接仍可定位。Markdown 可通过原有按钮手动排版，无需额外确认。
- **先显示纯文本，颜色准备好了再换上**。字体和行高不变，所以换的时候版面不跳。
- **长行默认自动换行**（和 Claude App 一样），行号对齐到每个逻辑行的第一行。复制时不带行号。
- **Markdown 的“源码”视图也高亮**。渲染视图里的代码块这一期不动，因为 `MarkdownBlock` 和聊天区共用，改了会影响聊天。
- **渲染视图和聊天区用同一套 Markdown 渲染**：复用 `MarkdownBlock`，同样打开 LaTeX 公式和 Mermaid 图，所以聊天里能正常显示的，文件预览里也一样。本地图片按根内规则读取，远程图片只显示占位（见 [04](04-interaction-states.md)）。聊天区的远程图片另有规则，见 [chat-file-links](../../problem-lists/2026-11-29-chat-file-links/README.md)。
- SVG 和 HTML 按源码高亮显示，不渲染。

## 4. 线框

### 4.1 宽栏双栏（Files 页宽度不低于 560 px）

```text
+----------------------------------------------------------------------------+
| [Files ×] [+]                                                  [<>]  [|]   |  ← 现有侧栏顶栏
+-------------------------------------------------+--------------------------+
| packages / ohbaby-agent / src / index.ts  ⧉ ↓ ◫ | 📁 ohbaby-agent ⌄     ⊟  |  ← 面包屑+图标 | 根目录下拉+全部折叠
+-------------------------------------------------+--------------------------+
|  1  import { run } from "./run.js";             | > apps                   |
|  2                                              | > docs                   |
|  3  export async function main(                 | v packages               |
|     ··args: string[]) {                         |   v ohbaby-agent         |
|  4    await run(args);                          |     v src                |
|  5  }                                           |       index.ts   ← 选中  |
|                                                 |       run.ts             |
|  （语法高亮；长行换行，续行不编号）               |   AGENTS.md              |
|                                                 |   package.json           |
+-------------------------------------------------+--------------------------+
          左：预览（占满剩余宽度）                        右：文件树（约 240 px）
```

- `⧉` 复制内容，`↓` 下载，`◫` 显示或隐藏文件树。都是带提示的图标按钮。
- 没选文件时，左边居中显示 “Open files appear here” 和 “Pick a file in the tree.”。

### 4.2 根目录下拉

```text
绑定了项目                                 没有项目（新建时没选，或已移出）
+------------------------------+          +------------------------------+
| 📁 ohbaby-agent ⌄         ⊟  |          | 🗂 Session files          ⊟  |  ← 只是标题，不能点
+------------------------------+          +------------------------------+
| ✓ 📁 ohbaby-agent  Workspace |
|   🗂 Session files           |
+------------------------------+
```

- 选项一：项目文件夹名（取 `files/scope` 返回的 `workspaceDirectory` 最后一段，见 [06 §6.2](06-data-api-state.md#62-前端实现时要照顾的细节)），右侧淡色写 “Workspace”。
- 选项二：“Session files”。
- 当前选中的打勾。下拉用现有 `Menu.tsx`。

### 4.3 右键菜单

```text
+--------------------+   +----------------+
| Open in          > |-->| Finder         |  ← Windows 显示 Explorer，Linux 显示 File Manager
| Copy             > |   | VS Code        |  ← 本机装了才显示
+--------------------+   | Grok Build     |  ← 本机装了才显示
                         +----------------+

                         +----------------+
              Copy  -->  | Absolute path  |
                         | Relative path  |  ← 相对于当前根目录
                         | Filename       |
                         +----------------+
```

- 文件和目录用同一个菜单。`Open in > Terminal` 本期不做。
- 下载不进菜单，放在预览顶部和“不能预览”的说明里。
- 后台不在本机地址上时（远程访问），`Open in` 整组不显示，菜单只剩 `Copy`。
- 桌面端悬停展开二级菜单（稍等约 150 ms 再展开，防止划过时误开），方向键 `→` 进入、`←` 返回，`Esc` 先回上一级，靠近屏幕右边缘时往左弹。这需要给 `Menu.tsx` 加子菜单能力。
  - 这一点偏离了 `Menu.tsx` 现在“同级替换、不嵌套”的做法。原因：用户给的参考（Claude App、Codex App）都是悬停飞出；这里的二级只有两三项，飞出来不会挡住树。新能力只加在桌面端，不改现有调用方。
- 手机上沿用现有底部弹出层，点 `Open in` 或 `Copy` 进入二级，带返回。
- 尺寸逐级变小：右键菜单比应用里的其他菜单小一档（字号 12.5 px、行高 28 px、最小宽 136 px），二级再小一档（12 px、26 px、116 px）。它是贴着文件树用的工具菜单，不该比树里的文件名还显眼。手机底部弹出层不变。
- 左侧栏的菜单（对话的 `⋯` 菜单、工作区菜单）用同一套尺寸：一级 12.5 px / 28 px，对话菜单里 `Move to workspace…`、`Export…` 进入的二级是 12 px / 26 px。两边的规则都写在 `shared.css` 的 `.is-compact` 和 `.is-nested` 里，只有一份。

### 4.4 窄栏单栏（Files 页宽度低于 560 px）

```text
看树时                                   看预览时
+--------------------------------+       +--------------------------------+
| 📁 ohbaby-agent ⌄          ⊟   |       | ‹  index.ts              ⧉ ↓   |
+--------------------------------+       +--------------------------------+
| > apps                         |       |                                |
| v packages                     |       |  预览占满整个宽度               |
|     index.ts                   |       |  点左上角 ‹ 回到文件树          |
+--------------------------------+       +--------------------------------+
```

## 5. 不同宽度下的表现

| 场景 | 条件 | 表现 |
|---|---|---|
| 宽栏 | 实测 Files 页宽度不低于 560 px | 左右两栏。点 `◫` 可以临时收起文件树。点树里的文件时，焦点留在树上，方便用方向键继续看 |
| 窄栏 | 实测宽度低于 560 px（侧栏最窄 320 px） | 单栏，在树和预览之间切换，每个 Files 页记住自己停在哪边。打开预览时焦点移到预览。拉宽后恢复两栏 |
| 窄屏和手机 | 视口低于 1024 px | 沿用现有侧栏的全屏覆盖层。里面同样按 Files 页实际宽度决定单栏还是双栏，例如 760 px 视口的覆盖层仍是两栏 |

## 6. 用词

界面文字保持英文，和现有 `ohbaby-web` 一致。

| 概念 | 界面文字 | 说明 |
|---|---|---|
| 项目文件 | 项目文件夹名，下拉里附 “Workspace” | 如 `ohbaby-agent` |
| 会话文件（`scratch/`） | `Session files` | 有没有项目都叫这个名字 |
| Files 标签名 | `Files`；同时开着多个 Files 页时改为各自预览的文件名，如 `parser.ts` | 悬停显示相对路径。还没打开文件的页仍叫 `Files` |
| 预览空白 | `Open files appear here` / `Pick a file in the tree.` | |
| 打开方式菜单 | `Open in` → `Finder` / `Explorer` / `File Manager`、`VS Code`、`Grok Build`（原 Cursor） | 文件管理器的名字按后端返回的平台决定 |
| 复制菜单 | `Copy` → `Absolute path`、`Relative path`、`Filename` | |
| 复制成功 | `Copied` | 只用于预览顶部的复制按钮：图标就地变成对勾，约 1.5 秒。右键菜单里的复制成功不提示 |
| 复制失败 | `Copy failed` | 预览顶部按钮沿用现有 `CopyButton`；右键菜单里的复制失败走 Notice |
| 软链接指向根目录外 | `This link points outside the folder, so it can't be previewed.` | 预览区说明卡 |
| 软链接已断开 | `This link is broken.` | 预览区说明卡 |
| 文件没有权限 | `You don't have permission to open this file.` | 不给 `Retry` |
| 不能预览 | `This file can't be previewed.` / `This file is too large to preview.` | 说明卡里附文件大小和 `Download` |
| 超过下载上限 | `This file is larger than 200 MB. Open it in Finder instead.` | 说明卡和 Notice 共用。`Finder` 按 `platform` 换；外部打开不可用时只写前半句 |
| 关闭预览 | `Close` | 文字按钮 |
| 没有打开聊天 | `Open a chat to view files.` | |
| 外部打开失败 | `Couldn't open in VS Code.` | Notice。应用名按所选项 |
| 右键菜单复制失败 | `Couldn't copy to the clipboard.` | Notice |
| 会话文件为空 | `No files yet` / `Files the agent makes in this chat show up here.` | `scratch/` 还没建时也用这句 |
| 项目根目录为空 | `This folder is empty.` | 空子目录不显示文字 |
| 目录截断 | `Showing the first 2,000 items. Open in Finder to see everything.` | `Finder` 按 `platform` 换成 `Explorer` 或 `File Manager`，不用 `revealLabel` 的文字；外部打开不可用时只留前半句 |
| 目录读不出来 | `You don't have permission to open this folder.` / `Couldn't load this folder.` | 前者不给 `Retry` |
| 项目文件夹不见了 | `This project folder can't be found.` | 带 `Retry` 和 `Show session files` |
| 预览读不出来 | `This file was moved or deleted.` / `Couldn't load this file.` | 后者带 `Retry` |

## 7. 视觉验收口径

- **硬指标**：全部用现有 CSS 变量；对比度达标；聊天区不窄于 400 px；Files 页低于 560 px 时变单栏且不出现横向滚动条；没有刷新按钮；没有编辑、重命名、删除入口；页面上没有胶囊按钮；代码有高亮且亮暗两套主题都清楚。
- **方向性**：在浏览器里截图，对照第 1 节和第 4 节的四张线框，以及 Claude App、Codex App 的特征。间距、圆角、树宽在现有风格内可以调。

## 8. 实现约束摘要（实施时先读）

- **必须遵守**：左预览、右文件树；根目录下拉（没有项目时只显示标题）；一个 Files 页只预览一个文件，多看用 `+`；低于 560 px 变单栏；右键菜单只有 “Open in” 和 “Copy” 两组；代码高亮按需加载并有大小上限；用词按第 6 节；没有刷新按钮。
- **初值可调**：侧栏默认宽度 600 px、最大 960 px；文件树宽 240 px；行高；高亮主题。
- **自由发挥**：悬停底色、短过渡动画、缩进参考线的深浅。
