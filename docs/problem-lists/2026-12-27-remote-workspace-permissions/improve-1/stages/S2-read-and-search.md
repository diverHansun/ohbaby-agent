# S2 · 让普通读取跨出工作区

[阶段索引](../../README.md) · [规则](../00-discussion.md) · [验收表](../04-test-and-acceptance.md)

主责 P03、P04、P05。依赖 [S1](S1-session-diagnostics.md) 的设备身份和错误分类。目标是选中 w1 后，直接读取同一 SSH 账号可访问的普通文件，工作位置和写权限不变。下文用 w1 表示已选工作区，x 表示同一设备上未选中的同级目录。S3 使用这里得到的路径事实，S5 负责 Linux 虚拟文件的内容。

## 现状与原因

[本轮本机和执行器管道的对照记录](../01-problem-analysis-and-current-state.md)显示，五个工具访问 x 时，本机三档均成功，远端适配链路三档均在宿主提前失败。[decideTool](../../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L361) 已把普通 read 和 search 归入默认允许。修复重点在调用前的目标解析、获准后的读取范围以及搜索结果的交付。

| 现有位置 | 发生了什么 | 影响 |
| --- | --- | --- |
| [withFileAccess.plan](../../../../../packages/ohbaby-agent/src/tools/utils/file-access.ts#L65)、[remoteFiles.request](../../../../../packages/ohbaby-agent/src/execution/remote/files.ts#L228) | 为排队调用 resourcePath，先检查是否属于当前根。越界时连这次路径查询都发不出去 | P03。普通文件和敏感文件都可能到不了 Permission。仅修改审批表无效 |
| [TargetBinding](../../../../../packages/ohbaby-agent/src/execution/targets.ts#L140)、[remoteExecution](../../../../../packages/ohbaby-agent/src/execution/remote/environment.ts#L20) | 远端在工作区与本会话临时目录之间选择根，文件、搜索和进程共享选择逻辑。另有 resolvePath 的范围检查 | P03。只改一处仍可能失败。全局改成盘根又会影响写入、命令工作目录和临时目录创建 |
| [个人 Files](../../../../../packages/ohbaby-agent/src/host/ssh-files.ts#L40)、[remoteSearch](../../../../../packages/ohbaby-agent/src/execution/remote/search.ts#L135) | 个人浏览可在设备盘根内导航。Agent 即便取得过滤器也会再次发送旧根 | P04。复用目标平台的路径算法，保留两个入口各自的授权 |
| [敏感分类](../../../../../packages/ohbaby-agent/src/sandbox/denylist.ts#L72)、[搜索过滤](../../../../../packages/ohbaby-agent/src/sandbox/search.ts#L58) | 已区分原路径和实际路径。但远端缺完整的 sensitiveLocations，且别名查询受原根限制 | P05。放开前要补齐目标端的凭据别名、产品数据根和进程环境识别 |
| [List](../../../../../packages/ohbaby-agent/src/tools/list.ts#L58)、[Glob](../../../../../packages/ohbaby-agent/src/tools/glob.ts#L100)、[Grep](../../../../../packages/ohbaby-agent/src/tools/grep.ts#L261) | List 在宿主筛即时条目，Glob 和 Grep 在远端过滤递归结果。Glob 未消费实际 restricted，遍历出错常使整次搜索失败 | P04。区分名称、正文和实际扫描范围。只看命中数会误报空结果 |

## S2 已确认的八项规则

用户已确认 S2-1 至 S2-8。下表细化 [00](../00-discussion.md) 的审批规则，实施时按 [04](../04-test-and-acceptance.md) 逐项复测。

| 编号 | 边界 | 已确认方案 |
| --- | --- | --- |
| S2-1 | 五个工具能到哪里 | 在已绑定的同一设备和账号内，让 Read、ViewImage、List、Glob、Grep 访问核实过的普通目标。不要求添加 x，不切换 w1，不新增写权限。个人 Files 和 Shell 保留原入口 |
| S2-2 | 如何解析路径和链接 | 相对路径从本次工作区起算，绝对路径和 ~ 按目标系统解释。显式链接同时核对原路径、实际目标。递归不跟随子链接。Windows 可明确指定另一块本地盘，不自动进入网络共享。不能可靠核实的跳转停止 |
| S2-3 | 谁负责最终读取 | 准备阶段只扩大核实目标、生成过滤条件所需的元数据查询。Permission 决定本次操作，宿主交付单文件或选定子树，执行器只核对目标范围和身份。换文件、换目录、文件变目录都不能继承原批准 |
| S2-4 | 怎样识别敏感项和会话文件 | 按目标账号的 home、可信 ohbabyHome、已知配置和凭据别名识别。敏感资源按三档表处理，其他会话同理。仅在确实访问本人 scratch 时沿用原有例外。缺少信息时只限制相关目标，不影响可独立核实的普通文件 |
| S2-5 | 目录名称和正文是否分开 | 保留普通目录里 .env 等条目名称可见。前两档递归不进入被排除的子树，不打开未获准的敏感文件。Grep 的文件名模式和计数也属于读正文。前两档显式搜索敏感目录需展示真实目录和递归范围，授权仅限本次调用。Full access 按 00 处理 |
| S2-6 | 遇到不可读后代怎么办 | 仅对递归中可确认的普通后代访问拒绝保留其他匹配并标明未扫完。明确目标无法打开、改指、权限失效、取消、协议损坏和来源不明的 I/O 错误仍结束本次调用。已经报告过的文件不能在中途失败后静默略过 |
| S2-7 | 如何说明结果是否完整 | 分开表达策略过滤、扫描未完成和显示截断。零命中也说明范围。List 有条目被跳过或隐藏时避免误称目录为空。保留工具原有忽略规则、二进制计数和上限 |
| S2-8 | 旧执行器与虚拟文件 | 按能力启用，缺什么只影响依赖该能力的操作。已支持的普通文件继续读。Linux 虚拟文本由 S5 接管。缺能力不扩大范围重试，不改用 Shell。S2、S3、S5 联验通过后，还须完成 S4 写入回归和 S6 整体验收 |

## 调整调用顺序

| 顺序 | 关键位置 | 行为 |
| --- | --- | --- |
| 1. 确定目标 | [TargetBinding.acquire](../../../../../packages/ohbaby-agent/src/execution/targets.ts#L113)、[remoteFiles.request](../../../../../packages/ohbaby-agent/src/execution/remote/files.ts#L228) | 选定环境内按目标平台解释相对路径、绝对路径和 home。路径查询、资源排队和身份查询可以到设备本地盘根。查询不产生正文或写权限 |
| 2. 核实对象 | [withFileAccess](../../../../../packages/ohbaby-agent/src/tools/utils/file-access.ts)、[inspectBoundary](../../../../../packages/ohbaby-agent/src/sandbox/facts.ts)、[sensitiveResources](../../../../../packages/ohbaby-agent/src/sandbox/denylist.ts) | 同时核对原路径和真实路径。识别目标 home、ohbabyHome、凭据别名、进程环境和会话临时目录。将事实交给 Permission |
| 3. 读取或枚举 | [remoteFiles](../../../../../packages/ohbaby-agent/src/execution/remote/files.ts)、[remoteSearch](../../../../../packages/ohbaby-agent/src/execution/remote/search.ts#L38)、[Input::open](../../../../../packages/ohbaby-exec/daemon/src/read_file.rs#L51) | 获准后才打开文件或列目录。正文与枚举请求以核准的规范对象为 root，单文件核对打开后的身份。复核不通过即停，不扩大范围重试 |
| 4. 返回结果 | [searchFilter](../../../../../packages/ohbaby-agent/src/sandbox/search.ts)、[search::run](../../../../../packages/ohbaby-exec/daemon/src/search.rs#L399)、[Glob](../../../../../packages/ohbaby-agent/src/tools/glob.ts#L99)、[Grep](../../../../../packages/ohbaby-agent/src/tools/grep.ts#L261)、[List](../../../../../packages/ohbaby-agent/src/tools/list.ts) | 递归过滤在目标设备完成。List 沿用即时条目筛选。分别报告策略过滤、扫描是否完整、输出是否被截断。UI 和模型不根据命中数猜测完整性 |

**P03 的第一个改动点。** 现有 request 把 `selected !== root` 当成需要准备 scratch 的信号。先改为明确识别当前会话临时目录，再扩大查询。普通读取不应发出 mkdir。不要全局改写 rootFor。S2 不单独开放写预览，S4 负责让可信纯预览按读取重新判定，文件历史和正式提交仍走各自入口。文件身份通过本次授权传递，避免把普通文件误标为工具输出文件。

**P03 的查询与读取范围。** [authorizedFiles](../../../../../packages/ohbaby-agent/src/sandbox/authorized-files.ts#L100) 目前保留原 env.fs。只放开排队查询，正文仍会撞上旧根。若把所有操作都改为只能访问 x，[searchFilter](../../../../../packages/ohbaby-agent/src/sandbox/search.ts#L58) 又可能查不到 x 以外的凭据别名。让宿主在构造过滤器时仍能查询必要的路径和身份，正文、枚举和搜索限定在获准对象。盘根不加入 trustedRoots，不改工作区归属判断。

**P03 的单文件身份。** [Read](../../../../../packages/ohbaby-agent/src/tools/read.ts#L99) 和 [ViewImage](../../../../../packages/ohbaby-agent/src/tools/view-image.ts#L31) 已有文件身份参数。复用 [authorizedFiles](../../../../../packages/ohbaby-agent/src/sandbox/authorized-files.ts#L100) 这次调用的目标事实，把已核实的身份交给实际打开文件的操作。设备号和文件号沿用版本中的精确字符串，不把超出安全整数范围的标识先转成 Number 再转回。保留现有分页游标的文件版本检查和图片快照流程。验证写入结果的 verify_write 仍走原专用检查。

**P04 的目录身份。** 规范路径能拒绝部分链接改指，无法识别同名真实目录替换。List、Glob 和 Grep 的目录目标复用 [文件事实的设备与文件标识](../../../../../packages/ohbaby-agent/src/sandbox/facts.ts#L109)。对已协商 `fs.readIdentity` 的目录和搜索请求，在 [fs::list](../../../../../packages/ohbaby-exec/daemon/src/fs.rs#L129) 和搜索入口核对实际打开的目录与批准的身份，在同一目录对象上枚举，不能检查后又毫无约束地按字符串重新打开。身份不符时不发送条目，已经收到的未采信结果不得返回用户或模型。单文件 Grep 也核对打开后的文件身份。旧端不能核实时，不为新增跨根操作降低检查。协议约定见 [02](../02-optimization-plan-and-change-scope.md#协议兼容与回滚)。

**P04 的部分结果。** 复用原有 search.grep 和 search.glob。仅在握手有 `search.partial` 且本次请求显式选择时，允许递归略过不可读后代并返回扫描不完整。保留可用匹配，零命中也显示未扫完。旧端沿用明确失败。目标根不可读、明确请求的单文件不可读、过滤无法执行、路径改指、授权变化及取消不属于可跳过情形。用可选的部分结果标记贯通 [SearchCompletion](../../../../../packages/ohbaby-agent/src/tools/utils/ripgrep-search.ts#L52)、[GlobProcessCompletion](../../../../../packages/ohbaby-agent/src/tools/utils/ripgrep-files.ts#L57) 和远端回执解析。保留 stopReason、restricted 与二进制计数原义。两种工具都要把实际缺项折算为 scanComplete=false，并在正文提醒，显示截断单列。List 只列本次授权目录，目录打不开要报错。已经发送的匹配对应文件发生变化时，不以完整成功结束。

**P04 的可见范围。** 沿用[原有名称与正文约定](../../../2026-12-16-sandbox-boundary/improve-1/04-test-and-acceptance.md#L72)。List、Glob 只按名称返回时可以列出普通目录下的 .env。Grep 的 content、files、count 都要在读取前过滤，不能用 include 或 include_ignored 扩大授权。Glob 用实际 scan.restricted 补上递归中新遇到的限制。List 核对 [fs.readdir 的 skipped](../../../../../packages/ohbaby-exec/daemon/src/fs.rs#L129) 是否传到展示层，不能把名称无法表示的条目丢弃后报告整个目录为空。只提示有条目未列出，不拼造名称。策略过滤本身不等于允许范围内扫描失败。

**P05 的例外。** Ask for approval 与 Auto-review 对明确指定的敏感项逐次审核，普通父目录的递归查询跳过受限子树并过滤敏感正文。Full access 沿用审批表。本人 scratch 只保留现有例外，不能把其他会话当成本人。未能确认远端敏感位置时，不把未知位置默认为普通资源。对 `/proc/self/environ`、进程号路径及 `/proc/<pid>/task/<tid>/environ` 的识别必须在放开普通读取前就绪。

**P05 的规则归属。** [Rust Filter::excluded](../../../../../packages/ohbaby-exec/daemon/src/search.rs#L57) 已接收宿主的排除集合，同时还有一份手写的 sensitive 文件名规则。宿主负责分类。优先用现有 excludeFiles、excludeTrees、excludeNames 表达排除范围，本轮不加通用匹配语言。对 Linux 的递归正文搜索，在 /proc 内可按名称排除 environ。在上级目录搜索且无法逐项过滤时，排除 /proc 子树并提示范围受限。不得把 /proc 整体视为敏感目录，也不影响显式读取普通文件、列出名称及 Full access。执行器沿用现有过滤字段，不判断审批等级。本机与远端用同一批模拟文件对照。禁止先读取正文再判断敏感性。远端别名解析出错需区分目标不存在与确实无法判断，不能因一个无关目录不可读而阻断所有查询。

## 复审后的实现取舍

Opus 5.6 和 Gemini 4 Neon 各自只审阅文档与源码片段，均未调用工具。下表记录核对源码后的处理。八项产品规则保持不变。

| 来源 | 采纳或保留的做法 | 验证点 |
| --- | --- | --- |
| Opus | 将过滤所需的元数据查询与实际读取分开。见 P03 | 从 x 外的凭据目录链接到 x 内的真实目录。递归查询不能泄露正文，读完 x 后写入授权不变 |
| Neon | 已确定排除的子树在 [预查](../../../../../packages/ohbaby-agent/src/sandbox/search.ts#L91) 时遇到拒访，保留排除并标记范围受限。仅当排除规则仍可落实时继续 | 与确定别名指向失败分开测试。无法可靠过滤时停止受影响的查询 |
| Neon | 同时处理遍历子目录和 [grep_file](../../../../../packages/ohbaby-exec/daemon/src/search.rs#L333) 打开普通后代时的拒访。不要复用显示截断来表示漏扫 | 无显示截断时，即使零命中也有 scanComplete=false、displayLimited=false。明确指定同一文件仍返回实际错误 |
| 两方 | 复用现有过滤字段和 [遍历器](../../../../../packages/ohbaby-exec/daemon/src/search.rs#L120)。优先限制搜索起点并核对打开对象，不预设重写整个遍历器 | 只在开始和结束比较路径身份，发现不了中途替换又还原。前后检查可以补充，不能单独作为身份保证。平台做不到时保留原范围，不宣称支持相应的跨根操作 |

## 验收与交接

1. 从 w1 分别用 Read、ViewImage、List、Glob 和 Grep 指向未选 x。三档普通读取审批次数均为零。核对结果来源、cwd、有效写根不变。换设备、撤权、复核后改指到假凭据目录或同名目录被替换都不能返回目标数据。
2. 用 [文件测试](../../../../../packages/ohbaby-agent/src/execution/remote/files.test.ts)、[搜索管道](../../../../../packages/ohbaby-agent/src/execution/remote/search.e2e.test.ts) 和 [宿主管道](../../../../../packages/ohbaby-agent/src/execution/remote/host.e2e.test.ts) 对照同名文件、不可读后代、零命中、跨盘链接、过滤能力缺失。记录同一查询的 SSH 请求数，避免每个结果单独往返。
3. 对 P18，区分明确拒绝、未扫描完整和显示截断。沿用搜索输出与 `details.scanComplete`，不能把正常部分结果渲染成整次 SSH 失败。无快照能力时的虚拟文件明确报不支持。
4. [S3](S3-shell-and-permission.md) 复用同一敏感判断，[S5](S5-virtual-file-protocol.md) 接管内容读取。三者一起通过后再发布。回退时同时收回扩大后的查询与读取入口，不清理已绑定会话。
