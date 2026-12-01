# 问题分析与 Chrome DevTools 实测

基线为 Windows x64、Chrome 158、已安装的 Ohbaby 0.1.21。源码对应 `main` 上的发布提交 `370e5160`。实验以独立 profile、数据库和临时工作区启动 daemon，模型使用本地脚本化响应，每轮发出 44 段编号正文和一个完成标记。Chrome 访问回环代理。代理保持生产 Web 和 API 路径，只在指定实验中拦截 `GET /v1/events` 的响应帧；Chrome 中的测量脚本只采样正文、运行按钮和滚动位置。

## 1. 会话贴底但内容停止更新

### 四组对照

| 实验 | DevTools 与代理记录 | 页面结果 |
| --- | --- | --- |
| 正常转发 | 当轮最后一个 `session.changed` 是版本 69。建立选中会话快照后，正文靠事件继续更新。 | 44 段均逐步出现，显示完成标记，距底约 1 CSS 像素。 |
| 第 16 段后停止转发，保持原连接打开 | 18.2 秒内，旧 SSE 仍为 HTTP 200，浏览器最后收到会话版本 96。代理另收到 39 帧但未转发。服务端快照已到版本 131，含第 44 段及完成标记。旧页面没有新建 SSE，也没有重读选中会话快照。 | DOM 和截图均停在第 16 段，距底约 1 CSS 像素，仍显示停止按钮。 |
| 在上组基础上关闭原连接 | Chrome 报 `ERR_INCOMPLETE_CHUNKED_ENCODING`，自动发起新的 `/v1/events`，并读取版本 131 的会话快照。 | 同一页面约 597 毫秒后显示第 44 段及完成标记。 |
| 只丢掉一个会话事件 | 丢弃版本 159，放行后续事件。同一条 SSE 保持打开，浏览器新发起一次会话快照请求，读到版本 160。 | 约 620 毫秒后推进到第 18 段，之后正常完成，最终版本 193。 |

另一次从第 16 段开始停流，持续 17.3 秒后，浏览器最后收到版本 220，服务端已经完成并保存版本 255。放行新连接后，手动刷新同一会话，首屏已读到版本 255，完整正文和完成标记均出现，距底为 0。回环代理没有将拦截过的旧帧补发给原页面。

Chrome DevTools 的 Network 记录用于确认 SSE 请求和 `GET /v1/sessions/{id}/view` 是否真正发生。代理记录转发前后的 `session.changed.version.sessionRevision`，并独立读取同一会话的服务端快照。读取快照的探针经过单独的测试端点，不会改变原页面的会话状态。只记录版本、帧数、编号及完成标记。

### 已确认的故障机制

1. daemon 从会话投影生成 `session.changed`，用 `/v1/events` 发送。打开 SSE 时发出 `hello` 并按需回放，当前实现没有周期性心跳。[会话投影](../../../../packages/ohbaby-agent/src/adapters/ui-state/session-view.ts) · [SSE Hub](../../../../packages/ohbaby-server/src/app/sse-hub.ts)
2. Web 的 `FetchDaemonEventStream` 给建连和等待 `hello` 设置 10 秒期限。收到 `hello` 后取消期限，后续一直等待 `reader.read()`。正常结束或读取异常能进入重连，保持打开但没有新数据的连接不会走到这里。[事件读取与重连](../../../../apps/ohbaby-web/src/api/daemon/events.ts)
3. 收到更高但不连续的会话版本时，SDK 会尝试重读会话快照。新连接的 `hello` 也会启动会话恢复。停流时既没有更高版本，也没有新连接，因此两个恢复入口都没有触发。Network 中的 `Last-Event-ID` 是传输序号，不能与 `sessionRevision` 比大小。[ClientSync](../../../../apps/ohbaby-web/src/api/daemon/client-sync.ts) · [版本检查](../../../../packages/ohbaby-sdk/src/contract/session-view.ts) · [会话恢复](../../../../packages/ohbaby-sdk/src/sync/session-sync.ts)
4. 正文区仍可保持贴底，因为滚动依据页面已经渲染的内容。工作区索引和后台状态可以继续走独立的 HTTP 请求，它们刷新时不等同于当前会话的正文已恢复。[滚动跟随](../../../../apps/ohbaby-web/src/ui/conversation/ConversationStream.tsx) · [运行时的刷新职责](../../../../apps/ohbaby-web/src/runtime/index.ts)

本轮确认的是**已建立的事件流静默停滞时，Web 缺少自动发现和恢复的机制**。注入停流之前无须改动 Markdown 或滚动逻辑就能稳定复现原症状。用户现场首次停流的诱因仍待捕获，包括 daemon 到浏览器之间停止送帧、浏览器读取被挂起，以及连接仍有流量但选中会话的事件没有发布等情况。Mac 上的原始现场未复测。

下一次自然发生时，刷新前同步记录三个量：服务端会话版本、Chrome 最后收到的该会话事件版本、页面 DOM 的最后一条内容与距底像素。服务端版本领先而浏览器版本不动时，沿 SSE 生产、路由和接收检查。浏览器已收到更新而页面不动时，转查事件应用和渲染；DOM 已包含新内容时，转查视口。在 Network 中保留请求记录，刷新后再对照同一会话的快照版本。

## 2. 右侧加号菜单自动收起

前一轮在 Windows 内置浏览器测得，空闲时菜单可正常选中，持续输出时菜单打开约 0.64 秒即收起。事件顺序为点击加号、菜单展开、中央 `.ohb-stream` 自动滚动、菜单收起。只在浏览器里拦住这一滚动事件到达全局菜单监听后，正文继续更新。在记录到 20 次正文滚动后，菜单仍打开，`Subagents` 卡片可以点选。该对照没有修改仓库代码。

`SidePanel` 用加号的位置打开共享的 `Menu`。后者在 `window` 的捕获阶段监听滚动，菜单以外的滚动都会关闭菜单。中央聊天区的滚动不会移动右侧加号，却触发了同一个关闭分支。已验证的代码路径没有平台判断，Windows 可复现，macOS 未验证。[侧栏加号](../../../../apps/ohbaby-web/src/ui/side-panel/SidePanel.tsx) · [共享菜单](../../../../apps/ohbaby-web/src/ui/shared/Menu.tsx)

## 现有测试

`session-sync.unit.test.ts`、`connection-outage.unit.test.ts`、`Menu.unit.test.tsx` 和 `SidePanel.unit.test.tsx` 共 57 项通过。它们用于确认已有的版本恢复和菜单行为，长时间保持 HTTP 200 却停止送帧，以及正文滚动时菜单仍可操作，仍需专门的回归用例。
