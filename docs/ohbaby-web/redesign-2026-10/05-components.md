# 05 组件

> 层级规则见 [02 §5](02-frontend-architecture.md)。本文只列这次新增或明显改动的组件；没列出的现有组件（消息行、工具卡、斜杠命令面板、子代理视图等）只换样式，接口不变。

## 1. 分层与命名

| 层级 | 放在哪里 | 判定 |
|---|---|---|
| 基础组件 | `ui/shared/` | 不认识会话、工作区这些概念，换个产品也能用 |
| 组合组件 | 各功能目录 | 为某个场景组合基础组件 |
| 功能区 | `ui/shell`、`ui/sidebar`、`ui/search`、`ui/session`、`ui/settings` | 从 store 取数据、调用 runtime |

名字表达角色，不表达外观：`SessionRow` 而不是 `GrayRow`，`Wordmark` 而不是 `ColorText`。

## 2. 组件索引

| 组件 | 层级 | 职责 | 位置 | 状态 |
|---|---|---|---|---|
| `Menu` | 基础 | 弹出菜单：定位、键盘、过滤、焦点归还 | `ui/shared/` | 新增 |
| `IconButton` | 基础 | 只有图标的按钮，带可读名称 | `ui/shared/` | 新增 |
| `CopyButton` | 基础 | 复制按钮：成功显示对勾，失败如实提示；配 `writeClipboard` | `ui/shared/` | 新增（消息复制议题） |
| `MessageActions` | 组合 | 消息下面的图标操作栏，按钮由调用方给 | `ui/conversation/` | 新增（消息复制议题） |
| `Spinner` | 基础 | 转圈 | `ui/shared/` | 新增（替换三色波点） |
| `Notice` / `NoticeStack` | 基础 | 对话区右上角的通知（失败、后台事件） | `ui/shared/` | 新增 |
| `Wordmark` | 基础 | 字标：三色 ohbaby 加浅灰 agent，`size: "sm" \| "md"`；`sm` 用于侧栏，`md` 只用于启动失败页 | `ui/shared/` | 由 `SessionStatus` 中的字标抽出 |
| `LycheeMark` | 基础 | Lychee 线条图标（单颗、疙瘩边，D36），`size`，线条颜色取 `--brand-lychee` | `ui/shared/` | 新增 |
| `AppController` | 功能区 | runtime 接线、视图切换、目录选择，向外壳提供区域内容 | `ui/shell/` | 新增 |
| `AppShell` | 组合 | 侧栏 + 主区布局、收起、窄屏抽屉 | `ui/shell/` | 新增 |
| `Sidebar` | 功能区 | 顶栏、会话树或搜索结果、底部设置入口 | `ui/sidebar/` | 改写自 `SessionSidebar` |
| `WorkspaceGroup` | 组合 | 工作区分组标题、折叠、Show more | `ui/sidebar/` | 新增 |
| `SessionRow` | 组合 | 会话行 | `ui/sidebar/` | 改写 |
| `SessionMenu` | 组合 | 会话菜单与工作区列表两级视图 | `ui/sidebar/` | 改写自 `SessionActionsMenu` |
| `SidebarSearch` | 功能区 | 搜索框、结果列表、分页 | `ui/search/` | 新增 |
| `MainHeader` | 组合 | 主区顶栏：侧栏开关、标题、目录、上下文用量 | `ui/shell/` | 改写自 `SessionStatus` 的顶栏部分 |
| `DraftHero` | 组合 | 草稿态的 Lychee 标识 + 工作区选择条 | `ui/session/` | 改写自空态 hero |
| `WorkspacePicker` | 组合 | 草稿里的工作区选择条和下拉 | `ui/composer/` | 新增 |
| `ComposerControls` | 组合 | 输入卡片内底部的控制行 | `ui/composer/` | 从 `Composer` 拆出 |
| `ApprovalPanel` | 组合 | 消息区内的审批浮层 | `ui/permissions/` | 改写自 `PermissionModal` |
| `SettingsDialog` | 功能区 | 设置弹窗：分区导航 + 分区内容 + 编辑子页切换，不进 URL（第二批，D2） | `ui/settings/` | 新增 |
| `SettingsNav` | 组合 | 设置弹窗左侧的分区导航 | `ui/settings/` | 新增 |
| `SettingsRow` | 基础 | “标签 \| 值或控件”一行，细线分隔；可点击时整行是按钮 | `ui/shared/` | 新增 |
| `ConfirmDialog` | 基础 | 确认框（标题、说明、确认和取消） | `ui/shared/` | 新增 |
| `SecretField` | 组合 | API key 字段：Configured / Not set、Replace、Clear、Add key | `ui/settings/` | 新增 |
| `ModelsSection` / `ModelEditor` | 功能区 / 组合 | 模型列表与编辑子页 | `ui/settings/` | 新增 |
| `McpSection` / `McpDetails` | 功能区 / 组合 | MCP 配置与状态列表、原地展开的只读详情 | `ui/settings/mcp/` | 新增 |
| `SearchSection`、`SkillsSection`、`AboutSection` | 功能区 | 单页表单与只读列表 | `ui/settings/` | 新增 |
| `ArchivedSection` | 功能区 | 已归档会话列表：自己分页，不进设置缓存；每行恢复或确认后永久删除（归档会话议题 D9） | `ui/settings/` | 新增 |
| `ModelMenu` | 组合 | 输入框控制行的模型菜单，带思考强度（第二批；D37） | `ui/composer/` | 新增 |
| `ComposerMoreMenu` | 组合 | 手机（< 640px）控制行的“更多”：只有 Full access 开关，复用 `Menu`（improve-4 4b，D29；思考强度已并入模型按钮，D37） | `ui/composer/` | 新增 |
| `SidePanelLauncher` | 组合 | 右侧栏启动器：两列宫格，New tab 页面和没有 Tab 时的空状态共用（改版 D39） | `ui/side-panel/` | 新增 |
| `SidePanel` | 组合 | 右侧栏：Tab 栏、New tab 按钮、改宽把手、窄屏覆盖（D33、改版 D39） | `ui/side-panel/` | 新增 |
| `SubagentsPage` | 功能区 | Subagents 页：实例列表（Active/Done）和详情之间切换 | `ui/side-panel/subagents/` | 新增 |
| `SubagentInstanceList` / `SubagentInstanceDetail` | 组合 | 实例列表；实例详情（标题、状态、停止、只读消息流） | `ui/side-panel/subagents/` | 新增，消息流复用 `SubagentConversationBody` |
| `DelegationRow` | 组合 | agent 工具卡加一行入口：真正启动了子代理才显示，点击在右侧栏打开实例并定位；实例关闭后撤下 | `ui/session/` | 改写（improve-4） |
| `SubagentConversationBody` | 组合 | 子代理只读消息流和提示行，由右侧栏的详情使用 | `ui/session/` | 从已删除的 `SubagentView` 拆出 |
| `ConnectOverlay` | — | — | `ui/commands/` | 第二批删除（D18） |
| `ProjectRail` | — | — | `ui/workspace/` | 删除 |
| `TypewriterPlaceholder` | — | — | `ui/composer/` | 删除，占位改为固定文字 |

## 3. 关键组件契约

### Menu

- **Purpose**：所有弹出菜单的唯一实现，照 pi-web `SidebarMenu.tsx`。
- **Use when**：会话菜单、工作区菜单、工作区选择下拉、控制行里的模型（含思考强度二级）/ 权限模式选择。
- **Do not use when**：需要用户填写多个字段（用现有模态）；审批（用 `ApprovalPanel`）。
- **Anatomy**：可选的过滤框 / 条目（图标、文字、右侧快捷键或勾选）/ 分隔线 / 小标题。
- **States**：见 04 §1。
- **Visual semantics**：底色 `--bg`，描边 `--border`，菜单阴影；高亮 `--bg-hover`；危险项 `--danger`；勾选用 `--accent`。
- **API**（improve-1 实现）：
  - `anchor: MenuAnchor`（`x`、`y`、`aboveY`、`alignRight`；`anchorBelow(element)` 从按钮生成），放不下时自动向上或向左翻转
  - 条目是普通子元素：带 `role="menuitem"` 的按钮、`role="separator"` 分隔线。没有采用 `items: MenuItem[]` 数据形式：现有调用方只有两三个固定条目，直接写子元素更简单；需要数据驱动时再在调用方组装
  - `label`（无障碍名称）、`title?`（手机底部面板的标题，默认用 `label`）
  - `level?`：调用方原地切换二级列表时换一个值，焦点回到第一项；`onEscape?` 让 Esc 先返回上一级
  - `focusSelector?`：打开或换层时要聚焦的条目
  - `filterable?: boolean`（条目超过 8 个时由调用方打开）：顶部出现过滤框（不做成带边框的输入框，只有一个小放大镜加占位文字，下面一条细线和条目隔开），按条目文字不区分大小写过滤，过滤时隐藏分隔线，没有结果时显示 `No matches`
  - `onClose(restoreFocus)`：Esc、Tab、Cancel 传 `true`，由调用方把焦点还给触发按钮；点外部传 `false`
- **手机（< 640px）**：自动变成底部弹出面板，带遮罩和 Cancel；只有调用方传了 `title`（比如对话名、工作区名，说明在操作哪一个）才显示标题行，否则不显示，条目自己就说得清；条目行高 48、字号 15。过滤框不自动获得焦点，避免键盘盖住面板。
- **Accessibility**：`role="menu"` / `menuitem`（手机面板外层是 `role="dialog"`，里面是 `menu`）；↑↓、Home、End、Enter、Esc；有过滤文字时第一次 Esc 先清空；关闭后焦点回到触发元素。二级列表由调用方处理 Esc 返回，不能先触发整个菜单关闭。

### SessionRow

- **Purpose**：在侧栏表示一个会话，并作为打开和菜单的入口。
- **Use when**：侧栏会话树、Pinned 区。
- **Do not use when**：搜索结果（结构不同，由 `SidebarSearch` 自己渲染）。
- **Anatomy**：选中竖条 / 状态位（running 点阵、awaiting 圆点、unread 蓝点或 moving 转圈）/ 标题 / 行尾区域（不显示时间，固定留位；hover 时出现菜单按钮）。
- **States**：default、hover、selected、running、awaiting、unread、menu-open、moving、editing。editing 时主按钮换成标题输入框，行尾按钮不显示，行的右键和 Shift+F10 交给输入框。
- **API**：
  - `session: SidebarSessionItem`（06 §2 的 ViewModel）
  - `selected: boolean`
  - `editing: boolean`
  - `onOpen()`、`onArchive()`、`onOpenMenu(anchor)`
  - `onRenameStart()`（双击标题）、`onRenameEnd(title | null)`（`null` 表示取消）
- **Accessibility**：行容器内，打开会话的主按钮与行尾操作按钮并列，禁止 button 嵌套 button；主按钮撑满剩余区域，名称是会话标题。改名输入框的名称是 `Rename chat`，Enter、Esc 结束编辑后焦点回到主按钮。行尾按钮各有名称（`Archive chat`、`More actions`）；running、awaiting 和 unread（`New reply`）有 `aria-label` 文字，不只靠图形。

### SessionMenu

- **Purpose**：会话的置顶、重命名、移动工作区、导出、归档。
- **Anatomy**：第一级 `Pin/Unpin`、`Rename`（快捷键 `r`）、`Move to workspace…`、`Export…`、分隔线、`Archive`；第二级是工作区列表加 `Remove from workspace`，或导出格式 `HTML`、`JSONL`。
- **States**：main、workspaces、export、submitting。
- **API**：
  - `session: SidebarSessionItem`
  - `workspaces: readonly SidebarWorkspace[]`
  - `onTogglePin()`、`onRename()`、`onArchive()`、`onMove(workspaceDirectory: string | null)`、`onExport(format)`、`onClose()`
- **Accessibility**：第二级里按 Esc 回到第一级，再按一次关闭。

### WorkspacePicker

- **Purpose**：在草稿里选择工作区。会话发出后不再使用。
- **Use when**：草稿态，输入框上方。
- **Do not use when**：已有会话换工作区（用 `SessionMenu`）。
- **States**：no-workspace、selected、open。
- **API**：
  - `value: string | null`（工作区目录，`null` 表示 No workspace）
  - `workspaces: readonly SidebarWorkspace[]`
  - `onChange(directory: string | null)`、`onOpenFolder()`
- **行为**：选择或更换都不影响输入框文字。
- **列表**：按最近使用排在前面。最近使用取“这个工作区里最新一条已加载会话的更新时间”和“最近一次打开的时间”中较晚的一个，一样时沿用侧栏顺序。菜单打开期间顺序固定，后台会话更新不会让行在指针下跳动，新加的工作区排到最后。
- **高度**：只有中间的工作区列表滚动，约 7 行半高（最高不超过窗口高度的 40%），露出半行提示下面还有。`No workspace` 固定在顶部，`Open folder…` 固定在底部，过滤时也不隐藏。工作区超过 7 个（列表开始滚动）时显示过滤框。重新打开时，当前选中的工作区会滚到可见处。做法参考 ZCode 的输入框项目菜单，和本项目模型菜单的滚动列表一致。

### ComposerControls

- **Purpose**：输入卡片内底部的一行控制按钮（D22）。
- **Anatomy**：顺序以 D22 和 03 §4.3 为准：左边权限模式；右边模型按钮（带思考强度，D37）、圆形发送。附件入口的范围见 README 的实施约定。
- **API**：接收 `PermissionPolicyControl` 需要的数据与回调，加上 `running`、`onStop()`；在内部用 `useReasoning` 读这个会话的思考强度，交给 `modelControl(reasoning)` 渲染模型按钮（D37）。模型按钮第一批沿用现有 `modelLabel`、`onOpenModel()`，第二批换成 `ModelMenu`。
- **约束**：选择控件为无边框文字按钮；发送和 Stop 都是深色圆形按钮（D32）。沿用现有提交规则：运行中且草稿为空时主位是 Stop，有草稿时仍能发送插话或排队；不增加第二套 Send/Stop 状态机。手机（< 640px）次要项收进“更多”菜单；按 D29 放在 improve-4，与模型菜单一起实现。

### ApprovalPanel

- **Purpose**：在消息区内处理工具审批，不盖住整页。
- **Use when**：当前会话有待处理的审批请求。
- **States**：expanded、collapsed、responding、multiple（`1 / N` 翻页）、syncing、sync-error（见 04 §1）。
- **API**：沿用 `PermissionModal` 现有的 props，包括后端返回的选项列表、多请求翻页、同步状态与 Retry、Stop run；只增加 `collapsed`、`onToggleCollapsed()`。
- **Accessibility**：出现时焦点移到第一个选项按钮；`role="dialog"`、`aria-modal="false"`；Esc 不作用于它（04 §3）。

### MainHeader

- **Purpose**：主区顶栏。
- **API**：`title?`、`workingDirectory?`、`contextUsage?`、`archived?`、`sidebarCollapsed`、`onToggleSidebar()`、`onOpenContextUsage()`。
- **约束**：不显示连接状态（README 的 D6）；草稿态只有侧栏开关。

### ModelMenu（第二批）

- **Purpose**：在输入框卡片底部的控制行里给当前会话选模型（D15，2026-10-26 改为会话级）。不改全局默认。
- **Anatomy**：触发按钮显示这个会话下一轮要用的模型：会话选过且条目仍完整时是它，否则是默认模型；都没有时显示 `Choose model`。菜单按 provider 分组，每项是“模型名 + 备注”，勾打在下一轮要用的那一项上，默认模型旁有一个不显眼的 `default` 标记；最后一项 `Manage models…`。不加说明文字。桌面弹出菜单的模型列表限高滚动，`Manage models…` 固定在列表下方；手机底部面板整体滚动。打开时把打勾的一项滚到中间。
- **Effort（D37）**：按钮在模型名后面跟一个灰色的思考强度（小写，如 `high`），只在能选强度时显示。菜单在模型列表和 `Manage models…` 之间加一行 `Effort`，右边是当前档位和 `›`；点进去是强度二级列表，第一行 `‹ Effort` 返回，当前档位打勾，选完关闭菜单、焦点回到按钮。识别中、未知时这一行不可点，显示 `Detecting…`、`Unknown` 或 `high · inactive`，悬停看原因；不支持思考的模型没有这一行。二级列表只有档位，没有 `Off`：思考开关是模型设置，在设置页改（reasoning-toggle D2）。模型关闭了思考（`{ ...reasoning.default, ...entry.reasoningDefault }.enabled === false`，识别中和草稿也按这条判断），或模型只有开和关两种状态时，按钮上没有强度，菜单里也没有这一行（D6、D7）。选择档位时会话只保存 `{ effort }`。筛选框不隐藏这一行。保存失败时这一行下面出现错误文字（`role="alert"`），按钮上的强度变成 `--danger-ink`。
- **API**：`settings`（读共享的模型列表缓存，只列配置完整的条目）、`selectedEntryId?`（会话或草稿自己的选择，跟随默认时为空）、`onSelect(id)`、`onManage()`、`onError(error)`、`reasoning`（`useReasoning` 的结果，由 `ComposerControls` 传入）。已打开的会话里 `onSelect` 调 `updateSessionModel`；草稿里只记在内存，第一条消息带上 `modelEntryId`。
- **States**：default / open / selecting（触发按钮转圈）/ error（右上角通知，按钮恢复原来的模型）。跟随默认的会话点默认模型也会把它固定到这个会话上。

### SecretField

- **Purpose**：统一 API key 的显示与修改，保证页面不出现 key 原文。
- **API**：`configured: boolean`、`value: SecretChange`（`keep` / `{ replace: string }` / `clear`），`onChange(next)`。
- **映射**（06 §2.2）：`keep` 不传 `apiKey`；`replace` 传新值；`clear` 传空字符串。后端里清除 key 和无 key 模式是同一回事，所以没有单独的 No API key 选项。
- **约束**：输入框是 `type="password"`、`autocomplete="off"`；保存成功后清空。

### McpDetails

- **Purpose**：查看一台全局 MCP 服务器的配置、实际连接状态和工具列表。
- **Anatomy**：在对应行下展开，配置按标签和值排成行，失败原因排在最前；行上已有状态，详情不重复。Tools 每个一行（名字 + 描述首行），点开看全文，超过 10 个时折叠在 Show all 后；可选字段没有值时不显示。
- **API**：接收只读配置 ViewModel 与当前实例的状态、工具列表，不接收保存、删除、启停或重连回调。
- **约束**：Environment / Headers 只显示名字，URL 使用服务端脱敏结果；没有表单或开关。刷新由 `McpSection` 触发，只重读配置与状态。配置修改继续交给 ohbaby（D25）。

### MessageActions 与 CopyButton

- `MessageActions` 接收 `{ actions: { key, node }[]; persistent? }`，只负责排一行图标按钮和显示规则（悬停、焦点、触屏、`persistent`），不关心有哪些按钮。`ConversationStream` 决定哪条消息挂什么：用户消息（不含压缩摘要）和 `projectRunProcesses` 给出的每轮 `answerId` 挂复制；最新一条答案传 `persistent`。一轮是一次已结束的主会话 run，由 SDK 的 `listEndedTurns` 列出，TUI 的耗时行用同一套规则；`PromptDuration` 接收这一轮的 `timing` 和 `turnTriggerLabel` 给出的标签。撤销和 fork 议题往同一个列表里加按钮。消息时间也是列表里的一项（`<time>`，不是按钮）：用户消息放最前，答案放最后；用户消息取 `createdAt`，答案取这一轮的 `timing.endedAt`（恢复出来的轮次退回 `createdAt`）。`ConversationStream` 顶部用 `useDayClock` 取一个只在本地日期变化时更新的 `now`，跨零点后"今天"的判断随之刷新。
- `CopyButton`（`ui/shared/`）是全站唯一的复制按钮：入参是 `text`（字符串，或点击时才读取的函数）、`label`，可选 `copiedLabel`。经 `writeClipboard` 写入，成功显示对勾，失败显示 `Copy failed`，1.5 秒后恢复。消息、About 设置、Files 预览都用它。
- `writeClipboard`（`ui/shared/clipboard.ts`）先用 `navigator.clipboard`，不可用或被拒绝时用隐藏的 `textarea` 加 `execCommand("copy")`，返回是否成功。
- 代码块的复制按钮是 `MarkdownBlock` 的渲染器写进 HTML 的（`<div class="ohb-code-block">` 包住按钮和 `<pre>`），点击由 `MarkdownBlock` 的容器统一处理，复制同一块里 `<pre>` 的文字，去掉末尾换行。渲染器用模块内的 `Marked` 实例，不改全局 `marked`。

### MarkdownBlock

- 全站唯一的 Markdown 入口：聊天消息、文件预览、命令结果都用它。`marked` 解析，`DOMPurify` 清洗，输出放进 `<div class="ohb-markdown">`。
- 通用排版在 `ui/shared/markdown.css`，规则都挂在 `.ohb-markdown` 上。场景只定基准字号和外层留白（聊天和文件预览 14px，压缩摘要 13px），标题用"基准 + 差值"（H1 +6px、H2 +3px、H3 +1px、H4 到 H6 等于基准），代码块和表格用"基准 - 1px"，行内代码 0.93em，所以小字号场景整体跟着缩小。
- 助手消息最后一个元素保留 12px 下边距，它是文字和后面工具行、操作按钮之间的间距；用户气泡里最后一个元素的下边距清零。
- 表格：渲染器给每张表包一层 `<div class="ohb-table-scroll">`，滚动交给它，`<table>` 只负责表格布局。列数从 `marked` 的 token 里读：3 列及以下铺满正文宽度；4 列及以上加 `is-wide`，按内容自然撑开，单元格 100 到 320px，放不下就在容器内横向滚动，容器带 `tabindex="0"`、`role="region"` 和 `aria-label`，键盘能聚焦和滚动。表格 13px、等宽数字、只有细横线，首末列不留外侧内边距。模型直接写的 HTML 表格不经过渲染器，靠 `.ohb-markdown table` 的 `display: block` 兜底，不会撑破消息。
- 中文加粗兜底：CommonMark 的规则让 `**注意：**内容` 这类写法保留星号。`Marked` 实例的 `emStrong` 分词在标准规则失败后再试一次，只接受内部没有 `*` 和换行、且内部或紧邻一侧有中日韩文字的 `**...**`，判断规则取自 deepseek-harness。`2 ** 3`、`src/**/*.ts` 这类文本不受影响。
- 输出中的消息用 `StreamingMarkdown`，排版和完成后一样。增量逻辑在 `ui/shared/markdown-stream.ts`：除最后两个顶层块外的内容冻结，只追加一次，之后不再碰；最后两块每次重新解析并替换。冻结前先校验 token 的 `raw` 能拼回原文，遇到引用式链接定义（`marked` 不为它生成 token）就不再冻结，只重算结尾。结尾最后一行里写了一半的 `**` 和反引号会先补全，标记后面还没内容时先隐藏；代码、HTML 和未闭合的代码围栏里不补全。冻结片段和结尾片段各自经过 `DOMPurify`。DOM 在 `useLayoutEffect` 里用 `insertAdjacentHTML` 更新，`.ohb-markdown` 下保持扁平，自动滚动在同一帧看到新高度，已冻结段落里的选区不会丢。新文本不是在旧文本后面追加时，清空重来。消息完成后仍切回 `MarkdownBlock` 全量渲染一次，全量结果是权威版本。
- 阅读位置：读者停在一条长回答中间时，`ConversationStream` 除了记消息行和偏移，还记正在读的顶层块序号（`.ohb-markdown > *`）和它的偏移，恢复时按这个块对齐，所以同一条消息上方的内容变高或变矮，正在读的内容不动。块找不到时退回按消息行恢复。委托锚点和折叠回退改写阅读位置时，会同时清掉块序号。
- Mermaid 图：渲染器给 `mermaid`、`mmd` 代码块加 `data-mermaid`，值是本页的 `COPY_TOKEN`，模型自己写的同名属性因为对不上值而被忽略。只有完成的助手消息（`MarkdownBlock` 的 `diagrams` 属性，默认关）才画图，输出中、用户消息、命令结果、文件预览和压缩摘要都保持代码。画图是渐进增强，在 `ui/shared/markdown-mermaid.ts`：第一次遇到 Mermaid 才按需加载 Pele，画好的 SVG 再用 `DOMPurify` 的 SVG 配置清一遍，然后放在隐藏的 `<pre>` 前面，所以 Copy 和代码视图不变；超过 20,000 字符、类型不认识或语法错误时保持代码。Copy 旁边的切换按钮（lucide `workflow`、`code-xml` 图标）在图和代码之间切换，不重画。比容器宽的图在自己的框里横向滚动，溢出时才变成可聚焦的 `role="region"`（`ui/shared/markdown-scroll-region.ts`，一个 `ResizeObserver` 跟踪所有框）。
- [交互图](../inline-visual/goals-duty.md)只在助手回答里运行。`visual` 代码块在输出时显示一行提示，消息结束且图靠近屏幕时，`interactive-visual.ts` 用独立的沙箱 iframe 运行 HTML、SVG 和 Canvas。`visual three` 按需加载内置的 Three.js。页面只提供默认文字排版，控件、图形和交互都由模型设计。启动失败时显示源码和原因。Visual 和 Mermaid 的复制、切换按钮在鼠标移到右上角操作区或键盘聚焦时出现，触屏常显。
- 数学公式：`MarkdownBlock` 和 `StreamingMarkdown` 的 `math` 属性默认关，只有助手消息打开，用户消息、命令结果、文件预览和压缩摘要照旧把 `$` 当普通文字。打开后改用 `mathMarkdown` 解析，`ui/shared/markdown-math-syntax.ts` 认出 `$...$`、`\(...\)`、`$$...$$`、`\[...\]` 和 `math`、`latex` 代码块，写出带 `data-math`（值是 `COPY_TOKEN`）和 `data-tex` 的占位；价格、shell 变量这类 `$` 按 Pandoc 规则不算公式，流式输出时行尾单独的 `$` 先不显示。`ui/shared/markdown-math.ts` 第一次遇到公式才加载 KaTeX 和它的样式（构建只保留 WOFF2 字体），之后在同一帧里同步替换，所以输出中的公式不会先闪源码；语法错误、超过 5,000 字符或加载失败都保持原文。宽的块级公式在自己的框里横向滚动，和 Mermaid 用同一个溢出跟踪。复制选区时，选中的公式换回 `$...$` 或 `$$...$$` 源码，选区一端落在公式里就扩到整个公式；公式代码块的 Copy 仍复制源码。

### SidePanel

- 输入：`useSidePanel` 给出的状态（`open`、`width`、`expanded`、`tabs`、`activeTabId`）和操作（打开、关闭、展开、改宽、开页面、切换、关闭 Tab、改页面状态）；每个 Tab 怎么渲染由调用方传入。
- Tab 是 `{ id, kind, state }`，`state` 的类型由页面种类决定。`openPage(kind, state?)` 新开一个 Tab 并直接打开到某个状态。`revealPage(kind, state)` 给别处的入口用：当前 Tab 是这种页面就复用它，否则用第一个同类 Tab，都没有才新开，然后替换它的状态。主会话的入口行用它打开某个实例的详情（improve-4）。
- **页面登记（为文件预览、终端、内置浏览器、Side chat 留位置，D34）：**
  - 加一种页面只改三处：`side-pages.ts` 里的 `SidePageStates` 加这种页面的状态类型；`SIDE_PAGES` 里登记标题、图标、一句说明、初始状态，以及是否跟会话走（`sessionScoped`）；`SidePanelPage` 里加一个渲染分支。
  - Tab 栏和启动器都从登记表生成，容器本身不用改。
  - 跟会话走的页面（Subagents）在切换主会话时回到初始状态，终端、浏览器这类不受影响。页面要的外部依赖都通过 `SidePageContext` 传进去。
- **New tab 和启动器（改版 D39，2026-12-21）：**
  - `newTab` 也登记在 `SIDE_PAGES` 里，初始状态是空对象 `{}`（不写的话 `openPage` 会直接返回），`sessionScoped: false`。启动器列出除它和 `hiddenKinds` 以外的页面。`[+]` 调 `openPage("newTab")`，不再有下拉菜单。
  - 启动器是一个组件（`SidePanelLauncher`），New tab 的页面和“一个 Tab 都没有”的空状态共用它。SidePanel 里找焦点的选择器 `.ohb-side-panel-entry button` 换成启动器的类名。
  - **原位替换：** `openPage` 和 `addTabs` 多收一个可选的 `replaceId`（New tab 的 id），在同一次状态更新里处理三种情况：
    - 这个 New tab 还在，新 Tab 放到它的位置，用新 id；
    - 新页面已经有 Tab（比如窗口获得焦点时的同步先补上了这个终端），关掉 New tab，选中已有的 Tab；
    - New tab 已经不在，照旧追加。
  - **替换后：** 三种情况都选中新 Tab，面板收起了就重新打开；焦点移到新 Tab 上，Side chat 仍由它自己的 `requestFocus` 接管。
  - **要等服务端的页面：** 终端和 Side chat 的创建函数多收这个可选的 `replaceId`，建好后交给 `addTabs`。Side chat 建好时主会话已经变了，就只追加：不替换 New tab，不改变选中的 Tab，也不抢焦点。失败时不动 New tab。
  - **“正在创建”放在 hook 里，不放在启动器里：** `useTerminalTabs` 暴露 `creating`，`useSideChats` 暴露 `opening`，SidePanel 传给所有启动器。这样多个 New tab 和空状态启动器看到的是同一份状态，收起再展开也不会丢；失败后状态清掉，转圈随之停止。
  - **取消 Side chat 快捷键：** `AppController` 里监听 `⌘;` / `Ctrl+;` 的 `keydown` 已删掉。Side chat 只从启动器和消息里选中文字后的 “Ask in side chat” 打开。
- Tab 状态只在前端内存里（D46）。刷新页面后只恢复 `open` 和 `width`（localStorage，窄屏不记），不恢复 Tab，也不恢复展开。
- 同一种页面可以开多个 Tab（D36）。收起时保留 Tab 状态（包括 Subagents 页选中的实例），但页面会卸载；关闭 Tab 也会卸载页面。页面卸载时只释放读取，不调用任何 agent 的 stop 或 close。

### SubagentsPage

- 输入：`client`、`rootSessionId`、会话层共用的实例快照 `instances`（`useSubagentInstances`），以及可选的 `anchor`（主会话入口行的定位请求）。会话变化时整页重建，旧会话的读取全部释放。
- 实例快照由 `AppController` 用 SDK 的 `createSubagentInstanceReader` 读一份，右侧栏列表和主会话入口行共用；只传 `rootSessionId`，绑定由 client 注入。收到失效事件、`session.resync-required`，或停止之后，都刷新一次。快照里没有的实例算已关闭，读取失败不算。
- 分组只在前端推导：Active 是 `pending`、`running`，或 `settling`、`approvalBlocked` 为真；其余是 Done。
- 详情用 SDK 的 conversation reader，由页面持有：回到列表时保留，再打开同一个实例就沿用已加载的内容和阅读位置，只在第一次打开、或主会话入口行明确要求定位时按锚点定位；实例离开快照（被关闭）时释放。服务端每个客户端只保留一个子代理订阅；Subagents 页是唯一持有阅读器的地方，右侧栏也只渲染当前 Tab，所以同一时刻最多一个订阅。
- 从顶栏打开右侧栏时，焦点移到选中的 Tab 或启动器第一格；从会话里的入口打开某一页时不抢焦点。
- 在 SDK 能按 `subagentId` 直接打开之前（improve-2 B4），打开时先取一次执行记录再交给 reader：入口行给了 `executionId` 就用它，否则用实例的 `latestExecutionId`。
- 停止调用 `stopSubagent`，带上实例当前的 `currentExecutionId`。错误码 `SUBAGENT_SNAPSHOT_CHANGED`（HTTP 409）当成“已提交，结果不确定”，刷新列表后以列表为准；其他 409（比如跨会话）照常报错。

### FilesPage

- 输入：`api`（`SessionFilesApi`，由 runtime 提供）、`client`（只用来订阅事件）、`rootSessionId`、当前 Tab 的 `selectedPath` 和 `onSelect`。Tab 状态是 `{ path? }`，跟会话走（`sessionScoped`），切换主会话时回到列表。
- `api.list` 和 `api.read` 只传根会话 ID，绑定（`runtimeEpoch`、`bindingGeneration`）由 `BrowserDaemonClient` 注入，和 `listSubagentInstances` 一样。读文件用 `DaemonHttpClient.send` 取原始响应：`image/*` 转成 object URL，其他按文本处理。object URL 在离开预览或重新读取时释放。
- 列表由 `useSessionFiles` 持有：刷新失败时保留上一次的列表，并在上方显示原因和 Retry。预览在列表更新、文件的大小或修改时间变了时重新读取；列表已加载却没有这个文件时，显示“已不在”。
- 从预览返回时，焦点回到对应的行；打开预览时焦点在文件名标题上。
- 只读：不提供改名、删除或在编辑器中打开。复制只给文本，下载用浏览器自带的下载流程（daemon 接口需要 bearer token，不能直接给链接）。

## 4. 组件与模式

以下是“模式”，由多个组件组合实现，不做成一个大组件：

- **草稿首发**：`DraftHero` + `WorkspacePicker` + `Composer`，由 `SessionScreen` 组合。
- **侧栏搜索切换**：`Sidebar` 根据搜索框是否有内容，在会话树和 `SidebarSearch` 之间切换。
- **撤销提示**：不做。服务端没有取消归档的接口；归档后行直接消失，不另外提示（D16）。
- **列表加编辑子页**：`ModelsSection` + `ModelEditor` 由设置弹窗按内存里的状态切换，不进 URL；编辑子页返回所属列表，× 或 Esc 关闭整个弹窗。
- **思考开关与强度**：`ModelEditor` 用 `model-form.ts` 的 `reasoningControlState(view, saved, draft)` 决定显示 Thinking 开关（`ohb-switch`，`role="switch"`）还是 Reasoning Effort 下拉，草稿是 `{ enabled, effort }`。保存时发送完整的 `entry.reasoning`：关闭时是 `{ enabled: false, effort }`；打开时如果档位已经失效就丢掉。`SubagentModelRow` 用同一个函数，按相同规则显示 Thinking 开关和 Reasoning Effort（[子代理思考配置](../../problem-lists/2026-12-10-subagent-reasoning-config/README.md) D1、D5）：没有单独设置时显示模型条目的值；拨动开关保存完整的 `{ enabled, effort }`，binary 模型只存 `{ enabled }`，失效档位退回能力默认（`subagentThinking`）；选「Model default」或 `Use model default` 清除子代理的 `reasoning`，回到跟随模型条目。
- **只读列表与详情**：`McpSection` + `McpDetails`，详情原地展开，展开状态留在组件内，不新增编辑路由。
