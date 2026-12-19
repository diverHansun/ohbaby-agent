# 会话多工作区 · 本地目录

[总计划阶段 3](../../plans/2026-12-14-session-workspaces-and-remote-execution.md) · 第 1 轮 `improve-1` · 2026-12-18 开始。2026-12-19 已合入本地 `main`，见[实施验收](improve-1/05-implementation-acceptance.md)。

一个会话可以同时修改多个本地仓库。会话保存主目录和附加目录，工具、子代理和文件恢复按当前选择检查权限。

## 本轮文档

| 文档 | 用途 |
| --- | --- |
| [00 后端讨论结论](improve-1/00-discussion.md) | 记录用户确认的规则，并标明从已有约定推导出的处理方式 |
| [后端设计议题](improve-1/backend-topics.md) | 按一次会话的使用过程列出现状、建议和待决问题 |
| [serve 实例管理](improve-1/serve-instance-management.md) | 实例何时加载、附加目录如何复用当前实例，以及换主目录和重启时如何验证归属 |
| [工作区提示与工具目标](improve-1/agent-workspace-targets.md) | 模型看到的目录角色、Bash 的 `cwd`、相对路径、跨设备路由和三个参考项目的做法 |
| [前端交互用例](improve-1/frontend-use-cases.md) | 只描述用户动作和可观察结果，供后端核对 |
| [Web 交互设计](../../ohbaby-web/2026-12-19-session-multi-workspace/README.md) | 输入框入口、编辑对话框和前端接入位置，单独存放在 Web 文档中 |
| [01 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 当前行为、缺口和源码位置 |
| [02 改造方案](improve-1/02-optimization-plan-and-change-scope.md) | 分阶段的改动、接口字段、兼容和回滚 |
| [03 参考项目](improve-1/03-reference-projects.md) | Codex、Kimi Code 和 Pi 的做法，以及采用和不采用的理由 |
| [04 测试与验收](improve-1/04-test-and-acceptance.md) | 基线、各阶段场景和通过标准 |
| [05 实施验收](improve-1/05-implementation-acceptance.md) | 分阶段测试、Web 截图、真实模型操作和已知限制 |

建议按 00、01、02、04 的顺序阅读，其余文档在需要细节时查阅。规则以 00 为准，实施范围见 02，验收标准和结果见 04、05。

本轮包含本地目录的会话规则、`ohbaby serve`、普通 TUI 的执行行为和 Web 界面。TUI 的选择界面、SSH 和远程执行器不在本轮。
