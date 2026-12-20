# 03 · 参考实现

对照 2026-12-20 的同级工作区源码。路径从 ohbaby-agent 仓库根目录算起。Claude App 只有用户给出的截图，算法没有从界面反推。

| 来源 | 观察 | ohbaby 的取舍 |
| --- | --- | --- |
| Claude App 截图 | 窗口总量、分类和剩余空间容易区分，MCP、系统工具和技能各有一行。还展示未加载工具与可调整的压缩设置 | 保留便于扫读的固定分类。只统计本次有效输入，未加载的工具定义不占行。压缩设置不进入面板 |
| `../pi/packages/coding-agent/src/core/compaction/compaction.ts` · `calculateContextTokens`、`estimateContextTokens` | 取最近可用的助手用量，再估算它后面的消息。没有用量就从头估。用量计算可包含输出和缓存 | 采用最近实测作为起点。ohbaby 输入已归一化，输出只有被回放的部分才进入新请求。用完整投影的净变化涵盖撤掉的临时指令和工具 |
| `../opencode/packages/core/src/session/context-usage.ts` · 477–549、695–724 行 | 根据实际投影区分文本、推理、工具调用与结果。相邻输入量可能下降，代码还会按实测差值调整分项 | 借鉴按来源拆分和允许负变化。ohbaby 不逐项追溯历史差值，避免把整段下降一概归给推理 |
| `../claude-code/src/utils/analyzeContext.ts` · `approximateMessageTokens`、`analyzeContextUsage`，`../claude-code/src/components/ContextVisualization.tsx` | 分别处理工具声明、技能、消息内容和附件，部分明细可继续查看 | 定义和使用成本分开。只给 Messages 和 Tool activity 加二级，省去逐工具排名、工具目录页和额外计数请求 |

## 为什么保留 Tool activity

截图中没有同名一级项。ohbaby 允许工具在一次回复中返回很长的文件内容。把“工具的说明有多长”和“刚读回了多少文件”分开，用户才能判断是工具配置占用大，还是这次操作让上下文增长。结果来自后台任务时也遵循同一规则。

参考实现帮助确定了估算边界。方案的具体误差由 [ohbaby 自己的样本](01-problem-analysis-and-current-state.md) 给出。
