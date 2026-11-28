# 4. 测试与验收标准

> **测试约定说明**：当前仓库无独立的项目级 `test-blueprint.md`，遵循仓库既有约定——根目录 Vitest（`pnpm test` / `pnpm vitest run <path>`），单测与集成测就近放置（`*.unit.test.ts(x)`、`*.contract.test.ts(x)`、`*.integration.test.ts(x)`），跨包集成测放 `tests/integration/`。后端与前端细分用例另见 [后端模块 test.md](../../../ohbaby-server/dual-workspace-files/test.md) 与 [前端 08-test-acceptance.md](../../../ohbaby-web/2026-11-27-dual-workspace-files/08-test-acceptance.md)。

## 4.1 测试范围

| 层级 | 覆盖重点 | 运行方式 |
|---|---|---|
| 单元测试（Unit） | `resolveSessionOwnerId`、`resolveExecutionDirectory`、Git 边界截断、双区路径安全校验、软链接策略、编辑器探测解析、防抖与引用计数、前端树状态与 composer 插入逻辑 | `pnpm vitest run <file>` |
| 契约测试（Contract） | `ohbaby-sdk` 与 `ohbaby-server` 的双区文件列表/读取/watch/外部打开/`POST /v1/terminals` 及 `files.changed` SSE 帧格式 | `pnpm vitest run packages/ohbaby-server packages/ohbaby-sdk` |
| 集成测试（Integration） | 多无工作区会话隔离、`InstanceStore` 单实例不膨胀、主代理/子代理/side chat/压缩/终端目录一致性、真实 `fs.watch` 经 SSE 推送、目录删除不崩 daemon | `pnpm vitest run <integration-test>` |
| 浏览器手工与视觉验收 | 右侧栏双栏布局、窄栏降级、切换 `[ Workspace \| Session ]`、外部改文件实时无感刷新、右键菜单动态显隐与外部打开、`Attach as context (@)` | 本地启动 `ohbaby` daemon + web，在真实桌面浏览器与窄屏下走查 |

## 4.2 关键场景与用例（映射 02 各 Stage）

| ID | 场景 | 类型 | 验证点 | 对应 02 Stage |
|---|---|---|---|---|
| T-S1-01 | 两个新建无工作区会话写同名文件 & 全新会话首次运行/开终端 | 集成 | 从未跑过 prompt 的两个新建无工作区会话分别首开终端与首跑主代理：执行前经 `prepareExecutionDirectory()` 安全建目录并校验异常祖先，验证每个会话的主代理和新终端都从自己的 `sessions/<ownerId>/scratch/` 启动。A、B 的主代理各写一份内容不同的 `result.csv`，各自的新终端通过相对路径读到本会话的内容。纯 `getContextUsage` / 列表查询不创建 `scratch/`；`InstanceStore` 仅维持 1 个 `default` 实例，`listScopes` 不泄露 `scratch` 目录 | Stage 1 |
| T-S1-02 | 无工作区会话全链路执行目录与配置隔离 | 集成 | 主代理（`AgentService`/`runner.ts`）、side chat、子代理新建/无 environment `send`/带旧持久化 `workdir` 恢复、手动/自动压缩、`getContextUsage` 与新建终端（含显式无效/归档 `sessionId` 报错、单工作区无解析能力返 501）全部按统一状态表生效；配置来源遵循 T-S1-08；保留内部 `session-storage` 根标记供长工具输出生成，但 Agent 普通文件/shell 工具授权仅放行本会话 `scratch/`，不放行其他会话或 `subagents/`/`tool-results/` | Stage 1 |
| T-S1-03 | 无工作区会话移入正式项目（`Move to workspace`）与移出 | 集成 | 在 A 发起一轮任务，分别覆盖移到 B 和选择已有工作区 C。搬家成功、旧回合仍运行时，从会话记录断言文件目标目录，检查新终端的 `pwd`。旧回合继续在 A 写入，包括搬家后这一轮新派的子任务。另测旧回合等待审批时搬家：在原会话批准 A 的请求，另一轮验证仍能停止 A 的任务。新回合从目标目录启动，即使给原子代理再发消息也使用目标目录。验证压缩和用量缓存随目标切换，原有会话文件仍在 `Session (scratch/)`；运行态在 Stage 1 验证；完整文件面板、慢请求和重开会话联调见 T-S2-07、T-S2-08；`Remove` 后原目录有效时后端保持原目录、`Files` 仅展示 `Session` | Stage 1 |
| T-S1-04 | `$HOME` 为 Git 仓库时的边界隔离（含真实 `git` 命令） | 单测/集成 | 无工作区会话从 `scratch/` 及子目录（含自定义 `OHBABY_HOME`）启动时，`project-manager`、`layers/environment` 与 Bash/PTY 真实 `git` 命令（`GIT_CEILING_DIRECTORIES` 设为**规范 `scratch/` 父目录**并按平台分隔符合并）均在 `scratch/` 处截断，不识别 `$HOME/.git`；`scratch/` 内有/无 `.git` 四种组合全部通过；终端不走 `resolveWorkspaceScope` 根提升 | Stage 1 |
| T-S1-05 | 提示词与 `<system-reminder>` 三态输出及软链判定 | 单测/集成 | 双区时保留原有纯路径输出（无额外 `Workspace:` 行）；无工作区（含 `/var` vs `/private/var` 软链与大小写差异，经运行参数 → `lifecycle` → `context-manager` 透传 `scratchIsWorkingDirectory` 及 `canonicalizeResourcePath` 兜底，且异常回退不丢失整段 environment）合并为单区提示且无重复路径；`unavailable` 正确兜底；`prompt:generate` 资产同步，主/子代理提示词含双区分工、`/tmp` 替代、`plan mode` 边界、`spawn`/`send` 透传 plan/只读（含已有子代理模式变化后 `send`）与 scratch 命名约定、仅删自建临时文件护栏与独立 `# Background shell work` | Stage 1 |
| T-S1-06 | 永久删除含文件的归档会话确认提示与鉴权 | 单测/集成/UI | `GET /v1/sessions/:sessionId/archive-impact` 挂载在单工作区提前返回之前，先验 Bearer，单工作区缺 catalog 返 501，校验原始 ID 为已归档普通根（拒绝子代理/side chat/活动会话 409、未知 `404 SESSION_NOT_FOUND`）；扫描不跟软链、不建目录、不吞权限错误；弹窗处理加载中/失败兜底/0 文件不提文件/“统计时包含 N 个会话文件”；确认删除保留事务复验并先优雅关闭/确认销毁按 `sessionId` 关联的存活 PTY 再清理目录 | Stage 1 |
| T-S1-07 | Prompt Cache 前缀可复用性校验 | 单测/集成 | 静态 system prompt（主/子代理）不含动态路径、时间戳或会话态；固定日期、角色、模型与工具集时，验证同一会话连续多轮的固定系统前缀 + 已共享历史前缀字节完全一致且无重复 `environment` reminder，并分别验证跨日、Move、`unavailable` 变化行为 | Stage 1 |
| T-S1-08 | 同一实例按回合选择全局或项目配置 | 集成 | 全局与 A 各定义同名 MCP 工具 `report`，各返回可区分的标记；给技能、代理、指令和 MCP 资源/提示词也设置可区分的内容。无工作区会话在首条消息前、工具刷新和设置重载后，均只取全局定义，历史 `default/` 的测试 MCP 连接数为零。在同一 A 实例让两条会话并存，其中一条移出 A 但仍在原目录执行。下一轮分别实际调用 `report`，移出的返回全局标记，仍绑定的返回 A 的标记；重载后再调用，结果仍各自正确。覆盖技能列表与执行、代理选择、指令和 MCP 资源/提示词，再验证跨 Move 的旧回合及其子任务仍用开跑时选定的视图 | Stage 1 |
| T-S2-01 | 双区按目录懒加载、大目录并发与边界校验 | 集成 | `root=workspace` 与 `root=session` 仅返回单层直接子项（目录优先 + 忽略大小写自然排序 + 原始名称平局规则，仅对入选项做限并发 `lstat` 并支持取消，跳过平台存在但协议禁止的名称）；未绑定工作区访问 `root=workspace` 返回 409 `WORKSPACE_NOT_BOUND`；Stage 2 与 Stage 3 联合合入并覆盖历史嵌套文件（如 `nested/text.html`） | Stage 2 |
| T-S2-02 | 路径安全、句柄防 TOCTOU 与软链接/SVG 防护 | 单测/集成 | URL query 由 HTTP 层一次解码、JSON body 原样校验：合法字面 `%` 正常通过，所有非法路径（`../`、反斜杠、Windows 盘符/UNC/保留名/ADS、越界软链）均被拦截；读取/下载复用已验证 `FileHandle`（`O_NOFOLLOW \| O_NONBLOCK` + `dev/ino` 复验，保留“父目录替换恢复”与“读取中文件替换”回归）；图片仅认魔数栅格图并有界读完复验再交付，SVG/HTML 强制走文本预览；`download=1` 认证 `fetch` 受 200 MiB 上限保护、以初始句柄大小限长不追读尾部、发首字节前复验并在失效/意外 EOF 时中止流、无 URL token | Stage 2 |
| T-S2-03 | 非递归实时监听、双实例切换与端到端 SSE 收敛 | 集成 | 监听当前激活可见 Tab 展开目录与预览父目录；单次保存 500 ms 内经顶层 `files.changed`（无 SSE `id`、贯通 Server/SDK/Web；持续写入按 1,000 ms 最大防抖等待单列，区分 SSE 到达与预览完成）；服务端校验绑定代次、文件代次及正安全整数 `revision`（同 revision 同负载幂等，到期/切绑定使在途提交票据失效）；覆盖握手空窗仅改一次、同大小同 mtime 原子替换、同 `clientId` 双连接/切会话/双实例 Move 慢请求、监听请求一直未返回或失败时仍能列目录、预览和切回窗口读到最新内容。只在首次读取后、监听就绪前改一次文件，随后不再保存：当前监听就绪后自动补读已展开目录和当前预览，先发请求迟到也不能覆盖新版；全部连接过期后 watcher 数为 0 | Stage 2 |
| T-S2-04 | 系统监听失败时的浏览、恢复与取消 | 集成 | 在订阅仍有效时让系统监听暂时无法建立，或让已建立的监听报错、目录改名后同名重建。普通列目录和预览仍能读取。中断期间只保存一次，之后不再改文件；恢复后每个仍订阅的客户端收到一次补读通知并读到新内容。根目录无可监听父目录时也覆盖有限退避；耗尽后停止定时重试，下一次聚焦/重同步可恢复。分别验证取消、Move、连接彻底过期与实例销毁后，迟到重试不会重装旧监听。缺失的 scratch 根仍不因监听而创建 | Stage 2 |
| T-S2-05 | 外部打开目标探测、安全拉起与本地门禁 | 单测/集成 | macOS/Windows/Linux 仅在服务端保存实际可启动原生路径（Windows 仅有 `.cmd` 需解析验证对应 `.exe` 否则隐藏），客户端只接收 `{ id, label }` 与可空 `revealLabel: string \| null`；`shell: false` 透传含空格/逗号/Unicode 路径且无注入；本地门禁对齐 `isLoopbackHost(options.host)` + Bearer（非回环有效凭据返 `403`，缺应用返 `400 OPEN_TARGET_UNAVAILABLE`，不轻信 `Host` 头）；紧邻 `spawn` 前复验会话绑定 | Stage 2 |
| T-S2-06 | 命令安装版升级时旧网页切到新版 | 跨版本集成 / 手工 | 保持旧网页打开并预览会话中的 `reports/result.csv`，升级安装包并重启后台。旧网页自动刷新，或在自动刷新受限时显示刷新提示；进入新版后能从目录树打开原文件，升级期间不误报已删除。另覆盖侧聊有未发草稿时不强制刷新、普通网络断线仅重连 | Stage 2 + 3 |
| T-S2-07 | 搬家只作废旧文件操作 | 后端集成 / Web 联调 | A、B 各有内容不同的同名文件。分别走普通 Move 和带排队消息的 Move，在 A→B→A 的第一次 A 发出慢请求。让旧请求分别在服务器接收前、处理后交付前及客户端接收时迟到，验证旧列表/预览/图片不显示、下载不保存半份文件、旧监听不安装、旧打开请求不启动应用。迟到的文件事件也不刷新当前面板。验证成功 Move 才换代，提交失败保持原代次，重启后旧代次无效。旧文件代次仅同步 Files；当前会话的聊天流、批准和停止仍可用 | Stage 2 + 3 |
| T-S2-08 | 搬家后刷新、侧栏重开和新标签仍可控制旧回合 | 跨实例集成 / 浏览器 | 让 A 等待批准，在另一窗口将会话移至 B。即使 B 没有磁盘变化，原窗口仍能切到 B 的文件；随后修改 B 的同名文件，经原 SSE 连接读到 B 的新内容，新终端的工作目录也是 B。对刷新网页、从侧栏重开、新标签打开三种入口分别验证：批准只放行 A 的原请求，另起独立回合验证停止只作用于 A。A 结束后下一轮在 B。再模拟接回时回合刚结束，重查一次选中有效目标；A 暂不可达时显示可重连状态，B 不收到 A 的批准或停止 | Stage 2 + 3 |
| T-S2-09 | 监听清单乱序与文件范围变化分别处理 | 协议 / 集成 | 在同一绑定及文件代次连续提交清单：同号同内容幂等；同号异内容和旧号返回 `409 WATCH_REVISION_CONFLICT` 与 `lastRevision`。旧清单继续生效，客户端用更大的修订号重提当前清单。搬家前的清单返回 `409 FILE_SCOPE_CHANGED`，刷新文件上下文后重订；两种错误均保留原聊天连接。单独换掉客户端绑定，验证旧鉴权/绑定票据仍按既有规则拒绝 | Stage 2 + 3 |
| T-S3-01 | 右侧栏双栏布局、窄栏实测降级与多开状态保留 | 组件/手工 | 新用户默认 600 px（最大 960 px，不按 Tab 改宽污染偏好）；`ResizeObserver` 实测 `< 560 px` 切单栏并由 `narrowView` 恢复；`+` 多开 `Files` Tab 切 Tab 或收起侧栏后不丢 `expandedByRoot`/`preview`/`narrowView`，切回后台 Tab 可先显示缓存，同时读取目录与预览；监听恢复后自动补读一次；默认隐藏 `.git`/`.DS_Store` | Stage 3 |
| T-S3-02 | 切换开关显隐与 Move/Remove 预览清理 | 组件 | 绑定工作区显示 `[ Workspace \| Session ]`；无工作区与“移出工作区”隐藏开关；Move 提交或 Remove 后立即按文件代次失效旧缓存、在途请求与 Blob 并清空 `root=workspace` 预览与展开状态（覆盖 `A→B` 未开新回合与 `A→B→A` 迟到请求），绝不悄悄显示另一项目同名文件 | Stage 3 |
| T-S3-03 | 无感实时刷新、图片零闪烁与 Markdown 安全预览 | 组件/集成 | 无手动刷新按钮；握手空窗改一次与同大小同 mtime 替换均正确更新（父目录命中直接重读选中预览，以内容接口 404 判删）；文本保留旧内容、图片等新 Blob 到再替换并释放旧 URL；工作区 Markdown 相对链接转 `openFile(ref)`、外链 `noopener`、禁用远程/相对 `<img>`；SVG 走文本源码；宽栏切文件焦点留树不抢焦点 | Stage 3 |
| T-S3-04 | 一级分组右键菜单、键盘入口与下载/外部打开 | 组件/手工 | 对齐 `Menu.tsx` 一级分组菜单 + `Shift+F10` + 行悬停 `⋯`；复制三项、认证 `fetch` 下载（体完整且绑定有效才保存，含 > 200 MiB 及无桌面环境 `revealLabel === null` 提示）、动态 `Open in` 与可空 `revealLabel` 全部正常；绝无编辑/改名/删除或 `Ask in side chat` | Stage 3 |
| T-S4-01 | `Attach as context (@)` 异步跨区通道与边界保护 | 组件/集成 | `Workspace` 用相对路径、`Session` 一律用绝对 POSIX 路径（区分展示路径与 HTTP `FileRef.path`），统一编码器覆盖空格/中文/反引号（长反引号围栏）/Windows `C:/...`/换行符；经 `AppController.attachToComposer()` 返回 `Promise` 保留原草稿与 `/skill` 徽章并补前后空格定位光标；正确处理 `retainedSendText`、`disabled`（弹 Toast）、`queuedEdit`（插入当前排队编辑框）与 IME `compositionend` 期间切会话返回 `"cancelled"` | Stage 4 |

## 4.3 集成边界

- `ohbaby-agent` ↔ `ohbaby-server`：会话执行目录推导、归档删前文件计数、终端 `sessionId` 解析。
- `ohbaby-server` ↔ OS 文件系统与桌面应用：`fs.watch` 生命周期、跨平台软链接与外部应用进程拉起。
- `ohbaby-server` ↔ `ohbaby-web`：HTTP 懒加载接口、watch 订阅同步、既有 `/v1/events` SSE 断线重连与重新订阅。

## 4.4 回归清单

改造完成后必须确保以下既有能力零退化：

1. 已绑定工作区的普通会话（工具执行、权限审批、Git 状态识别、会话换项目、`Remove from workspace`）行为不变。
2. 对话消息中的超长工具输出与子代理报告链接仍可正常打开查看（即使 `subagents/` 和 `tool-results/` 不出现在 `Files` 树中）。
3. 现有右侧栏其他 Tab（`subagents`、`backgroundTasks`、`terminal`、`sideChat`）的切换、拖拽排序、全宽展开与收起不受影响。
4. 现有 `Cmd+K` 全局会话搜索、`/` 命令面板、`/skill` 徽章与草稿持久化不受影响。
5. 全量既有单测、集成测、类型检查（`typecheck`）与 lint 保持通过。

## 4.5 验收标准（发布门）

| 项 | 标准 | 如何验证 |
|---|---|---|
| 类型与静态检查 | 全部 workspace 包 `typecheck` 与 `lint` 零错误 | `pnpm typecheck` 与 `pnpm lint` |
| 自动化测试 | 新增测试全部通过，既有全量测试零回归 | `pnpm test` |
| Stage 1–4 功能闭环 | 表 4.2 全部用例逐条通过，无高危遗留项 | 自动化测试记录 + 真实浏览器走查 |
| 视觉与交互对齐 | 符合 [03 视觉验收口径](../../../ohbaby-web/2026-11-27-dual-workspace-files/03-ui-layout-style.md) 与 [08 前端验收](../../../ohbaby-web/2026-11-27-dual-workspace-files/08-test-acceptance.md) | 桌面宽屏 + 窄栏截图核对 |
| 文档对齐 | 实施后由独立验收会话产出 `05-implementation-acceptance.md` 核对偏差 | 对照本目录 `02`、`04` 及双侧设计文档 |

## 4.6 对抗性审查要点（红队视角）

| 攻击面 | 风险场景 | 防御设计 | 残余风险 |
|---|---|---|---|
| **工作区软链接越界与 TOCTOU** | 恶意仓库在目录里放一条指向 `~/.ssh/id_rsa` 的软链接，或在校验与打开之间替换目录/文件 | `PathGuard` 统一交付已验证打开的 `FileHandle`（`O_NOFOLLOW \| O_NONBLOCK` + `dev/ino` 复验），读取/下载全程复用该句柄；`workspace` 软链接目标必须严格落在规范化 `workspaceRoot` 内 | 仅列表展示链接条目名本身；外部 GUI 进程二次解析路径存在极窄 OS 竞态，已在文档明示 |
| **第三方仓库预览渲染攻击（SVG / Markdown）** | 恶意仓库放入含脚本的 `evil.svg`（借同源 `blob:` 读首页内联 Bearer token 调终端 RCE）或在 `README.md` 放入外部跟踪图与相对跳出链接 | 图片预览严格仅认魔数栅格图（PNG/JPEG/GIF/WebP），**SVG 与 HTML 强制走纯文本源码预览**；工作区 Markdown 拦截所有 `<a>`（相对链接转 `openFile`，外链 `noopener`）并禁用远程/相对 `<img>` | 仍允许已安全净化的纯 Markdown 文本渲染 |
| **外部打开命令注入与远程绕过** | 恶意文件名包含 `$(...)`、引号、逗号或 `-` 标志；或非回环监听时伪造 `Host` 头尝试远程拉起本机程序 | 固定白名单原生可执行文件（Windows 仅认 `.exe` 禁直接起 `.cmd`）+ `shell: false` + 平台安全参数；门禁对齐 `isLoopbackHost(options.host)` + Bearer（不轻信 `Host` 头），且紧邻 `spawn` 前复验会话绑定 | 特定编辑器自身若存在命令行参数解析漏洞需依赖编辑器更新 |
| **SSE 断线、双实例 Move 或并发导致泄露与串事件** | 同一 `clientId` 多连接、Move 期间 `current`/`pending` 双实例并发或频繁切 Tab 造成 watcher 泄露或旧会话事件串流 | 服务端按绑定代次、文件代次和订阅修订号原子提交，Move/Remove 主动失效旧订阅；回收挂到 SSE Hub “最后连接彻底过期”钩子，单客户端硬上限 64；前端仅监听激活可见的 1 个 `Files` Tab，重连与切 `clientId` 时可独立读取；当前监听恢复后补读一次可见目录与预览 | 极端高频切换在 5 秒过期窗口内可能短暂保留旧句柄，到期自动回收 |
| **首次运行/子代理恢复/压缩回退到 `default/`** | 全新会话首次执行时 sandbox 先 `stat(cwd)` 失败，或历史持久化子代理 `workdir`/手动压缩仍拿 `projectRoot` 当 `cwd` | 拆出 `prepareExecutionDirectory()` 在 sandbox/PTY 启动前安全校验并创建；在统一 run admission 处收敛全部入口并用集成测试覆盖全新首跑、首开终端、旧 `workdir` 恢复与 Move 后 `send` | 未来新增 run 入口时须遵守 `projectRoot` 与 `executionDirectory` 分离约定 |

### 后端复审补充用例

- T-S1-02、T-S1-08：同一实例上保留两个会话，只解绑其中一个。分别从 Web 命令菜单、命令执行和 TUI RPC 核对技能。把另一个会话设为活动会话，再编辑队列、回退旧提示。主代理和子代理实际读取各自范围的模型配置。只修改项目 MCP 时，全局连接保持可用。两个工作区同时刷新同一版全局 MCP 配置，只建立一轮新连接。两次技能扫描按相反顺序完成时，菜单保留较新结果。普通工具读取内部产物按现有策略审批。
- T-S2-01、T-S2-02、T-S2-05：独立嵌入且没有全局目录表时，从已选中根会话取得真实项目目录。没有权限读取时返回 403。客户端在下载响应头送出前断开也要关闭句柄。探测外部应用及拒绝打开时检查缓存和内容类型保护响应头。
- T-S2-07、T-S2-08、T-S2-09：A 的旧回合等待审批且已有排队消息时来回搬家，旧文件代次失效、旧任务可控、队列可以继续。若搬家失败，原下载完整结束，期间唯一一次保存仍会触发补读。目录只改大小写时，按所在卷的规则验证相同目录的监听可恢复并复用句柄。
