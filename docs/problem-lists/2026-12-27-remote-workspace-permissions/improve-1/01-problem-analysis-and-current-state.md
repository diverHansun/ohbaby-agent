# 01 · 现状与问题

基线为 2026-12-27 的 main `6fc2a90d`。复现实验使用当时的 `1ffeda43` 和树莓派上已安装的 Linux ARM64 执行器 0.1.26。对比 `v0.1.26`，这两次主仓库快照的远端执行、工具调度、Shell、Permission、Sandbox 和 Rust 执行器相关代码无差异。目标行为见 [00](00-discussion.md)。

## 问题对照表

按 P 编号查 [02 的修复阶段](02-optimization-plan-and-change-scope.md) 和 [04 的同号复测](04-test-and-acceptance.md)。标为「对照」的行用来排除误诊，标为「风险」的行是在调整权限后必须验证的情形。

| 编号 | 现象或风险 | 主责模块与关键入口 | 阶段 | 复查重点 |
| --- | --- | --- | --- | --- |
| P01 | 对照 · 普通 SSH 账号能读系统信息，不能进 `/root` | SSH · `bindTargets`、`remoteFsId` | S1 | 设备、账号、连接状态不变 |
| P02 | 对照 · 设备节点打不开、命令缺失、管道掩盖退出状态 | 远端系统、Bash · `remoteProcess` | S1 | 保留实际错误、输出和退出码 |
| P03 | 文件查询先报工作区外，三档均到不了审批 | TargetBinding、Remote Files · `acquire`、`request` | S2 | 普通读取跨目录，不增加写根 |
| P04 | List、Glob、Grep 与个人 Files 浏览范围不同 | 搜索 · `remoteSearch`、`searchFilter`、`sshFiles` | S2 | 过滤敏感项，不可读后代不丢掉其他结果 |
| P05 | 风险 · 放开读取后凭据别名、自定义数据目录与其他会话临时文件可能混入结果 | Sandbox · `sensitiveResources`、`classifyResources` | S2 | 敏感单次审批与本人临时目录例外 |
| P06 | Bash 的 `cat` 被拦，`df` 没有提取路径，显式工作目录另受限制 | Shell、进程 · `extractShellPathFacts`、`prepareShell`、`spawn` | S3 | 路径和命令起点分别核对 |
| P07 | `ls -l` 和 `ls -la` 审批不同，常用系统查询误审 | Permission · `isDefaultApprovalCommand`、`commandPolicy` | S3 | 结合参数、重定向和整条命令 |
| P08 | 直接脚本与项目任务有免审分支，Git 也能间接运行项目脚本 | Permission、Shell · `commandPolicy`、`resolveShellExecutionTarget`、`inspectGit` | S3 | 读脚本和执行脚本区别处理 |
| P09 | 同一设备已加两个目录，从第一个发起时看不到第二个的写授权 | 会话、Sandbox · `workspaces`、`coveringRoots` | S4 | 按目标判断，不切换默认目录 |
| P10 | 外写提前失败，批准单文件与远端建目录、提交的范围不一致 | 文件授权、Rust · `authorizedFiles`、`Upload::publish` | S4 | 只改获批目标，保留版本冲突 |
| P11 | 风险 · 从一个目录操作另一个目录时，实际依赖的授权可能已撤销 | 会话、调度、传输 · `checkAccess`、`ExecClient.pump` | S4 | 移除、同路径重加、排队与断线 |
| P12 | `/proc/cpuinfo` 成功返回空内容 | Rust Read · `read_file::run` | S5 | 报告 0 字节仍有正文 |
| P13 | 温度文件报缓冲区未填满 | Rust Read · `read_exact` | S5 | 报告 4096 字节，实际 6 字节 |
| P14 | 设备型号末尾一个零字节触发二进制拒绝 | Rust、TS 文本检查 · `text_prefix`、`read` | S5 | 单字符串与真正的二进制分开 |
| P15 | 风险 · 动态内容与静态文件长度、游标、编辑版本不兼容 | 协议、Read · `ResponseState`、`page`、`createReadTool` | S5 | 能力协商、截断与通道复用 |
| P16 | `not sent` 容易和系统拒绝混淆，写入结果可能未知 | Scheduler、远端写核查 · `envError`、`verifyRemoteWrite` | S1、S4 | 区分查询、执行、拒绝和未知 |
| P17 | 模型提示、旧验收和已绑定会话仍沿用单目录假设 | 提示、工具说明、会话入口 · `createEnvironmentReminderProvider` | S6 | 新旧会话一致，不触发重新授权 |
| P18 | 风险 · 同码不同来源，准备、执行、实时与历史可能给出不同解释 | Exec、Scheduler、SDK、Web/Desktop、TUI · `Error::frame`、`appendToolResult`、`toolResultPart`、`resultBody` | S1、S6 | 复用原错误入口，前后端显示一致，避免错误的登录或重试提示 |

## 复现记录

原 Windows 会话的 11 次调用来自用户分享的分析。其中 6 次报告工作区越界，包含 4 次 Bash 和 2 次 Read。本次没有再次读取 Windows 数据库或导出文件，不能据最终等级推定每一次调用的等级。以下是同设备独立实测。

- **直接 SSH。** 普通账号可列出 `/`、网卡，读取系统版本、设备型号和温度。查看 `/dev/vcio` 属性成功，节点归属 `root:video`，权限为 0660，当前账号不在该组。跟踪 `vcgencmd measure_temp` 确认打开设备返回 `EACCES`，程序退出 255。没有缺失节点的证据。`sensors` 在当前环境找不到，原记录中管道末端的 `head` 退出 0。
- **原始调用。** 用 [createToolHost](../../../../packages/ohbaby-agent/src/execution/remote/host.test-utils.ts) 和实际 SSH 管道连接已安装程序。仅选用户主目录，三档分别调用 4 次 Read、List、Grep 和 3 次带路径的 Bash，27 次均被宿主拦截。已发生连接和元数据请求，未发出目标正文、列表、搜索或命令请求。`df -h / && free -h` 在 Full access 可运行。
- **两组对照。** 临时把测试根改为 `/`，以及只在测试进程替换查询、读取和搜索能力并保持主目录，两组都能用 `cat` 读取型号和温度。后一组 `pwd` 仍在主目录，普通系统文件、网卡列表、Glob 和 Grep 成功，列出 `/root` 收到远端系统错误。三项 Read 异常仍在。审批回调仅记录进入人工或 AI 审核，不代表真实审核结论。未测正式 UI、生产会话恢复和写入。
- **证据范围。** 远端实际读取了 1037 字节 CPU 信息，温度当次是 6 字节，型号末尾是 `00`。长度和温度会变，验收不固定数值。本机 Linux 的 [readFilePage](../../../../packages/ohbaby-agent/src/tools/utils/read-file-page.ts#L150) 也依赖文件长度，只有源码证据。

### S2 补充对照 · 本机与本地执行器管道

在 macOS arm64 的隔离临时目录中，用 [createToolHost](../../../../packages/ohbaby-agent/src/execution/remote/host.test-utils.ts) 选 w1，x 是未选中的同级目录。读取文本用相对路径，其余四个工具用绝对路径。宿主另备临时会话媒体目录供 ViewImage 存图。审批回调只计数并拒绝，不调用真实审核模型。以下为当前实现的基线，未经过真实 SSH 连接。

| 条件 | 实际观察 | 可复查的位置 |
| --- | --- | --- |
| 普通 Read、ViewImage、List、Glob、Grep 各跑三档 | 本机 15/15 成功，执行器管道 15/15 在宿主失败，均无人工或 AI 审核。工作区内 Read 对照在两组的三档均成功 | 失败为 `Workspace w1, not sent: Path outside selected workspace`。管道仅收到 fs.path 和 fs.stat，未收到文件正文、枚举、搜索或创建目录请求 |
| w1 内放模拟 .env、.env.example | 前两档直接 Read .env 各进入一次对应审核，拒绝后未发送 fs.read。List 和 Glob 均可列 .env 名称。Grep 只匹配模板。Full access 的 Read 和 Grep 可读模拟敏感内容 | 验证名称与按内容命中是两种操作。模板只豁免文件名规则 |
| 普通目录下嵌套 foo/.ohbaby | 执行器回执 restricted=true，Glob 输出遗漏受限提示，Grep 有提示 | [Glob](../../../../packages/ohbaby-agent/src/tools/glob.ts#L113) 只看输入 filter.restricted。应消费本次返回值。这里是直接工具与管道对照 |
| 临时目录内有不可读的普通子目录 | List 可见子目录名。Glob、Grep 均以 EIO 和 Directory traversal failed 结束 | [遍历](../../../../packages/ohbaby-exec/daemon/src/search.rs#L483) 把不同遍历故障转成同一种错误，后端不能只看 EIO 决定跳过 |

**测试环境。** 现存调试执行器握手版本为 0.1.25，源码要求 0.1.26，首次两个管道用例均在版本检查处停止。使用本机缓存的 Rust 工具链在独立临时目录按锁文件离线构建 0.1.26，保留版本与摘要校验，重跑 [search.e2e.test.ts](../../../../packages/ohbaby-agent/src/execution/remote/search.e2e.test.ts) 的 2 项均通过。另有 [files.test.ts](../../../../packages/ohbaby-agent/src/execution/remote/files.test.ts) 8 项通过。未替换原调试程序，未部署到设备。

### S3 补充对照 · 只测是否进入审批

在 macOS arm64 临时目录复用 [createToolHost](../../../../packages/ohbaby-agent/src/execution/remote/host.test-utils.ts)、[PipeFixture](../../../../packages/ohbaby-agent/src/execution/remote/pipe.test-utils.ts) 和上面的执行器 0.1.26。两组分别为 20 和 16 例，含重复对照。每例各跑本机和执行器管道的三档，共 216 次调度。使用模拟脚本、清单和 .env。第一组不给 Git 仓库信息，第二组仅本机的 readGit 模拟返回 w1 为仓库根。

人工和 AI 回调只记录并拒绝。替换 [registry.start](../../../../packages/ohbaby-agent/src/tools/bash.ts#L463)，通过 beforeSpawn 复核后立即截停。下表的「直达」表示没有审批且到了这个截停点。两组本机模拟 spawn 计数均为 0，执行器只收到 fs.path 和 fs.stat。没有运行样例命令、项目脚本、Git 或钩子，没有连接真实 SSH。下表概括有代表性的结果。

| 样例 | 本机 | 远端适配链路 |
| --- | --- | --- |
| `ls -la`、`cat a.txt`、`pwd` | 三档直达 | 三档直达 |
| `ls -l`、`df -h /`、`free -h`、`uname -a`、`whoami`、`uptime`、`hostname`、`cat a.txt` 接管道 `wc -l` | 前两档各审一次，Full access 直达 | 同左 |
| `cat ../x/a.txt`、`cwd=x` 后 `pwd`、`cd ../x && ls` | 三档直达 | 三档均在宿主报 `Path outside selected workspace`，无审批 |
| `printf sample > ../x/log` | 前两档各审一次，Full access 直达 | 三档同样提前失败 |
| `cat task.js`、`./task.js`、`node task.js`、`pnpm test`、`npm run build` | 三档直达，查看与运行的结果相同 | 同左 |
| `cat .env` | 前两档各审一次，Full access 直达 | 同左。此处只有模拟数据 |
| `git status` | 有无仓库信息都三档直达 | 缺少 readGit 仍三档直达 |
| `git commit -m sample` | 无仓库信息时前两档各审一次。有仓库根时三档直达，模拟查询仅收到 `rev-parse --show-toplevel` | 前两档各审一次，Full access 直达 |

另跑 [evaluator.unit.test.ts](../../../../packages/ohbaby-agent/src/permission/evaluator.unit.test.ts#L547) 95 项和 [exact.unit.test.ts](../../../../packages/ohbaby-agent/src/permission/exact.unit.test.ts) 2 项，当前版本均通过。其中旧断言要求普通项目任务免审。实施 S3 时要更新这一预期，同时保留删除、敏感和不确定目标的单次审批测试。以上结果只验证现有审批路径，不能据此推断命令可执行、权限已修复或设备上装有这些程序。

### S4 补充对照 · 跨目录预览与断线核查

在 macOS arm64 的隔离目录中复用 [createToolHost](../../../../packages/ohbaby-agent/src/execution/remote/host.test-utils.ts) 及执行器 0.1.26。w1 与 w2 同属一台设备、同一会话，x 在工作区外。w1、w2、x 各放一份普通文件。分别对本机和本地执行器管道测试内置 Write 的 8 种 `dry_run` 和 Edit 的 5 种 `dry_run`，每种各跑三档，共 78 次。人工和 AI 回调只计数并拒绝。拦截建目录和提交，管道仅允许 fs.path、fs.stat 和 fs.read。所有预览的实际建目录和文件提交请求均为零。

| 测试内容 | 本机当前行为 | 远端适配链路当前行为 |
| --- | --- | --- |
| 分别以 w1、w2 为起点，预览自己目录下的普通文件 | Write、Edit 三档成功 | 同左 |
| 从 w1 以相对、绝对路径预览 w2 的同一文件 | 12 次成功，无审批 | 12 次均报 `Path outside selected workspace`，连文件正文都没有请求 |
| 从 w1 预览 x 下的现有文件，或用 Write 预览 x 下需新建父目录的文件 | 前两档分别进入人工、AI 审批，Full access 成功 | 9 次均在宿主提前失败，未到审批 |
| Write 预览 w1 下缺两层目录的新文件 | 三档成功，无目录创建 | 同左 |
| Write 预览 w1 下名为 .env 的新文件 | 前两档分别审批，Full access 成功 | 同左 |

**核查记录。** 用临时数据库、模拟文件系统和 [submitRemoteWrite、verifyRemoteWrite](../../../../packages/ohbaby-agent/src/services/remote-writes.ts#L66) 分别注入未发送、已发送但不可能提交、可能提交三种异常。前两次没有留下 pending，第三次保留一条记录，库中不含模拟正文。关闭再打开数据库后，换根会话、工作区、文件系统或路径都在读取文件前被拒。内容不同仍待核查，内容相同标为 verified。两者都明确保留原写入结果未知。核查没有再次写入。这里模拟了传输结论，未制造真实 SSH 断线。

**当前回归测试。** [ExecClient](../../../../packages/ohbaby-agent/src/execution/remote/client.test.ts) 32 项、[会话绑定](../../../../packages/ohbaby-agent/src/services/session/remote-workspace.integration.test.ts) 8 项通过。用仓库的 E2E 配置另选 [host.e2e.test.ts](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts#L647) 中 3 项，覆盖首次写入审批期间文件出现、已存在文件变化、登记后发出前撤权，均通过。未运行其余 33 项。以上只说明现有实现，未验证新协议、真实跨根提交或设备联调。

### S4 补充复审对照 · 精确授权与预览入口

- **S4-2。** 用本机临时夹具先采集目标缺一层父目录的事实，再创建测试目录与文件，采集同一路径已存在的事实。给已存在文件的 Write 模拟记住精确授权，重放两份事实给 decideTool。现有实现对两份事实都返回 allow，换成 Edit 返回 ask。这个对照只测试授权匹配，没有删除目录或提交工具写入。
- **S4-3。** 将同一文件包装为只读授权后，分别调用 [resolveWritablePreview](../../../../packages/ohbaby-agent/src/tools/utils/text-files.ts#L549) 和 [resolveWritableFile](../../../../packages/ohbaby-agent/src/tools/utils/text-files.ts#L519)，两者都返回 `Read-only authorization`。说明仅修改 Permission 的操作类别会使预览失败。需同步调整目标解析。

### S5 补充对照 · 动态长度、末尾零字节与旧端能力

树莓派的实际结果见本页前面的 SSH 复现记录。此次在 macOS 的临时目录用五组人工文本隔离验证两个位置。第一组调用实际 [readFilePage](../../../../packages/ohbaby-agent/src/tools/utils/read-file-page.ts#L93)，只在当前测试进程模拟路径和文件句柄报告的长度。第二组向 [ResponseState](../../../../packages/ohbaby-agent/src/execution/remote/protocol.ts#L203) 和 [remoteFiles.readPage](../../../../packages/ohbaby-agent/src/execution/remote/files.ts#L405) 注入模拟的旧协议回执，内容用实际字节、EOF 为真，版本长度保留模拟值。未连接真实 Linux 或 SSH。

| 样例 | 声明长度 / 实际字节 | 本机当前读取器 | 宿主收到模拟旧协议回执 |
| --- | --- | --- | --- |
| CPU 信息样例 | 0 / 10 | 没有调用正文 read，返回空内容，还带有文件版本 | `Inconsistent read receipt` |
| 温度样例 | 4096 / 6 | 读到 6 字节，再读到 EOF，误报文件变化 | `Inconsistent read receipt` |
| 型号样例，末尾一个 NUL | 8 / 8 | 当作二进制文件拒绝 | 同样拒绝 |
| 普通空文件 | 0 / 0 | 正常空内容 | 正常空内容 |
| 普通文本 | 6 / 6 | 得到 `1: plain` | 得到 `1: plain` |

这两组是独立验证。第二组特意模拟「执行器已经读对、仍沿用旧回执」的情况。[现有校验](../../../../packages/ohbaby-agent/src/execution/remote/files.ts#L292) 要求原版本长度、分块范围和 EOF 一致。若只改 Rust 读取循环，宿主仍会调用 [protocolError](../../../../packages/ohbaby-agent/src/execution/remote/client.ts#L511)。这不是原设备已经出现过的断链记录。

**兼容性对照。** 本机管道连接 macOS arm64 执行器 0.1.26，未声明 fs.readSnapshot。尝试该操作得到 UNSUPPORTED、sent=false，随后同通道的普通文件仍读到 `1: HELLO`。单独向现有 validateHello 提供含新增能力的模拟握手，解析成功。尚未验证新旧实体版本的全部组合。

**当前回归测试。** [Read](../../../../packages/ohbaby-agent/src/tools/read.unit.test.ts) 26 项、[协议](../../../../packages/ohbaby-agent/src/execution/remote/protocol.test.ts) 14 项、[远端文件适配](../../../../packages/ohbaby-agent/src/execution/remote/files.test.ts) 8 项，以及 [文件管道](../../../../packages/ohbaby-agent/src/execution/remote/files.e2e.test.ts#L62) 选取的 4 项分页、跳行、UTF-8、CRLF 和游标对照均通过，共 52 项。其余 8 项管道用例未运行。以上为现有静态读取的回归基线，不能作为新快照实现的验收结果。

## 客户端与审批对照

在当前代码上用合成输入调用以下函数。未向设备发请求，也没有运行示例命令。这组结果用于判断 S6 需要改哪些接口。

| 对照 | 当前结果 | 影响 |
| --- | --- | --- |
| [toUiPermissionRequest](../../../../packages/ohbaby-agent/src/adapters/app-events/permission-projection.ts#L28) 分别输入主、子代理的 `pnpm test`，每组再分可记住和单次两种情况 | 预先提供的命令、目标与任务变更提醒均完整保留在 description。command 保持原值。可记住的两组才有 allow_always。单次两组提供不含提醒的摘要，仅有单次批准与拒绝 | S6-3 沿用现有字段。此处验证传递能力，提醒仍需由上游生成。[Web](../../../../apps/ohbaby-web/src/ui/permissions/ApprovalPanel.tsx#L53) 仅去掉与命令或其模式重复的首行，[TUI](../../../../packages/ohbaby-cli/src/tui/dialogs/permission-dialog.tsx#L105) 对整个说明换行。窄屏及重开仍需实际核对 |
| 给 [projectToolUiOutcome](../../../../packages/ohbaby-agent/src/adapters/ui-state/tool-ui-outcome.ts#L21)、[projectToolResultDetails 与 projectSshCode](../../../../packages/ohbaby-agent/src/adapters/ui-state/tool-result-details.ts#L3) 输入同名 write、同一句 `Access denied.`，来源分别为 builtin、mcp 和缺失 | 三组均为 failed，错误文字相同，均无 details 与 sshCode。把错误改为两行并给 mcp 输入加上自报的 hasErrorSummary，三个函数的结果依然相同。失败写入本来就不能投影成功差异。现有 [UiToolResult](../../../../packages/ohbaby-sdk/src/contract/snapshot.ts#L233) 无法表达一句话是否经过宿主安全处理 | S6-4 不能凭工具名、存在 details 或首行格式决定信任。实验只比较这几个函数的输出，未模拟完整执行链 |
| 给可信内置 grep 输入匹配数 0、扫描未完成和显示受限 | 三个值都进入 search 详情。[TUI](../../../../packages/ohbaby-cli/src/tui/components/message/parts/tool-display.ts#L87) 已分别提示，[Web 工具卡](../../../../apps/ohbaby-web/src/ui/conversation/tool-card.tsx#L143) 的折叠摘要仍从输入生成 | S6-5 复用已有字段。过滤范围和快照重读语义仍需工具正文说明 |

**S6 源码复核。** [decideTool](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L350) 将实际路径写入摘要，再按审批依据筛选目标。AI 的 [prepareReview](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L78) 还会取得操作列表。用两条合成操作复核，一条从 `/app/link` 指向 `/other/item`，另一条写入已有覆盖的 `/app/log`。人工摘要只有 `write /other/item`，AI 输入同时有原路径和两条操作。该测试检查事实投影，不代表 Write 工具会一次写两个文件。另有[通用目标提醒](../../../../packages/ohbaby-agent/src/services/reminder/environment.ts#L180)调用 remoteWriteLines 时未传有效目录列表，不能只核对 SSH 分支。

**S6 复审补测。** 在临时 HOME 下用合成参数调用现有函数。将任务变更提醒放进共享摘要后，[prepareReview](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L66) 的 summary 和 operation 都带上了 Always allow。可见该提醒应在人工请求确定可记住后才追加。Web 现有[折叠分支](../../../../apps/ohbaby-web/src/ui/permissions/ApprovalPanel.tsx#L248)同时隐藏正文与按钮，展开时再呈现二者。

对同一个合成写入错误，把核查编号只放进 output。[模型序列化](../../../../packages/ohbaby-agent/src/core/context/serializer.ts#L327)在 error、aborted 两种记录里都保留了编号。先经 [cancelledAfterToolReturn](../../../../packages/ohbaby-agent/src/core/tool-scheduler/output-guard.ts#L122) 转换，则仅剩错误文字与原 metadata，编号丢失，合成的摘要标记仍在。测试没有实际写入文件、启动命令或请求 AI 审核。

**绑定变更对照。** 直接用合成路径调用 [replaceDirectories](../../../../packages/ohbaby-agent/src/services/session/remote-binding.ts#L131)。起点为 `w1=/app`，另选 `w2=/data`。交换排列后两个编号不变。移除 w1 并提交，再次添加 /app 得到 w3。由此可区分重排和重新授权。这个本机函数测试没有连接 SSH，也不能证明本机工作区已经有相同的授权标识。

**提示与部署。** [SSH 环境说明](../../../../packages/ohbaby-agent/src/services/reminder/environment.ts#L121) 明确要求留在单根或临时目录。[共用路径参数](../../../../packages/ohbaby-agent/src/tools/utils/text-files.ts#L34)、[List](../../../../packages/ohbaby-agent/src/tools/list.ts#L40)、[Glob](../../../../packages/ohbaby-agent/src/tools/glob.ts#L41)、[Grep](../../../../packages/ohbaby-agent/src/tools/grep.ts#L107) 仍笼统提示外部路径可能审批。[Full access 文案](../../../../apps/ohbaby-web/src/i18n/locales/en.ts#L32) 只举工作区文件。[部署逻辑](../../../../packages/ohbaby-agent/src/execution/ssh/deploy.ts#L388) 在特定升级失败时能退回已验证的执行器。新旧会话提示与实际能力须分别核对。

**现有回归。** 临时 HOME 和 TMPDIR 下运行 [04 的客户端基线](04-test-and-acceptance.md#客户端基线)，初次 13 个文件、270 项通过。S6 复审时纳入权限、结果交付、远端协议与工作区测试，重跑共 21 个文件、425 项通过，包含前一组。未实施新行为，未做真实客户端、真实 AI 审核或 SSH 联验。

## 代码链路与已有约定

| 既有约定 | 当前实现 | 差异与影响 |
| --- | --- | --- |
| [确认会话后固定设备](../../../plans/2026-12-22-improve-09-remote-workspaces/improve-1/00-discussion.md#L33) | [bindTargets](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/session-workspaces.ts#L114) 固定本轮默认 ID，动态取目录列表。[remoteFsId](../../../../packages/ohbaby-agent/src/services/session/remote-binding.ts#L186) 依据指纹和账号区分文件系统 | P01、P09、P11。已有目录 ID、撤权信号和断开状态。仅靠路径或 accessVersion 不能识别所有目录重加 |
| [Sandbox 普通读取免审](../../2026-12-16-sandbox-boundary/improve-1/00-discussion.md#L21) 与 [Exec 单根限制](../../../ohbaby-exec/client/host-integration.md#L78) | [TargetBinding](../../../../packages/ohbaby-agent/src/execution/targets.ts#L141) 仅给选中目录和本会话 scratch。远端 [request](../../../../packages/ohbaby-agent/src/execution/remote/files.ts#L228) 在 [decideTool](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L320) 之前拦截路径，Rust [within](../../../../packages/ohbaby-exec/daemon/src/paths.rs#L24) 再核对实际目标 | P03、P10。查询、读取、写入共用一个根。直接改为盘根还会误触发 `ensureScratch` |
| [敏感资源单次审批](../../2026-12-16-permission-policy/improve-1/00-discussion.md#L165) | [个人浏览](../../../../packages/ohbaby-agent/src/host/ssh-files.ts#L40) 可用盘根，工具 [search](../../../../packages/ohbaby-agent/src/execution/remote/search.ts#L139) 仍传选中根。[敏感资源](../../../../packages/ohbaby-agent/src/sandbox/denylist.ts#L72) 会按目标 home 判断部分凭据，远端未提供完整的 sensitiveLocations | P04、P05。用户的浏览权限不能直接转给 Agent。递归搜索还依赖 [搜索过滤](../../../../packages/ohbaby-agent/src/sandbox/search.ts#L58)；[Glob](../../../../packages/ohbaby-agent/src/tools/glob.ts#L99) 判断完整性只看 stopReason，提示只看输入过滤条件。Rust [目录遍历](../../../../packages/ohbaby-exec/daemon/src/search.rs#L485) 出错可能终止搜索 |
| [Shell 与文件操作同权](../../2026-12-16-sandbox-boundary/improve-1/00-discussion.md#L31) | [路径参数](../../../../packages/ohbaby-agent/src/shell/path-args.ts#L6) 包括 cat、ls，未列 df。[免审判定](../../../../packages/ohbaby-agent/src/permission/default-approval.ts#L31) 依赖具体拼法。[项目任务](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L259) 和 [直接脚本](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L307) 有不同分支。[会话精确授权](../../../../packages/ohbaby-agent/src/permission/matcher.ts#L366) 已包含命令、工作目录和目标路径 | P06–P08。工作目录只决定进程起点，静态预检无法保证脚本运行后的每次访问 |
| [已批准的目标要复核](../../../ohbaby-exec/client/host-integration.md#L86) | [文件授权](../../../../packages/ohbaby-agent/src/sandbox/authorized-files.ts#L100) 包装路径解析，底层 fs 仍另用 root。[Rust 提交](../../../../packages/ohbaby-exec/daemon/src/write.rs#L107) 会比较请求开始与提交时的规范路径及版本 | P09–P11。宿主批准到 Rust 首次解析之间仍有时间差。已有检查不等于核对宿主批准时的父目录身份 |
| [协议能力和回执](../../../ohbaby-exec/dfd-interface.md#L75) | [Rust 读取](../../../../packages/ohbaby-exec/daemon/src/read_file.rs#L134) 依赖静态长度、定位和精确读满。[客户端](../../../../packages/ohbaby-agent/src/execution/remote/files.ts#L291) 按版本长度检查 EOF。[Read](../../../../packages/ohbaby-agent/src/tools/read.ts#L89) 记住可供修改的版本 | P12–P15。直接放宽一端会使另一端拒收，协议错误还可能中断同一通道上的其他任务 |
| [远端写入核对](../../../ohbaby-exec/client/host-integration.md#L123) | [envError](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L177) 给准备错误加统一前缀。[核查记录](../../../../packages/ohbaby-agent/src/services/remote-writes.ts#L154) 绑定原会话、工作区、文件系统和路径。[环境提示](../../../../packages/ohbaby-agent/src/services/reminder/environment.ts#L121) 仍要求留在单根内 | P02、P16、P17。错误文案和模型指令都会影响后续判断 |

P08 需要同时检查 Git 与等待审批的脚本。本仓库的 [pre-commit](../../../../.husky/pre-commit#L1) 会启动 lint 和 typecheck，[Git 分支](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L280) 对已确认仓库的普通提交没有检查这些任务。本机 [local.ts](../../../../packages/ohbaby-agent/src/execution/local.ts#L83) 提供 readGit，远端 [remoteProcess](../../../../packages/ohbaby-agent/src/execution/remote/process.ts#L22) 只提供 shellPath 和 spawn。[inspectGit](../../../../packages/ohbaby-agent/src/sandbox/git.ts#L145) 在缺读接口时不会把仓库标为已核实。另一个差异在审批等待期，[boundaryIdentity](../../../../packages/ohbaby-agent/src/sandbox/facts.ts#L271) 比较文件身份，未比较脚本内容版本。原地改写与换掉文件需要分开测试。

## P18 的现有错误链路

- **来源信息。** [Rust 错误帧](../../../../packages/ohbaby-exec/daemon/src/protocol.rs#L11) 当前只发编号、错误码和诊断文字。[路径范围校验](../../../../packages/ohbaby-exec/daemon/src/paths.rs#L24) 和真实系统权限不足都能产生 EACCES。仅凭该码不能断定 SSH 账号无权限。
- **宿主转换。** [ExecClient](../../../../packages/ohbaby-agent/src/execution/remote/client.ts#L435) 区分回执和失联，但 [prepareCall](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1620) 与 envError 都可能给不同失败加上 not sent。工具执行异常另有处理。现有 [结果序列化](../../../../packages/ohbaby-agent/src/core/tool-scheduler/result-content.ts#L4) 会保留 details，不能在其中放原始异常对象或未筛选的通道消息。
- **实时与历史。** [实时适配](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/run-stream-adapter.ts#L145) 读取 error.message，[落库](../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L350) 对失败写入 JSON、对取消使用固定文字。[历史适配](../../../../packages/ohbaby-agent/src/adapters/ui-state/persistent-store.ts#L447) 从既有格式取摘要。两路共同使用 [projectToolUiOutcome](../../../../packages/ohbaby-agent/src/adapters/ui-state/tool-ui-outcome.ts#L21)。[工具卡](../../../../apps/ohbaby-web/src/ui/conversation/tool-card.tsx#L242) 已有失败标记和 AI 拒绝行，普通执行失败的原因主要在展开后查看。
- **其他入口。** [SSH 请求失败](../../../../packages/ohbaby-server/src/coordination/ssh-management.ts#L27) 只公开允许的字段。[Files](../../../../packages/ohbaby-server/src/files/errors.ts#L53) 有独立文件状态码。这两个入口与工具卡承担不同用户动作。上述差异为源码观察，界面误报的具体场景待 [E1–E8](stages/S6-integration.md#用户场景验收) 验证。

## 测试缺口与工程约束

规划时运行了现有的权限评估、Sandbox 操作、远端文件、协议、会话工作区和远程工作区集成测试，共 6 个文件、143 项通过。它们验证的是旧行为。例如 [evaluator.unit.test.ts](../../../../packages/ohbaby-agent/src/permission/evaluator.unit.test.ts#L546) 明确要求普通 `pnpm test` 参数免审，和 P08 的新约定相反。

针对 P18 又单独运行了 13 个现有测试文件，283 项通过，覆盖客户端、协议、远端进程、UI 映射、SDK、服务端 Files、Web 与 TUI。两次运行有重叠，不累加。尚未验证改动后的跨层效果。

[宿主联验](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts#L273) 把越界读取与撤权写在同一用例里。[受管执行器用例](../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts#L1223) 又混合验证了个人浏览、本人临时目录和跨目录拒绝。它们能证明旧行为，不能证明新规则。现有管道夹具在同一文件系统模拟两台设备，跨目录可读以后，必须用不同返回内容或请求记录证明没有改投本机。

主要复杂度来自一个目录同时表示执行起点、默认写权限和协议校验范围。动态文件又共用了静态文件的版本语义。修改这些边界时要保留已有的断线处理、版本冲突保护、输出上限和搜索过滤。敏感资源别名解析会增加 SSH 往返，需在同一组调用中比较请求数，避免按每个搜索结果单独往返。
