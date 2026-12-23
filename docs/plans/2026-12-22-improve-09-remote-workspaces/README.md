# Improve 09 · 本机会话与 SSH 会话

[总规划阶段 6、7](../2026-12-14-session-workspaces-and-remote-execution.md#开发阶段) · 2026-12-22 开启第一轮 `improve-1` · 09-A 至 C 已通过[后端专项验收](./improve-1/04-test-and-acceptance.md#09-a-至-c-后端专项记录)，09-D 已完成 [Web 交互复测](./improve-1/frontend-interaction.md#联调检查)。[本轮验收](./improve-1/05-implementation-acceptance.md)已完成树莓派联调、Windows 执行器实测与主分支复测，四平台发行验收待补。

[后端规则](./improve-1/00-discussion.md)采用先选工作设备、再选目录的顺序。默认在本机开发，临时访问其他设备沿用 Bash 调用系统 SSH。只有 SSH 会话才通过 `ohbaby-exec` 使用所选设备上的工作区。选定具体 SSH 设备就自动准备执行器，首次目录查询成功后可浏览。首条消息提交成功后固定设备，仍可在同一设备上使用多个目录。06 至 08 的跨设备联验继续作为底层能力的验证。

前端接入先看 [02 的接口约定](./improve-1/02-optimization-plan-and-change-scope.md#和-web-的接口约定)和 [SDK 请求与响应类型](../../../packages/ohbaby-sdk/src/contract/ssh.ts)。[04](./improve-1/04-test-and-acceptance.md)记录后端验证范围。

## 阅读顺序

| 第一轮文档 | 要解决的问题 |
| --- | --- |
| [00 后端规则](./improve-1/00-discussion.md) | 如何管理 SSH 连接，何时部署执行器、授权目录和固定设备 |
| [01 现状与缺口](./improve-1/01-problem-analysis-and-current-state.md) | 哪些地方仍把工作区当成本机路径 |
| [02 实施方案](./improve-1/02-optimization-plan-and-change-scope.md) | 绑定、授权、队列和 SDK 如何分工，哪些可以并行 |
| [03 参考项目](./improve-1/03-reference-projects.md) | Pi、DeepSeek Harness 和 Kimi Code 如何处理登录与信任 |
| [04 测试与验收](./improve-1/04-test-and-acceptance.md) | 如何验证老会话、断开、换主目录和真实跨设备操作 |
| [09-D Web 交互](./improve-1/frontend-interaction.md) | 设备菜单、连接卡片、指纹确认、密码与目录选择 |
| [05 实施验收](./improve-1/05-implementation-acceptance.md) | 复审修复、树莓派实测、主分支回归和未测范围 |

09-A 至 C 负责后端，09-D 接入客户端。后端分工见 02，验收见 04。09 复用 [06 的工具与授权](../../problem-lists/2026-12-22-exec-host-integration/README.md)和 [08 的 SSH 通道](../2026-12-22-improve-08-ssh-deployment/README.md)。[07 的实际发行包](../2026-12-22-ohbaby-exec-release.md)经过 08 实机联调后再进入跨设备验收。09-B 负责合并系统别名和手动连接。宿主只记录用户主动添加的连接参数，不另建设备注册或远端服务。
