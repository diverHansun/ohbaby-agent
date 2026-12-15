# 3. 参考项目

> 2026-12-14 由子代理只读调研，主代理汇总。本地路径都在 `/Users/hansun025/Projects/code-cli/` 下，行号是调研时的快照。撤销对话本身的参考见[撤销重发的 03](../../2026-11-04-conversation-undo/improve-1/03-reference-projects.md)，本文只讲文件。

## 3.1 借鉴来源

| 来源 | 位置 | 调研范围 |
|---|---|---|
| claude-code | `claude-code/src/utils/fileHistory.ts` 等 | 本地仓库是社区复原项目 Claude Code Best。下文源码观察只描述这份代码，不能据此推断 Claude App 的行为 |
| ZCode | `ZCode/apps/zcode-cli/packages/core/src/runtime/methods/file-rewind.ts` 等 | 同上，以及撤销后给模型的提醒 |
| opencode | `opencode/packages/core/src/snapshot.ts`、`session/revert.ts` | 同上 |
| codex | `codex` 仓库提交 `4e05f3053c`（#19481）及之前的历史 | ghost snapshot 撤销的做法和下架 |
| kimi-code | `kimi-code/packages/agent-core-v2/src/features/fileHistory/` | 文件历史只用于展示 |
| minimax-code | `minimax-code/packages/local-runtime/src/turns/` | 逐轮撤销、跨轮文件版本检查 |
| deepseek-harness | 有限搜索 | 没有文件撤销；撤销后不提醒模型 |
| Anthropic 官方文档 | Claude Code 的 Checkpointing 文档、Agent SDK 文档 | 产品定位和限制 |
| OpenAI 官方与社区 | codex 仓库的 issue、discussion、PR | 下架原因和用户反馈 |

## 3.2 各项目怎么做

| | claude-code | ZCode | opencode | codex（已下架） | kimi-code |
|---|---|---|---|---|---|
| 存什么 | 整文件副本 `~/.claude/file-history/<会话>/<路径哈希>@vN` | 每次工具调用一个 JSON，含改前改后全文 | 独立 git 仓库里的目录树 | 每轮一个不挂引用的 git 提交 | 内容按哈希存，带 sha256 |
| 何时存 | 一轮里第一次改之前；每次用户发消息时再检查已跟踪的文件 | edit/write 成功之后，用工具输出里的原文 | 每一步开始和结束各一棵树 | 每轮开始 | 第一次改之前，加每轮结束 |
| bash 的改动 | 不跟踪（已跟踪的文件被 bash 改了，下一条消息时会补记） | 不跟踪，列为“已忽略” | 跟踪（整树对比） | 跟踪（整个工作区） | 不跟踪 |
| 大小限制 | 无 | 没找到 | 未跟踪文件超过 2 MiB 跳过 | 未跟踪文件超过 10 MiB 跳过 | 超过 4 MiB 只记元数据 |
| 冲突检查 | 没有，只有提示语 | 界面路径有：当前哈希等于改后哈希才算安全，全有或全无，写入带日志回滚 | 没有 | 没有 | 不恢复 |
| 给用户的选择 | 代码加对话、只对话、只代码、从这里总结 | 撤销文件（预览安全、不安全、已忽略）；编辑时选“对话加文件”或“只对话” | 撤销（消息加文件），无工具调用时只撤对话 | `/undo` 只能撤最近一轮 | 只撤对话 |
| 重做 | 没有 | 没有 | 有 `/redo` | 没有 | — |
| 清理 | 代码里状态最多 20 个快照，会话目录 30 天后删 | 随会话删除 | 打包，从不清理 | — | 每个会话 5 轮，每个工作区 30 个会话 |
| 子代理 | 不跟踪 | 不算进父会话 | 算进（父步骤的整树对比） | — | 算进（转给主代理的当前轮） |

## 3.3 撤销后给模型的提醒

- **ZCode** 是唯一会提醒的。单独恢复文件后插入 “Workspace rewind applied”，逐行列出恢复和删除的文件；fork 时说明没有恢复工作区。它写过一个“不要以为撤销点之后的消息发生过”的构造函数，但没接上；“对话加文件”这条路径很可能漏发提醒。
- **claude-code、opencode、codex、kimi-code、deepseek-harness**：撤销后什么都不说，直接截断对话。
- 所有项目的提醒都没提到 bash。

## 3.4 官方的说法

- **Anthropic**：checkpointing 只跟踪文件编辑工具的改动，不跟踪 bash，也不跟踪用户在外部的修改。子代理的改动通常不跟踪。不检查冲突，建议先提交 git。定位是“会话级的快速恢复”，要和 git 配合使用。官方文档写的是保留 100 个检查点、约 30 天；本地 claude-code 代码里的上限是 20 个快照（`fileHistory.ts:56` 的 `MAX_SNAPSHOTS`），见 3.2。
- **OpenAI**：codex 的 `/undo` 依赖 ghost snapshot，2026-04-27 随 #19481 移除，提交说明没写原因。维护者在讨论里的说法是，这个设计给很多用户带来了问题，连没有用这个功能的用户也受影响；要恢复就得重新设计，建议用 git，或者让 codex 自己撤回它的改动。
- **codex 用户反馈**（issue 编号）：
  - 磁盘：#19588（在家目录上执行 `git add -A`，临时包超过 200 GB）、#54955（轮次 diff 捕获占了 263.7 GB）、#41147（WSL 上约 200 GB）。
  - 卡顿：#6977（慢速警告）、#8671（卡住 34 分钟到 3 小时）。
  - 副作用：#8214（撤销清空了暂存区）、#6074（用户搞不清它做了什么）。
  - 想要回来：#9203（约 511 个赞），用户说丢失了未提交的修改和未跟踪的文件。

## 3.5 ohbaby 的取舍

| 项目 | 做法 | 取舍 | 落点 |
|---|---|---|---|
| claude-code | 只跟踪编辑工具；一轮第一次改之前整文件备份；新文件撤销时删除 | **采用** | 00 第 2 节；02 Stage 1 |
| claude-code | 每条用户消息时补记已跟踪文件的外部修改 | **不采用**。ohbaby 在每轮首次写入前复制文件。跨轮恢复仍需处理两次写入之间的外部修改，见 3.7 | 02 Stage 2 第 1 步 |
| claude-code | 只撤代码、从这里总结 | **不采用**（00 第 3 节） | — |
| claude-code | 子代理不跟踪 | **不采用**。用户要求算进来；ohbaby 有现成的轮次查询 | 00 P1 |
| ZCode | 哈希冲突检查、写入日志、全部写完才提交对话 | **采用**，但冲突时让用户选“仍然覆盖”，而不是一律拒绝 | 02 Stage 2 |
| ZCode | 预览后再执行，执行时再查一遍 | **采用** | 00 P8 |
| ZCode | 撤销后提醒模型 | **改进后采用**：每种情况都接上，加上 bash 的说明 | 00 第 5 节 |
| ZCode | 写完后用工具输出里的原文做备份 | **不采用**。ohbaby 的 write 拿不到完整原文 | 00 P2 |
| opencode、codex | 整目录 git 快照，覆盖 bash | **不采用**。磁盘、性能和副作用问题见 3.4；ohbaby 的 `snapshot` 模块走的也是这条路，保留但不接入 | 00 第 1 节 |
| opencode | 撤销一次回退 | **借鉴**将 Undo 绑定到会话和当次操作。保留 ohbaby 的编辑入口和逐文件备份 | 00 第 2 节、下文 3.7 |
| kimi-code | 内容按哈希去重；超过大小只记元数据 | **采用**去重；大小上限改为与 write 相同的 20 MiB，超过就不留备份 | 00 P4 |
| kimi-code | 按轮数和会话数清理 | **不采用**。ohbaby 用压缩边界清理，和“压缩前不能撤销”的规则一致 | 00 P13 |
| minimax-code | 解析 shell 命令猜目标文件 | **不采用**。猜不准，00 已排除 bash | — |

## 3.6 和远程执行设计的关系

用户此前与 Codex 讨论远程执行时，比较了 Pi 的 `packages/env`、DeepSeek Harness 和 SpeedClaw，结论是 Agent 留在本机，远端只运行轻量的执行器，工具通过执行环境接口读写文件。这个结论写进了[会话多工作区计划](../../../plans/2026-12-14-session-workspaces-and-remote-execution.md)。

这对本议题有两点影响：

- 整目录 git 快照在远端设备上无法使用，逐文件备份可以跟着执行环境接口一起迁移。这进一步支持了只跟踪 edit/write 的选择。
- Pi 的经验是：结果不确定的写入不自动重试。本议题的冲突检查和写入时核对版本是同一个思路：不确定当前文件是什么状态，就不覆盖，交给用户决定。

## 3.7 从用户消息回退，再撤销这次回退

以下路径相对各仓库根目录。括号内是本地复核的提交。

| 项目 | 源码观察 | 对 ohbaby 的启发 |
|---|---|---|
| OpenCode（`6eb077c8f8`） | `packages/desktop/features/history/src/rewind/mod.rs:247–320,428–442` 用会话与操作序号区分 Undo，提交回退后关闭提示。`packages/desktop/apps/desktop/src/session/inbox/send.rs:386–394` 在发送时调用它。`packages/core/src/session/session.ts:184–191,282–289` 在新消息准备成功后、接收前或压缩时提交回退 | 过期按钮不能撤销另一次操作。这里的 Undo 只持续到发送前 |
| ZCode 编辑重发（`82a618d4`） | `packages/ui/src/composer-edit-mode/ComposerEditBar.tsx:48–87` 在编辑栏放复选框。`packages/ui/src/v4/SessionPane.tsx:4696–4715,4842–4855,6698` 将编辑稿与 `preserve` 或 `rewind` 一起提交。只有显式勾选才恢复文件 | 一个编辑入口，选项只控制是否恢复文件。ohbaby 按用户要求在点击 Send 后，有文件改动才显示确认框 |
| Claude Code Best（`cbb83593`） | `src/screens/REPL.tsx:4630–4658,4694–4710` 让 Edit 复用消息选择器，回填文字和图片。`src/components/MessageSelector.tsx:133–140,259–286` 分别处理代码与对话，即使文件失败也可能继续撤对话 | 编辑和回退共用入口。ohbaby 仍要求联合回退失败时回滚 |
| Pi（`e5f16d57a`）和 Codex（`8b7448bd14`） | Pi 的 `packages/coding-agent/src/core/agent-session.ts:398–410,4389` 选中用户消息后回到父节点，返回可编辑的原文。Codex 的 `codex-rs/app-server-protocol/src/protocol/v2/thread.rs:1401–1411` 明确排除选中轮及其后各轮，磁盘不变 | 切点包含选中轮。回填草稿与发起新请求是两步 |
| ZCode（`82a618d4`）和 MiniMax（`787f87af`） | ZCode 的 `apps/zcode-cli/packages/core/src/runtime/methods/file-rewind.ts:146–218,514–545` 写入前记录磁盘原状，倒序模拟各次操作。MiniMax 的 `packages/local-runtime/src/turns/diff-rewind.ts:302–313` 检查相邻记录的版本能否接上 | 写前日志能找回强制覆盖前的真实内容。仅比较磁盘与最后一次写入的哈希，会漏掉夹在两次写入之间的手改 |

例如第一轮 AI 把 A 改成 B，用户把 B 改成 C，第二轮 AI 又把 C 改成 D。只退第二轮应恢复 C。退到第一轮时，即使磁盘仍是 D，从 D 直接写回 A 也会丢失用户的修改。第一轮写后的 B 和第二轮写前的 C 不相同，这是 MiniMax 检查相邻版本时能发现的冲突。ohbaby 的首次回退只核对最后写入与当前内容，不能保证识别中间的手改。Undo 另有一次核对，检查回退后的内容与重发前的版本能否接上。

### 确认回退后，何时不能再反悔

ZCode 在 `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/handlers/fork-edit-retry.ts:163–223` 中先检查文件。勾选且检查通过时，先恢复文件，再提交对话回退，最后执行 `replacement.execute`。未勾选也会执行重发。`product-projection.ts:1440–1449,2124–2129` 限制只能编辑最后一条真实用户消息，ohbaby 继续支持从较早的消息回退。ZCode 的写前日志供失败时回滚，在这条链路里没有看到重发完成后的联合 Undo。

OpenCode 的 Undo 在新提问开始前有效。MiniMax 的 `packages/local-runtime/src/turns/diff-api.ts:194–205` 只允许重新应用最近一次符合条件的文件改动。它的会话回退结束后会清理受影响轮次的记录，见 `packages/local-runtime-v2/src/service/turn-system/lifecycle/history-mutation-capability.ts:405–422`。两者都不能直接代替“看完重发结果再找回旧对话和文件”。

Codex 在提交 `4e05f3053c` 删除了 ghost snapshots。ohbaby 的范围按实际文件写入确定，预览和 Undo 都不扫描工作目录，不为一次反悔额外给每一轮做 Git 快照。

## 3.8 从红色改成蓝色，再回到红色

假设按钮原来是白色。第一条要求是“把按钮改成红色”，AI 已经改好了。用户把这条要求编辑成“改成蓝色”，看过蓝色效果后，又觉得红色更好。下表按第 3.7 节查到的入口比较。Claude Code Best 是本地社区项目，不能据此推断 Claude 官方 App 的行为。

| 项目 | 从哪里改要求 | 文件怎么处理 | 看完蓝色结果，还能一步找回红色和原对话吗？ |
|---|---|---|---|
| ohbaby Web 本次方案 | 编辑可回退的用户消息，点 Send。有改动才弹窗，只显示数量 | 默认保留红色再重发。勾选后先恢复白色再重发，两种选择都会生成蓝色方案 | 勾选后可以。蓝色回答下方有撤销图标，悬停显示 `Undo revert`。相关文件有冲突时隐藏，下一条消息被接收后失效 |
| ZCode | 编辑最后一条真实用户消息，编辑栏里有复选框 | 默认保留文件，勾选后先恢复文件。两种选择都自动重发 | 在这条流程里没找到。失败时用日志回滚，成功后没有同样的反悔入口 |
| OpenCode | 回退后把旧要求放回输入框，用户再发送 | 用工作区快照恢复，回退提示里可以 Undo | 发送新要求时就提交回退，看完蓝色结果已经晚了 |
| Claude Code Best | 在消息选择器选择恢复范围，回填输入框 | 按文件备份，能分别恢复代码、对话或两者 | 在这条流程里没找到生成后同时恢复两者的操作 |
| Pi | 回到原提问的父节点，重新编辑 | 默认的会话导航只切换历史 | 能再选旧对话，文件需要另行处理 |
| Codex | 从指定轮次回退对话 | `thread/revert` 保持磁盘原样 | 对话回退接口不负责恢复红色文件 |
| MiniMax | 从最近一次符合条件的文件改动撤回或重新应用 | 可以单独操作文件差异 | 重新应用文件改动不会把旧对话一起找回 |

### ohbaby 具体借鉴什么

编辑流程沿用 ZCode 的默认选择，保留 ohbaby 现有的历史消息入口。确认框只回答一个问题，是否连文件一起退。用户取消时，编辑稿还在。只有勾选后遇到内容冲突、工作目录外的目标或无法恢复的文件，才需要说明受影响的路径。

OpenCode 把 Undo 绑到某一次操作，能防止旧按钮撤销后来的回退。ohbaby 也这么做，但要把这次自动重发算在同一次操作里。这样用户能先看结果再决定。打字、刷新页面和模型自动压缩上下文，都不会提前结束这次选择。

**两次操作的目标不同。** Rewind files 要找的是改红之前的白色。Undo revert 要找的是点确认之前的红色。只撤销蓝色这一轮会得到白色。应保留第一次恢复文件前的实际内容，再合并蓝色这一轮的写入记录。例如蓝色方案还新建了一个样式文件，Undo 时也要删掉它。每条路径只恢复一次。

为此只需要保留最近一次联合回退的记录，复用每轮已有的 `edit`、`write` 备份。无需遍历工作区，也不接入 Git 或现有 `snapshot`。如果蓝色方案通过 Bash 另改了文件，Undo 不保证恢复那些改动。实施见 [02 的 Stage 2 和 Stage 3](02-optimization-plan-and-change-scope.md)，验收见 [04 的 U7 至 U11 和 W1 至 W8](04-test-and-acceptance.md)。

### 用户把蓝色手动改成绿色后

ZCode 的 `apps/zcode-cli/packages/core/src/runtime/methods/file-rewind.ts:84–122,514–545` 在预览和执行时都重建计划。文件内容和预期不符会标为 `external_modified`，阻止恢复。MiniMax 的 `packages/local-runtime/src/turns/diff-api.ts:192–206` 按记录状态判断是否能重新应用，`file-changes.ts:389–405` 在写入前逐个核对现有内容。这两条路径都不能证明界面会在外部保存时立刻隐藏按钮。

ohbaby 在展示前和切回窗口时检查，发现绿色就隐藏撤销图标。若图标还在，点击时再次核对，保留绿色和现有对话。只改了与本次恢复无关的 README，仍可把蓝色撤回红色。无需分析 Bash 命令，也不用监听整个工作目录。
