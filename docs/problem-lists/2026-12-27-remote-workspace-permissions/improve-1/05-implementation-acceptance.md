# 05 · 实施验收

[阶段索引](../README.md) · [S1 设计](stages/S1-session-diagnostics.md) · [整轮验收表](04-test-and-acceptance.md)

## S1 · 会话、诊断与错误处理

2026-12-27 在 macOS arm64 复验。**S1 后端的五个遗留问题均已修复，针对性测试通过。** 本轮没有扩大工作区权限。原始树莓派问题仍要等 S2、S3、S5 联验。

### 五项修复复验

基线为 `c0f0d363`。[合并后独立验收](#合并后独立验收)记录当时的缺陷和对照结果，已在 `6c872a27` 原样保存。以下是 `temp/remote-workspace-permissions-s1-fixes` 修复后的结果。

| 原问题 | 复测证据 | 结果 |
| --- | --- | --- |
| 1 · 取消后新建目录 | [路径解析暂停用例](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts#L1493)在取消或超时结果交付后才放行，等原操作释放资源再读取真实目录 | 两种情况下都只有 `note.txt`。未发送 mkdir 和写入请求。排队取消不会误报已发送。已经发出但未收到回执时，目录状态仍待确认 |
| 2 · 停止时丢失命令输出 | [前台调用](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts#L565)分别在登记完成前、等待最终回执时、输出关闭后和退出前取消 | 原结果保留 cancelled、已收到的输出和退出码。未知退出码不猜测。输出与清理分开说明。超长中文经限长后，结果和模型内容都未超过 64 KiB。迟到回执未改变原结果 |
| 3 · 断线后核查编号只在错误正文 | [真实提交后丢回执](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts#L1121)检查磁盘和日志，另用[会话夹具](../../../../packages/ohbaby-agent/src/execution/remote/session.e2e.test.ts#L345)注入失联 | 同一调用的实时事件、历史和模型结果都有核查编号和禁止重放说明。独立 output 保留说明，错误正文不重复。只发起一次写入 |
| 4 · 工作区错误范围过大 | [目录选择](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts#L199)保留 pi，显式传入已移除的目录编号，再省略编号重试 | 目录失效只影响本次调用，不连接、不回退、不回显参数。省略编号后仍可读取 pi。无默认目录或列表已清空时提示选择目录 |
| 5 · 已提交文件移走后只报 ENOENT | [原路径核查](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts#L1278)分别覆盖已提交与待核查记录、换路径、换会话及核查时拒绝访问 | 先过当前读取权限，按原编号、根会话、起点、文件系统和路径精确匹配。文件移走后保留原结论，待核查记录不被核销。核查阶段遇到 EACCES 仍保留已获准的历史事实，预检拒绝不透露提交结论。普通 Read 仍报 ENOENT |

**代码与审查。** `8819f6ba` 修正目录创建和工作区提示，`eae6d7d0` 修正核查输出与缺失路径，`772dcd3a` 保留前台命令快照，`1a6b93dc` 补齐异常核查和跨层回归。通过 Pi 请 Gemini 4 Carbon High 核查设计，再由 Opus 5.6 High 对抗审查并复核完整差异。模型只读审查，主会话执行测试。复核没有遗留阻塞项。

**验证范围。** 使用本机执行器 0.1.26 和模拟 SSH。相关回归 1,891 项通过，12 项依赖 Windows 或实机的测试跳过。调试版和解包后的 macOS arm64 原生版分别通过同一组 91 项管道测试。Rust 37 项通过，fmt、Clippy、TypeScript 和 ESLint 检查通过。未连接真实树莓派或 Windows 主机，客户端展示留给 S6。

### 合并后独立验收

对照 `1bb5b55a..c0f0d363` 的完整差异和合并前的 [S1 约定](stages/S1-session-diagnostics.md)。合并提交的产品代码与 `19f49797` 相同。本节和下方五个场景保留修复前的验收结论。修复结果见[五项修复复验](#五项修复复验)。

| 约定 | 验收结论 | 证据与剩余工作 |
| --- | --- | --- |
| S1-1 错误来源 | 通过 | [执行器错误帧](../../../../packages/ohbaby-exec/daemon/src/protocol.rs#L24)与 [FrameDecoder](../../../../packages/ohbaby-agent/src/execution/remote/protocol.ts#L125)兼容。新旧解码器都保留请求编号和 EACCES，仅新端识别两种已知来源 |
| S1-2 后端归因 | 常规路径通过 | [remoteFailure](../../../../packages/ohbaby-agent/src/execution/remote/diagnostics.ts#L33)统一生成安全原因。准备、预检和执行仍使用原工具结果。未引入新的公共错误类型或审批机制 |
| S1-3 模型交付 | 部分通过 | 普通拒绝可对照同一 callId。停止时的已知退出和输出见下表第 2 项 |
| S1-4 用户展示 | 后端部分通过 | 宿主生成并过滤内部首行依据。写入核查信息的输出缺口见第 3 项。SDK 标记、折叠和重开界面归 S6-4 |
| S1-5 工作区与预检 | 部分通过 | 失效目标不会触发连接或本机执行。显式 ID 失效的文案见第 4 项 |
| S1-6 命令结果 | 部分通过 | 未启动、非零退出、管道退出和断线有覆盖。收到 exit 后停止仍有遗漏 |
| S1-7 写入时序 | 部分通过 | 内联或末帧、取消、超时及迟到回执已有覆盖。第 1、3、5 项还需补测 |
| S1-8 登录与恢复 | 后端通过 | 只有准备阶段的可信信号能触发登录或恢复。实际选择器和 Files 操作继续由 S6 联验 |

### 五个需要复测的场景

沿用 [host.e2e.test.ts](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts) 的独立目录、数据库、调度器和本机执行器管道，用临时 Vitest 配置注入时序和断言。以下五项预期在合并版本上均未通过。没有改动仓库测试文件。

| 顺序与归属 | 复现方法和观察结果 | 修复后的通过条件 |
| --- | --- | --- |
| 1 · P16，S1-7，优先修 | 写入 `fresh/new.txt`。在 [ensureWritableParent](../../../../packages/ohbaby-agent/src/tools/utils/files.ts#L18) 等待 `targetPath` 时暂停返回，分别取消或让调度器超时，再等原调用交付后放行。交付时只有 `note.txt`，随后发出 `fs.mkdir`，多出空目录 `fresh`。两次均未发出 `fs.writeAtomic` | 在异步解析后、创建下一层前检查本次停止信号，复用现有请求取消机制。停止发生在发出前，不能再创建目录。已发出才按实际回执说明已建或未知。S4 逐层创建时复用此用例 |
| 2 · P02、P18，S1-6 | 沿用 B2 模拟前台 Bash，交付 12 字节 stdout 和 `exit(1)`，暂缓最终回执，再停止。任务记录保留退出码 1 和字节数，原调用经 [cancelExecution](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1307) 后模型只收到 `Tool execution aborted by user` | 保留取消终态，用原任务中已确认的退出码和限长输出补齐原调用。输出完整性和清理结果单列。未知时不虚构退出码，不无限等待尾部事件 |
| 3 · P16、P18，S1-7 | 在 [C3](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts#L1121) 里让执行器真正提交后丢回执，不同时取消。编号和禁止重放说明仍在错误正文，但 [executionFailure](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L260) 没有返回独立的安全 `output`，历史的 `state.output` 也为空 | 普通断线与取消、超时共用同一份写入事实。模型、实时及历史均能找到编号和禁止重放说明，避免同一段在卡片中出现两次 |
| 4 · P01，S1-5 | SSH 仍有有效的 `pi`，显式指定一个已移除的 ID。[prepareCall](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1785) 拒绝且未获取连接，但提示没有有效 SSH 工作区。随即省略 ID 读取成功，返回 `1: pi` | 只说明本次请求的工作区不可用。全部清空时才提示先选择工作区。不要回显未经核实的参数，也不能自动换目录执行 |
| 5 · P16，S1-7 与 S4-8 联验 | 在 `late-success` 用例中确认原记录已提交，再把目标移到同一夹具内的其他路径。按原编号、原路径核查，[Read](../../../../packages/ohbaby-agent/src/tools/read.ts#L86) 在进入 [verifyRemoteWrite](../../../../packages/ohbaby-agent/src/services/remote-writes.ts#L154) 前返回 ENOENT，缺少核查结论和禁止重放说明 | 先执行当前读权限与原绑定校验。能匹配原记录时分开说明当时的提交和当前路径不存在。证据不足时明确当前无法核查、不要重放。不能按新路径迁移编号 |

**对照结果。** 保持同一执行器和测试输入，将 Agent 改动模块切回 `1bb5b55a` 的内容。第 1 项的手动取消和第 2 项在原版本也能复现。第 4 项原本只报告请求的工作区不可用，本轮提示扩大了结论。第 3 项仍能通过错误正文找到编号，不能据此认定写入记录丢失。第 5 项涉及后续核查，原提交没有被撤销。

**工程取舍。** 继续使用现有的调用、后台任务和写入日志。停止点要分别处理尚未发出的操作和已经取得的结果。相邻项目 Pi 的 `write.ts` 在文件操作前后检查取消，`bash.ts` 在取消时保留已有输出。这里可沿用这两个做法，保留 ohbaby 对远端回执与清理的独立判断。无需新增任务表、前端补偿逻辑或自动重试。

### 独立复验范围

- 合并版本的 Agent 及关联回归通过 1,666 项，跳过 6 项，涉及未指定的执行器发行包和真实 SSH 目标。另用 `vitest.e2e.config.ts` 运行 `execution/remote/`，5 个文件、83 项通过。以上数字不含临时补测。
- Rust 1.91.1 使用锁文件构建，测试分组为 21、12、4，合计 37 项通过。首次在 `/private/tmp` 测试时，空文件设置 `02755` 后实际为 `0755`，特殊权限位测试失败。改在当前账号的系统临时目录复核，空文件保留 `02755`，原测试全部通过。
- Agent 的 TypeScript 无输出类型检查、合并差异空白检查通过。分别用两个提交的真实解码器每次送入 3 字节，重放缺省、系统、约束、未知来源四帧，结果符合 S1-1。
- 本次没有连接真实 SSH 设备，也未重做发布包、Windows、真实审核模型或客户端整机验收。下方实施时的测试与复验有重叠，不能相加。子代理与根会话运行编号不同的提醒问题仍留给 S4、S6。

### 实施时的验证记录

文档基线为 `main` 的 `1bb5b55a`。开发分支为 `temp/remote-workspace-permissions`，S1 分支为 `temp/remote-workspace-permissions-s1`。以下为实施方在 `19f49797` 记录的结果。

| 提交 | 验收内容 |
| --- | --- |
| `17b7b2bb` | S1-1 在原有错误帧传递已知来源，保留旧端兼容性 |
| `0a6e45ca` | S1-2 至 S1-5、S1-8 由宿主区分工作区检查、预检和执行，筛选错误与登录提示 |
| `60566745` | S1-6 在原调用和任务中分别保留启动、退出、输出及清理结果 |
| `14abefb8` | S1-7 依据实际交出的写入帧和回执，在取消与超时时说明后果 |
| `19f49797` | 按对抗测试结果修复撤权、取消与迟到回执，核对流式事件、历史和模型输入 |

#### 复现条件与结果

使用普通账号、临时目录和独立数据库。实际启动 `ohbaby-exec 0.1.26`，握手返回协议 1、`darwin/arm64`、`/bin/bash` 和 `processGroup`。能力有 `fs.path`、`fs.stat`、`fs.mkdir`、`fs.readdir`、`fs.read`、`fs.writeAtomic`、`search.grep`、`search.glob` 和 `exec`。握手版本仅代表本次构建。

| 问题 | 怎样复测 | 实际结果 |
| --- | --- | --- |
| P01 | [会话绑定](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/session-workspaces.unit.test.ts)和 [SSH 测试](../../../../packages/ohbaby-agent/src/execution/ssh/openssh.integration.test.ts)切换根会话、账号或主机身份，移除目录或断开 | 授权失效时停止。无有效目标时没有改用本机。只有可信的准备期断开或口令错误能产生恢复、登录信号 |
| P02 | [主机联验](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts)在 `pi` 工作区用 Full access 运行 `file`、`cat`、`status`、`piped` | 普通账号能查到权限为 000 的文件，实际打开返回系统 EACCES。命令自行退出 1 时保留标准错误。不存在的命令经管道交给 head 时保留前段报错和实际退出码 0。下一次读取仍可用 |
| P16 | 默认权限下在 `pi` 对 `workspace`、`preflight`、`execution` 分别注入拒绝。用 `interrupted` 交错触发取消、超时、撤权和最终回执 | 前两次未发 `fs.read`，第三次发出一次。写入区分未提交、已提交和未知。可能提交时保留原核查编号并禁止重放。迟到回执只更新原记录 |
| P18 | [会话联验](../../../../packages/ohbaby-agent/src/execution/remote/session.e2e.test.ts)将默认目录从 w1 切到 w2，在 w2 的实际读取入口注入 EACCES。测试模型为该调用生成唯一编号 `denialId` | 同一个 callId 在实时事件、重新查询的历史和下一次模型输入中都能对应到同一项拒绝。模拟口令、私密路径、原始错误帧和内部摘要标记没有进入模型。SSH 选择器与 Files 沿用原入口 |

[新旧解码器](../../../../packages/ohbaby-agent/src/execution/remote/protocol.ts)分别取自 `1bb5b55a` 和 S1。每次送入 3 字节，连续解析缺省、`os`、`constraint` 和未知来源四帧。两版都保留编号及 EACCES，只有新版识别两种已知来源。另用 [客户端测试](../../../../packages/ohbaby-agent/src/execution/remote/client.test.ts)检查坏帧、普通请求失败和分块写入。

#### 对抗测试

通过 Pi 向 Opus 5.6 High、Gemini 4 Neon High 提供只读源码、差异和测试日志。模型负责提出反例并复核修复，测试由主会话在隔离夹具中执行。两者最后均未报告阻塞项。

- **迟到回执。** 用原编号查询已提交或已核查的记录，返回原有结论，明确本次没有重新比对内容。换工作区、文件系统、会话或路径不能借用原记录。
- **目录与文件分开判断。** 创建目录期间取消，目录结果待确认。建好目录后撤权，明确说明目录已建、文件未提交。工作区本身不可用时，不再声称远端收到过请求。
- **取消与已知结果。** 已发命令收到取消确认，不再记作启动被拒。工具刚返回就停止，仍保留退出码和输出。已提交写入的安全元数据警告也会保留。
- **重启。** 重开数据库，向历史加入一条残留的 running 记录。原实现会隐藏核查编号。修复后仅过滤当前运行中仍活跃的调用。换设备后提醒不带原文件路径和核查命令。
- **未复现的判断。** 无解释器的 B1 用例原本就走预检，未发送 exec。补充断言排除误报工作区检查失败，未改动阶段划分。

#### 验证范围

| 检查 | 结果 |
| --- | --- |
| Agent 权限、沙箱、调度、工具、执行器、SSH、提醒、会话与 UI 适配，以及相关 SDK、服务端、Web、TUI 回归 | 用解包后的本机执行器运行，1,891 项通过，12 项跳过。跳过项依赖 Windows 或真实 SSH 测试设备 |
| `pnpm --filter ohbaby-exec test:pipe` | 83 项通过。将同一提交在临时目录构建成 macOS arm64 原生包，解包后重跑相同的 83 项，全部通过 |
| `pnpm --filter ohbaby-exec test` | 37 项通过。Rust 1.91.1 的 fmt 和 Clippy 检查通过 |
| TypeScript、ESLint、Prettier、Git 空白检查 | 类型检查通过。全仓 ESLint 零错误，保留 296 条既有警告。改动的 TypeScript 文件单独检查无警告，格式检查通过 |

### 后续阶段

五个反例已纳入常规测试。S4 在跨目录写入和逐层创建父目录时复用取消、撤权与核查用例。S6 用同一批反例检查实际显示。

S2、S3、S5 可沿用 [remoteFailure](../../../../packages/ohbaby-agent/src/execution/remote/diagnostics.ts) 和主机夹具。S4 继续验证跨目录撤权、并发写入和重连。子代理与根会话的运行编号不同时，根会话可能提前看到一条尚未确认的写入提醒，需在并发用例中复核。

S6 按 [E1 至 E8](stages/S6-integration.md#用户场景验收) 检查真实客户端。可信首行目前仅由宿主内部记录，SDK 尚未增加 `hasErrorSummary`。本轮使用真实执行器管道、模拟 SSH 连接和测试模型，未连接实际树莓派或 Windows 主机，未做整机发布验收。
