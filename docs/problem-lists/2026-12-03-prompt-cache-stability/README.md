# 会话提示缓存优化

第一轮于 2026-12-03 开始。起因是安装 Skill 后，原来的对话没有改写，下一次模型请求却读不到之前的缓存。随后又查到模型重选会清除本地统计，换推理强度和增加工具则可能改变服务端看到的请求前缀。

| 已确认的范围 | 实施或验收的落点 |
| --- | --- |
| 1. 按需发现 Skill | 固定工具描述，搜索会话可调用的已安装技能，再加载正文 |
| 2. Anthropic 官方缓存 | 保留双点，用官方直连对照并逐笔对账；ZenMux 不加点 |
| 3. 两种缓存命中率 | TUI 和 Web 的 `/status` 均显示最近一次请求与会话累计，重启、回退可恢复 |
| 4. 切换推理强度 | 按 Chat Completions、Responses、Anthropic Messages 分别发送和实测 |
| 5. Responses 新增工具 | 已验证的路由在非空工具集上追加纯新增；其余变化重建 |

## 文档与状态

| 文档 | 用途 |
| --- | --- |
| [00 讨论决定](improve-1/00-discussion.md) | 五项边界与用户确认 |
| [01 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 代码、先前实测和证据缺口 |
| [02 实施方案](improve-1/02-optimization-plan-and-change-scope.md) | 数据归属、实施顺序、兼容和回退 |
| [03 参考项目](improve-1/03-reference-projects.md) | DSH、Kimi Code、ZCode、Pi 的做法与取舍 |
| [04 测试与验收](improve-1/04-test-and-acceptance.md) | 实施后的用例、真实接口与对账标准 |
| [05 实施验收](improve-1/05-implementation-acceptance.md) | 三种协议的换档对账、两端目视检查、工具追加和官方直连待验项 |

用户于 2026-12-03 批准方案。本轮已按 02 实施，按 04 逐项核验，实测数字见 05。12 月 2 日的直接请求和既有集成测试是基线。实施期间用户确认没有 Anthropic 官方密钥，Messages 端到端改用 ZenMux 和 Magpie（Sonnet 5.5）两条中转；官方直连命中单列待验。
