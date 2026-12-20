# 02 · 当前占用与九类明细

## 2.1 用户会看到什么

顶部回答“现在用了多少”，下方回答“这些 token 花在哪里”。用户读完一份长文件，可以展开 Tool activity 确认增长来自工具结果，读完回复也能看到更新后的占用。

`已提交历史及当前有效输入 → Context 组装请求 → 计算一次当前占用 → 窗口显示、输入预算和自动压缩判断`

Context 同时按来源估计各项权重，把已经算出的总量分到九类。分类无法还原时，仍能显示总量和做压缩判断。算法、状态失效与压缩试算以 [Context improve-11](../../../core/context/improve-11/02-change-spec.md) 为准。

## 2.2 设计决策

| 问题 | 本轮选择 | 理由与代价 |
| --- | --- | --- |
| 实测输入之后如何更新 | 净增长时给最近实测输入加净增量，净减少时按剩余比例估算 | 输入未变时还原实测，也能反映内容移除。仍须测量当前投影，工具返回大段内容时可能低估 |
| 没有可比实测怎么办 | 重启时先查已有请求用量或压缩后的占用记录。找不到可比记录、首次使用或切换执行模型时完整估算。压缩沿用本次固定比例试算 | 不跨历史沿用旧误差。首个有效反馈前可能有偏差 |
| 何时刷新 | 准备请求时发布，运行结束且消息提交后再测一次 | 多一次本地组装，避免空闲时仍显示发送前的数。流式输出期间不逐字重算 |
| 如何解释各项 | 按估计权重分配总量，在总量前显示 `~` | 提供方没有逐项实测。取整后子项之和等于父项，九项之和等于总量 |
| 如何兼容 | 保留七项传输结构，用一个可选字段细分其中的 `conversation` | 新客户端能显示九类，旧客户端仍能看七类。无需迁移会话记录 |

### 九类及其颜色

按下表顺序显示，隐藏数值为零的行。颜色取自 `apps/ohbaby-web/src/ui/styles/tokens.css` 的 `--chart-N`。1 改为淡蓝色，8 和 9 分别用于浅棕色工具活动和灰色系统提醒。

| 一级分类 | 包含哪些内容 | 色号 | 浅色 |
| --- | --- | ---: | --- |
| System prompt | 系统提示及随它发送的项目指令 | 1 | `#85c5f7` |
| System tools | 随请求提供的内置工具定义，原 Built-in tools | 2 | `#f4703a` |
| MCP tools | 已进入请求的 MCP 工具定义 | 3 | `#12b886` |
| Skills | 技能工具定义、随请求提供的技能说明和已加载正文 | 4 | `#f7bd0a` |
| System reminders | 运行环境、模式、Goal、Todo、MCP 目录、临时指令等实际注入内容 | 9 | `#8e8e99` |
| Messages | 用户输入、助手回复、实际回放的推理与用户上传的媒体 | 5 | `#2f80ed` |
| Tool activity | 常规工具调用、结果、工具返回的附件、后台结果 | 8 | `#cfa27a` |
| Subagent exchanges | 父会话中可见的子代理调用、结果、状态与消息 | 7 | `#4a9e1f` |
| Summarized conversation | 当前有效摘要、引导文字及摘要所保留的历史原话 | 6 | `#f27bb0` |

只给以下两行提供展开功能。至少有两个非零子项才出现箭头。明细只显示标签和 token 数，按下列顺序排列，不展示原文、工具参数或路径。

- **Messages** 展开为 User、Assistant、Replayed reasoning、User attachments。
- **Tool activity** 展开为 Tool calls、Tool results、Tool attachments、Background results。

### 面板与比例

- 顶部显示 `~19K / 1M tokens` 和 `1.9% used`。数字从千位起用 K、M 缩写，最多一位小数。沿用已有入口和圆环的 70% 提示色规则。
- 只画一条分段进度条，各项都除以完整窗口。例中 Tool activity 的 8,423 显示为 8.4K 和 0.8%。省去分类标题和占比说明。
- 百分比最多显示一位小数，非零但不足 0.1% 的分类显示 `<0.1%`。条宽取原始分数，取消挤占比例的最小宽度和分段间距。图形最多填满，超出预算仍展示真实数值。占用为零时隐藏组成条。
- 底部 Reserved 为输出预留加安全余量，Input budget left 为扣除预留和已用量后剩余的输入预算，最低为零。两项均不可展开。预算字段不全就隐藏这两行。例中窗口 1,000,000，预留 32,768 + 1,024，显示 Reserved 33.8K，Input budget left 947.2K。
- 弹层和 `/status` 复用同一组件。命令展示执行时的快照，重新执行后应与同时刻的弹层一致。窄屏文字可换行，数字右对齐，展开项支持键盘和读屏。切换会话重置展开状态。若末次刷新失败，清除同版本的旧值并标为暂不可用，打开弹层时如仍无值便请求一次，避免自动重试循环。TUI 继续只消费总量。

## 2.3 分阶段实施

| 阶段 | 交付范围 | 完成条件 |
| --- | --- | --- |
| A 总量与压缩 | Context 和 Lifecycle 成对替换平滑系数与内部试算。保持输出预留、提前压缩和溢出恢复 | 未改变的请求能还原实测，当前占用可增可减，试算不污染正常请求。通过 [04 的 A 组](04-test-and-acceptance.md) |
| B 来源与传输 | 在请求组装时保留来源，生成九类和两组子项，扩展 SDK 与事件读取 | 聚合到七项后仍守恒。实时流、静态读取和命令往返不丢字段。通过 B 组 |
| C 刷新与 Web | 运行结束后安全重读，面板和状态页同步升级 | 会话空闲时包含已提交回复，旧事件不能覆盖新快照。通过 C 组 |
| D 回归与交付 | 三种协议、重开、手动及自动压缩，复核精度和兼容性 | 通过 D 组，记录差异及残余风险，更新权威文档 |

## 2.4 改动面

| 位置 | 改动 |
| --- | --- |
| `packages/ohbaby-agent/src/core/context/` | `context-manager.ts`、`token-estimation.ts`、`serializer.ts`、`types.ts`、`context-window-usage.ts` 负责计量、来源、试算和快照。详见 [模块说明](../../../core/context/improve-11/02-change-spec.md) |
| `packages/ohbaby-agent/src/core/lifecycle/`、`runtime/run-manager/worker.ts` | `lifecycle.ts` 关联实际发送的尝试与有效终帧的输入量。`types.ts` 与事件转发传递分项和预算，不传内部估算状态 |
| `packages/ohbaby-sdk/src/contract/context-window.ts` | 增加可选细分与预留字段，保留原字段及含义 |
| `packages/ohbaby-agent/src/adapters/` | 更新 `ui-runtime/stream-bridge-run-event-source.ts`、`ui-runtime/run-stream-adapter.ts` 的显式读取。`ui-inprocess.ts` 负责结束后刷新，补齐 `ui-runtime/composition.ts` 静态读取的请求设置，复用 `ui-state/source-session-projection.ts` 的提交路径 |
| `apps/ohbaby-web/src/ui/` | `commands/slashCommands.ts` 保留新字段，`shared/ContextUsage.tsx`、`shared/context-usage.css` 和 `styles/tokens.css` 完成两种展示。`commands/CommandResultModal.tsx` 有有效总量就复用详情，不再以 `usage?.composition` 为前提。`shell/AppController.tsx` 及 `shell/MainHeader.tsx` 将无值时的按需重读接到弹层打开操作 |

## 2.5 接口与兼容

`UiContextWindowUsage` 延续 `currentTokens`、`contextWindowTokens`、`contextWindowRatio` 和可选的 `composition`。增加可选的 `reservedOutputTokens`、`safetyMarginTokens`。预算字段成对存在时再展示预留。`composition` 中原有七个数字保留，新增可选的 `breakdown` 对象。

| `breakdown` 字段 | 结构 |
| --- | --- |
| `systemReminders` | 一个非负整数 |
| `messages` | `user`、`assistant`、`replayedReasoning`、`userAttachments` 四个非负整数 |
| `toolActivity` | `toolCalls`、`toolResults`、`toolAttachments`、`backgroundResults` 四个非负整数 |

`conversation` 等于上述九个数字之和，只是兼容小计。新面板用这三组替换 Conversation，六个其他一级项直接沿用。沿用 `builtin-tools` 键并将标签改为 System tools。每个数必须是非负安全整数。旧的七项合计和图例只遍历七个数字键，不能把嵌套对象放进 `keyof` 数值索引或用 `Object.values` 全量求和。SDK 不接收会话正文和工具参数。

- 新后端配旧客户端，旧读取器只取七项，细分不会重复加到总量。
- 旧后端配新客户端，缺少 `breakdown` 时沿用七项旧展示，保留原来的整窗分母。旧分项本来就可能与总数不同，不生成虚构明细。
- 明示的新结构不完整、数字非法或小计不符时，丢弃不可靠的分项，保留独立有效的总量。三个显式读取器采用一致校验。快照更新不能沿用上一帧的明细。

## 2.6 风险与回滚

大段工具结果可能低估输入，保留容量保护和超限恢复。净减少按剩余比例估算是设计建议，现有 15 对样本没有覆盖该分支。压缩候选与普通请求的计量必须一起切换、一起回退。若 UI 有问题，先退回七项渲染，后端保留兼容输出即可。若总量回归，整组恢复原平滑算法、试算和反馈，再重建内存快照。无数据库迁移。已提交的真实摘要沿用现有历史语义，回滚代码不会复原被压缩的内容。

## 2.7 与讨论结论核对

[00](00-discussion.md) 中的当前窗口、共用总量、九类、两个展开入口、System prompt 换色均在本轮。连续请求净增长时直接加增量。净减少、压缩试算和分项展示各自使用比例，三者的用途见模块说明。

## 2.8 本轮边界

不增加逐工具榜单、额外一级分类、自动压缩设置、计费统计或新的远程计数请求。不保存请求副本，不更改模型收到的内容，不改变压缩阈值和消息保留策略。更精细的媒体与分词估算留待有足够对照样本后再评估。
