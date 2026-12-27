# 03 · 相邻项目如何处理同类问题

以下是 2026-12-27 在本机 `code-cli/` 下核对的源码快照。路径以各仓库为起点。参考范围限于表中的函数，不推断这些项目完整的远程安全模型。

| 项目与提交 | 代码位置 | 看到了什么 | 对 [02](02-optimization-plan-and-change-scope.md) 的影响 |
| --- | --- | --- | --- |
| Codex · `8b7448bd14` | `codex-rs/protocol/src/permissions.rs:1027`，workspace_write_template | 分别给根路径 Read、项目根 Write，临时目录另有配置 | S2、S4 借用读写分离。ohbaby 保留自己的敏感审批、会话临时目录和外写规则。不能据此声称远端进程已隔离 |
| Codex · `8b7448bd14` | `codex-rs/worktree/src/git.rs:167` 和 `git_tests.rs:81` | 内部 Git 调用限制钩子、文件监视器等外部程序，并用独立用例验证 | S3 区分内部元数据查询和用户提交。只约束内部查询，用户请求的提交不能静默跳过项目检查 |
| Codex · `8b7448bd14` | `codex-rs/shell-command/src/bash.rs:37–121`、`codex-rs/core/src/exec_policy.rs:978` | 对可逐段解析的 Shell 命令提取参数序列，复杂语法保留整条命令 | S3 复用现有解析树。仅对能解释每一段的普通管道和条件执行做判断。能拆出命令名和参数，仍不等于已知实际程序 |
| Pi · `e5f16d57a` | `packages/coding-agent/src/core/tools/path-utils.ts:23`，resolveToCwd；`packages/coding-agent/src/utils/paths.ts:135`，resolvePath | 绝对路径独立解析，相对路径从 cwd 起算。getCwdRelativePath 另算与工作目录的关系 | S2、S3 让工作目录承担解析职责。远端继续使用目标平台的路径规则，不能用本机路径库猜测设备 |
| OpenCode · `6eb077c8f8` | `packages/core/src/file-access.ts:379,421`，authorizeExternal、authorizeRead；`packages/core/src/tool/plugin/read.ts:132` | 先定位环境和文件，再核对外部目录与文件权限。尝试替代文件名时会重新判断具体文件 | S2、S4 借用实际目标核对，不沿用外部普通读取另走目录授权的策略。改指后不能把原批准移给其他目标 |
| Claude Code 本地仓库 · `cbb83593` | `src/utils/shell/readOnlyCommandValidation.ts:1650,1684`，validateFlagArgument、validateFlags | 逐项判断选项是否接受值和参数类型，命令还能施加额外限制 | S3 在现有分析结果上检查选项和操作。只覆盖有明确语义和反例的组合，不移植整份命令库 |
| Pi · `e5f16d57a` | `packages/agent/src/agent-loop.ts:847,928,943` | 同一次工具执行的最终错误标记用于工具结束事件和模型的 toolResult 消息 | S1、S6 在宿主归一结果，实时与历史共用事实。保留 ohbaby 已有的拒绝、取消和命令退出区分 |
| Codex · `8b7448bd14` | `codex-rs/core/src/tools/registry.rs:861`、`tools/router.rs:473` | 使用 RespondToModel 传递可返回模型的工具失败 | 可由用户或模型处理的单次错误沿用当前工具结果，损坏通道和无法交付仍归原有故障处理 |
| ohbaby · `6fc2a90d` | [sshFiles](../../../../packages/ohbaby-agent/src/host/ssh-files.ts#L40)、[authorizedFiles](../../../../packages/ohbaby-agent/src/sandbox/authorized-files.ts#L100)、[ExecClient.request](../../../../packages/ohbaby-agent/src/execution/remote/client.ts#L171) | 现成的个人浏览盘根、获准对象包装、能力检查三处可以复用 | S2 复用路径算法，S4 复用每次调用的授权包装，S5 沿用能力协商。不给 Agent 直接复用个人浏览权限 |

## 项目任务的授权复用

核对的是下列匹配函数，不推断各产品执行时是否还有其他拦截。版本沿用上表。

| 参考位置 | 实际保存或匹配的内容 | 取舍 |
| --- | --- | --- |
| Codex · `codex-rs/core/src/tools/approvals.rs:285–303`、`tools/sandboxing.rs:84–128`（同一 src 目录） | cache_keys 组合环境 ID、程序、规范化命令、cwd、TTY 和权限参数。with_cached_approval 只复用 ApprovedForSession | 与 ohbaby 最接近。保留会话精确匹配，不复制无关字段 |
| OpenCode · `packages/core/src/shell/permissions.ts:37–61`、`shell/parse.ts:172,222`、`permission.ts:427` | 解析命令形成 resource 与 save，always 保存项目规则。无法分析的分支不提供保存模式 | 借用不可判断时不记住，不把精确授权放宽为项目通配符 |
| Claude Code 本地仓库 · `src/utils/permissions/shellRuleMatching.ts:187–204` | suggestionForExactCommand 将命令本身作为规则内容，也支持另一种前缀建议 | 不引入本地设置持久化或命令前缀授权 |

三处代码都没有把 npm 任务正文或 pre/post 脚本内容写进这些匹配键。ohbaby 的 [exactGrantKey](../../../../packages/ohbaby-agent/src/permission/matcher.ts#L366) 本来就比较实际操作和目标路径。[commandPolicy](../../../../packages/ohbaby-agent/src/permission/evaluator.ts#L259) 已将普通项目任务指向 package.json。建议沿用，不另写包管理器解释器。代价是同一任务后来可能执行不同代码。用户不想接受这个范围时可单次批准。仍须单独复核每次请求可观察到的敏感目标、硬限制和授权变化。

## 跨目录写入与预览

- **OpenCode** · `6eb077c8f8`，`packages/core/src/file-write.ts:62–103`。先解析实际目标，按该目标检查外部目录权限。之后在锁内取得旧内容、组织差异、请求授权并写入。S4 借用「相对路径从哪里出发、最后改哪个对象」的区分。ohbaby 仍按自己的敏感规则决定什么时候能读原文，不把 OpenCode 的审批流程整套搬过来。
- **Pi** · `e5f16d57a`，`packages/coding-agent/src/core/tools/edit.ts:158–190`。按候选路径组织写入队列，进入队列后再定位文件，取消信号不会提前释放仍有写入可能的任务。S4 复用 ohbaby 的调度资源、文件锁和提交前复核。不同调用仍可操作无关文件。远端是否已经提交以执行器回执为准。

上述项目只能说明处理目标和并发的思路。S4 的跨根父目录核验、核查编号和工作区撤权沿用 ohbaby 自己的协议与会话模型。

## Linux 虚拟文件的读取方式

- **Pi** · `e5f16d57a`，`packages/coding-agent/src/core/tools/read.ts:79–95`。普通文件有正长度时限制读取终点，报告长度为 0 的文件按流读取到 EOF，注释明确提到 /proc。S5 采用实际读取判断 EOF，同时保留 ohbaby 的类型和身份检查。仅处理长度为 0 的情况还解决不了报告 4096 字节、实际只返回几字节的温度节点。
- **OpenCode** · `6eb077c8f8`，`packages/core/src/tool/read-filesystem.ts:198–211,260–288`。分页的补读逻辑遇到短读会继续，读到零字节才停止补读。按行、字节限制交付量。S5 借用短读和预算处理，不向动态文件承诺可从同一字节位置稳定续读。

两处对照都没有给出 ohbaby 的设备树文本例外或远端协议。型号的尾零规则依据本轮设备实测限定，协议选择依据 [01 的模拟回执对照](01-problem-analysis-and-current-state.md)。

## 审批时说明复用范围

- **Codex** · `8b7448bd14`，`codex-rs/tui/src/bottom_pane/approval_overlay.rs:887–926`。遍历本次允许的决定，区分仅本次、会话授权和命令前缀，并在选项中说明范围。S6-3 借用在决定前说清后果的做法，继续使用 ohbaby 的精确授权。
- **OpenCode** · `6eb077c8f8`，`packages/tui/src/routes/session/permission.tsx:225–246`。有可保存范围才显示 always，选中时展示对应说明。ohbaby 已由后端生成 choices，任务变更提醒放在原 description 即可，无需多加一个页面。
- **ohbaby** · [实际投影对照](01-problem-analysis-and-current-state.md#客户端与审批对照)确认命令、目标和多行提醒可以共存。S6 只在 Permission Manager 确认人工请求可以记住时追加提醒。终端和浏览器沿用请求中的选项，不重新判定命令风险。

## 三个容易做错的取舍

- **把整个设备加入工作区。** 这样会同时扩大写入范围。从 w1 读系统版本，不应让 w1 自动取得系统目录的写权限。
- **给设备信息新增专用工具。** 它能解决温度查询，却不能解决读取设备上另一份项目文档、服务日志或配置的需求。通用工具还会继续误报。
- **让执行器理解权限等级。** 同一个执行器通道可能服务多个会话。审批和撤权由宿主按调用管理，执行器只验证这次收到的约束，避免两个位置各自解释同一张表。
