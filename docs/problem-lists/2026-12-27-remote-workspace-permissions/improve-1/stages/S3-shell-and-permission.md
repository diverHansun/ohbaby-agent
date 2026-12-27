# S3 · Shell 和 Permission 只做一次审批决定

[阶段索引](../../README.md) · [已确认规则](../00-discussion.md) · [验收表](../04-test-and-acceptance.md)

主责 P06、P07、P08。S1 后可以先准备命令分类测试，接入时依赖 [S2](S2-read-and-search.md) 的路径、身份和敏感判断。用户从 w1 查询系统信息时，文件工具和可确认只读的 Shell 应得到相同决定。

## S3 已确认的八项规则

用户已确认 S3-1 至 S3-8。下表记录 [00](../00-discussion.md) 的具体执行规则，尚未实施。当前行为见 [01 的隔离对照](../01-problem-analysis-and-current-state.md)，验收用例见 [04](../04-test-and-acceptance.md)。w1 为已选工作区，x 为同一账号可访问的未选目录。

| 编号 | 目前的处理 | 存在的问题 | 已确认行为 |
| --- | --- | --- | --- |
| S3-1 · 路径和起点 | 远端查文件和启动进程共用工作区范围 | 读 x、显式 cwd=x、cd 到 x 在三档都可能提前失败 | 复用 S2 的路径核实。分别判断起点、每段生效目录、隐含目标和显式读写。仅本次允许在 x 启动，下一次回到 w1。写 x 仍算外写 |
| S3-2 · 普通查询 | 默认允许的参数组合很少，部分命令缺路径事实 | `ls -la` 直达，`ls -l`、`df -h /` 却要审 | 复用现有参数分析，覆盖下文常见查询。核实参数和目标，程序的判断按 S3-3 执行。修改型选项按实际操作判断 |
| S3-3 · 同名程序 | 分析器从词元提取脚本，执行时由登录 Shell 解析命令 | 有 Shell 的路径也不能证明 `ls` 一定是系统程序 | 采用 B。仅对 S3-2 的简单查询信任账号原有登录环境。已知覆盖或不确定操作不免审，命中项目脚本转执行审批。保留原命令和登录方式 |
| S3-4 · 组合与输出 | 普通管道不属于简单语法，部分命令另有放行分支 | 只读管道误审。仅增加命令名又可能漏掉后段脚本或外写 | 先逐段判断普通管道与 `&&`，同一组事实整条只作一次决定。文件重定向按真实目的地，描述符复制本身不算文件写入。任一段命中硬限制则整条拒绝 |
| S3-5 · 递归与敏感项 | 文件工具能过滤，原始 Shell 命令不使用这些过滤器 | 只检查搜索起点会漏掉敏感后代，改写命令又会改变结果 | 明确普通目标免审。明确敏感或无法确定递归范围时，前两档只审本次，Full access 依原表。可提示改用文件工具，不自动代换 |
| S3-6 · 脚本与任务 | 已识别文件和工作区项目任务有直接放行分支 | 查看和执行脚本在隔离对照中都免审 | 读普通脚本免审。直接、解释器、包管理器和刚写出的脚本统一走执行审批。展示实际命令、目录、入口和显式输出。转发目标不明时仅批本次 |
| S3-7 · Git | 部分 status 先放行，其他操作看仓库归属，远端缺 readGit | 只知道仓库路径无法判断钩子或外部程序是否运行 | 移除 status 的提前放行。按需查当前设备的最少事实。确认只读且无外部调用才直接允许。钩子按脚本处理，未知只审本次，其他沿用原 Git 规则 |
| S3-8 · 复核与记住 | 已有启动前复核和精确键，路径身份不足以反映原地改写 | 审批等待时变更与下次重跑应区别处理 | 等待时核对已知直接目标版本和程序，变化就重判。两次运行之间按命令、具体目标及仍有效的授权复用。明确记住同一项目任务后，任务正文改变仍可命中，选择前说明 |

## 从命令到执行

1. **P06 确认目录。** [prepareShell](../../../../../packages/ohbaby-agent/src/tools/bash.ts#L127) 和 [preflightSandboxShellAnalysis](../../../../../packages/ohbaby-agent/src/sandbox/preflight.ts#L84) 核对显式 cwd、每段 cd 后的实际目录及无参数命令的隐含目标。由 [spawn](../../../../../packages/ohbaby-agent/src/execution/remote/process.ts#L32) 在核准的规范目录启动。跨目录启动不授予该目录写权限，下一次调用仍以原工作区为起点。
2. **P07 补齐操作事实。** [analyzeShellCommand](../../../../../packages/ohbaby-agent/src/shell/analysis/parser.ts)、[extractShellPathFacts](../../../../../packages/ohbaby-agent/src/shell/path-args.ts#L191) 和 [解释器识别](../../../../../packages/ohbaby-agent/src/shell/interpreters.ts) 负责识别实际读写、脚本、管道、重定向和动态部分。只有每段参数组合都可确认、敏感判断完整时，才把整条管道认作普通查询。区分重定向到文件与描述符复制。
3. **P07 统一裁决。** [isDefaultApprovalCommand](../../../../../packages/ohbaby-agent/src/permission/default-approval.ts) 与 [commandPolicy、decideTool](../../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L211) 共用同一只读依据。沿用[原优先级](../../../2026-12-16-permission-policy/improve-1/00-discussion.md#L114)。角色与执行环境的强制约束独立生效。[Shell 硬限制](../../../../../packages/ohbaby-agent/src/permission/shell.ts#L86) 三档都拒绝。Full access 跳过常规审批和普通会话 deny。前两档先检查生效的会话拒绝规则，再合并敏感、脚本、外写与已有特殊规则。对同一组事实只发一次审批，不能先运行其中一段。
4. **P08 收回脚本免审。** 移除直接执行、解释器及包管理器任务的工作区免审分支。本机与 SSH 都覆盖刚写出的脚本、test、build、lint 和转发参数。读取普通脚本内容仍可直接允许。审批展示实际命令、目录、可识别的脚本、项目清单与显式输出。批准运行不能保证脚本内部只写项目目录。

**S3-1 的实现边界。** [prepareShell](../../../../../packages/ohbaby-agent/src/tools/bash.ts#L127) 先核实用户指定的 cwd，命令内的 cd 仅影响后续相应步骤。`cd ../x && ls` 仍从 w1 启动，在 x 列目录。`cwd=x` 加 `pwd` 则直接从 x 启动。两者都要检查 x 的真实位置和敏感性。跨目录时只对当前请求下发获准的规范起点作为 root，同时显式核对 cwd。执行器的 [Exec::command](../../../../../packages/ohbaby-exec/daemon/src/process.rs#L49) 用本次核准的起点检查 cwd。该检查不隔离进程内部的文件访问。不能把 x 加入工作区来解决启动问题。

**S3-2、S3-4 的最小范围。** 从已有 pwd、cd、cat、head、tail、wc 和 ls 入手，补齐 `ls -l`、`ls -la`、`df -h /`、`free -h`、`uname -a`、`hostname` 查询、`whoami`、`uptime`。单独验证路径、选项和值，不把所有同名命令都算成只读。沿用 [解析树](../../../../../packages/ohbaby-agent/src/shell/analysis/parser.ts#L233) 区分普通管道、条件执行和动态语法。`cat a.txt` 接 `wc -l` 可以整条免审。再把结果写到 x 时，将输出目标并入同一决定。删除、安装和推送保留现有独立条件。无法解释的语法不提供记住选项。参考 [Codex 的分段和 Claude Code 的选项校验](../03-reference-projects.md)，不另写 Shell 解释器。

**S3-5 的判断。** 在普通目录列出 .env 这个名字，和 `cat .env` 读取正文是两件事。对可确认只查普通文件的命令，按 S2 的原路径与实际目标判断。递归正文搜索可能打开无法事先核实的文件时，前两档单次审批。只返回匹配文件名或数量仍可能读正文。审批说明覆盖的目录和原因，不假装已经套用 Grep 的过滤。显式敏感访问、动态命令和不确定范围均不能产生可复用授权。

## S3-3 · 采用 B 方案

用户已确认「S3-3 采用 Opus 和 Neon 建议的 B 方案」。保留登录 Shell 和用户的原始命令。对于直接写命令名的简单查询，允许信任该账号原有的登录环境。以 `ls -l` 为例，无须额外证明登录 Shell 最终调用了哪一个 ls。

| 场景 | 处理 |
| --- | --- |
| 属于 S3-2 的简单查询，参数与普通目标明确，没有已知的解析覆盖 | 直接允许。普通管道或条件组合仍逐段判断 |
| 指定程序路径，如 `/bin/ls` 或 `./ls` | 核对实际目标。可信系统查询照常允许，项目脚本走执行审批 |
| 本次覆盖 PATH、已知 PATH 含相对项、定义别名或函数、加载脚本，或目标无法核实 | 不适用 B。能确定的执行按实际行为处理，仍有不确定性时前两档只审本次 |
| Git、项目任务、解释器、敏感访问、递归范围不明或会话授权复用 | 分别走 S3-5 至 S3-8 原规则。B 不提供程序身份证明，也不产生可复用授权 |

[resolveShellExecutionTarget](../../../../../packages/ohbaby-agent/src/shell/interpreters.ts#L296) 从参数识别脚本入口。[hello](../../../../../packages/ohbaby-exec/daemon/src/environment.rs#L43) 只报告 Shell 路径。[shellArgs](../../../../../packages/ohbaby-agent/src/shell/preflight.ts#L42) 在 POSIX 上保留 `-lc`。不额外启动 Shell，不扫描用户全部配置，不把命令名改成指定路径。这个选择可能让登录配置里已有、宿主不知道的同名函数随查询运行。验收须明示这项信任假设，不得声称已核实程序身份。

## 复审后的取舍

Opus 5.6 和 Gemini 4 Neon 分别进行纯文本复审，两次工具调用均为零。S3-3 采用上文的 B 方案。S3-5 直接按操作和目标判断，不预扫目录。

**S3-5 · 不扫描子树来证明安全。** 直接复用现有解析结果。除 S3-3 对简单命令名的信任外，只要操作、参数、程序或范围仍有疑问，不能因命令名在默认表里就跳过 [事实完整性检查](../../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L443)。前两档适用下表，Full access 沿用 00。这里的免审均以没有其他风险操作为前提。

| 操作 | 处理 |
| --- | --- |
| 普通目录的单层 `ls -la` | 可列出 .env 名称。目录本身敏感则只审本次 |
| 明确列出的普通文件 | 对每个目标同时查原路径与实际路径。指向敏感文件的链接只审本次 |
| `grep -rl key .`、递归正文搜索 | 即使最终只输出文件名，仍会打开不确定的后代。只审本次，不预扫，不复刻文件工具过滤器 |
| `ls -R`、通配符、find 等动态扩展访问范围 | 不能从参数确定全部目标或排除敏感子树时只审本次。不因工具名称就拦截已明确的普通查询 |
| Git 读取历史中的文件正文 | `git show HEAD:.env` 不因 Git 只读就免除敏感判断。对象和路径无法确定时只审本次 |

**S3-8 · 复用既有版本和授权键。** [boundaryIdentity](../../../../../packages/ohbaby-agent/src/sandbox/facts.ts#L271) 只比较对象身份不足以发现原地更改。审批期间用已有文件版本核对直接脚本及清单，复用授权时不加入源码版本。仅核对与解析相关的条件，不额外维护环境快照。[敏感文件表](../../../../../packages/ohbaby-agent/src/sandbox/denylist.ts#L14) 已含 .profile 等常见启动文件，保留原规则。这不证明既有登录配置的内容安全。

## Git 间接执行

[isDefaultApprovalCommand](../../../../../packages/ohbaby-agent/src/permission/default-approval.ts#L54) 对部分 status 直接返回真，[commandPolicy](../../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L279) 会跳过后续 Git 分支，[decideTool](../../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L438) 又允许默认命令跳过事实不完整的检查。先让相关 Git 事实参与判断。[inspectGit](../../../../../packages/ohbaby-agent/src/sandbox/git.ts#L145) 当前依赖可选 readGit。本机已有 [readLocalGit](../../../../../packages/ohbaby-agent/src/execution/local-git.ts)，远端 [remoteProcess](../../../../../packages/ohbaby-agent/src/execution/remote/process.ts#L22) 尚未提供。按以下顺序处理。

- 先核实实际 Git 程序。随后能仅凭操作和参数确认没有外部调用的普通只读查询直接放行。其余按需取目标设备的最小事实，不能以本机仓库补全远端。
- 复用受限的 readGit，先区分「未配置」和「查询失败」。[本机实现](../../../../../packages/ohbaby-agent/src/execution/local-git.ts#L42) 按名称调用 git，部分失败返回空数组，不能把空数组当成已排除外部程序的证据。本机与远端共用 [safeGitMetadata](../../../../../packages/ohbaby-agent/src/shell/git-args.ts) 和受限参数构造，远端复用 exec 与可信系统 Git 的绝对路径。验证程序与用户命令的解析一致，固定参数、限时限量，预检不运行待审命令。由 Git 解析生效配置及 include，只取相关键。不能把预检自身禁用的监视器或钩子当作原配置已关闭。
- 能触发钩子、外部监视器、比较程序等脚本时归入执行审批。无法确认程序、配置或目标时按不确定命令处理，不可记住。确认不会调用外部程序的普通暂存和提交仍沿用原规则。不能静默跳过用户的项目检查，推送等已有独立限制保留。

## 这次复核和下次复用分开处理

| 时间 | 需要比较的事实 | 变化时的处理 |
| --- | --- | --- |
| 等待审批至实际执行 | [recheckBoundary](../../../../../packages/ohbaby-agent/src/sandbox/facts.ts#L300) 复核执行环境、程序解析条件和实际程序身份，核对直接脚本与项目清单的版本、相关 Git 配置及实际目录授权 | 旧批准失效，重算并重新判断，不能先记住再执行。只比较路径无法识别原地修改 |
| 下一次相同调用 | [exactGrantKey](../../../../../packages/ohbaby-agent/src/permission/matcher.ts#L366)、[requestApproval](../../../../../packages/ohbaby-agent/src/permission/manager.ts#L683) 比对根会话、执行环境、程序解析条件、实际程序身份、命令、参数、cwd、文件系统、规范目标、输出和实际依赖的授权实例 | 明确选择 Always allow 才可复用。源码内容变化本身不清除已记住的同目标授权。换目标、改参数、重加同一路径均重新判断 |

本机和 SSH 使用相同的失效条件，依据来源见 [S4 的本机与远端区别](S4-write-and-revocation.md#复审后的实现取舍)。无关目录调整不撤销旧批准。审批中事实变化会触发重判，「一次裁决」只针对同一组已核实的事实。

程序身份指实际启动的程序，如解释器或包管理器。直接执行的项目脚本按规范目标路径匹配。仅比较影响这次程序解析的条件，不把完整环境变量、凭据或全部源码写入授权键。无法核实就不复用。

**包管理器任务的直接目标。** 依据 [03](../03-reference-projects.md#项目任务的授权复用) 复用现有精确键。`pnpm test` 绑定本次包管理器程序、清单规范路径和任务名，另带显式参数、输出和授权依赖。两次调用间只改清单中的 scripts.test、前后置任务或项目源码，已记住的授权仍可命中。不要把清单版本写进跨调用的键。等待本次批准时若清单版本变化必须重新判断。多项目、转发或动态入口不能完整定位时只批本次。Git 可直接识别的钩子路径变化仍算目标变化。

`policy.summary` 只含人工和 AI 共用的操作事实。由后端在[最终生成审批信息](../../../../../packages/ohbaby-agent/src/permission/manager.ts#L71)时复用项目任务的判定，仅对确实提供 Always allow 的人工请求在展示摘要下加一行提醒，例如 `Always allow covers this project task for this session, even if its script changes.` 通过 [toUiPermissionRequest](../../../../../packages/ohbaby-agent/src/adapters/app-events/permission-projection.ts#L28) 沿用 description。提醒不传入 AI 审核，不修改命令文本或授权键。不引入永久规则或前缀匹配。

单次批准与 AI 通过不自动写入会话授权。敏感、动态或目标不完整的请求不提供记住选项。命令授权和输出文件授权不能互相冒用。与 S4 共同维护授权实例的匹配方式。

## 验收与交接

- [审批单测](../../../../../packages/ohbaby-agent/src/permission/evaluator.unit.test.ts)、[精确授权](../../../../../packages/ohbaby-agent/src/permission/exact.unit.test.ts)、[cwd](../../../../../packages/ohbaby-agent/src/tools/bash-cwd.integration.test.ts)、[调度联验](../../../../../tests/integration/core/bash-tool-scheduler.integration.test.ts) 对照 `ls -l`、`ls -la`、`df -h /`、`free -h`、`uname -a` 和明确只读管道。加入外写、状态修改参数、递归敏感目录和多段含脚本命令，批准前不得启动任一段。
- 对本机与 SSH 分别跑 [04 的重复执行及 Git 用例](../04-test-and-acceptance.md)。覆盖同路径内容变化发生在审批中与两次调用间两种情况。外部程序只用预制夹具，断言审批前未启动。
- P18 比较人工拒绝、AI 拒绝、审核服务失败、未启动与真实非零退出。保留输出、退出码和原执行结果。多段命令最终退出 0 不能被解释为每一步都成功。
- 提交给 S4 的是同一次预检得到的目标、显式写入和授权依赖。若回退，不能仅恢复脚本免审而保留已放开的跨目录启动。
