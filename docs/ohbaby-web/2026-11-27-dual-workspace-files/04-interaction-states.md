# 04-interaction-states（交互与状态矩阵）

> 前置文档：[01-use-cases.md](01-use-cases.md)、[03-ui-layout-style.md](03-ui-layout-style.md) ｜ 后端错误映射见 [06-data-api-state.md](06-data-api-state.md)

## 1. 组件级状态清单

| 组件 | 支持状态 | 视觉辨认与行为约束 |
|---|---|---|
| **根切换开关 `[ Workspace \| Session ]`** | `active` / `inactive` / `hover` / `focus-visible` | 选中项清晰高亮底色；点击切换即刻生效，不丢失当前 Tab；无工作区或移出工作区时**整组隐藏**（不显示禁用态占位） |
| **文件树节点行（文件/目录）** | `default` / `hover` / `selected` / `expanded` / `loading-children` / `symlink-outside` / `focus-visible` | 文件夹展开箭头平滑旋转；展开加载子项超过 `300 ms`（对齐现有 `useDelayed`）才在箭头位显示轻量 spinner，**行高与宽度不变**；指向根外的软链接明显弱化并带禁用/提示标识；行悬停显示 `⋯` 菜单触发按钮；列表使用 `content-visibility: auto` |
| **右键菜单（一级分组，对齐 `Menu.tsx`）** | `closed` / `open` / `item-hover` / `item-disabled` | 按指针坐标 `{ x, y, aboveY: y }` 弹出，复用 `Menu.tsx` 视口避让、滚动关闭与失焦关闭；无悬停多级子菜单，按分割线分组展示；`Open in VS Code / Cursor` 仅渲染已探测可执行项 |
| **快捷操作按钮（Copy / Download / 折叠全部 / 收起树）** | `default` / `hover` / `active` / `copied-feedback` / `disabled` | 复制成功后图标短暂切为勾选态（约 1.5 秒）且**按钮宽度不变**；禁用态明显变淡无 hover |

## 2. 页面与区域级状态矩阵

### 2.1 右侧文件树区域

| 状态 | 页面表现（对照 03 线框） | 用户可执行操作 |
|---|---|---|
| 未打开会话 | 居中引导文案（“Open a chat to view files.”） | 先在左侧打开或发起聊天 |
| 首次加载根目录 | 延迟 `300 ms` 后展示轻量骨架行（避免瞬时闪烁） | 等待或切换 Tab |
| 加载成功（有内容） | 目录优先、VSCode/Cursor 风格树列表（默认隐藏 `.git` 与 `.DS_Store`）；支持展开/折叠子目录与一键折叠全部 | 单击文件预览、单击目录展开/折叠、右键/`Shift+F10`/`⋯` 打开菜单 |
| 空状态（`Session` 无文件） | 居中图标 + 说明“No files in this session yet. Agent scratch files and handoffs will appear here.” | 等待 agent 生成或切换至 `Workspace`（若有） |
| 空状态（`Workspace` 空目录） | 居中图标 + 说明“This workspace folder is empty.” | `Show in Finder / Explorer` 打开目录或切换 `Session` |
| 子目录大列表截断（`truncated`） | 该目录末尾附一行低对比提示条，说明已截断并建议用外部编辑器查看 | 折叠目录或在外部打开 |
| 局部静默刷新（SSE / `run.updated` / 切回 Tab / 焦点兜底） | **不展示遮罩或整树骨架屏**，保留当前展开状态与滚动位置，静默更新条目 | 无打断继续浏览 |
| 根目录或子目录加载失败 | 目录内部展示紧凑错误块（含明确原因）+ 局部 `Retry` 按钮 | 点击 `Retry` 重试 |
| 会话工作区变更（`Move` / `Remove`） | `Remove` 自动无报错切回 `Session` 并隐藏顶部切换开关；**无论 `Move` 还是 `Remove`，均立即清空旧 `root=workspace` 预览与展开集合**，绝不悄悄加载新工作区的同名文件 | 继续浏览 `Session` 或在新工作区重新选文件 |

### 2.2 左侧文件预览区域

| 状态 | 页面表现 | 用户可执行操作 |
|---|---|---|
| 未选中文件（空态） | 居中文件图标 + `Open files appear here` + 引导副文案（如从树中选择文件） | 在右侧树点选文件 |
| 首次加载预览 | 延迟 `300 ms` 后显示居中轻量加载态 | 切换其他文件（自动中止旧请求） |
| 预览就绪（Markdown） | 默认 Markdown 渲染视图（**拦截相对 `<a>` 链接转 `openFile(ref)`、外链 `target=_blank rel=noopener`、本期禁用远程与相对 `<img>` 加载**），头部提供 `Rendered / Source` 切换、复制内容、下载、外部打开 | 阅读、点击文档内相对链接跳转、复制、下载、外部打开、Stage 4 点击引用 |
| 预览就绪（代码 / 纯文本，含 SVG 与 HTML） | 等宽字体 + 分离行号栏（选中复制不带行号；超过约 5,000 行分段渲染），保留横向滚动；本期不引入第三方代码高亮库 | 阅读、复制、下载、外部打开 |
| 预览就绪（栅格图片） | 仅限魔数识别的 PNG/JPEG/GIF/WebP，居中适应容器缩放显示 | 下载、复制路径、外部打开 |
| 预览静默重读（SSE / 切回 Tab 触发） | 父目录命中 `files.changed` 时**直接重读当前预览文件**（不依赖可能同值的 `size + modifiedAt` 或截断目录列表，以内容接口 404 判删）：**文本预览保留旧文本在屏**；**图片等待新 Blob 到达后再替换并释放旧 `ObjectURL`**，双向零闪烁 | 无打断继续阅读 |
| 二进制文件 / 超出预览大小 / 超出下载上限 | 结构化不可预览卡片：展示文件图标、大小、原因说明 + `Download`（≤ 200 MiB）/ 外部打开按钮；超过 200 MiB 且 `revealLabel != null` 时提示通过 `<revealLabel>` 访问，否则提示通过本地终端/文件管理器访问 | 下载或用 VS Code / Cursor / Finder 打开 |
| 指向工作区外软链接 / 越界 | 结构化受限提示卡片：说明“该软链接指向工作区外部，出于安全限制不支持预览” | 返回浏览其他文件 |
| 预览中的文件被外部删除（`FILE_NOT_FOUND`） | 展示柔和缺失卡片：“This file was moved or removed.” + 返回/清空预览按钮 | 点选树中其他文件 |
| 预览请求失败（网络/IO） | 页面内错误卡片（含原因）+ `Retry` 按钮 | 重试或切换其他文件 |

## 3. 交互语义与无障碍约束

1. **单击直达与焦点保留**：单击文件夹切换展开/折叠；单击文件立即在左侧预览区打开。**双栏模式下加载预览绝不抢走文件树焦点**（支持键盘连续上下逛文件）；仅在窄栏单栏态主动切入预览视图时，才把焦点移到预览区头部。
2. **上下文菜单与反馈**：
   - 右键、`Shift+F10` / `ContextMenu` 键或点击行悬停 `⋯` 弹出对齐 `Menu.tsx` 的一级分组菜单；不改变用户正在阅读的预览文件。
   - 复制动作成功给轻量就地反馈或 Toast；外部打开失败（如编辑器刚被卸载）用 Toast 报明确原因并刷新可用编辑器缓存，不清空预览区。
3. **键盘与无障碍**：
   - 文件树实现 `role="tree"` / `role="treeitem"`、`aria-expanded`、`aria-level` 与 roving tabindex，支持 `ArrowUp` / `ArrowDown` 移动焦点、`ArrowRight` 展开目录、`ArrowLeft` 折叠目录或回到父目录、`Home` / `End` 跳首尾、`Enter` 预览文件、`Shift+F10` 开菜单；
   - `Esc` 严格对齐现有 `SidePanel.tsx` 优先级：先关右键菜单 → 再关窄视口覆盖层 → 最后退出全宽展开模式。
4. **防闪烁原则**：
   - `300 ms` 内完成的目录或预览读取不弹 loading（复用现有 `useDelayed`）；
   - 取消旧请求一律用 `AbortController`，防止快速连点多个文件时旧响应覆盖新预览。
5. **Stage 4 `Attach as context (@)` 交互语义**：
   - 通过 `AppController.attachToComposer(token): Promise<...>` 跨区异步触发，绝不覆盖输入框现有草稿，也不清除行首 `/skill` 徽章；
   - 自动处理前后空格（光标前/后非空白自动补空格），在 `useLayoutEffect` 中定位光标到引用之后并聚焦输入框（尽量保留撤销栈或按 `ComposerInput` 规范插入）；
   - 输入框处于 `disabled`/`readOnly`、`retainedSendText` 时返回 `"composer-busy"` 并弹 Toast 提示（绝不静默吞掉）；处于 `queuedEdit` 激活态时插入当前活跃的排队编辑框并聚焦；处于中文 IME 组字中时捕获目标会话与编辑身份并等待 `compositionend` 后复验插入（中途切会话/卸载返回 `"cancelled"`）。
