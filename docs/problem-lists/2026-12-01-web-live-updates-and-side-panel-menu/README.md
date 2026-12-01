# Web 会话停止更新与右侧加号菜单误关闭

2026-12-01 开启第一轮。测试基线为 Windows 上的 Ohbaby 0.1.21，代码参照 `main` 的 `370e5160`。

| 问题 | 当前证据 | 建议修复 |
| --- | --- | --- |
| 会话贴底，但正文停在旧内容 | Chrome DevTools 中两次复现。服务端已完成，旧的事件流保持打开，页面仍显示运行中。现场为何第一次停流待确认。 | 检测已连接的事件流停滞，复用现有的重连和会话快照恢复。 |
| 右侧加号菜单自动收起 | 已确认正文自动滚动会触发菜单关闭。只屏蔽该关闭路径时，滚动继续，卡片可点。 | 右侧菜单只响应会影响菜单位置的滚动，并保留正常关闭操作。 |

[11 月 26 日的自动跟随问题](../2026-11-26-web-stream-follow/README.md)发生时，后续正文已经进了页面，只是落在视口外。本轮会话回放中，后续正文和完成状态都没有进入旧页面。

## 第一轮文档

- [00 讨论记录](improve-1/00-discussion.md)
- [01 问题分析与 Chrome DevTools 实测](improve-1/01-problem-analysis-and-current-state.md)
- [02 修复建议与改动范围](improve-1/02-optimization-plan-and-change-scope.md)
- [04 测试与验收](improve-1/04-test-and-acceptance.md)

- [05 实施验收与内置浏览器证据](improve-1/05-implementation-acceptance.md)

03 无需单独比较外部项目。
