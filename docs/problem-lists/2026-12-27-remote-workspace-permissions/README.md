# SSH 工作区与工具权限

用户选了远程项目，Agent 应能直接查看同一设备的普通系统信息。修改文件时，再按实际写入位置判断授权。

先看 [问题、模块和验收编号对照表](improve-1/01-problem-analysis-and-current-state.md#问题对照表)。讨论、实施和复查沿用同一组 P 编号。设备本身的限制也列在表中，方便排查时分清责任。

## 轮次

| 轮次 | 开始日期 | 起因 | 状态 |
| --- | --- | --- | --- |
| improve-1 | 2026-12-27 | 树莓派工作区外读取被拦截，放宽读取后又发现虚拟文件误读 | S1 后端五项修复已通过复验，S2 至 S6 待实施 |

## 本轮文档

| 入口 | 用途 |
| --- | --- |
| [00 · 已确认的规则](improve-1/00-discussion.md) | 四项职责、三档权限和十类操作 |
| [01 · 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 实测依据、冲突的旧约定、模块归属 |
| [02 · 修复方案与改动范围](improve-1/02-optimization-plan-and-change-scope.md) | 按阶段交付的行为、关键文件和函数、兼容与回滚 |
| [03 · 参考项目](improve-1/03-reference-projects.md) | 相邻项目怎样处理同类问题，哪些做法适合沿用 |
| [04 · 测试与验收](improve-1/04-test-and-acceptance.md) | 按问题编号复测，记录真实执行和拒绝位置 |
| [05 · 实施验收](improve-1/05-implementation-acceptance.md) | S1 的实测结果、反例和待联验项 |

本轮覆盖会话绑定、文件和搜索工具、Shell、Permission、Sandbox、远端执行器及相关提示。保留 SSH 身份校验与断开规则。不调整设备用户组，不自动提权，不安装系统工具，不新增设备管理模式。

## 阶段实施说明

需要分给多个 Agent 时，先看 [S2～S6 多会话实施指南](improve-1/dispatch/README.md)。第一批可分别发送 [S2](improve-1/dispatch/S2.md)、[S3](improve-1/dispatch/S3.md)、[S5](improve-1/dispatch/S5.md)。后续使用 [S4](improve-1/dispatch/S4.md)、[S6](improve-1/dispatch/S6.md) 和[集成验收任务](improve-1/dispatch/integration.md)。

S1 至 S6 共 48 项设计已确认并完成补充复审。S3-3 采用 B 方案，仅对明确的简单查询信任账号原有登录环境。[S6-4](improve-1/stages/S6-integration.md#工具卡如何保持一致) 采用 B 方案，仅用一个可选标记说明错误首行能否作为摘要。S1 后端已合并，读取和写入授权范围未变。[五项修复复验](improve-1/05-implementation-acceptance.md#五项修复复验)记录取消、退出与写入核查的结果。S2 至 S6 尚未实施。

| 阶段 | 主要问题 | 交付与依赖 |
| --- | --- | --- |
| [S1 · 会话、诊断与错误处理](improve-1/stages/S1-session-diagnostics.md) | P01、P02、P16、P18 | [后端复验通过](improve-1/05-implementation-acceptance.md#五项修复复验)，错误来源和跨层样例可复用 |
| [S2 · 读取与搜索](improve-1/stages/S2-read-and-search.md) | P03–P05 | 从 S1 接入真实路径与敏感识别，向 S3、S4、S5 提供核准目标 |
| [S3 · Shell 与 Permission](improve-1/stages/S3-shell-and-permission.md) | P06–P08 | 先做命令用例，等 S2 的路径事实稳定后接入审批和精确授权 |
| [S4 · 写入与撤权](improve-1/stages/S4-write-and-revocation.md) | P09–P11、P16 | 依赖 S2 和 S3，交付跨目录写入、身份复核和断线核查 |
| [S5 · 虚拟文件与协议](improve-1/stages/S5-virtual-file-protocol.md) | P12–P15 | S1 后可独立开始，接通 S2 后再验证三项真实系统读取 |
| [S6 · 客户端与整机联验](improve-1/stages/S6-integration.md) | P17、P18，复核全部 18 项 | 用 S1 的样例准备客户端测试，最后复核新旧会话、工具卡、SSH 与 Files |

单人建议按 S1 → S2 → S3 → S5 → S4 → S6 推进，先验证树莓派的原始问题。使用三个实施会话时，先并行做 S2、S3 的命令分析和 S5 的快照协议。S2 合入后接通 S3、S5，同时准备 S6 的界面。S4 等 S2、S3，整机联验放在最后。共同修改的 remote/files.ts、fs.rs、environment.rs 先约定字段，由同一人合入公共入口。S2、S3、S5 联验是扩大读取的前提。本轮发布还需要通过 S4 写入回归和 S6 的整体验收。

00 记录已确认行为，01 保存问题证据，02 约定跨模块方案，04 维护整轮验收标准。阶段文档说明具体修改位置、顺序和通过条件。P16 追踪请求是否执行及写入结果，P18 追踪这些事实能否准确到达用户。各阶段的实测结果记在 [05](improve-1/05-implementation-acceptance.md)。
