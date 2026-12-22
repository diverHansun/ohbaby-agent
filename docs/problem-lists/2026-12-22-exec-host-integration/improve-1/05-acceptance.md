# Improve 06 · 宿主接入验收记录

2026-12-22，macOS arm64，Node.js 24.20.0，pnpm 9.15.0，Rust 1.91.1。分支 `codex/ohbaby-06-tools`，规划快照 `a6fbf298`。下文对应[验收标准](./04-test-and-acceptance.md)。

## 版本和命令

| 提交 | 范围 | 分批结果 |
| --- | --- | --- |
| `78a60ac5` | 06-A 绑定、调度和审批 | 调度、权限及工作区 495 项，管道 25 项通过 |
| `ee29cbb1` | 06-B Bash、任务和失联收尾 | 命令、任务、客户端、数据库及唤醒 465 项，管道 32 项通过 |
| `06365813` | 06-C 写入核查、撤回、复核修正和联验 | Rust 18 项单测及 4 项进程测试，管道 54 项，回归 1942 项，权限专项 437 项通过 |

从仓库根目录运行。回归与专项包含重叠用例，未累加。每批提交前运行了 lint 和类型检查。

```sh
pnpm typecheck
pnpm --filter ohbaby-exec test
pnpm --filter ohbaby-exec test:pipe
pnpm exec vitest run --maxWorkers=2 --minWorkers=1 \
  packages/ohbaby-agent/src/{execution,tools,core/context,core/tool-scheduler,sandbox,permission,services/database,services/file-history,services/reminder,shell-jobs} \
  tests/integration/core/{tool-scheduler-permission,bash-tool-scheduler}.integration.test.ts \
  packages/ohbaby-agent/src/adapters/ui-inprocess/background-task-wakeup.unit.test.ts rewind
pnpm exec vitest run --maxWorkers=2 --minWorkers=1 permission approval
```

回归跳过 3 项。未启用 `OHBABY_COMPACT_REAL_E2E` 的两个真实模型用例及 `OHBABY_SSH_TEST_HOST` 的一个真实 SSH 登录用例。一次三 worker 运行中，SQLite 的 60 ms 排队超时用例收到另一种超时报错。单独复跑 `write-budget.integration.test.ts` 4 项通过，两 worker 整组复跑通过。未放宽时限或改动该用例。

## 管道证据

[宿主测试](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts)由真实工具和调度器调用 Rust 子进程。以宿主提供的受控工作区代替真实会话目录来源，测试内注入暂停、换根及丢回执时机。

| 场景 | 实测 |
| --- | --- |
| A1 | 默认读 `host/note.txt`、指定 `pi`、指定 `test`、再次省略，依次得到 host、pi、test、host。两个目标的文件系统为 `device-pi` 和 `device-test`。离线默认目录报错，显式本机仍可读。无效目标和同名扩展不借用执行器，本机 `ssh -V` 未申请远端使用权。 |
| A2 | 慢请求撤权后，另一设备读到 test，迟到的使用权归零。别名读取在前项预演 Write 完成前未发出 `fs.read`。 |
| A3 | 人工审批中撤权，旧答复返回 revoked。模拟长暂停后点击始终允许，未保存规则。审批中将命令输出路径改成软链，未发送命令也未保存规则，路径不变的对照组保存一次。自动审核更换同名绑定未放行。本机运行期间撤权能中止，启动前复核变更会重新审批。Full access 拒绝相对根和软链根。 |
| B1 | 目标子进程在 `with spaces` 目录打印 `hello\|\|x`，参数采用目标报告的解释器。变量按设置、置空和删除传入，未携带宿主整份环境。模拟无解释器时 Read 成功，Bash 未发送。 |
| B2 | 原调用编号 `unsent`、`unknown` 各投影为一条 `isError=true` 的模型工具消息，分别标注未发送、结果未知，后者保留已知输出。`exited` 保留退出码 0，输出不完整、清理未确认。三者均无重放。 |
| B3 | [延迟回执](../../../../packages/ohbaby-agent/src/execution/remote/process.test.ts)将时钟推进 5100 ms，退出码 7、输出完整、清理未确认。晚到回执只更新原任务清理状态并释放一次，结果时间未变。 |
| B4 | 共用管道时仅断开会话 a，原任务可查，唤醒 0 次。会话 b 完成，a 恢复前新调用失败。[数据库通知](../../../../packages/ohbaby-agent/src/shell-jobs/notices.integration.test.ts)先放 23 个不应唤醒的任务，再放 `ready`，仅 `ready` 进入批次。第一次认领成功，第二次失败。 |
| C1 | 目标 grep、glob、list 未把敏感正文送回，图像快照只存宿主。跨标识续读失败，原标识沿混合换行续读成功。Edit 保留 BOM 和 CRLF。覆盖 256 KiB 加 1 字节的文件只发一次 writeTarget 扫描，最终内容 short，未调用本机备份。 |
| C2 | 首次 Write 等待审批时原地改写或抢先创建，磁盘保留 editor。多级父目录创建后改指，文件未写入。记录失败时只有空目录，未发送文件写入。预演未新增记录。[两个执行器](../../../../packages/ohbaby-agent/src/execution/remote/files.e2e.test.ts)按同版本提交，只有一个成功。 |
| C3 | 同轮 `good` 成功，`lost` 写入 1,225,000 字节后模拟丢回执。重开数据库仍为已保留 1、待核实 1，无文件正文。错设备没有读正文。同长异文完整读取后仍待核实。恢复原字节后同一稳定版本分两次读完，待核实归零，历史结果仍为未知。持久化时撤权未发写入。[客户端](../../../../packages/ohbaby-agent/src/execution/remote/client.test.ts)另测内联帧、末块交出前后的未知标志。 |
| C4 | [HTTP 与 JSON-RPC 契约](../../../../tests/contract/adapters/rewind-files.contract.test.ts)使用数据库里的远端记录，纯远端和混合修改均可离线撤回。强制恢复与 Undo 只触及本机历史，待核实记录跨撤回保留。再次核实后，提醒读取最新状态。 |

## 联合故障场景和边界

同一客户端同时有 A 等待写 `.env` 的审批、B 运行命令、C 分块上传。仅撤 A 时，`.env` 保留 private，B 输出 done，C 写入全部字节。首批进度后同时撤 A 并断管时，B 报结果未知，C 未交出末块，目标仍为 pi，待核实 0 条。新管道重用调用编号 B 后旧会话断开和旧批准均未阻止新任务输出 fresh。

本轮验证了调度器的三种权限路径，以及 TUI、Web、serve 的权限回归和撤回契约。未在 TUI 和 serve 分别用真实设备手动操作完整审批流程。两个远端目录与宿主共用内核，未覆盖异构系统、真实网络断线或机器休眠。原子提交锁只协调遵守协议的进程，外部编辑器和 Bash 不受该锁约束。

## 复审补测

在 `5093c280` 后补测同名工作区的撤销与重新添加。曾复现旧的始终允许和续读游标被新授权复用，以及本机环境直接解析路径时漏掉附加目录和系统目录限制。修正后，同一份目录授权下换调用和租约仍可复用批准，重新添加相同设备、路径和工作区标识后需要再批，旧游标失效。本机附加目录的绝对路径可读，移除后即失去受信范围，会话存储目录仍受保护。

```sh
pnpm --filter ohbaby-exec test:pipe
pnpm exec vitest run --maxWorkers=2 --minWorkers=1 \
  packages/ohbaby-agent/src/{execution,permission,sandbox,core/tool-scheduler} \
  tests/integration/core/{tool-scheduler-permission,bash-tool-scheduler}.integration.test.ts
```

管道 54 项通过，执行与权限回归 751 项通过，真实 SSH 登录 1 项未启用。

## 解包候选复测

`9022fe50` 同步临时分支 `388ccc8f` 后，将 `OHBABY_EXEC_PACKAGE_ROOT` 指向已解包的候选包根目录，重跑上节两条命令和 `pnpm typecheck`。管道 54 项通过，定向回归 751 项通过、真实 SSH 登录 1 项未启用，类型检查通过。管道校验清单并运行 `bin/darwin-arm64/ohbaby-exec`，SHA-256 为 `39ce5864458ce20d700c5740d6ab46b946756963d67f6c0d09fc8517bf215206`。本次只覆盖这份 macOS arm64 程序。
