# 0. 讨论记录与已确认要点

> 2026-11-27 完成逐项讨论与独立架构评审（含 Pi `magpie/auto/claude-opus-5-5` `high` 审视），以下结论均已获用户确认，作为 [02 优化方案](02-optimization-plan-and-change-scope.md)、[后端模块设计](../../../ohbaby-server/dual-workspace-files/README.md) 与 [前端设计](../../../ohbaby-web/2026-11-27-dual-workspace-files/README.md) 的唯一决策依据。

## 0.1 改造动机与目标

`ohbaby-agent` 已经具备用户工作区（`Workspace`）和会话存储目录（`~/.ohbaby/sessions/<ownerId>/`），但当前存在三处断层：

1. **无工作区会话文件混杂**：所有新建的无工作区（`No workspace`）会话共用 `~/.ohbaby/workspace/default/` 作为执行目录，不同会话的文件会互相覆盖、分不清归属，且删除会话不会清理。
2. **前后端看不到用户工作区**：服务端仅有平铺读取 `scratch/` 的会话文件接口，前端右侧栏 `Files` 页无法浏览项目目录树，也没有实时本地文件刷新能力。
3. **双区协作边界在提示词中不够明确**：系统提示词尚未把“正式交付物放 `Workspace`、一次性脚本与主子代理交接产物放 `scratch/`、避免子代理乱写报告”讲透，也未在无工作区场景下合并重复路径提醒。

## 0.2 逐项确认的 6 项核心决策

| 编号 | 议题 | 已确认结论 |
|---|---|---|
| D1 | **前置问题：无工作区会话文件隔离** | 拆开**路由身份**与**执行目录**（方案 A）：数据库中 `workingDirectory`、`x-ohbaby-directory` 与 `InstanceStore` 的 `scopeKey` 保持 `~/.ohbaby/workspace/default` 不变（零实例爆炸、不破坏权限与工作区列表）；实际执行目录区分纯推导 `resolveExecutionDirectory()` 与安全准备 `prepareExecutionDirectory()`（在 `SandboxManager.createContext()` 与 PTY 启动**之前**校验并创建），无工作区会话不误读历史 `default/` 项目配置（仅读全局配置）。老无工作区会话不做数据库迁移，统一生效；永久删除会话时弹窗先鉴权并校验原始归档根 ID，明示“统计时包含 N 个会话文件”；`scratch/` 补齐内部探测与 Bash/PTY 真实 `git` 的 Git 向上查找边界保护（`GIT_CEILING_DIRECTORIES`）。 |
| D2 | **右侧栏 `Files` 面板布局** | 对齐 Codex App 与 Claude Desktop App 参考截图：`Files` Tab 内部采用**左预览区 + 右侧 VSCode/Cursor 风格文件树**双栏布局；将新用户默认宽度提高至 `600 px`（最大 `960 px`，不做按 Tab 自动改宽污染偏好），桌面端默认给足双栏空间，基于 `ResizeObserver` 实测宽度 `< 560 px` 时降级单栏。一个 `Files` Tab 一次只预览一个文件，多文件对照通过右侧栏顶部 `+` 多开 `Files` Tab，不做 Tab 套 Tab；展开状态、工作区快照与窄栏视图存入 `FilesTabState` 并在 `AppController` 共享目录缓存。文件树顶部放简洁二选一切换开关 `[ Workspace \| Session ]`，并带一键折叠全部文件夹图标，默认隐藏 `.git` 与 `.DS_Store`。 |
| D3 | **文件操作边界（纯只读查看 + 安全预览 + 外部打开）** | **不做在线编辑、不做重命名、不做删除**，将写风险归零。能力聚焦为：懒加载树浏览、文件预览（Markdown / 代码纯文本，本期不引第三方语法高亮库 / 仅限魔数识别的栅格图 PNG·JPEG·GIF·WebP，**SVG 与 HTML 强制走文本预览** / 二进制兜底）、工作区 Markdown 拦截相对链接转内部打开并禁用远程/相对图片加载、复制（相对路径 / 绝对路径 / 文件内容）、认证 `fetch` 下载（上限 `200 MiB`，超限引导 `Show in Finder / Explorer`，绝不把 Bearer 放进 URL）、`Open in`（自动探测本机实际可启动的 VS Code / Cursor 原生可执行文件，支持 macOS 与 Windows，未安装不显示）、`Show in Finder` / `Show in Explorer`（Linux 兜底打开所在目录）。右键菜单对齐现有 `Menu.tsx` 采用分组分割线的一级拍平菜单（补 `Shift+F10` 与悬停 `⋯` 按钮）。`Session` 视图只展示 `scratch/`，不暴露 `subagents/` 与 `tool-results/`。 |
| D4 | **本地文件实时刷新与“移出工作区”边界** | **取消手动刷新按钮**，采用行业共识的实时刷新方案：后端用 Node 原生 `fs.watch(dir, { recursive: false })` 仅监听“当前激活可见 `Files` Tab 的已展开目录 + 预览文件父目录”，做 150–250 ms 合并防抖、realpath 去重、引用计数与目录身份复验，挂 `'error'` 兜底，经现有 `/v1/events` SSE 顶层 `files.changed` 推送，并在 SSE Hub“最后连接真正过期”时回收；`PUT /watch` 不创建缺失的 `scratch/` 目录，前端配合 `run.updated`、终端创建、SSE 重连/`clientId` 切换与窗口聚焦自动刷新兜底。当会话 `workspaceDirectory` 为空（含“从项目移出”的会话）时，右侧 `Files` 面板一律隐藏 `Workspace` 切换，仅展示 `Session (scratch/)`；Move/Remove 变更工作区时自动清空旧 `Workspace` 预览与展开状态。 |
| D5 | **提示词与 `<system-reminder>` 双区分工** | 静态系统提示词（`primary/base.md`、`subagents/base.md`）明确双区职责、`/tmp` 替代为 `scratch/`、防子代理乱写报告与并发撞名护栏，并拆出 `subagents/base.md` 末尾错位的 `# Background shell work`；`plan mode` 下允许在约定位置或 `scratch/` 写规划文档/分析笔记，但严禁借 `scratch/` 执行实施步骤或写实现代码，且主代理派单需透传 plan/只读限制；项目工具链迫使临时文件建在工作区时留务实活口，用完只删自己建的文件、绝不碰原有文件。动态 `<system-reminder>`（`environment.ts`）不新增 `Workspace: none bound` 行，只调整 `Session scratch directory:`（双区保持纯路径、无工作区合并为 `same as current working directory (no workspace bound)`、不可用为 `unavailable`），`cwd === scratch` 由上游经 `lifecycle → context-manager` 显式透传 `scratchIsWorkingDirectory` 并复用 `canonicalizeResourcePath` 兜底、禁止简单字符串比对。严格保证静态提示词不含动态路径/状态以保障多轮前缀可复用与高 Prompt Cache 命中率。**本期不新增 `OHBABY_SESSION_SCRATCH` 环境变量**。 |
| D6 | **分阶段节奏、文档落点与范围控制** | 在同一轮 `improve-1/` 内分 **Stage 1–4** 顺序实施（Stage 2 的文件接口与 Stage 3 的 Web 文件页一起合入、随同一版本发布），把右键菜单中的 **`Attach as context (@)` 排在 Stage 4 收尾**（`Workspace` 用相对路径、`Session` 一律用绝对路径、POSIX `/`、含空格或特殊字符用反引号包裹）。文档分为三套并双向互链：`problem-lists/2026-11-27-dual-workspace-files/improve-1/`（总纲）、`docs/ohbaby-server/dual-workspace-files/`（后端 `plan-module-design`）、`docs/ohbaby-web/2026-11-27-dual-workspace-files/`（前端 `plan-frontend-design` 精简模式）。`02` 文档**不写**“关键改动清单”。 |

## 0.3 本轮明确不做（Out of Scope）

以下事项明确排除在 `improve-1` 之外，仅在架构上预留必要边界，不提前实现：

1. **文件编辑、重命名、删除与回收站**：本轮文件树保持严格只读，不提供任何写盘操作。
2. **`Ask in side chat` 右键菜单项**：待后续议题接入 side chat 联动。
3. **`Cmd+K` 全局文件搜索**：搜索功能未来复用现有全局搜索框（`SearchDialog`），本轮只预留统一文件引用 `FileRef = { sessionId, root, path }` 与前端 `openFile(ref)` 入口，不实现文件索引或搜索接口。
4. **`OHBABY_SESSION_SCRATCH` 环境变量**：用户明确本轮不做。
5. **`InstanceStore` 闲置实例淘汰（LRU / Idle Eviction）**：独立运维优化，与本轮无工作区隔离解耦，不在本轮实施。
6. **在 `Files` 面板暴露 `subagents/` 或 `tool-results/`**：继续保持由对话消息链接按需打开，不进入侧栏文件树。

## 0.4 独立评审采纳摘要（Pi 评审）

在定案前通过 Pi（`magpie/auto/claude-opus-5-5`，`high`，会话 `dual-workspace-files-20261127`）完成了只读代码核查，采纳了以下关键工程意见：

- 指出 `x-ohbaby-directory`、`InstanceStore` `scopeKey` 与 `session.workingDirectory` 三者强绑定，直接把 `workingDirectory` 改为 `scratch/` 会引发实例爆炸、工作区列表污染与权限校验失败；因此落地采用“路由身份不变 + 推导 `executionDirectory`”。
- 指出 `fs.watch` 必须**只监听目录不监听单文件**（预览文件改监听其父目录），彻底规避原子保存（temp + rename）导致的 Linux `inotify` 失效，且必须注册 `'error'` 处理函数防 daemon 崩溃。
- 指出工作区目录里软链接非常常见（如 `pnpm` 的 `node_modules`），不能照搬 `scratch/` 逐段拒绝所有软链接的策略，应允许列出但禁止跟随逃逸出根目录。
- 提醒核实子代理嵌套与全部 run `directory` 入口（主代理、子代理、side chat、手动/自动压缩、`getContextUsage`、终端创建），主代理已通过代码勘测全部核实并纳入 [01 现状分析](01-problem-analysis-and-current-state.md)。

在提示词精修阶段，通过三模型 Pi 协作（`magpie/auto/claude-opus-5-5` `medium`、`magpie/auto/gemini-4-neon` `high`、`magpie/codex/gpt-6.2-astra` `high`）并一手核验 `kimi-code`、`ZCode`、`claude-code` 源码后，补充采纳了以下结论：

- 删去旧版提示词中诱导乱写文件的 `and reports` 措辞，并将 `subagents/base.md` 末尾混排的两条 Bash 后台任务说明拆为独立 `# Background shell work`。
- 吸收 `claude-code`“临时文件用 `scratch` 不用 `/tmp`”（规避非受信根目录权限弹窗）、`ZCode`“写明主代理读文本回复而非报告文件 + 允许工具输入文件 + 绝对路径回报”以及 `kimi-code`“只删自己创建的临时文件、绝不碰原有文件”。
- 发现 `mode.ts` 仅发给主代理（`audience: "primary"`）且权限层不按 `plan` 模式硬拦写入，因此在主代理 `Delegating to subagents` 补一句透传 plan/只读与 scratch 命名约定，并明确 `plan mode` 允许写规划文档/分析笔记但严禁借 `scratch/` 执行实施步骤。
- 发现 `cwd`（`path.resolve`）与 `scratch`（`fs.realpath`）路径规范化口径不一致，锁定由上游 `resolveExecutionDirectory()` 透传 `scratchIsWorkingDirectory` 布尔标记、并在 `environment.ts` 中复用 `canonicalizeResourcePath` 兜底；同时保持双区 `environment` 输出和静态提示词零动态变量，持续保障 Prompt Cache 高命中率。

在全套设计文档定稿前，通过第二轮双模型对抗评审（Pi `magpie/auto/claude-opus-5-5` `high` 审前端 + `magpie/codex/gpt-6.2-astra` `high` 审后端）并对照真实源码逐行核验，补齐了以下高危实施陷阱：

- **Stage 1 首次准备顺序与运行链**：`SandboxManager.createContext()` 会先对 `cwd` 执行 `stat` 再调 `initialTrustedRoots`，因此必须拆出 `prepareExecutionDirectory()` 在 sandbox 与 PTY 启动前安全校验并创建 `scratch/`；同时封堵 `AgentService`/`runner.ts`/子代理恢复旧 `workdir`/历史 `default/` 项目配置加载与 `GIT_CEILING_DIRECTORIES` 漏口。
- **Stage 2 安全与生命周期收口**：`PathGuard` 统一交付已验证打开的 `FileHandle` 防 TOCTOU；按预览/下载/watch/open 区分绑定复验时点并覆盖双实例 `current`/`pending` 可见性；watcher 清理改挂 SSE Hub“最后连接彻底过期”而非 `onClientDisconnected`；Windows 仅接受可启动 `.exe` 并复用 `terminals.ts` 回环门禁；Stage 2 的文件接口与 Stage 3 的 Web 文件页联合验收后合入。
- **Stage 3/4 前端状态、预览安全与引用**：`SidePanel` 仅挂载当前激活 Tab 且收起即卸载，故将 `expandedByRoot`/`workspaceDirectory`/`narrowView` 存入 `FilesTabState`、目录缓存与 `FileWatchCoordinator` 提至 `AppController` 并仅监听当前激活可见 `Files` Tab；认证下载改为 `fetch → Blob`（200 MiB 上限）；SVG/HTML 强制走文本预览、工作区 Markdown 拦截相对链接并禁外部/相对图片；右键菜单对齐 `Menu.tsx` 一级分组拍平；Stage 4 `Session` 引用一律绝对路径且空格用反引号包裹，经 `AppController.attachToComposer()` 跨区插入。

## 0.5 后端逐项复核

1. **已确认：新建无工作区会话的默认目录。** 同一会话的 Agent 和新终端都从该会话的 `scratch/` 启动。不同会话可以各自保存同名文件，后台共用一个 `default` 实例。见 [T-S1-01](04-test-and-acceptance.md)。
2. **已确认：配置跟随会话明确绑定的项目。** 无工作区会话从启动到刷新都只加载全局配置，绑定项目后才加载该项目的指令、技能、代理和 MCP 工具。会话移出项目后，即使下一轮仍从原目录执行，也只加载全局配置。同一后台分别保留全局配置和叠加项目配置的结果。每轮按绑定选用，移出后调用同名工具也应得到全局版本。见 [T-S1-08](04-test-and-acceptance.md)。
3. **已确认：会话搬到新工作区时，正在执行的回合留在原目录。** 从 A 移到 B，或在菜单里选已有工作区 C，搬家成功后，文件面板的 Workspace 和新开的终端立即使用所选工作区的目录。正在执行的主代理留在 A。此时在聊天里点「批准」，批准的是 A 正在等待的请求；点「停止」，停止的是 A 正在执行的任务。下一轮从目标目录开始。派给子代理的工作沿用发起它的那一轮的目录。即使刷新、从侧栏重开或用新标签页进入，也要接回 A 的活跃回合。文件请求按每次搬家生成的文件代次校验，A→B→A 也能认出第一次 A 的迟到结果。见 [T-S1-03、T-S2-07 和 T-S2-08](04-test-and-acceptance.md)。
4. **已确认：监听失灵时照常浏览，恢复后自动补读。** 打开文件、展开目录或切回窗口时直接读取。当前监听恢复后，自动再读一次可见面板中已展开的目录和当前预览，补上中间可能漏掉的修改。系统监听暂时失败时继续保留订阅，有限重试；过期的监听清单只重提清单。见 [T-S2-03 和 T-S2-04](04-test-and-acceptance.md)。
5. **已确认：命令安装版升级后，旧网页刷新到新版。** 当前 CLI 安装包用于 TUI 和 Web。后端与 Web 文件接口随同一版本发布，服务端维护一套列表与预览格式。后台升级重启后，旧网页沿用已有的刷新和草稿保护流程。以后做 Electron 时也让界面和后台版本配套，具体更新方式留到桌面端设计时确定。见 [T-S2-06](04-test-and-acceptance.md)。
