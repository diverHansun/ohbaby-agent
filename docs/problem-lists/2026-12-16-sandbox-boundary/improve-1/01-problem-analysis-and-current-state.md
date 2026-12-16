# 01 · 现在是谁在检查路径

基线为 2026-12-16 的 `main@6de78fb5`。阶段 1 已合入，以下描述当前本机行为。本文的源码路径相对 [packages/ohbaby-agent/src](../../../../packages/ohbaby-agent/src/)。

## 一次工具调用经历了什么

1. [Run Manager](../../../../packages/ohbaby-agent/src/runtime/run-manager/manager.ts) 在启动时选定执行能力，用 `execution.fs` 获取 Sandbox 租约。租约代表一次使用上下文的权利。主会话按 `sessionId` 区分，子作用域再带上 `contextScopeId`。
2. [worker](../../../../packages/ohbaby-agent/src/runtime/run-manager/worker.ts) 把租约的路径检查、目录和保留引用的方法，与 [execution/types.ts](../../../../packages/ohbaby-agent/src/execution/types.ts) 中的 `fs / search / process` 合成一个工具环境。工具已能通过环境访问目标机器。
3. [调度器](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts) 在 `createPermissionContext` 等位置判断读写范围。外部访问获准后，调度器还会包装本次调用的路径方法。[Bash](../../../../packages/ohbaby-agent/src/tools/bash.ts) 用同一份 Shell 分析结果做预检，再通过环境启动进程。
4. [本机适配器](../../../../packages/ohbaby-agent/src/sandbox/adapters/host-local.ts) 验证目录，声明 `isolation: "none"`。例如预检可以看出脚本的位置，脚本运行后自行打开的文件没有逐一经过这些检查。

## 三个问题

### S1 · 同一条路径，答案取决于谁在问

当前[调度器](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts)用 `confirmExternalReadPermission` 处理外部目录询问，还用 `createExternalReadEnvironment` 让工具在本次调用内读取已核实的外部目标。两者用途不同。只去掉询问，租约仍可能挡住读取。直接把外部目录加成工作区，则会扩大写入范围。

调度器中的几处名单用途不同。

- [子代理禁用列表](../../../../packages/ohbaby-agent/src/core/tool-scheduler/constants.ts#L37)写死了 `agent` 和 `history`。[代理注册](../../../../packages/ohbaby-agent/src/agents/registry.ts#L67)和[代理创建](../../../../packages/ohbaby-agent/src/agents/manager.ts#L86)引用同一份列表。[生成工具列表](../../../../packages/ohbaby-agent/src/core/tool-scheduler/registry.ts#L104)和[实际调用](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L2305)都会检查角色能否使用工具。
- [敏感路径名单](../../../../packages/ohbaby-agent/src/sandbox/denylist.ts)在 Sandbox，调度器收到命中结果后[直接拒绝](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1297)。调度器还会[自行查会话目录拒绝规则](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L2117)，并在[显式审批](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1276)时判断权限等级。这些决定分散在 Permission 外。
- [文件工具名称集合](../../../../packages/ohbaby-agent/src/core/tool-scheduler/constants.ts#L31)用于[处理工具结果中的文件操作信息](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L207)，不决定访问权限。

现有 [Permission 求值器](../../../../packages/ohbaby-agent/src/permission/evaluator.ts) 在默认等级、无额外规则时，对普通写工具返回 `ask`。即使 Sandbox 判定目标位于工作区内，用户仍可能收到 Write 或 Edit 的工具审批。要落实 [问题 02](00-discussion.md)，还需要 2A 根据工作区覆盖情况调整普通文件写入的默认决定。

[lease.ts](../../../../packages/ohbaby-agent/src/sandbox/lease.ts) 对已有路径调用 `realpath`，对写目标调用 `targetPath`，最后都查 [TrustedRootRegistry.contains](../../../../packages/ohbaby-agent/src/sandbox/trusted-roots.ts)。这个结果单独用来判断能否写入会丢掉授权类型。调度器用 `isOutsideTrustedEnvironment` 和 `isOutsideWriteTrustedEnvironment` 补充区分，Bash 又过滤一遍根目录。

例如用户记住了外部目录的读授权。通用检查能找到这个目录，调度器仍要把写操作认作外部写。直接删除调度器里的这段逻辑会扩大权限。[本机 Rewind](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts) 也在调用同一个写范围判断。

[preflight.ts](../../../../packages/ohbaby-agent/src/sandbox/preflight.ts) 还通过 [denylist.ts](../../../../packages/ohbaby-agent/src/sandbox/denylist.ts) 标记敏感和禁止路径，生成审批匹配信息。调度器的 `denylistRejection` 据此拒绝调用。这里混在一起的有路径事实、产品规则和执行流程三件事。详见 [02 的分工与交接](02-optimization-plan-and-change-scope.md)。

还有一处信息缺口。[Shell 分析结果](../../../../packages/ohbaby-agent/src/shell/analysis/types.ts) 的 `pathArgs` 列出命令涉及的路径，但没有逐项标注读写方向。实测两条方向相反的简单 `cp` 都归为 `mutating`。只看整个命令的分类和外部路径列表，分不清外部路径是来源还是目的地。

[调度器测试](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.unit.test.ts) 还覆盖了先问外部目录、再问 Bash 的行为。2B 需要把多个路径的事实交给同一次命令判断。是否合并用户可见的请求由 2A 讨论，见[历史问题](../../2026-11-23-bash-double-approval/README.md)。

### S2 · 文件查询已经能换目标，路径计算和文件标识还认本机

当前 [WorkspaceFiles](../../../../packages/ohbaby-agent/src/execution/types.ts#L134) 提供 `realpath`、`targetPath` 和供资源锁使用的 `resourcePath`，尚未提供文件系统标识。两个执行环境即使都返回 `/repo/a.ts`，调用方也无法据此判断它们是否在访问同一套文件。

[运行时](../../../../packages/ohbaby-agent/src/runtime/run-manager/manager.ts) 已经选择了执行能力，[本机环境](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/host-local-environment.ts) 还要再建一张注册表，只注册 `HostLocalAdapter`。它验证工作目录、返回固定的能力信息和命令目录，销毁时没有资源要清理。[本机执行实现](../../../../packages/ohbaby-agent/src/execution/local.ts) 已经提供文件查询和 `localCommandContext`。两处都在描述同一个本机目标。

[包入口](../../../../packages/ohbaby-agent/src/index.ts) 重新导出了 [Sandbox 接口](../../../../packages/ohbaby-agent/src/sandbox/index.ts)。移除适配器会影响导入这些符号或向 `SandboxManager` 传入注册表的调用方。

- [boundary.ts](../../../../packages/ohbaby-agent/src/sandbox/boundary.ts)、[paths.ts](../../../../packages/ohbaby-agent/src/sandbox/paths.ts) 和 [path-canonicalize.ts](../../../../packages/ohbaby-agent/src/utils/path-canonicalize.ts) 仍使用宿主的路径库、平台或用户目录。只替换文件查询，可能先在 Mac 上把相对路径算错，再拿去查询另一台机器。
- [manager.ts](../../../../packages/ohbaby-agent/src/sandbox/manager.ts) 按会话作用域查上下文。[本机环境](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/host-local-environment.ts) 负责核对工作目录，有活动租约时拒绝切换。这个键本身无法区分两个环境里的同名目录。
- [FileVersions](../../../../packages/ohbaby-agent/src/tools/utils/file-versions.ts) 按作用域和路径记版本。[资源调度](../../../../packages/ohbaby-agent/src/core/tool-scheduler/resources.ts) 按路径和目录覆盖关系比较冲突，[直接写入锁](../../../../packages/ohbaby-agent/src/tools/utils/file-locks.ts) 复用它。若直接接第二台设备，同名路径可能共享版本或互相排队。这是扩展风险，当前生产环境只有本机。
- [会话规则匹配](../../../../packages/ohbaby-agent/src/permission/matcher.ts) 也没有单独的目标文件系统标识。仅在 Sandbox 中分开两个上下文，仍无法证明同名路径的授权不会被复用。

### S3 · 不同范围的状态共用一份工具环境

当前有两处会记住外部目录审批。[PermissionManager](../../../../packages/ohbaby-agent/src/permission/manager.ts#L289) 在收到 `always` 时保存会话规则。[调度器](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L1365) 还会在外部 Shell、读或写审批的相应分支调用 `trustPath`，由 [SandboxLease](../../../../packages/ohbaby-agent/src/sandbox/lease.ts#L96) 把目录写进上下文。会话规则和目录集合有不同的作用域和生命周期。只清掉其中一份，另一份可能继续影响下次调用。

这也解释了为何不能只删除 `trustPath` 调用。工具实际读写时仍会经过租约的路径检查。迁移时要验证，Permission 允许的外部操作无需把目录加入上下文就能执行，且同一租约下的其他调用不会继承这次许可。

| 状态 | 现有归属和期限 | 重构风险 |
| --- | --- | --- |
| 工作区、已登记的外部根 | 上下文持有。Permission 会话规则另存，重建上下文不等于清除规则 | 把临时放行写进长期目录集合 |
| 存储目录、scratch | 每次获取租约时重新加载，异步返回后核对原上下文 | 新一轮沿用过期目录 |
| 本次外部访问、工具输出只读例外 | 调度器包装本次环境。[tool-results-read.ts](../../../../packages/ohbaby-agent/src/core/tool-scheduler/tool-results-read.ts) 另行验证宿主文件 | 一次批准污染并发调用，或者把宿主输出目录带到别的目标 |
| Run、真实工具、后台命令 | 各保留自己的引用。[Bash 任务注册表](../../../../packages/ohbaby-agent/src/shell-jobs/registry.ts) 在接管任务后负责释放 | 把取消等待误当作真实工作结束，提前销毁上下文 |

当前 [ExecutionBoundary](../../../../packages/ohbaby-agent/src/execution/types.ts#L32) 声明了 `retain()`。[worker](../../../../packages/ohbaby-agent/src/runtime/run-manager/worker.ts#L114) 把它绑定到 Sandbox 租约。[调度器](../../../../packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts#L877) 用它保护尚未结束的工具操作，[Bash](../../../../packages/ohbaby-agent/src/tools/bash.ts#L334) 还会单独取得引用交给后台任务。两者可能在不同时间结束。

[租约](../../../../packages/ohbaby-agent/src/sandbox/lease.ts#L104) 跟踪自身引用，[管理器](../../../../packages/ohbaby-agent/src/sandbox/manager.ts#L294) 还跟踪活动租约和等待清理的操作。[Rewind](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts#L1861) 即使只需要核对本机文件，也要先取得租约。问题 06.3 要解除这些依赖，同时保留实际工作结束前的资源保护。

[调度器的链接改指测试](../../../../packages/ohbaby-agent/src/core/tool-scheduler/preparation.integration.test.ts) 验证了审批等待期间的变化。若同一工作区的链接从旧目录改指新目录，调度器会再次询问。第二次批准后只写新目标。[外部读写测试](../../../../packages/ohbaby-agent/src/execution/admission.integration.test.ts) 还覆盖了第二次被拒绝时不执行工具的分支。

## 与 Permission 互审核实的入口

- [搜索接口](../../../../packages/ohbaby-agent/src/execution/types.ts#L148) 目前只有 Grep 和 Glob。[List](../../../../packages/ohbaby-agent/src/tools/list.ts#L55) 直接读目录。[Grep 参数](../../../../packages/ohbaby-agent/src/tools/utils/ripgrep-search.ts#L109) 按顺序应用 glob，显式文件有不同语义。[Glob](../../../../packages/ohbaby-agent/src/tools/utils/ripgrep-files.ts#L74) 还能忽略默认排除项。只在结果里删掉片段不能阻止读取。
- [运行时](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts#L845) 注册当前所属会话的目录。[系统区判断](../../../../packages/ohbaby-agent/src/sandbox/trusted-roots.ts#L113) 依赖这些根。[其他会话的旧用例](../../../../packages/ohbaby-agent/src/tools/session-storage.scheduler.integration.test.ts#L431) 涉及拒绝审批，不能据此认定当前已经强制隔离所有会话。跨会话判断还要用[存储总根](../../../../packages/ohbaby-agent/src/paths/session-storage.ts#L17)和[可信归属链](../../../../packages/ohbaby-agent/src/paths/execution-directory.ts#L11)。
- [Shell 预检](../../../../packages/ohbaby-agent/src/shell/preflight.ts#L81) 在审批前可抛出拒绝。除了调度入口，[直接调用 Bash](../../../../packages/ohbaby-agent/src/tools/bash.ts#L307) 也会自行准备命令。两条路径要一起迁移。
- [恢复预览及 Undo](../../../../packages/ohbaby-sdk/src/contract/client.ts#L118) 尚无敏感访问和删除清单。[Undo 可用性查询](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts#L7269)也会调用计划生成。两个方向都经过 [checkTarget](../../../../packages/ohbaby-agent/src/services/file-history/restore.ts#L101)，会对可读的现有文件打开正文计算摘要。[现有预览摘要](../../../../packages/ohbaby-agent/src/services/file-history/restore.ts#L171)包含这一步的结果。仅在执行按钮前加确认会漏掉预览和可用性查询。
- [失败补偿](../../../../packages/ohbaby-agent/src/services/file-history/restore.ts#L303) 按执行记录逆序恢复，当前内容摘要不能区分同内容的替换文件。应在本次执行日志保留写后身份和版本，不能承诺历史数据已具备该信息。
- [Git 参数处理](../../../../packages/ohbaby-agent/src/shell/git-args.ts#L31)提取子命令时会跳过 `-C`、`-c` 等全局选项。另有路径提取，但不能据此还原有效配置。[阶段 1 的执行接口](../../../../packages/ohbaby-agent/src/execution/types.ts#L69)提供文件、搜索和进程能力，未直接提供实际仓库、推送地址或目标分支。

## 普通外部读取开放前还要检查哪些位置

[全局与项目 MCP 配置](../../../../packages/ohbaby-agent/src/config/mcp/loaders.ts#L37)都可能保存环境变量和请求头。[写入逻辑](../../../../packages/ohbaby-agent/src/config/mcp/writer.ts#L196)将配置写为 JSON。[服务进程](../../../../packages/ohbaby-server/src/runtime/daemon/supervisor.ts#L361)运行时会把连接信息写入[状态文件](../../../../packages/ohbaby-server/src/runtime/daemon/scope.ts#L58)。仅识别会话存储和常见密钥扩展名，会漏掉这些普通名称的文件。

[配置根目录](../../../../packages/ohbaby-agent/src/paths/ohbaby-home.ts#L61)、[平台数据目录](../../../../packages/ohbaby-agent/src/paths/ohbaby-home.ts#L97)和[实际数据库路径](../../../../packages/ohbaby-agent/src/services/database/path.ts#L12)可以分开设置。只匹配默认的 `~/.ohbaby` 不足以识别产品数据。

## 和已有设计对照

| 文档 | 代码现状 | 需要澄清 |
| --- | --- | --- |
| [Sandbox 职责](../../../sandbox/goals-duty.md) 把后端适配和边界都放在 Sandbox | 执行能力已由阶段 1 提供，Sandbox 仍持有目录及生命周期 | 后续 SSH 只接一套执行接口。旧文档的 `core/policy` 等名称也已过时 |
| [Sandbox 架构](../../../sandbox/architecture.md) 描述多种适配器 | 本机组合只注册 HostLocalAdapter | 不能据此声称已经有容器隔离 |
| [工具输出只读规格](../../../sandbox/improve-3/02-change-spec.md) 限制特例范围 | 内建工具身份和宿主物理路径都要验证 | 迁移通用检查时保留这条专用路径 |

现有 [阶段 1 测试](../../2026-12-15-execution-environment/improve-1/05-implementation-acceptance.md) 已覆盖模拟环境查询、外部审批、取消和资源清理。还需要验证同名路径跨环境的身份，以及同一目录在读、写、Shell 三种操作上的差别。[04](04-test-and-acceptance.md) 将两类验证分开列出。
