# ohbaby-web 模块设计

> `apps/ohbaby-web` 的模块级设计文档集。本包是 v0.1.6 引入的**轻量 web 端**——把全局 serve 中当前选中 workspace 的 agent backend，通过 daemon 的 `/v1` REST+SSE，呈现为浏览器里的交互式 coding-agent 界面。
>
> 服务端契约/职责见 [`../ohbaby-server/`](../ohbaby-server/README.md)（尤其 [`hono-app/`](../ohbaby-server/hono-app/README.md) 的 web/app 适配阶段）；本目录是 web 前端的模块设计。
>
> **Web Phase 2 导航已实施**：OpenCode 风格“项目 rail → 按需展开的当前项目 sessions → 对话”、持久项目 registry、服务端目录弹窗、hide/reopen 与每项目 session 恢复，以 [`../problem-lists/2026-07-11-opencode-style-web-navigation/`](../problem-lists/2026-07-11-opencode-style-web-navigation/README.md) 为实现与验收记录。旧 workspace `<select>` 已删除。

> **2026-09-27 模块优化规划：** [模块 improve-3](improve-3/README.md)对应[中央 improve-2.1](../problem-lists/2026-09-19-execution-reliability/improve-2.1/README.md)，说明功能拆分、状态归属与关键文件。用户已授权在 `codex/improve-2.2` 实施；本规划修订不代表已经验收。它不是中央 improve-3 的子代理功能阶段。当前文档中的历史结构将在实施完成时按实际代码同步。

## 一句话定位

web 端是 daemon 会话状态的**投影与 adapter**，不持有独立事实源。它是与 CLI 并列的"又一个前端消费者"，共享同一个 `UiBackendClient`/`CoreApiHost` 契约，而非新搭一套架构。

## 文档导航（按设计顺序）

| 文档 | 职责 |
|------|------|
| [`goals-duty.md`](./goals-duty.md) | 目标 / 职责 / 非职责——边界声明，最重要 |
| [`architecture.md`](./architecture.md) | SDK client + runtime façade + store 的单向流；技术栈与权衡 |
| [`data-model.md`](./data-model.md) | web 独有概念（ConnectionState 五态机、ViewState、StreamingMessage、PendingPermission） |
| [`dfd-interface.md`](./dfd-interface.md) | 数据流（引导/建连/事件/命令/重同步）+ 接口语义 |
| [`use-case.md`](./use-case.md) | 四个用例的编排与失败点 |
| [`non-functional.md`](./non-functional.md) | 质量优先级与刻意暂缓项 |
| [`test.md`](./test.md) | 测试范围、关键场景、契约打真 app.fetch |
| [`ui/`](./ui/README.md) | **视图层设计**：组件规格、状态可视化、设计 token、最终屏幕参考 |
| [`ui/slash-commands/structured-overlays.md`](./ui/slash-commands/structured-overlays.md) | `/connect`、`/connect-search`、`/compact` 的结构化 REST + overlay 契约 |
| [`session-archive/`](./session-archive/README.md) | Web-only session 归档语义、REST/API 设计、侧边栏交互与实现计划 |
| [`markdown-mermaid/`](./markdown-mermaid/goals-duty.md) | 助手回答里的 Mermaid 图表：懒加载 Pele、失败退回代码、安全边界与验收（已实施，见 [验收记录](./markdown-mermaid/acceptance.md)） |
| [`markdown-math/`](./markdown-math/goals-duty.md) | 助手回答里的 LaTeX 公式：五种写法、输出中显示、懒加载 KaTeX、安全边界与验收（已实施，见 [验收记录](./markdown-math/acceptance.md)） |
| [`inline-visual/`](./inline-visual/goals-duty.md) | 助手回答里的可交互解释图（`visual` 代码块）：SVG、Canvas 和 Three.js，沙箱 iframe 运行（设计已定稿，尚未实施） |

## 版本范围与当前演进

- **完整交互客户端**的第一刀：**核心会话闭环**——连接 + snapshot 首屏 + SSE 流式消息 + 发 prompt + 权限审批（准/拒，模态 slide-up）+ 中断 run + composer 的 **mode(auto/plan) / 权限策略(default/full-access) 切换**。
- **web-safe slash commands UI**：允许 web-safe passthrough（`/status`、`/help`、`/new`、`/mcps`、`/skills`），补齐 `commands` REST adapter、浏览器端解析/执行、候选面板、Tab 补全、键盘选择，以及只读命令结果的结构化弹层展示；需要 `interaction.requested` 的命令仍不进入 web passthrough。
- **结构化 slash overlays**：`/connect`、`/connect-search`、`/compact` 作为 slash 入口打开 overlay，但 mutation 走结构化 REST（model/search/compact），不加入 raw passthrough allowlist；模型 provider interface 由 server 按 `baseUrl` 推断。
- v0.1.6 不含多项目界面切换、完整 provider preset、interaction 请求。
- v0.1.7 全局单 serve 与 Web Phase 2 已完成：用户级 pid/state、请求级 workspace 路由、显式 directory header、项目 registry、服务端目录弹窗、rail、默认收起的 session sidebar，以及切换后的 client/snapshot/SSE 重绑均已落地。

## 关键决策一览

| 维度 | 决策 |
|------|------|
| 托管 | daemon **同源伺服**静态产物 + 注入 `window.__OHBABY__`（无 CORS、token 不手填） |
| 技术栈 | React + Vite，纯静态 SPA；不上 SSR/路由框架 |
| typed client | `BrowserDaemonClient implements UiBackendClient`；SDK 是业务合同权威，wire wrapper 仅在内部 HTTP helper |
| 状态管理 | `useSyncExternalStore` 手卷外部 store（零依赖、精准订阅） |
| 事件传输 | SSE over **fetch-stream**（非 EventSource，可带 Authorization header + Last-Event-ID） |
| 初始同步 | **SSE 先开 + snapshot 带 seqNum**，只应用 seq>基线的缓冲事件 |
| 进程模型 | web=显式 daemon；默认 CLI 仍 in-process；"终端+浏览器同看 live"靠 opt-in attach |
| 多项目 scope | git-root；**全机一个 serve，按请求显式 directory 路由到 per-scope runtime** |

## 进程模型与"踩坑"对照（重要背景）

web 的引入**不统一 CLI 到 daemon**——那正是 [`../problem-lists/daemon-workspace-scope`](../problem-lists/daemon-workspace-scope/00-index.md)（已归档）和 [`../problem-lists/terminal-daemon`](../problem-lists/terminal-daemon/README.md) P6 踩过的坑。`docs/problem-lists/server` 的 ADR-001 已定：**默认 CLI in-process，daemon 显式入口**。三种运行模式：

- **默认 CLI** = in-process，无 daemon（零改动，无连接可断）。
- **web** = 显式 `ohbaby serve` daemon + 浏览器同源；自带 reconnect/replay/resync。
- **opt-in attach**（`ohbaby --remote-port`）= 终端接到同一 daemon，与 web 共享同一 live 状态。

v0.1.6 真正新增的只有 **web** 这一个；另两种模式已存在。

## 依赖的服务端前置（跨模块，见各文档展开）

本包的设计对 `ohbaby-server` 提出 4 项依赖（server 文档已加指针）：

- **S-A**：`GET /v1/snapshot` 须返回它反映的 **seqNum 基线**。
- **S-B**：**webAssets 静态路由**伺服 `apps/ohbaby-web/dist`。
- **S-C**：向 `index.html` 注入 `window.__OHBABY__`（token/clientId/baseUrl）。
- **S-D**：**git-root scope** + 用户级 `daemon.pid` / `daemon-state.json`（pid 探活 / stale takeover / 精确版本握手）；workspace `/v1` 请求必须显式携带 `x-ohbaby-directory`，由 server canonicalize 后路由到 per-scope runtime。

`/v1` REST/SSE 面已经落地。Server 提供手写信息性 `GET /doc`，但没有 OpenAPI 生成 client 链；跨端一致性由 SDK 类型、transport contract/integration 与真实进程 E2E 保证。
