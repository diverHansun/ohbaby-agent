# Context 测试与验收标准（improve-9）

> 对应全局验收文档：[Agent Loop 加固 improve-3 / 04](../../../problem-lists/2026-12-01-agent-loop-hardening/improve-3/04-test-and-acceptance.md)（T1–T17、I1–I19，含 I9b）。

## 1. 关键验证场景

- **筛选**：各种来源混在一起时，只有用户原话进入轨迹；Goal 提示、side chat 边界说明、旧格式技能正文被排除；子作用域标为父代理。用真实普通提交、steer 和 Goal 入口确认图文配文保留一次，宿主图片说明和纯图空引文不进轨迹，原有图片快照仍可用（T1–T7，I15–I17）。
- **选取**：20K 总量、不设单条上限、起始要求补入且守预算、零预算、按时间排列（T8–T13）。自动压缩和溢出强制压缩分别走真实路径，让起始要求落在切点以前、较新原话足以占满预算。在压缩后的实际模型请求里检查起始原话在轨迹中恰好一次（I11、I12）。
- **安全**：先脱敏再截断，标签转义，不切坏字符（T14–T16）。
- **估算一致**：候选和重载后的摘要消息逐字节相同，构成统计正常；摘要桶的增量按有、无轨迹两次走同一统计路径相减得出，不拿裸轨迹文本的 token 数当期望（I2）。
- **稳定**：两次压缩之间摘要消息逐字节不变；摘要请求前缀不变（I4、I10）。
- **小窗口和旧轨迹**：轨迹可以缩到 0；旧轨迹不卡住下一次压缩，包括"消息条数不变、只去掉旧轨迹"这种会落进 `prepare()` 复用请求分支的情况（I5、I6、I8、I9、I9b）。
- **兼容**：旧摘要照旧渲染；复制会话的轨迹块一致（I18、I19）。

## 2. 验收命令

- `pnpm vitest run packages/ohbaby-agent/src/core/context`
- `pnpm vitest run tests/integration/core/context tests/unit/core/context`
- `pnpm vitest run packages/ohbaby-agent/src/adapters/goal-context.integration.test.ts packages/ohbaby-agent/src/services/session/copy-history.integration.test.ts`
- side chat 压缩用例和子代理作用域用例所在的测试文件（实施时新增，路径写进 05）
