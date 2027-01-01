# 1. 现状与问题分析

> 行号是 2027-01-01 的快照，基于 main / `7cae71f3`。结论来自阅读代码，没有实机复现。

## 1.1 现状

### 判断蓝点的两个时间

蓝点的判断是“回答的结束时间晚于看过的时间”，这两个时间存在不同的地方：

| 时间 | 存在哪 | 各端是否共用 |
|---|---|---|
| 回答的结束时间 `lastTurnEndedAt` | 数据库的 `run_ledger`，由 `GET /v1/sessions` 带出（`packages/ohbaby-agent/src/services/session/global-query.ts:143`） | 共用 |
| 看过的时间 `seen[id]` | 浏览器 localStorage（`apps/ohbaby-web/src/ui/sidebar/session-seen.ts:25`） | 各存各的 |

### 各端怎么连到数据

| 端 | 界面 | 访问数据 | 现在记已读吗 |
|---|---|---|---|
| Web | `ohbaby-web` | daemon 的 HTTP 接口 | 记在浏览器里 |
| App | Electron 加载 daemon 提供的同一套 `ohbaby-web` | 同上 | 记在 App 自己的存储里 |
| 默认 TUI | `ohbaby-cli` | 进程内直接读写数据库，不经过 daemon | 不记 |
| 远程 TUI | `ohbaby-cli` | daemon 的 JSON-RPC | 不记 |

四种端唯一的共同点是同一个 SQLite 数据库。默认 TUI 和 daemon 可以同时运行（`apps/ohbaby-desktop/README.md`“和 Web 共享数据”）。

### 怎样算看过

`Sidebar.tsx:170` 在页面可见（`document.visibilityState === "visible"`）时，把当前会话的结束时间记为看过，不看窗口有没有焦点。TUI 目前没有检测终端焦点。

### 列表什么时候刷新

`apps/ohbaby-web/src/runtime/index.ts` 的 `watchCatalogTriggers`：窗口获得焦点、页面重新可见、重新连上时立即刷新；页面可见时每 15 秒刷新一次，别的会话在运行时改为 3 秒。

## 1.2 问题清单

| 编号 | 严重度 | 问题 | 证据 |
|---|---|---|---|
| P1 | 高 | Web 看过的回答，App 仍然亮蓝点，反过来也一样 | `session-seen.ts` 只写本地存储；两端的存储互不相通 |
| P2 | 高 | 在 TUI 里跑完并看过的会话，Web 和 App 仍然亮蓝点 | TUI 的轮次写进同一张 `run_ledger`，但 TUI 不记已读 |
| P3 | 中 | 已读共用之后，“可见即看过”会误清所有端的蓝点，例如副屏上没人看的 App | `Sidebar.tsx:593` 的 `pageVisible` 只判断可见 |
| P4 | 中 | fork 会复制旧轮次和原来的结束时间，新会话没有已读记录，旧回答会被当成新回答 | `copy-history.ts:384` 原样插入 `run_ledger` 的行 |

## 1.3 根因

“用户看到哪儿了”是用户的状态，improve-1 把它当成了某个浏览器的状态。这是当时明确的取舍（improve-1 的 C1、C3），在只有一个端时没有问题，多端同时使用时就不成立。

## 1.4 分维度诊断

| 维度 | 现状 | 差距 |
|---|---|---|
| 数据 | `session` 表没有已读信息 | 缺一个各端共用的已读时间 |
| 接口 | 没有上报已读的入口 | Web 和 App 要一个 HTTP 接口，TUI 要一个客户端方法 |
| 判定 | 前端用本地的 `since` 和 `seen` 自己算 | 已读时间到了后端，由后端算更合适，各端不用重复这条规则 |
| TUI | 有当前会话的 `runs` 和 `prompts`（`store/snapshot.ts:85`、`:88`），没有焦点信息。`runs` 不一定包含最近一轮，见 §1.5 第 8 条 | 缺焦点检测和上报 |
| 测试 | `session-seen.unit.test.ts`、`Sidebar.unit.test.tsx` 覆盖了本地记录 | 没有多端共用的用例 |

## 1.5 改动时要注意的现有行为

1. **`session` 表的写法。** `database-store.ts` 的插入、更新和 upsert 都逐列列出字段。新列不在其中，保存会话时不会被覆盖。
2. **列表按 `updated_at` 排序。** 记已读时不能改这一列，否则点开会话就会改变顺序。
3. **数据库版本检查。** 数据库里有程序不认识的迁移时，程序拒绝打开（`services/database/index.ts:267`），提示运行 `ohbaby update`。
4. **刷新和上报会交错。** 上报已读之前发出的列表请求，可能在上报之后才返回，带回旧的未读状态。
5. **列表比当前会话晚。** 当前会话刚答完时，结束时间先出现在会话自己的 `runs` 里，列表要等下一次刷新（improve-1 的 F4）。
6. **可视化内容是 iframe。** 焦点进入 iframe 后，外层窗口收到 `blur`，但 `document.hasFocus()` 仍为真；随后切到别的应用，外层不会再收到 `blur`。
7. **TUI 的终端输入归 Ink 管。** 现有的滚轮支持只旁听输入数据（`hooks/use-transcript-mouse.ts`）。已实测 Ink 8 会吞掉焦点信号 `ESC [ I` 和 `ESC [ O`，不会当成键盘输入。
8. **会话视图里的 `runs` 会漏轮次。** `source-session-projection.ts` 的 `visibleRuns` 只保留正在运行的，以及有消息带着该 `runId` 的。轮次在写出回答之前就失败，或者带着它的消息已经移出视图，都会漏掉。Web 同时看列表里的结束时间，不受影响；TUI 没有全局列表。
9. **daemon 会多次检查数据库版本。** 每加载一个新工作区都会重新执行 `initDatabase`（`ui-persistent.ts:876`），数据库被新版本升级后，旧 daemon 会在这一步报错。
10. **`Sidebar` 里记已读的 effect 只依赖字符串、数字和布尔值。** 列表刷新后这些值没变，effect 就不会重跑。
