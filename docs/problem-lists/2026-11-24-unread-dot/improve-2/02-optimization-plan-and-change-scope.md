# 2. 优化方案与改动面

> 本文交给实施会话。Web 路径相对 `apps/ohbaby-web/src/`，TUI 路径相对 `packages/ohbaby-cli/src/tui/`，其余相对仓库根目录。

## 2.1 方案总览

把“看到哪儿了”从浏览器搬进 `session` 表。各端在“会话打开且有焦点”时上报，后端在全局列表里直接给出是否未读。

```
Web / App ──POST /v1/sessions/:id/seen──▶ daemon ─┐
远程 TUI ───JSON-RPC markSessionSeen────▶ daemon ─┼─▶ markSessionSeen() ─▶ session.seen_turn_ended_at
默认 TUI ───client.markSessionSeen()（进程内）────┘                              │
                                                                                 ▼
Web / App 侧边栏 ◀── GET /v1/sessions 每项带 unread ◀── 最近一轮的结束时间 > seen_turn_ended_at
```

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| B1 存在哪 | `session` 加可空列 `seen_turn_ended_at INTEGER`（毫秒） | 一个会话一个值，随会话删除；和 opencode 一致 | `app_state` 表：不用迁移，但要自己清理已删除的会话，还要另存起始时间。单独建表：只多一次关联，没有好处 | 迁移不可逆，旧版 CLI 要更新后才能打开数据库（00 D4） |
| B2 存什么 | 看到的那一轮的结束时间，不存“什么时候看的” | 只和 `run_ledger` 的时间比较，不受各端时钟影响；看的过程中又来了新回答，仍然是未读 | 存当前时间：会漏掉刚好同时结束的回答 | 无 |
| B3 怎么写 | 一条 `UPDATE`，取“传入值”和“真实的最近一轮结束时间”中较小的，只在大于已存值时写；不改 `updated_at` | 只增不减，迟到的请求没有影响；异常的未来时间不会让蓝点永远不亮 | 直接存传入值 | 每次写入多一个子查询 |
| B4 谁判断未读 | 后端在列表项上给 `unread?: true` | 规则只有一处，以后 TUI 要显示也能直接用 | 把已读时间交给前端比较：规则要在各端重复 | 无 |
| B5 升级时 | 迁移里把每个会话的已读时间设为它最近一轮的结束时间 | 00 D5。升级时还在跑的轮次，结束后仍会亮 | 存一个全局起始时间：多一个要长期保留的概念 | 升级时还亮着的蓝点会清掉 |
| B6 fork | 复制历史时，把新会话的已读时间设为复制来的最近一轮的结束时间 | 00 D5 | 照抄源会话的已读时间：源会话有未读时，fork 也会亮 | 无 |
| B7 入口 | Web 和 App 用 daemon 级 HTTP 接口；TUI 用客户端方法，远程时走 JSON-RPC。两者调用同一个函数 | 和现有分工一致：归档恢复、移动都是 daemon 级接口；TUI 一直通过 `UiBackendClient` | 只做一个入口：默认 TUI 不经过 daemon，做不到 | 多一个 RPC 方法 |
| F1 本地记录 | `session-seen.ts` 改成只在内存里记本页刚看过的结束时间 | 上报和刷新交错时，旧的列表不会让蓝点闪回来（01 §1.5 第 4 条） | 继续写 localStorage：又有两份记录 | 无 |
| F2 焦点 | `visibilityState === "visible" && document.hasFocus()`，监听 `focus`、`blur`、`visibilitychange`，上报前再现查一次 | iframe 失焦时外层收不到事件，所以不能只信缓存的状态（01 §1.5 第 6 条） | 只监听事件 | 无 |
| F3 上报失败 | 忘掉这次上报；会话还开着时，下一次列表刷新后再报。重试由 `catalog.sessions` 换了新数组触发，不由内存记录的变化触发 | 每次刷新都会换新数组，正好当作重试时机。如果失败后改内存记录会立刻触发重报，daemon 报错时就会不停请求 | 退避重试 | 失败后马上切走，其他端会多亮一会儿，再打开一次就好 |
| T1 终端焦点 | 开启 DECSET 1004，从现有的鼠标解析器抽出共用的序列识别，用它识别 `ESC [ I` 和 `ESC [ O`；初始按有焦点处理；Ink 的 `useInput` 收到按键也算有焦点，滚轮不算 | 复用现有的旁听方式和粘贴保护；不支持的终端一直是有焦点（00 D3） | 另写一个解析器：粘贴和分段处理要重复一遍 | tmux 默认不转发焦点信号，这时可能误清 |
| T2 TUI 何时上报 | 主对话正显示在屏幕上、终端有焦点，并且有新的结束时间。打开会话、回答结束、重新获得焦点、从其他面板返回都会触发 | 和 Web 同一条规则。侧聊、后台任务和子代理面板会盖住主对话，这时不算看过 | 只看当前会话是哪个 | 无 |
| T3 TUI 报什么 | 当前会话的 `runs` 和 `prompts` 里，`succeeded` / `failed` 的最大 `endedAt` | `runs` 会漏掉一开始就失败的轮次（01 §1.5 第 8 条），`prompts` 能补上；B3 会限制过大的值 | 只用 `runs`：用户看到了报错，蓝点却一直亮。让 TUI 也读全局列表：为少数情况多一条数据通道 | 少数情况仍会漏，见 §2.6 |

## 2.3 分阶段实施

### Stage 1：存储和接口

**`packages/ohbaby-agent/src/services/database/`**

- `migrations.ts` 追加一条迁移，编号接在最后一条之后（现在是 `041`）：

  ```sql
  ALTER TABLE session ADD COLUMN seen_turn_ended_at INTEGER;
  UPDATE session SET seen_turn_ended_at = (
    SELECT MAX(r.ended_at) FROM run_ledger r
    WHERE r.session_id = session.id AND r.context_scope_id IS NULL
      AND r.status IN ('succeeded', 'failed')
  );
  ```

- `schema.ts` 的 `session` 补上这一列。

**`packages/ohbaby-agent/src/services/session/`**

- `global-query.ts`
  - 新增 `markSessionSeen(sessionId, endedAt, db?)`，按 B3 写入。“最近一轮的结束时间”复用 `LAST_TURN_ENDED_AT` 的条件，不另写一份。会话不存在时不写入，也不报错。
  - 列表行在 `last_turn_ended_at > (seen_turn_ended_at ?? 0)` 时带 `unread: true`。
- `copy-history.ts`：`copySessionHistory` 插入会话时写入新列，值是复制的 `runs` 里 `succeeded` / `failed` 的最大 `ended_at`，没有就是空。
- `index.ts` 和包的 `src/index.ts` 导出新函数。

**`packages/ohbaby-sdk/src/contract/`**

- `global-sessions.ts`：`UiGlobalSession` 加 `readonly unread?: true`，注释写明搜索结果不带这个字段。
- `client.ts`：`UiBackendClient` 加可选方法 `markSessionSeen?(input: { sessionId: string; endedAt: string }): Promise<void>`。

**`packages/ohbaby-agent/src/adapters/ui-persistent.ts`**：实现 `markSessionSeen`，直接用这里已有的 `db` 调用上面的函数。纯内存后端不实现。

**`packages/ohbaby-server/src/`**

- `protocols/global-sessions.ts`：`toUiGlobalSession` 输出 `unread`；请求体用 SDK 的 `parseMarkSessionSeenInput` 解析，JSON-RPC 共用这一个函数；`endedAt` 必须是合法的时间字符串，否则抛出带 `INVALID_QUERY` 错误码的错误（没有错误码会变成 500）。
- `coordination/session-workspace-move.ts` 的 `GlobalSessionCatalog` 加 `markSeen`，在 `runtime/daemon/main.ts` 接上。
- `runtime/daemon/server.ts`：在 `/v1/*` 分发之前注册 `POST /v1/sessions/:sessionId/seen`。只用 `globalSessionCatalog(context)` 做鉴权，然后直接调用 `catalog.markSeen`，返回 `{ ok: true }`。不加载工作区，不拿会话锁，也不要求客户端绑定这个会话。
- `protocols/jsonrpc/`：`protocol.ts` 加方法名，`rpc-route.ts` 加分支，参数不合法时返回 400 和 `INVALID_QUERY`；`client.ts` 加实现。daemon 做空闲检查时也接受这个方法，和 HTTP 接口一致。
- `app/openapi.ts`：补新接口和 `unread` 的说明。

**会受影响的现有测试**：`protocol.unit.test.ts` 精确比对 RPC 方法列表，`database.integration.test.ts` 精确比对迁移列表；`session-workspace-move.unit.test.ts` 和 `global-server.integration.test.ts` 里的假 `GlobalSessionCatalog` 要补 `markSeen`。

完成定义：04 的 S 组通过。

### Stage 2：Web 和 App

- `api/daemon/global-sessions.ts`：加 `markSessionSeen(sessionId, endedAt)`。
- `runtime/global-layer.ts`、`runtime/index.ts`：把它暴露给界面，和 `unarchiveSession` 同一层。不触发列表刷新。
- `ui/sidebar/session-seen.ts`：删除 localStorage、`since` 和 `storage` 事件的代码，改成 F1 的内存记录。`latestTurnEnd` 移到 `packages/ohbaby-sdk/src/util/turn.ts`，供 TUI 共用。
- `ui/sidebar/Sidebar.tsx`
  - 未读判定改为：列表项 `unread` 为真、不是当前会话，并且本页没有记过同样或更晚的结束时间。
  - `pageVisible` 改为 F2 的焦点判断。
  - 上报的 effect 加上对 `catalog.sessions` 的依赖，每次刷新后重新检查一遍：失败的会重报，从 iframe 切走再切回来漏掉的也会补报（F2、F3）。
  - 上报前跳过不需要的情况：列表说已读，而且没有更晚的结束时间。
- `ui/shell/AppController.tsx`：接上报的回调。
- `dev/mock-scenarios.ts`：给部分会话加 `unread: true`，mock 里的上报接口要能清掉它。

完成定义：04 的 W 组和 B-1、B-2、B-5、B-7 至 B-10 通过。

### Stage 3：TUI

- `hooks/terminal-sequences.ts`：从 `use-transcript-mouse.ts` 抽出识别终端序列的部分，滚轮和焦点共用；粘贴内容里的同样字节不算。
- 新增终端焦点 hook，在 `app.tsx` 使用，和 `useTranscriptMouse` 各用一个识别器实例、各自旁听输入：进入时写 `ESC [ ? 1004 h`，退出时写 `ESC [ ? 1004 l`，返回当前是否有焦点。不是 TTY 时不写，始终视为有焦点。
- 新增上报 hook，在 `app.tsx` 使用：按 T2、T3 调用 `client.markSessionSeen`。同一个结束时间只报一次。必须接住失败并忘掉这次记录，不打扰用户：TUI 拿到的客户端是代理，缺少方法时表现为 Promise 被拒绝，`?.` 判断不出来。
- 侧聊本身不上报，它不在全局列表里。

完成定义：04 的 T 组和 B-3、B-4、B-6 通过。

### Stage 4：同步设计文档

| 文件 | 改什么 |
|---|---|
| `docs/ohbaby-web/redesign-2026-10/06-data-api-and-state.md` | §1 接口表加 `POST /v1/sessions/:id/seen`，`GET /v1/sessions` 说明 `unread`；§3.4 把 localStorage 的说明换成后端已读和焦点规则 |
| `docs/ohbaby-web/redesign-2026-10/04-interaction-and-states.md` | 会话行 `unread` 的“本浏览器还没看过”改为“各端都还没看过” |
| `docs/ohbaby-web/redesign-2026-10/08-test-and-acceptance.md` | 补多端验收条目；单测一行里的“已看记录的读写与合并”按新实现改写 |
| `docs/services/session/data-model.md` | 存储位置表加 `seen_turn_ended_at`，说明它不改 `updated_at` |

四个阶段各自提交。Stage 1 单独上线不影响现有界面。

## 2.4 兼容与迁移

- 新迁移让旧版程序无法打开数据库，会提示运行 `ohbaby update`。发布说明里要写明 App 和 CLI 需要一起更新，更新后重启 App 和 `ohbaby serve`。
- 升级时如果旧的 daemon 或 TUI 还在运行，已经打开的工作区可以继续用。旧 daemon 再打开新的工作区会提示更新，重启后恢复（01 §1.5 第 9 条）。旧进程看过的内容不会上报，用它 fork 出的会话，旧回答可能会亮。
- 远程 TUI 和 daemon 必须是同一版本，否则连不上，所以没有新旧混用的情况。
- 旧的 localStorage 键 `ohbaby.web.session-seen.v1:*` 不再使用，也不清理。

## 2.5 风险与回滚

| 风险 | 应对 |
|---|---|
| 副屏上的窗口误清所有端的蓝点 | 有焦点才上报（F2、T1） |
| 刚看完就切走，旧的列表让蓝点闪一下 | 本页内存记录（F1） |
| 记已读改变会话顺序 | 不写 `updated_at`，有测试（S-4） |
| 终端退出后仍在发送焦点信号，命令行出现 `^[[I` | 退出时关闭 1004；和鼠标模式走同一条清理路径，并覆盖 Ctrl+C 退出（T-5） |
| 默认 TUI 写入时数据库正忙 | 用现有的写入重试；仍失败就忽略。TUI 没有定时刷新，要等焦点变化或下一轮结束才会再报 |

回滚：Stage 2 和 Stage 3 可以直接还原代码。Stage 1 的迁移不能随代码还原，否则程序会拒绝打开数据库；要回滚就保留迁移和新列，只停用读写。

## 2.6 已知边界

- tmux 默认不转发焦点信号，开启 `focus-events` 后才准确。没有信号时按有焦点处理。
- TUI 会漏报一种情况：goal 或后台任务触发的轮次没有 `prompts` 记录，如果它在写出回答前就失败，或相关消息已移出视图，TUI 清不掉蓝点。在 Web 或 App 打开一次即可。
- 焦点在 App 的内置浏览器里时，主界面应当算没有焦点，点回聊天后才清蓝点。这是按 Electron 的机制推断的，要在 B-9 实测。
- `ohbaby run` 的结果直接打印在终端，不算看过，Web 和 App 仍会亮蓝点。这和现在的行为一致。

## 2.7 不在本轮

- TUI 会话列表显示蓝点。后端的 `unread` 可以直接复用，但 TUI 的列表来自另一条查询。
- 手动“标为未读”。只增不减的规则不支持它，到时需要重新设计写入方式。
- 用实时推送代替定时刷新，归“跨会话等待状态”议题。
