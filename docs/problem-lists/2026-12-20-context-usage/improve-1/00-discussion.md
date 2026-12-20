# 00 · 讨论结论

## 用户确认的范围

> Context Usage 表示当前上下文窗口的占用情况啊

> 那肯定要共用一套啊，分类就按这九类来。精度估算这块我有个问题，既然模型已经返回了真实的 input tokens，为什么还要用比例去校准整个上下文，直接在真实值的基础上估算新增的部分不就行了吗？

> 具有下拉功能可以看到详细内容的，我建议messages/tool activity 即可，其它不做可下拉的详细统计，你认为呢？

> 配色的话同意，但是system-prompt不要紫色，换个颜色

> 放在 docs/problem-lists/ 下，另写 Context 模块改动说明

- Context 负责算一次当前占用。界面和自动压缩判断共用这个数，面板继续体现整个窗口的使用情况。
- 固定九类。System prompt、System tools、MCP tools、Skills、System reminders、Messages、Tool activity、Subagent exchanges、Summarized conversation。只有 Messages 和 Tool activity 提供展开明细。
- 后台任务返回和工具生成的附件归 Tool activity。保留子代理交互与摘要。沿用现有前端配色体系，System prompt 用淡蓝色，Tool activity 用浅棕色，适当提高其余颜色的鲜亮度。

本轮只改用量测量和展示。顶部、分类和预算一律按整窗计算，保留一条进度条，数字用 K/M 简写。压缩算法、设置、模型请求内容、计费统计与逐工具排行不在范围内。

## 工程建议及其依据

连续请求净增长时，按最近实测输入加净增量估算。净减少时，按剩余内容的比例估算。压缩会改写历史，提交后清除旧的实测基准。具体规则见 [Context 模块改动说明](../../../core/context/improve-11/02-change-spec.md)。分项只能估计，按权重分配到总量，避免明细加起来超过顶部数字。

用户上传附件归 Messages，工具返回的附件归 Tool activity。精度依据和反例见 [01](01-problem-analysis-and-current-state.md)，具体呈现见 [02](02-optimization-plan-and-change-scope.md)。
