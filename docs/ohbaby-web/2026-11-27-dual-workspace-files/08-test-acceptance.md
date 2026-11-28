# 08-test-acceptance（前端测试与验收标准）

> 前置文档：[03-ui-layout-style.md](03-ui-layout-style.md)、[04-interaction-states.md](04-interaction-states.md)、[06-data-api-state.md](06-data-api-state.md) ｜ 关联总验收：[04-test-and-acceptance.md](../../problem-lists/2026-11-27-dual-workspace-files/improve-1/04-test-and-acceptance.md)

## 1. 自动化测试场景（Vitest + Testing Library）

遵循 `apps/ohbaby-web` 既有 Vitest 约定，覆盖行为与状态流转而非脆弱样式细节：

| ID | 模块 / 组件 | 验证场景 | 预期结果 |
|---|---|---|---|
| F-01 | `FilesPage` / `FileTree` | 绑定工作区会话打开 `Files` Tab | 顶部显示 `[ Workspace \| Session ]` 开关，默认加载 `Workspace` 根目录（单层懒加载、隐藏 `.git`/`.DS_Store`）；点击子目录才请求对应 `dir` |
| F-02 | `FilesPage` / Move & Remove 切换 | 无工作区、“移出工作区”与 Move 提交（含 `A→B` 未开新回合、A/B 同名、`A→B→A` 迟到请求） | 无工作区/移出时隐藏开关仅请求 `root=session`；Move/Remove 后按新文件代次清除旧工作区预览、展开集合和 Blob。把第一次访问 A 的预览、404、图片或下载和变更事件分别延迟到第二次回到 A，均不更新面板或触发保存；旧外部打开请求不自动重放 |
| F-03 | `AppController` + `SidePanel` + `FilesPage` | `+` 多开两个 `Files` Tab、切去 `Terminal` 及收起侧栏再恢复 | Tab A 与 Tab B 各自保留 `root`、`workspaceDirectory`、`preview`、`expandedByRoot`、`narrowView`；切回后台 `Files` Tab 可先展示缓存并立即读取，监听恢复后再补读一次；切根会话时各自重置 |
| F-04 | `FilesPage` 响应式布局 | `ResizeObserver` 实测宽栏（`>= 560 px`）vs 窄栏（`< 560 px`） | 新用户默认宽 600 px（max 960 px，不按 Tab 自动改宽污染偏好）；宽栏双栏且焦点不抢树；窄栏自动单栏并由 `narrowView` 记住树/预览视图，拉回宽栏无损恢复 |
| F-05 | `FilePreview` 安全与零闪烁 | Markdown（相对链接/外链/远程图）、代码文本、SVG/HTML、魔数栅格图、二进制、超大文件、越界软链接、已删除文件、同大小同 mtime 原子替换 | 相对链接转 `openFile(ref)`、外链 `noopener`、禁用远程/相对 `<img>`；SVG/HTML 走纯文本源码；切换文件 `abort` 旧请求；父目录命中直接重读预览（404 判删），文本保留旧内容、图片等新 Blob 到再替换并释放旧 URL |
| F-06 | `AppController` 级 `FileWatchCoordinator` | 仅监听激活可见 Tab、监听延迟或失败时照常读取、恢复时补读、`client`/`clientId` 切换、SSE 重连/`resync-required`、`skippedMissing`（含终端创建）、`rejected` 条目处理、超 64 截断与 `409 SESSION_SCOPE_CHANGED` | 仅同步激活可见 Tab（带正安全整数 `revision`）；切离/收起侧栏发空集；首次展开、`client` 切换、重连或 `resync-required` 均可立即读取；仅在监听就绪前保存一次，确认恢复后的补读取得这次修改，即使先发读取迟到仍显示新版；`skippedMissing` 在 `run.updated`/终端创建/窗口聚焦武装，`rejected` 按条目处理；`SESSION_SCOPE_CHANGED` 刷新绑定不误走 `WORKSPACE_NOT_BOUND`；无手动刷新按钮 |
| F-07 | 一级分组右键菜单、键盘与下载 | 右键/`Shift+F10`/行悬停 `⋯`、`Copy` 三项、认证 `fetch` 下载（体完整且绑定有效才保存，含 `413 DOWNLOAD_TOO_LARGE`）、动态 `Open in` 与可空 `revealLabel`（含 `403` 远程拒绝不误清缓存） | 对齐 `Menu.tsx` 一级分组拍平菜单；复制三项写入剪贴板给反馈；下载走认证 `fetch` 且超 200 MiB 按 `revealLabel` 给对应提示；`revealLabel === null` 时隐藏定位项；仅装可执行 Cursor 时只显示 Cursor；绝无编辑/改名/删除或 `Ask in side chat`；树支持方向键/`Home`/`End`/`Enter` 且宽栏不抢焦点 |
| F-08 | `openFile(ref)` 预留动作 | 外部调用 `openFile({ sessionId, root, path })`（含非当前会话边界） | 非当前会话直接忽略；当前会话自动打开/复用 `Files` Tab、切换至对应 `root`、合并保留既有 `expandedByRoot` 展开祖先目录并加载预览 |
| F-09 | `AppController.attachToComposer`（Stage 4） | 从 `Workspace`、`Session`（已绑定/无工作区/移出工作区）及预览头部触发，覆盖空格/中文/反引号/Windows `C:/...`/换行路径、`/skill` 徽章、`retainedSendText`/`disabled`/`queuedEdit` 与 IME 组字期间切会话 | `Workspace` 用相对路径、`Session` 一律用绝对 POSIX 路径，统一编码器用长反引号围栏包裹特殊字符并拒绝/转义换行；返回 `Promise`，保留原草稿与 `/skill` 徽章并补前后空格定位光标；`retainedSendText`/`disabled` 返回 `"composer-busy"` 弹 Toast、`queuedEdit` 插入活跃排队编辑框、IME 组字期间切会话返回 `"cancelled"` |
| F-10 | 永久删除归档会话弹窗（Stage 1） | `GET /v1/sessions/:sessionId/archive-impact` 加载中、0 文件、有文件、失败兜底 | 加载中平滑展示；0 文件不提文件；有文件展示“统计时包含 N 个会话文件”；接口失败退回通用提示不阻断正常操作 |
| F-11 | 文件请求与聊天控制 | A、B 放置同名但内容不同的文件。A 的任务等待批准时从另一网页移到 B，先保持 B 的文件不变，等原网页切到 B 后打开同名文件，再从外部保存一次，并在原网页新开终端 | 原网页经 A 的 SSE 收到文件上下文变更提示，主动读取 B 的目录并重订监听，无须再点一次。随后打开 B 的文件，保存时从同一条 A 的 SSE 收到变化通知，预览显示 B 的新版，新终端的 `pwd` 为 B；聊天仍能批准 A。另起一轮走同样步骤，停止按钮能终止 A 的任务。 |
| F-12 | 恢复会话 | 保持 A 的回合等待批准，移到 B 后分别刷新网页、在新标签页打开、从侧栏重新进入；再覆盖查到 A 后回合刚结束，以及 A 暂时不可达 | 三个入口都能读 B 并接回 A 的输出与批准；用独立回合验证停止 A。回合刚结束时重查一次，确认无活跃回合后接 B。A 不可达但仍有活跃回合时提示重连，未向 B 发批准或停止。 |
| F-13 | 监听恢复与冲突 | 向当前监听提交过期或同号异内容的清单；另模拟旧文件代次、真正的会话绑定变化和底层监听临时失败 | `WATCH_REVISION_CONFLICT` 只按 `lastRevision` 提高修订号并重提当前清单；`FILE_SCOPE_CHANGED` 仅刷新 Files；`SESSION_SCOPE_CHANGED` 才走会话绑定恢复。持有订阅时仅在断档中保存一次，监听恢复后预览自动取得新版；退避用尽后切回窗口并检查新修订号，恢复后读到断档中的修改。先移除最后一项订阅再恢复时，页面不收到旧变更。 |

## 2. 真实浏览器走查与视觉方向验收清单

在实施完成后（验收模式），启动本地 daemon 与 `ohbaby-web`，分别在 **桌面宽屏（≥ 1440 px）** 与 **窄栏/窄屏（< 560 px 与 < 1024 px）** 截图核对：

1. **结构对齐（对照 `03` 线框）**：
   - 桌面端打开 `Files` Tab 呈“左预览 + 右文件树”双栏，右侧树风格紧凑接近 VSCode / Cursor（默认隐藏 `.git`/`.DS_Store`），主聊天区宽度不低于 `400 px`；
   - 顶部 `[ Workspace | Session ]` 切换简洁清晰，无工作区与移出工作区会话下彻底隐藏；Move/Remove 后旧 Workspace 预览被清理；
   - 树顶有一键折叠全部文件夹按钮，全界面无手动刷新按钮。
2. **实时无感刷新与重连收敛实测**：
   - 在本机终端或外部编辑器修改工作区文件和 `scratch/` 文件（含原子覆盖保存），观察 500 ms 内前端文件树与正在预览的内容自动更新（文本与图片均零闪烁），树滚动位置与展开状态不跳动；
   - 切到 `Terminal` 再切回 `Files` 验证展开态保留与后台校验；模拟断线期间改文件重连后验证收敛。
3. **安全预览、复制、下载与外部打开实测**：
   - 在工作区打开含相对链接与外部图片的 `README.md` 以及 `.svg` 文件，确认相对链接在右侧栏内跳转、外部图片未加载、`.svg` 以源码显示；
   - 右键/`Shift+F10`/悬停 `⋯` 测试复制三项、认证下载（含 > 200 MiB 提示）、`Show in Finder / Explorer` 与 `Open in VS Code / Cursor`。
4. **Stage 4 闭环实测**：
   - 在输入框先打一半字（含 `/skill` 徽章），分别从 `Workspace` 与 `Session`（含带空格与中文名文件）触发 `Attach as context (@)`，确认原字未丢失、引用格式无歧义、输入框自动获焦并可继续发送给 agent 读取。
5. **亮/暗主题与无障碍**：
   - 切换亮色与暗色主题检查文字对比度、选中高亮、1 px 分隔线与一级分组菜单浮层清晰度；验证宽栏方向键连续逛文件树不被预览抢焦点，以及 `Esc` 分层关闭顺序。
