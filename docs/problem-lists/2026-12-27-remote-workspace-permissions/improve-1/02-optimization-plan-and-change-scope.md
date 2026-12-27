# 02 · 修复方案与改动范围

[00 的规则](00-discussion.md) 已确认。以下是建议的实施顺序和技术方案，问题编号沿用 [01](01-problem-analysis-and-current-state.md#问题对照表)，每个阶段的出口见 [04](04-test-and-acceptance.md)。

## 设计取舍

以在 `w1=/home/user/app` 执行 `cat /etc/os-release` 为例。设备和账号由会话固定。命令从 w1 启动，目标由远端解析。Sandbox 报告实际读取对象，Permission 放行普通读取。执行器核对本次请求，系统按登录账号权限打开文件。整个过程不会添加 `/etc` 工作区。

| 决策 | 推荐做法 | 取舍 |
| --- | --- | --- |
| 工作区 | 保留本轮起点和目录编号，按同一会话的有效目录判断写权限 | 复用会话数据，需跟踪实际提供授权的目录 |
| 读取 | 查询可解析设备路径，读取或搜索仍限本次核准的对象 | 不把盘根登记成可信工作区，保留敏感检查和实际路径复核 |
| 命令 | Shell 识别操作，Permission 统一裁决，执行前复核 | 无法判断时需要审核，避免根据命令名称猜测 |
| 外写 | 沿用单次调用的文件授权、版本和父目录检查 | 不因写一个文件增加目录权限，缺失父目录需要单独核对 |
| 虚拟文件 | 在现有握手上增加可选的只读快照能力 | 增加一个协议操作，保留旧客户端对静态文件的校验 |

不增加设备信息工具、系统目录授权白名单、设备管理模式、第二个权限引擎或持久化权限副本。参考依据见 [03](03-reference-projects.md)。

## 实施顺序与阶段职责

下表按阶段编号索引。单人建议按 S1 → S2 → S3 → S5 → S4 → S6 推进。S5 可以提前准备协议样例，S6 可以提前准备界面样例。

| 阶段 | 主责 | 问题 | 阶段出口 |
| --- | --- | --- | --- |
| S1 | 会话、调度与诊断 | P01、P02、P16、P18 | 固定复现用例，区分未执行、审批拒绝、系统拒绝和命令返回 |
| S2 | Sandbox、文件与搜索 | P03、P04、P05 | 默认工作区不变，三档能读普通外部文件，敏感读取和递归过滤正确 |
| S3 | Shell、Permission | P06、P07、P08 | 本机与 SSH 共享脚本审批规则，普通查询不误审 |
| S4 | 工作区、文件写入、传输 | P09、P10、P11、P16 | 同设备跨目录写、外写、撤权、断线核查都通过 |
| S5 | Rust 与 TS 读取协议 | P12、P13、P14、P15 | 三项系统读取正确，静态文件和混合版本回归通过 |
| S6 | 提示、文档、端到端联验 | P17、P18、全部问题复查 | 已绑定与新会话行为相同，逐项核对 P01–P18 |

[阶段文档与责任分工](../README.md#阶段实施说明) 展开每个阶段的接口、用例和退出条件。S1 先建立可对照的结果。S2、S3、S5 合并发布前须一起通过，避免放开路径后把实际有内容的系统文件报告成空文件。S4 使用 S2 的路径事实和 S3 的命令判断。S5 可在 S1 后独立验证读取协议，待 S2 接通后再做整机联验。这三项通过后仍需做 S4 的写入回归与 S6 整体验收。不能单独发布缺少配套检查的中间版本。

### S1 · 把失败位置说清楚

保留设备指纹、实际账号、会话归属、角色工具资格和断开检查。没有有效工作区时仍由用户选择，禁止改投本机。SSH 试连与目录浏览不授予工具权限。

| 发生位置 | 工具应报告 |
| --- | --- |
| 选错目标、发送前授权失效、准备失败 | 标明已核实的工作区、失败阶段及尚未执行的目标操作。预检已经查询设备时不声称没有联网 |
| Permission 或 Shell 硬限制 | 说明拒绝依据。人工拒绝、AI 拒绝与审核服务失败沿用不同结果 |
| 远端文件请求 | 区分执行器的路径约束和系统调用错误，给出操作、路径及可用的错误码，不凭 EACCES 猜测需要 root |
| 已启动的命令 | 保留退出码、标准输出、错误输出及完整性。管道整体返回 0 仍保留前序命令的错误，不自动改写管道 |
| 写入中撤权或回执缺失 | 已建目录单列。内联数据或末帧未交出时文件未提交。可能提交且无可信回执时结果未知，保留原编号，不自动重试 |

P16 负责查明执行和提交事实，P18 负责将这些事实带到原有错误处理和展示入口。[S1-1](stages/S1-session-diagnostics.md) 已确认 A 方案，在现有错误帧中用可选 `origin` 区分系统拒绝和执行器约束，旧端保留中性提示。S1-2 至 S1-8 已确认。宿主统一生成安全的 error.message，首行给出简短原因，不在 details 里再建一套远端错误对象。沿用已有错误对象、调用编号和任务记录。缺少证据时标明来源未确定。不要向错误文本加入凭据或文件正文。

### S2 · 普通读取与敏感资源一起验收

[S2-1 至 S2-8](stages/S2-read-and-search.md) 已确认。保留现有 Permission 对普通 read、search 的默认决定，改动集中在远端准备、目标核实和结果返回。

1. **准备阶段只取事实。** 仅对五个读取工具扩大排队、查别名和构造过滤器所需的路径、类型与身份查询。获准后仍要能完成这些查询。盘根不加入 trustedRoots。S4 接入前不放宽写入预检。按目标平台解析绝对路径、相对路径和 `~`。POSIX 用设备根，Windows 用目标本地盘根。沿用现有设备身份，不自动跟随到网络共享或其他设备。跨盘链接无法核实时明确报错。
2. **正文和枚举限定在本次目标。** 保留原路径与规范路径，对两者识别敏感性。复核通过后才允许 Read、ViewImage、List、Glob、Grep 访问相应文件或子树。盘根仅用于必要的元数据查询。正文请求将 root 和 path 都设为获准的规范文件，目录枚举与搜索的 root 取获准的规范目标本身。仅当明确选择盘根作为本次读取目标时才在该请求使用盘根。枚举和搜索按下文 fs.readIdentity 核对打开的对象，复用文件与目录的身份表示。执行器使用 [existing](../../../../packages/ohbaby-exec/daemon/src/paths.rs#L17) 和 canonical_root 再查改指，搜索还要核对规范目标相等。单文件使用 [Input::open](../../../../packages/ohbaby-exec/daemon/src/read_file.rs#L51) 的 noFollow 和 expectedDeviceInode 比对打开后的身份。新旧端均须满足本次约束，不能核实时停止或重新判断，不扩大 root 重试。个人 Files 浏览继续用原入口。文件身份用本次文件事实校验，不要给全部远端工具设置 `expectedReadIdentity`。[searchFilter](../../../../packages/ohbaby-agent/src/sandbox/search.ts#L76) 会据此启用会话工具输出目录的特殊处理。
3. **区分临时目录和普通盘根。** 仅在确实访问当前根会话的 scratch 时准备它。远端 home、受管执行器报告的 ohbabyHome 和项目配置共同参与敏感路径判断。保留本人 scratch 的既有例外，密钥等独立敏感项仍要核对。在放开普通读之前，识别 Linux 进程环境等可能携带凭据的文件，覆盖进程号、self 和实际解析目标。文件工具和 S3 的 Shell 共用这一判断。其他会话的数据按 [03.6](../../2026-12-16-permission-policy/improve-1/00-discussion.md#L165) 处理，访问文件不会得到对方会话身份。个人 Files 的会话临时目录入口仍只认本人。
4. **搜索在远端执行过滤。** 前两档在搜索父目录时跳过受限子树，过滤未获准的敏感正文。List 和 Glob 可以列出普通目录内的 .env 名称，Grep 即使只返回文件名或计数也要在读取前过滤。前两档明确指定敏感目标时单次审核。Full access 按表处理。保留工具自身的忽略目录和输出上限。过滤条件不可表达时不得退回无过滤扫描。明确指定的根或单文件打不开，返回实际失败。递归中遇到不可读后代，保留其余匹配并标明结果不完整，零匹配也要提示。敏感过滤和 I/O 缺项分别标识，不回显敏感项。已流出结果的文件发生变化时，不能保证结果一致就明确报错。取消、授权变化、路径改指和协议错误均不得当作普通跳过。
5. **让工具看到真实的搜索范围。** Grep 和 Glob 都消费执行端回执。区分策略过滤、扫描未完成与显示截断。沿用已有过滤标记与排除字段。仅已确定排除的子树预查被拒时，保留排除并提示受限。无法核实敏感范围时停止受影响的查询。普通后代的目录遍历和单文件打开都检查拒访，漏扫本身不设置 displayLimited。部分扫描按下文能力协商启用，旧组合保留原有显式失败，不能让旧宿主把部分结果显示成全部。

**交付限制。** 查询范围扩大后，准备写入、脚本执行、命令工作目录都可能从提前报错转到 Permission。S2 只开放已覆盖的读取路径。从 S2 起，面向用户的 Read 若遇到需要快照的 Linux 虚拟文本而执行端不支持，必须明确说明缺少能力，不允许回退到依赖静态长度的读取。在 S3、S4 各自完成前，保留对应执行与修改入口的原范围，禁止把通用 `rootFor` 全部替换成盘根。S2 不单独开放写预览。S4 接入后，可信纯预览和显式核查各自重新核实读权限。普通读取不能授权建目录或正式提交。

### S3 · 判断整条命令，包括工作目录和脚本

[S3-1 至 S3-8](stages/S3-shell-and-permission.md) 已确认。下文沿用 [00](00-discussion.md) 的产品规则。[01 的 216 次隔离调用](01-problem-analysis-and-current-state.md) 给出修改前的对照。

- **只读查询。** 在现有 Shell 分析中补齐含路径参数的命令与操作。Permission 在同一个入口判断已验证的参数组合。覆盖 `ls -l`、`ls -la`、`cat`、`df -h /`、`free -h`、`uname -a`、`hostname` 查询形式、`whoami`、`uptime` 及其明确的只读组合。对可以改变系统状态的参数另行分类。不能仅看 readonly 分类。S3-3 采用 B 方案。对参数与目标明确、没有已知解析覆盖的简单查询，信任账号原有登录环境，保留原始命令和登录方式。该信任不能代替 Git、脚本或可复用授权的程序核实。同名项目脚本、覆盖 PATH 和解析不明的情况见 [S3](stages/S3-shell-and-permission.md)。
- **工作目录。** 默认从选中工作区启动。显式 cwd、cd 后的目录、无参 ls 的实际目录都要进入路径和敏感检查。执行器用核准的规范 cwd 校验启动位置。仅更换 cwd 不会给该目录增加写入或执行脚本的授权。
- **混合操作。** 按每段实际参数检查读、写、删除、执行与重定向，整条命令一次裁决。只读管道必须逐段可判定。现有 [isSimpleShellSyntax](../../../../packages/ohbaby-agent/src/shell/analysis/parser.ts#L233) 不将普通管道列为简单语法，不能只扩充命令名。保留不明语法的审核，明确区分文件输出重定向和已有的描述符重定向。递归 Shell 搜索无法落实文件工具的敏感过滤时，按无法可靠判断处理。不预扫子树，不改写用户命令。只返回文件名或计数也可能读取正文。默认命令不能跳过对实际目标和访问范围的检查。保留既有删除、安装和 Git 推送等独立限制。硬限制在 Full access 下也生效。
- **脚本。** 本机和 SSH 同时撤销直接脚本、解释器脚本和包管理器项目任务的工作区免审分支，覆盖新写脚本和 test、build、lint、run 等任务。批准前展示实际命令、工作目录、可识别的脚本或项目清单和显式外写。复核时目标变化则旧决定失效。脚本内部行为无法全面预判，批准执行不等于操作系统隔离。只读查看脚本无需执行审批。

**Git 间接执行。** 在现有 `inspectGit` 结果里区分普通操作、可识别的外部执行和信息不足。先看实际子命令、参数、仓库和相关配置，再由 `commandPolicy` 合并脚本、敏感操作、外写与原 Git 规则，整条调用只审一次。明确只读且不启动外部程序的普通查询直接放行。能触发项目钩子、文件监视器、外部差异比较等程序时按脚本审批。不能可靠判断时按不确定命令处理，不记住。确认没有外部执行的普通暂存或提交仍按原 Git 规则，推送等原有单次限制不被放宽。

内部预检只做受限元数据查询，不得触发钩子或待审命令。缺少远端查询能力时记录事实不足，不能拿本机 Git 配置代替远端，也不能仅因缺少本机接口把所有可证实的只读查询送审。不静默改写用户提交或跳过项目检查。复核时核对仓库、影响本次调用的配置、实际脚本目标与授权。写入 Git 配置或钩子不能授予随后执行的权限。

**SSH 的 Git 事实来源。** 在 `remoteProcess` 补齐现有 `WorkspaceProcess.readGit` 接口，与本机复用受限的查询构造。核实实际 Git 程序后，仅凭参数就能证明无外部执行的普通查询不依赖仓库探测。其余按需使用已有 [exec](../../../../packages/ohbaby-exec/daemon/src/process.rs#L49) 在目标设备调用可信的绝对路径 Git，传固定参数数组，不拼接用户命令。按实际账号、cwd 和生效的系统、全局、仓库配置及 include 取必要元数据，用 Git 本身解析。只取相关键，限制时间和输出，不读取完整配置或返回凭据。预检自身禁用外部程序，核对原配置时不可用预检覆盖值冒充用户配置。可信路径取自目标系统受信安装目录，核对规范路径、文件身份及其与实际命令的解析结果是否一致。不得直接采信项目 PATH、别名或工作区中的同名程序。执行前重查程序身份和相关配置，变化时作废本次判断。没有可信程序路径、无法核对真实执行环境、取值失败或不支持的配置都属于信息不足。执行器不解析 Git 政策。

**重复运行。** 沿用 [exactGrantKey](../../../../packages/ohbaby-agent/src/permission/matcher.ts#L366) 和 [requestApproval](../../../../packages/ohbaby-agent/src/permission/manager.ts#L683)。普通脚本走可记住的审批分支，不能统一标成单次。首次选择 Always allow 后，在同一根会话内，执行环境、影响程序解析的条件、解析后的程序身份、命令、参数、工作目录、文件系统、规范目标、显式输出与所依赖的授权实例均相同才复用。目标包含解析出的脚本或项目清单及显式输出。换目录、换参数、重定向改址或授权失效后重新判断。单次批准和 AI 审核通过不新建会话授权。敏感、动态或目标不完整的调用不得记住。

现有精确授权按命令与目标匹配，不冻结项目内容。包管理器任务按 [03 的对照](03-reference-projects.md#项目任务的授权复用) 取清单规范路径和任务名。两次调用间只改任务定义或 pre/post 脚本正文仍可命中。提示须说明复用范围。即使命令文本不变，程序解析结果、项目或目标变化也要重新判断。两次调用之间同路径脚本内容可能变化，不引入整仓摘要。同一次审批等待期间，除原有身份复核外，还要复核程序身份及其解析条件，比较已识别的脚本、项目清单等直接执行依据的文件版本。原地改写、改指或身份变化时作废这次决定，重新判断，不能先记住旧批准。版本只用于本次复核，不写入跨调用的授权键。SSH 复用 [grantId](../../../../packages/ohbaby-agent/src/execution/targets.ts#L138) 对应的授权实例。本机 [bind](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/session-workspaces.ts#L212) 现在只返回目录路径，需在本机工作区变更生效时使被移除的目录授权失效。不能证明授权连续时重新审批。两端都只把起点及实际依赖目录的授权依据按稳定顺序用于匹配。移除后重加同路径不能复活旧授权。不要把无关目录的排序或整个会话修订号放进键里。

### S4 · 让写入授权跟随实际目标

[S4-1 至 S4-8](stages/S4-write-and-revocation.md) 已确认。现有行为见 [01 的预览对照](01-problem-analysis-and-current-state.md)。调度、Permission、远端写入记录和核查入口继续复用。

**只预览差异。** 对本机与 SSH 上内置 Write、Edit 的纯预览按读取判断，普通目标免审，敏感目标在前两档逐次审核，Full access 按表处理。不获取正式写权限，不建目录，不进入写入日志。正式执行重新判断。只认可信内置工具的布尔参数，不依赖命令名称。排队、路径解析、权限与工具执行共用判断，预览不得调用 resolvePathForWrite。

**同设备多目录。** w1 发起，写入 w2。w1 仍决定相对路径、调用记录和默认目录。w2 提供写入依据。只取同一根会话、同一 fsId 的有效目录，保留二者的目录 ID 和撤权信号。重叠目录优先最具体的有效覆盖。起点失效即停。目标授权移除后，仅在尚未发生副作用且仍有其他有效覆盖时重新计算，不能沿用已撤销的依据或在发送途中切换授权。无关目录的排序变化不应取消当前调用。

**工作区外写入。** 宿主用已有 FileAccess、approvedWrite 和本次调用的权限结果，限定规范目标、原有版本或预期不存在、必要的父目录。审批不能把父目录注册为新工作区。普通外写显式记住时，沿用同一根会话下的工具、操作和规范文件精确匹配，本机和远端均核对实际依赖的起点授权。另需批准新建父目录时，本次文件与目录合并单次审核，不查询或生成可复用的单文件许可。Ask for approval 和 Auto-review 分别进入原有人工与模型审核，Full access 跳过审批但保留目标和版本复核。Shell 的显式写入、复制目的地和输出重定向使用同一审批表。

**建目录与原子提交。** 仅当远端正式写入的规范目标超出起点原有可写范围时，才要求新增的跨根能力。w1 内嵌套 w2 时，选中更具体的 w2 不影响旧端原有写入。没有缺失父目录时不新建目录。缺失时从最近已核实的祖先开始，每次用现有 `fs.mkdir` 非递归地创建已展示的下一层，每次受约束的 mkdir 回执给出新目录的规范路径与身份。宿主复核一致后，把这份身份作为下一层 mkdir 或最后一次 writeAtomic 的预期父目录身份。回执缺失、目录被替换或意外已存在时停止，不能重新取一个同名目录继续。核对新父目录后，文件提交以真实父目录作为 root，路径必须是批准的那个文件。即使最近祖先是盘根，也不允许任意子路径。执行器检查首次解析与宿主指定的规范目标一致，提交锁内再查路径和原版本。[canonical_root](../../../../packages/ohbaby-exec/daemon/src/paths.rs#L80) 能发现根被换成指向别处的链接，但无法识别同路径换成另一真实目录。新增的跨根文件写入要求执行器核对批准的父目录身份，协商方式见下文。检查针对可观察的目标变化，不提供进程隔离或文件系统事务保证。预览不创建目录。已创建父目录后文件提交失败，要说明已发生的副作用。

**撤权和未知结果。** 复用现有信号与发送前检查。依赖的工作区移除、断开、同路径重加时，排队、待批、上传中的操作不沿用旧授权。末帧交出前可以停止发送，交出后按实际回执或结果未知处理。工作区依据变化也要进入审批复核，避免只比较路径字符串。沿用原调用的工作区、会话、fsId、路径与核查编号，不能用其他会话或重新添加的同名工作区冒充原绑定。原起点已移除时保留未核实状态，说明编号当前不可用，不将它迁到新编号。仅目标写授权被撤销而起点有效时，可按当前读取规则重新授权核查，不能恢复旧写权。内联数据或末帧交出后，若定稿时仍无可信结论，取消、超时和撤权都要在原调用的安全输出中保留不确定性及原核查编号。失联不自动重放，不扩大 Rewind / Undo 的恢复范围。

### S5 · Linux 虚拟文件按实际内容读取

[S5-1 至 S5-8](stages/S5-virtual-file-protocol.md) 已确认并完成补充复审。S2 先判读取资格，S5 处理已获准文件的实际内容与回执，S1 统一解释出错阶段。当前现象和对照实验见 [01](01-problem-analysis-and-current-state.md)。

只给面向用户的文本 Read 增加有上限的单次快照。读取 `/proc`、`/sys` 时依据解析后的目标和打开文件的类型选择读取方式，路径分类不参与权限放行。设备树型号实际解析到 `/sys/firmware/devicetree/base/model`。其他平台保持原行为。本机 Linux 文本 Read 同步用相同语义，复用测试样例。

- 按解析后的目标区分有限文本、已知流式或消费型节点及无法判断的对象。首批按解析后的 CPU、温度与型号节点、文件系统类型和对象身份识别。仅在能安全完成有限且可中断的读取时走快照。其他流式或无法核实的虚拟节点明确说明限制，不能将整个 procfs 或 sysfs 路径视作普通静态文件。保留路径、文件身份、非阻塞打开、取消和类型检查。先读再判断是否结束。短读继续，实际 EOF、行数、扫描或输出预算决定结束，不依赖 stat 长度或任意 seek。保留 64 MiB 扫描与 50 KiB Read 输出上限，超限明确标记截断或报限额错误。
- 仅对设备树可验证的单个 UTF-8 字符串，在展示时处理一个末尾 NUL。内嵌 NUL、多个 NUL、无效文本和普通二进制文件保持原有拒绝。设备树候选字符串先有界收齐并确认 EOF 后再交付，不能直接用会拒绝任何 NUL 的静态分块逻辑。保留原始字节数，展示处理不得改变写入比对的字节。
- 允许从头扫描到指定行。截断时提示重新读取是新快照，不颁发稳定游标，不登记可编辑版本。普通文件分页、版本冲突、写入预览、摘要和 `verify_write` 保持原义。快照不能作为写入核查的证据，文件内容也不得代替整份摘要。虚拟文件缺少稳定版本时不得作为普通文件的原子替换目标。
- 单次快照读取最多 5 秒，工具剩余时限更短时从短，取消和撤权照常优先。此上限仅用于读取阶段，不计审批等待，不改全局超时，也不新增用户配置。Linux 进程环境等可能携带凭据的资源仍需敏感识别。显式读取按审批表，宽泛递归搜索不能顺带返回这些内容。按 [S5 的读取时限](stages/S5-virtual-file-protocol.md#防止阻塞和错误分块) 处理阻塞风险，排除消费型和需持续订阅的节点。不要对字符设备、管道或所有系统对象承诺可按文本读取。

### S6 · 同步旧会话与提示

已确认的升级与权限规则沿用 00。[S6-1 至 S6-8](stages/S6-integration.md) 已确认，S6-4 采用 B 方案。

所有已绑定会话在升级后下一次调用直接按新规则处理，无二次确认、无新旧策略开关。保留设备、账号、目录顺序、默认目录、断开状态与已有写入核查记录。更新模型环境说明、工具参数描述、工作区选择与现有权限说明，覆盖用户实际看到的入口。主代理和子代理读取同一根会话的权限等级。

提示应直说「该 SSH 账号可读的普通文件可跨工作区查看。已选目录允许普通写入。Full access 也允许写入其他目录，仍受系统权限限制。执行项目脚本按会话权限处理。」本机脚本提示同步调整，避免只更新新会话。

人工与 AI 复用 `policy.summary` 中的操作事实。最终可记住的人工项目任务在生成审批请求时单独附上复用提醒，避免改变授权键或 AI 审核输入。取消、超时和撤权均沿用 S4 的写入证据，交付后不重发原结果。

P18 按 [S6 的三条链路与 E1–E8](stages/S6-integration.md) 核对工具结果、SSH 管理和 Files。优先使用已有 SDK 字段，防止工具正常失败引起整轮报错或多处重复提示。[投影对照](01-problem-analysis-and-current-state.md#客户端与审批对照)发现现有结果不能区分安全短句与任意错误文字。S6-4 仅在 UiToolResult 增加由宿主设置的 `hasErrorSummary?: true`，折叠时使用 error 的可信首行，展开保留原文。S1 不改 SDK，前端不解析 Rust 诊断文本。

## 协议兼容与回滚

沿用 protocol 1 和现有能力列表。支持该行为的 Linux 执行器声明可选操作 `fs.readSnapshot`，复用分块事件，按实际偏移、字节数及结束或截断状态校验。独立解析快照回执，不改 `fs.read`、版本元组或其他旧字段的含义。下列标识是建议的协议名，均未发布。宿主先读能力声明，只有显式选择才启用新行为。

| 阶段与能力 | 支持时 | 未协商时 |
| --- | --- | --- |
| S2 · `fs.readIdentity` | 目录枚举与搜索显式带上获准目标身份，打开后核对目录或单文件。普通 fs.read 沿用已有 expectedDeviceInode | 无法执行身份检查时不扩大相应的跨根枚举或搜索，原有受限操作继续按旧协议工作 |
| S2 · `search.partial` | 在现有 grep、glob 请求明确选择部分结果，回执报告扫描是否完整。传递至两个工具的结果和提示 | 沿用原有失败语义。敏感过滤不可表达时不发请求 |
| S4 · `fs.parentIdentity` | 复用 `fs.mkdir` 和 `fs.writeAtomic`，本次受约束操作携带规范目标和预期父目录身份，创建前、暂存前及提交锁内按阶段核对 | 不发送新增跨根文件写请求，包括从 w1 写并列的 w2 和工作区外目标，建目录之前即报不支持。原有单根写入维持现有约束 |
| S5 · `fs.readSnapshot` | 仅对符合条件的 Linux 文本请求使用快照 | 普通文件仍用原操作，目标虚拟文件明确报不支持 |

父目录身份复用 [目录版本](../../../../packages/ohbaby-exec/daemon/src/fs.rs#L47) 的设备与文件标识，不比较会随创建子项变化的目录时间。标识不可用时不能宣称已核实。读取身份、部分搜索和父目录身份这三项能力标记只用于选择现有请求字段，不作为独立方法调用。旧宿主没有选用时，新执行器仍给出旧格式。文件协议的父目录核对不覆盖 Shell 内部写入。

| 组合 | 行为 |
| --- | --- |
| 新宿主、新执行器 | 按能力使用新操作，正常升级核对实际执行器版本、平台与架构 |
| 旧宿主、新执行器 | 旧操作仍按旧协议返回，不能因新能力破坏旧端解析 |
| 新宿主、旧执行器 | 先走原部署逻辑。缺必要能力时仅相关操作返回不支持，说明升级需求。不能返回假空内容、扩大写入范围或自动改用 Bash |

不新增数据库字段或对外工具参数。回滚宿主时保留原记录，按旧规则限制后续访问。回滚执行器时遵守已有副本选择与能力检查。已经交出的写入和已读入上下文的内容无法借回滚撤回，禁止为验证回滚重放任务。

## 关键改动清单

基线为 `6fc2a90d`，行号仅供定位，以符号为准。以下路径中 Agent 指 `packages/ohbaby-agent/src`，Exec 指 `packages/ohbaby-exec/daemon/src`。

| 阶段 | 关键位置 | 改动与约束 |
| --- | --- | --- |
| S1 | Agent [scheduler.ts](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L177) · envError、createPermissionContext、preflightCall、executePrepared | 分清准备、审批与实际执行，保留调用身份 |
| S1、S6 | [错误帧](../../../../packages/ohbaby-exec/daemon/src/protocol.rs#L11)、[客户端](../../../../packages/ohbaby-agent/src/execution/remote/client.ts#L386)、[工具历史](../../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L350)、[UiToolResult](../../../../packages/ohbaby-sdk/src/contract/snapshot.ts#L233)、[工具卡](../../../../apps/ohbaby-web/src/ui/conversation/tool-card.tsx#L85) | P18 统一错误解释，完整入口和测试分别见 S1、S6。保留旧帧和历史记录 |
| S2、S4 | Agent [targets.ts](../../../../packages/ohbaby-agent/src/execution/targets.ts#L98) · TargetBinding.checkAccess、acquire；[session-workspaces.ts](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/session-workspaces.ts#L62) · invalidateSessionTargets、bindTargets | 区分工作起点、有效写根、依赖授权，复用动态目录列表 |
| S2 | Agent [files.ts](../../../../packages/ohbaby-agent/src/execution/remote/files.ts#L228) · remoteFiles.request；[search.ts](../../../../packages/ohbaby-agent/src/execution/remote/search.ts#L42) · remoteSearch；[file-access.ts](../../../../packages/ohbaby-agent/src/tools/utils/file-access.ts#L70) · withFileAccess | 贯通资源规划、查询与限目标读取，显式识别 scratch |
| S2 | Agent [denylist.ts](../../../../packages/ohbaby-agent/src/sandbox/denylist.ts#L72) · sensitiveResources、classifyResources；[search.ts](../../../../packages/ohbaby-agent/src/sandbox/search.ts#L58) · searchFilter；Exec [search.rs](../../../../packages/ohbaby-exec/daemon/src/search.rs#L399) · run | 远端敏感位置、过滤和搜索失败语义 |
| S2 | Agent [glob.ts](../../../../packages/ohbaby-agent/src/tools/glob.ts#L99)、[grep.ts](../../../../packages/ohbaby-agent/src/tools/grep.ts#L261) · 结果与提示 | 汇总执行端的过滤、缺项和停止原因，保证零匹配提示准确 |
| S3 | Agent [path-args.ts](../../../../packages/ohbaby-agent/src/shell/path-args.ts#L191) · extractShellPathFacts；[preflight.ts](../../../../packages/ohbaby-agent/src/sandbox/preflight.ts#L84) · preflightSandboxShellAnalysis；[bash.ts](../../../../packages/ohbaby-agent/src/tools/bash.ts#L127) · prepareShell | 补实际读写、cwd 和脚本事实，保留语法完整性判断 |
| S3 | Agent [default-approval.ts](../../../../packages/ohbaby-agent/src/permission/default-approval.ts#L4) · isDefaultApprovalCommand；[evaluator.ts](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L211) · commandPolicy、decideTool；[process.ts](../../../../packages/ohbaby-agent/src/execution/remote/process.ts#L32) · remoteProcess、spawn | 补远端 readGit。参数和脚本审批归一，传已核准的启动目录 |
| S3 | Agent [interpreters.ts](../../../../packages/ohbaby-agent/src/shell/interpreters.ts#L296) · resolveShellExecutionTarget、[parser.ts](../../../../packages/ohbaby-agent/src/shell/analysis/parser.ts#L280) · analyzeShellCommand、[shell.ts](../../../../packages/ohbaby-agent/src/permission/shell.ts#L191) · authorizeShell、consumeShell | 识别解释器、间接任务和组合命令，复核整条调用 |
| S3 | Agent [git.ts](../../../../packages/ohbaby-agent/src/sandbox/git.ts#L145) · inspectGit、[local-git.ts](../../../../packages/ohbaby-agent/src/execution/local-git.ts#L6) · readLocalGit、[git-args.ts](../../../../packages/ohbaby-agent/src/shell/git-args.ts#L98) · safeGitMetadata | 区分查询、间接执行与事实不足，复核影响这次调用的实际配置 |
| S3、S4 | Agent [workspace-move.ts](../../../../packages/ohbaby-agent/src/services/session/workspace-move.ts#L116) · applySessionWorkspaceMove、[matcher.ts](../../../../packages/ohbaby-agent/src/permission/matcher.ts#L366) · exactGrantKey、[evaluator.ts](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L498) · decideTool、[facts.ts](../../../../packages/ohbaby-agent/src/sandbox/facts.ts#L300) · recheckBoundary | 分开处理待批版本复核和会话授权依赖，防止重加目录复活授权 |
| S4 | Agent [scheduler.ts](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1402) · createPermissionContext、[write.ts](../../../../packages/ohbaby-agent/src/tools/write.ts#L62)、[edit.ts](../../../../packages/ohbaby-agent/src/tools/edit.ts#L87) · dry_run、[text-files.ts](../../../../packages/ohbaby-agent/src/tools/utils/text-files.ts#L592) · writeWithFileHistory | 分开纯预览和落盘，正式提交前复核完整版本 |
| S4 | Agent [facts.ts](../../../../packages/ohbaby-agent/src/sandbox/facts.ts#L55) · currentRoots、coveringRoots、recheckBoundary；[authorized-files.ts](../../../../packages/ohbaby-agent/src/sandbox/authorized-files.ts#L100) · authorizedFiles | 重用文件授权，将具体写目标和实际目录依据带到执行点 |
| S4 | Agent [files.ts](../../../../packages/ohbaby-agent/src/tools/utils/files.ts#L17) · ensureWritableParent；Exec [fs.rs](../../../../packages/ohbaby-exec/daemon/src/fs.rs#L192) · run、[write.rs](../../../../packages/ohbaby-exec/daemon/src/write.rs#L23) · run、Upload::stage、publish | 核对目录创建范围、父目录身份、首次解析与最终提交 |
| S4 | Agent [client.ts](../../../../packages/ohbaby-agent/src/execution/remote/client.ts#L279) · ExecClient.pump；[remote-writes.ts](../../../../packages/ohbaby-agent/src/services/remote-writes.ts#L66) · submitRemoteWrite、verifyRemoteWrite | 复用逐帧检查和原写入记录，保证核查不会隐式重放 |
| S2、S4、S5 | Exec [environment.rs](../../../../packages/ohbaby-exec/daemon/src/environment.rs#L51) · hello、fs.rs · run、[read_file.rs](../../../../packages/ohbaby-exec/daemon/src/read_file.rs#L51) · Input::open、run、text_prefix | 按需声明读取身份核对、部分搜索、父目录身份和动态读取能力，分离静态与动态读取 |
| S5 | Exec [dispatch.rs](../../../../packages/ohbaby-exec/daemon/src/dispatch.rs#L55) · Request::blocking、[read_file.rs](../../../../packages/ohbaby-exec/daemon/src/read_file.rs#L176) · run、Agent [read.ts](../../../../packages/ohbaby-agent/src/tools/read.ts#L88) · createReadTool | 处理单次读取时限、实际结束条件及核查与普通 Read 的分流 |
| S5 | Agent [protocol.ts](../../../../packages/ohbaby-agent/src/execution/remote/protocol.ts#L203) · ResponseState；[files.ts](../../../../packages/ohbaby-agent/src/execution/remote/files.ts#L125) · readPage、page；[read-file-page.ts](../../../../packages/ohbaby-agent/src/tools/utils/read-file-page.ts#L93) · readFilePage | 校验真实字节，动态结果不伪造版本 |
| S6 | Agent [environment.ts](../../../../packages/ohbaby-agent/src/services/reminder/environment.ts#L94) · createEnvironmentReminderProvider；[工作区对话框](../../../../apps/ohbaby-web/src/ui/workspace/WorkspacesDialog.tsx#L190) | 新旧会话提示一致。同步 tools 下的路径参数说明和现有界面文案 |
| S6 | Web [approval.warning](../../../../apps/ohbaby-web/src/i18n/locales/en.ts#L32) 及其他语言、[DraftPermissionCard](../../../../packages/ohbaby-cli/src/tui/dialogs/draft-permission-card.tsx#L6)、[handlePermissionLevelSelection](../../../../packages/ohbaby-agent/src/commands/builtin.ts#L591) | 说明 Full access 对工作区外写入的影响。旧会话未再次选择权限时也能从工作区入口看到范围 |
| S6 | [RemoteFolderDialog](../../../../apps/ohbaby-web/src/ui/ssh/RemoteFolderDialog.tsx#L33)、[RemoteWorkspacesDialog](../../../../apps/ohbaby-web/src/ui/ssh/RemoteWorkspacesDialog.tsx#L42)、[PermissionPolicyControl](../../../../apps/ohbaby-web/src/ui/permissions/PermissionPolicyControl.tsx#L84)、[toUiPermissionRequest](../../../../packages/ohbaby-agent/src/adapters/app-events/permission-projection.ts#L28) | 首次选目录、管理工作区、切换权限及主子代理审批均能看懂范围。沿用原请求字段 |
| S3、S6 | [manager.ts](../../../../packages/ohbaby-agent/src/permission/manager.ts#L71) · createInfo、[auto-review.ts](../../../../packages/ohbaby-agent/src/permission/auto-review.ts#L66) · prepareReview | 同一份审批事实。可记住任务的说明只进入最终的人工请求 |
| S6 | [UiToolResult](../../../../packages/ohbaby-sdk/src/contract/snapshot.ts#L233)、[appendToolResult](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/run-stream-adapter.ts#L145)、[toolResultPart](../../../../packages/ohbaby-agent/src/adapters/ui-state/persistent-store.ts#L92)、[ToolCard](../../../../apps/ohbaby-web/src/ui/conversation/tool-card.tsx#L143)、[renderToolDisplay](../../../../packages/ohbaby-cli/src/tui/components/message/parts/tool-display.ts#L18) | S6-4 采用 B 方案。对照实时与历史的摘要、部分结果、取消和核查入口 |
| S6 | [宿主接入](../../../ohbaby-exec/client/host-integration.md#L78)、[执行协议](../../../ohbaby-exec/dfd-interface.md#L75)、[旧 Git 验收](../../2026-12-16-sandbox-boundary/improve-1/04-test-and-acceptance.md#L61)、[旧 T07](../../2026-12-16-permission-policy/improve-1/04-test-and-acceptance.md#L29)、[旧脚本规则](../../2026-12-16-permission-policy/improve-1/00-discussion.md#L155)、[Sandbox 规则](../../2026-12-16-sandbox-boundary/improve-1/00-discussion.md#L31) | 实施时更新有效规范，历史结论保留并指向新规则 |

## 不在本轮

不更改 SSH 登录方式、远端系统组或软件安装。不引入系统级进程隔离、后台远端 Agent、跨设备自动切换、自动提权或远端文件恢复。没有另开的下一轮。
