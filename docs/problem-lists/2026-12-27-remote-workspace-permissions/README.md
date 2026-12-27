# SSH 工作区与工具权限

用户选了远程项目，Agent 应能直接查看同一设备的普通系统信息。修改文件时，再按实际写入位置判断授权。

第一轮的 [问题、模块和验收编号对照表](improve-1/01-problem-analysis-and-current-state.md#问题对照表) 记录权限行为。第二轮讨论 [文件查询耗时](improve-2/01-problem-analysis-and-current-state.md)。P1、P2、P3 是第二轮的实施阶段，与第一轮的 P01、P02 问题编号分开。

## 轮次

| 轮次 | 开始日期 | 起因 | 状态 |
| --- | --- | --- | --- |
| improve-1 | 2026-12-27 | 树莓派工作区外读取被拦截，放宽读取后又发现虚拟文件误读 | S1 至 S6 已合入本地开发分支，双机联验及合并后复验完成，未发布 |
| improve-2 | 2026-12-27 | 首轮验收后用真实模型复测，发现普通文件操作重复查询远端路径 | P1 至 P3 已合入本地开发分支，双机复验完成，未发布 |

## 第二轮 · 远程文件查询性能

[00 讨论边界](improve-2/00-discussion.md) · [01 现状与实测](improve-2/01-problem-analysis-and-current-state.md) · [02 分阶段方案](improve-2/02-optimization-plan-and-change-scope.md) · [03 同类项目与双模型意见](improve-2/03-reference-projects.md) · [04 测试和验收](improve-2/04-test-and-acceptance.md)

沿用首轮审批规则。Opus 主写，Neon 主持分支和独立验收，Codex 加固、双机复测并合并。详见 [05 实施和验收](improve-2/05-implementation-acceptance.md) 和 [06 P3 七工具共享查询](improve-2/06-p3-read-round-trips.md)。

## 第一轮 · 权限与工具行为

| 入口 | 用途 |
| --- | --- |
| [00 · 已确认的规则](improve-1/00-discussion.md) | 四项职责、三档权限和十类操作 |
| [01 · 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 实测依据、冲突的旧约定、模块归属 |
| [02 · 修复方案与改动范围](improve-1/02-optimization-plan-and-change-scope.md) | 按阶段交付的行为、关键文件和函数、兼容与回滚 |
| [03 · 参考项目](improve-1/03-reference-projects.md) | 相邻项目怎样处理同类问题，哪些做法适合沿用 |
| [04 · 测试与验收](improve-1/04-test-and-acceptance.md) | 按问题编号复测，记录真实执行和拒绝位置 |
| [05 · 实施验收](improve-1/05-implementation-acceptance.md) | 按阶段记录独立验收、合并、双模型复审与实机结果 |

本轮覆盖会话绑定、文件和搜索工具、Shell、Permission、Sandbox、远端执行器及相关提示。保留 SSH 身份校验与断开规则。不调整设备用户组，不自动提权，不安装系统工具，不新增设备管理模式。

## 第一轮阶段实施说明

需要分给多个 Agent 时，先看 [S2～S6 多会话实施指南](improve-1/dispatch/README.md)。第一批可分别发送 [S2](improve-1/dispatch/S2.md)、[S3](improve-1/dispatch/S3.md)、[S5](improve-1/dispatch/S5.md)。后续使用 [S4](improve-1/dispatch/S4.md)、[S6](improve-1/dispatch/S6.md) 和[集成验收任务](improve-1/dispatch/integration.md)。

S1 至 S6 共 48 项设计已确认并完成补充复审。S3-3 采用 B 方案，仅对明确的简单查询信任账号原有登录环境。[S6-4](improve-1/stages/S6-integration.md#工具卡如何保持一致) 采用 B 方案，仅用一个可选标记说明错误首行能否作为摘要。S1 的[五项修复](improve-1/05-implementation-acceptance.md#五项修复复验)已复验。S2、S5、S3 依次合入本地开发分支，[联合验收](improve-1/05-implementation-acceptance.md#s2s3s5-联合验收)的代码基线为 `c2e672b1`。随后完成 [S4 验收](improve-1/05-implementation-acceptance.md#s4--写入与撤权)和 Windows 两项实机补验。[S6 和整轮验收](improve-1/05-implementation-acceptance.md#s6--客户端与整轮验收)记录双机端到端结果与合并后修正。

| 阶段 | 主要问题 | 交付与依赖 |
| --- | --- | --- |
| [S1 · 会话、诊断与错误处理](improve-1/stages/S1-session-diagnostics.md) | P01、P02、P16、P18 | [后端复验通过](improve-1/05-implementation-acceptance.md#五项修复复验)，错误来源和跨层样例可复用 |
| [S2 · 读取与搜索](improve-1/stages/S2-read-and-search.md) | P03–P05 | 已合入 `fa799134`，Windows 目录和搜索补验合入 `353c166b` |
| [S3 · Shell 与 Permission](improve-1/stages/S3-shell-and-permission.md) | P06–P08 | 已合入 `c2e672b1`，Windows 简单查询补验合入 `de721612` |
| [S4 · 写入与撤权](improve-1/stages/S4-write-and-revocation.md) | P09–P11、P16 | 已合入 `7b9fea45`，写入、撤权和断线核查已复验 |
| [S5 · 虚拟文件与协议](improve-1/stages/S5-virtual-file-protocol.md) | P12–P15 | 已合入 `a7658f74`，树莓派 CPU、型号及温度已实测 |
| [S6 · 客户端与整机联验](improve-1/stages/S6-integration.md) | P17、P18，复核全部 18 项 | 已合入 `ddb2ca7f`，补验后的代码基线为 `61602671` |

单人建议按 S1 → S2 → S3 → S5 → S4 → S6 推进，先验证树莓派的原始问题。使用三个实施会话时，先并行做 S2、S3 的命令分析和 S5 的快照协议。S2 合入后接通 S3、S5，同时准备 S6 的界面。S4 等 S2、S3，整机联验放在最后。共同修改的 remote/files.ts、fs.rs、environment.rs 先约定字段，由同一人合入公共入口。S2、S3、S5 联验是扩大读取的前提。本轮发布还需要通过 S4 写入回归和 S6 的整体验收。

00 记录已确认行为，01 保存问题证据，02 约定跨模块方案，04 维护整轮验收标准。阶段文档说明具体修改位置、顺序和通过条件。P16 追踪请求是否执行及写入结果，P18 追踪这些事实能否准确到达用户。各阶段的实测结果记在 [05](improve-1/05-implementation-acceptance.md)。
