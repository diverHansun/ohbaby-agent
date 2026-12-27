# 05 · 实施验收

[阶段索引](../README.md) · [S1 设计](stages/S1-session-diagnostics.md) · [整轮验收表](04-test-and-acceptance.md)

## S1 · 会话、诊断与错误处理

2026-12-27 在 macOS arm64 验收。**S1 后端通过，可以作为后续阶段的开发起点。** 本次没有放宽工作区外的读取或写入权限。原始树莓派问题仍要等 S2、S3、S5 联验。

文档基线为 `main` 的 `1bb5b55a`。开发分支为 `temp/remote-workspace-permissions`，S1 分支为 `temp/remote-workspace-permissions-s1`。验收代码截至 `19f49797`。

| 提交 | 验收内容 |
| --- | --- |
| `17b7b2bb` | S1-1 在原有错误帧传递已知来源，保留旧端兼容性 |
| `0a6e45ca` | S1-2 至 S1-5、S1-8 由宿主区分工作区检查、预检和执行，筛选错误与登录提示 |
| `60566745` | S1-6 在原调用和任务中分别保留启动、退出、输出及清理结果 |
| `14abefb8` | S1-7 依据实际交出的写入帧和回执，在取消与超时时说明后果 |
| `19f49797` | 按对抗测试结果修复撤权、取消与迟到回执，核对流式事件、历史和模型输入 |

### 复现条件与结果

使用普通账号、临时目录和独立数据库。实际启动 `ohbaby-exec 0.1.26`，握手返回协议 1、`darwin/arm64`、`/bin/bash` 和 `processGroup`。能力有 `fs.path`、`fs.stat`、`fs.mkdir`、`fs.readdir`、`fs.read`、`fs.writeAtomic`、`search.grep`、`search.glob` 和 `exec`。握手版本仅代表本次构建。

| 问题 | 怎样复测 | 实际结果 |
| --- | --- | --- |
| P01 | [会话绑定](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/session-workspaces.unit.test.ts)和 [SSH 测试](../../../../packages/ohbaby-agent/src/execution/ssh/openssh.integration.test.ts)切换根会话、账号或主机身份，移除目录或断开 | 授权失效时停止。无有效目标时没有改用本机。只有可信的准备期断开或口令错误能产生恢复、登录信号 |
| P02 | [主机联验](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts)在 `pi` 工作区用 Full access 运行 `file`、`cat`、`status`、`piped` | 普通账号能查到权限为 000 的文件，实际打开返回系统 EACCES。命令自行退出 1 时保留标准错误。不存在的命令经管道交给 head 时保留前段报错和实际退出码 0。下一次读取仍可用 |
| P16 | 默认权限下在 `pi` 对 `workspace`、`preflight`、`execution` 分别注入拒绝。用 `interrupted` 交错触发取消、超时、撤权和最终回执 | 前两次未发 `fs.read`，第三次发出一次。写入区分未提交、已提交和未知。可能提交时保留原核查编号并禁止重放。迟到回执只更新原记录 |
| P18 | [会话联验](../../../../packages/ohbaby-agent/src/execution/remote/session.e2e.test.ts)将默认目录从 w1 切到 w2，在 w2 的实际读取入口注入 EACCES。测试模型为该调用生成唯一编号 `denialId` | 同一个 callId 在实时事件、重新查询的历史和下一次模型输入中都能对应到同一项拒绝。模拟口令、私密路径、原始错误帧和内部摘要标记没有进入模型。SSH 选择器与 Files 沿用原入口 |

[新旧解码器](../../../../packages/ohbaby-agent/src/execution/remote/protocol.ts)分别取自 `1bb5b55a` 和 S1。每次送入 3 字节，连续解析缺省、`os`、`constraint` 和未知来源四帧。两版都保留编号及 EACCES，只有新版识别两种已知来源。另用 [客户端测试](../../../../packages/ohbaby-agent/src/execution/remote/client.test.ts)检查坏帧、普通请求失败和分块写入。

### 对抗测试

通过 Pi 向 Opus 5.6 High、Gemini 4 Neon High 提供只读源码、差异和测试日志。模型负责提出反例并复核修复，测试由主会话在隔离夹具中执行。两者最后均未报告阻塞项。

- **迟到回执。** 用原编号查询已提交或已核查的记录，返回原有结论，明确本次没有重新比对内容。换工作区、文件系统、会话或路径不能借用原记录。
- **目录与文件分开判断。** 创建目录期间取消，目录结果待确认。建好目录后撤权，明确说明目录已建、文件未提交。工作区本身不可用时，不再声称远端收到过请求。
- **取消与已知结果。** 已发命令收到取消确认，不再记作启动被拒。工具刚返回就停止，仍保留退出码和输出。已提交写入的安全元数据警告也会保留。
- **重启。** 重开数据库，向历史加入一条残留的 running 记录。原实现会隐藏核查编号。修复后仅过滤当前运行中仍活跃的调用。换设备后提醒不带原文件路径和核查命令。
- **未复现的判断。** 无解释器的 B1 用例原本就走预检，未发送 exec。补充断言排除误报工作区检查失败，未改动阶段划分。

### 验证范围

| 检查 | 结果 |
| --- | --- |
| Agent 权限、沙箱、调度、工具、执行器、SSH、提醒、会话与 UI 适配，以及相关 SDK、服务端、Web、TUI 回归 | 用解包后的本机执行器运行，1,891 项通过，12 项跳过。跳过项依赖 Windows 或真实 SSH 测试设备 |
| `pnpm --filter ohbaby-exec test:pipe` | 83 项通过。将同一提交在临时目录构建成 macOS arm64 原生包，解包后重跑相同的 83 项，全部通过 |
| `pnpm --filter ohbaby-exec test` | 37 项通过。Rust 1.91.1 的 fmt 和 Clippy 检查通过 |
| TypeScript、ESLint、Prettier、Git 空白检查 | 类型检查通过。全仓 ESLint 零错误，保留 296 条既有警告。改动的 TypeScript 文件单独检查无警告，格式检查通过 |

### 后续阶段

S2、S3、S5 可沿用 [remoteFailure](../../../../packages/ohbaby-agent/src/execution/remote/diagnostics.ts) 和主机夹具。S4 继续验证跨目录撤权、并发写入和重连。子代理与根会话的运行编号不同时，根会话可能提前看到一条尚未确认的写入提醒，需在并发用例中复核。

S6 按 [E1 至 E8](stages/S6-integration.md#用户场景验收) 检查真实客户端。可信首行目前仅由宿主内部记录，SDK 尚未增加 `hasErrorSummary`。本轮使用真实执行器管道、模拟 SSH 连接和测试模型，未连接实际树莓派或 Windows 主机，未做整机发布验收。
