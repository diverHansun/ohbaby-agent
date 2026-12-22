# 子代理长任务测试未记录到成功的上下文压缩

2026-12-22 · 待分析 · Improve 09 前置复审

## 现象

[长任务集成用例](../../tests/integration/core/agents/instance.integration.test.ts#L508)使用模拟模型，安排子代理连续调用工具 51 次。任务成功返回 `long subagent complete`，`prepareStep` 至少执行了 52 次。[第 600 行](../../tests/integration/core/agents/instance.integration.test.ts#L600)要求至少记录一次成功压缩，实际为 0。

[测试计数器](../../tests/integration/core/agents/instance.integration.test.ts#L379)只记录 `prepared.compaction?.status === "compacted"`。仅凭这条断言，无法确定压缩是否曾被尝试。尚未确认真实会话是否受影响。

## 最小复现

在工作树根目录执行。复测环境为 macOS ARM64、Node.js 24.20.0、pnpm 9.15.0、Vitest 2.1.9。

```sh
pnpm exec vitest run tests/integration/core/agents/instance.integration.test.ts \
  -t 'runs 50\+ subagent tool steps' --maxWorkers=1 --minWorkers=1
```

两个工作树均命中同一条断言，报错为 `expected 0 to be greater than or equal to 1`。同文件的另一条测试被名称过滤器跳过。

| 复测提交 | 代码范围 | 结果 |
| --- | --- | --- |
| `cc0f5aa7` | 相对规划基线 `a6fbf298` 仅改动 Rust 执行器目录 | 0 次，断言失败 |
| `e7c12a16` | 06、07、08 合并后的临时集成分支 | 0 次，断言失败 |

## 相关记录

[早期 Bash 验收](./2026-12-22-bash-ssh-exec/improve-2/05-implementation-acceptance.md#L28)已在 `cafefc46` 复现。[06 至 08 联合验收](../plans/2026-12-22-exec-parallel-delivery.md#审核和回归)记录了全仓回归结果。同期 128K 窗口提前一轮压缩的问题已在 `d1f6a9d1` 修复，两条用例分开跟踪。
