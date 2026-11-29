# 08-test-acceptance（前端测试与验收标准）

> 前置文档：[03-ui-layout-style.md](03-ui-layout-style.md)、[04-interaction-states.md](04-interaction-states.md)、[06-data-api-state.md](06-data-api-state.md) ｜ 关联总验收：[04-test-and-acceptance.md](../../problem-lists/2026-11-27-dual-workspace-files/improve-1/04-test-and-acceptance.md)

## 1. 自动化测试场景（Vitest + Testing Library）

遵循 `apps/ohbaby-web` 既有 Vitest 约定，覆盖行为与状态流转而非脆弱样式细节：

| ID | 模块 / 组件 | 验证场景 | 预期结果 |
|---|---|---|---|
| F-01 | `FilesPage` / `FileTree` | 绑定项目的会话打开 `Files` 页 | 树顶根目录下拉显示项目名，默认加载项目根目录（单层懒加载、隐藏 `.git`/`.DS_Store`）；点子目录才请求对应 `dir`；下拉选 `Session files` 后换成会话文件；没有项目的会话只显示 `Session files` 标题 |
| F-02 | `FilesPage` / Move & Remove 切换 | 无工作区、“移出工作区”与 Move 提交（含 `A→B` 未开新回合、A/B 同名、`A→B→A` 迟到请求） | 无工作区/移出时只显示 `Session files` 标题，仅请求 `root=session`；Move/Remove 后按新文件代次清除旧工作区预览、展开集合和 Blob。把第一次访问 A 的预览、404、图片或下载和变更事件分别延迟到第二次回到 A，均不更新面板或触发保存；旧外部打开请求不自动重放 |
| F-03 | `AppController` + `SidePanel` + `FilesPage` | `+` 多开两个 `Files` Tab、切去 `Terminal` 及收起侧栏再恢复 | Tab A 与 Tab B 各自保留 `root`、`workspaceDirectory`、`preview`、`expandedByRoot`、`narrowView`；切回后台 `Files` Tab 可先展示缓存并立即读取，监听恢复后再补读一次；切根会话时各自重置 |
| F-04 | `FilesPage` 响应式布局 | `ResizeObserver` 实测宽栏（`>= 560 px`）vs 窄栏（`< 560 px`） | 新用户默认宽 600 px（max 960 px，不按 Tab 自动改宽污染偏好）；宽栏双栏且焦点不抢树；窄栏自动单栏并由 `narrowView` 记住树/预览视图，拉回宽栏无损恢复 |
| F-05 | `FilePreview` 安全与零闪烁 | Markdown（相对链接/外链/远程图）、代码文本、SVG/HTML、魔数栅格图、二进制、超大文件、越界软链接、已删除文件、同大小同 mtime 原子替换 | 相对链接转 `openFile(ref)`、外链 `noopener`、远程 `<img>` 不自动加载，相对图片经宿主读取；SVG/HTML 走纯文本源码；切换文件 `abort` 旧请求；父目录命中直接重读预览（404 判删），文本保留旧内容、图片等新 Blob 到再替换并释放旧 URL |
| F-06 | `AppController` 级 `FileWatchCoordinator` | 仅监听激活可见 Tab、监听延迟或失败时照常读取、恢复时补读、`client`/`clientId` 切换、SSE 重连/`resync-required`、`skippedMissing`（含终端创建）、`rejected` 条目处理、超 64 截断与 `409 SESSION_SCOPE_CHANGED` | 仅同步激活可见 Tab（带正安全整数 `revision`）；切离/收起侧栏发空集；首次展开、`client` 切换、重连或 `resync-required` 均可立即读取；仅在监听就绪前保存一次，确认恢复后的补读取得这次修改，即使先发读取迟到仍显示新版；`skippedMissing` 在 `run.updated`/终端创建/窗口聚焦武装，`rejected` 按条目处理；`SESSION_SCOPE_CHANGED` 刷新绑定不误走 `WORKSPACE_NOT_BOUND`；无手动刷新按钮 |
| F-07 | 右键菜单、键盘与下载 | 右键/`Shift+F10`，行尾没有悬停 `⋯`；`Copy` 三项（绝对路径、相对路径、文件名，含 Windows 路径）；认证 `fetch` 下载（体完整且绑定有效才保存，含 `413 DOWNLOAD_TOO_LARGE`）；`Open in` 按 `open-targets` 动态显示（`revealLabel === null` 隐藏文件管理器、只装 Cursor 只显示 Cursor、`403 EXTERNAL_OPEN_LOOPBACK_ONLY` 时整组隐藏且之后不再请求，其他失败时隐藏、下次打开菜单再请求）；外部打开返回 `OPEN_TARGET_UNAVAILABLE`（如编辑器刚被卸载） | 菜单只有 `Open in` 和 `Copy` 两组二级；复制内容正确，成功不提示，失败走 Notice；外部打开失败时 Notice 提示并重新拉取 `open-targets`；下载超 200 MiB 给对应提示；没有编辑、改名、删除、`Attach as context`、`Ask in side chat`；树支持方向键/`Home`/`End`/`Enter`，宽栏下不抢焦点；二级菜单悬停和方向键都能进出，`Esc` 先回上一级 |
| F-08 | `openFile(ref)` 预留动作 | 外部调用 `openFile({ sessionId, root, path })`（含非当前会话边界） | 非当前会话直接忽略；当前会话自动打开/复用 `Files` Tab、切换至对应 `root`、合并保留既有 `expandedByRoot` 展开祖先目录并加载预览 |
| F-09 | 代码高亮 | 打开 `.ts`、`.md`（源码视图）、`.svg`、未知扩展名、超过 256 KB 或 5000 行的文本；切换亮暗主题 | 认识的语言有高亮，未知扩展名和超限文件显示纯文本；高亮库只在第一次打开代码时加载；先出纯文本再上色且行高不变；复制不带行号；主题跟着应用亮暗切换 |
| F-10 | 永久删除归档会话弹窗（Stage 1） | `GET /v1/sessions/:sessionId/archive-impact` 加载中、0 文件、有文件、失败兜底 | 加载中平滑展示；0 文件不提文件；有文件展示“统计时包含 N 个会话文件”；接口失败退回通用提示不阻断正常操作 |
| F-11 | 文件请求与聊天控制 | A、B 放置同名但内容不同的文件。A 的任务等待批准时从另一网页移到 B，先保持 B 的文件不变，等原网页切到 B 后打开同名文件，再从外部保存一次，并在原网页新开终端 | 原网页经 A 的 SSE 收到文件上下文变更提示，主动读取 B 的目录并重订监听，无须再点一次。随后打开 B 的文件，保存时从同一条 A 的 SSE 收到变化通知，预览显示 B 的新版，新终端的 `pwd` 为 B；聊天仍能批准 A。另起一轮走同样步骤，批准卡顶部的 `Stop run` 能终止 A 的任务，不必先拒绝批准。 |
| F-12 | 恢复会话 | 保持 A 的回合等待批准，移到 B 后分别刷新网页、在新标签页打开、从侧栏重新进入；再覆盖查到 A 后回合刚结束，以及 A 暂时不可达 | 三个入口都能读 B 并接回 A 的输出与批准；用独立回合验证停止 A。回合刚结束时重查一次，确认无活跃回合后接 B。A 不可达但仍有活跃回合时提示重连，未向 B 发批准或停止。 |
| F-13 | 监听恢复与冲突 | 向当前监听提交过期或同号异内容的清单；另模拟旧文件代次、真正的会话绑定变化和底层监听临时失败 | `WATCH_REVISION_CONFLICT` 只按 `lastRevision` 提高修订号并重提当前清单；`FILE_SCOPE_CHANGED` 仅刷新 Files；`SESSION_SCOPE_CHANGED` 才走会话绑定恢复。持有订阅时仅在断档中保存一次，监听恢复后预览自动取得新版；退避用尽后切回窗口并检查新修订号，恢复后读到断档中的修改。先移除最后一项订阅再恢复时，页面不收到旧变更。 |
| F-14 | 空状态与错误位置 | 会话文件为空（`scratch/` 未建）、项目根为空、展开空子目录、没权限的目录和文件、断网读目录和预览、静默重读时断网、项目文件夹被删（实例已加载，以及 daemon 重启后）、展开过的子目录被删、预览中的文件先删后写、原子保存期间读到 `PATH_OUTSIDE_ROOT`、根外和已断开的软链接、目录超过 2000 项、展开超过 64 个目录、断线、复制被浏览器拒绝 | 文案和位置按 04 §2 和 §3 第 3 条：空子目录下不显示任何行；没权限不给 `Retry`，断网给；项目文件夹被删时有 `Retry` 和 `Show session files`；先删后写时预览自动恢复；静默重读失败时旧内容留在屏上；子目录被删时节点消失且无提示；原子保存不会被当成“指向根外”；软链接说明卡不发请求；截断提示里的文件管理器名字按平台显示；超过 64 个目录和断线时 Files 页没有任何额外提示；预览顶部复制失败时按钮显示 `Copy failed`；项目文件夹恢复后点 `Retry` 能读回项目 |

### 1.1 用例对应

| 用例 | 任务 | 测试 |
|---|---|---|
| UC-FILES-01 浏览两类文件 | T-01 | F-01、F-02、F-03、F-04、F-14 |
| UC-FILES-02 预览文件 | T-02 | F-04、F-05、F-08、F-09、F-14 |
| UC-FILES-03 自动更新 | T-03 | F-06、F-11、F-12、F-13、F-14 |
| UC-FILES-04 右键菜单 | T-04 | F-07 |
| 永久删除归档会话弹窗（Stage 1 联动，不属于本期用例） | — | F-10 |

## 2. 真实浏览器走查与视觉方向验收清单

在实施完成后（验收模式），启动本地 daemon 与 `ohbaby-web`，分别在 **桌面宽屏（≥ 1440 px）**、**窄栏（Files 页 < 560 px）** 与 **窄屏（视口 < 1024 px，覆盖层内按 Files 页宽度分栏）** 截图核对：

1. **结构对齐（对照 `03` 线框）**：
   - 桌面端打开 `Files` Tab 呈“左预览 + 右文件树”双栏，右侧树风格紧凑接近 VSCode / Cursor（默认隐藏 `.git`/`.DS_Store`），主聊天区宽度不低于 `400 px`；
   - 树顶根目录下拉清楚（文件夹图标 + 名字 + 箭头，不是胶囊按钮），没有项目时只显示 `Session files` 标题；Move/Remove 后旧项目的预览被清掉；
   - 代码预览有语法高亮，长行换行、行号对齐（亮色主题；暗色延后，见 03 §3.1）；
   - 树顶有一键折叠全部文件夹按钮，全界面无手动刷新按钮。
2. **实时无感刷新与重连收敛实测**：
   - 在本机终端或外部编辑器修改工作区文件和 `scratch/` 文件（含原子覆盖保存），观察 500 ms 内前端文件树与正在预览的内容自动更新（文本与图片均零闪烁），树滚动位置与展开状态不跳动；
   - 切到 `Terminal` 再切回 `Files` 验证展开态保留与后台校验；模拟断线期间改文件重连后验证收敛。
3. **安全预览、复制、下载与外部打开实测**：
   - 在工作区打开含相对链接与外部图片的 `README.md` 以及 `.svg` 文件，确认相对链接在右侧栏内跳转、外部图片未加载、`.svg` 以源码显示；
   - 右键/`Shift+F10` 测试 `Copy` 三项、预览顶部下载（含 > 200 MiB 提示）、`Open in` 里的 Finder / Explorer、VS Code / Cursor。
4. **亮色主题与无障碍**（暗色延后，见 03 §3.1）：
   - 检查文字对比度、选中高亮、1 px 分隔线与二级菜单浮层清晰度；验证宽栏方向键连续逛文件树不被预览抢焦点，窄栏从预览点 `Back to files` 后焦点落回刚才的文件行，以及 `Esc` 分层关闭顺序。
