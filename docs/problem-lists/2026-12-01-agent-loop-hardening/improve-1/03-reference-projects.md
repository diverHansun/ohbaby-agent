# 参考项目

> 调研日期 2026-12-01，参考项目都在 `code-cli/` 目录下，路径相对于各项目根目录。本轮只借鉴“重复调用检测”和“命名”两件事；循环整体结构的对比见[问题总览](../overview-problems-and-references.md)。

## 1. 来源

| 项目 | 调研范围 | 关键位置 |
|---|---|---|
| deepseek-harness（dsh） | 重复调用提醒插件、术语表 | `packages/guard/repeat-tool-reminder/src/index.ts`、`README.md`；设计记录 `.agents/notes/archived/feature/2026-07-08-repeat-tool-guard.md`；`docs/glossary.md:37-39` |
| kimi-code | 重复调用提醒与强制停止 | `packages/agent-core-v2/src/agent/toolDedupe/toolDedupeService.ts`；测试 `packages/agent-core-v2/test/agent/toolDedupe/toolDedupe.test.ts` |
| ZCode | 模型异常提醒 | `apps/zcode-cli/packages/core/src/runtime/helpers/model-anomaly.ts`、`runtime/methods/turn-tool-warnings.ts`；设计文档 `apps/zcode-cli/docs/design/v2/loop/model-anomaly-fallbacks.md` §4.1-4.2 |
| opencode | 旧版 doom loop 权限询问 | 检测代码已随 `packages/opencode` 删除（提交 `44b6938b2a`），只剩权限名 `packages/core/src/v1/config/permission.ts:27` 和文档 |
| pi | 无内置检测 | dsh 的插件移植自 npm 上的扩展 `pi-repeat-tool-guard`，它会把提醒追加进工具结果。本地没有源码 |
| claude-code、codex | 无检测 | claude-code 只有一句提示词：被拒绝后不要原样重试 |

## 2. 三家的做法对照

| | dsh | kimi-code | ZCode |
|---|---|---|---|
| 同一个调用 | 工具名加上键深层排序后的参数 | 同左 | 同左 |
| 连续还是窗口 | 只看连续，跨 step 累加 | 同左 | 同左 |
| 同一批的调用 | 按模型给出的顺序逐个数，遇到不同的就断开 | 同左 | 同左 |
| 看不看结果 | 常规工具不看；成功执行配置的重置工具会清零 | 不看 | 不看 |
| 被拒绝的调用 | 计入 | 计入 | 计入 |
| 阈值 | 3、5、8，各发一次，8 之后不再提醒 | 3 到 4、5 到 7、8 到 11 每次都追加，第 12 次单独发一条消息，第 13 次起强制结束 turn | 恰好 3 次时发一次，每个 turn 最多 3 条（和工具调用总数提醒共用这个额度） |
| 清零 | 新的用户消息，或成功执行 `restartCountAfter` 中的工具；压缩不清零 | 新的 turn | 新的 turn、插话、排队命令被处理时 |
| 提醒放在哪 | 单独一条 user 消息，持久化，不包 `<system-reminder>` | 追加进工具结果正文，用 `<system-reminder>` 包好 | 单独一条 system reminder 附件，不写进工具结果 |
| 子代理 | 每个代理各自计数 | 生效；父代理会收到“子代理被重复检测停下”的说明 | 生效，但用的是硬编码默认值，不读用户配置 |
| 豁免 | 插件默认 `exclude` 为空。发行配置 `packages/bundle/base/cordis.patch.yml:473–478` 将 `todo_write`、`team_task_update`、`update_goal` 排除在计数外，并在 `wait_agent`、`job_output`、`ask_user_question` 成功后清零 | 无 | 无 |
| 开关 | 卸载插件 | 环境变量 `KIMI_CODE_REPEAT_BREAKER` | 配置项 |

三家写下来的设计理由：

- dsh：不写进工具结果，因为那样“会让日志里的工具结果谎报工具返回了什么”；不拦截，因为“拦截会惩罚正常的重复（比如轮询）”；也否掉了模糊匹配和循环级的步数预算。
- kimi-code：changelog #1631 把提醒从“禁止调用”改写成“引导模型换一种做法”。
- ZCode：设计文档写明“只给模型警告，不因为重复本身硬停”，并且每段重复只提醒一次，避免提醒本身变成噪音。

## 3. 取舍

| 借鉴点 | 来源 | ohbaby 的取舍 | 去向 |
|---|---|---|---|
| 指纹 = 工具名 + 键深层排序的参数 | 三家一致 | 采用 | 00 §3.2、02 D5 |
| 只数连续、同一批逐个数、不看结果、被拒绝也算 | 三家一致 | 采用 | 00 §3.2 |
| 3、5、8 三档，8 之后不再提醒 | dsh 的档位 | 采用 | 00 §3.3 |
| 各档要模型做什么 | kimi-code：先说出预期的新信息；三选一；写最终回复 | 采用它的意图，文案重写，每档只发一次 | 00 §3.3 |
| 提醒里不附参数 | ZCode | 采用。dsh 会附上截断到 500 字符的参数 | 00 §3.3 |
| 单独一条消息，不写进工具结果 | dsh、ZCode | 采用，并且和 system reminder 议题的决定一致 | 00 §3.5 |
| 插话清零 | dsh、ZCode | 采用，并且把父代理发给子代理的消息也算作“有人说话” | 00 §3.4 |
| 压缩不清零 | 三家一致 | 采用 | 00 §3.4 |
| 第 13 次强制结束 | kimi-code | 本轮不采用，记入 00 §5；以后要做的话，复用 ohbaby 的最后一步收尾，让模型写总结，而不是直接切断 | 00 §5 |
| 每个 turn 的提醒总额度、工具调用总数提醒 | ZCode | 不采用。三档各发一次，总量已经有上限 | — |
| `exclude` 豁免配置、开关 | dsh、kimi-code | 不采用。只提醒、不拦截，误伤的代价很小 | 00 §3.2 |
| 走权限系统问用户 | opencode 旧版 | 不采用。opencode 自己也删了这段代码 | 00 §3.6 |
| 把提醒追加进工具结果 | kimi-code、pi 扩展 | 不采用，和 system reminder 议题的决定冲突 | 00 §3.5 |
| Goal 迭代另起名为 round | dsh 术语表 | 不采用，Goal 的 turn 不改名 | 00 §3.1 |

## 4. ohbaby 和三家的不同

- **计数不存状态**：三家都在内存里维护计数器。ohbaby 每步从持久化的历史里现算，只有历史这一份状态，step 重试和溢出后重新准备都不会重复计数（02 D4）。
- **复用现有提醒机制**：dsh 是独立插件，kimi-code 是专门的服务，ZCode 是专门的异常检测模块。ohbaby 已经有 reminder provider 体系，负责持久化、去重、对界面隐藏和子代理过滤，新检测只是在里面加一个 provider（02 D3）。
