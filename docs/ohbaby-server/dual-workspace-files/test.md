# Test Strategy（后端模块测试策略）

> 前置文档：[goals-duty.md](goals-duty.md)、[dfd-interface.md](dfd-interface.md)、[non-functional.md](non-functional.md) ｜ 关联总验收：[04-test-and-acceptance.md](../../problem-lists/2026-11-27-dual-workspace-files/improve-1/04-test-and-acceptance.md)

## 1. Test Scope（测试范围）

遵循仓库既有 Vitest 约定（无独立项目级 `test-blueprint.md`），围绕高风险职责与交互边界组织三层测试：

- **单元测试（`packages/ohbaby-server/src/files/*.unit.test.ts`）**：`PathGuard` 路径与软链接校验、`FileBrowser` 排序与截断逻辑、`ExternalOpenService` 跨平台探测与参数拼装、`FileWatchManager` 防抖/去重/引用计数/上限校验。
- **路由与契约测试（`packages/ohbaby-server/src/protocols/web/routes/files.integration.test.ts`）**：HTTP 状态码、错误码语义、无工作区访问拒绝、SSE `files.changed` 推送、下载响应头与 OpenAPI/SDK 类型一致性。
- **真实文件系统集成测试**：在 `mkdtemp` 临时目录中验证真实 `fs.watch`、原子覆盖写（写临时文件再 `rename`）、目录被删除时的容错与客户端断线 5 秒自动释放。

## 2. Critical Scenarios（关键测试场景）

| 编号 | 场景 | 预期结果 | 对应职责/约束 |
|---|---|---|---|
| B-01 | 绑定工作区会话分别请求 `root=workspace` 与 `root=session` 的根目录与子目录 | 各自仅返回单层直接子项（目录优先 + 稳定平局规则，仅对入选项限并发 `lstat` 并支持取消），`workspaceBound` 准确 | Duties §2 |
| B-02 | 无工作区会话（含新建与“移出工作区”）请求 `root=workspace` | 稳定返回 `409 WORKSPACE_NOT_BOUND`，绝不读取 `default/` 或旧项目目录 | Data Model §3 |
| B-03 | 路径穿越、一次解码字面 `%` 与 Windows 非法形态（`../`、盘符相对路径、UNC、保留名、ADS、尾点尾空格、前缀兄弟目录 `/repo-secret`） | 全部合法字面 `%` 正常通过，所有非法路径返回 `INVALID_FILE_PATH` 或 `PATH_OUTSIDE_ROOT` | Non-Functional §1 |
| B-04 | 句柄防 TOCTOU、软链接差异与 SVG/下载保护 | 读取/下载复用已验证 `FileHandle`（`O_NOFOLLOW \| O_NONBLOCK` + `dev/ino` 复验）；`workspace` 软链仅允许列出且跟随后不可逃逸；`session` 列表跳过软链、直访返 403；图片仅认魔数栅格图、SVG/HTML 走文本；`download=1` 超 200 MiB 返回 `413 DOWNLOAD_TOO_LARGE` | Non-Functional §1 & §2 |
| B-05 | 尝试从 `root=session` 越级访问 `../subagents` 或 `../tool-results` | 被 `INVALID_FILE_PATH` 拦截 | Non-Duties §2 |
| B-06 | 两个客户端监听同一目录；重复、冲突、迟到和清空清单 | 共用一个句柄。同文件代次、同修订号且同负载重复提交，返回成功且不增开句柄。旧修订号、同号异负载均返回 `409 WATCH_REVISION_CONFLICT` 和 `lastRevision`；原清单及聊天绑定有效，客户端递增修订号只重提当前清单。发空集合后旧 PUT 不得重装；新代次先到后旧代次高修订号仍返回 `FILE_SCOPE_CHANGED`。 | 监听协议 |
| B-07 | 原子保存（含同大小同 mtime 替换）与握手空窗触发 | 单次保存 500 ms 内经顶层 `files.changed` 收敛（持续写入按 1,000 ms 最大防抖等待单列，区分 SSE 到达与预览完成）；握手空窗仅改一次与同大小同 mtime 替换均正确更新 | Non-Functional §3 |
| B-08 | 已订阅的目录改名重建，或注入可恢复的系统监听错误 | 首次创建句柄暂时失败及运行中失效均保留合法期望项并计入 `activeCount`。普通读取立即成功。在间隙只保存一次，之后无写入、不再发 PUT；重装后每个仍订阅的客户端各收到一次当前代次的通知并读到新内容。使用可控时钟验证退避和次数上限，共享句柄在最后一个订阅取消后释放，稍后触发的计时器不得重装。未创建的 scratch 计入 `skippedMissing`，永久非法项计入 `rejected`，两者都不增加 `activeCount`。 | 监听恢复 |
| B-09 | 同一 `clientId` 两条连接，以及接收请求后发生搬家 | 一条连接断开时其余连接仍能收到通知。全部过期后清空句柄和重试任务，迟到的 PUT 不得重装。文件代次失效后，未交付的列表或预览不得返回旧内容，下载流中止并关闭句柄，延迟的外部打开不得启动。 | 文件代次与回收 |
| B-10 | 超过单客户端 64 目录 watch 上限 | **整批返回 `400 WATCH_LIMIT_EXCEEDED`**，不新增句柄并保留上次成功集合 | Non-Functional §2 |
| B-11 | macOS / Windows / Linux 编辑器探测、白名单启动与本地门禁 | 服务端保存路径、客户端仅收 `{ id, label }` 与可空 `revealLabel: string \| null`；Windows 仅有 `.cmd` 且找不到 `.exe` 时隐藏；启动参数 `shell: false` 透传空格/逗号/Unicode；验证直接启动的 `spawn`/`error`，以及 macOS 的 `open` 已启动但无法打开刚卸载的编辑器时返回 400 并刷新应用清单；非回环有效凭据返 `403`，缺应用返 `400 OPEN_TARGET_UNAVAILABLE`；紧邻 `spawn` 前复验会话绑定 | Non-Functional §1 & §4 |
| B-12 | `GET /v1/sessions/:sessionId/archive-impact` 鉴权与原始归档根校验（Stage 1） | 挂载在单工作区提前返回之前，先验 Bearer（未授权 401），单工作区缺 catalog 返 `501`；校验原始 ID 为已归档普通根（子代理/side chat/活动会话 409，未知 `404 SESSION_NOT_FOUND`）；不跟软链、不建目录、不吞权限错误 | 02 Stage 1 |
| B-13 | 普通 Move 与带队列移交均覆盖 A→B→A；两个项目准备内容不同的同名文件 | 保持 A 的聊天连接，通过它读取 B 并收到 B 的监听通知，新终端的 `pwd` 是 B。首次 A 发出的 list、watch、open 在第二次 A 才到达时，全部返回 `409 FILE_SCOPE_CHANGED`。已发出的旧结果、文件事件不得写回；文件头、JSON 及 SSE 的代次与当前快照相符。在另一标签页发起搬家，让旧回合保持安静且不改文件；原页面也应从现有会话连接更新到 B 并恢复监听。回滚保留原代次和订阅，daemon 重启前的文件令牌不得用于新绑定。 | 搬家提交边界 |
| B-14 | 从 A 搬到 B 后，刷新网页、新标签打开、从侧栏重新进入会话 | 三种入口分别验收。每种入口分两轮：看到 B 的文件和最新变化后，批准原请求使 A 继续运行；另一轮点停止，只终止 A 的当前回合。接回期间该回合已经结束时重查一次，再按最新归属恢复。A 暂不可达时保留可重连状态，B 不收到原批准或停止。 | 恢复聊天与文件根 |
| B-15 | 正在浏览的项目目录被移走，用户切到会话文件，再恢复项目 | 同一连接请求项目根返回 `404 FILE_NOT_FOUND`，仍可列出聊天的 `scratch/`。项目目录恢复后用原文件代次读到新内容。 | Web F-14 |
| B-16 | 当前聊天移出项目，随后在无项目状态下保存会话文件 | 原 SSE 连接收到 `workspaceDirectory: null` 和新文件代次。订阅会话目录后，实际写入文件会触发 `files.changed`，补读取到写入内容。 | Web F-06、F-11 |

## 3. Integration Points（关键集成点）

1. **`DaemonSseHub` 最后连接过期钩子与定向发送**：集成测试须验证同 `clientId` 双连接不误清、全部连接彻底过期后 `FileWatchManager` 句柄归零且迟到 PUT 不重装。让监听请求挂起或失败，验证目录和预览仍可读取；在普通读取后只保存一次，验证监听恢复后的补读能取得新内容。
2. **双实例工作区切换（`Move to workspace` / `Remove`）与 Stage 2+3 联合合入**：用两个真实实例覆盖 Move 提交即刻切换（普通 Move 与队列移交两条路径）、`A→B` 未开新回合与 `A→B→A` 迟到请求；Stage 2 与 Stage 3 同 PR 联合验收并覆盖历史嵌套文件（如 `nested/text.html`）。共享实例的同名全局/项目配置按 [T-S1-08](../../problem-lists/2026-11-27-dual-workspace-files/improve-1/04-test-and-acceptance.md) 验证实际调用结果。另按 [T-S2-06](../../problem-lists/2026-11-27-dual-workspace-files/improve-1/04-test-and-acceptance.md) 用旧网页跨版本验收升级刷新，验证新版仍可读取原文件。
3. **`POST /v1/terminals` 与 `prepareExecutionDirectory()`**：覆盖“从未跑过 prompt 的新建无工作区会话直接首开终端”（安全创建 `scratch/` + 以 `scratch/` 父目录为边界的 `GIT_CEILING_DIRECTORIES`）、显式传入无效/归档 `sessionId` 返回 404/409（单工作区缺能力返 501），以及永久删除归档会话时按 `sessionId` 优雅关闭并确认销毁关联 PTY。

## 4. Verification Strategy（验证方式）

- 开发阶段：`pnpm vitest run packages/ohbaby-server/src/files packages/ohbaby-server/src/protocols/web/routes/files.integration.test.ts`
- 合入前门禁：`pnpm typecheck && pnpm lint && pnpm test`
- 跨平台手工验证：在 macOS 上实测 `Show in Finder` 与 `Open in VS Code / Grok Build`；Windows 启动逻辑通过参数契约单测与 Windows 环境走查确认。
