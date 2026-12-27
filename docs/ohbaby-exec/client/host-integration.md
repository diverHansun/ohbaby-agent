# Exec 客户端如何接入宿主

同一轮里，Agent 可以在 Mac 上修改 `src/main.ts`，在树莓派上读取同名文件，再到树莓派的 `tests` 目录运行测试。两个文件彼此独立。要让测试用上 Mac 的修改，还得明确把改动带到树莓派，选择工作区不会同步文件。

**每次调用选定一个目标，直到结束都使用它。** TUI 和 `ohbaby serve` 共用现有工具、调度器和审批流程。Exec 客户端提供[文件、搜索和进程能力](./dfd-interface.md#远程适配器与工具)。设备登录、部署和通道复用归 [SSH 模块](../../ssh/goals-duty.md)。下文是[阶段 4 联验和阶段 6 跨设备接入](../../plans/2026-12-14-session-workspaces-and-remote-execution.md#开发阶段)的设计，代码链接指向当前实现。

第一步用本地管道验证这些约定，见 [Improve 06 实施方案](../../problem-lists/2026-12-22-exec-host-integration/improve-1/02-optimization-plan-and-change-scope.md)和[验收标准](../../problem-lists/2026-12-22-exec-host-integration/improve-1/04-test-and-acceptance.md)。正式设备选择和跨机会话存储留给后续阶段。

## 1. 一次调用怎么选工作区

沿用[现有工作区约定](../../problem-lists/2026-12-18-session-multi-workspace/improve-1/agent-workspace-targets.md#3-后续-ssh-如何兼容)。跨设备时，在[环境提醒](../../../packages/ohbaby-agent/src/services/reminder/environment.ts#L32)里列出设备、目录、主次关系和宿主分配的工作区标识。工具共用一个可选参数 `workspace`。例如主目录为 Mac 的 `/srv/app`，树莓派的 `/srv/app` 标识为 `w7`。

| 工具参数示例 | 实际执行位置 |
| --- | --- |
| `read(file_path="src/main.ts")` | Mac 的 `/srv/app/src/main.ts` |
| `read(workspace="w7", file_path="src/main.ts")` | 树莓派的 `/srv/app/src/main.ts` |
| `bash(workspace="w7", cwd="tests", command="npm test")` | 树莓派的 `/srv/app/tests` |
| 下一次 `bash(command="pwd")` | 回到本轮默认的 Mac 目录 |

- **默认目标随轮次确定。** 保留本机绝对路径、无工作区时的临时目录和切换主目录下轮生效的规则。主工作区也可以在远端。省略标识只使用本轮默认环境，不能从路径、`cwd` 或命令中的 `ssh` 猜设备。本机 Bash 直接运行系统 SSH 不触发部署。
- **显式目标从当前授权列表取。** 标识只引用一条已选记录。重排不改变含义，移除后旧标识不能指向新目录。主会话、子代理和 Side Chat 沿用[根会话的有效列表](../../../packages/ohbaby-agent/src/adapters/ui-runtime/session-workspaces.ts#L87)，同时保留各自的工具和权限限制。用户正在浏览但未添加的目录不可选。只有省略参数才使用默认值。传入空值、未知或失效的标识时，该调用报错，不去其他目录重试。
- **区分目录、文件系统和通道。** [工作区选择](../../../packages/ohbaby-agent/src/services/session/workspace-selection.ts#L5)目前只保存路径，绑定时写死 `local`。跨设备时按核实过的目标身份确定稳定的 `fsId`，结合目标系统的规范目录去重。两个目录可以共用一个文件系统，重连可以换通道。模型不能传入 `fsId`、授权根、登录账号或客户端句柄来指定路由。

## 2. 调度器在哪一步接入

[RunManager](../../../packages/ohbaby-agent/src/runtime/run-manager/manager.ts#L496) 目前为一轮准备一个环境，[Worker](../../../packages/ohbaby-agent/src/runtime/run-manager/worker.ts#L94)要求它具备完整的执行能力，[Lifecycle](../../../packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts#L2048) 把它传给整批工具。只在 `tool.execute()` 里换环境会太晚，调度器可能已经按 Mac 上的文件排队并完成审批。

**开轮固定默认目标，调用时取得执行能力。** 保留现有宿主运行上下文，把本轮默认设备和目录与它分开。主工作区在远端时，不能用本机 Sandbox 校验远端路径，也不能要求开轮前一定连上远端。远端离线时，默认指向它的调用明确失败，独立的本机会话仍可执行本机调用。取到实际环境后再检查方法和文件系统身份。

1. **登记后选目标。** 单次和批量调用共用一个准备步骤。先登记调用和取消信号，校验工具、角色与参数。按[工具实现的登记信息](../../../packages/ohbaby-agent/src/core/tool-scheduler/tool-admission.ts#L60)限定可选目标的工具。首版只支持声明了 `fileAccess` 和 `pathParam` 的内置工具，以及提供 `prepareShell` 的 Bash。先查本次授权，再按需取得目标能力。
2. **每个调用只绑定一次。** 在[批量准备和资源计划分开之前](../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1784)，让两条路径共用同一次目标解析结果。可按调用等待，避免整批先等最慢的连接。目标未定时不能用默认环境代算，也不能把未知依赖判成无冲突。取消或连接失败按该调用收尾。
3. **先排依赖，再核实文件。** [资源计划](../../../packages/ohbaby-agent/src/tools/utils/file-access.ts#L70)只计算可能冲突的文件或目录范围。前一项可能正在创建文件，不能此时断言文件不存在。沿用[资源冲突判断](../../../packages/ohbaby-agent/src/core/tool-scheduler/resources.ts#L68)，同一文件系统的同一路径别名共用锁，异机同名文件互不占锁。保留原有并发上限和对未知操作的保守排序。审批和传输期间不占用远端的[跨进程提交锁](../architecture.md#多个执行器如何提交文件)。
4. **审批和执行复用同一目标。** 等前序操作结束后取得实际路径、文件身份或命令上下文，交给 Permission。取得锁和执行名额后再复核。沿用[执行前重查](../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1619)，同一目标上的策略变化可以重新评估。工作区失效、设备或登录身份变化、目录改指、原通道失效时停止原调用。已经可能执行的请求永不进入准入重试。
5. **占用覆盖等待期。** 现有 [`retain()`](../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L611) 到正式执行时才调用。远端从第一次路径查询前就要持有使用权，覆盖排队和审批。拒绝、取消或准备失败也要释放，取消后才到达的连接同样处理。执行和后台任务接手后再释放准备期占用，每份占用只释放一次。通道释放与[进程清理确认](./dfd-interface.md#4-数据归属与责任data-ownership--responsibility)分别处理。

会话归属仍由原来的运行实例管理。[任务来源的 `workspaceKey`](../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts#L901)用于审批来源和清理，不能换成远端目录。另记实际目标，便于在工具记录、错误和后台任务中显示设备及路径。

### 远端命令失联后，哪些操作需要等

树莓派上的构建命令可能还在写 `dist/`，宿主却没收到它和子进程全部退出的回执。此时记录“清理未确认”。光等一段时间无法知道构建是否结束。**确认失联后不再额外等固定秒数，Agent 先核查，再决定下一步。**

[现有清理检查](../../../packages/ohbaby-agent/src/core/tool-scheduler/source-cleanup.ts#L94)按工作区来源和根会话归组，会连带[拦住文件读取](../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1091)。接入时单独处理已失联的远端任务，保留[本机原有规则](../../shell/2026-11-15-windows-compatibility/improve-1/00-discussion.md#d07--本轮保留现有资源保护规则用户已确认)。

- **通道还能收回执时，按原期限收尾。** 仍在运行的命令、正常停止流程和实际资源冲突照常处理。[心跳判定和断线收尾](../../ssh/architecture.md#断线后按需重建)的时限不变。确认失联后处理已收到的可信回执，结束原请求、释放占用并重新检查排队项。不把绑定旧通道的请求转发到新通道。
- **缺少回执时保留事实。** 任务保留来源 `workspaceKey`、根会话和稳定的目标 `fsId`。释放通道、恢复连接或读到文件都不能证明进程已退出。重连、换别名或宿主重启后仍可查到原记录，不能仅凭“清理未确认”重新拦住后续调用。
- **新调用按当前情况决定能否执行。** 在已有授权内可先用 Read、List、Grep、Glob、View Image 或任务查询核查。Write、Edit 和新命令照常检查目标、权限及实际冲突，文件提交还要复查版本。已知仍有冲突就按原规则处理。不能根据 Bash 命令文本免去检查，也不能把身份不明的设备当作独立目标。

例如，Agent 可以核查构建产物和日志，判断是否需要重新构建。单凭 `dist/` 已出现，不能断言构建成功。部署或迁移可能已生效时，先查实际状态，不能直接再执行一遍。

### Agent 如何继续任务

Exec 为 Read、Write、Edit、Bash 等工具提供执行能力。**先看原工具是否还在等结果，再看当前轮能否继续。** [宿主任务记录](../../../packages/ohbaby-agent/src/shell-jobs/store.ts#L33)保留已知退出码、输出完整性和清理状态。远端执行器不另存可跨连接查询的任务结果。

| 发生了什么 | 宿主如何处理 |
| --- | --- |
| 前台工具还在等待时执行器失联 | [原调用返回一次工具结果](./dfd-interface.md#恢复连接时沿用普通工具状态)。确定未发送就说明未发送，可能执行但缺回执就说明结果未知。当前轮仍能继续时，模型在下一步读到结果，自行核查和规划 |
| Bash 已返回后台任务编号，后来任务失联 | 更新原任务，保留结果供会话后续查看。即使 Agent 已空闲也不新开一轮，不补第二份 Bash 结果。若 Agent 正在用 `task` 查询，按该次查询正常返回 |
| 用户停止 Agent、[主动断开设备](../../ssh/dfd-interface.md#会话断开与恢复)或取消单个远端后台任务 | 都不因该事件唤醒 Agent。停止 Agent 结束当前轮。断开只影响本根会话对该目标的使用，用户明确恢复前不再借用连接。单项取消只影响原任务。向等待中的工具说明原因和已知进度，当前轮可处理其他工作 |
| 后台任务正常完成 | 沿用现有通知与唤醒规则。其他任务同时失联或被取消，不影响这项正常通知 |

**工具选择遵守当前会话的设备范围。** 例如，SSH 会话查询树莓派的磁盘用量，执行器启动失败。若查询确定没有发出，Agent 可以说明原因，不能把同一调用改到本机运行。用户可以在独立的本机会话中通过[普通 Bash 调用系统 SSH](../../plans/2026-12-14-session-workspaces-and-remote-execution.md#bash-调用系统-ssh)查询。新调用重新经过调度、Permission 和 Sandbox，不继承原审批。

本机 Bash 的权限检查只覆盖这次命令，普通 SSH 不会自动获得 Exec 的远端文件边界、版本复查和提交锁。不能借它绕过拒绝、身份校验失败、撤权或用户主动断开，也不能把结果未知的写入改成 Shell 命令重发。

## 3. 工具、Sandbox 和 Permission 各管什么

| 现有入口 | 接入方式 |
| --- | --- |
| Read、List、View Image | 用目标 `fs` 查询路径和类型，按现有预算读文件或列目录。图片处理、会话媒体和工具输出仍留在宿主。会话附件走原有受限入口，不能让远端路径命中宿主的特殊读权限 |
| Edit、Write | 宿主匹配文本、生成预览并保留 BOM 与换行。目标 `fs` 复查版本并原子写入。仅本机文件进入撤销历史。预演不写文件，也不产生待核实记录 |
| Grep、Glob | 在目标端按批准的搜索目录、排除规则和预算执行。不能等文件内容传回宿主后才过滤。目标无法落实限制时拒绝该次搜索 |
| Bash、Task | 审批前用目标平台、Shell、实际 `cwd` 和环境变更准备命令，经 [ProcessHandle](./dfd-interface.md#命令句柄与任务管理器) 接回原任务管理器。`task` 按会话归属和原 `job_id` 查询或停止，切换工作区不换句柄 |
| 会话管理、历史查询、MCP 和其他扩展 | 保留各自的执行位置。即使默认目录在远端，也不注入 Exec 环境。同名工具或扩展的 `path` 参数不能触发[远端路径预检](../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1374) |

**Sandbox 给这次调用提供边界。** [当前管理器](../../../packages/ohbaby-agent/src/sandbox/manager.ts#L95)在同一个会话作用域只保存一组文件系统和目录。[路径和命令方法](../../../packages/ohbaby-agent/src/sandbox/session-boundary.ts#L40)在创建时就引用了这组对象。只替换 `fs` 会让部分检查仍在本机进行。

- 保留原会话的存活检查。根据目标能力、本次目录和当前有效授权创建调用所需的边界。准备与[复核](../../../packages/ohbaby-agent/src/sandbox/facts.ts#L299)使用同一个环境对象。工具执行时可以进一步收窄范围，不能改共享客户端或覆盖会话默认目录。
- 选中的工作区决定默认目录和普通写入范围。Read、ViewImage、List、Glob、Grep 可以读取同一设备和账号上未选中的普通目标。宿主按目标系统解释绝对路径、相对路径和 `~`。Windows 只接受本地盘符，无法核实的跨盘链接会失败。
- 准备阶段只允许这五个工具以目标盘根查询路径和元数据。[inspectBoundary](../../../packages/ohbaby-agent/src/sandbox/facts.ts) 保留原路径、规范路径和精确身份，结合目标账号的主目录、受管数据目录及凭据别名判断敏感性。前两档对明确的敏感访问逐次审核，从普通父目录搜索时跳过敏感子树和未获准的正文。列出 `.env` 的名称不代表允许搜索其内容。
- 复核通过后，[authorizedFiles](../../../packages/ohbaby-agent/src/sandbox/authorized-files.ts) 只把获准的规范文件或子树交给执行器。读取不切换工作区，也不扩大写入、预览、写后核查或命令启动的范围。只有访问本会话的 scratch 时才准备它。个人 Files 仍有独立的浏览和会话目录入口。能力与回执见[文件与搜索协议](../dfd-interface.md#33-文件与搜索)。
- **命令的起始目录不等于进程隔离。** Bash 的 `cwd` 只决定从哪里启动。宿主检查能识别的操作，缺少远端 Git 等信息时标明预检不完整。脚本启动后，远端账号可能有权访问工作区外的文件。添加工作区时应让用户知道这一点。

**减少跨机往返。** 同一次检查、同一授权范围内，可以合并查询实际路径、类型、版本和最近存在的父目录。审批前和执行前各查一次，不能跨审批复用会变化的路径、敏感性判断或版本。先测往返次数，再决定是否增加 `fs.inspect`。Grep 和 Glob 由执行器在打开候选文件前就地核对路径和过滤条件，避免逐文件往返宿主。

**Permission 和 Auto-review 都由运行 Agent 的宿主负责。** 普通 TUI 中，宿主是启动 TUI 的机器。使用 `ohbaby serve` 时，宿主是运行服务的机器。Web 可以展示审批请求和接收用户选择。远端设备上的 `ohbaby-exec` 只接收具体操作和约束，即使安装了另一个 Agent，也不调用它。

1. 宿主工具调度器确定目标。Sandbox 通过目标环境取得路径、文件身份等必要信息，宿主按[当前会话审批表](../../problem-lists/2026-12-27-remote-workspace-permissions/improve-1/00-discussion.md#审批规则)判断放行、拒绝或需要审核。查询路径不代表已批准读取正文、写入或启动命令。
2. 只有需要审核时才按当前模式请用户确认或执行 Auto-review。[宿主调度器](../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L905)发起审核，[宿主运行时](../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts#L735)读取会话上下文，调用该会话配置的审核模型。模型可以由云服务提供。执行协议不向目标设备下发审核上下文、模型凭据或审批规则。
3. 采纳审批结果、保存允许规则和发送操作前，宿主都要让原客户端当场检查是否长暂停，再核对[使用权](../../ssh/dfd-interface.md#使用权撤销通知)、请求、目标及授权是否仍有效。撤销时关闭审批，迟到的人工或自动批准既不能执行，也不能留下允许规则。审核拒绝、失败、超时或取消时不执行该操作。执行器仍要检查目录边界、文件版本和系统权限。

| 情况 | 处理 |
| --- | --- |
| Ask for approval、Auto-review | 工作区外写入、敏感访问、脚本和无法确认的命令交给用户或 AI 审核。人工摘要与[自动审核](../../../packages/ohbaby-agent/src/permission/auto-review.ts#L81)共用设备、启动目录、命令和脚本、原路径与真实目标、显式输出及要建的目录。只在人工可记住项目任务时提醒任务定义可能变化 |
| Full access | 对该会话已添加的远程工作区沿用此等级。仍检查工具资格、Shell 硬限制、目标身份、授权根、文件版本和系统访问结果。不能借此添加目录或访问未选设备 |
| 记住的允许规则 | [精确授权](../../../packages/ohbaby-agent/src/permission/matcher.ts#L336)已有 `fsId`。普通路径和命令放行也要匹配目标，旧的无设备放行只用于本机。原有拒绝规则继续按既有等级及优先级判断。批准过本机命令不能作为批准树莓派命令的依据 |
| 调用期间目标变化 | 每次查询、采纳审批、保存规则及实际发送前，都复核原工作区编号、目标身份、规范目录和会话断开状态。移除后即使重新添加同一路径或上级目录仍在，也不能借其他编号放行原调用 |

新旧会话从下一次调用起使用同一规则，保留原权限档位和断开状态。旧版 [脚本规则](../../problem-lists/2026-12-16-permission-policy/improve-1/00-discussion.md#L155)、[项目任务用例](../../problem-lists/2026-12-16-permission-policy/improve-1/04-test-and-acceptance.md#L29)、[目录边界](../../problem-lists/2026-12-16-sandbox-boundary/improve-1/00-discussion.md#L31)和 [Git 用例](../../problem-lists/2026-12-16-sandbox-boundary/improve-1/04-test-and-acceptance.md#L61)保留当时的判断。现在运行项目脚本、测试和构建都按会话档位审批。Git 操作会触发钩子或无法确认时也要审批。详见[脚本和 Git 规则](../../problem-lists/2026-12-27-remote-workspace-permissions/improve-1/00-discussion.md#脚本执行)。

客户端单独显示扫描不完整和输出截断。策略排除的内容见搜索正文。动态文件重读会重新采样。写入结果未知时保留原编号、目录变化和禁止重放的说明。只有起点仍有效且允许读取，才可核查原目标。迟到的回执只影响后续核查，不改写历史卡片。

**移除目录只撤销该绑定。** 宿主取消相关等待和未发操作，不让同一工具继续发后续请求。上传尚未交出末块时，停止补块，按[原编号取消](./dfd-interface.md#通道提供方与客户端)，确定文件未提交。整帧或末块已交给写端时，保留回执或报告结果未知。已启动的命令仍由任务管理器跟踪。断开整个目标另按[会话断开与恢复](../../ssh/dfd-interface.md#会话断开与恢复)处理。

**写入沿用审批时的文件版本。** 即使首次 Write 前没有 Read，[Sandbox](../../../packages/ohbaby-agent/src/sandbox/facts.ts) 也会在准备和复核时检查目标，避免覆盖用户在审批期间保存的内容。

- 宿主在发起审批时固定目标和完整的 [FileVersion](../../../packages/ohbaby-agent/src/tools/utils/file-versions.ts#L17)。直接放行时用本次准入检查取得的版本。执行前复核和工具读到的版本都要与它一致，远端写入再用同一个版本作为 [`previous`](../dfd-interface.md)。即使文件号没变，版本变化也要报冲突。已知旧版本的冲突检查照常保留，首次写入无需额外调用 Read。
- 审批时文件不存在，只允许排他新建。期间有人抢先创建，或已存在的文件消失、路径改指其他文件，立即停止本次写入。不能用刚读到的版本替换原依据再试。

## 4. 本机文件历史与远端写入核查

**文件历史只管理本机文件。** 本机 Edit 和 Write 沿用[现有备份与恢复规则](../../problem-lists/2026-12-14-rewind-files/improve-1/00-discussion.md)。远端调用跳过 [File History 的备份准备](../../../packages/ohbaby-agent/src/services/file-history/recorder.ts#L69)，不为备份额外下载原文，不写入本机文件历史。执行器也不创建旧文件副本或备份目录。远端临时文件只暂存本次要写入的新内容。成功替换后，ohbaby 无法恢复远端旧版本。

Edit 仍需读回原文做文本替换，Write 也可能为预览读回旧文本。工具参数、输出和差异可能随会话保存。取消原文备份不保证文件内容只在远端出现。

- **按设备区分文件。** [文件版本](../../../packages/ohbaby-agent/src/tools/utils/file-versions.ts#L6)和锁仍按 `fsId` 与目标规范路径区分文件。同一设备上的路径别名指向同一文件时共用锁。不同设备上的同名文件互不影响。
- **区分设备后再展示。** [工具结果](../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L202)、[上下文压缩](../../../packages/ohbaby-agent/src/core/context/file-ops.ts#L45)和消息撤回后的提醒要标明设备，避免把同名文件合并。设备名称只作展示。现有可选的[本机 Git 快照](../../../packages/ohbaby-agent/src/snapshot/run-hook-adapter.ts#L56)只处理本机目录。

**宿主只为远端写入保存必要的核查信息。** 例如，树莓派可能已替换文件，但宿主在收到回执前退出。核对当前内容只需要知道原本要写入什么，不需要旧文件正文。

1. **发送前记录。** 宿主在调用远端 `writeAtomic` 前，按会话和本次调用保存工作区标识、`fsId`、规范路径、审批时的版本或不存在条件，以及最终写入内容的字节数和 SHA-256 摘要。摘要覆盖 BOM 和换行。记录不含文件正文或备份引用。保存失败就不发送写入请求。
2. **按[提交结果](./dfd-interface.md#远端写入结果)处理。** 已确认提交或确定未提交时，记录工具结果并结清本次核查记录。可能已提交但缺少回执时，保留记录并标明目标和结果未知。同一轮连续写两次，第二次失联不改变第一次的结果。
3. **重启后按需核对。** 宿主退出时若没有留下明确结果，重启后仍按待核实处理。撤回消息和本机备份回收不影响未结清的记录。重启或重连不触发批量读取、恢复或重发。

### 写入回执丢失后由 Agent 核对

**当前内容与预期完全一致，Agent 就继续任务，用户无需确认。** 例如，树莓派保存了 `config.yaml`，但宿主没收到写入回执。Agent 可以自行核对文件，再继续跑测试。工具记录显示“已核对，当前文件与预期一致”。这次核对只说明所读版本的内容，原写入是否成功仍然未知。

1. **核对原目标。** 当前任务仍在进行时，Agent 可主动发起只读核对。宿主按本次写入记录复核原工作区绑定、`fsId`、规范路径和当前读取权限。写入审批不授予额外读取权限。已经有同一目标、写入尝试之后取得的完整有效读取结果时可以直接比对。不能拿写入前的预览或本机同名文件作证。
2. **让宿主比对完整内容。** 预期值取自 Write 或 Edit 最终准备发送的字节，包含 BOM 和换行。宿主沿用[按字节读取](../dfd-interface.md#33-文件与搜索)，在同一稳定版本上从头连续读到 `eof`，逐块计算摘要并核对总字节数。空文件也要确认文件存在。[普通 Read 的一页](../../../packages/ohbaby-agent/src/tools/read.ts#L82)不足以证明整份文件一致。只为核对而读取的正文无需发给模型。
3. **一致就结束本次提醒。** 宿主记录核对时的文件版本和结果，原写入仍记为结果未知。其他调用的记录不变。后续写入照常复查版本和权限。内容一致也不能证明命令已执行或进程已退出。
4. **无法核对就保留证据。** 内容不同、目标改指、读取中断或版本变化时，不能据此判定上次写入失败，也不能自动重放旧请求。Agent 可以在有效授权内继续检查差异、推进无关任务。只有缺少必要授权、存在无法自行解决的冲突或任务确实受阻时，才向用户说明需要决定什么。

## 5. 编辑和撤回消息时保留远端文件

**首版只撤回对话，不撤销远端文件改动。** 例如，Agent 在树莓派上改了 `main.py`，用户回到原消息改写需求。宿主按现有流程撤回对话，树莓派上的 `main.py` 保留修改后的内容。重新发送会开始新一轮，任何后续写入都要重新经过调度和权限检查。

| 本次撤回涉及的文件 | 用户能做什么 |
| --- | --- |
| 只有远端文件 | [Web](../../../apps/ohbaby-web/src/ui/session/use-rewind-edit.tsx#L119) 可编辑并重发，[TUI](../../../packages/ohbaby-cli/src/tui/components/rewind/RewindPanel.tsx#L136) 可撤回并回填原消息。提示远端改动保留，不弹出文件恢复选项 |
| 只有本机文件 | 保留现有消息撤回、本机文件恢复和 Undo 行为 |
| 受控测试绑定下两边都有改动 | 默认只撤回对话。用户仍可明确选择同时恢复本机文件，界面写明只影响本机。远端文件始终保留 |

- **恢复只查本机文件历史。** [预览](../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L7426)、[执行](../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L5149)和 [Undo](../../../packages/ohbaby-agent/src/adapters/ui-inprocess/session-undo.ts#L70) 只读取本机文件历史，包括编辑重发后新增的本机记录。远端项不进入文件计数、冲突或不可恢复清单，不触发强制覆盖提示。即使调用方传入 `force`，也不能读写远端文件或误用本机同名路径。
- **撤回消息无需连接设备查文件。** 远端离线时，宿主仍可处理消息。关联任务仍在运行时，沿用[现有停止和清理检查](../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L5114)，停止仍在进行时按忙碌处理。已失联且只剩“清理未确认”记录时，允许仅撤回对话，保留任务记录和待核实的写入记录。本机文件恢复沿用原检查。撤回本身不部署执行器、不重放命令。
- **保留写入事实。** 宿主根据工具结果和待核实记录，在[消息撤回结果](../../../packages/ohbaby-sdk/src/contract/client.ts#L149)中单独提示远端改动保留或结果待核实，并在后续会话提醒中区分设备。已核对一致的记录不再提示待核实。这样即使本机文件数为零，界面也能区分“未修改文件”和“只修改了远端文件”。首版不新增远端删除、恢复或跨设备回滚协议。

## 6. 源码参考和验证顺序

| 本地参考版本与源码 | 借鉴的做法 |
| --- | --- |
| Pi `e5f16d57a`，`packages/durable/src/tools/{write,edit}.ts`、`file-mutation-queue.ts` | Write 直接写入，Edit 读取原文并生成差异。沿用按文件系统和规范路径串行修改的做法，复用现有调度器 |
| DeepSeek Harness `bb6cdc38265`，`packages/core/tools/src/pipeline.ts`、`packages/deliverables/workspace-changes/src/index.ts` | 在策略判断前解析目标。`workspace-changes` 跳过绑定远端执行主机的调用，避免把远端修改当成本机改动 |
| Codex `8b7448bd14`，`codex-rs/core/src/` 下的 `tools/runtimes/apply_patch.rs` 和 `turn_diff_tracker.rs` | 审批键和变更记录都带环境身份。ohbaby 只为本机文件提供备份和恢复 |

先通过本地管道把 Rust 执行器作为第二个文件系统，跑通工具、调度器、审批和写入核查。再接 SSH 验证真实设备、断线和重连。具体场景见[客户端集成测试](./test.md#3-集成点测试integration-points)。
