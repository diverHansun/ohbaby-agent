# Context 改动说明（improve-9）

> 本文是全局方案在 `packages/ohbaby-agent/src/core/context/` 的模块投影，详见 [Agent Loop 加固 improve-3 / 02](../../../problem-lists/2026-12-01-agent-loop-hardening/improve-3/02-optimization-plan-and-change-scope.md)。两边不一致时以全局方案为准。初稿符号名以 `1f869ed9` 为准，起始消息和图文输入已按 `main @ 745c2754` 复核，improve-1 的改名（如 `PrepareTurnInput` → `PrepareStepInput`）实施后按新名字对应。

## 1. 目标改动

1. **新增 `user-trail.ts`**，从已压缩部分筛出用户原话。
   - 收录：普通提问、steer、新格式斜杠技能的 `/名字 参数`、旧格式斜杠技能的 `/名字`、父代理发给子代理的消息。
   - 排除：合成和忽略的 part、Goal 提示、side chat 边界说明、其他宿主注入的内容。
   - 普通提问和 steer 的图文取 `transcriptText(part)`：有宿主说明时读 `displayText` 中的配文，合并后只有空白或为空时跳过整条；图片沿用现有快照。现有 Goal 提示还须同时满足没有图片引用、没有技能标记。
   - 选取：同一条消息的 part 合并成一条；从新到旧取，总量不超过 20K token，不设单条上限，放不下的那一条截中间补满。本 run 起始要求已被压缩时优先放入，同样守总预算。
   - 渲染：按时间顺序，带本机时区的 `YYYY-MM-DD HH:mm`。每条依次合并、脱敏、截断、转义；预算按最终渲染文本计。
2. **压缩流程**：
   - 自动压缩和溢出强制压缩直接读取 `req.assembled.initiatingUserMessageId`，有值时用它优先选取起始原话；
   - 不带轨迹走完现有的切点和容量裁剪，再按剩余空间（除以校准系数）选一次轨迹，挂在候选上，不进 `snapshot`；
   - `projectSummaryCandidate` 把轨迹写进投影摘要，`measureCandidate` 重测；放不下或没有收益就去掉轨迹再测，提交和压缩下限都用最终的测量值；
   - 提交时写入摘要 part 的 `metadata.userTrail = { text, messageCount, omittedCount, tokens }`；
   - 旧轨迹不能卡住下一次压缩：容量受阻时以前的摘要可以不带轨迹渲染；上一份摘要带轨迹时，不按"太短"跳过。注意 `prepare()` 在消息条数不变时直接复用 `req.request`（CM:964），只去掉旧轨迹时要显式重建请求，且只在这种情况下重建。
3. **渲染**：`serializer.ts` 把摘要消息渲染成"前言 + `<earlier_user_messages>` + `<context_summary>`"，没有轨迹时省略中间块。
4. **提示词**：扩写 `CONTEXT_SUMMARY_PREAMBLE`，兼作续接说明，措辞不承诺一定附有原话；`COMPRESSION_RULES` 补一句"有原话块时不要逐条抄回"。

side chat 边界消息的 ID 前缀挪到 `core/message` 导出成常量。

不改：表结构、`KEEP_RECENT_TOKENS`、摘要正文上限 16384、摘要请求输出额度的算法、`token-estimation.ts`。

## 2. 改完后的模块形态

```
压缩
  选切点、容量裁剪（不变，不带轨迹）
  → 按剩余空间从 fullHistory 选用户轨迹（新增）
  → 重测候选；放不下或无收益则去掉轨迹
  → 提交（轨迹存进摘要 metadata）
发送
  摘要消息 = 前言 + 轨迹块（可能没有）+ <context_summary>
  → 最近原文（不变）
```

## 3. 改完后需同步的权威文档

- [../goals-duty.md](../goals-duty.md)：压缩职责补上"按规则保留已压缩部分的用户原话"。
- [../data-model.md](../data-model.md)：`context-summary` part 的 metadata 增加 `userTrail`。
- [../dfd-interface.md](../dfd-interface.md)：轨迹选取如何使用 `req.assembled.initiatingUserMessageId`，以及摘要消息的三段结构。
- [../test.md](../test.md)：轨迹的单元测试和集成测试分类。
