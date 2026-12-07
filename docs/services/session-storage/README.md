# session-storage（会话存储区）

2026-11-05 实施状态：第一期、子代理结果搬迁、第二期 a 工具输出存盘及第二期 b 后端文件 API 已实现；当前归属按 `parentId ?? sessionId` 计算。本文涉及 side chat 共享、fork 独立目录及源文件读取的内容是后续议题的约束，尚未实现或验收；Files 前端已实现，S17 浏览器走查见 [frontend-implementation](frontend-implementation.md)。

> 2026-11-05 实施前复查：已确认不改变 cwd，独立存放临时文件、报告和中间产物；固定规则分别放进主、子代理基础提示词，实际路径由环境提醒提供。先完善本模块，再处理子代理输出。两项权限修正纳入第一期，本轮文档复核暂未发现新的待决阻塞项，见[复查记录](../../problem-lists/2026-11-05-subagent-results-location/improve-1/00-discussion.md#7-实施前复查2026-11-05)。

本模块于 2026-11-04 设计，2026-11-05 补充了权限分档和目录结构。它给会话一个自己的文件目录，放 agent 的临时文件和产物，也放系统替会话记下的文件（子代理的长报告、超长的工具输出）。目录是 `~/.ohbaby/sessions/<ownerId>/`：子代理和 side chat 不单独建目录，直接用所属会话的那一份；fork 出来的会话有自己的。Web 端和以后的 App 端共用同一份存储。

```
~/.ohbaby/sessions/<根会话ID>/
├─ scratch/        agent 自己写的文件，可写（第一期）
├─ subagents/      子代理的长报告，只读（子代理结果搬迁议题）
│  └─ <subagentId>/<executionId>.output
└─ tool-results/   超长工具输出的原文，只读（第二期）
```

名字说明：项目里 workspace（工作区）已经指“用户选的文件夹”，本模块因此叫“会话存储区”，英文 session storage。

## 文档地图

| 文档 | 内容 |
|---|---|
| [goals-duty](goals-duty.md) | 为什么要有它、负责什么、不负责什么 |
| [architecture](architecture.md) | 目录布局、和其他模块的关系、约束与取舍、实施分期 |
| [data-model](data-model.md) | 存储区、子目录、生命周期 |
| [dfd-interface](dfd-interface.md) | 目录怎么建、怎么被 agent 使用、怎么删除；对外接口 |
| [test](test.md) | 测试范围、关键场景、集成点 |
| [backend-implementation](backend-implementation.md) | 后端提交、实际行为、自动化验证和待手工验收项目 |
| [frontend-implementation](frontend-implementation.md) | Files 页的前端提交、行为、测试和浏览器走查 |

`use-case.md` 与 `non-functional.md` 跳过：本模块没有多步骤的业务编排；安全与磁盘占用这两条非功能约束写在 architecture 的约束一节。

## 已确认的决定

| 项 | 结论 | 来源 |
|---|---|---|
| 位置 | 放在 `~/.ohbaby/`（`OHBABY_HOME`）下，不放平台数据目录 | 用户 2026-11-04 确认 |
| 路径 | `~/.ohbaby/sessions/<ownerId>/`，不按工作区分组 | 用户确认。会话可以在工作区之间移动，按工作区分组就要搬目录 |
| 归属 | 目录按“所属根会话”分：子代理用根会话的目录，side chat 用主会话的目录，fork 出来的会话用自己的 | 文档审查发现子代理共用一个子会话；参考 claude-code 按主会话分 scratchpad，主会话与子代理共享 |
| scratch 共享 | 同一根会话的主代理和子代理共用一个 `scratch/`，不强制为每个子代理建立独立子目录；文件名区分任务 | 用户在 2026-11-05 实施前复查中确认 |
| 保留与清理 | 文件随根会话保留；任务或子代理结束、关闭、归档、恢复、移动 workspace 均不自动删除。永久删除归属根会话时一起清理；暂不做定时清理 | 用户在 2026-11-05 实施前复查中确认 |
| 初始化与保存结果 | 会话运行初始化时创建 scratch，先准备目录和权限，再提供可用路径；输出保存失败必须明确说明，不返回保存成功提示 | 用户在 2026-11-05 实施前复查中要求参考 Claude 初始化、Kimi 输出保存失败的处理 |
| 共用 | Web 端和以后的 App 端共用同一份存储 | 用户确认。两者连的是同一个 daemon |
| 运行目录与文件落点 | cwd 不变；项目操作仍在用户 workspace 中进行，agent 的临时文件、报告和中间产物默认放会话 `scratch/`。用户指定的项目文件按任务要求写入 | 用户在 2026-11-05 实施前复查中明确 |
| 提示词 | 固定规则分别写进主、子代理基础提示词；环境提醒给出 scratch 绝对路径，覆盖主代理和全部子代理角色 | 用户在 2026-11-05 实施前复查中确认；第一期完成，详见 dfd-interface §2.2 |
| 默认目录 | 没选工作区的会话仍在共用的 `~/.ohbaby/workspace/default` 运行，规则不变 | 用户确认 |
| 子代理结果 | 搬进存储区的 `subagents/`，由单独的议题 [子代理结果搬迁](../../problem-lists/2026-11-05-subagent-results-location/README.md) 负责；本模块只提供目录和只读权限 | 用户 2026-11-05 确认。目录名照 claude-code 叫 `subagents/` |
| 工具访问权限 | 默认权限下，`scratch/` 可读写。同 owner 的 `tool-results/` 仅对显式传入路径的内建 `read`、`view_image`、`grep`、`glob`、`list` 免默认外部读询问。单文件读取检查文件自身的拒绝规则，目录读取命中目录或子项拒绝规则时整次拒绝。显式审批仍生效。`subagents/` 的读取、系统目录的写入及 Bash 访问沿用各自的外部路径审批规则 | [tool-results 只读权限规格](improve-1/02-change-spec.md) |
| 权限优先级与授权范围 | 系统文件审批优先于普通 workspace 或上级可信目录的自动放行；读取授权不能授予写入或 Bash 目录访问权限。可信路径与记住的审批规则都要区分，第一期一起修正 | 用户确认不再接受原方案的两项例外；复用现有审批机制，不新增权限服务或数据库 |
| 子文件夹 | 一种内容一个文件夹：`scratch/`、`subagents/`、`tool-results/`；不合并成笼统的 `system/` | 用户 2026-11-05 确认。参考项目都按内容分名字明确的文件夹 |
| 工具输出目录名 | `tool-results/`（原定 `tool-output/`） | 用户 2026-11-05 确认。和 claude-code、kimi-code 一致，与 `subagents/` 同属一套命名 |
| 分期 | 第一期：目录、信任、告诉模型、随会话删除。第二期：超长工具输出存文件、右侧面板展示文件 | 用户确认 |
| 设计原则 | KISS，不过度设计 | 用户要求 |

## 与既有决定的关系

`docs/problem-lists/2026-07-14-ohbaby-home-unification/` 定过：数据库这类重数据放平台数据目录，不放 `~/.ohbaby/data/`。本模块不推翻它，边界是：

- 数据库、快照：程序内部数据，模型不读、用户不会直接打开，仍在数据目录。
- 会话存储区：模型会读、用户可能打开的文件，放 `~/.ohbaby/`。agent 自己写的文件和系统替会话记下的文件（子代理长报告、超长工具输出）都在这里，靠权限分档区分。

`docs/problem-lists/2026-10-10-compact-cache-and-tool-output/` 定过“不给所有工具强加统一的存盘服务”，当时卡在三件事上：Bash 输出在捕获时就被截断、MCP 没有统一入口、新文件没有读授权。本模块第一期解决读授权；第二期只给已经在截断输出的工具加存盘，Bash 单独改，MCP 不在本模块范围内。

## 相关议题

| 议题 | 关系 |
|---|---|
| [会话 fork](../../problem-lists/2026-11-04-session-fork/README.md) | fork 出来的会话有自己的存储区，不复制源会话的文件 |
| [side chat](../../problem-lists/2026-11-04-side-chat/README.md) | side chat 用主会话的存储区，能直接读主会话的文件；它写的文件留在主会话的存储区里，关闭 side chat 不删除 |
| [撤销重发](../../problem-lists/2026-11-04-conversation-undo/README.md) | 撤销不删除存储区里的文件，和“文件不回滚”一致 |
| [子代理结果搬迁](../../problem-lists/2026-11-05-subagent-results-location/README.md) | 把子代理的长报告从数据目录搬进 `subagents/`，依赖本模块第一期的目录和只读权限；本模块第一期先做 |
