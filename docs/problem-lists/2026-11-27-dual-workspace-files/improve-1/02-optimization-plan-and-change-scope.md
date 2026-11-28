# 2. 优化方案与改动面

> 本文档是交给**后续实施会话或开发者**的执行契约，按 `Stage 1` 至 `Stage 4` 在同一轮 `improve-1/` 内分阶段落地。后端详细模块规格见 [docs/ohbaby-server/dual-workspace-files/](../../../ohbaby-server/dual-workspace-files/README.md)，前端详细交互与视觉规格见 [docs/ohbaby-web/2026-11-27-dual-workspace-files/](../../../ohbaby-web/2026-11-27-dual-workspace-files/README.md)。

## 2.1 方案总览

本方案分两条主线、四个纵切阶段推进：先解决无工作区会话共享 `default/` 的前置隔离问题并完善双区提示词（Stage 1），再构建按目录懒加载、非递归实时监听与外部打开的后端双区文件模块（Stage 2），随后升级前端右侧栏为 Codex / Claude App 风格的左预览 + 右文件树双栏面板（Stage 3），最后以右键/预览区的 `Attach as context (@)` 收尾闭环（Stage 4）。

```mermaid
flowchart LR
  subgraph Web["apps/ohbaby-web（Stage 3 & 4）"]
    FilesTab["Files Tab：左预览 + 右 VSCode 风格树"]
    Switcher["顶部切换：Workspace | Session"]
    Composer["聊天输入框：Attach as context (@)"]
  end

  subgraph Server["packages/ohbaby-server（Stage 2）"]
    FileAPI["双区文件服务：懒加载 / 读取 / 外部打开"]
    WatchMgr["非递归 fs.watch 管理器（去重 + 引用计数）"]
    SSE["现有 /v1/events SSE Hub"]
  end

  subgraph Agent["packages/ohbaby-agent（Stage 1）"]
    ExecDir["resolveExecutionDirectory（路由身份与执行目录解耦）"]
    Prompt["双区系统提示词 + 合并版 environment reminder"]
  end

  FilesTab -->|"{ sessionId, root, path }"| FileAPI
  FilesTab -->|"watch 展开目录 + 预览父目录"| WatchMgr
  WatchMgr -->|"防抖 150-250ms 失效事件"| SSE
  SSE -->|"目录重拉 / 预览无感刷新"| FilesTab
  FilesTab -->|"Stage 4 追加引用"| Composer
  FileAPI -->|"workspaceDirectory / scratch"| ExecDir
```

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 无工作区文件隔离 | 路由身份保留 `default`，执行目录纯推导至 `sessions/<ownerId>/scratch/` | 复用单 `InstanceStore` 实例，零 MCP 爆炸，不破权限与工作区列表，移入正式项目时历史文件自动留在 `Session` | 直接把 `workingDirectory` 改成 `scratch/`；或新建 `sessions/<id>/workspace/`；或给 `InstanceStore` 加淘汰 | 需在 6–7 个 run/压缩/终端入口区分 `projectRoot` 与 `executionDirectory` |
| 老无工作区会话兼容 | 不改数据库表，规则统一生效 | 零 schema 迁移，老会话立即享受隔离；旧文件留在 `default/` 可按正常外目录授权读取 | 新增 DB 字段标记老会话 | 老会话若要继续访问 `default/` 旧文件需一次常规授权 |
| 文件列表加载方式 | 统一按目录懒加载（`?root=&dir=`） | 真实代码库含数万文件，平铺列表会直接卡死前后端 | 沿用现有全量递归平铺列表 | 需改造现有 `listSessionFiles` 接口与前端树状态 |
| 实时文件监听方案 | Node 原生 `fs.watch(dir, { recursive: false })` 仅监听展开目录 + 预览文件父目录，走现有 SSE | 零新依赖，避免 `.git`/`node_modules` 与 Linux `inotify` 爆炸；监听父目录规避原子保存断链 | 全盘递归监听；引入 `chokidar` / `@parcel/watcher`；保留手动刷新按钮 | 未展开的深层目录不实时推事件（展开时按需拉取，切回窗口兜底刷新） |
| 文件树操作边界 | 纯只读（浏览、预览、复制、下载、外部打开、`Attach as context`） | 零写盘/误删/回收站跨平台风险，与主流参考产品一致 | 本轮同时做删除、重命名或在线编辑 | 用户需删改文件时通过 `Open in` / `Show in Finder` 在外部完成 |
| 外部编辑器展示策略 | 后端探测本机已安装应用（VS Code / Cursor，支持 macOS & Windows），未安装不显示 | 菜单干净无失效项，且启动逻辑收敛在后端白名单防命令注入 | 硬编码全部编辑器选项；或由前端猜协议拉起 | 需在服务端维护跨平台探测与启动适配 |
| 前端布局与多文件 | 单 `Files` Tab 内左预览 + 右树；单 Tab 单预览，多文件用 `+` 多开 Tab | 对齐 Codex / Claude App 截图，不搞 Tab 套 Tab；极窄时自适应单栏 | Tab 内再嵌一层文件小 Tab；或永远强制 420 px 挤双栏 | 默认宽度略宽于现有 420 px，需放宽最大宽度上限 |

## 2.3 分阶段实施（同一 `improve-1/` 内分 4 个 Stage）

### Stage 1：前置底座（无工作区隔离）与双区提示词

- **目标**：彻底解决无工作区会话共用 `default/` 互踩文件的问题，并把双区分工在系统提示词与 `<system-reminder>` 中落到位。
- **统一运行态矩阵（全 Stage 共用单一事实表）**：

| 会话运行态 | 路由身份 / 队列与权限 Scope | 当前 / 下回合 `cwd` | 终端 `cwd` | 项目级 `AGENTS.md` / 配置 | `Files` 可见根 | Stage 4 `@` 格式 |
|---|---|---|---|---|---|---|
| 新建无工作区（`workspaceDirectory == null` 且目标为 `default`） | `~/.ohbaby/workspace/default` | `~/.ohbaby/sessions/<ownerId>/scratch/` | 同 `scratch/` | **仅全局**（显式声明无项目配置，禁 `?? directory` 回填） | 仅 `Session` | `Session` 一律绝对路径（含空格反引号包裹） |
| 正常已绑定工作区 | `workspaceDirectory` | `workspaceDirectory` | `workspaceDirectory` | 全局 + 该项目 | `Workspace` + `Session` | `Workspace` 相对路径；`Session` 绝对路径 |
| 从项目移出且原目录有效 | 原 `workingDirectory` | 原 `workingDirectory` | 原 `workingDirectory` | **仅全局** | 仅 `Session` | `Session` 绝对路径 |
| 移出后原目录失效回落 | `~/.ohbaby/workspace/default` | `sessions/<ownerId>/scratch/` | 同 `scratch/` | **仅全局** | 仅 `Session` | `Session` 绝对路径 |
| `Move to workspace` 待生效（`pending`） | 队列与权限按 `current`/`pending` 双可见契约平滑交接 | 活跃回合及其派出的子任务在 A 做完，新回合及其派出的子任务使用目标目录（B 或所选已有工作区 C） | 搬家成功后新开的终端从目标目录启动 | 下回合切目标项目 | **Move 事务提交后，Workspace 立即指向目标目录，Session 仍指向本会话的 scratch/**（现有连接可在 A 实例读取 B 的文件并接收 B 的变更通知。旧文件代次的请求、订阅与缓存同时失效，A 的回合控制保持可用） | 按目标根规则 |

- **改动范围**：
  - `packages/ohbaby-agent/src/paths/`：
    - 抽出公共 `resolveSessionOwnerId()`（沿 `sideChat.mainSessionId` / `parentId` 追溯根会话，缺失祖先或成环时显式拒绝）；
    - **严格拆开**纯推导函数 `resolveExecutionDirectory()` 与副作用准备函数 `prepareExecutionDirectory()`：前者无 I/O；后者基于配置 `OHBABY_HOME` 从规范 home 逐级验证祖先安全（与私有读取器采用同一信任口径，不改异常祖先权限）并创建缺失层级返回规范路径。无工作区且准备失败时让本次执行明确失败；已有独立工作区时才允许 `scratch unavailable` 降级。列表、归档统计和纯 `getContextUsage` 保持零建目录副作用。
    - 为 `sessions/<ownerId>/scratch/` 补齐 Git 向上发现边界：`project-manager` 与 `layers/environment` 共用边界规则（覆盖自定义 `OHBABY_HOME`、scratch 子目录与 scratch 内自建 `.git`）；同时在无工作区 `scratch/` 下执行 Bash 与 PTY 终端时共用同一环境变量构造器，将 `GIT_CEILING_DIRECTORIES` 设为**规范 `scratch/` 的父目录**（`path.dirname(canonicalScratch)`，而非 `scratch/` 本身——实测从 `scratch/` 启动时设为自身仍会穿透至上级仓库；按平台 `path.delimiter` 合并已有 ceiling），确保真实 `git` 命令在 `scratch/` 与其子目录均截断于边界且 `scratch/` 内自建 `.git` 可正常识别。
  - `packages/ohbaby-agent/src/adapters/`、`agents/` 与 `core/`：
    - **共享后台内的配置选择。** 保留全局定义，再用项目定义覆盖同名项，形成「仅全局」和「全局加本项目」两份视图。每轮开始时按根会话明确绑定的项目选一份。主代理、本轮派出的子代理、工具列表与实际调用都使用这份视图。移出项目后即便仍在原目录执行，下一轮也选全局视图；同实例中仍绑定该项目的会话照常使用项目版本。
    - `default` 实例从首次组装到工具刷新、设置重载都显式跳过项目来源，不能省略路径后回落到进程当前目录。规则覆盖 `AGENTS.md`、技能（含 `/skill`）、代理和 MCP 的工具、资源与提示词。已加载项目配置的实例在重载时分别更新两份视图，`default` 只刷新全局视图；仅全局的会话不会触发项目 MCP 连接，也不会断开其他会话正在使用的项目连接。工具的发现、调度与权限检查使用同一份选定配置。
    - **首次执行顺序修复（P0）**：由于 `SandboxManager.createContext()` 会先调用 `adapter.create()` 对 `cwd` 执行 `stat`，随后才运行 `initialTrustedRoots`，因此在申请 sandbox lease、`setSessionWorkdir` 或启动 PTY **之前**必须先完成 `prepareExecutionDirectory()`。
    - **全链路 run admission 收口**：在主代理（含 `AgentService` 与 `runner.ts` 的 `runDirectory()`）、side chat、子代理（覆盖新建、无 environment 的 `send`、带旧持久化 `workdir` 的恢复及 Move 后再 `send`）、手动/自动压缩、`getContextUsage`（不建目录，Move 后失效缓存）统一从同一份权威会话状态确定路由根、owner 与执行目录；配置来源沿用本轮开始时选定的视图。权限身份与后台作业保留路由 scope；**保留内部 `session-storage` 根标记供长工具输出（`tool-results`）生成使用，但禁止将其转化为普通文件或 shell 的整树免审批授权**（工具授权仅放行本会话 `scratch/`，不放行其他会话或 `subagents/`/`tool-results/`）。
  - `packages/ohbaby-agent/src/core/system-prompt/prompts/`、`core/lifecycle/`、`core/context/` 与 `services/reminder/environment.ts`（提示词精修与 Prompt Cache 保护）：
    - **硬规则（Prompt Cache 前缀可复用性）**：所有固定双区规则仅放静态系统提示词，严禁把动态路径、时间或会话绑定态拼入静态 system prompt；动态路径与单/双区状态只放 `<system-reminder>` 的 `environment` 快照，且双区模式输出保持与现有完全一致，避免引入逐轮抖动。
    - 更新 `primary/base.md`：整体替换末尾 `# Session scratch files`（L149–153）为 `# Workspace and session scratch`（明确 `Workspace` 仅放正式成果、项目工具链迫使建在工作区的临时文件/日志用完仅删自己创建的、临时脚本用 `scratch` 不用 `/tmp`、短结论直回文本不乱写报告、`plan mode` 允许写规划文档/分析笔记但严禁借 `scratch/` 执行实施步骤）；在 `## Delegating to subagents` 的 `spawn` 说明末尾补一句透传 plan/只读限制与并行写入的 scratch 命名约定（覆盖后续 `send`；`# Doing Tasks` 保持不动）。
    - 更新 `subagents/base.md`：整体替换 `# Returning Your Result` 与 `# Session scratch files`（L26–37），拆出末尾错位的两条 Bash 后台任务说明为独立 `# Background shell work`（原文不变）；写明“主代理读文本回复而非顺手生成的报告文件”（同时放行工具输入文件），大产物/非文本文件写 `scratch/` 并回报绝对路径与简短摘要；只读任务严禁写 `scratch/`。
    - 运行 `pnpm --filter ohbaby-agent prompt:generate` 重建 `templates.generated.ts`，并同步更新 `prompt-assets.unit.test.ts` 中两处旧文案子串断言。
    - 更新 `environment.ts`：保留 `Current working directory:` 纯路径行不变、不新增 `Workspace: none bound` 行，仅调整 `Session scratch directory:` 行：
      - 双区分离（含“移出工作区”但原目录仍有效）：`Session scratch directory: <scratch 绝对路径>`；
      - 无工作区单区合一（`cwd === scratch`）：`Session scratch directory: same as current working directory (no workspace bound)`；
      - `scratch` 不可用：`Session scratch directory: unavailable`。
    - `cwd === scratch` 判定与运行链透传：禁止简单字符串比对；由运行参数经 `lifecycle.ts` → `context-manager.ts` 显式透传布尔标志 `scratchIsWorkingDirectory` 到 `ReminderContext`，先判可信 scratch 可用再判同目录；调用方未传时在 `environment.ts`（`async collect`）内复用现有 `canonicalizeResourcePath` 作比较键兜底（异常回退不得导致整段 environment 丢失）。
  - **已确认的英文提示词定稿（直接落地，无需二次润色）**：
    - `primary/base.md` 替换 L149–153：
      ```markdown
      # Workspace and session scratch
      - **Workspace** (the current working directory when working in a project) is shared with the user for durable deliverables: code changes, project tests, and user-requested docs or files. Do not leave throwaway experiment/repro scripts, debug logs, or unsolicited summary `.md` files there. If a project tool requires a temporary file in the workspace, or your runs create unneeded logs/output, delete only the files you created before finishing; never delete files you did not create.
      - **Session scratch** (from the environment reminder) is your working area for this session. Use it instead of `/tmp` for temporary or experimental scripts, investigation drafts, and larger or non-text artifacts handed off between you and subagents. Refer to scratch files by absolute path. When the environment reminder says session scratch is the current working directory (no workspace bound), treat that single directory as the session workspace and give user-requested files clear names.
      - **Write only when needed**: return short conclusions directly in your reply — do not write report or summary files unconditionally. Save to scratch only when the task needs a persisted artifact or the user asks for a file.
      - **Shared scratch and boundaries**: you and your subagents share session scratch. Assign distinct filename prefixes or subdirectories for parallel writing tasks, and preserve other agents' files. Current mode and role restrictions still apply — in plan mode you may write planning documents or analysis notes, but do not use scratch to execute implementation steps or write implementation code; never assign writes to read-only agents.
      - **Unavailable scratch**: if session scratch is `unavailable` or omitted, do not guess a path or silently put temporary files in the workspace. Continue without saving, or explain when saving is required.
      ```
    - `primary/base.md` 在 `## Delegating to subagents`（L82 `spawn` 条目末尾）追加一句（同时覆盖复用子代理的 `send`）：
      ```markdown
      Include any plan-mode or read-only limits (and restate them on `send` if the mode changed), and name a distinct scratch filename prefix or subdirectory if the child needs to write handoff files.
      ```
    - `subagents/base.md` 替换 L26–37（保留 `</subagent_base>`，`# Background shell work` 沿用原 L36–37 原文）：
      ```markdown
      # Returning Your Result
      - Return short conclusions directly as text (for detailed reports, aim for about 1–2k tokens): what you did, what you found, and any files or evidence the primary agent needs. The primary agent reads your reply, not files you create, so do not write a report or summary `.md` file just to hold your answer (files written as input to a tool or command are fine).
      - When full logs, lengthy analysis, large data, or non-text handoff artifacts need to be saved, write them to the session scratch directory and return the exact absolute path with a brief summary.
      - Separate confirmed facts from inferences; give file:line anchors where you can.
      - Don't paste large code blocks the primary agent can re-read — point to the location instead.

      # Workspace and session scratch
      - **Workspace** is for assigned project deliverables only. Do not leave throwaway scripts, logs, or unsolicited report files there; delete any temporary files your runs created in the workspace before finishing, and never delete files you did not create.
      - **Session scratch** (from the environment reminder) is for temporary/experimental scripts, investigation drafts, and handoff artifacts — use it instead of `/tmp`, and refer to it by absolute path. When the reminder says session scratch is the current working directory, treat that single directory as your working area.
      - **Shared scratch and boundaries**: scratch is shared with the primary agent and other subagents. Save a file only when the task needs it; use your assigned filename prefix/subdirectory (or a distinct task-specific name) and preserve other agents' files. Read-only tasks must not write anywhere, including scratch.
      - **Unavailable scratch**: if scratch is missing or `unavailable`, do not guess a path or fall back to the workspace; return what you can in text and note anything that could not be saved.

      # Background shell work
      - When the Bash tool description allows background work, Bash can start commands there immediately or move a still-running foreground command there automatically. The foreground wait controls when Bash returns a job ID. An explicit `timeout` still limits the process from when it started. Your commands are stopped when your execution ends. Collect results needed for your answer with a bounded task output wait before finishing and ask the main agent to own services that must outlive you.
      - Completed background shell tasks report results automatically. Continue other work rather than polling or sleeping for completion; shell tasks end when their managing service stops.
      ```
  - `packages/ohbaby-server/src/protocols/web/routes/terminals.ts`、`runtime/daemon/server.ts` 与 `apps/ohbaby-web/` 终端创建调用方：全局挂载的 `POST /v1/terminals` 支持可选 `sessionId`（`sessionId` 优先于 `x-ohbaby-directory`；不走会向上提升 Git 根的通用 header resolver）；显式传入无效或已归档的 `sessionId` 返回明确 404/409 错误（单工作区模式缺会话目录解析能力时显式返回 501 能力不可用，不静默回退），未传 `sessionId` 时沿用旧入口；启动 PTY 前先调用 `prepareExecutionDirectory()` 确保从未跑过 prompt 的无工作区会话也能安全创建 `scratch/` 并注入以 `scratch/` 父目录为边界的 `GIT_CEILING_DIRECTORIES`。终端按 `sessionId` 关联归属（不凭 cwd 匹配），永久删除归档会话时**先优雅关闭并确认销毁该会话关联的存活 PTY 再清理目录**（若关闭失败按确定错误回报，不留下指向已删目录的孤儿进程）。
  - 永久删除已归档会话确认链路：新增守护进程全局只读接口 `GET /v1/sessions/:sessionId/archive-impact`（**挂载在单工作区提前返回之前**，先验 Bearer，缺 catalog 返回 501），严格校验请求原始 `sessionId` 是已归档普通根会话（拒绝子代理、side chat、活动会话返回 409，未知返回 `404 SESSION_NOT_FOUND`，严禁把子 ID 转父 owner 放行）；计数不跟软链、不建目录、扫描前后复验，不存在 `scratch/` 计 0 而权限/IO 错误不吞成 0。前端永久删除弹窗按需拉取并处理加载中/失败兜底/0 文件不提文件，展示“统计时包含 N 个会话文件”；真实 DELETE 仍保留事务复验。
- **完成定义（DoD）**：
  1. 两个从未跑过 prompt 的新建无工作区会话分别首开终端与首跑主代理，均经 `prepareExecutionDirectory()` 落入独立 `sessions/<ownerId>/scratch/`，互不覆盖且 `InstanceStore` 仅维持 1 个 `default` 实例；纯 `getContextUsage` 不建目录。
  2. 主代理、side chat、子代理（新建/无 environment `send`/旧持久化 `workdir` 恢复/Move 后 `send`）、压缩、用量与终端全链路遵循统一运行态矩阵；无绑定会话在启动和刷新时均只加载全局配置，已绑定会话可用对应项目配置（T-S1-08）。
  3. `$HOME` 为 Git 仓库时，内部探测与 Bash/PTY 真实 `git` 命令均在 `scratch/` 截断；`scratch/` 内自建 `.git` 可正常识别。
  4. 永久删会话弹窗鉴权与原始根 ID 校验严格，准确提示统计时文件数；`<system-reminder>` 在双区 / 单区（含软链与大小写边界）/ `unavailable` 三种状态下经 `lifecycle → context-manager` 透传准确且无重复路径。
  5. `prompt:generate` 已重新生成资产且 `prompt-assets.unit.test.ts` 通过；固定日期/角色/模型/工具集下连续多轮真实请求前缀字节稳定且无重复 `environment` reminder，保障 Prompt Cache 前缀可复用性。

### Stage 2：后端双区文件服务、实时监听与外部打开

> 详细模块设计、数据模型、接口契约与安全细则见 [docs/ohbaby-server/dual-workspace-files/](../../../ohbaby-server/dual-workspace-files/README.md)，本节只列全局衔接与改动范围。

- **目标**：在 `ohbaby-server` 建立只读双区文件浏览/预览、非递归 `fs.watch` SSE 实时通知以及跨平台外部打开能力，并在 `ohbaby-sdk` 与 `ohbaby-web` 传输层同步契约（保证 Stage 2→3 零合入断点）。
- **改动范围**：
  - `packages/ohbaby-server/src/`（新增双区文件服务模块与路由，重构原有 `sessions.ts` 中的文件接口）：
    - **句柄化路径守卫（防 TOCTOU）**：只基于会话服务端记录的 `workspaceDirectory` 或 `sessions/<ownerId>/scratch/` 解析；读取与下载统一返回**已验证的打开 `FileHandle` + 元数据**（`O_NOFOLLOW | O_NONBLOCK`、`dev/ino` 复验、有界读取），不把校验和打开拆成两步；`scratch` 从规范 home 逐级拒软链（列表跳过链接条目、直接访问返回 403），`workspace` 允许列出软链但跟随前要求目标严格落在规范根内。
    - **文件代次与搬家的提交点。** daemon 为每个根会话维护一个不透明的文件代次 `fileGeneration`，包含 daemon 本次启动的身份。普通 Move、带排队消息的 Move 和 Remove 都经同一 daemon 发布：成功提交绑定时，在该会话的同一临界区更新文件代次并作废旧操作，失败则保留原代次。文件请求登记和交付也与这个提交点串行。所有加载的实例共享这一判断；发起方从 Move 回执拿到新代次，其他正在查看该会话的页面经原连接收到文件上下文变化提示后重读权威元数据。daemon 重启后旧代次失效，无须修改数据库。这个约定依赖所有活动会话绑定的写入都经过该 daemon。
    - **沿用聊天连接访问新文件。** 文件路由先验证连接选中的根会话，再从该会话的权威记录解析物理根。A 的回合运行期间，原 HTTP 连接即可读 B 的文件，原 SSE 连接也能收到 B 的变化。按文件代次取消旧列表、预览、下载、监听、延迟通知和外部打开；列表或预览在交付前、下载在首字节前及传输期间、监听在提交前、外部打开在启动前复验。只取消旧文件操作，保留 A 的聊天输出、审批和停止。
    - **重新打开会话时恢复控制。** 刷新网页、从侧栏重开或用新标签页打开时，daemon 按根会话查询当前活跃回合及承载它的实例。等待审批也算活跃。客户端向该实例恢复输出、审批和停止；Files 独立按最新绑定取根。确认没有活跃回合后，才按 `pendingWorkingDirectory ?? workingDirectory` 选下回合目标。查询和接回之间若发生交接，重新查询一次；原实例暂不可达时保留重连状态，不能把原审批或停止请求转给 B。
    - 目录懒加载接口（`root=workspace|session`，`dir` 相对路径，目录优先、忽略大小写自然排序并以原始名称作最终平局比较，2,000 条上限限制输出与元数据并发、仅对入选项做必要 `lstat`/链接分类并支持取消，跳过平台存在但协议禁止的名称避免产出不可用 `FileRef`；`DirectoryListing` 附带 `workspaceBound` 供开关显隐，工作区身份由会话绑定权威路径决定）。
    - 只读预览与下载接口：文本返回 JSON；图片**仅限魔数识别的栅格图**（PNG/JPEG/GIF/WebP），**SVG 与 HTML 强制走纯文本预览**；下载（`download=1`）走认证 `fetch` 返回 `application/octet-stream` 原始字节流 + RFC 5987 安全编码 `Content-Disposition: attachment`（ASCII `filename` + `filename*=UTF-8''...`），设硬上限 `200 MiB`（超限返回 `413 DOWNLOAD_TOO_LARGE` 引导 `Show in Finder / Explorer`），绝不把 Bearer 放进 URL；CORS 暴露 `X-Ohbaby-File-Generation`、`X-Ohbaby-File-Size`、`X-Ohbaby-File-Mtime`、`Content-Disposition` 并为受信开发 Origin 预检允许 `Authorization`、`x-ohbaby-directory`、`x-ohbaby-directory-encoding`、`x-ohbaby-client-id`。
    - 非递归 `FileWatchManager`：仅按 `(sessionId, root, dir)` 监听目录（`PUT /watch` 严格只读不建缺失 `scratch/`，返回 `skippedMissing` 与仅含条目级错误的 `rejected`；授权/绑定失败走整批 401/409，超 64 上限整批 400 保留旧集合），按 `realpath` 去重与引用计数，150–250 ms 防抖（持续写入高爆发上限 1,000 ms），捕获同步抛错 + 异步 `'error'` + `rename` 目录身份复验。`clients` 保存每个客户端的修订号、负载标识与上次结果，`paths` 按物理目录管理订阅、句柄和重试。暂时失败时限次退避重装；取消、搬家、连接彻底过期或实例销毁时停止该订阅的重试。重装成功后向仍订阅的客户端发一次失效通知；退避用尽后，已有父目录事件或客户端以新修订号重提清单可触发恢复。回收接入 `DaemonSseHub` **“客户端全部连接彻底过期”**钩子，新增 `DaemonSseHub.sendToClient` 推送顶层临时性 SSE 帧 `files.changed`（无 SSE `id`，不推进 `Last-Event-ID`），贯通 `protocol.ts`、`jsonrpc/client.ts`、`ohbaby-sdk` 与 `client-sync.ts`。
    - 外部打开能力：全局路由 `GET /v1/files/open-targets` 与会话路由 `POST /v1/sessions/:sessionId/files/open` 共享同一本地门禁（对齐 `terminals.ts` 的 `isLoopbackHost(options.host)` + Bearer 鉴权，有效凭据但非回环统一返回 `403`，不轻信 `Host` 头）；**服务端内部保存探测验证过的原生可执行路径（Windows 仅有 `.cmd` 须解析验证对应 `.exe` 否则隐藏），客户端响应仅接收 `{ id, label }` 与可空 `revealLabel: string | null`**，一律 `shell: false`。
  - **Stage 2 → Stage 3 联合合入策略（消除合入断点）**：因旧 `FilesPage` 依赖全量扁平列表（含嵌套路径如 `nested/text.html`），单一字段映射无法无损兼容。**锁定 Stage 2 与 Stage 3 在同一特性分支/PR 联合验收合入 `main`**，文件列表和预览均只维护新版契约。
- **完成定义（DoD）**：
  1. 绑定工作区的会话可分别按目录懒加载并读取 `workspace` 与 `session`；未绑定工作区（含移出工作区）会话访问 `root=workspace` 返回 `409 WORKSPACE_NOT_BOUND`；现有 Web 文件页在 Stage 2 合入后零退化。
  2. 路径穿越、Windows 非法形态、工作区越界软链接与 TOCTOU 替换全部拦截；SVG/HTML 走文本预览；`download=1` 认证下载受 200 MiB 上限与失效中止流保护。
  3. 外部编辑器修改已展开目录或预览文件父目录中的文件后，500 ms 内经端到端 `files.changed` 刷新；双实例 Move、同 `clientId` 多连接、目录删除/重建与全部连接过期后均无串事件与句柄残留。
  4. macOS / Windows / Linux 外部探测与白名单启动安全可用，本地门禁不依赖可伪造 `Host` 头。

### Stage 3：前端 Codex / Claude 风格 `Files` 面板升级

> 详细用户任务、线框、状态矩阵与前端测试验收见 [docs/ohbaby-web/2026-11-27-dual-workspace-files/](../../../ohbaby-web/2026-11-27-dual-workspace-files/README.md)。

- **目标**：将右侧栏 `Files` Tab 升级为左预览 + 右 VSCode/Cursor 风格文件树的双栏浏览器，实现无感实时刷新、安全预览与纯只读查看/复制/外部打开体验。
- **改动范围**：
  - `apps/ohbaby-web/src/api/daemon/`：接入新版双区文件 API、认证 `fetch` 下载（200 MiB 上限）、watch 订阅同步（带修订号与 64 条前端优先级截断）、外部打开客户端，以及 `client-sync.ts` 的 `case "files.changed"` 与 `subscribeFileChanges()`。
  - `apps/ohbaby-web/src/ui/shell/` 与 `apps/ohbaby-web/src/ui/side-panel/`：
    - 新用户右侧栏默认宽度提升至 `600 px`（偏好存储升至 v2，最大宽度 `960 px`、`aria-valuemax=960`，保留 `--main-min-width: 400 px`，不做按 Tab 自动改宽污染偏好）；以 `ResizeObserver` 实测 `.ohb-side-panel-page` 宽度 `< 560 px` 自动切单栏。
    - 扩展 `FilesTabState` 为 `{ root?, workspaceDirectory?, fileGeneration?, preview?, expandedByRoot?, treeOpen?, narrowView? }`，避免切 Tab 或收起 `SidePanel` 卸载丢失展开状态；发现文件代次变更（Move/Remove）时立即清空 `root=workspace` 预览与展开集合，防止悄悄显示新项目的同名文件。
    - 目录缓存与 `FileWatchCoordinator` 提至长期挂载的 `AppController`：按 `(sessionId, fileGeneration, root, dir)` 共享缓存（缓存及在途请求同时校验文件代次与原客户端绑定，Move/Remove 时立即失效旧工作区缓存、在途请求与 Blob，防止 `A→B→A` 迟到响应写回），**只监听“侧栏打开且当前激活的是 `Files` Tab”这一个 Tab**；重连、首次展开、切回后台 Tab、`resync-required`、`client` 实例变化（新 `clientId`）时，直接读取当前展开目录和预览，同时接收事件并提交监听。即使监听失败或迟迟没有响应，打开文件、展开目录和切回窗口仍照常读取。当前 `revision` 的监听就绪后自动补读一次，补读期间收到变更事件时再更新对应内容。先发的读取若迟到，不能盖掉补读结果；父目录命中 `files.changed` 时直接重读当前预览文件（以内容接口 404 判删，避免同大小同 mtime 替换或截断漏刷）。
    - 重构 `files/` 组件：左侧 `FilePreview`（Markdown 预览拦截相对 `<a>` 转 `openFile(ref)`、外链 `noopener`、禁用远程/相对 `<img>`；代码纯文本采用分离行号栏/长文本分段渲染，本期不引入第三方代码高亮库；图片等新 Blob 到再替换并释放旧 URL 零闪烁；宽栏挂载不抢树焦点，仅窄栏切预览时移焦），右侧 `FileTree`（顶部 `[ Workspace \| Session ]` 切换开关、默认隐藏 `.git`/`.DS_Store`、一键折叠全部文件夹、懒加载与 `content-visibility: auto`、`role="tree"` 无障碍键盘导航）。
    - 右键菜单（仅查看类，对齐现有 `Menu.tsx`）：拍平为带分组分割线的一级菜单（`Attach as context`、`Copy relative path` / `Copy absolute path` / `Copy content`、`Open in VS Code` / `Open in Cursor`、`Show in Finder / Explorer`，其中文件管理器项按可空 `revealLabel` 动态显隐），不强造悬停多级子菜单；补齐 `Shift+F10` / `ContextMenu` 键盘触发与行悬停 `⋯` 按钮；绝无编辑/改名/删除与 `Ask in side chat`。
    - 暴露统一 `openFile(ref: FileRef)` 前端动作（非当前会话时忽略，合并保留既有展开集合），供未来 `Cmd+K` 文件搜索与对话路径点击复用。
- **完成定义（DoD）**：
  1. 桌面端 `Files` Tab 呈左预览、右树双栏，多 Tab 切换或收起侧栏后展开态与预览态不丢失，实测 `< 560 px` 优雅降级单栏。
  2. 有工作区时可丝滑切换 `Workspace` 与 `Session`；无工作区或移出工作区时隐藏切换；Move 提交后立即切到新工作区并清旧缓存/预览（覆盖 `A→B` 未开新回合与 `A→B→A` 迟到请求）。
  3. 单次保存 500 ms 内经 SSE 收敛（持续写入 1,000 ms 最大防抖等待）、文本/图片零闪烁、无手动刷新按钮；握手空窗改一次、同大小同 mtime 替换与断线期改文件重连均正确收敛。
  4. 工作区 Markdown 链接/图片与 SVG 安全防护生效；一级分组右键菜单、键盘导航、复制、认证下载（含超限与无桌面环境提示）与外部打开全部正常。

### Stage 4：`Attach as context (@)` 闭环收尾

- **目标**：打通从文件树右键或预览区一键将文件引用插入聊天输入框的体验。
- **改动范围**：
  - `apps/ohbaby-web/src/ui/shell/` 与 `apps/ohbaby-web/src/ui/composer/`：在 `AppController` 暴露跨区异步通道 `attachToComposer(token): Promise<"inserted" | "composer-busy" | "no-composer" | "cancelled">`（捕获目标 `sessionId`、草稿与编辑身份，若处于中文 IME 组字中则等待 `compositionend` 后再次校验目标身份再插入，中途切会话/卸载则返回 `"cancelled"`）；当输入框处于 `disabled`/`readOnly` 或 `retainedSendText` 时返回 `"composer-busy"` 并弹 Toast，绝不静默吞掉；当 `queuedEdit` 处于激活编辑态时明确插入到当前活跃的排队编辑框并聚焦；在 `useLayoutEffect` 恢复光标并自动补前后空格，保留已有草稿与行首 `/skill` 徽章。
  - 锁定无歧义引用编码器：`Workspace` 文件用相对 POSIX 路径；**`Session` 文件一律用绝对 POSIX 路径**（区分展示绝对路径与 HTTP 的相对 `FileRef.path`）；统一转正斜杠（含 Windows `C:/...`），拒绝或转义换行符，含空格/特殊字符或反引号时采用比路径内最长连续反引号多 1 个的反引号围栏包裹（如 `` @`path with space.md` ``、```` @``a`b.md`` ````）。
  - `apps/ohbaby-web/src/ui/side-panel/files/`：右键菜单首位启用 `Attach as context (@)`，预览头部同步提供快捷引用按钮。
- **完成定义（DoD）**：
  1. 从 `Workspace`、`Session`（含已绑定、无工作区与移出工作区）及预览头部触发 `Attach as context`，均生成无歧义引用（含空格/中文路径反引号包裹），保留原草稿与 `/skill` 徽章并聚焦输入框。
  2. `retainedSendText`、`queuedEdit`、`disabled` 与中文 IME 边界均按规范响应（不静默丢失），发送后模型能准确读取目标文件。

## 2.4 按包/目录的改动面

| 包 / 目录 | 新增 | 修改 | 删除 | 说明 |
|---|---|---|---|---|
| `packages/ohbaby-agent` | 全局与项目配置视图、`resolveSessionOwnerId`、`resolveExecutionDirectory`、`prepareExecutionDirectory`、Git 边界扩展 | `AgentService`/`runner.ts`/子代理/side chat/压缩/context usage、`lifecycle`/`context-manager`/`environment.ts`、系统提示词、Bash `GIT_CEILING_DIRECTORIES`、删除前文件统计 | 无 | 承担 Stage 1 全部核心逻辑 |
| `packages/ohbaby-server` | 双区文件服务模块（句柄化 `PathGuard`、`FileBrowser`、`FileWatchManager`、`ExternalOpenService`） | `sessions.ts` 文件路由、`terminals.ts` 可选 `sessionId` + `GIT_CEILING_DIRECTORIES`、全局 `open-targets`/`archive-impact` 路由、`DaemonSseHub`、`protocol.ts`、`jsonrpc/client.ts`、CORS 头与 OpenAPI | 淘汰旧平铺列表逻辑 | 承担 Stage 1 终端/删前统计与 Stage 2 主体 |
| `packages/ohbaby-sdk` | `FileRef`、双区文件列表/watch/外部打开类型定义 | 会话、终端请求与顶层 `files.changed` SSE 契约 | 无 | 前后端与 SDK 统一类型源 |
| `apps/ohbaby-web` | `FileTree`、一级分组右键菜单、`AppController` 级目录缓存与 `FileWatchCoordinator`、`attachToComposer` 跨区通道 | `client-sync.ts`、`session-files.ts`、`SidePanel` 宽度(v2)与 `FilesTabState`、`FilesPage`、`FilePreview`（含 Markdown 安全拦截）、终端创建、永久删会话弹窗、`Composer` | 移除手动刷新按钮及旧扁平 `FileList` | 承担 Stage 1 弹窗/终端适配、Stage 2 最小传输适配、Stage 3 与 Stage 4 |

## 2.5 API / 协议 / 迁移与兼容

- **数据库**：本轮**零 schema 变更**。`session.working_directory`、`workspace_directory`、`pending_working_directory` 语义完全向后兼容。
- **历史无工作区会话**：旧文件保留在 `~/.ohbaby/workspace/default/` 不自动搬迁；后续新回合统一写入各会话自己的 `scratch/`，且不再加载 `default/` 下历史项目级 `AGENTS.md`/配置。
- **命令安装版升级**：CLI 安装包配套交付后台、TUI 和 Web。后台升级重启后，已打开的旧网页沿用现有重启处理，自动刷新到新版；自动刷新受草稿保护或冷却时间限制时，显示刷新提示。普通断线按原流程重连。后续 Electron 也让界面和后台版本配套。
- **HTTP & SSE 协议**：
  - 既有 `/v1/sessions/:sessionId/files` 升级为单层懒加载 `DirectoryListing`（`root=workspace|session`、`dir`、`workspaceBound`、`entries` 与 epoch ms `modifiedAt`），**Stage 2 与 Stage 3 在同一特性分支/PR 联合验收合入**（避免旧扁平页对嵌套文件误判删除）；`/files/content` 增加 `root` 与 `download=1`（文本 JSON / 魔数栅格图原始流 / `binary` / `too-large`；SVG 与 HTML 走文本；`download=1` 走认证 `fetch` 返回 `application/octet-stream` 并设 `200 MiB` 上限与初始大小有界传输，绝不把 Bearer 放 URL；保留 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`，CORS 暴露 `X-Ohbaby-File-Generation`、`X-Ohbaby-File-Size`、`X-Ohbaby-File-Mtime`、`Content-Disposition` 并为受信开发 Origin 允许 `Authorization`、`x-ohbaby-directory`、`x-ohbaby-directory-encoding`、`x-ohbaby-client-id`）。
  - 全局 `GET /v1/sessions/:id/active-owner` 返回活跃任务及文件快照。独立嵌入时可用 `GET /v1/sessions/:id/files/scope` 读已绑定会话的文件快照。搬家后用顶层临时事件 `files.scope-changed` 通知正在看该会话的页面重读，目录变动继续走 `files.changed`。
  - 从权威会话元数据取得当前工作区与 `fileGeneration`。会话 Files 的列表、内容、下载、监听和外部打开请求在 query 带上这个值。成功响应回显 `X-Ohbaby-File-Generation`，目录与内容预览 JSON 也回显 `fileGeneration`。新终端继续通过 `sessionId` 解析目标目录。旧文件代次返回 `409 FILE_SCOPE_CHANGED`，客户端只同步 Files 上下文；原有连接鉴权、`runtimeEpoch` 和 `bindingGeneration` 校验仍分别生效。
  - 新增会话作用域 `PUT /v1/sessions/:sessionId/files/watch`（同一文件上下文用正安全整数 `revision` 排序。同号同清单幂等，同号异清单或旧号返回 `409 WATCH_REVISION_CONFLICT` 和 `lastRevision`，仅用更大修订号重提最新清单。成功返回 `{ activeCount, skippedMissing, rejected }`；授权/绑定失败走整批 401/409，超 64 上限整批 400 保留旧集合）与 `POST /v1/sessions/:sessionId/files/open`；新增守护进程全局路由 `GET /v1/files/open-targets`（共享本地门禁，非回环有效凭据返 `403`，`revealLabel: string | null`）与 `GET /v1/sessions/:sessionId/archive-impact`（Stage 1，挂载在单工作区提前返回之前，先验 Bearer、缺 catalog 返 501、未知返 `404 SESSION_NOT_FOUND`）。
  - 既有 `/v1/events` SSE 扩展顶层临时性事件 `files.changed { sessionId, fileGeneration, root, dir, timestamp }`（无 SSE `id`、不入 `EventBus` 重放队列、不推进 `Last-Event-ID`，贯通 Server/SDK/Web）。
  - 全局 `POST /v1/terminals` 请求体新增可选字段 `sessionId`（优先于 `x-ohbaby-directory`）。
- **OpenAPI 与 SDK**：随 Stage 2 同步更新 `packages/ohbaby-server/src/app/openapi.ts` 与 `packages/ohbaby-sdk`。

## 2.6 风险与回滚

| 风险 | 影响 | 缓解措施 | 回滚方式 |
|---|---|---|---|
| 首次运行或冷门入口（子代理恢复/压缩/终端）遗漏准备或落回 `default/` | 首次执行报 `ENOENT` 或产生脏文件 | 拆出 `prepareExecutionDirectory()` 置于 sandbox/PTY 之前；统一在 run admission 收口，集成测试覆盖全新首跑、首开终端、旧 `workdir` 恢复与 Move 后 `send` | 仅改内存态推导逻辑，无 DB 迁移，可直接按 commit 回退 |
| 校验与打开分离（TOCTOU）或第三方仓库 SVG/Markdown 攻击 | 越界文件泄露或同源 `blob:` 偷 Bearer 调终端 RCE | `PathGuard` 交付已验证打开的 `FileHandle`；仅认魔数栅格图、SVG/HTML 强制走文本；Markdown 拦截相对链接并禁外部/相对 `<img>` | 独立安全守卫与渲染过滤，单点修复无数据副作用 |
| 被监听目录被删除/重建、双实例 Move 或断线引发崩溃/泄露/串事件 | Daemon 异常退出、watcher 泄露或跨会话串刷新 | 同步/异步 `'error'` 全捕获 + `rename` 身份复验；挂 SSE Hub“最后连接过期”钩子；按绑定代次、文件代次与订阅修订号原子提交，Move 失效旧订阅 | 关闭 watch 路由可立即退回 `run.updated` + 窗口聚焦刷新 |
| Stage 2 升级 `/files` 格式导致合入断点或下载超大文件 OOM | `main` 上旧 Web `FilesPage` 损坏或浏览器 Tab 内存溢出 | Stage 2 和 Stage 3 联合合入并配套发布，已打开的旧页面走升级刷新流程；认证 `fetch` 下载锁定 `200 MiB` 上限，超限引导 `Show in Finder / Explorer` | 涉及文件协议的 Web 和后台一起回退，无 DB 变更 |
| 外部打开跨平台差异或远程绕过 | Windows `.cmd` 在 `shell: false` 下失败或非回环调用 | Windows 仅接受实际可启动 `.exe`（`.cmd` 需解析验证）；门禁对齐 `isLoopbackHost(options.host)` + Bearer | 禁用外部打开按钮回退到仅复制路径 |
| 前端双栏在中等屏幕挤压聊天区或切 Tab 丢状态 | 聊天区过窄或展开树状态失忆 | CSS 死守 `--main-min-width: 400 px`，`ResizeObserver` 实测 `< 560 px` 切单栏；状态存入 `FilesTabState`，缓存与协调器提至 `AppController` | 可单独回退布局调整；涉及文件协议时，Web 和后台一起回退 |

## 2.7 与 00 边界对齐检查

- 路由身份保留 `default` + 执行目录落 `scratch/`：对齐 D1。
- 左预览 + 右 VSCode/Cursor 风格文件树 + 顶部 `[ Workspace | Session ]` + `+` 多开 Tab：对齐 D2。
- 纯只读（无编辑/改名/删除）、支持 macOS & Windows 外部打开且未装编辑器不显示：对齐 D3。
- 无手动刷新按钮、非递归按展开目录监听 + SSE、未绑定/移出工作区隐藏 `Workspace`：对齐 D4。
- 提示词与 `<system-reminder>` 到位、不做 `OHBABY_SESSION_SCRATCH`：对齐 D5。
- 同一 `improve-1/` 分 Stage 1–4、`Attach as context (@)` 放 Stage 4、三套文档双向链接、不写关键改动清单：对齐 D6。

## 2.8 不在本轮

以下能力明确不纳入 `improve-1`（未来若启动须按规范另行评估）：

- 文件在线编辑、重命名、删除及回收站接入；
- 右键菜单 `Ask in side chat`；
- `Cmd+K` 全局搜索接入文件搜索（本轮仅预留 `FileRef` 与 `openFile(ref)`）；
- `OHBABY_SESSION_SCRATCH` 环境变量注入；
- `InstanceStore` 闲置实例淘汰机制；
- 在 `Files` 面板暴露 `subagents/` 与 `tool-results/`。
