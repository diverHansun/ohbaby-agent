# 04-interaction-states（交互与状态矩阵）

> 前置文档：[01-use-cases.md](01-use-cases.md)、[03-ui-layout-style.md](03-ui-layout-style.md) ｜ 后端错误映射见 [06-data-api-state.md](06-data-api-state.md)

## 1. 组件级状态清单

| 组件 | 支持状态 | 视觉辨认与行为约束 |
|---|---|---|
| **根目录下拉（对齐 `Menu.tsx`）** | `closed` / `open` / `hover` / `focus-visible` | 触发器是“文件夹图标 + 当前根目录名 + 箭头”；选项是项目名（附淡色 `Workspace`）和 `Session files`，当前项打勾；选中即切换，不丢当前 Tab；没有项目时触发器换成不能点的 `Session files` 标题，不显示禁用选项 |
| **文件树节点行（文件/目录）** | `default` / `hover` / `selected` / `expanded` / `loading-children` / `symlink-outside` / `symlink-broken` / `focus-visible` | 文件夹展开箭头平滑旋转；展开加载子项超过 `300 ms`（对齐现有 `useDelayed`）才在箭头位显示轻量 spinner，**行高与宽度不变**；指向根外或已断开的软链接文字弱化，带一个小提示图标；它们仍可点击，点开直接显示说明卡，不发请求；行尾不放悬停 `⋯` 按钮；列表使用 `content-visibility: auto` |
| **文件菜单（`Open in` / `Copy`）** | `closed` / `open` / `submenu-open` / `item-hover` | 文件树右键时从指针位置弹出，也可用预览头部的按钮打开同一个菜单。沿用 `Menu.tsx` 的视口避让、滚动和失焦关闭。`Open in` 只显示本机可用的选项，没有可用项时整组隐藏。桌面端悬停展开二级，方向键左右进出。手机端点击进入二级（见 03 §4.3） |
| **快捷操作按钮（Copy / Download / 折叠全部 / 收起树）** | `default` / `hover` / `active` / `copied-feedback` / `disabled` | 复制成功后图标短暂切为勾选态（约 1.5 秒）且**按钮宽度不变**；禁用态明显变淡无 hover |

## 2. 页面与区域级状态矩阵

### 2.1 右侧文件树区域

| 状态 | 页面表现（对照 03 线框） | 用户可执行操作 |
|---|---|---|
| 未打开会话 | 居中引导文案（“Open a chat to view files.”） | 先在左侧打开或发起聊天 |
| 首次加载根目录 | 延迟 `300 ms` 后展示轻量骨架行（避免瞬时闪烁） | 等待或切换 Tab |
| 加载成功（有内容） | 目录优先、VSCode/Cursor 风格树列表（默认隐藏 `.git` 与 `.DS_Store`）；支持展开/折叠子目录与一键折叠全部 | 单击文件预览、单击目录展开/折叠、右键/`Shift+F10` 打开菜单 |
| 空状态（会话文件为空，含 `scratch/` 还没建） | 居中图标 + `No files yet` / `Files the agent makes in this chat show up here.` | 等待 agent 生成，或从下拉切到项目（若有） |
| 空状态（项目根目录为空） | 居中图标 + `This folder is empty.` | 从下拉切到 `Session files` |
| 展开的子目录为空 | 和 VS Code 一样，箭头朝下，下面不显示任何行 | 折叠 |
| 子目录大列表截断（`truncated`） | 该目录末尾一行低对比说明：`Showing the first 2,000 items. Open in Finder to see everything.`（`Finder` 按 `platform` 换成 `Explorer` 或 `File Manager`；`revealLabel` 为 null 或 `Open in` 整组隐藏时只留前半句） | 折叠目录或在外部打开 |
| 局部静默刷新（`files.changed` / 切回 Tab / 窗口回到前台） | **不展示遮罩或整树骨架屏**，保留当前展开状态与滚动位置，静默更新条目。监听失败、展开目录超过 64 个都不提示用户。静默重读失败时（`404` 除外）保留旧内容、不提示，等下一次触发再读；只有用户主动展开目录时的失败才显示错误行 | 无打断继续浏览 |
| 展开过的子目录已被删除（`404 FILE_NOT_FOUND`） | 从父目录里移除这个节点并重读父目录，不提示 | 继续浏览 |
| 断线（顶栏显示 `Reconnecting…`） | Files 页不另加提示，树和预览保留断线前的内容；重连后补读一次 | 继续浏览已加载内容 |
| 目录没有读取权限（`403 FILE_ACCESS_DENIED`） | 在该目录下面显示一行 `You don't have permission to open this folder.`，不给 `Retry` | 折叠，或去系统里改权限 |
| 目录读取失败（网络中断或 5xx） | 在该目录下面显示一行 `Couldn't load this folder.` + 文字按钮 `Retry`；根目录失败时显示在树区域中间 | 点击 `Retry` 重试 |
| 项目文件夹不见了（被删、被挪或外接盘拔掉；怎么判定见 06 §3） | 树区域居中显示 `This project folder can't be found.`，下面两个文字按钮 `Retry` 和 `Show session files`；下拉照常能用 | 重试，或切到会话文件 |
| 会话工作区变更（`Move` / `Remove`） | `Remove` 自动无报错切回 `Session files`，下拉换成标题；**无论 `Move` 还是 `Remove`，均立即清空旧 `root=workspace` 预览与展开集合**，绝不悄悄加载新工作区的同名文件。预览回到空白引导，不额外弹提示，下拉里的名字变化就是提示 | 继续浏览 `Session` 或在新工作区重新选文件 |

### 2.2 左侧文件预览区域

| 状态 | 页面表现 | 用户可执行操作 |
|---|---|---|
| 未选中文件（空态） | 居中文件图标 + `Open files appear here` / `Pick a file in the tree.` | 在右侧树点选文件 |
| 首次加载预览 | 延迟 `300 ms` 后显示居中轻量加载态 | 切换其他文件（自动中止旧请求） |
| 预览就绪（Markdown） | 默认显示渲染视图。相对文件链接从当前文档所在目录解析，即使指向根外文件，也能在 Files 中打开。外链用 `target=_blank rel=noopener` 在新标签打开。支持同根与根外的本地栅格图片，读取失败时显示占位。远程图片和 `data:` / `file://` 图片也显示占位。头部提供 `Rendered / Source`、复制内容、下载和文件菜单。带行号打开时切到源码视图并定位高亮 | 阅读、点击相对链接、点击远程图片占位在新标签打开、复制、下载 |
| 根外文件 | 聊天中的绝对路径链接或 Markdown 预览中的相对链接可以打开根外的单个文件。预览头部显示文件名，下方显示完整绝对路径，长路径可折行、可选中。文件树保留原来的根和展开状态，不会选中新条目。文件菜单里的 `Copy` 提供 `Absolute path` 和 `Filename` | 阅读、跳到指定行、下载、用外部应用打开或复制路径 |
| 无法取得会话文件上下文，或服务端拒绝根外预览（`403 EXTERNAL_OPEN_LOOPBACK_ONLY`） | 预览区显示说明 `This file is outside this chat's Workspace and Session files.`、路径与 `Copy path`。会话文件上下文读取失败时，前端不会发送预览请求 | 复制路径或返回文件树 |
| 根外目标不存在或为目录（`404 FILE_NOT_FOUND`） | 预览区说明文件不存在或目标不是文件，并显示完整路径和 `Copy path` | 复制路径或返回文件树 |
| 预览就绪（代码 / 纯文本，含 SVG 与 HTML） | 等宽字体 + 行号（复制不带行号）；长行自动换行；256 KB 且 5000 行以内用 shiki 高亮，先出纯文本再上色、版面不跳；超过上限只显示纯文本（规则见 03 §3.1） | 阅读、复制、下载 |
| 预览就绪（栅格图片） | 仅限魔数识别的 PNG/JPEG/GIF/WebP，10 MiB 以内，居中适应容器缩放显示 | 下载 |
| 预览静默重读 | 根内文件的父目录命中 `files.changed` 时直接重读。根外文件在再次点击同一链接、窗口获得焦点或浏览器标签重新可见时重读。文本保留旧内容，图片等新 Blob 到达后再替换并释放旧 `ObjectURL`。重读失败时（`404` 除外）保留旧内容，等下次触发再读 | 无打断继续阅读 |
| 二进制文件 / 超出预览大小 / 超出下载上限 | 说明卡：文件图标、大小、原因（`This file can't be previewed.` 或 `This file is too large to preview.`）+ `Download`（≤ 200 MiB）。超过 200 MiB 时不给 `Download`，改写 `This file is larger than 200 MB. Open it in Finder instead.`（`Finder` 按 `platform` 换成 `Explorer` 或 `File Manager`；外部打开不可用时只写前半句） | 下载，或从预览头部的菜单用外部应用打开 |
| 软链接指向根目录外（`symlinkTargetKind === "outside"`） | 不发请求，直接显示说明卡 `This link points outside the folder, so it can't be previewed.` | 返回浏览其他文件 |
| 软链接已断开（`symlinkTargetKind === "broken"`） | 不发请求，直接显示说明卡 `This link is broken.` | 返回浏览其他文件 |
| 文件没有读取权限（`403 FILE_ACCESS_DENIED`） | 说明卡 `You don't have permission to open this file.`，不给 `Retry` | 返回浏览其他文件 |
| 预览中的根内文件被外部删除（`FILE_NOT_FOUND`） | 预览区显示说明卡 `This file was moved or deleted.` + 文字按钮 `Close`（关闭预览）。之后父目录再收到 `files.changed` 且同名文件又出现（有些编辑器保存时先删再写），自动恢复预览，不用再点 | 点选树中其他文件，或关闭预览 |
| 预览请求失败（网络/IO） | 预览区说明卡 `Couldn't load this file.` + 文字按钮 `Retry` | 重试或切换其他文件 |

主会话、Sidechat 和子代理对话中的本地栅格图片也可直接显示根外图片，格式和大小限制与根内图片相同。读取失败时显示占位。

## 3. 交互语义与无障碍约束

1. **单击直达与焦点保留**：单击文件夹切换展开/折叠；单击文件立即在左侧预览区打开。**双栏模式下加载预览绝不抢走文件树焦点**（支持键盘连续上下逛文件）；仅在窄栏单栏态主动切入预览视图时，才把焦点移到预览区头部。
2. **上下文菜单与反馈**：
   - 在树行右键、按 `Shift+F10` / `ContextMenu`，或者点击根内、根外文件的预览头部按钮，都打开同一个 `FileMenu`，保留当前预览。
   - 文件菜单里的复制和外部打开成功时，菜单关闭。预览顶部的复制内容按钮成功时就地变成对勾（`Copied`）。外部打开失败时（如编辑器刚被卸载），用现有 `pushError` → `Notice` 显示原因并重新检测可用编辑器，当前预览保留。
3. **错误放在哪里**（一条规则，所有错误都按它放）：
   - 树里某个目录出错：就在那个目录下面显示一行；根目录出错显示在树区域中间。
   - 预览出错：在预览区显示一张说明卡。
   - 点了按钮的操作失败（外部打开、下载）：走 `pushError` → `Notice`。
   - 复制失败时，预览顶部的复制按钮就地变成 `Copy failed`（沿用 `CopyButton`）。文件菜单里的复制失败走 `Notice`。
   - 后台细节（监听数量、监听失败、代次变化）不出现在界面上。
4. **键盘与无障碍**：
   - 文件树实现 `role="tree"` / `role="treeitem"`、`aria-expanded`、`aria-level` 与 roving tabindex，支持 `ArrowUp` / `ArrowDown` 移动焦点、`ArrowRight` 展开目录、`ArrowLeft` 折叠目录或回到父目录、`Home` / `End` 跳首尾、`Enter` 预览文件、`Shift+F10` 开菜单；
   - `Esc` 严格对齐现有 `SidePanel.tsx` 优先级：在二级菜单里先回到上一级 → 再关文件菜单 → 再关窄视口覆盖层 → 最后退出全宽展开模式。
5. **防闪烁原则**：
   - `300 ms` 内完成的目录或预览读取不弹 loading（复用现有 `useDelayed`）；
   - 取消旧请求一律用 `AbortController`，防止快速连点多个文件时旧响应覆盖新预览。
